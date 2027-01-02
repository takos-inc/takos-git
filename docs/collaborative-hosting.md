# Takos Git Collaborative Hosting Architecture

Takos Git is an independent collaborative Git hosting service built on standard Git Smart HTTP and a versioned hosting API. Takosumi manages Capsule installation, runs, outputs, OIDC clients, and Interface bindings; Takos Git owns all Git objects, refs, repository metadata, ACLs, issues, pull requests, reviews, releases, webhooks, and checks.

## Product Boundaries

| Concern | Source Owner |
| --- | --- |
| Git objects, refs, clone, fetch, push | `takos-git` |
| Repository metadata, visibility, ACLs, branch protection | `takos-git` |
| Code browser, issues, pull requests, reviews, releases, webhooks, checks | `takos-git` |
| Browser SPA and `/api/v1` hosting API | `takos-git` |
| Capsule install, plan/apply, state, outputs, audit | Takosumi |
| Human OIDC identity and short-lived Interface credentials | Takosumi Accounts |
| Chat, agents, memory, workspace, app launcher | Takos |

Takos never reads Takos Git's database or object bucket directly; it consumes resolved Interfaces. Takos Git does not import Takosumi or Takos runtime code.

## Runtime Shape

```text
Worker
  Embedded web SPA (`web/` built into `dist/worker.js`)
  Hosting API (`/api/v1`, feature route registry)
  Git Smart HTTP (`/git/<owner>/<repo>.git`, per-repo ACL when DB is bound)
  Repository lifecycle MCP (`/mcp`)

Object Storage (`BUCKET`)
  Authoritative repository-scoped Git packs, objects and refs documents (ETag CAS)
  Actions logs and artifacts (`R2_ACTIONS`, when Actions is enabled)

SQLite / D1 (`DB`, optional metadata plane)
  Repository metadata, principals, org memberships, ACLs, branch protection
  Issues, pull requests, reviews, releases, webhooks, checks, Actions state

Queue + Durable Objects + Container (optional self-hosted Actions)
  Workflow dispatch (`WORKFLOW_QUEUE`), coordinator (`ActionsRunCoordinator`),
  job runner (`ActionsJobRunner`), in-container step executor (`containers/runner`)
```

Per-repository refs documents with conditional ETag CAS writes remain the atomic boundary for `git-receive-pack`. Git objects and refs are authoritative in `BUCKET` and are not duplicated into `DB`. Cross-plane mutations (object store + metadata) use explicit retryable receipts rather than silent rollbacks. Without `DB`, Smart HTTP gracefully degrades to scope-only authorization.

## Packs

Everything of one repository is under `git/v3/repos/<owner>/<repo>/` in `BUCKET`:

| Key | Content |
| --- | --- |
| `packs/<name>.pack` | A Git pack of about 4 MiB, never changed once written |
| `packs/index` | One file with all packs, where each object is in them, and what it refers to |
| `objects/<xx>/<rest>` | A single ("loose") object: merge commits and tags made by the service, and everything that versions up to v0.7.0 stored |

- **Commit point**: A push checks the whole pack first. Then it writes the packs, adds them to the index, and last moves the refs, each with its own ETag CAS where something is replaced. Only the refs document publishes anything. A push that stops earlier leaves objects that no ref reaches; the next push does not take them for complete, and the old refs stay readable.
- **Completeness**: A new branch or tag must be complete down to what the current refs already reach, as in Git. That an object is stored proves nothing about the objects it names.
- **Concurrency**: The index only ever gains objects. A push that loses the race for it adds its packs to the newer index and tries again. A push that loses the race for the refs tries again if none of its own refs moved; otherwise it answers `stale ref value`.
- **Number of packs**: With seven packs under 2 MiB, the next push merges them as a part of its own write. The merged files stay for a day, for requests that still read the older index, and a later merging push deletes them.
- **Loose objects**: Each push moves commits, trees and up to 1,000 files that it finds loose into its packs. The loose copies are kept.
- **Bucket operations**: Whole-object get, head, put with an ETag condition, list and delete. Ranged reads are not needed.

Limits, from `src/git/limits.ts`:

| What | Limit |
| --- | --- |
| One push | 48 MiB, 100,000 objects, and a limit for the work it causes; see below |
| One object | 32 MiB; a push with such a file has to be smaller, 88 MiB for the pack, the file and its older version together |
| Objects that branches and tags of one repository reach | 100,000 |
| Objects in the index, with what force pushes and deleted branches left | 200,000 |

Unreachable objects are not removed. `git clone --depth` from Takos Git is not supported.

### Pushing a large history

A Worker host may stop a request that uses too much processor time; Takoserver does so after ten seconds. A Worker cannot measure its own time, so a push is estimated from what its pack contains, while it is read, and refused before the host would stop it (`PUSH_COST` and `MAX_PUSH_COST` in `src/git/limits.ts`). Most of the work is decompressing the pack and hashing every object at full size, so many versions of large files count for more than the size of the pack tells. For comparison, a history of 46,000 objects in 32 MiB is at 40% of the limit, and one of 69,000 objects in 47 MiB at 75%.

A push over one of these limits stores nothing and moves no ref. Git shows the reason and a command that pushes the older half of the new commits:

```text
 ! [remote rejected] main -> main (this push is larger than 48 MiB; push the older half first: git push <remote> f4c43610e432:refs/heads/main, then push again)
```

Run that command with the name of the remote, then repeat the first push. If either is refused as well, the answer names a smaller part. To go in steps of 500 commits from the start, also after an interruption:

```sh
for commit in $(git rev-list --first-parent --reverse main --not --remotes=origin |
  awk 'NR % 500 == 0'); do
  git push origin "$commit:refs/heads/main" || break
done
git push origin main
```

One commit cannot be divided. Commit the files of a very large import in several groups. A proxy in front of the Worker may have a limit for requests of its own and answer a larger push with HTTP 413.

### Going back to v0.7.0

v0.7.0 knows only loose objects. It does not read, change or delete `packs/`, except when somebody deletes the whole repository.

- A repository that took no push and no fork after the update works as before.
- In any other repository, `git ls-remote` works and a clone or fetch that needs a packed object ends with HTTP 500 `repository_incomplete`. Packed commits are missing from the web pages and the API. A push that builds on them is refused; branches can still be deleted.
- After updating again, everything is readable, including what was pushed to v0.7.0 in the meantime.

## Recovery and Consistency Contracts

### Default Branch Settings and Forking

- `PATCH /api/v1/repos/:owner/:repo` updates `defaultBranch` only to a branch present in the current refs document, committing the HEAD change with ETag CAS before updating `DB`. Missing branches return `404 branch_not_found`; CAS collisions return `409 ref_update_conflict` without modifying `DB`.
- If the refs CAS succeeds and the subsequent `DB` write fails, the API returns `202` with `metadata_pending: true`. Reads prefer the authoritative refs document, and re-submitting the same `PATCH` reconciles `DB`. Lost object-store ACKs are never treated as success; callers inspect current state with a fresh `GET` or clone before retrying.
- Creating a fork requires read access to the source and permission to create in the target namespace. Interface clients need `source.git.hosting.write`. The operation grants no additional read or push scopes.
- Initial forks read one source refs snapshot prior to copying objects and clone only objects reachable from that snapshot without copying unreferenced objects or mutating the source repository.

### Upstream Sync and Concurrent Pushes

- `POST /api/v1/repos/:owner/:repo/sync` accepts fast-forward updates only. If another writer updates, deletes, or creates the target branch during object copy, the SHA comparison rejects the commit with `409 conflict` without overwriting refs or `DB` projections. Diverged histories return `409 diverged` and never force-update automatically.

### Committed Merge Status Recovery

- Pull request merge, squash, rebase, and conflict resolution record the resulting commit, original head/base SHAs, method, actor, and timestamp in the refs document's `pendingMerges` list inside the same conditional write.
- The `DB` PR/issue update runs in one atomic batch; on `DB` failure, the Git commit is preserved and the endpoint returns `202` with `metadata_pending: true`.
- `POST /api/v1/repos/:owner/:repo/pulls/:number/reconcile` (surfaced as **Update status** in the UI) re-verifies `pulls.merge` ACL/scope/CSRF and reconciles the stored merge commit into `DB` without regenerating Git objects or re-emitting merge/push webhooks.
- While a merge receipt is pending, base changes and close/reopen are rejected. At most 128 unresolved receipts are retained; old pending actions are never silently dropped.
- Merge, squash, rebase, and conflict resolution pass the exact base and head SHAs evaluated against branch protection rules into the refs CAS so concurrent pushes cannot slip unreviewed commits into a merge.
- Conflict resolution resolves only explicitly named conflicted paths and preserves all non-conflicting additions, deletions, and executable mode changes via standard 3-way tree semantics.

### Idempotent PR, Issue, Comment, and Review Recovery

- Optional `Idempotency-Key` headers bind PR creation, issue creation, issue/PR comments, and review submissions (`POST /api/v1/repos/:owner/:repo/pulls/:number/reviews/submissions`) to atomic `DB` receipts (`migrations/0005` through `0008`).
- Replaying the exact key and payload returns the original committed result even if branches moved or the PR closed; changing intent returns `409` and deleted originals return `410` without resurrecting records.
- The web UI journals pending keyed submissions and newer unsent edits separately in current-tab `sessionStorage` keyed by caller `recoveryScope`, `repository_id`, and `issue_id`, restoring uncertain results across reloads for explicit user retry without automatic POSTs or persisting auth credentials.
- Reviews and inline diff comments send the exact displayed `commitSha`; the Worker verifies it matches the authoritative PR head before creating a new review. A review may also send the displayed `baseRef`; if the PR now targets another base it is refused with `409 base_changed`.

### Approvals and CODEOWNERS

- An approval counts only for the base branch it was given for. Changing a PR's base dismisses its approvals; a request for changes stays until its reviewer lifts it. New commits on the head dismiss approvals when the rule sets `dismissStaleReviews`, which is off by default.
- PR and commit diffs list every changed tree entry, including symlinks, submodules and mode-only changes, with `oldMode`/`newMode`. CODEOWNERS is evaluated over the same list.
- Every path in a tree must name one entry. A push is refused with `malformed tree` when a new tree repeats a name (also as a file and a directory), is not in Git's order, is truncated, or holds an invalid mode or a name such as `..`, `.git` or `a/b`. Zero-padded modes, old permission bits and names that are not UTF-8 are accepted, as Git accepts them.
- A malformed tree stored by a version before v0.6.4 can still be cloned, and branches that already contain it still take pushes. Browsing, comparing or merging it returns `409 malformed_tree`, and code-owner review returns `codeowners_unreadable`, until a commit replaces the affected directory.
- Two names in one directory that are not UTF-8 and look the same once decoded cannot be compared or merged through the API; the same `409` is returned.
- CODEOWNERS holds at most 256 KiB and 2,000 rules. Comparing its patterns with the changed paths is limited as well, to about one second of processor time (`MAX_CODEOWNERS_WORK` in `src/features/pulls/protection.ts`): 1,000 patterns that all start with `**/` and 3,000 changed files are at 7%. Over the limit the merge is refused with `403 codeowners_too_large`, even if no changed file has an owner. Shorten CODEOWNERS on the base branch, or split the change into smaller pull requests.
- A repository can have 100 branch protection rules; creating another one returns `409 branch_rule_limit`. A repository that had more before this limit keeps them all in force, and can change and delete them.
- `@name` in CODEOWNERS matches a reviewer's verified subject. A personal login matches only in repositories under that login, or if its holder already had it before migration `0009`. A login claimed later gives no review authority elsewhere, so list people by subject (shown in the repository's collaborator settings) or use `@org/team`. A new login also cannot equal another known principal's subject or any Takosumi Accounts subject (`tsub_…`), and an existing login stops counting where the person whose subject it spells can review.

## Authentication and Authorization

Authentication channels are kept strictly separate:

- **Browser**: OIDC authorization code + PKCE via Takosumi Accounts (or compatible issuer). Any authenticated user can sign in; `APP_CAPSULE_ID` matches `takosumi.capsule_id` claims (`app_role: owner | member`) and `APP_WORKSPACE_ID` preserves legacy Workspace membership compatibility. Every session read revalidates against UserInfo (cookie max age 12 hours; upstream access tokens expire independently; UserInfo `401` clears the cookie and redirects to login; upstream `5xx` returns `503` without logging the user out). Internal repository visibility and repo/fork/org creation require app/Workspace membership; public read remains anonymous; private repositories and mutations enforce explicit per-repo ACLs.
- **Git CLI, a person**: A personal access token (`tkg_…`) as the HTTP Basic password. See [Access tokens](#access-tokens).
- **Git CLI, automation**: Short-lived Interface OAuth credentials (`taksrv_…`) carrying `source.git.smart_http.read` or `source.git.smart_http.write`.
- **Hosting API automation**: Interface OAuth credentials carrying `source.git.hosting.*` scopes, further narrowed by per-repo ACLs (`owner`, `maintainer`, `writer`, `reader`) when `DB` is enabled.
- **MCP**: `mcp.invoke` Interface OAuth, or an explicit standalone `PUBLISHED_MCP_AUTH_TOKEN` for direct/self-host clients.
- **Principals and organizations**: Human users and Interface automations are distinct principals even when sharing a subject, disambiguated by `bindingId` and `principalId`. Organization memberships (`/api/v1/orgs/:org/members`) enforce explicit `admin` / `member` roles and protect against removing the last org admin.

### Access tokens

A person creates, sees and revokes their own tokens at `/access-tokens` (`/api/v1/access-tokens`), from a signed-in browser only. A token is a credential of that person, not an identity of its own. Access tokens need the metadata plane (`DB`).

- **Where it works**: `/git/` on the app's own HTTPS origin, and nowhere else. `/api/v1`, `/mcp` and `/internal` refuse it, and a token cannot create, list or revoke tokens. The `tkg_` prefix decides the path before any verification, so a token never reaches Accounts and an Interface credential never reaches the token table.
- **What it allows**: The person's own repository role, limited to reading (`read`) or to reading and pushing (`write`). Branch protection and required reviews apply as they do to that person. Roles are read on every request and again before refs move, so losing a role stops a push that is already under way. A private repository the person cannot read answers `404`.
- **What is stored**: A SHA-256 of the value, its last four characters, name, permission, creation, expiry and last use (to the hour). The value is in the create response only, sent with `cache-control: no-store`.
- **How it ends**: Expiry after 30, 90 or 365 days, revocation, or removal of the person's record. All three take effect on the next request. A person can hold 50 live tokens.
- **Sign-in bound**: A browser session asks Accounts on every request whether the person may still sign in. Accounts offers no such question about a person who is not present, so a token works only while the last confirmed sign-in is at most 30 days old. Signing in again resumes it. App membership for `internal` repositories is the one seen at that sign-in. To end access sooner, remove the person's role, or make the repository private.
- **Refusal**: A wrong, expired, revoked or paused token is `401` with `WWW-Authenticate`, whatever the repository, so that Git asks again. Git over HTTPS always needs a credential, also for public repositories.

## Diff Computation Limits

Commit detail, compare, PR diff/files, and blame share a per-request LCS budget:

- Total `(oldLines + 1) * (newLines + 1)` across compared files <= `4,000,000` cells.
- Total compared text input <= `8 MiB` and `100,000` lines.
- Files are diffed sequentially; exceeding the budget fails closed with HTTP `413` (`diff_too_large` or `blame_too_large`) rather than returning partial or approximate counts.

## Self-Hosted Actions Runner

Actions execution is embedded in Takos Git's own Worker (`WORKFLOW_QUEUE` -> `ActionsRunCoordinator` DO -> `ActionsJobRunner` DO -> `containers/runner` step executor) rather than an external runner Capsule or Takos agent.

```text
receive-pack success
  -> workflow discovery (parse -> plan -> persist -> project)
       -> WORKFLOW_QUEUE { runId, repoId }
            -> queue() consumer
                 -> ActionsRunCoordinator (SQLite DO: needs DAG, skip propagation, timeout alarm, cancel)
                      -> ActionsJobRunner (Container DO: concurrency, timeout, log/artifact caps)
                           -> Runner Container (containers/runner/Dockerfile)
                                -> GET  /internal/actions/checkout  (run-pinned tree tar)
                                -> POST /internal/actions/logs      (redacted logs -> R2_ACTIONS)
                                -> POST /internal/actions/artifacts (artifacts -> R2_ACTIONS)
```

- **Run pinning**: Each run pins its commit in an isolated per-repo pin document (`git/v2/actions-pins/<repo>.json`, invisible to Smart HTTP) so concurrent force-pushes cannot mutate an in-flight build tree.
- **Trust boundary**: `/internal/actions/*` authenticates via per-run HMAC tokens minted from `ACTIONS_RUNNER_SECRET`, dispatched before `/api/v1`, `/git/`, and `/mcp`, and fails closed when unconfigured.
- **Current Cloudflare status**: Source code for the coordinator, job runner, and container image is complete. On Cloudflare direct deploys, execution requires shipping `@cloudflare/containers` in the Worker bundle and attaching the container image via a Wrangler `[[containers]]` step (not expressible in `cloudflare/cloudflare` `5.19.1`). On Takoform Edge 2.0.0 (`deploy/takoform-edge-v2/`), `enable_actions = true` declares the full queue, actor, bucket, and private `edge_container` (`Container/2.0.0/`, bound via `bindings.services.ACTIONS_RUNNER`) topology. Egress and CPU/memory limits are enforced by the container platform (`egress = "none"` by default).

## Product Scope and Non-Goals

- **Implemented**: Smart HTTP (`clone`/`fetch`/`push`), OIDC browser auth, embedded Solid web SPA, D1 repository metadata/ACLs/teams/orgs, code browser/diff/blame, issues, labels, milestones, pull requests, reviews, inline diff comments, conflict resolution, branch protection, forks, releases + assets, durable HMAC webhooks, checks/commit statuses, and Actions control plane + runner source.
- **Non-goal**: Full wire compatibility with GitHub REST, GraphQL, or GitHub Actions. Capabilities are explicitly versioned and documented.
