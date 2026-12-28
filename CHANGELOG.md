# OpenBand MCP v0.1.1

- Personal Docker and Cloudflare deployments now list all 23 tools for bearer and newly authorized OAuth clients. Health Memory defaults to non-sensitive reads. Writes require explicit configuration.
- Inspect health_memory in get_openband_version to distinguish disabled access from missing grants. Configured accounts retain separate stores.
- Release discovery can use the official GitHub stable redirect when API requests fail or are throttled.

Redeploy the release with existing storage and secrets. Repeat OAuth consent for new permissions. OAuth writes require a separate OPENBAND_OAUTH_PASSCODE. Set OPENBAND_MEMORY_ENABLED=false to disable memory. No mobile binaries are included.
