# Takos Git — Takoform Edge v1 Deployment

OpenTofu module deploying Takos Git on any compatible Takoform Edge Forms `1.0.0` host (including Takoserver) using `registry.opentofu.org/takos-inc/edge` `~> 1.0`.

## Resources Provisioned

- `edge_module_worker` — Worker identity (`takos-git` by default)
- `edge_object_bucket` (`BUCKET`) — authoritative Git objects and refs
- `edge_sqlite_database` (`DB`, enabled by default) — repositories, ACLs, issues, PRs, reviews, releases, webhooks, checks (Worker self-applies forward-only migrations on first use; optional `schema_manifest_url` attaches an `edge_sqlite_migration_set`)
- `edge_worker_bundle` + `edge_worker_version` + `edge_worker_deployment` — Worker bundle with embedded web UI and write-only secrets (`private_inputs_wo`)
- `edge_worker_endpoint` (+ optional `edge_worker_custom_domain`) — public HTTPS entry
- `edge_worker_cron_trigger` (`* * * * *`) — leased webhook outbox and repository deletion quarantine drain
- Optional `enable_actions = true` — `R2_ACTIONS` bucket, `WORKFLOW_QUEUE` + DLQ + consumer, `ACTIONS_RUN` / `ACTIONS_JOB` actor namespaces, and `edge_container` runner built from `containers/runner/Dockerfile`

## Usage

```sh
export TAKOFORM_ENDPOINT="https://api.takoserver.com"
export TAKOFORM_TOKEN="<bearer-token>"
export TAKOFORM_ALLOWANCE_ID="<allowance-id>"

tofu -chdir=deploy/takoform-edge-v1 init
tofu -chdir=deploy/takoform-edge-v1 apply \
  -var worker_manifest_url="https://artifacts.example.com/takos-git/worker-manifest.json" \
  -var worker_manifest_sha256="<64-hex-sha256>" \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var takosumi_accounts_client_id="<oidc-client-id>"
```

All sensitive values (`app_session_secret`, `webhook_secret_key`, `takosumi_accounts_client_secret`, `published_mcp_auth_token`, `actions_runner_secret`, `actions_secrets_key`) are delivered write-only via `private_inputs_wo`. Bump `private_inputs_version` when rotating any secret.

## Verification

```sh
tofu -chdir=deploy/takoform-edge-v1 init -backend=false -lockfile=readonly
tofu -chdir=deploy/takoform-edge-v1 validate
tofu -chdir=deploy/takoform-edge-v1 test
```
