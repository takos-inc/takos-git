# Takos Git on `takos-inc/edge` `~> 2.0`

OpenTofu module deploying Takos Git on any compatible Takoform Edge Forms `2.0.0` host (including Takoserver) using `registry.opentofu.org/takos-inc/edge` `~> 2.0`.

## Resources Provisioned

- `edge_worker` (`takos-git` by default) with in-place blue/green code manifest (`moduleType: "esm"`), write-only secrets (`private_inputs_wo`), and Host-assigned HTTPS `url`
- `edge_object_bucket` (`BUCKET`, standard `R2Bucket`) — authoritative Git objects and refs
- `edge_sqlite_database` (`DB`, standard `D1Database`, enabled by default via `enable_metadata = true`) — collaboration metadata (repos, issues, PRs, reviews, releases, webhooks, checks)
- `edge_cron_trigger` (`* * * * *`, when `enable_metadata = true`) — webhook and deletion quarantine maintenance
- Optional `edge_custom_domain` when `custom_domain` is set
- Optional Actions stack (`enable_actions = true`): `R2_ACTIONS` `edge_object_bucket`, `WORKFLOW_QUEUE` + DLQ `edge_queue` + `edge_queue_consumer`, Layer-0 `edge_actor_namespace` (`ActionsRunCoordinator`, `ActionsJobRunner`), and private `edge_container` (`Container/2.0.0/`, bound to the Worker via `bindings.services.ACTIONS_RUNNER`)

## Artifact Regeneration

```sh
bun run build
EDGE_V2_ARTIFACT_BASE_URL=https://raw.githubusercontent.com/takos-inc/takos-git/<artifact-commit>/deploy/takoform-edge-v2/artifacts \\
  bun scripts/build-edge-v2-artifacts.ts
```

The script accepts only a 40-character source commit SHA in the artifact URL. Commit the generated worker bytes first, then regenerate the manifest with that commit SHA. Commit the manifest, and point `worker_manifest_url` at the immutable raw URL for that manifest commit while updating `worker_manifest_sha256` to its exact bytes. Do not use `main` or `HEAD` for either URL.

## Usage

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

## Verification

```sh
tofu -chdir=deploy/takoform-edge-v2 init -backend=false
tofu -chdir=deploy/takoform-edge-v2 validate
tofu -chdir=deploy/takoform-edge-v2 test
```
