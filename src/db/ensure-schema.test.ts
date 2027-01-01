import { describe, expect, test } from "bun:test";
import { createFakeD1 } from "./fake.ts";
import {
  createDbClient,
  type D1Database,
  type DbClient,
  type D1PreparedStatement,
  type D1Result,
} from "./client.ts";
import { ensureSchema, resetSchemaCacheForTests } from "./ensure-schema.ts";

type Row = Record<string, unknown>;

/** Rows of `table` after 0010: principals gain two columns, without evidence. */
function afterLatest(table: string, rows: readonly Row[]): readonly Row[] {
  return table === "principals"
    ? rows.map((row) => ({ ...row, session_verified_at: null, session_app_member: 0 }))
    : rows;
}

const LATER_OBJECTS = [
  "code_owner_logins", "personal_access_tokens", "idx_personal_access_tokens_principal",
];

/** The schema without objects later migrations created, and without 0010's columns. */
async function schemaBeforeLater(db: DbClient, alsoLater: readonly string[] = []) {
  const later = [...LATER_OBJECTS, ...alsoLater].map((name) => `'${name}'`).join(",");
  const rows = await db.query<{ name: string; sql: string }>(
    `SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name NOT IN (${later}) ORDER BY name`,
  );
  return rows.map((row) => row.name === "principals"
    ? { ...row, sql: row.sql.replace(", session_verified_at INTEGER, session_app_member INTEGER NOT NULL DEFAULT 0", "") }
    : row);
}

describe("ensureSchema", () => {
  test("applies the baseline schema to an empty D1", async () => {
    resetSchemaCacheForTests();
    const fake = createFakeD1(); // empty — no schema pre-loaded
    const db = createDbClient(fake);

    // Before: core tables do not exist.
    await expect(db.query(`SELECT id FROM repositories`)).rejects.toThrow();

    await ensureSchema(fake);

    // After: schema is present and usable end-to-end.
    const now = db.now();
    await db.run(
      `INSERT INTO principals (id, subject, kind, created_at, updated_at) VALUES ('p1','sub','user',?,?)`,
      [now, now],
    );
    const p = await db.queryOne<{ subject: string }>(
      `SELECT subject FROM principals WHERE id = 'p1'`,
    );
    expect(p?.subject).toBe("sub");

    const ledger = await db.queryOne<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = '0001'`,
    );
    expect(ledger?.version).toBe("0001");
    const identityLedger = await db.queryOne<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = '0002'`,
    );
    expect(identityLedger?.version).toBe("0002");
    const webhookOutboxLedger = await db.queryOne<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = '0003'`,
    );
    expect(webhookOutboxLedger?.version).toBe("0003");
    const deletionLedger = await db.queryOne<{ version: string }>(
      `SELECT version FROM schema_migrations WHERE version = '0004'`,
    );
    expect(deletionLedger?.version).toBe("0004");
    expect(await db.queryOne("SELECT version FROM schema_migrations WHERE version = '0005'"))
      .toEqual({ version: "0005" });
    expect(await db.queryOne("SELECT version FROM schema_migrations WHERE version = '0006'"))
      .toEqual({ version: "0006" });
    expect(await db.queryOne("SELECT version FROM schema_migrations WHERE version = '0007'"))
      .toEqual({ version: "0007" });
    expect(await db.queryOne("SELECT version FROM schema_migrations WHERE version = '0008'"))
      .toEqual({ version: "0008" });
    expect(await db.queryOne("SELECT version FROM schema_migrations WHERE version = '0009'"))
      .toEqual({ version: "0009" });
    expect(await db.queryOne("SELECT version FROM schema_migrations WHERE version = '0010'"))
      .toEqual({ version: "0010" });
  });

  test("is idempotent — re-applying does not throw or duplicate", async () => {
    resetSchemaCacheForTests();
    const fake = createFakeD1();
    const db = createDbClient(fake);

    await ensureSchema(fake);
    resetSchemaCacheForTests(); // force a second real apply
    await ensureSchema(fake); // IF NOT EXISTS + INSERT OR IGNORE → safe

    const rows = await db.query<{ version: string }>(
      `SELECT version FROM schema_migrations`,
    );
    expect(rows.map((row) => row.version)).toEqual([
      "0001",
      "0002",
      "0003",
      "0004",
      "0005",
      "0006",
      "0007",
      "0008",
      "0009",
      "0010",
    ]);
  });

  test("upgrades an existing 0001 database without dropping principals", async () => {
    resetSchemaCacheForTests();
    const { migrations } = await import("./migration-sql.ts");
    const fake = createFakeD1(migrations[0]?.sql);
    const db = createDbClient(fake);
    const now = db.now();
    await db.run(
      `INSERT INTO principals (id, subject, kind, created_at, updated_at)
       VALUES ('legacy', 'sub-legacy', 'user', ?, ?)`,
      [now, now],
    );
    await db.run(
      `INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES ('0001', ?)`,
      [now],
    );

    await ensureSchema(fake);

    const principal = await db.queryOne<{
      id: string;
      issuer: string;
      binding_id: string;
    }>(
      `SELECT id, issuer, binding_id FROM principals WHERE id = 'legacy'`,
    );
    expect(principal).toEqual({
      id: "legacy",
      issuer: "",
      binding_id: "",
    });
  });

  test("accepts a migration batch whose commit won a concurrent race", async () => {
    resetSchemaCacheForTests();
    const fake = createFakeD1();
    let lostFirstResponse = true;
    const raced = {
      prepare: (query: string) => fake.prepare(query),
      exec: (query: string) => fake.exec(query),
      async batch<T = Record<string, unknown>>(
        statements: D1PreparedStatement[],
      ): Promise<D1Result<T>[]> {
        const result = await fake.batch<T>(statements);
        if (lostFirstResponse) {
          lostFirstResponse = false;
          throw new Error("simulated concurrent winner / lost batch response");
        }
        return result;
      },
    } satisfies D1Database;

    await ensureSchema(raced);
    const versions = await createDbClient(fake).query<{ version: string }>(
      `SELECT version FROM schema_migrations ORDER BY version`,
    );
    expect(versions.map((row) => row.version)).toEqual([
      "0001",
      "0002",
      "0003",
      "0004",
      "0005",
      "0006",
      "0007",
      "0008",
      "0009",
      "0010",
    ]);
  });

  test("additively upgrades populated0004 without changing legacy rows or FK behavior", async () => {
    resetSchemaCacheForTests();
    const { migrations } = await import("./migration-sql.ts");
    const previous = migrations.filter(m => m.version <= "0004").map(m =>
      `${m.sql}\nINSERT INTO schema_migrations (version, applied_at) VALUES ('${m.version}', 1);`).join("\n");
    const fake = createFakeD1(previous), db = createDbClient(fake);
    await db.batch([
      { sql: "INSERT INTO principals (id, subject, kind, created_at, updated_at) VALUES ('p','legacy','user',1,1)" },
      { sql: "INSERT INTO owners (id, login, type, principal_id, created_at, updated_at) VALUES ('o','legacy','user','p',1,1)" },
      { sql: "INSERT INTO repositories (id, owner_id, name, storage_key, created_at, updated_at) VALUES ('r','o','repo','legacy/repo',1,1)" },
      { sql: "INSERT INTO issues (id, repo_id, number, title, comment_count, created_at, updated_at) VALUES ('i','r',1,'existing',1,1,1)" },
      { sql: "INSERT INTO issue_comments (id, issue_id, author_id, body, created_at, updated_at) VALUES ('c','i','p','keep this',1,1)" },
    ]);
    const tables = ["principals", "owners", "repositories", "issues", "issue_comments", "schema_migrations"];
    const before = await Promise.all(tables.map(t => db.query(`SELECT * FROM ${t}`)));
    await ensureSchema(fake);
    for (let n = 0; n < tables.length - 1; n++) expect(await db.query(`SELECT * FROM ${tables[n]}`)).toEqual(afterLatest(tables[n]!, before[n]!));
    expect((await db.query<{ version: string }>("SELECT version FROM schema_migrations ORDER BY version")).map(r => r.version))
      .toEqual(["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0010"]);
    expect(await db.query("SELECT * FROM issue_comment_submissions")).toEqual([]);
    expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
    // The old unkeyed writer's SQL continues to work after the additive change.
    await db.run("INSERT INTO issue_comments (id, issue_id, author_id, body, created_at, updated_at) VALUES ('new','i','p','legacy write',2,2)");
    expect((await db.query("SELECT id FROM issue_comments"))).toHaveLength(2);
    await db.run("DELETE FROM issues WHERE id = 'i'");
    expect(await db.query("SELECT id FROM issue_comments")).toEqual([]);
  });

  test("0005 comment receipt and metadata survive the0006 additive upgrade", async () => {
    resetSchemaCacheForTests();
    const { migrations } = await import("./migration-sql.ts");
    const previous = migrations.filter(m => m.version <= "0005").map(m =>
      `${m.sql}\nINSERT INTO schema_migrations (version, applied_at) VALUES ('${m.version}', 1);`).join("\n");
    const fake = createFakeD1(previous), db = createDbClient(fake);
    await db.batch([
      { sql: "INSERT INTO principals (id, subject, kind, created_at, updated_at) VALUES ('p','legacy','user',1,1)" },
      { sql: "INSERT INTO owners (id, login, type, principal_id, created_at, updated_at) VALUES ('o','legacy','user','p',1,1)" },
      { sql: "INSERT INTO repositories (id, owner_id, name, storage_key, created_at, updated_at) VALUES ('r','o','repo','legacy/repo',1,1)" },
      { sql: "INSERT INTO issues (id, repo_id, number, title, created_at, updated_at) VALUES ('i','r',1,'keep this',1,1)" },
    ]);
    const { createCommentSubmission } = await import("../features/issues/store.ts");
    await createCommentSubmission(db, "i", "p", "original", "legacy-key");
    const tables = ["principals", "owners", "repositories", "issues", "issue_comments", "issue_comment_submissions"];
    const before = await Promise.all(tables.map(t => db.query(`SELECT * FROM ${t}`)));
    await ensureSchema(fake);
    for (let n = 0; n < tables.length; n++) expect(await db.query(`SELECT * FROM ${tables[n]}`)).toEqual(afterLatest(tables[n]!, before[n]!));
    expect(await db.query("SELECT * FROM issue_submissions")).toEqual([]);
    expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
  });

  test("0007 preserves populated0006 and both older submission receipts", async () => {
    resetSchemaCacheForTests();
    const { migrations } = await import("./migration-sql.ts");
    const previous = migrations.filter(m => m.version <= "0006").map(m => `${m.sql}\nINSERT INTO schema_migrations (version,applied_at) VALUES ('${m.version}',1);`).join("\n");
    const fake = createFakeD1(previous), db = createDbClient(fake);
    try {
      await db.batch([
        { sql: "INSERT INTO principals (id,subject,kind,created_at,updated_at) VALUES ('p','legacy','user',1,1)" },
        { sql: "INSERT INTO owners (id,login,type,principal_id,created_at,updated_at) VALUES ('o','legacy','user','p',1,1)" },
        { sql: "INSERT INTO repositories (id,owner_id,name,storage_key,created_at,updated_at) VALUES ('r','o','repo','legacy/repo',1,1)" },
        { sql: "INSERT INTO issues (id,repo_id,number,title,is_pull_request,created_at,updated_at) VALUES ('i','r',1,'legacy PR',1,1,1)" },
        { sql: "INSERT INTO pull_requests (id,issue_id,repo_id,head_repo_id,head_ref,head_sha,base_repo_id,base_ref,base_sha,created_at,updated_at) VALUES ('pr','i','r','r','feature','old-head','r','main','old-base',1,1)" },
        { sql: "INSERT INTO repo_counters (repo_id,scope,next_value) VALUES ('r','issue',2)" },
      ]);
      const { createCommentSubmission, createIssueSubmission } = await import("../features/issues/store.ts");
      await createCommentSubmission(db, "i", "p", "old comment", "old-comment-key");
      await createIssueSubmission(db, "r", { title: "old Issue", body: "keep", authorId: "p", milestoneId: null, labelIds: [], assigneeIds: [] }, "old-issue-key", { title: "old Issue", body: "keep", labels: [], assignees: [], milestone: null });
      const tables = ["principals", "owners", "repositories", "issues", "pull_requests", "repo_counters", "issue_comments", "issue_comment_submissions", "issue_submissions"];
      const before = await Promise.all(tables.map(t => db.query(`SELECT * FROM ${t}`)));
      const schema = await db.query<{ name: string; sql: string }>("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
      await ensureSchema(fake);
      for (let n = 0; n < tables.length; n++) expect(await db.query(`SELECT * FROM ${tables[n]}`)).toEqual(afterLatest(tables[n]!, before[n]!));
      expect(await schemaBeforeLater(db, ["pull_request_submissions", "pull_review_submissions"])).toEqual(schema);
      expect(await db.query("SELECT * FROM pull_request_submissions")).toEqual([]);
      expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
    } finally { fake.db.close(); }
  });

  test("0008 preserves populated0007 reviews, receipts and schema while adding empty review custody", async () => {
    resetSchemaCacheForTests();
    const { migrations } = await import("./migration-sql.ts");
    const previous = migrations.filter(m => m.version <= "0007").map(m =>
      `${m.sql}\nINSERT INTO schema_migrations (version,applied_at) VALUES ('${m.version}',1);`).join("\n");
    const fake = createFakeD1(previous), db = createDbClient(fake);
    try {
      await db.batch([
        { sql: "INSERT INTO principals (id,subject,kind,created_at,updated_at) VALUES ('p','legacy','user',1,1)" },
        { sql: "INSERT INTO owners (id,login,type,principal_id,created_at,updated_at) VALUES ('o','legacy','user','p',1,1)" },
        { sql: "INSERT INTO repositories (id,owner_id,name,storage_key,created_at,updated_at) VALUES ('r','o','repo','legacy/repo',1,1)" },
        { sql: "INSERT INTO issues (id,repo_id,number,title,is_pull_request,created_at,updated_at) VALUES ('i','r',1,'legacy PR',1,1,1)" },
        { sql: "INSERT INTO pull_requests (id,issue_id,repo_id,head_repo_id,head_ref,head_sha,base_repo_id,base_ref,base_sha,created_at,updated_at) VALUES ('pr','i','r','r','topic','old-head','r','main','old-base',1,1)" },
        { sql: "INSERT INTO pr_reviews (id,pr_id,reviewer_id,state,body,commit_sha,submitted_at,created_at) VALUES ('review','pr','p','commented','preserved review','old-head',1,1)" },
        { sql: "INSERT INTO pull_request_submissions (repo_id,principal_id,key_hash,request_hash,pr_id,issue_id,pr_number,created_at,creation_metadata) VALUES ('r','p','old-key-hash','old-request-hash','pr','i',1,1,'{\"legacy\":true}')" },
      ]);
      const tables = ["principals", "owners", "repositories", "issues", "pull_requests", "pr_reviews", "pull_request_submissions", "issue_submissions", "issue_comment_submissions"];
      const before = await Promise.all(tables.map(t => db.query(`SELECT * FROM ${t}`)));
      const schema = await db.query<{ name: string; sql: string }>("SELECT name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name");
      await ensureSchema(fake);
      for (let n = 0; n < tables.length; n++) expect(await db.query(`SELECT * FROM ${tables[n]}`)).toEqual(afterLatest(tables[n]!, before[n]!));
      expect(await schemaBeforeLater(db, ["pull_review_submissions"])).toEqual(schema);
      expect(await db.query("SELECT * FROM pull_review_submissions")).toEqual([]);
      expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
    } finally { fake.db.close(); }
  });

  test("0009 binds held personal logins to their principal and changes no existing row", async () => {
    resetSchemaCacheForTests();
    const { migrations } = await import("./migration-sql.ts");
    const previous = migrations.filter(m => m.version <= "0008").map(m =>
      `${m.sql}\nINSERT INTO schema_migrations (version,applied_at) VALUES ('${m.version}',1);`).join("\n");
    const fake = createFakeD1(previous), db = createDbClient(fake);
    try {
      await db.batch([
        { sql: "INSERT INTO principals (id,subject,kind,created_at,updated_at) VALUES ('p','sub-p','user',1,1)" },
        { sql: "INSERT INTO owners (id,login,type,principal_id,created_at,updated_at) VALUES ('o1','Held','user','p',1,1)" },
        { sql: "INSERT INTO owners (id,login,type,principal_id,created_at,updated_at) VALUES ('o2','unowned','user',NULL,1,1)" },
        { sql: "INSERT INTO owners (id,login,type,principal_id,created_at,updated_at) VALUES ('o3','acme','org',NULL,1,1)" },
      ]);
      const before = await Promise.all(["principals", "owners"].map(t => db.query(`SELECT * FROM ${t}`)));
      await ensureSchema(fake);
      expect(await Promise.all(["principals", "owners"].map(t => db.query(`SELECT * FROM ${t}`))))
        .toEqual([afterLatest("principals", before[0]!), before[1]!] as Row[][]);
      expect(await db.query("SELECT login, principal_id FROM code_owner_logins")).toEqual([{ login: "Held", principal_id: "p" }]);
      // A login claimed after the upgrade, also by a worker that predates 0009, is not bound.
      await db.run("INSERT INTO owners (id,login,type,principal_id,created_at,updated_at) VALUES ('o4','later','user','p',2,2)");
      expect(await db.query("SELECT login FROM code_owner_logins")).toEqual([{ login: "Held" }]);
      expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
    } finally { fake.db.close(); }
  });

  test("0010 adds tokens beside existing data, and v0.6.6 keeps working on the new schema", async () => {
    resetSchemaCacheForTests();
    const { migrations } = await import("./migration-sql.ts");
    const previous = migrations.filter(m => m.version <= "0009").map(m =>
      `${m.sql}\nINSERT INTO schema_migrations (version,applied_at) VALUES ('${m.version}',1);`).join("\n");
    const fake = createFakeD1(previous), db = createDbClient(fake);
    // The statements v0.6.6 runs for every signed-in request, word for word.
    const adopt = `UPDATE principals
          SET issuer = ?, binding_id = ?, display_name = COALESCE(?, display_name),
              email = COALESCE(?, email), updated_at = ?
        WHERE id = (
          SELECT id FROM principals
           WHERE issuer = '' AND subject = ? AND binding_id = '' AND kind = ?
           LIMIT 1
        )
          AND NOT EXISTS (
            SELECT 1 FROM principals
             WHERE issuer = ? AND subject = ? AND binding_id = ?
          )`;
    const upsert = `INSERT INTO principals
          (id, issuer, subject, binding_id, kind, display_name, email, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(issuer, subject, binding_id) DO UPDATE SET
          display_name = COALESCE(excluded.display_name, principals.display_name),
          email = COALESCE(excluded.email, principals.email),
          updated_at = excluded.updated_at
       RETURNING id, issuer, subject, binding_id, kind, display_name, email`;
    const issuer = "https://accounts.example";
    const oldWorkerSignIn = async (subject: string, now: number) => {
      await db.run(adopt, [issuer, "", null, null, now, subject, "user", issuer, subject, ""]);
      return db.queryOne<{ id: string }>(upsert, [`new-${subject}`, issuer, subject, "", "user", null, null, now, now]);
    };
    try {
      await oldWorkerSignIn("sub-person", 1);
      await db.run("INSERT INTO owners (id,login,type,principal_id,created_at,updated_at) VALUES ('o','person','user','new-sub-person',1,1)");
      const before = await Promise.all(["principals", "owners"].map(t => db.query(`SELECT * FROM ${t}`)));
      await ensureSchema(fake);
      expect(await db.query("SELECT * FROM principals")).toEqual(afterLatest("principals", before[0]!) as Row[]);
      expect(await db.query("SELECT * FROM owners")).toEqual(before[1]!);
      expect(await db.query("SELECT * FROM personal_access_tokens")).toEqual([]);

      const { upsertPrincipal } = await import("../auth/acl.ts");
      const { createAccessToken, listAccessTokens, verifyAccessToken } = await import("../auth/access-tokens.ts");
      const person = await upsertPrincipal(db, {
        issuer, subject: "sub-person", kind: "user", appRole: "member", accountsVerified: true,
      });
      expect(person.id).toBe("new-sub-person");
      const created = await createAccessToken(db, person.id, { name: "laptop", permission: "read", lifetimeDays: 30 });
      expect(await verifyAccessToken(db, created!.value, issuer)).not.toBeNull();

      // An old Worker that serves this person, or a new one, changes no token.
      expect((await oldWorkerSignIn("sub-person", 2))?.id).toBe("new-sub-person");
      expect((await oldWorkerSignIn("sub-other", 2))?.id).toBe("new-sub-other");
      expect(await verifyAccessToken(db, created!.value, issuer)).not.toBeNull();
      expect(await listAccessTokens(db, "new-sub-other")).toEqual([]);

      expect(await db.query("PRAGMA foreign_key_check")).toEqual([]);
      await db.run("DELETE FROM principals WHERE id = 'new-sub-person'");
      expect(await db.query("SELECT * FROM personal_access_tokens")).toEqual([]);
    } finally { fake.db.close(); }
  });

  test("caches per isolate — second call does not re-apply", async () => {
    resetSchemaCacheForTests();
    const fake = createFakeD1();
    await ensureSchema(fake);

    // A second binding is NOT migrated while the cache is warm — proving the apply
    // ran once, not on every call.
    const other = createFakeD1();
    await ensureSchema(other);
    await expect(
      createDbClient(other).query(`SELECT version FROM schema_migrations`),
    ).rejects.toThrow();
  });
});
