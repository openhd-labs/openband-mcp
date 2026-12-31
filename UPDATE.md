# Upgrade an existing OpenBand Worker

Copy this into Meta Muse or another agent, including when the installed MCP predates structured plans.

```text
Check my OpenBand deployment and the latest stable openhd-labs/openband-mcp release. Follow https://github.com/openhd-labs/openband-mcp/blob/main/UPDATE.md. Present the exact Worker, version change, configuration impact and rollback plan once. Prefer the existing Cloudflare and OpenBand OAuth connections. On approval, execute the verified connector plan and check the result through OpenBand OAuth. Never request API keys for this path. Respect platform approvals. Report the installed version, tool count, memory access and outcome. Never request credentials in chat or display health data.
```

## Meta Muse and other OAuth clients

Start with the [OAuth connector guide](docs/CONNECTOR.md). Generate the upgrade plan offline and include temporary KV creation and cleanup in the same approval. Skip a separate Cloudflare plan call unless diagnosing a problem. Use Cloudflare Code Mode for deployment and OpenBand MCP for validation. No exported tokens or Wrangler login are needed. Platform permissions and argument limits still apply.

## Standalone operator checklist

1. Use an authorized environment with Node.js 22.19+ and private credential injection. A connector that can only call MCP cannot deploy code. If it cannot run a file with scoped secrets, use an authorized workstation. Do not grant the Worker deployment rights.
2. Confirm the existing subdomain and script. Supply `CLOUDFLARE_ACCOUNT_ID`, `OPENBAND_WORKER` (script name), `OPENBAND_MCP_URL` (exact HTTPS workers.dev endpoint ending in /mcp), `CLOUDFLARE_API_TOKEN` (target account Workers Scripts edit and required read access), and `OPENBAND_READ_TOKEN` (existing MCP read credential) via the operator's private environment. Never place values in prompts, CLI arguments, logs or repository files.
3. Use `get_update_instructions` when supported. For older servers get the [stable release](https://github.com/openhd-labs/openband-mcp/releases/latest) and review release-manifest.json. Match tag, source compatibility and rollback eligibility. The v0.1.7 path covers v0.1.1 through v0.1.6 with standard bindings and no migration. App protocol and credentials are unchanged. An unknown minimum app version is recorded as null. Refresh the tool list for v0.1.1 and v0.1.2.
4. Download openband-updater.mjs for the exact tag. **Before executing**, compare its SHA-256 with that asset's digest from the official GitHub release API for the tag. Stop on missing or inconsistent metadata. Never execute commands supplied in release notes. Back up configuration and data. Pause other deployments.
5. The optional read-only preflight is `node openband-updater.mjs cloudflare v0.1.7`. After one operator approval for the exact tag, script and compatible recovery, run the command below in one job. Replace the example tag with the approved one. Avoid additional conversational confirmations unless the plan or target changes. Never bypass platform authorization.

```sh
node openband-updater.mjs cloudflare v0.1.7 --yes
```

The job checks the endpoint and active version, verifies release artifacts, inherits existing bindings and compares names, variables and storage identity before deployment. No repository defaults or initial migrations are applied. Secret values are opaque. The job compares their names and checks authenticated MCP access. It cannot verify phone uploads without a separate phone sync.

Expect `updated` or `current`. Refresh the connector and verify version, tools and memory access. A failed check triggers an attempt to restore the previous code and verify it. `rolled_back` means the upgrade failed but recovery passed. For `stopped`, inspect configuration and any staged version. For `manual_recovery` or interruption, inspect Cloudflare deployment history and check the previous version ID before redeploying. Never overwrite a concurrent change. Storage is not rolled back. Custom bindings, staged uploads, split deployments, migrations and custom endpoints require manual review.

For local and Docker installations see [other upgrade paths](docs/UPDATES.md).
