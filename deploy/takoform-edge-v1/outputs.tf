output "launch_url" {
  description = "Canonical public HTTPS origin for Takos Git."
  value       = local.canonical_app_url != "" ? local.canonical_app_url : edge_worker_endpoint.worker.url
}

output "endpoint_url" {
  description = "Assigned Edge WorkerEndpoint URL."
  value       = edge_worker_endpoint.worker.url
}

output "custom_domain_url" {
  description = "Custom domain URL when custom_domain is set, otherwise null."
  value       = try(edge_worker_custom_domain.worker[0].url, null)
}

output "api_url" {
  description = "Git Smart HTTP base URL (/git/<repo>.git)."
  value       = "${local.canonical_app_url != "" ? local.canonical_app_url : edge_worker_endpoint.worker.url}/git"
}

output "hosting_api_url" {
  description = "Collaborative Git hosting REST API base URL (/api/v1)."
  value       = "${local.canonical_app_url != "" ? local.canonical_app_url : edge_worker_endpoint.worker.url}/api/v1"
}

output "mcp_url" {
  description = "Streamable HTTP MCP endpoint (/mcp)."
  value       = "${local.canonical_app_url != "" ? local.canonical_app_url : edge_worker_endpoint.worker.url}/mcp"
}

output "worker_name" {
  description = "Logical name of the Edge ModuleWorker."
  value       = edge_module_worker.worker.name
}

output "object_bucket_name" {
  description = "Authoritative Git object and refs bucket name (BUCKET)."
  value       = edge_object_bucket.objects.name
}

output "metadata_database_name" {
  description = "SQLite metadata database name (DB), or null when enable_metadata is false."
  value       = try(edge_sqlite_database.metadata[0].name, null)
}

output "actions_bucket_name" {
  description = "Actions logs and artifacts bucket name (R2_ACTIONS), or null when enable_actions is false."
  value       = try(edge_object_bucket.actions[0].name, null)
}
