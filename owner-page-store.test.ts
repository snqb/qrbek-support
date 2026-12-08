import { DatabaseSync } from "node:sqlite";
import { PAGE_DAY_MS, PageStore, PageStoreError, type PageV1 } from "./page-store.ts";

const page: PageV1 = {
  v: 1, title: "First", note: "", amount: "", currency: "KGS",
  methods: [{ kind: "qr", label: "One", value: "example", bankId: "bank" }],
};
function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function failsWith(action: () => unknown, code: string): void {
  try { action(); } catch (error) {
    assert(error instanceof PageStoreError && error.code === code, `expected ${code}, got ${error}`);
    return;
  }
  throw new Error(`expected ${code}`);
}

Deno.test("managed pages retain all published addresses and isolate owners", () => {
  const store = new PageStore({ path: ":memory:" });
  try {
    assert(store.ownerList("alice").length === 0, "new owner should have no pages");
    const created = store.ownerCreate("alice", page, "first");
    assert(created.path === "/@first" && created.revision === 1, "initial address or revision wrong");
    assert(store.get(created.id) === null, "stable ID became a public address");
    const second = store.ownerUpdate("alice", created.id, 1, { ...page, title: "Second" }, "second");
    const third = store.ownerUpdate("alice", created.id, 2, { ...page, title: "Third" }, "third");
    const fourth = store.ownerUpdate("alice", created.id, 3, { ...page, title: "Fourth" }, " ");
    assert(second.path === "/@second" && third.path === "/@third" && fourth.path === third.path, "rename failed");
    for (const address of ["@first", "@second", "@third"]) {
      assert(store.get(address)?.page.title === "Fourth", `old address ${address} did not resolve to latest content`);
      assert(store.getCanonicalAddress(address) === "@third", `wrong canonical address for ${address}`);
    }
    assert(store.get("first") === null, "alias leaked into legacy namespace");
    failsWith(() => store.ownerUpdate("mallory", created.id, 4, page), "not_owned");
    failsWith(() => store.ownerUpdate("alice", created.id, 3, page, "failed"), "revision_conflict");
    assert(store.get("@failed") === null && store.get("@third")?.page.title === "Fourth", "failed update mutated state");
    failsWith(() => store.ownerCreate("mallory", page, "first"), "slug_taken");
    const back = store.ownerUpdate("alice", created.id, 4, page, "first");
    assert(back.path === "/@first" && store.getCanonicalAddress("@third") === "@first", "return to owned alias failed");
    assert(store.ownerList("mallory").length === 0 && store.ownerList("alice")[0].revision === 5, "owner list incorrect");
  } finally { store.close(); }
});

Deno.test("generated addresses, retired addresses, expiry and capacity remain distinct", () => {
  let now = Date.UTC(2026, 1, 1);
  const store = new PageStore({ path: ":memory:", maxRecords: 3, now: () => now });
  try {
    const legacy = store.create(page, "old", 1);
    const owned = store.ownerCreate("alice", page);
    const generated = owned.path.slice(3);
    assert(owned.path.startsWith("/p/") && store.get(generated)?.page.title === page.title, "generated address missing");
    assert(store.getCanonicalAddress(legacy.id) === null && legacy.accessKey !== null, "legacy page was claimed");
    const renamed = store.ownerUpdate("alice", owned.id, 1, page, "old");
    assert(renamed.path === "/@old" && store.get("old")?.accessKey === legacy.accessKey, "namespaces collided");
    const other = store.ownerCreate("bob", page, "other");
    failsWith(() => store.ownerUpdate("bob", other.id, 1, page, "old"), "slug_taken");
    failsWith(() => store.ownerCreate("bob", page), "capacity");
    now += PAGE_DAY_MS;
    assert(store.get("old") === null, "expired legacy page remained public");
    store.ownerCreate("bob", page, "new");
    store.dbForOwnership().prepare("DELETE FROM pages WHERE id = ?").run(generated);
    assert(store.get(generated) === null && store.get("@old") === null, "removed managed content remained visible");
    assert(store.getCanonicalAddress("@old") === null && store.ownerList("alice").length === 0, "removed page still managed");
    failsWith(() => store.ownerCreate("bob", page, "old"), "slug_taken");
    failsWith(() => store.ownerUpdate("alice", owned.id, 2, page), "not_owned");
  } finally { store.close(); }
});

Deno.test("version-one store migrates without claiming legacy pages and persists aliases", async () => {
  const dir = await Deno.makeTempDir({ prefix: "qrbek-owner-" });
  const path = `${dir}/pages.sqlite3`;
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE pages (id TEXT PRIMARY KEY NOT NULL, page_json TEXT NOT NULL,
    created_at TEXT NOT NULL, expires_at TEXT, access_key TEXT) STRICT;
    CREATE TABLE page_addresses (id TEXT PRIMARY KEY NOT NULL) STRICT;
    PRAGMA user_version = 1`);
  db.prepare("INSERT INTO pages VALUES (?, ?, ?, NULL, NULL)").run("@legacy", JSON.stringify(page), new Date().toISOString());
  db.prepare("INSERT INTO page_addresses VALUES (?)").run("@legacy");
  db.close();
  let store = new PageStore({ path });
  try {
    assert(store.get("@legacy")?.page.title === "First" && store.getCanonicalAddress("@legacy") === null, "legacy page changed");
    failsWith(() => store.ownerCreate("alice", page, "legacy"), "slug_taken");
    const owned = store.ownerCreate("alice", page, "one");
    store.ownerUpdate("alice", owned.id, 1, { ...page, title: "New" }, "two");
    store.close();
    store = new PageStore({ path });
    assert(store.get("@one")?.page.title === "New" && store.getCanonicalAddress("@one") === "@two", "restart lost aliases");
    assert(store.ownerList("alice")[0].id === owned.id, "restart changed identity");
  } finally {
    store.close();

    await Deno.remove(dir, { recursive: true });
  }
});
Deno.test("independent connections reject stale updates without reserving their proposed address", async () => {
  const dir = await Deno.makeTempDir({ prefix: "qrbek-owner-concurrency-" });
  const path = `${dir}/pages.sqlite3`;
  const first = new PageStore({ path });
  const second = new PageStore({ path });
  try {
    const original = first.ownerCreate("alice", page, "initial");
    const other = first.ownerCreate("bob", page, "occupied");
    failsWith(() => first.ownerUpdate("alice", original.id, 1, { ...page, title: "Lost" }, "occupied"), "slug_taken");
    assert(first.ownerList("alice")[0].revision === 1 && first.get("@initial")?.page.title === "First",
      "collision changed the page or revision");
    first.ownerUpdate("alice", original.id, 1, { ...page, title: "Winner" }, "winner");
    failsWith(() => second.ownerUpdate("alice", original.id, 1, page, "available"), "revision_conflict");
    const claimed = second.ownerCreate("bob", page, "available");
    assert(claimed.path === "/@available" && first.get("@initial")?.page.title === "Winner",
      "stale transaction reserved an address or replaced the winning update");
    assert(second.ownerList("bob").some((item) => item.id === other.id), "another owner's page disappeared");
  } finally {
    first.close();
    second.close();
    await Deno.remove(dir, { recursive: true });
  }
});
