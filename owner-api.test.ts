import assert from "node:assert/strict";
import { createHandler } from "./server.ts";
import { PageStore, type PageV1 } from "./page-store.ts";

const origin = "https://qrbek.xyz";
const page: PageV1 = { v: 1, title: "Local test", note: "", amount: "", currency: "KGS", methods: [
  { kind: "qr", label: "", value: "https://bakai.app/#00020101021226250009bakai.app0108345678905204000053034175802KG5909Test Name6304C613", bankId: "bakai" },
] };
const setup = (publicOrigin: string | undefined = origin) => {
  const store = new PageStore({ path: ":memory:" });
  const handle = createHandler({ store, publicOrigin, rateLimit: 40 });
  const post = (part: string, body: unknown, source = origin) => handle(new Request(`${origin}/api/owner/${part}`, {
    method: "POST", headers: { origin: source, "content-type": "application/json" }, body: JSON.stringify(body),
  }));
  return { store, handle, post };
};

Deno.test("managed old public addresses redirect directly even on the legacy host; the API still returns current QR data", async () => {
  const { store, handle } = setup();
  try {
    const first = store.ownerCreate("fixture", page);
    const next = store.ownerUpdate("fixture", first.id, first.revision, page, "first-name");
    const current = { ...page, title: "Updated", methods: [{ ...page.methods[0], value: "https://qr.nspk.ru/AS123456" }] };
    store.ownerUpdate("fixture", next.id, next.revision, current, "final-name");
    for (const path of [first.path, next.path]) {
      for (const method of ["HEAD", "GET"]) {
        for (const host of [origin, "https://qrbek.esen.works"]) {
          const r = await handle(new Request(host + path, { method }));
          assert.equal(r.status, 302);
          assert.equal(r.headers.get("cache-control"), "no-store");
          assert.equal(new URL(r.headers.get("location")!, host).href, origin + "/@final-name");
        }
      }
    }
    const json = await handle(new Request(`${origin}/api/pages/@first-name`));
    assert.equal(json.headers.get("X-QRbek-Canonical-Path"), "/@final-name");
    assert.deepEqual(await json.json(), { ...current, expiresAt: null });
    const reader = await handle(new Request(`${origin}/@final-name`));
    assert.equal(reader.status, 200);
    assert.match(await reader.text(), /receiver-page/);
    const finite = store.create(page, "old-shop", 7);
    const finiteRead = await handle(new Request(`${origin}/api/pages/old-shop?key=${finite.accessKey}`));
    assert.equal(finiteRead.status, 200);
    assert.equal(finiteRead.headers.get("X-QRbek-Canonical-Path"), null);
    assert.equal((await handle(new Request(`${origin}/api/pages/old-shop`))).status, 404);
  } finally { store.close(); }
});

Deno.test("owner routes bind the validated operation and never grant ownership before finish", async () => {
  const { store, post } = setup();
  try {
    const op = { kind: "create", page, slug: "owned-fixture" };
    const invalid = [
      { mode: "authenticate", operation: { kind: "list", ownerId: "not-accepted" } },
      { mode: "register", operation: { kind: "list" } },
      { mode: "register", operation: { ...op, expiresInDays: 7 } },
      { mode: "register", operation: { ...op, page: { ...page, methods: [] } } },
      { mode: "authenticate", operation: { ...op, kind: "update", id: "test", revision: 0 } },
    ];
    for (const body of invalid) assert.equal((await post("start", body)).status, 400);
    assert.equal((await post("start", { mode: "register", operation: op }, "https://unrelated.example")).status, 403);
    const start = await post("start", { mode: "register", operation: op });
    assert.equal(start.status, 200);
    const { publicKey, challengeId } = await start.json();
    assert.equal(publicKey.rp.id, "qrbek.xyz");
    assert.equal(publicKey.authenticatorSelection.userVerification, "required");
    assert.equal((await post("finish", { challengeId, credential: {}, operation: op })).status, 400);
    assert.equal((await post("finish", { challengeId, credential: {} })).status, 403);
    assert.equal((await post("finish", { challengeId, credential: {} })).status, 410);
    assert.equal(store.get("@owned-fixture"), null);
    assert.equal(store.count(), 0);
  } finally { store.close(); }
});

Deno.test("only configured RP domains enable enrollment and only release apps are associated", async () => {
  const { store, post, handle } = setup("https://unrelated.example");
  try {
    assert.equal((await post("start", { mode: "authenticate", operation: { kind: "list" } })).status, 503);
    const association = (name: string, method = "GET") => handle(new Request(`${origin}/.well-known/${name}`, { method }));
    const apple = await association("apple-app-site-association");
    assert.equal(apple.status, 200);
    assert.deepEqual((await apple.json()).webcredentials.apps, ["Y8948MWVL4.kg.qrbek.QRbekIOS"]);
    const [app] = await (await association("assetlinks.json")).json();
    assert.deepEqual(app.relation, ["delegate_permission/common.get_login_creds"]);
    assert.equal(app.target.package_name, "kg.qrbek.pay");
    assert.equal(app.target.sha256_cert_fingerprints.length, 1);
    const head = await association("assetlinks.json", "HEAD");
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
  } finally { store.close(); }
});

Deno.test("expiry maintenance removes an abandoned QR draft without publishing a page", async () => {
  let clock = Date.UTC(2026, 11, 8);
  const now = () => clock;
  const store = new PageStore({ path: ":memory:", now });
  try {
    const handle = createHandler({ store, publicOrigin: origin, now });
    const response = await handle(new Request(`${origin}/api/owner/start`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode: "register", operation: { kind: "create", page } }),
    }));
    assert.equal(response.status, 200);
    const { challengeId, publicKey: { timeout: publicKeyTimeout } } = await response.json();
    const pending = store.dbForOwnership().prepare("SELECT operation FROM owner_challenges WHERE id = ?");
    assert.match(String(pending.get(challengeId)?.operation), /bakai\.app/);
    clock += publicKeyTimeout;
    store.purgeExpired();
    assert.equal(pending.get(challengeId), undefined);
    assert.equal(store.count(), 0);
  } finally { store.close(); }
});
