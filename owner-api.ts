import { OwnerAuthError, OwnerPasskeys } from "./owner-passkeys.ts";
import { relyingParty } from "./owner-domains.ts";
import { HttpError, jsonResponse, methodNotAllowed, notFound, RateWindow, readJsonBody } from "./page-http.ts";
import { PageStoreError, type PageStore, type PageV1 } from "./page-store.ts";

export type OwnerOperation =
  | { kind: "list" }
  | { kind: "delete-owner"; ownerId: string }
  | { kind: "create"; page: PageV1; slug?: string }
  | { kind: "update"; page: PageV1; slug?: string; id: string; revision: number };

type Options = {
  store: PageStore;
  publicOrigin?: string;
  rateLimit: number;
  rateWindowMs: number;
  now: () => number;
  maxBodyBytes: number;
  validatePage: (page: unknown) => Promise<PageV1>;
  validateSlug: (slug?: string) => string | undefined;
};

function invalid(): never { throw new HttpError(400, "invalid_request", "Некорректный запрос."); }
function object(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== "object" || Array.isArray(input)) invalid();
  return input as Record<string, unknown>;
}
function onlyKeys(value: Record<string, unknown>, keys: string[]) {
  if (Object.keys(value).some((key) => !keys.includes(key))) invalid();
}
async function operation(input: unknown, options: Options): Promise<OwnerOperation> {
  const data = object(input);
  if (data.kind === "list") {
    onlyKeys(data, ["kind"]);
    return { kind: "list" };
  }
  if (data.kind === "delete-owner") {
    onlyKeys(data, ["kind", "ownerId"]);
    if (typeof data.ownerId !== "string" || !data.ownerId || data.ownerId.length > 128) invalid();
    return { kind: "delete-owner", ownerId: data.ownerId };
  }
  if (data.kind !== "create" && data.kind !== "update") invalid();
  const update = data.kind === "update";
  onlyKeys(data, update ? ["kind", "page", "slug", "id", "revision"] : ["kind", "page", "slug"]);
  if (data.slug !== undefined && typeof data.slug !== "string") invalid();
  const slug = options.validateSlug(data.slug?.trim() === "" ? undefined : data.slug);
  const page = await options.validatePage(data.page);
  if (!update) return { kind: "create", page, ...(slug ? { slug } : {}) };
  if (typeof data.id !== "string" || !data.id || data.id.length > 128 || typeof data.revision !== "number" ||
      !Number.isSafeInteger(data.revision) || data.revision < 1) invalid();
  return { kind: "update", id: data.id, revision: data.revision, page, ...(slug ? { slug } : {}) };
}

export function createOwnerHandler(options: Options) {
  const { publicOrigin, store, now } = options;
  const rp = relyingParty(publicOrigin);
  const ceremonies = rp ? new OwnerPasskeys(store.dbForOwnership(), { ...rp, now }) : null;
  const starts = new RateWindow(options.rateLimit, options.rateWindowMs, now);
  const finishes = new RateWindow(options.rateLimit, options.rateWindowMs, now);
  function apply(owner: string, op: OwnerOperation) {
    switch (op.kind) {
      case "list": return { ownerId: owner, pages: store.ownerList(owner) };
      case "create": return store.ownerCreate(owner, op.page, op.slug);
      case "update": return store.ownerUpdate(owner, op.id, op.revision, op.page, op.slug);
      case "delete-owner": return store.ownerDelete(owner);
    }
  }
  return async (request: Request, path: string) => {
    const start = path === "/api/owner/start";
    if (!start && path !== "/api/owner/finish") return notFound();
    if (request.method !== "POST") return methodNotAllowed("POST");
    if (!ceremonies) throw new HttpError(503, "ownership_unavailable", "Управление ссылками недоступно.");
    const origin = request.headers.get("origin");
    if (origin !== null && origin !== publicOrigin) throw new HttpError(403, "origin_forbidden", "Источник запроса не разрешён.");
    if (!(start ? starts : finishes).allow()) throw new HttpError(429, "rate_limited", "Попробуйте позже.");
    // Attestation is bounded separately from the QR page document.
    const data = object(await readJsonBody(request, start ? options.maxBodyBytes : 64 * 1024));
    try {
      if (start) {
        onlyKeys(data, ["operation", "mode"]);
        const mode = data.mode;
        if (mode !== "register" && mode !== "authenticate") invalid();
        const op = await operation(data.operation, options);
        if (mode === "register" && op.kind !== "create") invalid();
        const started = await ceremonies.start(mode, op);
        store.scheduleCleanup();
        return jsonResponse(started);
      }
      onlyKeys(data, ["challengeId", "credential"]);
      if (typeof data.challengeId !== "string" || !data.challengeId || data.challengeId.length > 128) invalid();
      const result = await ceremonies.finish(data.challengeId, object(data.credential), apply);
      if ("deleted" in result && result.deleted === true) store.cleanupOwnerDeletion();
      return jsonResponse(result);
    } catch (error) {
      if (error instanceof OwnerAuthError) throw new HttpError(error.status, error.code, "Не удалось подтвердить ключ доступа.");
      if (error instanceof PageStoreError) {
        switch (error.code) {
          case "slug_taken": throw new HttpError(409, error.code, "Такой адрес уже занят.");
          case "revision_conflict": throw new HttpError(409, error.code, "Страница уже изменена. Откройте её заново.");
          case "not_owned": throw new HttpError(404, error.code, "Страница не найдена.");
          case "capacity": throw new HttpError(503, error.code, "Создание ссылок временно недоступно.");
        }
      }
      throw error;
    }
  };
}
