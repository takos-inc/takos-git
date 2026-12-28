terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 2.0"
    }
    random = {
      source  = "registry.opentofu.org/hashicorp/random"
      version = "= 3.9.0"
    }
  }
}

locals {
  worker_artifact = {
    url    = var.worker_manifest_url
    sha256 = var.worker_manifest_sha256
  }

  accounts_issuer_url = trimsuffix(trimspace(var.takosumi_accounts_issuer_url), "/")
  accounts_client_id  = trimspace(var.takosumi_accounts_client_id)
  accounts_owner_sub  = trimspace(var.takosumi_accounts_owner_sub)
  redirect_uri        = trimspace(var.takosumi_accounts_redirect_uri)
  workspace_id        = trimspace(var.takosumi_workspace_id)
  capsule_id          = trimspace(var.takosumi_capsule_id)
  custom_domain       = trimspace(var.custom_domain)
  runner_image        = trimspace(var.actions_runner_image)

  has_oidc                 = local.accounts_issuer_url != "" && local.accounts_client_id != ""
  has_session_secret_var   = nonsensitive(trimspace(var.app_session_secret) != "")
  has_client_secret_var    = nonsensitive(trimspace(var.takosumi_accounts_client_secret) != "")
  has_webhook_secret_var   = nonsensitive(trimspace(var.webhook_secret_key) != "")
  has_published_mcp_token  = nonsensitive(trimspace(var.published_mcp_auth_token) != "")
  has_actions_runner_var   = nonsensitive(trimspace(var.actions_runner_secret) != "")
  has_actions_secrets_var  = nonsensitive(trimspace(var.actions_secrets_key) != "")
  allocate_session_secret  = local.has_oidc && !local.has_session_secret_var
  allocate_webhook_secret  = var.enable_metadata && !local.has_webhook_secret_var
  allocate_actions_runner  = var.enable_actions && !local.has_actions_runner_var
  allocate_actions_secrets = var.enable_actions && !local.has_actions_secrets_var

  effective_session_secret = local.has_session_secret_var ? trimspace(var.app_session_secret) : (local.allocate_session_secret ? random_bytes.app_session_secret[0].hex : "")
  effective_webhook_secret = local.has_webhook_secret_var ? trimspace(var.webhook_secret_key) : (local.allocate_webhook_secret ? random_bytes.webhook_secret_key[0].hex : "")
  effective_actions_runner = local.has_actions_runner_var ? trimspace(var.actions_runner_secret) : (local.allocate_actions_runner ? random_bytes.actions_runner_secret[0].hex : "")
  effective_actions_key    = local.has_actions_secrets_var ? trimspace(var.actions_secrets_key) : (local.allocate_actions_secrets ? random_bytes.actions_secrets_key[0].hex : "")

  canonical_app_url = var.app_url != "" ? var.app_url : (local.custom_domain != "" ? "https://${local.custom_domain}" : "")

  worker_vars = merge(
    local.canonical_app_url != "" ? { APP_URL = local.canonical_app_url } : {},
    local.accounts_issuer_url != "" ? { OIDC_ISSUER_URL = local.accounts_issuer_url } : {},
    local.has_oidc ? { OIDC_CLIENT_ID = local.accounts_client_id } : {},
    local.has_oidc && local.redirect_uri != "" ? { OIDC_REDIRECT_URI = local.redirect_uri } : {},
    local.has_oidc && local.accounts_owner_sub != "" ? { OIDC_OWNER_SUB = local.accounts_owner_sub } : {},
    local.capsule_id != "" ? { APP_CAPSULE_ID = local.capsule_id } : {},
    local.workspace_id != "" ? { APP_WORKSPACE_ID = local.workspace_id } : {},
  )

  worker_private_names = sort(concat(
    local.has_oidc ? ["APP_SESSION_SECRET"] : [],
    local.has_oidc && local.has_client_secret_var ? ["OIDC_CLIENT_SECRET"] : [],
    var.enable_metadata ? ["WEBHOOK_SECRET_KEY"] : [],
    local.has_published_mcp_token ? ["PUBLISHED_MCP_AUTH_TOKEN"] : [],
    var.enable_actions ? ["ACTIONS_RUNNER_SECRET", "ACTIONS_SECRETS_KEY"] : [],
  ))

  worker_private_inputs = merge(
    local.has_oidc ? { APP_SESSION_SECRET = local.effective_session_secret } : {},
    local.has_oidc && local.has_client_secret_var ? { OIDC_CLIENT_SECRET = trimspace(var.takosumi_accounts_client_secret) } : {},
    var.enable_metadata ? { WEBHOOK_SECRET_KEY = local.effective_webhook_secret } : {},
    local.has_published_mcp_token ? { PUBLISHED_MCP_AUTH_TOKEN = trimspace(var.published_mcp_auth_token) } : {},
    var.enable_actions ? {
      ACTIONS_RUNNER_SECRET = local.effective_actions_runner
      ACTIONS_SECRETS_KEY   = local.effective_actions_key
    } : {},
  )
}

resource "random_bytes" "app_session_secret" {
  count  = local.allocate_session_secret ? 1 : 0
  length = 32
}

resource "random_bytes" "webhook_secret_key" {
  count  = local.allocate_webhook_secret ? 1 : 0
  length = 32
}

resource "random_bytes" "actions_runner_secret" {
  count  = local.allocate_actions_runner ? 1 : 0
  length = 32
}

resource "random_bytes" "actions_secrets_key" {
  count  = local.allocate_actions_secrets ? 1 : 0
  length = 32
}

resource "edge_object_bucket" "objects" {
  name = "${var.project_name}-objects"
  spec = {}
}

resource "edge_sqlite_database" "metadata" {
  count = var.enable_metadata ? 1 : 0
  name  = "${var.project_name}-metadata"
  spec  = {}
}

resource "edge_object_bucket" "actions" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-actions"
  spec  = {}
}

resource "edge_queue" "workflows" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-workflows"
  spec = {
    message_retention_seconds = 345600
  }
}

resource "edge_queue" "workflows_dlq" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-workflows-dlq"
  spec = {
    message_retention_seconds = 604800
  }
}

resource "edge_actor_namespace" "actions_run" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-actions-run"
  spec = {
    class_name = "ActionsRunCoordinator"
  }
}

resource "edge_actor_namespace" "actions_job" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-actions-job"
  spec = {
    class_name = "ActionsJobRunner"
  }
}

resource "edge_container" "actions_runner" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-actions-runner"
  spec = {
    image     = local.runner_image
    exposure  = "private"
    port      = 8080
    cpu       = 1
    memory_mb = 2048
    disk_mb   = 4096

    health_check = {
      path                    = "/healthz"
      timeout_seconds         = 5
      startup_timeout_seconds = 30
    }

    scaling = {
      min_instances = 0
      max_instances = 4
    }

    ephemeral_instance     = true
    shutdown_grace_seconds = 30
    egress                 = var.actions_runner_outbound_internet ? "internet" : "none"

    env = {
      RUNNER_WORKSPACE  = "/work"
      RUNNER_SINGLE_JOB = "1"
    }
  }
}

resource "edge_worker" "worker" {
  name                      = var.project_name
  private_inputs_wo         = length(local.worker_private_names) > 0 ? local.worker_private_inputs : null
  private_inputs_wo_version = length(local.worker_private_names) > 0 ? var.private_inputs_version : null

  spec = {
    compatibility_date  = "2026-04-01"
    compatibility_flags = ["global_fetch_strictly_public"]

    code = {
      manifest = local.worker_artifact
    }

    vars             = local.worker_vars
    required_secrets = local.worker_private_names

    bindings = {
      buckets = merge(
        {
          BUCKET = { resource_uid = edge_object_bucket.objects.id }
        },
        var.enable_actions ? {
          R2_ACTIONS = { resource_uid = edge_object_bucket.actions[0].id }
        } : {},
      )

      sqlite = var.enable_metadata ? merge(
        {
          DB = { resource_uid = edge_sqlite_database.metadata[0].id }
        },
        var.enable_actions ? {
          ACTIONS_DB = { resource_uid = edge_sqlite_database.metadata[0].id }
        } : {},
      ) : null

      queues = var.enable_actions ? {
        WORKFLOW_QUEUE = { resource_uid = edge_queue.workflows[0].id }
      } : null

      actors = var.enable_actions ? {
        ACTIONS_RUN = { resource_uid = edge_actor_namespace.actions_run[0].id }
        ACTIONS_JOB = { resource_uid = edge_actor_namespace.actions_job[0].id }
      } : null

      services = var.enable_actions ? {
        ACTIONS_RUNNER = { resource_uid = edge_container.actions_runner[0].id }
      } : null
    }
  }

  lifecycle {
    precondition {
      condition     = !local.has_oidc || local.capsule_id != "" || local.workspace_id != ""
      error_message = "OIDC-authenticated installs require takosumi_capsule_id (or legacy takosumi_workspace_id) so browser and Interface OAuth claims match this installation."
    }

    precondition {
      condition     = local.redirect_uri == "" || local.canonical_app_url == "" || local.redirect_uri == "${local.canonical_app_url}/api/auth/callback"
      error_message = "takosumi_accounts_redirect_uri must equal <app_url>/api/auth/callback when app_url or custom_domain is set."
    }

    precondition {
      condition     = !var.enable_actions || (var.enable_metadata && local.runner_image != "")
      error_message = "enable_actions requires enable_metadata = true and a non-empty actions_runner_image."
    }
  }
}

resource "edge_custom_domain" "worker" {
  count = local.custom_domain != "" ? 1 : 0
  name  = "${var.project_name}-domain"
  spec = {
    hostname = local.custom_domain
    target   = { resource_uid = edge_worker.worker.id }
  }
}

resource "edge_cron_trigger" "maintenance" {
  count = var.enable_metadata ? 1 : 0
  name  = "${var.project_name}-maintenance"
  spec = {
    worker = {
      resource_uid = edge_worker.worker.id
    }
    cron = var.maintenance_cron
  }
}

resource "edge_queue_consumer" "workflows" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-workflows-consumer"
  spec = {
    queue                     = { resource_uid = edge_queue.workflows[0].id }
    worker                    = { resource_uid = edge_worker.worker.id }
    max_batch_size            = 10
    max_batch_timeout_seconds = 5
    max_concurrency           = 4
    max_retries               = 5
    retry_delay_seconds       = 30
    dead_letter_queue         = { resource_uid = edge_queue.workflows_dlq[0].id }
  }
}
