import { type DatabaseSync } from "node:sqlite";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "npm:@simplewebauthn/server@13.2.2";
import type { OwnerOperation } from "./owner-api.ts";

const TTL = 5 * 60_000;
const MAX_CHALLENGES = 10_000;

export class OwnerAuthError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
    this.name = "OwnerAuthError";
  }
}

function invalid(): never {
  throw new OwnerAuthError(403, "verification_failed");
}

function snapshot(mode: string, operation: OwnerOperation): string {
  const json = JSON.stringify(operation);
  const op = json && JSON.parse(json);
  if (!op || typeof op !== "object" || Array.isArray(op) ||
    !["create", "list", "update", "delete-owner"].includes(op.kind) ||
    (mode === "register" && op.kind !== "create") ||
    (op.kind === "delete-owner" && (typeof op.ownerId !== "string" || !op.ownerId || op.ownerId.length > 128)) ||
    ((op.kind === "create" || op.kind === "update") &&
      (!op.page || typeof op.page !== "object" || Array.isArray(op.page))) ||
    (op.kind === "update" && (typeof op.id !== "string" || !op.id ||
      !Number.isSafeInteger(op.revision) || op.revision < 1)) ||
    (op.slug !== undefined && typeof op.slug !== "string")) {
    throw new OwnerAuthError(400, "invalid_request");
  }
  return json;
}

/** WebAuthn ceremonies are single-use, including unsuccessful finish attempts. */
export class OwnerPasskeys {
  private readonly now: () => number;
  private readonly origins: string[];
  private readonly rpID: string;

  constructor(private readonly db: DatabaseSync, config: {
    rpID: string;
    origins: string[];
    now?: () => number;
  }) {
    if (!config.rpID || !config.origins.length || config.origins.some((o) => !o)) {
      throw new Error("Explicit WebAuthn RP ID and origins are required");
    }
    this.rpID = config.rpID;
    this.origins = [...config.origins];
    this.now = config.now ?? Date.now;
  }

  async start(mode: "register" | "authenticate", operation: OwnerOperation) {
    if (mode !== "register" && mode !== "authenticate") {
      throw new OwnerAuthError(400, "invalid_request");
    }
    // Take the snapshot before any await, so later caller mutations cannot change it.
    const op = snapshot(mode, operation);
    const ownerBytes = mode === "register" ? crypto.getRandomValues(new Uint8Array(32)) : null;
    const publicKey = ownerBytes
      ? await generateRegistrationOptions({
        rpName: "QRbek", rpID: this.rpID, userName: "QRbek",
        userDisplayName: "QRbek", userID: ownerBytes,
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        attestationType: "none", timeout: TTL,
      })
      : await generateAuthenticationOptions({ rpID: this.rpID, userVerification: "required", timeout: TTL });
    const ownerId = ownerBytes && "user" in publicKey ? publicKey.user.id : null;
    const challengeId = crypto.randomUUID();
    const now = this.now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM owner_challenges WHERE expires_at <= ?").run(now);
      const count = this.db.prepare("SELECT count(*) AS n FROM owner_challenges").get();
      if (Number(count?.n) >= MAX_CHALLENGES) throw new OwnerAuthError(429, "rate_limited");
      this.db.prepare("INSERT INTO owner_challenges VALUES (?, ?, ?, ?, ?, ?)")
        .run(challengeId, mode, publicKey.challenge, ownerId, op, now + TTL);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { challengeId, publicKey };
  }

  async finish<T>(challengeId: string, credential: unknown, apply: (ownerId: string, op: OwnerOperation) => T): Promise<T> {
    if (typeof challengeId !== "string" || !challengeId || !credential || typeof credential !== "object") {
      throw new OwnerAuthError(400, "invalid_request");
    }
    const now = this.now();
    // DELETE RETURNING makes consumption atomic across connections and processes.
    const challenge = this.db.prepare(`DELETE FROM owner_challenges WHERE id = ? RETURNING *`).get(challengeId);
    this.db.prepare("DELETE FROM owner_challenges WHERE expires_at <= ?").run(now);
    if (!challenge || Number(challenge.expires_at) <= now) throw new OwnerAuthError(410, "challenge_expired");
    const common = {
      expectedChallenge: String(challenge.challenge), expectedOrigin: this.origins,
      expectedRPID: this.rpID, requireUserVerification: true,
    };
    let ownerId: string;
    let authenticated: { id: string; oldCounter: number; newCounter: number } | undefined;
    let registration: { id: string; publicKey: Uint8Array; counter: number } | undefined;
    try {
      if (challenge.mode === "register") {
        const result = await verifyRegistrationResponse({
          ...common, response: credential as RegistrationResponseJSON,
        });
        if (!result.verified || !result.registrationInfo || !challenge.owner_id) invalid();
        const registered = result.registrationInfo.credential;
        const response = credential as RegistrationResponseJSON;
        if (registered.id !== response.id) invalid();
        ownerId = String(challenge.owner_id);
        registration = registered;
      } else if (challenge.mode === "authenticate") {
        const assertion = credential as AuthenticationResponseJSON;
        if (!assertion || typeof assertion.id !== "string") invalid();
        const row = this.db.prepare("SELECT * FROM owner_credentials WHERE credential_id = ?").get(assertion.id);
        if (!row || !assertion.response || assertion.response.userHandle !== row.owner_id) invalid();
        const oldCounter = Number(row.counter);
        const key = row.public_key;
        if (!(key instanceof Uint8Array) || !(key.buffer instanceof ArrayBuffer)) invalid();
        const result = await verifyAuthenticationResponse({
          ...common, response: assertion,
          credential: {
            id: assertion.id, counter: oldCounter,
            publicKey: new Uint8Array(key.buffer, key.byteOffset, key.byteLength),
          },
        });
        if (!result.verified) invalid();
        authenticated = { id: assertion.id, oldCounter, newCounter: result.authenticationInfo.newCounter };
        ownerId = String(row.owner_id);
      } else {
        invalid();
      }
    } catch (error) {
      if (error instanceof OwnerAuthError) throw error;
      invalid();
    }
    const operation = JSON.parse(String(challenge.operation)) as OwnerOperation;
    // Verification is asynchronous. Serialize credential insertion or CAS and
    // application against deletion, including across SQLite connections.
    this.db.exec("BEGIN IMMEDIATE");
    let result: T;
    let applyError: unknown;
    let failed = false;
    try {
      if (authenticated) {
        if (operation.kind === "delete-owner" && operation.ownerId !== ownerId) invalid();
        const updated = this.db.prepare(`UPDATE owner_credentials SET counter = ?
          WHERE credential_id = ? AND owner_id = ? AND counter = ?`)
          .run(authenticated.newCounter, authenticated.id, ownerId, authenticated.oldCounter);
        if (Number(updated.changes) !== 1) invalid();
      } else {
        if (!registration) invalid();
        this.db.prepare("INSERT INTO owner_credentials VALUES (?, ?, ?, ?)")
          .run(registration.id, ownerId, registration.publicKey, registration.counter);
      }
      this.db.exec("SAVEPOINT authenticated_operation");
      try {
        result = apply(ownerId, operation);
        this.db.exec("RELEASE authenticated_operation");
      } catch (error) {
        this.db.exec("ROLLBACK TO authenticated_operation; RELEASE authenticated_operation");
        failed = true;
        applyError = error;
      }
      // Preserve registration and consumed counters on publication conflicts.
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* Preserve the original failure. */ }
      throw error;
    }
    if (failed) throw applyError;
    return result!;
  }
}
