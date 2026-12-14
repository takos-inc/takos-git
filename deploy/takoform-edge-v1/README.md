# Takos Git — Takoform Edge v1 Deployment

Pure-Edge OpenTofu module deploying Takos Git on any compatible Takoform Edge Forms `1.0.0` host (including Takoserver) using `registry.opentofu.org/takos-inc/edge` (`>= 1.1.0, < 2.0.0`).

By default, Takos Git runs with **zero containers**: Git Smart HTTP (`git clone` / `fetch` / `push`), collaborative forge APIs, the embedded SolidJS web UI, and Streamable HTTP MCP (`/mcp`) all execute inside a single portable Web-Standard ESM Worker bundle backed by an ObjectBucket (`BUCKET`) and SQLiteDatabase (`DB`).

## Resources Provisioned

- `edge_module_worker` — Worker identity (`takos-git` by default)
- `edge_object_bucket` (`BUCKET`) — authoritative Git objects and refs
- `edge_sqlite_database` (`DB`, enabled by default) — repositories, ACLs, issues, PRs, reviews, releases, webhooks, and checks (the Worker embeds and self-applies forward-only migrations idempotently on first use via `schema_migrations`)
- `edge_worker_bundle` + `edge_worker_version` + `edge_worker_deployment` — content-addressed rotatable Pure-Edge Worker bundle pinned by immutable `raw.githubusercontent.com` commit SHA and SHA-256 digest, with embedded web UI and write-only secrets (`private_inputs_wo`)
- `edge_worker_endpoint` (+ optional `edge_worker_custom_domain`) — public HTTPS entry
- `edge_worker_cron_trigger` (`* * * * *`, when `enable_metadata = true`) — leased webhook outbox and repository deletion quarantine drain
- Optional `enable_actions = true` (off by default) — `R2_ACTIONS` bucket, `WORKFLOW_QUEUE` + DLQ + consumer, `ACTIONS_RUN` / `ACTIONS_JOB` actor namespaces, and `edge_container` runner built from `containers/runner/Dockerfile`

## Usage

`worker_manifest_url` and `worker_manifest_sha256` default to the pinned immutable release artifact committed in this repository, so no external artifact hosting is required:

```sh
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var takosumi_accounts_client_id="<oidc-client-id>"
```

All sensitive values (`app_session_secret`, `webhook_secret_key`, `takosumi_accounts_client_secret`, `published_mcp_auth_token`, `actions_runner_secret`, `actions_secrets_key`) are delivered write-only via `private_inputs_wo` on `edge_worker_version`. When omitted, generated secrets use `random_bytes` (stored in sensitive OpenTofu state; pass explicit values via `-var` or ephemeral variables to keep generated secrets out of state). Bump `private_inputs_version` when rotating any secret.

## Verification

```sh
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```
