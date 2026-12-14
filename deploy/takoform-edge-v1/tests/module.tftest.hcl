mock_provider "edge" {
  mock_resource "edge_module_worker" {
    defaults = {
      id = "uid-worker-git"
    }
  }
  mock_resource "edge_object_bucket" {
    defaults = {
      id = "uid-bucket-git"
    }
  }
  mock_resource "edge_sqlite_database" {
    defaults = {
      id = "uid-db-git"
    }
  }
  mock_resource "edge_at_least_once_queue" {
    defaults = {
      id = "uid-queue-git"
    }
  }
  mock_resource "edge_queue_consumer" {
    defaults = {
      id = "uid-consumer-git"
    }
  }
  mock_resource "edge_actor_namespace" {
    defaults = {
      id = "uid-actor-git"
    }
  }
  mock_resource "edge_container" {
    defaults = {
      id = "uid-container-git"
    }
  }
  mock_resource "edge_worker_bundle" {
    defaults = {
      id = "uid-bundle-git"
    }
  }
  mock_resource "edge_worker_version" {
    defaults = {
      id = "uid-version-git"
    }
  }
  mock_resource "edge_worker_deployment" {
    defaults = {
      id = "uid-deployment-git"
    }
  }
  mock_resource "edge_worker_endpoint" {
    defaults = {
      id       = "uid-endpoint-git"
      hostname = "takos-git.takoserver.app"
      url      = "https://takos-git.takoserver.app"
    }
  }
  mock_resource "edge_worker_custom_domain" {
    defaults = {
      id       = "uid-domain-git"
      hostname = "git.acme.org"
      url      = "https://git.acme.org"
    }
  }
  mock_resource "edge_worker_cron_trigger" {
    defaults = {
      id = "uid-cron-git"
    }
  }
}

run "default_zero_config_pinned_artifact_plan" {
  command = plan

  assert {
    condition     = startswith(edge_worker_bundle.worker.spec.artifact.url, "https://raw.githubusercontent.com/takos-inc/takos-git/") && can(regex("^[0-9a-f]{64}$", edge_worker_bundle.worker.spec.artifact.sha256))
    error_message = "Expected pinned immutable raw.githubusercontent.com worker manifest default and SHA-256."
  }

  assert {
    condition     = edge_object_bucket.objects.name == "takos-git-objects" && length(edge_sqlite_database.metadata) == 1 && length(edge_container.actions_runner) == 0
    error_message = "Expected Pure-Edge defaults: BUCKET + DB and zero containers."
  }
}

run "default_metadata_and_oidc_plan" {
  command = plan

  variables {
    project_name                 = "acme-git"
    takosumi_capsule_id          = "cap-git-01"
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    takosumi_accounts_client_id  = "client-git-01"
  }

  assert {
    condition     = edge_object_bucket.objects.name == "acme-git-objects"
    error_message = "Expected authoritative Git objects bucket."
  }

  assert {
    condition     = length(edge_sqlite_database.metadata) == 1 && edge_sqlite_database.metadata[0].name == "acme-git-metadata"
    error_message = "Expected SQLite metadata database by default."
  }

  assert {
    condition     = contains(edge_worker_version.worker.spec.handlers, "fetch") && contains(edge_worker_version.worker.spec.handlers, "scheduled")
    error_message = "Expected fetch and scheduled handlers."
  }

  assert {
    condition     = contains(edge_worker_version.worker.spec.required_sensitive_vars, "APP_SESSION_SECRET") && contains(edge_worker_version.worker.spec.required_sensitive_vars, "WEBHOOK_SECRET_KEY")
    error_message = "Expected APP_SESSION_SECRET and WEBHOOK_SECRET_KEY in required_sensitive_vars."
  }

  assert {
    condition     = length(edge_worker_cron_trigger.maintenance) == 1 && edge_worker_cron_trigger.maintenance[0].spec.cron == "* * * * *"
    error_message = "Expected 1-minute maintenance cron trigger when metadata is enabled."
  }
}

run "custom_domain_and_standalone_mcp" {
  command = plan

  variables {
    project_name             = "acme-git"
    custom_domain            = "git.acme.org"
    enable_metadata          = false
    published_mcp_auth_token = "0123456789abcdef0123456789abcdef"
  }

  assert {
    condition     = length(edge_worker_custom_domain.worker) == 1
    error_message = "Expected custom domain resource."
  }

  assert {
    condition     = length(edge_sqlite_database.metadata) == 0 && length(edge_worker_cron_trigger.maintenance) == 0
    error_message = "Expected no SQLite database or maintenance cron trigger when enable_metadata is false."
  }

  assert {
    condition     = output.launch_url == "https://git.acme.org"
    error_message = "Expected custom domain as launch_url."
  }
}

run "actions_stack_enabled" {
  command = plan

  variables {
    project_name         = "acme-git"
    enable_metadata      = true
    enable_actions       = true
    actions_runner_image = "ghcr.io/takos-inc/takos-git-runner:0.6.0@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  }

  assert {
    condition     = length(edge_object_bucket.actions) == 1 && length(edge_at_least_once_queue.workflows) == 1 && length(edge_queue_consumer.workflows) == 1
    error_message = "Expected Actions R2 bucket, workflow queue, and queue consumer."
  }

  assert {
    condition     = length(edge_actor_namespace.actions_run) == 1 && length(edge_actor_namespace.actions_job) == 1 && length(edge_container.actions_runner) == 1
    error_message = "Expected Actions actor namespaces and runner container."
  }

  assert {
    condition     = contains(edge_worker_version.worker.spec.handlers, "queue")
    error_message = "Expected queue handler when Actions is enabled."
  }
}

run "rejects_actions_without_runner_image" {
  command = plan

  variables {
    enable_actions = true
  }

  expect_failures = [edge_worker_version.worker]
}

run "rejects_unpinned_actions_runner_image" {
  command = plan

  variables {
    enable_actions       = true
    actions_runner_image = "ghcr.io/takos-inc/takos-git-runner:latest"
  }

  expect_failures = [var.actions_runner_image]
}

run "rejects_oidc_without_capsule_or_workspace" {
  command = plan

  variables {
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    takosumi_accounts_client_id  = "client-git-01"
  }

  expect_failures = [edge_worker_version.worker]
}
