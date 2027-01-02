# Changelog

## v0.8.2 — Branch rules and CODEOWNERS answer in a bounded time

- A name that almost matches a pattern with many wildcards no longer keeps the
  Worker busy. Branch rules, CODEOWNERS and the filters of workflows now share one
  matcher. Patterns match the same names as before, with two exceptions: `**` also
  matches a line break in a path, and `?` matches one whole character, an emoji
  included.
- A merge is refused with `codeowners_too_large` when CODEOWNERS and the changed
  files need too much work together. Shorten CODEOWNERS, or split the change. 1,000
  rules and 3,000 changed files are far below the limit.
- A repository can have 100 branch protection rules; creating one more answers 409
  `branch_rule_limit`. A repository that already has more keeps them all, and can
  change and delete them.
- Updating: install the new version; there is nothing to configure or to migrate.

## v0.8.1 — A momentary sign-in outage no longer looks like a refusal

- When the sign-in service fails for a moment, Takos Git asks it once more. If there
  is still no answer, Git, the API and MCP answer 503 with `Retry-After`. Access
  tokens issued through Takosumi used to get 401, and a reply that broke off could
  end a browser session.
- When the sign-in service itself refuses an account, the request is refused. It used
  to be reported as an outage.
- A sign-in that fails on the way back to the app shows a page, in Japanese or
  English, that says what happened and offers to sign in again. It used to show raw
  JSON.
- Updating: install the new version; there is nothing to configure or to migrate.

## v0.8.0 — Push and clone ordinary repositories

- A push stores its objects in Git packs. Pushing or cloning a repository of 2,500
  objects takes fewer than ten calls to the bucket; it took 5,000 to 12,500. What a
  small push costs no longer depends on the length of the history.
- `git fetch` and `git pull` send only objects that the client does not have.
- `git push` works from a shallow clone (`git clone --depth`) when the repository
  has the commits below it. Otherwise it is refused with Git's own message,
  `shallow update not allowed`.
- Pushes to different branches at the same time all succeed. One of them used to
  fail with `concurrent ref update`.
- Forks, upstream sync and the web pages for history, blame and comparisons read
  the bucket far less often for the same reason.
- A client that disconnects during the first request to a new Worker instance no
  longer makes the following requests to that instance fail. The Worker now finishes
  a request whose client has gone, a push included.
- Limits: 48 MiB and 100,000 objects in one push, 100,000 objects in all branches
  and tags of a repository, 32 MiB for one file. A repository also stops taking new
  objects at 200,000, which counts what force pushes and deleted branches left
  behind.
- A push that is too large, or that would take the Worker too long, is refused
  before it stores anything. Git shows why, and a command that pushes the older half
  of the history first. See "Pushing a large history" in
  `docs/collaborative-hosting.md`.
- Updating: install the new version; there is nothing to configure or to migrate.
  Repositories stay readable as they are, and each push to one moves a part of it
  into packs.
- Going back to v0.7.0 deletes nothing, but v0.7.0 cannot read packs. A repository
  that took a push after the update answers a clone with an error there, and its
  new commits are missing from the web pages. Repositories without such a push work
  as before. Install this version again and everything is back, with what was
  pushed in between. See "Packs" in `docs/collaborative-hosting.md`.

## v0.7.0 — Use Git from your own computer

- Access tokens: a signed-in person creates a token under **Access tokens** in the
  account menu and uses it as the password for `git clone`, `git fetch` and
  `git push` over HTTPS. The value is shown once.
- A token is read only, or read and write. It expires after 30, 90 or 365 days and
  can be revoked at any time. It gives no more than its owner's role in each
  repository, and it works only for Git, not for the API or MCP.
- Tokens pause when their owner has not signed in to Takos Git for 30 days, and
  work again after the next sign-in.
- `git fetch` and `git pull` now work when the local repository has many commits
  that the server must compare. They used to end with a protocol error.
- Interface OAuth credentials for automation work as before.
- Updating: install the new version; there is nothing to configure. The Worker adds
  migration 0010 on its first request and changes no existing data. A Worker of an
  earlier version keeps working on the updated database, without access tokens.
- The Edge v2 module pins the rebuilt Worker by commit and SHA-256.

## v0.6.6 — Code owners are matched by verified identity

- A login claimed after this update counts as a code owner only in repositories
  under that login. In other repositories, list the person's verified subject in
  CODEOWNERS. Logins already held keep matching; migration 0009 records them.
- Before or after updating, check that the logins listed in CODEOWNERS belong to
  the people you expect.
- The Edge v2 module pins the rebuilt Worker by commit and SHA-256.

## v0.6.5 — Change requests stay until their reviewer approves

- With "Dismiss stale reviews" on, new commits now reset approvals only. A request
  for changes keeps blocking the merge until that reviewer approves, as documented.
- After updating, an open pull request may be blocked again by an older request for
  changes. Ask that reviewer to approve the current version. There is no separate
  way to dismiss the request; it also stops counting if the reviewer no longer has
  write access to the repository.
- A fork shows the name of its upstream only to people who can read the upstream.
  For everyone else, including the fork's owner, `forkOf` is `null` in the API and
  the "forked from" line is not shown. The fork itself keeps working.
- The Edge v2 module pins the rebuilt Worker by commit and SHA-256.

## v0.6.4 — Every path in a tree names one entry

- Pushes with a malformed Git tree are refused: repeated names, a file and a
  directory of one name, wrong order, truncated data, invalid modes, and names
  such as `..`, `.git` or names containing a slash. Trees that Git accepts by
  default from older tools, with zero-padded modes, old permission bits or names
  that are not UTF-8, are still accepted.
- Diffs, CODEOWNERS and all merge methods refuse a malformed tree that an earlier
  version stored, instead of showing part of it. The API returns
  `409 malformed_tree`; code-owner checks return `codeowners_unreadable`. Such
  history can still be cloned, and branches containing it accept a repairing push.
- File names that differ only by surrounding whitespace or a byte-order mark are
  shown and merged as separate files.
- Merges order non-ASCII file names the way Git does.
- After updating, review pull requests merged by earlier versions if people you
  do not fully trust can push: `git fsck` on a fresh clone reports malformed trees.
- The Edge v2 module pins the rebuilt Worker by commit and SHA-256.

## v0.6.3 — Approvals and code owners cover the actual change

- Changing a pull request's base branch dismisses its approvals, and approvals
  kept by earlier versions after such a change no longer count. Ask for a new
  approval after changing the base; requests for changes stay in effect.
- A review written against the previous base is refused with `base_changed`.
- Pull request and commit diffs show symlinks, submodule pointers and file mode
  changes, and CODEOWNERS and Actions `paths` filters now include them.
- A new personal owner name can no longer equal another person's sign-in
  subject, and such a name no longer satisfies a CODEOWNERS entry for a subject
  who can review the repository. Existing owner names and repositories are kept.
- The Edge v2 module pins the rebuilt Worker by commit and SHA-256.

## v0.6.2 — Branch policy and deletion authority

- Direct pushes and fork syncs are refused on branches whose protection rule
  requires code-owner review or status checks, not only required reviews.
- Creating a fork now requires a credential with hosting write scope.
- Deleting a repository over MCP requires the repository owner's identity; a
  capsule token or an install without the metadata database cannot delete.
- The Edge v2 module pins the rebuilt Worker by commit and SHA-256.

## v0.5.1 — Capsule Source Options

- Publish the optional provider-neutral deployment chooser for the existing
  Cloudflare OpenTofu Capsule.

## v0.5.0 — plain Capsule and hardened Interface authorization

- Removes the Takosumi-specific provider wrapper and repository manifest. The
  repository root is the only plain OpenTofu Capsule entry; service-side
  InstallConfig blueprints own Interface declarations and Binding proposals.
- Requires explicit canonical public/issuer origins for Smart HTTP, hosting API,
  and MCP Interface OAuth. Caller Host values never become OAuth audience
  authority, and public/issuer URLs are canonical bare HTTPS origins.
- Makes `git:pre-destroy` consume allowlisted lifecycle outputs, empty both Git
  and optional Actions R2 buckets in bounded pages, and always remove its
  temporary hash-token cleaner even after an ambiguous upload response.
- Pins every mirrored provider exactly and adds reproducible pull-request and
  release quality lanes. The random provider remains only as the pre-0.4 state
  destroy bridge and creates no resources.

## v0.4.1 — install fixes: D1 self-migration + upgrade provider bridge

Makes v0.4 actually install/upgrade cleanly via Takosumi/OpenTofu.

- **The Worker self-applies the D1 baseline schema on first use** (guarded by a
  `schema_migrations` ledger; the DDL is now fully `IF NOT EXISTS`). A fresh install
  no longer needs a separate `wrangler d1 migrations apply` step — otherwise D1 was
  empty and every collaboration endpoint 500'd.
- **Upgrade provider bridge:** re-declares the `hashicorp/random` provider (pinned to
  the runner mirror's `3.9.0`, added to the lockfile) so an offline/mirror-only runner
  can plan an upgrade from a pre-0.4 install and destroy the orphaned
  `random_id.signing_key` / `random_id.mcp_auth_token` resources still in its state.
  v0.4 creates no `random_*` resources; the declaration is a one-cycle bridge.

## v0.4.0 — GitHub-parity forge + self-hosted Actions

The big one: takos-git grows from a read-only Git Smart-HTTP hosting shell into a
GitHub-like collaborative Git host with self-hosted CI. Canonical spec:
[`docs/github-parity-build.md`](docs/github-parity-build.md).

### Added

- **Metadata plane (D1) + real ACL.** Workspace-scoped Principals, user/org owner
  namespaces, org memberships, teams, and per-repo roles (owner / maintainer / writer
  / reader). Public / private / internal visibility with existence non-disclosure
  (private → 404). Git objects and refs stay authoritative in R2; D1 is a rebuildable
  projection, and cross-store writes go through a single two-phase writer.
- **Code browser.** File tree, blob view (line numbers, blame, images), commit list,
  commit diff, ref compare — powered by new tree-diff, 3-way merge, merge-base, blame,
  and unified-diff primitives.
- **Collaboration core.** Issues, comments, labels, milestones; pull requests with
  reviews, inline comments, diff/files/commits, and merge (merge / squash / rebase)
  gated by branch protection; releases + assets + tags; forks + upstream sync; webhooks
  with deliveries; check runs + commit statuses.
- **Actions (self-hosted).** Workflow parser / scheduler / matrix, push + dispatch
  triggers, run/job/step persistence, and check-run projection — executed by a runner
  embedded in the Worker (Cloudflare Container + Durable Objects, Queue dispatch,
  in-container step executor for `run:` + checkout / upload-artifact / download-artifact).
- **GitHub-like web app.** A SolidJS + Vite SPA (code, issues, pull requests, actions,
  releases, settings), embedded into the single Worker artifact — no separate static
  asset binding required for an install.
- **Per-repo ACL on Git Smart-HTTP** when the metadata plane is present (a push needs
  the write scope AND a writer role AND branch-protection clearance); D1-less deploys
  keep working as scope-only Git hosting.
- Deploy runbook at [`docs/deploy.md`](docs/deploy.md).

### Notes

- Full GitHub REST / GraphQL / Actions wire-compatibility is not a goal; surfaces are
  versioned. Actions container execution requires the operator's `wrangler [[containers]]`
  step (see the deploy runbook); the control plane runs without it (runs stay queued).

## v0.3.x and earlier

Git Smart-HTTP hosting shell: clone / fetch / push over R2, Interface-OAuth auth,
repository-lifecycle MCP, browser OIDC session, and a read-only hosting API.
