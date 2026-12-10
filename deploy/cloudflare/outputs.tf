output "launch_url" {
  description = "Canonical public HTTPS origin for Takos Git, when derivable."
  value       = local.launch_url
}

output "api_url" {
  description = "Git Smart HTTP base URL (/git/<repo>.git)."
  value       = local.launch_url != null ? "${local.launch_url}/git" : null
}

output "hosting_api_url" {
  description = "Collaborative hosting REST API base URL (/api/v1)."
  value       = local.launch_url != null ? "${local.launch_url}/api/v1" : null
}

output "mcp_url" {
  description = "Streamable HTTP MCP endpoint (/mcp)."
  value       = local.launch_url != null ? "${local.launch_url}/mcp" : null
}

output "worker_script_name" {
  description = "Deployed Cloudflare Worker script name."
  value       = cloudflare_workers_script.worker.script_name
}

output "object_bucket_name" {
  description = "R2 bucket name storing authoritative Git objects and refs (BUCKET)."
  value       = cloudflare_r2_bucket.objects.name
}

output "metadata_database_id" {
  description = "D1 metadata database ID (DB), or null when enable_metadata is false."
  value       = try(cloudflare_d1_database.metadata[0].id, null)
}
