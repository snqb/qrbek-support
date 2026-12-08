import { DatabaseSync } from "node:sqlite";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { OwnerAuthError, OwnerPasskeys } from "./owner-passkeys.ts";
import type { OwnerOperation } from "./owner-api.ts";
import { migratePageStore } from "./page-store-schema.ts";
import assert from "node:assert/strict";
import { PageStore, type PageV1 } from "./page-store.ts";
import { createHandler } from "./server.ts";

function database() {
  const db = new DatabaseSync(":memory:");
  migratePageStore(db);
  return db;
}

const rpID = "localhost";
const origin = "http://localhost";
const page = { v: 1, title: "Fixture", note: "", amount: "", currency: "KGS", methods: [] };
const create = { kind: "create", page } as OwnerOperation;
const list = { kind: "list" } as OwnerOperation;
const bytes = (...parts: Uint8Array[]) => Buffer.concat(parts);
const b64 = (v: Uint8Array) => Buffer.from(v).toString("base64url");
const hash = (v: Uint8Array | string) => createHash("sha256").update(v).digest();
const head = (major: number, n: number): Buffer => n < 24
  ? Buffer.from([major * 32 + n])
  : n < 256 ? Buffer.from([major * 32 + 24, n]) : Buffer.from([major * 32 + 25, n >> 8, n & 255]);
const data = (v: Uint8Array) => bytes(head(2, v.length), v);
const text = (v: string) => { const b = Buffer.from(v); return bytes(head(3, b.length), b); };
const integer = (n: number) => n >= 0 ? head(0, n) : head(1, -1 - n);
const map = (...pairs: Uint8Array[][]) => bytes(head(5, pairs.length), ...pairs.flat());
const client = (type: string, challenge: string, source = origin) =>
  Buffer.from(JSON.stringify({ type, challenge, origin: source }));
function check(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }
async function rejected(action: () => Promise<unknown>, status: number, code: string) {
  try { await action(); } catch (error) {
    check(error instanceof OwnerAuthError && error.status === status && error.code === code, `unexpected error: ${error}`);
    return;
  }
  throw new Error(`expected ${code}`);
}

function authenticator() {
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = keys.publicKey.export({ format: "jwk" });
  const id = crypto.getRandomValues(new Uint8Array(32));
  const cose = map([integer(1), integer(2)], [integer(3), integer(-7)], [integer(-1), integer(1)],
    [integer(-2), data(Buffer.from(jwk.x!, "base64url"))], [integer(-3), data(Buffer.from(jwk.y!, "base64url"))]);
  return {
    registration(challenge: string, source = origin, flags = 0x45) {
      const auth = bytes(hash(rpID), Buffer.from([flags, 0, 0, 0, 0]), Buffer.alloc(16),
        Buffer.from([0, id.length]), id, cose);
      const attestation = map([text("fmt"), text("none")], [text("attStmt"), map()], [text("authData"), data(auth)]);
      return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: b64(client("webauthn.create", challenge, source)), attestationObject: b64(attestation) } };
    },
    assertion(challenge: string, handle: string, counter: number, opts: { origin?: string; flags?: number; rpID?: string } = {}) {
      const clientData = client("webauthn.get", challenge, opts.origin);
      const count = Buffer.alloc(4); count.writeUInt32BE(counter);
      const auth = bytes(hash(opts.rpID ?? rpID), Buffer.from([opts.flags ?? 0x05]), count);
      const signature = sign("sha256", bytes(auth, hash(clientData)), keys.privateKey);
      return { id: b64(id), rawId: b64(id), type: "public-key", clientExtensionResults: {},
        response: { clientDataJSON: b64(clientData), authenticatorData: b64(auth), signature: b64(signature), userHandle: handle } };
    },
  };
}

Deno.test("verified registration survives a failed create and signed assertions bind owner and operation", async () => {
  const db = database();
  try {
    const service = new OwnerPasskeys(db, { rpID, origins: [origin] });
    const device = authenticator();
    const started = await service.start("register", create);
    check("user" in started.publicKey, "registration options missing user");
    const handle = started.publicKey.user.id;
    let failed = false;
    try { await service.finish(started.challengeId, device.registration(started.publicKey.challenge), () => { throw new Error("slug_taken"); }); }
    catch (error) { failed = error instanceof Error && error.message === "slug_taken"; }
    check(failed, "apply failure hidden");
    const next = await service.start("authenticate", list);
    const assertion = device.assertion(next.publicKey.challenge, handle, 1);
    const result = await service.finish(next.challengeId, assertion, (owner, op) => ({ owner, op }));
    check(result.owner === handle && result.op.kind === "list", "wrong owner or operation");
    await rejected(() => service.finish(next.challengeId, assertion, () => null), 410, "challenge_expired");
  } finally { db.close(); }
});

Deno.test("passkey verification rejects mismatched origin, RP, handle, signature, UV, counter and expired challenges", async () => {
  let now = 1000;
  const db = database();
  try {
    const service = new OwnerPasskeys(db, { rpID, origins: [origin], now: () => now });
    const device = authenticator();
    const registration = await service.start("register", create);
    check("user" in registration.publicKey, "registration options missing user");
    const handle = registration.publicKey.user.id;
    await service.finish(registration.challengeId, device.registration(registration.publicKey.challenge), () => null);
    const attempt = async (make: (challenge: string) => unknown) => {
      const started = await service.start("authenticate", list);
      await rejected(() => service.finish(started.challengeId, make(started.publicKey.challenge), () => null), 403, "verification_failed");
    };
    await attempt((c) => device.assertion(c, "wrong", 1));
    await attempt((c) => device.assertion(c, handle, 1, { origin: "https://evil.example" }));
    await attempt((c) => device.assertion(c, handle, 1, { rpID: "evil.example" }));
    await attempt((c) => device.assertion(c, handle, 1, { flags: 1 }));
    await attempt((c) => authenticator().assertion(c, handle, 1));
    const success = await service.start("authenticate", list);
    await service.finish(success.challengeId, device.assertion(success.publicKey.challenge, handle, 2), () => null);
    await attempt((c) => device.assertion(c, handle, 1));
    await attempt((c) => {
      const assertion = device.assertion(c, handle, 3);
      assertion.response.signature = b64(new Uint8Array(64));
      return assertion;
    });
    const expired = await service.start("authenticate", list);
    now += 300_000;
    await rejected(() => service.finish(expired.challengeId, device.assertion(expired.publicKey.challenge, handle, 3), () => null), 410, "challenge_expired");
  } finally { db.close(); }
});

Deno.test("registration enforces origin and UV; operations are captured before caller mutation", async () => {
  const db = database();
  try {
    const service = new OwnerPasskeys(db, { rpID, origins: [origin, "android:apk-key-hash:pinned"] });
    const device = authenticator();
    for (const [source, flags] of [["https://evil.example", 0x45], [origin, 0x41]] as const) {
      const request = await service.start("register", create);
      await rejected(() => service.finish(request.challengeId, device.registration(request.publicKey.challenge, source, flags), () => null), 403, "verification_failed");
    }
    const operation = { kind: "create", page: { ...page, title: "Original" } } as OwnerOperation;
    const pending = service.start("register", operation);
    if (operation.kind === "create") operation.page.title = "Changed";
    const request = await pending;
    const result = await service.finish(request.challengeId,
      device.registration(request.publicKey.challenge, "android:apk-key-hash:pinned"), (_owner, op) => op);
    check(result.kind === "create" && result.page.title === "Original", "operation changed during ceremony");
  } finally { db.close(); }
});

Deno.test("signed HTTP operations isolate two owners and cannot claim anonymous or keyed links", async () => {
  const store = new PageStore({ path: ":memory:" });
  const handler = createHandler({ store, publicOrigin: origin, rateLimit: 50 });
  const qr: PageV1 = { v: 1, title: "Test", note: "", currency: "KGS", amount: "",
    methods: [{ kind: "qr", label: "", value: "https://qr.nspk.ru/AS123456", bankId: "" }] };
  const post = (stage: string, body: unknown) => handler(new Request(`${origin}/api/owner/${stage}`, {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body),
  }));
  async function enroll(slug: string) {
    const device = authenticator();
    const begin = await post("start", { mode: "register", operation: { kind: "create", slug, page: qr } });
    assert.equal(begin.status, 200);
    const { challengeId, publicKey } = await begin.json();
    const created = await post("finish", { challengeId, credential: device.registration(publicKey.challenge) });
    let counter = 0;
    return { created, ownerId: publicKey.user.id, async run(operation: OwnerOperation) {
      const start = await post("start", { mode: "authenticate", operation });
      assert.equal(start.status, 200);
      const options = await start.json();
      return post("finish", { challengeId: options.challengeId, credential:
        device.assertion(options.publicKey.challenge, publicKey.user.id, ++counter) });
    } };
  }
  try {
    const alice = await enroll("alice-test");
    assert.equal(alice.created.status, 200);
    const first = await alice.created.json();
    const bob = await enroll("alice-test"); // Same address cannot change owners, even during registration.
    assert.equal(bob.created.status, 409);
    assert.equal((await bob.created.json()).error, "slug_taken");
    assert.deepEqual(await (await bob.run({ kind: "list" })).json(), { ownerId: bob.ownerId, pages: [] });
    const update: OwnerOperation = { kind: "update", id: first.id, revision: 1, page: { ...qr, title: "Changed" } };
    const denied = await bob.run(update);
    assert.equal(denied.status, 404);
    assert.equal((await denied.json()).error, "not_owned");
    for (const legacy of [store.create(qr, "legacy-alias"), store.create(qr, "finite-alias", 7)]) {
      const response = await alice.run({ ...update, id: legacy.id });
      assert.equal(response.status, 404);
      assert.equal(store.get(legacy.id)?.page.title, qr.title);
    }
    const changed = await alice.run(update);
    assert.equal(changed.status, 200);
    assert.deepEqual(await changed.json(), { ...first, revision: 2, page: update.page });
    const stale = await alice.run({ ...update, slug: "lost-race" });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).error, "revision_conflict");
    assert.equal(store.get("@lost-race"), null);
    const second = await bob.run({ kind: "create", page: qr, slug: "bob-test" });
    assert.equal(second.status, 200);
    assert.deepEqual((await (await bob.run({ kind: "list" })).json()).pages, [await second.json()]);
    const carol = await enroll("alice-test");
    assert.equal(carol.created.status, 409);
    assert.deepEqual(await (await carol.run({ kind: "list" })).json(), { ownerId: carol.ownerId, pages: [] });
    const deletedEmptyOwner = await carol.run({ kind: "delete-owner", ownerId: carol.ownerId });
    assert.equal(deletedEmptyOwner.status, 200);
    assert.deepEqual(await deletedEmptyOwner.json(), { deleted: true });
    assert.equal((await carol.run({ kind: "list" })).status, 403);
    assert.ok(store.get("@alice-test"));
  } finally { store.close(); }
});

Deno.test("signed owner deletion binds the displayed owner and preserves other pages and reserved aliases", async () => {
  const store = new PageStore({ path: ":memory:" });
  const handler = createHandler({ store, publicOrigin: origin, rateLimit: 100 });
  const qr: PageV1 = { v: 1, title: "Private", note: "", currency: "KGS", amount: "",
    methods: [{ kind: "qr", label: "", value: "https://qr.nspk.ru/AS123456", bankId: "" }] };
  const post = (stage: string, body: unknown) => handler(new Request(`${origin}/api/owner/${stage}`, {
    method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body),
  }));
  async function enroll(slug: string) {
    const device = authenticator();
    const start = await (await post("start", { mode: "register", operation: { kind: "create", slug, page: qr } })).json();
    const response = await post("finish", { challengeId: start.challengeId, credential: device.registration(start.publicKey.challenge) });
    assert.equal(response.status, 200);
    let counter = 0;
    return { device, ownerId: start.publicKey.user.id, created: await response.json(),
      async begin(operation: OwnerOperation, flags = 0x05) {
        const response = await post("start", { mode: "authenticate", operation });
        assert.equal(response.status, 200);
        const started = await response.json();
        return { challengeId: started.challengeId,
          credential: device.assertion(started.publicKey.challenge, start.publicKey.user.id, ++counter, { flags }) };
      },
      async run(operation: OwnerOperation) { return post("finish", await this.begin(operation)); },
    };
  }
  try {
    const alice = await enroll("delete-old");
    const bob = await enroll("delete-other");
    const anonymous = store.create(qr, "delete-anonymous");
    const first = await alice.run({ kind: "update", id: alice.created.id, revision: 1, page: qr, slug: "delete-middle" });
    assert.equal(first.status, 200);
    assert.equal((await alice.run({ kind: "update", id: alice.created.id, revision: 2, page: qr, slug: "delete-current" })).status, 200);
    assert.deepEqual((await (await alice.run({ kind: "list" })).json()).ownerId, alice.ownerId);
    const noVerification = await alice.begin({ kind: "delete-owner", ownerId: alice.ownerId }, 0x01);
    assert.equal((await post("finish", noVerification)).status, 403);
    assert.ok(store.get("@delete-current"));

    const switched = await bob.run({ kind: "delete-owner", ownerId: alice.ownerId });
    assert.equal(switched.status, 403);
    assert.ok(store.get("@delete-current"));
    const cancelled = await alice.begin({ kind: "delete-owner", ownerId: alice.ownerId });
    const pendingUpdate = await alice.begin({ kind: "update", id: alice.created.id, revision: 3, page: qr });
    const otherUpdate = await bob.begin({ kind: "update", id: bob.created.id, revision: 1, page: qr });
    assert.ok(store.get("@delete-current")); // No finish after a cancelled passkey prompt.
    const deletion = await alice.begin({ kind: "delete-owner", ownerId: alice.ownerId });
    const deleted = await post("finish", deletion);
    assert.equal(deleted.status, 200);
    assert.deepEqual(await deleted.json(), { deleted: true });
    assert.equal((await post("finish", deletion)).status, 410);
    assert.equal((await post("finish", cancelled)).status, 410);
    assert.equal((await post("finish", pendingUpdate)).status, 410);
    assert.equal((await post("finish", otherUpdate)).status, 200);
    const after = await alice.begin({ kind: "list" });
    assert.equal((await post("finish", after)).status, 403);
    for (const slug of ["delete-old", "delete-middle", "delete-current"]) {
      assert.equal(store.get(`@${slug}`), null);
      assert.equal(store.getCanonicalAddress(`@${slug}`), null);
      assert.throws(() => store.create(qr, slug), (error: unknown) =>
        error instanceof Error && "code" in error && error.code === "slug_taken");
    }
    assert.ok(store.get("@delete-other"));
    assert.ok(store.get(anonymous.id));
    assert.equal((await bob.run({ kind: "list" })).status, 200);
    assert.equal((await post("start", { mode: "register", operation: { kind: "delete-owner", ownerId: bob.ownerId } })).status, 400);
  } finally { store.close(); }
});

Deno.test("deletion rolls back every owner record on storage failure and leaves unbound challenges alone", async () => {
  const store = new PageStore({ path: ":memory:" });
  const db = store.dbForOwnership();
  try {
    const service = new OwnerPasskeys(db, { rpID, origins: [origin] });
    const device = authenticator();
    const registration = await service.start("register", create);
    check("user" in registration.publicKey, "registration options missing user");
    const owner = registration.publicKey.user.id;
    await service.finish(registration.challengeId, device.registration(registration.publicKey.challenge),
      (id) => store.ownerCreate(id, page as PageV1, "rollback-old"));
    const managed = store.ownerList(owner)[0];
    store.ownerUpdate(owner, managed.id, 1, page as PageV1, "rollback-new");
    const unbound = await service.start("authenticate", list);
    db.prepare("INSERT INTO owner_challenges VALUES (?, ?, ?, ?, ?, ?)").run(
      "owned-challenge", "register", "challenge", owner, "{}", Date.now() + 300_000);
    db.exec("CREATE TRIGGER block_delete BEFORE DELETE ON owner_credentials BEGIN SELECT RAISE(ABORT, 'blocked'); END");
    const attempt = await service.start("authenticate", { kind: "delete-owner", ownerId: owner });
    await assert.rejects(() => service.finish(attempt.challengeId, device.assertion(attempt.publicKey.challenge, owner, 1),
      (id) => store.ownerDelete(id)), /blocked/);
    assert.ok(store.get("@rollback-old"));
    assert.ok(store.get("@rollback-new"));
    assert.equal(store.ownerList(owner).length, 1);
    assert.ok(db.prepare("SELECT 1 FROM owner_credentials WHERE owner_id = ?").get(owner));
    assert.ok(db.prepare("SELECT 1 FROM owner_challenges WHERE id = ?").get("owned-challenge"));
    db.exec("DROP TRIGGER block_delete");
    const next = await service.start("authenticate", { kind: "delete-owner", ownerId: owner });
    assert.deepEqual(await service.finish(next.challengeId, device.assertion(next.publicKey.challenge, owner, 2),
      (id) => store.ownerDelete(id)), { deleted: true });
    assert.equal(db.prepare("SELECT 1 FROM owner_challenges WHERE id = ?").get("owned-challenge"), undefined);
    assert.ok(db.prepare("SELECT 1 FROM owner_challenges WHERE id = ?").get(unbound.challengeId));
  } finally { store.close(); }
});

Deno.test("in-flight verified operations on another connection cannot resurrect a deleted owner", async () => {
  const dir = await Deno.makeTempDir({ prefix: "qrbek-owner-delete-" });
  const path = `${dir}/pages.sqlite3`;
  const first = new PageStore({ path });
  const second = new PageStore({ path });
  try {
    const a = new OwnerPasskeys(first.dbForOwnership(), { rpID, origins: [origin] });
    const b = new OwnerPasskeys(second.dbForOwnership(), { rpID, origins: [origin] });
    const device = authenticator();
    const registration = await a.start("register", create);
    check("user" in registration.publicKey, "registration options missing user");
    const owner = registration.publicKey.user.id;
    const managed = await a.finish(registration.challengeId, device.registration(registration.publicKey.challenge),
      (id) => first.ownerCreate(id, page as PageV1, "race-original"));
    const ops: OwnerOperation[] = [
      { kind: "create", page: page as PageV1, slug: "race-new" },
      { kind: "update", id: managed.id, revision: 1, page: page as PageV1, slug: "race-renamed" },
      { kind: "list" },
    ];
    const pending = await Promise.all(ops.map((op) => a.start("authenticate", op)));
    const deletion = await b.start("authenticate", { kind: "delete-owner", ownerId: owner });
    // finish consumes the challenge and starts signature verification before it awaits.
    const inFlight = pending.map((challenge, index) => a.finish(challenge.challengeId,
      device.assertion(challenge.publicKey.challenge, owner, index + 1), (id, op) => {
        if (op.kind === "create") return first.ownerCreate(id, op.page, op.slug);
        if (op.kind === "update") return first.ownerUpdate(id, op.id, op.revision, op.page, op.slug);
        return first.ownerList(id);
      }));
    // A competing connection commits deletion while verification is suspended.
    second.ownerDelete(owner);
    for (const result of await Promise.allSettled(inFlight)) {
      assert.equal(result.status, "rejected");
      if (result.status === "rejected") assert.equal(result.reason.code, "verification_failed");
    }
    await rejected(() => b.finish(deletion.challengeId, device.assertion(deletion.publicKey.challenge, owner, 10),
      (id) => second.ownerDelete(id)), 410, "challenge_expired");
    assert.equal(first.ownerList(owner).length, 0);
    assert.equal(first.get("@race-original"), null);
    assert.equal(first.get("@race-new"), null);
    assert.equal(first.get("@race-renamed"), null);
  } finally {
    first.close();
    second.close();
    await Deno.remove(dir, { recursive: true });
  }
});
