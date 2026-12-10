terraform {
  required_version = ">= 1.11.0"

  required_providers {
    edge = {
      source  = "registry.opentofu.org/takos-inc/edge"
      version = "~> 1.0"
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

  has_schema_manifest = var.enable_metadata && trimspace(var.schema_manifest_url) != ""
  schema_artifact = {
    url    = trimspace(var.schema_manifest_url)
    sha256 = trimspace(var.schema_manifest_sha256)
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

  worker_handlers = var.enable_actions ? ["fetch", "scheduled", "queue"] : ["fetch", "scheduled"]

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

  bindings_fingerprint = {
    objects_bucket = "${var.project_name}-objects"
    metadata_db    = var.enable_metadata ? "${var.project_name}-metadata" : null
    actions        = var.enable_actions ? "${var.project_name}-actions:${local.runner_image}:${var.actions_runner_revision}" : null
  }

  worker_bundle_revision = substr(sha256(jsonencode(local.worker_artifact)), 0, 16)
  schema_revision        = local.has_schema_manifest ? substr(sha256(jsonencode(local.schema_artifact)), 0, 16) : ""

  worker_version_name = "${var.project_name}-ver-${substr(sha256(jsonencode({
    bundle                 = local.worker_bundle_revision
    handlers               = local.worker_handlers
    vars                   = local.worker_vars
    private_names          = local.worker_private_names
    private_inputs_version = var.private_inputs_version
    bindings               = local.bindings_fingerprint
  })), 0, 16)}"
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

resource "edge_module_worker" "worker" {
  name = var.project_name
}

resource "edge_object_bucket" "objects" {
  name = "${var.project_name}-objects"
}

resource "edge_sqlite_database" "metadata" {
  count = var.enable_metadata ? 1 : 0
  name  = "${var.project_name}-metadata"
}

resource "edge_sqlite_migration_set" "metadata" {
  count = local.has_schema_manifest ? 1 : 0
  name  = "${var.project_name}-schema-${local.schema_revision}"
  spec = {
    artifact = local.schema_artifact
  }

  lifecycle {
    create_before_destroy = true

    precondition {
      condition     = trimspace(var.schema_manifest_sha256) != ""
      error_message = "schema_manifest_sha256 is required whenever schema_manifest_url is set."
    }
  }
}

resource "edge_sqlite_migration_application" "metadata" {
  count = local.has_schema_manifest ? 1 : 0
  name  = "${var.project_name}-schema-apply-${local.schema_revision}"
  spec = {
    database      = { resource_uid = edge_sqlite_database.metadata[0].id }
    migration_set = { resource_uid = edge_sqlite_migration_set.metadata[0].id }
  }
}

resource "edge_object_bucket" "actions" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-actions"
}

resource "edge_at_least_once_queue" "workflows" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-workflows"
  spec = {
    delivery_delay_seconds    = 0
    message_retention_seconds = 345600
  }
}

resource "edge_at_least_once_queue" "workflows_dlq" {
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
    worker     = { resource_uid = edge_module_worker.worker.id }
    class_name = "ActionsRunCoordinator"
  }
}

resource "edge_actor_namespace" "actions_job" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-actions-job"
  spec = {
    worker     = { resource_uid = edge_module_worker.worker.id }
    class_name = "ActionsJobRunner"
  }
}

resource "edge_container" "actions_runner" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-actions-runner"
  spec = {
    image             = local.runner_image
    http_port         = 8080
    health_path       = "/healthz"
    workload_revision = var.actions_runner_revision
    environment = {
      PORT             = "8080"
      RUNNER_WORKSPACE = "/work"
    }
    required_sensitive_vars = []
    outbound_internet       = var.actions_runner_outbound_internet
  }
}

resource "edge_worker_bundle" "worker" {
  name = "${var.project_name}-bundle-${local.worker_bundle_revision}"
  spec = {
    artifact = local.worker_artifact
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "edge_worker_version" "worker" {
  name                      = local.worker_version_name
  private_inputs_wo         = length(local.worker_private_names) > 0 ? local.worker_private_inputs : null
  private_inputs_wo_version = length(local.worker_private_names) > 0 ? var.private_inputs_version : null

  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    bundle = {
      resource_uid = edge_worker_bundle.worker.id
    }
    handlers                = local.worker_handlers
    vars_json               = jsonencode(local.worker_vars)
    required_sensitive_vars = local.worker_private_names

    bucket_bindings = concat(
      [
        {
          name     = "BUCKET"
          resource = { resource_uid = edge_object_bucket.objects.id }
        },
      ],
      var.enable_actions ? [
        {
          name     = "R2_ACTIONS"
          resource = { resource_uid = edge_object_bucket.actions[0].id }
        },
      ] : [],
    )

    sqlite_bindings = concat(
      var.enable_metadata ? [
        {
          name     = "DB"
          resource = { resource_uid = edge_sqlite_database.metadata[0].id }
        },
      ] : [],
      var.enable_actions ? [
        {
          name     = "ACTIONS_DB"
          resource = { resource_uid = edge_sqlite_database.metadata[0].id }
        },
      ] : [],
    )

    queue_producer_bindings = var.enable_actions ? [
      {
        name     = "WORKFLOW_QUEUE"
        resource = { resource_uid = edge_at_least_once_queue.workflows[0].id }
      },
    ] : []

    actor_bindings = var.enable_actions ? [
      {
        name     = "ACTIONS_RUN"
        resource = { resource_uid = edge_actor_namespace.actions_run[0].id }
      },
      {
        name     = "ACTIONS_JOB"
        resource = { resource_uid = edge_actor_namespace.actions_job[0].id }
      },
    ] : []

    container_bindings = var.enable_actions ? [
      {
        name     = "ACTIONS_RUNNER"
        resource = { resource_uid = edge_container.actions_runner[0].id }
      },
    ] : []
  }

  depends_on = [edge_sqlite_migration_application.metadata]

  lifecycle {
    create_before_destroy = true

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

resource "edge_worker_deployment" "worker" {
  name = "${var.project_name}-deployment"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    versions = [
      {
        worker_version = {
          resource_uid = edge_worker_version.worker.id
        }
        weight = 10000
      },
    ]
  }
}

resource "edge_worker_endpoint" "worker" {
  name = "${var.project_name}-endpoint"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
  }

  depends_on = [edge_worker_deployment.worker]
}

resource "edge_worker_custom_domain" "worker" {
  count = local.custom_domain != "" ? 1 : 0
  name  = "${var.project_name}-domain"
  spec = {
    worker   = { resource_uid = edge_module_worker.worker.id }
    hostname = local.custom_domain
  }

  depends_on = [edge_worker_deployment.worker]
}

resource "edge_worker_cron_trigger" "maintenance" {
  name = "${var.project_name}-maintenance"
  spec = {
    worker = {
      resource_uid = edge_module_worker.worker.id
    }
    cron = var.maintenance_cron
  }

  depends_on = [edge_worker_deployment.worker]
}

resource "edge_queue_consumer" "workflows" {
  count = var.enable_actions ? 1 : 0
  name  = "${var.project_name}-workflows-consumer"
  spec = {
    queue                     = { resource_uid = edge_at_least_once_queue.workflows[0].id }
    worker                    = { resource_uid = edge_module_worker.worker.id }
    max_batch_size            = 10
    max_batch_timeout_seconds = 5
    max_concurrency           = 4
    max_retries               = 5
    retry_delay_seconds       = 30
    dead_letter_queue         = { resource_uid = edge_at_least_once_queue.workflows_dlq[0].id }
  }

  depends_on = [edge_worker_deployment.worker]
}
