# OpenBand MCP v0.1.6

- Upgrade standard Workers through two existing OAuth connections. Use Cloudflare Code Mode for deployment and OpenBand for verification. The standalone operator path remains available.
- Transfer a verified minified, compressed Worker. Use inline transfer where supported, or a bounded, explicitly approved temporary KV fallback.
- New installations follow the phone timezone. Existing fixed settings are preserved. Historical records keep their original zones.
- See the [connector guide](https://github.com/openhd-labs/openband-mcp/blob/v0.1.6/docs/CONNECTOR.md). No storage migration is required.
