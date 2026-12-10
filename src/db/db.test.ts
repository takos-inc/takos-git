import { describe, expect, test } from "bun:test";

import { chunkForD1In, createDbClient, D1_IN_CHUNK } from "./client.ts";
import { createFakeD1 } from "./fake.ts";
import { migrationSql } from "./migration-sql.ts";
import { buildPrincipalLiteMap } from "../features/pulls/dto.ts";

function client() {
  let clock = 1_700_000_000_000;
  const db = createFakeD1(migrationSql);
  return createDbClient(db, { now: () => clock++ });
}

describe("D1 metadata plane (fake adapter + baseline schema)", () => {
  test("loads the full baseline schema", () => {
    // Reaching here means createFakeD1(migrationSql) applied every CREATE TABLE /
    // INDEX in 0001_init.sql without error.
    const db = createFakeD1(migrationSql);
    expect(db).toBeDefined();
  });

  test("round-trips a principal → owner → repository graph", async () => {
    const db = client();
    const principalId = db.id();
    const ownerId = db.id();
    const repoId = db.id();
    const now = db.now();

    const results = await db.batch([
      {
        sql: `INSERT INTO principals (id, subject, kind, display_name, email, created_at, updated_at)
              VALUES (?, ?, 'user', ?, ?, ?, ?)`,
        params: [principalId, "sub-alice", "Alice", "alice@example.test", now, now],
      },
      {
        sql: `INSERT INTO owners (id, login, type, principal_id, created_at, updated_at)
              VALUES (?, 'alice', 'user', ?, ?, ?)`,
        params: [ownerId, principalId, now, now],
      },
      {
        sql: `INSERT INTO repositories (id, owner_id, name, storage_key, visibility, default_branch, created_at, updated_at)
              VALUES (?, ?, 'web', 'alice/web', 'public', 'main', ?, ?)`,
        params: [repoId, ownerId, now, now],
      },
    ]);

    expect(results.map(result => result.meta.changes)).toEqual([1, 1, 1]);
    const repo = await db.queryOne<{ name: string; owner_login: string; visibility: string }>(
      `SELECT r.name, r.visibility, o.login AS owner_login
         FROM repositories r JOIN owners o ON o.id = r.owner_id
        WHERE r.id = ?`,
      [repoId],
    );
    expect(repo).toMatchObject({
      name: "web",
      owner_login: "alice",
      visibility: "public",
    });

    const rows = await db.query<{ login: string }>(`SELECT login FROM owners`);
    expect(rows.map((row) => row.login)).toEqual(["alice"]);
  });

  test("enforces foreign keys like D1", async () => {
    const db = client();
    // repositories.owner_id references owners(id) — an orphan insert must fail.
    let failed = false;
    try {
      await db.run(
        `INSERT INTO repositories (id, owner_id, name, storage_key, visibility, default_branch, created_at, updated_at)
         VALUES (?, 'missing-owner', 'x', 'ghost/x', 'private', 'main', ?, ?)`,
        [db.id(), db.now(), db.now()],
      );
    } catch {
      failed = true;
    }
    expect(failed).toBe(true);
  });

  test("ULIDs are lexicographically sortable by creation time", () => {
    const db = client();
    const first = db.id();
    const second = db.id();
    expect(second > first || second.slice(0, 10) >= first.slice(0, 10)).toBe(true);
    expect(first).toHaveLength(26);
  });

  test("chunkForD1In keeps IN queries under D1's 100-bound-parameter ceiling", async () => {
    const ids = Array.from({ length: 125 }, (_, i) => `p-${i}`);
    const chunks = chunkForD1In(ids);
    expect(chunks.length).toBe(2);
    expect(chunks[0]!.length).toBe(D1_IN_CHUNK);
    expect(chunks[1]!.length).toBe(35);

    const binding = createFakeD1(migrationSql);
    const maxObservedParams = { value: 0 };
    const guardedBinding = {
      prepare(sql: string) {
        const stmt = binding.prepare(sql);
        return {
          bind(...values: unknown[]) {
            maxObservedParams.value = Math.max(
              maxObservedParams.value,
              values.length,
            );
            if (values.length > 100) {
              throw new Error(`D1 bound parameter ceiling exceeded: ${values.length}`);
            }
            return stmt.bind(...values);
          },
          first: stmt.first.bind(stmt),
          all: stmt.all.bind(stmt),
          run: stmt.run.bind(stmt),
        };
      },
      batch: binding.batch.bind(binding),
    };
    const db = createDbClient(guardedBinding);
    const map = await buildPrincipalLiteMap(db, ids);
    expect(map.size).toBe(0);
    expect(maxObservedParams.value).toBeLessThanOrEqual(D1_IN_CHUNK);
  });
});
