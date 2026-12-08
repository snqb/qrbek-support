import type { DatabaseSync } from "node:sqlite";
import { PAGE_ID_PATTERN, PageStoreError, type PageV1 } from "./page-store.ts";

export type ManagedPage = {
  id: string;
  revision: number;
  path: string;
  page: PageV1;
  expiresAt: null;
};

type ManagedRow = {
  id: string;
  revision: number;
  current_address: string;
  page_id: string;
  page_json: string;
};

const randomId = () => crypto.randomUUID().replaceAll("-", "");
const pathFor = (address: string) => address.startsWith("@") ? `/${address}` : `/p/${address}`;
const record = (row: ManagedRow): ManagedPage => ({
  id: row.id,
  revision: Number(row.revision),
  path: pathFor(row.current_address),
  page: JSON.parse(row.page_json) as PageV1,
  expiresAt: null,
});
const addressFor = (slug?: string): string | undefined => {
  const value = slug?.trim();
  if (!value) return undefined;
  if (!PAGE_ID_PATTERN.test(value)) throw new Error("invalid page id");
  return `@${value}`;
};

function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("SAVEPOINT owner_page_store");
  try {
    const result = operation();
    db.exec("RELEASE owner_page_store");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK TO owner_page_store; RELEASE owner_page_store"); } catch { /* Preserve the original failure. */ }
    throw error;
  }
}

export class OwnerPageStore {
  constructor(private readonly db: DatabaseSync, private readonly maxRecords: number,
    private readonly now: () => number) {}

  create(ownerId: string, page: PageV1, slug?: string): ManagedPage {
    const requested = addressFor(slug);
    const serialized = JSON.stringify(page);
    for (let attempt = 0; attempt < (requested ? 1 : 8); attempt++) {
      const address = requested ?? randomId();
      const id = randomId();
      try {
        return transaction(this.db, () => {
          const count = this.db.prepare("SELECT COUNT(*) AS count FROM pages WHERE expires_at IS NULL OR expires_at > ?")
            .get(new Date(this.now()).toISOString()) as { count: number };
          if (Number(count.count) >= this.maxRecords) throw new PageStoreError("capacity");
          if (!this.db.prepare("INSERT INTO page_addresses (id) VALUES (?) ON CONFLICT DO NOTHING").run(address).changes) {
            throw new PageStoreError("slug_taken");
          }
          this.db.prepare("INSERT INTO pages (id, page_json, created_at, expires_at, access_key) VALUES (?, ?, ?, NULL, NULL)")
            .run(address, serialized, new Date(this.now()).toISOString());
          this.db.prepare("INSERT INTO owner_pages (id, owner_id, page_id, current_address, revision) VALUES (?, ?, ?, ?, 1)")
            .run(id, ownerId, address, address);
          this.db.prepare("INSERT INTO owner_page_addresses (address, owner_page_id) VALUES (?, ?)").run(address, id);
          return { id, revision: 1, path: pathFor(address), page, expiresAt: null };
        });
      } catch (error) {
        if (!requested && error instanceof PageStoreError && error.code === "slug_taken") continue;
        throw error;
      }
    }
    throw new Error("could not allocate page id");
  }

  update(ownerId: string, id: string, revision: number, page: PageV1, slug?: string): ManagedPage {
    const requested = addressFor(slug);
    return transaction(this.db, () => {
      const row = this.db.prepare(`SELECT o.id, o.revision, o.current_address, o.page_id, p.page_json
        FROM owner_pages o JOIN pages p ON p.id = o.page_id
        WHERE o.id = ? AND o.owner_id = ? AND p.expires_at IS NULL`).get(id, ownerId) as ManagedRow | undefined;
      if (!row) throw new PageStoreError("not_owned");
      if (!Number.isSafeInteger(revision) || revision < 1 || Number(row.revision) !== revision) {
        throw new PageStoreError("revision_conflict");
      }
      const address = requested ?? row.current_address;
      if (address !== row.current_address) {
        const existing = this.db.prepare("SELECT owner_page_id FROM owner_page_addresses WHERE address = ?")
          .get(address) as { owner_page_id: string } | undefined;
        if (existing && existing.owner_page_id !== id) throw new PageStoreError("slug_taken");
        if (!existing) {
          if (!this.db.prepare("INSERT INTO page_addresses (id) VALUES (?) ON CONFLICT DO NOTHING").run(address).changes) {
            throw new PageStoreError("slug_taken");
          }
          this.db.prepare("INSERT INTO owner_page_addresses (address, owner_page_id) VALUES (?, ?)").run(address, id);
        }
      }
      this.db.prepare("UPDATE pages SET page_json = ? WHERE id = ?").run(JSON.stringify(page), row.page_id);
      this.db.prepare("UPDATE owner_pages SET current_address = ?, revision = revision + 1 WHERE id = ?")
        .run(address, id);
      return { id, revision: revision + 1, path: pathFor(address), page, expiresAt: null };
    });
  }

  list(ownerId: string): ManagedPage[] {
    return (this.db.prepare(`SELECT o.id, o.revision, o.current_address, o.page_id, p.page_json
      FROM owner_pages o JOIN pages p ON p.id = o.page_id
      WHERE o.owner_id = ? AND p.expires_at IS NULL ORDER BY p.created_at, o.id`).all(ownerId) as ManagedRow[]).map(record);
  }

  delete(ownerId: string): { deleted: true } {
    return transaction(this.db, () => {
      // An assertion has no verified owner yet, but these operations identify
      // this owner or one of its pages and may contain a private page draft.
      this.db.prepare(`DELETE FROM owner_challenges WHERE owner_id = ? OR
        (json_extract(operation, '$.kind') = 'delete-owner' AND json_extract(operation, '$.ownerId') = ?) OR
        (json_extract(operation, '$.kind') = 'update' AND json_extract(operation, '$.id') IN
          (SELECT id FROM owner_pages WHERE owner_id = ?))`).run(ownerId, ownerId, ownerId);
      this.db.prepare(`DELETE FROM owner_page_addresses WHERE owner_page_id IN
        (SELECT id FROM owner_pages WHERE owner_id = ?)`).run(ownerId);
      this.db.prepare(`DELETE FROM pages WHERE id IN
        (SELECT page_id FROM owner_pages WHERE owner_id = ?)`).run(ownerId);
      this.db.prepare("DELETE FROM owner_pages WHERE owner_id = ?").run(ownerId);
      this.db.prepare("DELETE FROM owner_credentials WHERE owner_id = ?").run(ownerId);
      // Truly unbound list/create challenges cannot be attributed to an owner;
      // their drafts expire normally after five minutes.
      return { deleted: true };
    });
  }

  canonicalAddress(address: string): string | null {
    const row = this.db.prepare(`SELECT o.current_address FROM owner_page_addresses a
      JOIN owner_pages o ON o.id = a.owner_page_id JOIN pages p ON p.id = o.page_id
      WHERE a.address = ? AND p.expires_at IS NULL`).get(address) as { current_address: string } | undefined;
    return row?.current_address ?? null;
  }

  pageIdForAddress(address: string): string | null {
    const row = this.db.prepare(`SELECT o.page_id FROM owner_page_addresses a
      JOIN owner_pages o ON o.id = a.owner_page_id JOIN pages p ON p.id = o.page_id
      WHERE a.address = ? AND p.expires_at IS NULL`).get(address) as { page_id: string } | undefined;
    return row?.page_id ?? null;
  }
}
