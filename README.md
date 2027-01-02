# Takos Git

Standalone collaborative Git hosting service (`git clone` / `fetch` / `push`, code browser, issues, pull requests, reviews, releases, webhooks, checks, and repository lifecycle MCP) backed by an authoritative object store (R2 / local disk) and an optional SQLite/D1 metadata plane.

Repository: <https://github.com/takos-inc/takos-git>

## Architecture

- **Git data plane (`BUCKET`)**: Git packs with one index per repository, and atomic per-repository refs documents updated with ETag compare-and-swap (CAS). Fast-forward enforcement, pack/checksum/delta validation, and object closure checks run in the Worker.
- **Metadata plane (`DB`, optional)**: SQLite/D1 stores repository metadata, ACLs, branch protection, issues, pull requests, reviews, releases, forks, webhooks, and checks. Forward-only migrations self-apply idempotently on first use.
- **Web UI**: Solid + Vite + Tailwind SPA embedded directly into `dist/worker.js` at build time under a strict CSP (`script-src 'self'`).
- **MCP (`/mcp`)**: Dependency-free Streamable HTTP MCP server exposing `git_repo_list`, `git_repo_create`, `git_repo_info`, and `git_repo_delete`. Clone, commit, fetch, and push use the standard Git CLI.
- **Auth boundaries**:
  - Browser sign-in uses OIDC authorization code + PKCE (Takosumi Accounts or compatible issuer) with per-request UserInfo revalidation.
  - Git Smart HTTP accepts a person's access token (`tkg_`), created under **Access tokens** in the web UI, or for automation a short-lived Interface OAuth credential (`taksrv_`) with `source.git.smart_http.read` (clone/fetch) or `source.git.smart_http.write` (push). Access tokens work nowhere else.
  - `/api/v1` accepts a browser session or `source.git.hosting.*` Interface OAuth credentials; per-repository ACLs enforce access when `DB` is bound.
  - `/mcp` accepts `mcp.invoke` Interface OAuth or an explicit standalone `PUBLISHED_MCP_AUTH_TOKEN`.

See [`docs/collaborative-hosting.md`](docs/collaborative-hosting.md) for product boundaries, recovery semantics, and Actions runner status.

## Launch Options

### 1. Local Development

Requires [Bun](https://bun.sh/) (`>= 1.3`).

```sh
bun install
bun --cwd web install
cp .env.example .env

# Start the local Worker + file-backed object store + SQLite metadata server on :8787
bun run dev

# Optional: run the Vite SPA dev server (proxies /api, /git, /mcp, /healthz to :8787)
bun run dev:web
```

Verify health:

```sh
curl http://127.0.0.1:8787/healthz
curl http://127.0.0.1:8787/api/v1/ping
```

### 2. Docker / Docker Compose (Self-Host)

Multi-stage image building `web/dist` + `dist/worker.js` and storing Git objects and SQLite metadata in a persistent `/data` volume:

```sh
cp deploy/docker/.env.example deploy/docker/.env
# Edit deploy/docker/.env with APP_URL, WEBHOOK_SECRET_KEY, and optional OIDC/MCP settings

docker compose -f deploy/docker/compose.yml up -d --build
```

An optional Actions step-executor container profile (`containers/runner/Dockerfile`) is included:

```sh
docker compose -f deploy/docker/compose.yml --profile actions up -d --build
```

### 3. Cloudflare Direct

#### Option A — OpenTofu (`deploy/cloudflare/`)

Build the Worker bundle, then apply with `cloudflare/cloudflare` `5.19.1`:

```sh
bun install && bun --cwd web install && bun run build

export CLOUDFLARE_API_TOKEN="<token>"
tofu -chdir=deploy/cloudflare init
tofu -chdir=deploy/cloudflare apply \
  -var cloudflare_account_id="<account-id>" \
  -var cloudflare_workers_subdomain="<workers-subdomain>" \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var takosumi_accounts_client_id="<oidc-client-id>"
```

See [`deploy/cloudflare/README.md`](deploy/cloudflare/README.md) for custom domain and secret options.

#### Option B — Wrangler (`wrangler.toml`)

```sh
bun run build
wrangler r2 bucket create takos-git-objects
wrangler d1 create takos-git-metadata
# Set database_id in wrangler.toml, configure secrets via `wrangler secret put`
wrangler deploy
```

### 4. Takoform Edge 2.0.0 / Takosumi (Pure-Edge)

Deploy with zero containers on any Takoform Edge Forms `2.0.0` host (including Takoserver) via [`deploy/takoform-edge-v2/`](deploy/takoform-edge-v2/README.md). The module defaults to the immutable pinned `Worker/2.0.0` manifest committed in this repository:

```sh
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"

tofu -chdir=deploy/takoform-edge-v2 init
tofu -chdir=deploy/takoform-edge-v2 apply \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var takosumi_accounts_client_id="<oidc-client-id>"
```

For Takosumi catalog and multi-target compatibility, the repository also maintains `.well-known/tcs.json`, `.well-known/takosumi.json`, `install-options.json`, root `main.tf` (release-locked Cloudflare module, see [`docs/deploy.md`](docs/deploy.md)), `deploy/takoform-v1/`, and `deploy/takoform/`.

## HTTP Surface

| Method | Path | Auth / Permission | Purpose |
| --- | --- | --- | --- |
| `GET` | `/healthz` | None | Liveness probe |
| `GET` | `/`, `/ui` | None | Web SPA / console |
| `GET` | `/api/auth/login`, `/api/auth/callback` | OIDC | Browser sign-in (PKCE) |
| `GET` | `/api/auth/session` | Cookie | Browser session status |
| `POST` | `/api/auth/logout` | Cookie | Browser sign-out |
| `GET` / `POST` / `PATCH` / `DELETE` | `/api/v1/...` | Browser session or `source.git.hosting.*` | Repos, code browser, issues, PRs, reviews, releases, webhooks, checks |
| `GET` / `POST` / `DELETE` | `/api/v1/access-tokens` | Browser session only | The signed-in person's access tokens for Git |
| `GET` / `POST` | `/git/<owner>/<repo>.git/info/refs`, `/git-upload-pack` | Access token or `source.git.smart_http.read` | Clone / fetch |
| `GET` / `POST` | `/git/<owner>/<repo>.git/info/refs`, `/git-receive-pack` | Access token with read and write, or `source.git.smart_http.write` | Validated push |
| `POST` | `/mcp` | `mcp.invoke` or `PUBLISHED_MCP_AUTH_TOKEN` | Repository lifecycle MCP |

## Deletion and Cleanup

- Deleting a repository tombstones its namespace immediately (`202 Accepted`) and removes repository-owned objects, release assets, webhook payloads, and Actions logs/artifacts after a 10-minute quarantine via scheduled maintenance. Re-creating a repository with the same name uses a new generation so stale cleanup jobs never touch new data.
- Because the Cloudflare provider cannot destroy non-empty R2 buckets, run `TAKOS_GIT_CLOUDFLARE_API_MODE=direct bun run git:pre-destroy` (or the Takosumi `pre_destroy` lifecycle action) before `tofu destroy`.

## Development and Releases

```sh
bun run check # Format, OpenTofu checks, typecheck, Worker + web tests, full build
```

Official immutable Worker releases are published only via the repository-owned entrypoint (GitHub Actions does not deploy or publish):

```sh
bun run deploy -- takos-git-worker-release           # Dry-run candidate check on clean origin/main
bun run deploy -- takos-git-worker-release --execute # Publish immutable tag + release assets
```

After publishing, record the verified artifact digests in `release.lock.json` in a follow-up commit.

## Security

Report vulnerabilities privately to **security@takos.jp**. See [`SECURITY.md`](SECURITY.md).
