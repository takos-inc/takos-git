import { describe, expect, test } from "bun:test";

import { RouteRegistry, type RouterEnv } from "../../router.ts";
import { registerRepoRoutes } from "../repos/routes.ts";
import { registerPullRoutes } from "./routes.ts";
import {
  get,
  interfaceUserInfoFetch,
  jsonRequest,
  makeEnv,
  type TestEnvHandle,
} from "../repos/testkit.ts";
import type { OAuthFetch } from "../../browser-auth.ts";
import { repositoryObjectStore } from "../../git/repo-object-store.ts";
import { readRepoRefs, writeRepoRefs } from "../../git/refs-store.ts";
import { getObjectKey, putBlob, putCommit, putObject, getCommitData } from "../../git/object-store.ts";
import { concatBytes, hexToBytes } from "../../git/sha1.ts";
import { buildTreeFromPaths, flattenTree } from "../../git/tree-ops.ts";
import type { GitSignature } from "../../git/git-objects.ts";
import type { ObjectStoreBinding } from "../../git/types.ts";
import { codePoints, compileGlob, matchesGlob } from "../../glob-match.ts";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

const tokens = interfaceUserInfoFetch({
  taksrv_alice_w: { scope: "source.git.hosting.write", subject: "sub-alice" },
  taksrv_alice_r: { scope: "source.git.hosting.read", subject: "sub-alice" },
  taksrv_alice_a: { scope: "source.git.hosting.admin", subject: "sub-alice" },
  taksrv_bob_w: { scope: "source.git.hosting.write", subject: "sub-bob" },
  taksrv_bob_r: { scope: "source.git.hosting.read", subject: "sub-bob" },
  taksrv_bob_a: { scope: "source.git.hosting.admin", subject: "sub-bob" },
  taksrv_carol_w: { scope: "source.git.hosting.write", subject: "sub-carol" },
  taksrv_carol_r: { scope: "source.git.hosting.read", subject: "sub-carol" },
});

function router(): RouteRegistry {
  const reg = new RouteRegistry();
  registerRepoRoutes(reg);
  registerPullRoutes(reg);
  return reg;
}

async function dispatch(
  reg: RouteRegistry,
  request: Request,
  env: RouterEnv,
  fetchMock: OAuthFetch = tokens,
): Promise<Response> {
  const res = await reg.handle({ request, env, interfaceUserInfoFetch: fetchMock });
  if (!res) throw new Error(`route was not handled: ${request.method} ${request.url}`);
  return res;
}

const SIG: GitSignature = { name: "Tester", email: "t@example", timestamp: 1_700_000_000, tzOffset: "+0000" };

/** Create a commit that overlays `files` on `parentSha`'s tree; returns its sha. */
async function addCommit(
  objects: ObjectStoreBinding,
  parentSha: string | null,
  files: Array<{ path: string; content: string }>,
  message: string,
): Promise<string> {
  const map = new Map<string, { path: string; sha: string; mode: string }>();
  if (parentSha) {
    const parent = await getCommitData(objects, parentSha);
    if (parent) {
      for (const f of await flattenTree(objects, parent.tree)) {
        map.set(f.path, { path: f.path, sha: f.sha, mode: f.mode });
      }
    }
  }
  for (const file of files) {
    const sha = await putBlob(objects, new TextEncoder().encode(file.content));
    map.set(file.path, { path: file.path, sha, mode: "100644" });
  }
  const tree = await buildTreeFromPaths(objects, [...map.values()]);
  return putCommit(objects, {
    tree,
    parents: parentSha ? [parentSha] : [],
    author: SIG,
    committer: SIG,
    message,
  });
}

async function setBranch(
  bucket: ObjectStoreBinding,
  repo: string,
  name: string,
  sha: string,
  defaultBranch = "main",
): Promise<void> {
  const doc = await readRepoRefs(bucket, repo);
  const refName = `refs/heads/${name}`;
  const refs = doc.refs.filter((r) => r.name !== refName).concat([{ name: refName, sha }]);
  await writeRepoRefs(bucket, repo, { refs, defaultBranch });
}

interface Fixture {
  handle: TestEnvHandle;
  reg: RouteRegistry;
  repo: string;
  c0: string;
}

/**
 * Create a public repo owned by alice with a `main` (C0) branch. Optionally makes
 * bob a writer collaborator. Returns the R2 storage key + base commit.
 */
async function setupRepo(opts?: { visibility?: "public" | "private"; bobWriter?: boolean }): Promise<Fixture> {
  const handle = makeEnv();
  const reg = router();
  const created = await dispatch(
    reg,
    jsonRequest(
      "POST",
      "/api/v1/repos",
      { owner: "alice", name: "web", visibility: opts?.visibility ?? "public" },
      "taksrv_alice_w",
    ),
    handle.env,
  );
  expect(created.status).toBe(201);
  const repo = "alice/web";
  const objects = repositoryObjectStore(handle.env.BUCKET as ObjectStoreBinding, repo);
  const c0 = await addCommit(objects, null, [{ path: "README.md", content: "# base\n" }], "root\n");
  await setBranch(handle.env.BUCKET as ObjectStoreBinding, repo, "main", c0);

  if (opts?.bobWriter) {
    const grant = await dispatch(
      reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/collaborators/sub-bob",
        { role: "writer", bindingId: "binding_sub-bob" },
        "taksrv_alice_a",
      ),
      handle.env,
    );
    expect(grant.status).toBe(200);
  }
  return { handle, reg, repo, c0 };
}

/** Push a `feature` branch one commit ahead of `main` (fast-forwardable). */
async function pushFeatureAhead(fx: Fixture, file = "feature.txt"): Promise<string> {
  const objects = repositoryObjectStore(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
  const c1 = await addCommit(objects, fx.c0, [{ path: file, content: "hello\n" }], "feat\n");
  await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "feature", c1);
  return c1;
}

async function featureHead(fx: Fixture): Promise<string> {
  const refs = await readRepoRefs(fx.handle.env.BUCKET, fx.repo);
  return refs.refs.find(ref => ref.name === "refs/heads/feature")!.sha;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("pulls: open + read", () => {
  test("open a PR, list it, fetch detail", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);

    const opened = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "My PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(opened.status).toBe(201);
    const body = (await opened.json()) as { pull_request: { number: number; state: string; head: { ref: string }; commitsCount: number } };
    expect(body.pull_request.number).toBe(1);
    expect(body.pull_request.state).toBe("open");
    expect(body.pull_request.head.ref).toBe("feature");
    expect(body.pull_request.commitsCount).toBe(1);

    const list = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls", "taksrv_alice_r"), fx.handle.env);
    expect(list.status).toBe(200);
    const listBody = (await list.json()) as { pull_requests: unknown[] };
    expect(listBody.pull_requests).toHaveLength(1);

    const detail = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls/1", "taksrv_alice_r"), fx.handle.env);
    expect(detail.status).toBe(200);
    const detailBody = (await detail.json()) as { pull_request: { mergeable: string } };
    expect(detailBody.pull_request.mergeable).toBe("clean");
  });

  test("PR and issue share the number space (first PR is #1)", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    // Pre-consume number 1 via the shared counter (simulating an issue).
    await fx.handle.db.run(
      `INSERT INTO repo_counters (repo_id, scope, next_value) VALUES (
         (SELECT id FROM repositories WHERE storage_key = 'alice/web'), 'issue', 2)`,
    );
    const opened = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "Second", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const body = (await opened.json()) as { pull_request: { number: number } };
    expect(body.pull_request.number).toBe(2);
  });

  test("validation: missing title / branch / identical branches", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    const noTitle = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(noTitle.status).toBe(422);
    const missingHead = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "x", head: "nope", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(missingHead.status).toBe(422);
    const same = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "x", head: "main", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(same.status).toBe(422);
  });
});

describe("pulls: authorization", () => {
  test("anonymous cannot see a PR in a private repo (404)", async () => {
    const fx = await setupRepo({ visibility: "private" });
    await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "secret", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const anon = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls/1"), fx.handle.env);
    expect(anon.status).toBe(404);
    // A non-member bearer is likewise 404 (non-disclosure).
    const bob = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls/1", "taksrv_bob_r"), fx.handle.env);
    expect(bob.status).toBe(404);
  });

  test("a reader cannot merge (403 on public repo)", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    // carol has only the public reader floor.
    const merge = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_carol_w"),
      fx.handle.env,
    );
    expect(merge.status).toBe(403);
  });

  test("anonymous cannot open a PR (401)", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    const res = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "x", head: "feature", base: "main" }),
      fx.handle.env,
    );
    expect(res.status).toBe(401);
  });
});

describe("pulls: reviews + inline comments", () => {
  test("the pull-request author cannot approve their own change", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls",
        { title: "PR", head: "feature", base: "main" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );

    const review = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/reviews",
        { commitSha: await featureHead(fx), state: "approved" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(review.status).toBe(422);
    expect(
      ((await review.json()) as { error: { code: string } }).error.code,
    ).toBe("self_review");
  });

  test("submit + list a review; reader may review", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const review = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/reviews", { commitSha: await featureHead(fx), state: "approved", body: "LGTM" }, "taksrv_carol_w"),
      fx.handle.env,
    );
    expect(review.status).toBe(201);
    const list = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls/1/reviews", "taksrv_alice_r"), fx.handle.env);
    const body = (await list.json()) as { reviews: Array<{ state: string }> };
    expect(body.reviews).toHaveLength(1);
    expect(body.reviews[0].state).toBe("approved");
  });

  test("inline comment create / list / edit / delete", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const created = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/comments",
        { commitSha: await featureHead(fx), body: "nit", file_path: "feature.txt", line: 1, side: "RIGHT" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(created.status).toBe(201);
    const commentId = ((await created.json()) as { comment: { id: string } }).comment.id;

    const list = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls/1/comments", "taksrv_alice_r"), fx.handle.env);
    expect(((await list.json()) as { comments: unknown[] }).comments).toHaveLength(1);

    const edit = await dispatch(
      fx.reg,
      jsonRequest("PATCH", `/api/v1/repos/alice/web/pulls/comments/${commentId}`, { body: "updated" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(edit.status).toBe(200);
    expect(((await edit.json()) as { comment: { body: string } }).comment.body).toBe("updated");

    // carol (reader, not author) cannot delete alice's comment.
    const forbidden = await dispatch(
      fx.reg,
      jsonRequest("DELETE", `/api/v1/repos/alice/web/pulls/comments/${commentId}`, undefined, "taksrv_carol_w"),
      fx.handle.env,
    );
    expect(forbidden.status).toBe(403);

    const del = await dispatch(
      fx.reg,
      jsonRequest("DELETE", `/api/v1/repos/alice/web/pulls/comments/${commentId}`, undefined, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(del.status).toBe(200);
  });
});

describe("pulls: merge", () => {
  test("fast-forward merge advances the base ref and closes the PR", async () => {
    const fx = await setupRepo();
    const c1 = await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const merge = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(merge.status).toBe(200);
    const body = (await merge.json()) as { pull_request: { merged: boolean; state: string }; merge_commit: string };
    expect(body.pull_request.merged).toBe(true);
    expect(body.pull_request.state).toBe("closed");
    // Fast-forward: base ref now points at the feature tip.
    expect(body.merge_commit).toBe(c1);
    const refs = await readRepoRefs(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    expect(refs.refs.find((r) => r.name === "refs/heads/main")?.sha).toBe(c1);

    // Re-merging is rejected.
    const again = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(again.status).toBe(409);
  });

  test("divergent branches produce a real merge commit with two parents", async () => {
    const fx = await setupRepo();
    const objects = repositoryObjectStore(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    // main advances with its own commit; feature diverges from c0.
    const mainAdvance = await addCommit(objects, fx.c0, [{ path: "main.txt", content: "m\n" }], "main work\n");
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "main", mainAdvance);
    const feat = await addCommit(objects, fx.c0, [{ path: "feature.txt", content: "f\n" }], "feature work\n");
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "feature", feat);

    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const merge = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(merge.status).toBe(200);
    const mergeCommitSha = ((await merge.json()) as { merge_commit: string }).merge_commit;
    const mergeCommit = await getCommitData(objects, mergeCommitSha);
    expect(mergeCommit?.parents).toEqual([mainAdvance, feat]);
    const refs = await readRepoRefs(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    expect(refs.refs.find((r) => r.name === "refs/heads/main")?.sha).toBe(mergeCommitSha);
  });

  test("conflicting change is reported, then resolved via /resolve", async () => {
    const fx = await setupRepo();
    const objects = repositoryObjectStore(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    const mainAdvance = await addCommit(objects, fx.c0, [{ path: "README.md", content: "# main side\n" }], "main edit\n");
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "main", mainAdvance);
    const feat = await addCommit(objects, fx.c0, [{ path: "README.md", content: "# feature side\n" }], "feature edit\n");
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "feature", feat);

    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const conflicts = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls/1/conflicts", "taksrv_alice_r"), fx.handle.env);
    expect(conflicts.status).toBe(409);
    const conflictBody = (await conflicts.json()) as { conflicts: Array<{ path: string }> };
    expect(conflictBody.conflicts.map((c) => c.path)).toContain("README.md");

    // Auto-merge refuses.
    const autoMerge = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(autoMerge.status).toBe(409);
    expect(((await autoMerge.json()) as { error: { code: string } }).error.code).toBe("merge_conflict");

    // Resolve with an explicit blob, then it merges.
    const resolve = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/resolve",
        { resolutions: [{ path: "README.md", content: "# merged\n" }] },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(resolve.status).toBe(200);
    expect(((await resolve.json()) as { pull_request: { merged: boolean } }).pull_request.merged).toBe(true);
  });
});

describe("pulls: branch protection at merge", () => {
  test("required approvals block, then allow, the merge", async () => {
    const fx = await setupRepo();
    const c1 = await pushFeatureAhead(fx);
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules (id, repo_id, pattern, required_reviews, enforce_admins, created_at, updated_at)
       VALUES (?, ?, 'main', 1, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, now, now],
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );

    const blocked = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("review_required");

    // carol is only a public reader: her advisory approval must NOT satisfy required_reviews.
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/reviews", { commitSha: await featureHead(fx), state: "approved" }, "taksrv_carol_w"),
      fx.handle.env,
    );
    const stillBlocked = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(stillBlocked.status).toBe(403);
    expect(((await stillBlocked.json()) as { error: { code: string } }).error.code).toBe("review_required");

    // Grant carol writer role; now her approval satisfies required_reviews.
    const grant = await dispatch(
      fx.reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/collaborators/sub-carol",
        { role: "writer", bindingId: "binding_sub-carol" },
        "taksrv_alice_a",
      ),
      fx.handle.env,
    );
    expect(grant.status).toBe(200);
    const ok = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { merge_commit: string }).merge_commit).toBe(c1);
  });

  test("a changes_requested review blocks the merge only for writer+ reviewers", async () => {
    const fx = await setupRepo({ bobWriter: true });
    await pushFeatureAhead(fx);
    const grantCarol = await dispatch(
      fx.reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/collaborators/sub-carol",
        { role: "writer", bindingId: "binding_sub-carol" },
        "taksrv_alice_a",
      ),
      fx.handle.env,
    );
    expect(grantCarol.status).toBe(200);
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules (id, repo_id, pattern, required_reviews, enforce_admins, created_at, updated_at)
       VALUES (?, ?, 'main', 1, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, now, now],
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/reviews", { commitSha: await featureHead(fx), state: "approved" }, "taksrv_carol_w"),
      fx.handle.env,
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/reviews", { commitSha: await featureHead(fx), state: "changes_requested", body: "no" }, "taksrv_bob_w"),
      fx.handle.env,
    );
    const blocked = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("changes_requested");

    // Demoting bob to reader removes his veto; the merge now succeeds.
    await dispatch(
      fx.reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/collaborators/sub-bob",
        { role: "reader", bindingId: "binding_sub-bob" },
        "taksrv_alice_a",
      ),
      fx.handle.env,
    );
    const unblocked = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(unblocked.status).toBe(200);
  });

  test("revoked collaborator approval no longer satisfies required_reviews", async () => {
    const fx = await setupRepo({ bobWriter: true });
    await pushFeatureAhead(fx);
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules (id, repo_id, pattern, required_reviews, enforce_admins, created_at, updated_at)
       VALUES (?, ?, 'main', 1, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, now, now],
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/reviews", { commitSha: await featureHead(fx), state: "approved" }, "taksrv_bob_w"),
      fx.handle.env,
    );
    // Revoke bob's collaborator access before merge.
    await fx.handle.db.run(
      `DELETE FROM repo_collaborators WHERE repo_id = ? AND principal_id = (SELECT id FROM principals WHERE subject = 'sub-bob')`,
      [repoId],
    );
    const blocked = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("review_required");
  });

  test("required status check must succeed before merge", async () => {
    const fx = await setupRepo();
    const c1 = await pushFeatureAhead(fx);
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules (id, repo_id, pattern, required_status_checks, enforce_admins, created_at, updated_at)
       VALUES (?, ?, 'main', ?, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, JSON.stringify(["ci/build"]), now, now],
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    const blocked = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("required_checks_failing");

    // A failing status still blocks; a success unblocks (latest-per-context wins).
    await fx.handle.db.run(
      `INSERT INTO commit_statuses (id, repo_id, sha, context, state, created_at) VALUES (?, ?, ?, 'ci/build', 'failure', ?)`,
      [fx.handle.db.id(), repoId, c1, now],
    );
    await fx.handle.db.run(
      `INSERT INTO commit_statuses (id, repo_id, sha, context, state, created_at) VALUES (?, ?, ?, 'ci/build', 'success', ?)`,
      [fx.handle.db.id(), repoId, c1, now + 1],
    );
    const ok = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(ok.status).toBe(200);
  });

  test("dismiss_stale_reviews requires approval of the current head", async () => {
    const fx = await setupRepo();
    const c1 = await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/collaborators/sub-carol",
        { role: "writer", bindingId: "binding_sub-carol" },
        "taksrv_alice_a",
      ),
      fx.handle.env,
    );
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules
         (id, repo_id, pattern, required_reviews, dismiss_stale_reviews,
          enforce_admins, created_at, updated_at)
       VALUES (?, ?, 'main', 1, 1, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, now, now],
    );
    await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls",
        { title: "PR", head: "feature", base: "main" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/reviews",
        { commitSha: await featureHead(fx), state: "approved" },
        "taksrv_carol_w",
      ),
      fx.handle.env,
    );

    const objects = repositoryObjectStore(
      fx.handle.env.BUCKET as ObjectStoreBinding,
      fx.repo,
    );
    const c2 = await addCommit(
      objects,
      c1,
      [{ path: "later.txt", content: "later\n" }],
      "later\n",
    );
    await setBranch(
      fx.handle.env.BUCKET as ObjectStoreBinding,
      fx.repo,
      "feature",
      c2,
    );

    const blocked = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/merge",
        { merge_method: "merge" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(blocked.status).toBe(403);
    expect(
      ((await blocked.json()) as { error: { code: string } }).error.code,
    ).toBe("review_required");
  });

  test("require_code_owner accepts only an owner of every changed path", async () => {
    const fx = await setupRepo();
    const objects = repositoryObjectStore(
      fx.handle.env.BUCKET as ObjectStoreBinding,
      fx.repo,
    );
    const base = await addCommit(
      objects,
      fx.c0,
      [
        {
          path: ".github/CODEOWNERS",
          content: "*.ts @sub-carol\n",
        },
      ],
      "owners\n",
    );
    await setBranch(
      fx.handle.env.BUCKET as ObjectStoreBinding,
      fx.repo,
      "main",
      base,
    );
    const head = await addCommit(
      objects,
      base,
      [{ path: "src/app.ts", content: "export {};\n" }],
      "code\n",
    );
    await setBranch(
      fx.handle.env.BUCKET as ObjectStoreBinding,
      fx.repo,
      "feature",
      head,
    );
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules
         (id, repo_id, pattern, require_code_owner, enforce_admins,
          created_at, updated_at)
       VALUES (?, ?, 'main', 1, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, now, now],
    );
    await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls",
        { title: "PR", head: "feature", base: "main" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/reviews",
        { commitSha: await featureHead(fx), state: "approved" },
        "taksrv_bob_w",
      ),
      fx.handle.env,
    );
    const blocked = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/merge",
        { merge_method: "merge" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(blocked.status).toBe(403);
    expect(
      ((await blocked.json()) as { error: { code: string } }).error.code,
    ).toBe("code_owner_review_required");

    // carol is still only a public reader: even though she matches @sub-carol,
    // she lacks write access on the repository so CODEOWNERS must reject.
    await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/reviews",
        { commitSha: await featureHead(fx), state: "approved" },
        "taksrv_carol_w",
      ),
      fx.handle.env,
    );
    const readerBlocked = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/merge",
        { merge_method: "merge" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(readerBlocked.status).toBe(403);
    expect(
      ((await readerBlocked.json()) as { error: { code: string } }).error.code,
    ).toBe("code_owner_review_required");

    // Once carol holds writer role on the repository, her approval satisfies CODEOWNERS.
    await dispatch(
      fx.reg,
      jsonRequest(
        "PUT",
        "/api/v1/repos/alice/web/collaborators/sub-carol",
        { role: "writer", bindingId: "binding_sub-carol" },
        "taksrv_alice_a",
      ),
      fx.handle.env,
    );
    const merged = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/merge",
        { merge_method: "merge" },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(merged.status).toBe(200);
  });

  test("CODEOWNERS patterns with many wildcards are evaluated at once and keep their meaning", async () => {
    const fx = await setupRepo();
    const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
    const objects = repositoryObjectStore(bucket, fx.repo);
    const base = await addCommit(
      objects,
      fx.c0,
      [{
        path: ".github/CODEOWNERS",
        // The last line never matches; a backtracking expression needs about a
        // minute to find that out.
        content: `/docs/**/*.md @sub-carol\n${"a*".repeat(14)}b @sub-bob\n`,
      }],
      "owners\n",
    );
    await setBranch(bucket, fx.repo, "main", base);
    const name = `${"a".repeat(40)}c`;
    const merge = async (branch: string, path: string) => {
      await setBranch(bucket, fx.repo, branch, await addCommit(objects, base, [{ path, content: "x\n" }], "change\n"));
      const created = await dispatch(
        fx.reg,
        jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: branch, head: branch, base: "main" }, "taksrv_alice_w"),
        fx.handle.env,
      );
      const { pull_request: pull } = (await created.json()) as { pull_request: { number: number } };
      const started = performance.now();
      const response = await dispatch(
        fx.reg,
        jsonRequest("POST", `/api/v1/repos/alice/web/pulls/${pull.number}/merge`, { merge_method: "merge" }, "taksrv_alice_w"),
        fx.handle.env,
      );
      expect(performance.now() - started).toBeLessThan(3_000);
      return response;
    };
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules
         (id, repo_id, pattern, require_code_owner, enforce_admins, created_at, updated_at)
       VALUES (?, ?, 'main', 1, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, now, now],
    );
    // `**/` stands for zero or more directories.
    for (const [branch, path] of [["top", "docs/index.md"], ["deep", "docs/a/b/index.md"]] as const) {
      const blocked = await merge(branch, path);
      expect(blocked.status).toBe(403);
      expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("code_owner_review_required");
    }
    expect((await merge("unowned", `docs/${name}`)).status).toBe(200);
  });

  /** `main` with this CODEOWNERS, and rules for it that require a code owner. */
  async function setupCodeOwners(codeOwners: string, rules: ReadonlyArray<{ pattern: string; dismissStale?: 0 | 1 }>) {
    const fx = await setupRepo();
    const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
    const objects = repositoryObjectStore(bucket, fx.repo);
    const base = await addCommit(objects, fx.c0, [{ path: "CODEOWNERS", content: codeOwners }], "owners\n");
    await setBranch(bucket, fx.repo, "main", base);
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    for (const rule of rules) {
      await fx.handle.db.run(
        `INSERT INTO branch_protection_rules
           (id, repo_id, pattern, dismiss_stale_reviews, require_code_owner, enforce_admins, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 1, ?, ?)`,
        [fx.handle.db.id(), repoId, rule.pattern, rule.dismissStale ?? 0, now, now],
      );
    }
    const merge = async (branch: string, paths: readonly string[]) => {
      await setBranch(bucket, fx.repo, branch, await addCommit(objects, base, paths.map((path) => ({ path, content: "x\n" })), "change\n"));
      const created = await dispatch(
        fx.reg,
        jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: branch, head: branch, base: "main" }, "taksrv_alice_w"),
        fx.handle.env,
      );
      const { pull_request: pull } = (await created.json()) as { pull_request: { number: number } };
      const response = await dispatch(
        fx.reg,
        jsonRequest("POST", `/api/v1/repos/alice/web/pulls/${pull.number}/merge`, { merge_method: "merge" }, "taksrv_alice_w"),
        fx.handle.env,
      );
      const body = (await response.json()) as { error?: { code: string; message: string } };
      return { status: response.status, error: body.error };
    };
    const mainSha = async () =>
      (await readRepoRefs(bucket, fx.repo)).refs.find((ref) => ref.name === "refs/heads/main")!.sha;
    return { fx, objects, base, merge, mainSha };
  }

  test("a CODEOWNERS file that takes too much work refuses the merge, and a smaller change passes", async () => {
    // No path has an owner, so only the work can refuse this merge.
    const pattern = `*b${"*a".repeat(50)}*`;
    const name = (index: number) => `${"a".repeat(95)}${String(index).padStart(5, "0")}`;
    const work = { left: Number.MAX_SAFE_INTEGER };
    expect(matchesGlob(compileGlob(pattern), codePoints(name(0)), work)).toBe(false);
    const perComparison = Number.MAX_SAFE_INTEGER - work.left;
    const rules = 1_000;
    const files = 500_000_000 / (rules * perComparison);
    expect(files).toBeGreaterThan(50);

    const repo = await setupCodeOwners(`${pattern} @sub-bob\n`.repeat(rules), [{ pattern: "main" }]);
    const names = (count: number) => Array.from({ length: count }, (_, index) => name(index));
    const refused = await repo.merge("large", names(Math.ceil(files)));
    expect(refused).toEqual({
      status: 403,
      error: expect.objectContaining({
        code: "codeowners_too_large",
        message: expect.stringMatching(/Shorten CODEOWNERS .* or split the change/u),
      }),
    });
    expect(await repo.mainSha()).toBe(repo.base);
    expect(await repo.merge("small", names(Math.floor(files) - 1))).toEqual({ status: 200, error: undefined });
  }, 180_000);

  test("1,000 CODEOWNERS patterns with wildcards and 3,000 changed files are within the limit", async () => {
    const patterns = Array.from({ length: 1_000 }, (_, index) => `**/component-${index}/src/**/*.ts @sub-bob\n`);
    const paths = Array.from({ length: 3_000 }, (_, index) => `services/component-${1_000 + index % 50}/src/f${index}.ts`);
    const repo = await setupCodeOwners(patterns.join(""), [{ pattern: "main" }]);
    expect(await repo.merge("large", paths)).toEqual({ status: 200, error: undefined });
  }, 180_000);

  test("several rules for one branch evaluate CODEOWNERS once", async () => {
    const codeOwners = "/docs/ @sub-bob\n";
    const repo = await setupCodeOwners(codeOwners, [
      { pattern: "main" }, { pattern: "mai*" }, { pattern: "**", dismissStale: 1 },
    ]);
    const sha = await putBlob(repo.objects, new TextEncoder().encode(codeOwners));
    const bucket = repo.fx.handle.env.BUCKET as ObjectStoreBinding;
    const read = bucket.get.bind(bucket);
    let reads = 0;
    bucket.get = ((key: string, ...rest: []) => {
      if (key.endsWith(getObjectKey(sha))) reads += 1;
      return read(key, ...rest);
    }) as ObjectStoreBinding["get"];
    expect((await repo.merge("owned", ["docs/index.md"])).error?.code).toBe("code_owner_review_required");
    reads = 0;
    expect((await repo.merge("unowned", ["src/index.ts"])).status).toBe(200);
    expect(reads).toBe(1);
  });

  test("require_code_owner ignores teams without writer+ access to the repository", async () => {
    const fx = await setupRepo({ bobWriter: true });
    const objects = repositoryObjectStore(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    const base = await addCommit(
      objects,
      fx.c0,
      [{ path: ".github/CODEOWNERS", content: "*.ts @acme/sec\n" }],
      "owners\n",
    );
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "main", base);
    const head = await addCommit(objects, base, [{ path: "src/app.ts", content: "export {};\n" }], "code\n");
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "feature", head);
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const bobId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM principals WHERE subject = 'sub-bob'`,
    ))!.id;
    const now = fx.handle.db.now();
    // Create org acme + team sec with bob as member, but NO team_repo_access on alice/web.
    const orgId = fx.handle.db.id();
    const teamId = fx.handle.db.id();
    await fx.handle.db.batch([
      {
        sql: `INSERT INTO owners (id, login, type, principal_id, created_at, updated_at) VALUES (?, 'acme', 'org', NULL, ?, ?)`,
        params: [orgId, now, now],
      },
      {
        sql: `INSERT INTO teams (id, owner_id, slug, name, created_at, updated_at) VALUES (?, ?, 'sec', 'Security', ?, ?)`,
        params: [teamId, orgId, now, now],
      },
      {
        sql: `INSERT INTO team_members (team_id, principal_id, role, created_at) VALUES (?, ?, 'member', ?)`,
        params: [teamId, bobId, now],
      },
      {
        sql: `INSERT INTO branch_protection_rules (id, repo_id, pattern, require_code_owner, enforce_admins, created_at, updated_at)
              VALUES (?, ?, 'main', 1, 1, ?, ?)`,
        params: [fx.handle.db.id(), repoId, now, now],
      },
    ]);
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/reviews", { commitSha: await featureHead(fx), state: "approved" }, "taksrv_bob_w"),
      fx.handle.env,
    );
    const blocked = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(blocked.status).toBe(403);
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe("code_owner_review_required");

    // Grant @acme/sec writer access on alice/web; now bob's approval satisfies CODEOWNERS.
    await fx.handle.db.run(
      `INSERT INTO team_repo_access (team_id, repo_id, role, created_at) VALUES (?, ?, 'writer', ?)`,
      [teamId, repoId, now],
    );
    const ok = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(ok.status).toBe(200);
  });

  test("resolve rejects clean PRs, non-conflict paths, and protected branches enforcing review/code-owner/status rules", async () => {
    const fx = await setupRepo({ bobWriter: true });
    const objects = repositoryObjectStore(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    const cleanHead = await pushFeatureAhead(fx, "feature.txt");
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "Clean PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );

    // 1) Clean PR (zero conflicts) must reject /resolve attempting arbitrary writes.
    const cleanResolve = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/resolve",
        { resolutions: [{ path: ".github/CODEOWNERS", content: "* @attacker\n" }] },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(cleanResolve.status).toBe(409);
    expect(((await cleanResolve.json()) as { error: { code: string } }).error.code).toBe("no_conflicts");
    const refsAfterClean = await readRepoRefs(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    expect(refsAfterClean.refs.find((r) => r.name === "refs/heads/main")?.sha).toBe(fx.c0);
    expect(cleanHead).toBeTruthy();

    // 2) Conflicting PR rejects extra non-conflict paths in resolutions.
    const mainEdit = await addCommit(objects, fx.c0, [{ path: "README.md", content: "# main\n" }], "main edit\n");
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "main", mainEdit);
    const featEdit = await addCommit(objects, fx.c0, [{ path: "README.md", content: "# feat\n" }], "feat edit\n");
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "feature", featEdit);

    const smuggled = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/resolve",
        {
          resolutions: [
            { path: "README.md", content: "# resolved\n" },
            { path: ".github/workflows/pwn.yml", content: "on: push\n" },
          ],
        },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(smuggled.status).toBe(422);
    expect(((await smuggled.json()) as { error: { code: string } }).error.code).toBe("non_conflict_resolution");
    const refsAfterSmuggle = await readRepoRefs(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
    expect(refsAfterSmuggle.refs.find((r) => r.name === "refs/heads/main")?.sha).toBe(mainEdit);

    // 3) Protected branch enforcing required_reviews (with enforce_admins = 1) rejects /resolve
    //    even when the PR has a valid writer approval and only touches conflictPaths.
    const repoId = (await fx.handle.db.queryOne<{ id: string }>(
      `SELECT id FROM repositories WHERE storage_key = 'alice/web'`,
    ))!.id;
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO branch_protection_rules (id, repo_id, pattern, required_reviews, enforce_admins, created_at, updated_at)
       VALUES (?, ?, 'main', 1, 1, ?, ?)`,
      [fx.handle.db.id(), repoId, now, now],
    );
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/reviews", { commitSha: featEdit, state: "approved" }, "taksrv_bob_w"),
      fx.handle.env,
    );
    const protectedResolve = await dispatch(
      fx.reg,
      jsonRequest(
        "POST",
        "/api/v1/repos/alice/web/pulls/1/resolve",
        { resolutions: [{ path: "README.md", content: "# backdoored\n" }] },
        "taksrv_alice_w",
      ),
      fx.handle.env,
    );
    expect(protectedResolve.status).toBe(403);
    expect(((await protectedResolve.json()) as { error: { code: string } }).error.code).toBe("protected_resolution_disallowed");
  });
});

// ---------------------------------------------------------------------------
// Security regressions: what was approved must be what is merged
// ---------------------------------------------------------------------------

async function api(fx: Fixture, method: string, path: string, body: unknown, token: string) {
  const response = await dispatch(fx.reg, jsonRequest(method, `/api/v1/repos/alice/web${path}`, body, token), fx.handle.env);
  return { status: response.status, body: (await response.json()) as any };
}

async function protect(fx: Fixture, columns: Record<string, number>): Promise<void> {
  const repo = await fx.handle.db.queryOne<{ id: string }>(`SELECT id FROM repositories WHERE storage_key = 'alice/web'`);
  const now = fx.handle.db.now();
  const names = Object.keys(columns);
  await fx.handle.db.run(
    `INSERT INTO branch_protection_rules (id, repo_id, pattern, enforce_admins, created_at, updated_at, ${names.join(", ")})
     VALUES (?, ?, 'main', 1, ?, ?, ${names.map(() => "?").join(", ")})`,
    [fx.handle.db.id(), repo!.id, now, now, ...Object.values(columns)],
  );
}

/** Overlay raw `{path, sha, mode}` entries (symlinks, gitlinks, modes) on a parent. */
async function addEntries(
  fx: Fixture,
  parentSha: string,
  parentFiles: Array<{ path: string; content: string }>,
  entries: Array<{ path: string; sha?: string; content?: string; mode: string }>,
): Promise<string> {
  const objects = repositoryObjectStore(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo);
  const map = new Map<string, { path: string; sha: string; mode: string }>();
  for (const file of [...parentFiles.map((f) => ({ ...f, mode: "100644", sha: undefined })), ...entries]) {
    const sha = file.sha ?? (await putBlob(objects, new TextEncoder().encode(file.content)));
    map.set(file.path, { path: file.path, sha, mode: file.mode });
  }
  const tree = await buildTreeFromPaths(objects, [...map.values()]);
  return putCommit(objects, { tree, parents: [parentSha], author: SIG, committer: SIG, message: "entries\n" });
}

describe("pulls: approvals follow the change being merged", () => {
  /** main=C0; staging=C1 (never reviewed); feature=C2. PR #1 is feature -> staging. */
  async function launderingFixture(rule: Record<string, number> = { required_reviews: 1, dismiss_stale_reviews: 1, strict_status_checks: 1 }) {
    const fx = await setupRepo({ bobWriter: true });
    const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
    const objects = repositoryObjectStore(bucket, fx.repo);
    const hidden = await addCommit(objects, fx.c0, [{ path: "hidden.txt", content: "unreviewed\n" }], "hidden\n");
    const head = await addCommit(objects, hidden, [{ path: "benign.txt", content: "ok\n" }], "benign\n");
    await setBranch(bucket, fx.repo, "staging", hidden);
    await setBranch(bucket, fx.repo, "feature", head);
    await protect(fx, rule);
    expect((await api(fx, "POST", "/pulls", { title: "PR", head: "feature", base: "staging" }, "taksrv_alice_w")).status).toBe(201);
    return { ...fx, head };
  }
  const approve = (fx: Fixture & { head: string }, extra: Record<string, unknown> = {}) =>
    api(fx, "POST", "/pulls/1/reviews", { state: "approved", commitSha: fx.head, ...extra }, "taksrv_bob_w");
  const merge = (fx: Fixture) => api(fx, "POST", "/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w");

  test("retargeting the base dismisses earlier approvals; a new approval permits the merge", async () => {
    const fx = await launderingFixture();
    expect((await approve(fx)).status).toBe(201);
    expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);

    const blocked = await merge(fx);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("review_required");
    const reviews = await api(fx, "GET", "/pulls/1/reviews", undefined, "taksrv_alice_r");
    expect(reviews.body.reviews.map((r: { state: string }) => r.state)).toEqual(["dismissed"]);

    expect((await approve(fx)).status).toBe(201);
    expect((await merge(fx)).status).toBe(200);
  });

  test("retargeting away and back does not revive an approval", async () => {
    const fx = await launderingFixture();
    expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);
    expect((await approve(fx)).status).toBe(201);
    for (const base of ["staging", "main"]) {
      expect((await api(fx, "PATCH", "/pulls/1", { base }, "taksrv_alice_w")).status).toBe(200);
    }
    expect((await merge(fx)).body.error.code).toBe("review_required");
  });

  test("retargeting keeps a changes_requested verdict", async () => {
    const fx = await launderingFixture();
    expect((await api(fx, "POST", "/pulls/1/reviews", { state: "changes_requested", body: "no", commitSha: fx.head }, "taksrv_bob_w")).status).toBe(201);
    expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);
    expect((await merge(fx)).body.error.code).toBe("changes_requested");
  });

  test("editing the title or re-sending the same base keeps approvals", async () => {
    const fx = await launderingFixture();
    expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);
    expect((await approve(fx)).status).toBe(201);
    expect((await api(fx, "PATCH", "/pulls/1", { title: "Renamed", base: "main" }, "taksrv_alice_w")).status).toBe(200);
    expect((await merge(fx)).status).toBe(200);
  });

  test("the merge check ignores an approval retained by a retarget made before this version", async () => {
    const fx = await launderingFixture();
    expect((await approve(fx)).status).toBe(201);
    // Exactly the write older versions performed on retarget: no review change.
    // Routes stamp rows with the wall clock, so keep the three events apart.
    await Bun.sleep(5);
    await fx.handle.db.run(
      `UPDATE pull_requests SET base_ref = 'main', base_sha = ?, merge_base_sha = NULL, mergeable = 'unknown', updated_at = ?`,
      [fx.c0, Date.now()],
    );
    const blocked = await merge(fx);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("review_required");
    expect((await approve(fx)).status).toBe(201);
    expect((await merge(fx)).status).toBe(200);
  });

  test("a review naming the base it was read against is refused after a retarget", async () => {
    const fx = await launderingFixture();
    expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);
    const stale = await approve(fx, { baseRef: "staging" });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("base_changed");
    expect((await merge(fx)).body.error.code).toBe("review_required");
    expect((await approve(fx, { baseRef: "main" })).status).toBe(201);
    expect((await merge(fx)).status).toBe(200);
  });

  for (const keyed of [false, true]) {
    test(`a retarget racing a ${keyed ? "recoverable " : ""}review submission cannot leave an approval for the old base`, async () => {
      const fx = await launderingFixture();
      const env = fx.handle.env, bucket = env.BUCKET as ObjectStoreBinding;
      let armed = true;
      // The review handler has already loaded the PR when it reads the refs doc.
      env.BUCKET = new Proxy(bucket, {
        get(target, property) {
          const value = Reflect.get(target, property) as unknown;
          if (property !== "get") return typeof value === "function" ? value.bind(target) : value;
          return async (key: string) => {
            if (armed && key === "git/v2/refs/alice/web.json") {
              armed = false;
              expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);
            }
            return target.get(key);
          };
        },
      });
      const request = jsonRequest("POST", `/api/v1/repos/alice/web/pulls/1/reviews${keyed ? "/submissions" : ""}`,
        { state: "approved", commitSha: fx.head }, "taksrv_bob_w");
      if (keyed) request.headers.set("Idempotency-Key", "race");
      const raced = await dispatch(fx.reg, request, env);
      expect(armed).toBe(false);
      expect(raced.status).toBe(409);
      expect(((await raced.json()) as any).error.code).toBe("base_changed");
      expect(await fx.handle.db.query("SELECT id FROM pr_reviews")).toEqual([]);
      expect(await fx.handle.db.query("SELECT review_id FROM pull_review_submissions")).toEqual([]);
      expect((await merge(fx)).body.error.code).toBe("review_required");
    });
  }

  test("head updates: approvals are dropped with dismiss_stale_reviews and kept only when the rule opts out", async () => {
    for (const dismiss of [1, 0]) {
      const fx = await launderingFixture({ required_reviews: 1, dismiss_stale_reviews: dismiss });
      expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);
      expect((await approve(fx)).status).toBe(201);
      const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
      const next = await addCommit(repositoryObjectStore(bucket, fx.repo), fx.head, [{ path: "later.txt", content: "later\n" }], "later\n");
      await setBranch(bucket, fx.repo, "feature", next);
      expect((await merge(fx)).status).toBe(dismiss ? 403 : 200);
    }
  });

  test("head updates keep a changes_requested verdict until its reviewer approves", async () => {
    const fx = await launderingFixture({ required_reviews: 1, dismiss_stale_reviews: 1 });
    expect((await api(fx, "PATCH", "/pulls/1", { base: "main" }, "taksrv_alice_w")).status).toBe(200);
    expect((await api(fx, "PUT", "/collaborators/sub-carol", { role: "writer", bindingId: "binding_sub-carol" }, "taksrv_alice_a")).status).toBeLessThan(300);
    const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
    const push = async (parent: string, path: string) => {
      const next = await addCommit(repositoryObjectStore(bucket, fx.repo), parent, [{ path, content: "x\n" }], `${path}\n`);
      await setBranch(bucket, fx.repo, "feature", next);
      return next;
    };
    const review = async (state: string, commitSha: string, token: string) => {
      expect((await api(fx, "POST", "/pulls/1/reviews", { state, body: "r", commitSha }, token)).status).toBe(201);
      await Bun.sleep(2); // verdict order follows created_at
    };

    await review("changes_requested", fx.head, "taksrv_bob_w");
    const second = await push(fx.head, "second.txt");
    await review("approved", second, "taksrv_carol_w");
    const blocked = await merge(fx);
    expect(blocked.status).toBe(403);
    expect(blocked.body.error.code).toBe("changes_requested");

    // Bob's approval lifts his request for good; going stale does not revive it.
    await review("approved", second, "taksrv_bob_w");
    const third = await push(second, "third.txt");
    expect((await merge(fx)).body.error.code).toBe("review_required");
    await review("approved", third, "taksrv_carol_w");
    expect((await merge(fx)).status).toBe(200);
  });
});

describe("pulls: every changed tree entry reaches CODEOWNERS and the diff", () => {
  const OWNERS = [{ path: ".github/CODEOWNERS", content: "/secure/ @sub-carol\n" }, { path: "secure/run.sh", content: "echo ok\n" }];
  const GITLINK_A = "a".repeat(40), GITLINK_B = "b".repeat(40);
  const cases: Array<{ name: string; base?: Array<{ path: string; sha?: string; content?: string; mode: string }>; head: Array<{ path: string; sha?: string; content?: string; mode: string }>; path: string; status: string }> = [
    { name: "added symlink", head: [{ path: "secure/link", content: "../elsewhere", mode: "120000" }], path: "secure/link", status: "added" },
    { name: "retargeted symlink", base: [{ path: "secure/link", content: "a", mode: "120000" }], head: [{ path: "secure/link", content: "b", mode: "120000" }], path: "secure/link", status: "modified" },
    { name: "deleted symlink", base: [{ path: "secure/link", content: "a", mode: "120000" }], head: [], path: "secure/link", status: "deleted" },
    { name: "file replaced by a symlink with the same bytes", head: [{ path: "secure/run.sh", content: "echo ok\n", mode: "120000" }], path: "secure/run.sh", status: "modified" },
    { name: "added gitlink", head: [{ path: "secure/module", sha: GITLINK_A, mode: "160000" }], path: "secure/module", status: "added" },
    { name: "moved gitlink", base: [{ path: "secure/module", sha: GITLINK_A, mode: "160000" }], head: [{ path: "secure/module", sha: GITLINK_B, mode: "160000" }], path: "secure/module", status: "modified" },
    { name: "mode-only change", head: [{ path: "secure/run.sh", content: "echo ok\n", mode: "100755" }], path: "secure/run.sh", status: "modified" },
  ];
  for (const method of ["merge", "squash", "rebase"]) {
    for (const item of cases) {
      test(`${item.name} is shown and needs its code owner (fast-forward ${method})`, async () => {
        const fx = await setupRepo({ bobWriter: true });
        const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
        const base = await addEntries(fx, fx.c0, OWNERS, item.base ?? []);
        const head = await addEntries(fx, base, OWNERS, item.head);
        await setBranch(bucket, fx.repo, "main", base);
        await setBranch(bucket, fx.repo, "feature", head);
        await protect(fx, { require_code_owner: 1 });
        expect((await api(fx, "POST", "/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w")).status).toBe(201);
        for (const view of ["files", "diff"]) {
          const shown = await api(fx, "GET", `/pulls/1/${view}`, undefined, "taksrv_alice_r");
          expect(shown.status).toBe(200);
          expect(shown.body.files).toHaveLength(1);
          expect(shown.body.files[0]).toMatchObject({ path: item.path, status: item.status });
          expect(shown.body.files[0].oldMode !== undefined || shown.body.files[0].newMode !== undefined).toBe(true);
        }
        expect((await api(fx, "POST", "/pulls/1/reviews", { state: "approved", commitSha: head }, "taksrv_bob_w")).status).toBe(201);
        const blocked = await api(fx, "POST", "/pulls/1/merge", { merge_method: method }, "taksrv_alice_w");
        expect(blocked.status).toBe(403);
        expect(blocked.body.error).toMatchObject({ code: "code_owner_review_required", details: { paths: [item.path] } });

        await api(fx, "PUT", "/collaborators/sub-carol", { role: "writer", bindingId: "binding_sub-carol" }, "taksrv_alice_a");
        expect((await api(fx, "POST", "/pulls/1/reviews", { state: "approved", commitSha: head }, "taksrv_carol_w")).status).toBe(201);
        expect((await api(fx, "POST", "/pulls/1/merge", { merge_method: method }, "taksrv_alice_w")).status).toBe(200);
      });
    }
  }

  test("gitlink and symlink hunks show what they point at", async () => {
    const fx = await setupRepo();
    const head = await addEntries(fx, fx.c0, [{ path: "README.md", content: "# base\n" }], [
      { path: "link", content: "/etc/passwd", mode: "120000" },
      { path: "module", sha: GITLINK_A, mode: "160000" },
    ]);
    await setBranch(fx.handle.env.BUCKET as ObjectStoreBinding, fx.repo, "feature", head);
    await api(fx, "POST", "/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w");
    const diff = await api(fx, "GET", "/pulls/1/diff", undefined, "taksrv_alice_r");
    expect(JSON.stringify(diff.body.files[0])).toContain("/etc/passwd");
    expect(diff.body.files[0].newMode).toBe("120000");
    expect(JSON.stringify(diff.body.files[1])).toContain(`Subproject commit ${GITLINK_A}`);
    expect(diff.body.files[1].newMode).toBe("160000");
  });
});

describe("pulls: a stored malformed or look-alike tree cannot hide a change", () => {
  const RULES = "/.github/ @sub-carol\n";
  const bytes = (value: string) => new TextEncoder().encode(value);
  /** Store tree entries exactly as given: no sorting, no validation. */
  const rawTree = (objects: ObjectStoreBinding, entries: Array<[mode: string, name: string, sha: string]>) =>
    putObject(objects, "tree", concatBytes(...entries.flatMap(([mode, name, sha]) => [bytes(`${mode} ${name}\0`), hexToBytes(sha)])));

  async function fixture(
    build: (objects: ObjectStoreBinding, sha: { base: string; hidden: string; github: string }) => Promise<string>,
    diverge = false,
  ) {
    const fx = await setupRepo({ bobWriter: true });
    const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
    const objects = repositoryObjectStore(bucket, fx.repo);
    const base = await putBlob(objects, bytes(RULES));
    const hidden = await putBlob(objects, bytes("# nobody\n"));
    const github = await rawTree(objects, [["100644", "CODEOWNERS", base]]);
    const commit = (tree: string, parents: string[]) =>
      putCommit(objects, { tree, parents, author: SIG, committer: SIG, message: "m\n" });
    const root = await commit(await rawTree(objects, [["40000", ".github", github]]), []);
    const head = await commit(await build(objects, { base, hidden, github }), [root]);
    const main = diverge ? await addCommit(objects, root, [{ path: "other.txt", content: "o\n" }], "other\n") : root;
    await setBranch(bucket, fx.repo, "main", main);
    await setBranch(bucket, fx.repo, "feature", head);
    await protect(fx, { require_code_owner: 1 });
    expect((await api(fx, "POST", "/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w")).status).toBe(201);
    await api(fx, "POST", "/pulls/1/reviews", { state: "approved", commitSha: head }, "taksrv_bob_w");
    return { ...fx, objects, bucket, main, base };
  }

  const malformed: Record<string, Parameters<typeof fixture>[0]> = {
    "duplicate file": async (o, s) =>
      rawTree(o, [["40000", ".github", await rawTree(o, [["100644", "CODEOWNERS", s.hidden], ["100644", "CODEOWNERS", s.base]])]]),
    "duplicate directory": async (o, s) =>
      rawTree(o, [["40000", ".github", await rawTree(o, [["100644", "CODEOWNERS", s.hidden]])], ["40000", ".github", s.github]]),
    "file and directory of one name": async (o, s) =>
      rawTree(o, [["100644", ".github", s.hidden], ["40000", ".github", s.github]]),
    "name holding a path": async (o, s) =>
      rawTree(o, [["40000", ".github", s.github], ["100644", ".github/CODEOWNERS", s.hidden]]),
    "unreadable tail": async (o, s) =>
      putObject(o, "tree", concatBytes(bytes("40000 .github\0"), hexToBytes(s.github), bytes("100644 tail"))),
  };
  for (const [name, build] of Object.entries(malformed)) {
    for (const method of ["merge", "squash", "rebase"]) {
      for (const owners of [true, false]) {
        test(`${name}: no diff is claimed and ${method} is refused (${owners ? "code owners" : "no rule"})`, async () => {
          const fx = await fixture(build);
          if (!owners) await fx.handle.db.run("DELETE FROM branch_protection_rules", []);
          for (const view of ["files", "diff"]) {
            const shown = await api(fx, "GET", `/pulls/1/${view}`, undefined, "taksrv_alice_r");
            expect(shown.status).toBe(409);
            expect(shown.body.error.code).toBe("malformed_tree");
          }
          const merge = await api(fx, "POST", "/pulls/1/merge", { merge_method: method }, "taksrv_alice_w");
          expect(merge.status).toBe(owners ? 403 : 409);
          expect(merge.body.error.code).toBe(owners ? "codeowners_unreadable" : "malformed_tree");
          expect((await readRepoRefs(fx.bucket, fx.repo)).refs.find((r) => r.name === "refs/heads/main")?.sha).toBe(fx.main);
        });
      }
    }
  }

  test("a name that differs only by a byte-order mark is shown as its own file", async () => {
    const fx = await fixture(async (o, s) =>
      rawTree(o, [["40000", ".github", await rawTree(o, [["100644", "CODEOWNERS", s.hidden], ["100644", "\uFEFFCODEOWNERS", s.base]])]]));
    const shown = await api(fx, "GET", "/pulls/1/files", undefined, "taksrv_alice_r");
    expect(shown.body.files.map((f: { path: string }) => f.path).sort()).toEqual([".github/CODEOWNERS", ".github/\uFEFFCODEOWNERS"]);
    expect((await api(fx, "POST", "/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w")).body.error.code).toBe("code_owner_review_required");
  });

  for (const suffix of [" ", "\u00a0", "\uFEFF"]) {
    test(`a merge keeps a name ending in U+${suffix.charCodeAt(0).toString(16)} apart from its look-alike`, async () => {
      const fx = await fixture(async (o, s) =>
        rawTree(o, [["40000", ".github", await rawTree(o, [["100644", "CODEOWNERS", s.base], ["100644", `CODEOWNERS${suffix}`, s.hidden]])]]), true);
      await fx.handle.db.run("DELETE FROM branch_protection_rules", []);
      expect((await api(fx, "POST", "/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w")).status).toBe(200);
      const tip = (await readRepoRefs(fx.bucket, fx.repo)).refs.find((r) => r.name === "refs/heads/main")!.sha;
      const files = await flattenTree(fx.objects, (await getCommitData(fx.objects, tip))!.tree);
      expect(files.find((f) => f.path === ".github/CODEOWNERS")?.sha).toBe(fx.base);
      expect(files.map((f) => f.path).sort()).toEqual([".github/CODEOWNERS", `.github/CODEOWNERS${suffix}`, "other.txt"].sort());
    });
  }
});

describe("pulls: CODEOWNERS identities cannot be self-assigned", () => {
  async function owned(entry: string, author = "taksrv_alice_w") {
    const fx = await setupRepo({ bobWriter: true });
    const bucket = fx.handle.env.BUCKET as ObjectStoreBinding;
    const objects = repositoryObjectStore(bucket, fx.repo);
    const base = await addCommit(objects, fx.c0, [{ path: ".github/CODEOWNERS", content: `* ${entry}\n` }], "owners\n");
    const head = await addCommit(objects, base, [{ path: "app.ts", content: "x\n" }], "code\n");
    await setBranch(bucket, fx.repo, "main", base);
    await setBranch(bucket, fx.repo, "feature", head);
    await protect(fx, { require_code_owner: 1 });
    await api(fx, "POST", "/pulls", { title: "PR", head: "feature", base: "main" }, author);
    const approve = (token: string) => api(fx, "POST", "/pulls/1/reviews", { state: "approved", commitSha: head }, token);
    const merge = () => api(fx, "POST", "/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w");
    const claim = (owner: string, token: string) =>
      dispatch(fx.reg, jsonRequest("POST", "/api/v1/repos", { owner, name: "mine" }, token), fx.handle.env);
    // A login that already belonged to its principal before migration 0009.
    const claimBeforeUpgrade = async (owner: string, token: string) => {
      const response = await claim(owner, token);
      await fx.handle.db.run(
        `INSERT INTO code_owner_logins (login, principal_id) SELECT login, principal_id FROM owners WHERE login = ? COLLATE NOCASE`,
        [owner],
      );
      return response;
    };
    const grantCarol = () => api(fx, "PUT", "/collaborators/sub-carol", { role: "writer", bindingId: "binding_sub-carol" }, "taksrv_alice_a");
    return { ...fx, approve, merge, claim, claimBeforeUpgrade, grantCarol };
  }

  for (const login of ["sub-carol", "SUB-Carol"]) {
    test(`claiming another principal's subject as a login is refused (${login})`, async () => {
      const fx = await owned("@sub-carol");
      await fx.grantCarol();
      const claimed = await fx.claim(login, "taksrv_bob_w");
      expect(claimed.status).toBe(409);
      expect(((await claimed.json()) as any).error.code).toBe("owner_conflict");
      await fx.approve("taksrv_bob_w");
      expect((await fx.merge()).body.error.code).toBe("code_owner_review_required");
      // The real subject still may use its own name, and still approves.
      expect((await fx.claim("sub-carol", "taksrv_carol_w")).status).toBe(201);
      await fx.approve("taksrv_carol_w");
      expect((await fx.merge()).status).toBe(200);
    });
  }

  test("a login claimed before the named subject was known stops counting once that subject can review", async () => {
    const fx = await owned("@sub-carol");
    expect((await fx.claimBeforeUpgrade("sub-carol", "taksrv_bob_w")).status).toBe(201);
    await fx.approve("taksrv_bob_w");
    await fx.grantCarol();
    expect((await fx.merge()).body.error.code).toBe("code_owner_review_required");
    await fx.approve("taksrv_carol_w");
    expect((await fx.merge()).status).toBe(200);
  });

  test("a Takosumi Accounts subject is never claimable as someone else's login, even before first sign-in", async () => {
    const fx = await owned("@tsub_0123456789abcdef0123456789abcdef");
    expect((await fx.claim("tsub_0123456789abcdef0123456789abcdef", "taksrv_bob_w")).status).toBe(409);
  });

  test("claiming a name that CODEOWNERS already lists grants no review authority", async () => {
    const fx = await owned("@security-lead");
    expect((await fx.claim("Security-Lead", "taksrv_bob_w")).status).toBe(201);
    await fx.approve("taksrv_bob_w");
    expect((await fx.merge()).body.error.code).toBe("code_owner_review_required");
  });

  test("a new login is a code owner in its own namespace and by subject elsewhere", async () => {
    // alice/web belongs to alice, so its own namespace name identifies her.
    const own = await owned("@Alice", "taksrv_bob_w");
    await own.approve("taksrv_alice_w");
    expect((await own.merge()).status).toBe(200);

    const other = await owned("@sub-bob");
    expect((await other.claim("bob", "taksrv_bob_w")).status).toBe(201);
    await other.approve("taksrv_bob_w");
    expect((await other.merge()).status).toBe(200);
  });

  test("an existing owner named by login keeps approving and keeps the namespace", async () => {
    const fx = await owned("@Bob");
    expect((await fx.claimBeforeUpgrade("bob", "taksrv_bob_w")).status).toBe(201);
    // An unrelated principal whose subject happens to equal the login, without access here.
    const now = fx.handle.db.now();
    await fx.handle.db.run(
      `INSERT INTO principals (id, issuer, subject, binding_id, kind, created_at, updated_at) VALUES ('p-x', 'https://accounts.example', 'bob', '', 'user', ?, ?)`,
      [now, now],
    );
    await fx.approve("taksrv_bob_w");
    expect((await fx.merge()).status).toBe(200);
    expect((await dispatch(fx.reg, jsonRequest("POST", "/api/v1/repos", { owner: "bob", name: "second" }, "taksrv_bob_w"), fx.handle.env)).status).toBe(201);
  });
});

describe("pulls: two-phase CAS boundary", () => {
  test("a concurrent refs-doc write during merge yields a 409 ref_conflict", async () => {
    const fx = await setupRepo();
    await pushFeatureAhead(fx);
    await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls", { title: "PR", head: "feature", base: "main" }, "taksrv_alice_w"),
      fx.handle.env,
    );

    // Wrap the bucket so the FIRST conditional refs-doc CAS is preceded by an
    // out-of-band write that bumps the ETag — simulating a concurrent push that
    // lands between the merge's read and its CAS. The CAS must then lose (409).
    const bucket = fx.handle.env.BUCKET as ObjectStoreBinding & {
      put: ObjectStoreBinding["put"];
    };
    const realPut = bucket.put.bind(bucket);
    let injected = false;
    const refsKey = `git/v2/refs/${fx.repo}.json`;
    (bucket as { put: ObjectStoreBinding["put"] }).put = async (key, body, options) => {
      if (!injected && key === refsKey && options?.onlyIf) {
        injected = true;
        const current = await realPut(refsKey, new TextEncoder().encode(
          JSON.stringify(await readRepoRefs(bucket, fx.repo)),
        ));
        void current;
      }
      return realPut(key, body, options);
    };

    const merge = await dispatch(
      fx.reg,
      jsonRequest("POST", "/api/v1/repos/alice/web/pulls/1/merge", { merge_method: "merge" }, "taksrv_alice_w"),
      fx.handle.env,
    );
    expect(merge.status).toBe(409);
    expect(((await merge.json()) as { error: { code: string } }).error.code).toBe("ref_conflict");

    // Restore + prove the PR did NOT get marked merged (R2 never committed).
    (bucket as { put: ObjectStoreBinding["put"] }).put = realPut;
    const detail = await dispatch(fx.reg, get("/api/v1/repos/alice/web/pulls/1", "taksrv_alice_r"), fx.handle.env);
    expect(((await detail.json()) as { pull_request: { merged: boolean } }).pull_request.merged).toBe(false);
  });
});
