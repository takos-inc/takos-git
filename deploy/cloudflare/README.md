# Takos Git — Cloudflare Direct Deployment

Self-contained OpenTofu module for deploying Takos Git directly to your own Cloudflare account using `cloudflare/cloudflare` `5.19.1`.

## Prerequisites

1. Build the self-contained Worker bundle (embeds the built `web/` SPA):
   ```sh
   bun install
   bun --cwd web install
   bun run build
   ```
2. Export `CLOUDFLARE_API_TOKEN` with permissions for Workers Scripts, R2 Storage, D1, and (if using a custom domain) Zone Workers Routes/Custom Domains.

## Usage

```sh
tofu -chdir=deploy/cloudflare init
tofu -chdir=deploy/cloudflare apply \
  -var cloudflare_account_id="<account-id>" \
  -var cloudflare_workers_subdomain="<workers-subdomain>" \
  -var takosumi_capsule_id="<capsule-id>" \
  -var takosumi_accounts_issuer_url="https://accounts.example.com" \
  -var takosumi_accounts_client_id="<oidc-client-id>"
```

The Worker automatically applies its forward-only D1 schema migrations on the first request to `DB`. A 1-minute cron trigger drains leased webhook deliveries and repository deletion quarantine.

## Verification

```sh
tofu -chdir=deploy/cloudflare init -backend=false -lockfile=readonly
tofu -chdir=deploy/cloudflare validate
tofu -chdir=deploy/cloudflare test
```
