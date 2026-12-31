# OpenBand MCP v0.1.7

- Plan Worker upgrades offline using existing OAuth connections. The generator selects transport before approval and reports argument sizes, connector calls and provider writes.
- The standard 100000-byte plan uses three Cloudflare execute calls, including temporary KV setup and cleanup. Larger confirmed budgets can use two or one. Client approval policies still apply.
- Reject redirects manually, guard against deployment changes and verify both Worker digests. Follow the [OAuth upgrade guide](https://github.com/openhd-labs/openband-mcp/blob/v0.1.7/docs/CONNECTOR.md) for verification and recovery.
- No storage migration, new MCP tools or phone reconfiguration required.
