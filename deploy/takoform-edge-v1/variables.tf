variable "project_name" {
  description = "Unique resource-name prefix for this Takos Git installation in the target Edge Space."
  type        = string
  default     = "takos-git"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,50}[a-z0-9]$", var.project_name))
    error_message = "project_name must be 3-52 lowercase letters, numbers, or hyphens, starting with a letter and ending with an alphanumeric character."
  }
}

variable "app_url" {
  description = "Optional canonical HTTPS origin (no trailing slash). Leave empty to derive launch_url from the WorkerEndpoint or custom_domain."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.app_url == "" || can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.app_url))
    error_message = "app_url must be empty or a lowercase https origin with no port, path, query, fragment, or trailing slash."
  }
}

variable "custom_domain" {
  description = "Optional custom hostname attached to the Worker via edge_worker_custom_domain."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.custom_domain == "" || can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.custom_domain))
    error_message = "custom_domain must be empty or a lowercase DNS hostname."
  }
}

variable "worker_manifest_url" {
  description = "Public HTTPS URL of the WorkerBundle/1.0.0 JSON manifest (direct HTTP 200, zero redirects, identity encoding)."
  type        = string
  nullable    = false

  validation {
    condition = (
      length(var.worker_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.worker_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.worker_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.worker_manifest_url)))
    )
    error_message = "worker_manifest_url must be a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "worker_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of the WorkerBundle/1.0.0 JSON manifest bytes."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[0-9a-f]{64}$", var.worker_manifest_sha256))
    error_message = "worker_manifest_sha256 must be a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "enable_metadata" {
  description = "Provision the SQLite/D1 metadata plane (DB binding) for repositories, ACLs, issues, PRs, reviews, releases, webhooks, and checks. Git objects and refs remain authoritative in BUCKET."
  type        = bool
  default     = true
  nullable    = false
}

variable "schema_manifest_url" {
  description = "Optional public HTTPS URL of a SQLiteMigrationSet/1.0.0 JSON manifest. Leave empty to rely on the Worker's built-in idempotent forward-only migration runner."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition = var.schema_manifest_url == "" || (
      length(var.schema_manifest_url) <= 8192 &&
      can(regex("^https://[A-Za-z0-9][A-Za-z0-9.-]*\\.[A-Za-z0-9-]+(/[^?#[:space:]]*)?$", var.schema_manifest_url)) &&
      !can(regex("^https://[0-9]+(\\.[0-9]+){3}(/|$)", var.schema_manifest_url)) &&
      !can(regex("^https://[^/:?#]+\\.(localhost|local|internal|lan|home\\.arpa|test|invalid|example)(/|$)", lower(var.schema_manifest_url)))
    )
    error_message = "schema_manifest_url must be empty or a public-DNS https URL with no port, credentials, query, or fragment."
  }
}

variable "schema_manifest_sha256" {
  description = "Lowercase 64-hex SHA-256 digest of schema_manifest_url. Required when schema_manifest_url is set."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = var.schema_manifest_sha256 == "" || can(regex("^[0-9a-f]{64}$", var.schema_manifest_sha256))
    error_message = "schema_manifest_sha256 must be empty or a 64-character lowercase hexadecimal SHA-256 digest."
  }
}

variable "maintenance_cron" {
  description = "Cron schedule draining leased webhook deliveries and repository deletion quarantine."
  type        = string
  default     = "* * * * *"
  nullable    = false
}

variable "takosumi_capsule_id" {
  description = "Installed app/Capsule ID matched against browser claims and Interface OAuth evidence."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.takosumi_capsule_id) == "" || can(regex("^[^[:space:]]{1,512}$", trimspace(var.takosumi_capsule_id)))
    error_message = "takosumi_capsule_id must be empty or a bounded ID without whitespace."
  }
}

variable "takosumi_workspace_id" {
  description = "Optional compatibility Workspace ID matched against legacy browser membership and Interface OAuth evidence."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.takosumi_workspace_id) == "" || can(regex("^[^[:space:]]{1,512}$", trimspace(var.takosumi_workspace_id)))
    error_message = "takosumi_workspace_id must be empty or a bounded ID without whitespace."
  }
}

variable "takosumi_accounts_issuer_url" {
  description = "Bare HTTPS OIDC issuer origin for browser sign-in and Interface OAuth verification."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.takosumi_accounts_issuer_url) == "" || can(regex("^https://([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?|\\[[0-9A-Fa-f:]+\\])(:[0-9]{1,5})?/?$", trimspace(var.takosumi_accounts_issuer_url)))
    error_message = "takosumi_accounts_issuer_url must be empty or a bare HTTPS origin."
  }
}

variable "takosumi_accounts_client_id" {
  description = "OIDC client ID registered for Takos Git browser sign-in."
  type        = string
  default     = ""
  nullable    = false
}

variable "takosumi_accounts_client_secret" {
  description = "Optional confidential OIDC client secret. Delivered write-only."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false
}

variable "takosumi_accounts_redirect_uri" {
  description = "Optional registered OIDC callback URI (<app_url>/api/auth/callback)."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.takosumi_accounts_redirect_uri) == "" || can(regex("^https://[^/?#@]+/api/auth/callback$", trimspace(var.takosumi_accounts_redirect_uri)))
    error_message = "takosumi_accounts_redirect_uri must be empty or an HTTPS /api/auth/callback URI."
  }
}

variable "takosumi_accounts_owner_sub" {
  description = "Optional pairwise owner subject metadata from OIDC registration."
  type        = string
  default     = ""
  nullable    = false
}

variable "app_session_secret" {
  description = "Optional HMAC/AES secret (>= 32 chars) sealing browser sessions. Leave empty to generate once via random_bytes; supply explicitly for zero-secret state."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.app_session_secret) == "" || length(trimspace(var.app_session_secret)) >= 32
    error_message = "app_session_secret must be empty or at least 32 characters."
  }
}

variable "webhook_secret_key" {
  description = "Optional HMAC sealing/signing key (>= 32 chars) for outbound webhooks. When enable_metadata = true and omitted, generated once via random_bytes."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.webhook_secret_key) == "" || length(trimspace(var.webhook_secret_key)) >= 32
    error_message = "webhook_secret_key must be empty or at least 32 characters."
  }
}

variable "published_mcp_auth_token" {
  description = "Optional standalone bearer token (>= 32 chars) protecting /mcp for direct clients. Delivered write-only."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.published_mcp_auth_token) == "" || length(trimspace(var.published_mcp_auth_token)) >= 32
    error_message = "published_mcp_auth_token must be empty or at least 32 characters."
  }
}

variable "enable_actions" {
  description = "Provision self-hosted Actions runner resources (R2_ACTIONS bucket, WORKFLOW_QUEUE + DLQ + consumer, ACTIONS_RUN & ACTIONS_JOB actor namespaces, and runner Container). Requires enable_metadata = true and actions_runner_image."
  type        = bool
  default     = false
  nullable    = false
}

variable "actions_runner_image" {
  description = "Digest-pinned OCI image reference built from containers/runner/Dockerfile (e.g. ghcr.io/takos-inc/takos-git-runner:0.5.2@sha256:<digest>). Required when enable_actions = true."
  type        = string
  default     = ""
  nullable    = false

  validation {
    condition     = trimspace(var.actions_runner_image) == "" || can(regex("^[^[:space:]@]+@sha256:[a-f0-9]{64}$", trimspace(var.actions_runner_image)))
    error_message = "actions_runner_image must be empty or an immutable OCI image reference pinned by sha256 digest."
  }
}

variable "actions_runner_revision" {
  description = "Revision label bumped when rolling out a new Actions runner Container configuration."
  type        = string
  default     = "rev-1"
  nullable    = false
}

variable "actions_runner_outbound_internet" {
  description = "Allow outbound internet egress from the Actions runner Container. Default false (default-deny)."
  type        = bool
  default     = false
  nullable    = false
}

variable "actions_runner_secret" {
  description = "Optional HMAC key (>= 32 chars) for /internal/actions/* runner callbacks. Generated once when enable_actions = true and omitted."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.actions_runner_secret) == "" || length(trimspace(var.actions_runner_secret)) >= 32
    error_message = "actions_runner_secret must be empty or at least 32 characters."
  }
}

variable "actions_secrets_key" {
  description = "Optional AES key (>= 32 chars) encrypting workflow secrets at rest. Generated once when enable_actions = true and omitted."
  type        = string
  default     = ""
  sensitive   = true
  nullable    = false

  validation {
    condition     = trimspace(var.actions_secrets_key) == "" || length(trimspace(var.actions_secrets_key)) >= 32
    error_message = "actions_secrets_key must be empty or at least 32 characters."
  }
}

variable "private_inputs_version" {
  description = "Opaque rotation marker bound to private_inputs_wo_version. Bump whenever rotating any write-only secret."
  type        = string
  default     = "1"
  nullable    = false

  validation {
    condition     = trimspace(var.private_inputs_version) != "" && length(var.private_inputs_version) <= 128
    error_message = "private_inputs_version must be a non-empty string of at most 128 characters."
  }
}
