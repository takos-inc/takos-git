import { describe, expect, test } from "bun:test";

import { RouteRegistry, type RouterEnv } from "../../router.ts";
import { registerRepoRoutes } from "./routes.ts";
import {
  get,
  interfaceUserInfoFetch,
  jsonRequest,
  makeEnv,
  seedOwner,
  seedPrincipal,
  TEST_ISSUER,
} from "./testkit.ts";
import {
  authorizeRepo,
  upsertPrincipal,
  type RepoAclRow,
} from "../../auth/acl.ts";
import {
  SCOPES,
  type AuthContext,
  type Principal,
} from "../../contract/v1.ts";
import { resolveRepoRow } from "../../auth/acl.ts";
import type { DbClient } from "../../db/client.ts";
import type { OAuthFetch } from "../../browser-auth.ts";

function router(): RouteRegistry {
  const reg = new RouteRegistry();
  registerRepoRoutes(reg);
  return reg;
}

async function dispatch(
  reg: RouteRegistry,
  request: Request,
  env: RouterEnv,
  fetchMock: OAuthFetch,
): Promise<Response> {
  const res = await reg.handle({ request, env, interfaceUserInfoFetch: fetchMock });
  if (!res) throw new Error("route was not handled");
  return res;
}

const tokens = interfaceUserInfoFetch({
  taksrv_alice_w: { scope: "source.git.hosting.write", subject: "sub-alice" },
  taksrv_alice_a: { scope: "source.git.hosting.admin", subject: "sub-alice" },
  taksrv_carol_a: { scope: "source.git.hosting.admin", subject: "sub-carol" },
});

function browserCtx(principal: Principal): AuthContext {
  return { principal, channel: "browser", scopes: new Set(Object.values(SCOPES)) };
}

async function seedRule(
  db: DbClient,
  repoId: string,
  fields: Partial<{
    pattern: string;
    required_reviews: number;
    require_code_owner: number;
    required_status_checks: string | null;
    strict_status_checks: number;
    restrict_push: number;
    push_allowlist: string | null;
    enforce_admins: number;
  }>,
): Promise<void> {
  const now = db.now();
  await db.run(
    `INSERT INTO branch_protection_rules
       (id, repo_id, pattern, required_reviews, require_code_owner,
        required_status_checks, strict_status_checks, restrict_push,
        push_allowlist, enforce_admins, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      db.id(),
      repoId,
      fields.pattern ?? "main",
      fields.required_reviews ?? 0,
      fields.require_code_owner ?? 0,
      fields.required_status_checks ?? null,
      fields.strict_status_checks ?? 0,
      fields.restrict_push ?? 0,
      fields.push_allowlist ?? null,
      fields.enforce_admins ?? 0,
      now,
      now,
    ],
  );
}

describe("branch protection CRUD via router", () => {
  test("owner creates/lists/deletes a rule; a maintainer may list but not mutate", async () => {
    const handle = makeEnv();
    const reg = router();
    await dispatch(
      reg,
      jsonRequest("POST", "/api/v1/repos", { owner: "alice", name: "web", visibility: "private" }, "taksrv_alice_w"),
      handle.env,
      tokens,
    );
    // Make carol a maintainer.
    await dispatch(
      reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/collaborators/sub-carol",
        { role: "maintainer", bindingId: "binding_sub-carol" },
        "taksrv_alice_a",
      ),
      handle.env,
      tokens,
    );

    const put = await dispatch(
      reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/branch-protection/main",
        {
          requiredReviews: 2,
          dismissStaleReviews: true,
          requireCodeOwner: true,
          requiredStatusChecks: ["ci/build"],
          strictStatusChecks: true,
          enforceAdmins: true,
          restrictPush: true,
          pushAllowlist: ["p1"],
          allowForcePush: true,
          allowDeletions: true,
        },
        "taksrv_alice_a",
      ),
      handle.env,
      tokens,
    );
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({
      rule: {
        pattern: "main",
        requiredReviews: 2,
        dismissStaleReviews: true,
        requireCodeOwner: true,
        requiredStatusChecks: ["ci/build"],
        strictStatusChecks: true,
        enforceAdmins: true,
        restrictPush: true,
        pushAllowlist: ["p1"],
        allowForcePush: true,
        allowDeletions: true,
      },
    });

    // maintainer can list.
    const list = await dispatch(reg, get("/api/v1/repos/alice/web/branch-protection", "taksrv_carol_a"), handle.env, tokens);
    expect(list.status).toBe(200);
    expect(await list.json()).toMatchObject({ rules: [{ pattern: "main" }] });

    // maintainer cannot mutate.
    const denied = await dispatch(
      reg,
      jsonRequest("DELETE", "/api/v1/repos/alice/web/branch-protection/main", undefined, "taksrv_carol_a"),
      handle.env,
      tokens,
    );
    expect(denied.status).toBe(403);

    // owner deletes.
    const removed = await dispatch(
      reg,
      jsonRequest("DELETE", "/api/v1/repos/alice/web/branch-protection/main", undefined, "taksrv_alice_a"),
      handle.env,
      tokens,
    );
    expect(removed.status).toBe(200);
  });

  test("a repository has at most 100 rules; the rules it has can always be changed and deleted", async () => {
    const handle = makeEnv();
    const reg = router();
    for (const name of ["web", "other"]) {
      await dispatch(
        reg,
        jsonRequest("POST", "/api/v1/repos", { owner: "alice", name, visibility: "private" }, "taksrv_alice_w"),
        handle.env,
        tokens,
      );
    }
    const request = async (method: string, pattern: string, body?: unknown, repo = "web") => {
      const response = await dispatch(
        reg,
        jsonRequest(method, `/api/v1/repos/alice/${repo}/branch-protection/${pattern}`, body, "taksrv_alice_a"),
        handle.env,
        tokens,
      );
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    };
    const repo = (await resolveRepoRow(handle.db, "alice", "web"))!;
    const count = async () =>
      (await handle.db.queryOne<{ n: number }>(
        `SELECT COUNT(*) AS n FROM branch_protection_rules WHERE repo_id = ?`,
        [repo.id],
      ))!.n;
    for (let index = 0; index < 98; index += 1) await seedRule(handle.db, repo.id, { pattern: `rule-${index}` });

    // Requests at the same time cannot pass the limit together.
    const together = await Promise.all(["a", "b", "c", "d"].map((pattern) => request("PUT", pattern, {})));
    expect(together.map(({ status }) => status).sort()).toEqual([200, 200, 409, 409]);
    expect(await count()).toBe(100);
    const refused = await request("PUT", "release", { restrictPush: true });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatchObject({
      code: "branch_rule_limit",
      message: expect.stringContaining("already has 100 branch protection rules. Delete one"),
    });
    expect((await request("PUT", "release", {}, "other")).status).toBe(200);

    // A repository from before the limit: nothing is lost, and nothing is stuck.
    for (let index = 98; index < 150; index += 1) await seedRule(handle.db, repo.id, { pattern: `rule-${index}` });
    expect(await count()).toBe(152);
    const edited = await request("PUT", "rule-149", { restrictPush: true, enforceAdmins: true });
    expect([edited.status, edited.body.rule.restrictPush]).toEqual([200, true]);
    const alice = (await handle.db.queryOne<Principal>(`SELECT * FROM principals WHERE subject = 'sub-alice'`))!;
    const push = (ref: string) =>
      authorizeRepo(handle.db, browserCtx(alice), "alice", "web", "contents.write", { ref });
    expect((await push("refs/heads/rule-149")).allow).toBe(false);
    expect((await push("refs/heads/free")).allow).toBe(true);
    expect((await request("DELETE", "rule-149")).status).toBe(200);
    expect(await count()).toBe(151);
    expect((await request("PUT", "release", {})).status).toBe(409);
  });
});

describe("checkBranchProtection enforcement (via authorizeRepo)", () => {
  async function setup(): Promise<{
    db: DbClient;
    repo: RepoAclRow;
    alice: Principal;
  }> {
    const handle = makeEnv();
    const alice = await upsertPrincipal(handle.db, {
      issuer: TEST_ISSUER,
      subject: "sub-alice",
      kind: "user",
    });
    const ownerId = await seedOwner(handle.db, "alice", "user", alice.id);
    const now = handle.db.now();
    const repoId = handle.db.id();
    await handle.db.run(
      `INSERT INTO repositories (id, owner_id, name, storage_key, visibility, default_branch, created_at, updated_at)
       VALUES (?, ?, 'web', 'alice/web', 'private', 'main', ?, ?)`,
      [repoId, ownerId, now, now],
    );
    const repo = (await resolveRepoRow(handle.db, "alice", "web")) as RepoAclRow;
    return { db: handle.db, repo, alice };
  }

  test("required-review rule refuses a direct push to the protected branch", async () => {
    const { db, repo, alice } = await setup();
    await seedRule(db, repo.id, { pattern: "main", required_reviews: 1, enforce_admins: 1 });
    const denied = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: "main",
    });
    expect(denied).toMatchObject({ allow: false, reason: "protected_ref" });
    // a non-matching branch is unaffected.
    const ok = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: "dev",
    });
    expect(ok).toMatchObject({ allow: true });
  });

  for (const [name, fields] of [
    ["CODEOWNERS", { require_code_owner: 1 }],
    ["required checks", { required_status_checks: '["ci/build"]' }],
    ["strict checks", { strict_status_checks: 1 }],
  ] as const) {
    test(`${name} requires a PR for direct writes but leaves other branches writable`, async () => {
      const { db, repo, alice } = await setup();
      await seedRule(db, repo.id, { ...fields, enforce_admins: 1 });
      for (const ref of ["main", "refs/heads/main"]) {
        expect(await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", { ref }))
          .toMatchObject({ allow: false, reason: "protected_ref" });
      }
      expect(await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", { ref: "dev" }))
        .toMatchObject({ allow: true });
      expect(await authorizeRepo(db, browserCtx(alice), "alice", "web", "pulls.merge", { ref: "main" }))
        .toMatchObject({ allow: true });
    });
  }

  test("admins bypass a rule unless enforce_admins is set", async () => {
    const { db, repo, alice } = await setup();
    await seedRule(db, repo.id, { pattern: "main", required_reviews: 1, enforce_admins: 0 });
    // owner ≥ maintainer → bypass.
    const ok = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: "main",
    });
    expect(ok).toMatchObject({ allow: true });
  });

  test("restrict-push denies a principal absent from the allowlist", async () => {
    const { db, repo, alice } = await setup();
    await seedRule(db, repo.id, {
      pattern: "main",
      restrict_push: 1,
      push_allowlist: JSON.stringify(["someone-else"]),
      enforce_admins: 1,
    });
    const denied = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: "main",
    });
    expect(denied).toMatchObject({ allow: false, reason: "protected_ref" });

    await db.run(`DELETE FROM branch_protection_rules WHERE repo_id = ?`, [repo.id]);
    await seedRule(db, repo.id, {
      pattern: "main",
      restrict_push: 1,
      push_allowlist: JSON.stringify([alice.id]),
      enforce_admins: 1,
    });
    const ok = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: "main",
    });
    expect(ok).toMatchObject({ allow: true });
  });

  test("a glob pattern matches release branches", async () => {
    const { db, repo, alice } = await setup();
    await seedRule(db, repo.id, { pattern: "release/*", required_reviews: 1, enforce_admins: 1 });
    const denied = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: "release/1.0",
    });
    expect(denied).toMatchObject({ allow: false, reason: "protected_ref" });
  });

  test("a glob pattern protects every branch it covers, whatever characters the name has", async () => {
    const { db, repo, alice } = await setup();
    const isProtected = async (pattern: string, ref: string) => {
      await db.run(`DELETE FROM branch_protection_rules WHERE repo_id = ?`, [repo.id]);
      await seedRule(db, repo.id, { pattern, required_reviews: 1, enforce_admins: 1 });
      const decision = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", { ref });
      return !decision.allow;
    };
    // `?` takes one character, also one outside the Basic Multilingual Plane.
    expect(await isProtected("v?", "v\u{1F680}")).toBe(true);
    expect(await isProtected("v??", "v\u{1F680}")).toBe(false);
    // A Git branch name may contain U+2028; `**` has to cover it too.
    expect(await isProtected("release/**", "release/1\u20280")).toBe(true);
    expect(await isProtected("release/**", "hotfix/1\u20280")).toBe(false);
  });

  test("a rule with many wildcards is evaluated at once", async () => {
    const { db, repo, alice } = await setup();
    // A backtracking expression needs about a minute for this pair.
    await seedRule(db, repo.id, { pattern: `${"a*".repeat(14)}b`, required_reviews: 1, enforce_admins: 1 });
    const started = performance.now();
    const ok = await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: `${"a".repeat(40)}c`,
    });
    expect(performance.now() - started).toBeLessThan(3_000);
    expect(ok).toMatchObject({ allow: true });
    expect(await authorizeRepo(db, browserCtx(alice), "alice", "web", "contents.write", {
      ref: `${"a".repeat(40)}b`,
    })).toMatchObject({ allow: false, reason: "protected_ref" });
  });
});
