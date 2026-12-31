# Worker upgrades with existing OAuth connectors

Use this path for a standard single-version workers.dev deployment. The Cloudflare API connector deploys the code. The existing OpenBand MCP connector verifies the service. Each keeps its own OAuth grant. Neither token belongs in a script or prompt. OpenBand MCP never receives Cloudflare write permission.

## Read-only preflight

1. Confirm the script, account and exact HTTPS MCP endpoint with the operator. Through OpenBand OAuth call initialize, tools/list, get_openband_version and get_wearable_data_catalog. Keep the version, tool names, memory access, update policy and date coverage for comparison. Do not copy health records into the deployment job. If either connector is missing, connect it first. An MCP-only grant cannot deploy.
2. Read the target stable release from openhd-labs/openband-mcp. Verify the manifest and every asset used against the corresponding GitHub release API SHA-256 digest **before running code**. Require an eligible source version, matching target, no migrations and rollback support. Skip a current install. For v0.1.1–v0.1.5 follow this guide even if the old update tool only describes a standalone script.
3. Use a Cloudflare OAuth connection that supports Code Mode, authenticated Cloudflare API fetch, multipart uploads, SHA-256 and gzip decompression. Select the authorized account in the connector. Pass the verified openband-connector.js expression as the execute tool's code after editing only the first configuration object at the end. Set worker, endpoint and action=plan. Keep the pinned second object unchanged. The plan returns the previous version ID, binding names and capabilities. Stop for another endpoint, unsupported features, unknown bindings, pending deployments or split traffic.
4. Present the Worker, exact version, transfer method, number of writes, impact, and compatible rollback to the operator once. Pause other deployments and back up data and configuration. Honor required connector confirmations. Never use a deployment token in chat.

## Transfer and apply

[Cloudflare Code Mode](https://github.com/cloudflare/mcp/blob/main/src/tools/execute.ts) restricts outbound requests to the Cloudflare API. Use inline gzip by default. Use direct only on an alternative runtime that permits downloading the public release without sending credentials outside Cloudflare and passes the direct plan probe.

For inline, set action=apply, from to the installed version without v, previous to the plan ID, target to the approved tag and inline to the Base64 of the verified .js.gz bytes. Transfer file bytes programmatically. Never transcribe code or large strings through conversation. A single execute call performs the upload, checks inherited bindings and promotes the new version. If the client cannot transfer this argument, use the offline generator or stop.

### Optional offline generator

The generator uses Node 22.19+ with no token, dependencies or network. Prepare a private job.json with the following public parameters. For a plan set action to plan. For apply replace the example ID with the actual previous version ID.

```json
{"action":"apply","worker":"example","endpoint":"https://example.example.workers.dev/mcp","from":"0.1.5","target":"v0.1.6","previous":"PREVIOUS_VERSION_ID","transport":"inline"}
```

```sh
node openband-connector.mjs job.json new-directory openband-worker-v0.1.6.js.gz 240000
```

The last argument is a conservative byte budget for the code string, leaving room for connector framing. Use a fresh directory. Send execute.js as code via the Cloudflare connector. Do not run it as a shell script.

If inline exceeds the limit, **only with explicit approval** use transport=kv and namespace set to an existing dedicated temporary KV namespace ID in the selected account. Never use a production data namespace. Regenerate for the actual byte budget. Send each stage-N.js once via execute, followed by execute.js. Only compressed public code goes to random keys that expire in 15 minutes. The final call carries the tail. Wait for KV propagation if necessary. Stop on a digest mismatch, unsupported environment or more than three staging calls. Do not provision extra resources or repeat writes silently.

## Verify through OpenBand OAuth

A result of verify_with_openband_oauth means deployment was submitted. Check /healthz, refresh the same OpenBand connection, and repeat the preflight MCP reads after propagation. Verify the target version, original permissions, update preference, all previous tools and retained date coverage. Versions 0.1.1 and 0.1.2 gain get_personal_baseline. Default deployments expose 24 tools. Check effective timezone and source. No new consent should be needed for unchanged grants.

If checks fail persistently, confirm that the new version is still active. Within the approved recovery scope, set action=rollback and use previous and next from the deployment result for the same endpoint. Run that expression once and verify the original service via OpenBand OAuth. Rollback requires adjacent matching deployments and consistent bindings. Storage is not restored. For ambiguous failures inspect the deployment history first. Do not blindly replay a write or change a concurrent deployment.
