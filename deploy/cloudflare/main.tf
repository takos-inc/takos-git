terraform {
  required_version = ">= 1.5"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "= 5.19.1"
    }
    random = {
      source  = "hashicorp/random"
      version = "= 3.9.0"
    }
  }
}

variable "cloudflare_account_id" {
  description = "Cloudflare account ID receiving the Takos Git Worker, R2 bucket, and D1 database."
  type        = string

  validation {
    condition     = trimspace(var.cloudflare_account_id) != ""
    error_message = "cloudflare_account_id is required."
  }
}

variable "project_name" {
  description = "Prefix for Worker, R2 bucket, and D1 database names."
  type        = string
  default     = "takos-git"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,50}[a-z0-9]$", var.project_name))
    error_message = "project_name must be 3-52 lowercase letters, numbers, or hyphens."
  }
}

variable "worker_bundle_path" {
  description = "Path to the built Worker bundle produced by `bun run build` (relative to this module or absolute)."
  type        = string
  default     = "../../dist/worker.js"
}

variable "enable_metadata" {
  description = "Provision the D1 metadata database (DB binding) for repositories, ACLs, issues, PRs, reviews, releases, webhooks, and checks."
  type        = bool
  default     = true
}

variable "maintenance_cron" {
  description = "Cron schedule draining leased webhook deliveries and repository deletion quarantine."
  type        = string
  default     = "* * * * *"
}

variable "public_url" {
  description = "Optional canonical HTTPS origin. When omitted, derived from custom_domain or cloudflare_workers_subdomain."
  type        = string
  default     = ""

  validation {
    condition     = trimspace(var.public_url) == "" || can(regex("^https://([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\\[[0-9A-Fa-f:]+\\])(:[0-9]{1,5})?/?$", trimspace(var.public_url)))
    error_message = "public_url must be empty or a bare HTTPS origin."
  }
}

variable "cloudflare_workers_subdomain" {
  description = "Cloudflare workers.dev account subdomain used when public_url and custom_domain are unset."
  type        = string
  default     = ""
}

variable "enable_workers_dev_subdomain" {
  description = "Expose the Worker on workers.dev."
  type        = bool
  default     = true
}

variable "custom_domain" {
  description = "Optional custom hostname attached via cloudflare_workers_custom_domain (requires cloudflare_zone_id)."
  type        = string
  default     = ""
}

variable "cloudflare_zone_id" {
  description = "Cloudflare zone ID owning custom_domain."
  type        = string
  default     = ""
}

variable "takosumi_capsule_id" {
  description = "Optional app/Capsule ID matched against OIDC and Interface OAuth claims."
  type        = string
  default     = ""
}

variable "takosumi_workspace_id" {
  description = "Optional legacy Workspace ID matched against OIDC and Interface OAuth claims."
  type        = string
  default     = ""
}

variable "takosumi_accounts_issuer_url" {
  description = "Optional OIDC issuer origin for browser sign-in and Interface OAuth verification."
  type        = string
  default     = ""
}

variable "takosumi_accounts_client_id" {
  description = "Optional OIDC client ID for browser sign-in."
  type        = string
  default     = ""
}

variable "takosumi_accounts_client_secret" {
  description = "Optional confidential OIDC client secret."
  type        = string
  default     = ""
  sensitive   = true
}

variable "takosumi_accounts_redirect_uri" {
  description = "Optional registered OIDC callback URI (<launch_url>/api/auth/callback)."
  type        = string
  default     = ""
}

variable "app_session_secret" {
  description = "Optional HMAC secret (>= 32 chars) for browser session cookies. Auto-generated in state when OIDC is enabled and this is empty."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = trimspace(var.app_session_secret) == "" || length(trimspace(var.app_session_secret)) >= 32
    error_message = "app_session_secret must be empty or at least 32 characters."
  }
}

variable "webhook_secret_key" {
  description = "Optional HMAC sealing/signing key (>= 32 chars) for webhooks. Auto-generated in state when enable_metadata is true and this is empty."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = trimspace(var.webhook_secret_key) == "" || length(trimspace(var.webhook_secret_key)) >= 32
    error_message = "webhook_secret_key must be empty or at least 32 characters."
  }
}

variable "published_mcp_auth_token" {
  description = "Optional standalone bearer token (>= 32 chars) protecting /mcp."
  type        = string
  default     = ""
  sensitive   = true

  validation {
    condition     = trimspace(var.published_mcp_auth_token) == "" || length(trimspace(var.published_mcp_auth_token)) >= 32
    error_message = "published_mcp_auth_token must be empty or at least 32 characters."
  }
}

variable "worker_compatibility_date" {
  description = "Cloudflare Workers compatibility date."
  type        = string
  default     = "2026-04-01"
}

variable "worker_compatibility_flags" {
  description = "Cloudflare Workers compatibility flags."
  type        = set(string)
  default     = ["global_fetch_strictly_public"]
}

locals {
  bundle_path = startswith(var.worker_bundle_path, "/") ? var.worker_bundle_path : "${path.module}/${var.worker_bundle_path}"

  custom_domain_enabled = trimspace(var.custom_domain) != "" && trimspace(var.cloudflare_zone_id) != ""
  workers_dev_url       = trimspace(var.cloudflare_workers_subdomain) != "" ? "https://${var.project_name}.${trimspace(var.cloudflare_workers_subdomain)}.workers.dev" : null
  custom_domain_url     = local.custom_domain_enabled ? "https://${trimspace(var.custom_domain)}" : null
  public_origin         = trimsuffix(trimspace(var.public_url), "/")
  launch_url            = local.public_origin != "" ? local.public_origin : (local.custom_domain_url != null ? local.custom_domain_url : local.workers_dev_url)

  issuer_url             = trimsuffix(trimspace(var.takosumi_accounts_issuer_url), "/")
  client_id              = trimspace(var.takosumi_accounts_client_id)
  client_secret          = trimspace(var.takosumi_accounts_client_secret)
  redirect_uri           = trimspace(var.takosumi_accounts_redirect_uri)
  capsule_id             = trimspace(var.takosumi_capsule_id)
  workspace_id           = trimspace(var.takosumi_workspace_id)
  has_oidc               = local.issuer_url != "" && local.client_id != ""
  allocate_session       = local.has_oidc && nonsensitive(trimspace(var.app_session_secret) == "")
  allocate_webhook       = var.enable_metadata && nonsensitive(trimspace(var.webhook_secret_key) == "")
  effective_session      = nonsensitive(trimspace(var.app_session_secret) != "") ? trimspace(var.app_session_secret) : (local.allocate_session ? random_password.app_session_secret[0].result : "")
  effective_webhook      = nonsensitive(trimspace(var.webhook_secret_key) != "") ? trimspace(var.webhook_secret_key) : (local.allocate_webhook ? random_password.webhook_secret_key[0].result : "")
  provided_mcp_token     = trimspace(var.published_mcp_auth_token)
  objects_bucket_name    = "${var.project_name}-objects"
  metadata_database_name = "${var.project_name}-metadata"
}

resource "random_password" "app_session_secret" {
  count   = local.allocate_session ? 1 : 0
  length  = 64
  special = false
}

resource "random_password" "webhook_secret_key" {
  count   = local.allocate_webhook ? 1 : 0
  length  = 64
  special = false
}

resource "cloudflare_r2_bucket" "objects" {
  account_id = var.cloudflare_account_id
  name       = local.objects_bucket_name
}

resource "cloudflare_d1_database" "metadata" {
  count      = var.enable_metadata ? 1 : 0
  account_id = var.cloudflare_account_id
  name       = local.metadata_database_name
}

resource "cloudflare_workers_script" "worker" {
  account_id          = var.cloudflare_account_id
  script_name         = var.project_name
  content_file        = local.bundle_path
  content_sha256      = filesha256(local.bundle_path)
  main_module         = "worker.js"
  compatibility_date  = var.worker_compatibility_date
  compatibility_flags = var.worker_compatibility_flags

  bindings = concat(
    [
      {
        type        = "r2_bucket"
        name        = "BUCKET"
        bucket_name = cloudflare_r2_bucket.objects.name
      },
    ],
    local.launch_url != null ? [
      {
        type = "plain_text"
        name = "APP_URL"
        text = local.launch_url
      },
    ] : [],
    var.enable_metadata ? [
      {
        type = "d1"
        name = "DB"
        id   = cloudflare_d1_database.metadata[0].id
      },
      {
        type = "secret_text"
        name = "WEBHOOK_SECRET_KEY"
        text = local.effective_webhook
      },
    ] : [],
    local.issuer_url != "" ? [
      {
        type = "plain_text"
        name = "OIDC_ISSUER_URL"
        text = local.issuer_url
      },
    ] : [],
    local.has_oidc ? [
      {
        type = "plain_text"
        name = "OIDC_CLIENT_ID"
        text = local.client_id
      },
      {
        type = "secret_text"
        name = "APP_SESSION_SECRET"
        text = local.effective_session
      },
    ] : [],
    local.has_oidc && nonsensitive(local.client_secret != "") ? [
      {
        type = "secret_text"
        name = "OIDC_CLIENT_SECRET"
        text = local.client_secret
      },
    ] : [],
    local.has_oidc && local.redirect_uri != "" ? [
      {
        type = "plain_text"
        name = "OIDC_REDIRECT_URI"
        text = local.redirect_uri
      },
    ] : [],
    local.capsule_id != "" ? [
      {
        type = "plain_text"
        name = "APP_CAPSULE_ID"
        text = local.capsule_id
      },
    ] : [],
    local.workspace_id != "" ? [
      {
        type = "plain_text"
        name = "APP_WORKSPACE_ID"
        text = local.workspace_id
      },
    ] : [],
    nonsensitive(local.provided_mcp_token != "") ? [
      {
        type = "secret_text"
        name = "PUBLISHED_MCP_AUTH_TOKEN"
        text = local.provided_mcp_token
      },
    ] : [],
  )

  lifecycle {
    precondition {
      condition     = (trimspace(var.custom_domain) == "") == (trimspace(var.cloudflare_zone_id) == "")
      error_message = "custom_domain and cloudflare_zone_id must be supplied together."
    }

    precondition {
      condition     = !local.has_oidc || local.capsule_id != "" || local.workspace_id != ""
      error_message = "OIDC browser sign-in requires takosumi_capsule_id or takosumi_workspace_id."
    }
  }
}

resource "cloudflare_workers_cron_trigger" "maintenance" {
  count       = var.enable_metadata ? 1 : 0
  account_id  = var.cloudflare_account_id
  script_name = cloudflare_workers_script.worker.script_name

  schedules = [
    {
      cron = var.maintenance_cron
    },
  ]
}

resource "cloudflare_workers_script_subdomain" "worker" {
  count            = var.enable_workers_dev_subdomain ? 1 : 0
  account_id       = var.cloudflare_account_id
  script_name      = cloudflare_workers_script.worker.script_name
  enabled          = true
  previews_enabled = false
}

resource "cloudflare_workers_custom_domain" "worker" {
  count      = local.custom_domain_enabled ? 1 : 0
  account_id = var.cloudflare_account_id
  zone_id    = trimspace(var.cloudflare_zone_id)
  hostname   = trimspace(var.custom_domain)
  service    = cloudflare_workers_script.worker.script_name
}
