mock_provider "cloudflare" {
  mock_resource "cloudflare_d1_database" {
    defaults = {
      id = "d1-00000000-0000-0000-0000-000000000001"
    }
  }
  mock_resource "cloudflare_workers_script" {
    defaults = {
      id = "script-takos-git"
    }
  }
}

variables {
  cloudflare_account_id = "0123456789abcdef0123456789abcdef"
  worker_bundle_path    = "tests/fixtures/worker.js"
}

run "default_r2_and_d1_plan" {
  command = plan

  variables {
    project_name                 = "acme-git"
    cloudflare_workers_subdomain = "acme"
    takosumi_capsule_id          = "cap-git-01"
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    takosumi_accounts_client_id  = "client-git-01"
  }

  assert {
    condition     = cloudflare_r2_bucket.objects.name == "acme-git-objects"
    error_message = "Expected R2 objects bucket."
  }

  assert {
    condition     = length(cloudflare_d1_database.metadata) == 1
    error_message = "Expected D1 metadata database by default."
  }

  assert {
    condition     = length(cloudflare_workers_cron_trigger.maintenance) == 1
    error_message = "Expected maintenance cron trigger when metadata is enabled."
  }

  assert {
    condition     = output.launch_url == "https://acme-git.acme.workers.dev"
    error_message = "Expected workers.dev launch_url."
  }
}

run "custom_domain_without_metadata" {
  command = plan

  variables {
    project_name                 = "acme-git"
    enable_metadata              = false
    enable_workers_dev_subdomain = false
    custom_domain                = "git.acme.org"
    cloudflare_zone_id           = "zone-1234567890"
  }

  assert {
    condition     = length(cloudflare_d1_database.metadata) == 0 && length(cloudflare_workers_cron_trigger.maintenance) == 0
    error_message = "Expected no D1 or maintenance cron when enable_metadata is false."
  }

  assert {
    condition     = length(cloudflare_workers_custom_domain.worker) == 1 && output.launch_url == "https://git.acme.org"
    error_message = "Expected custom domain binding and launch_url."
  }
}

run "rejects_partial_custom_domain" {
  command = plan

  variables {
    custom_domain = "git.acme.org"
  }

  expect_failures = [cloudflare_workers_script.worker]
}

run "rejects_oidc_without_capsule_or_workspace" {
  command = plan

  variables {
    takosumi_accounts_issuer_url = "https://accounts.acme.org"
    takosumi_accounts_client_id  = "client-git-01"
  }

  expect_failures = [cloudflare_workers_script.worker]
}
