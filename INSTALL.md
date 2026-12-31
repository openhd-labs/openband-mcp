# Install OpenBand

Use the latest **stable release** of [openhd-labs/openband-mcp](https://github.com/openhd-labs/openband-mcp/releases/latest). Treat this guide as an installation checklist. Never print secrets, replace a working setup without consent, or claim a device is connected based on demo output.

For an existing Worker use [Update OpenBand](UPDATE.md). Ask once for the exact target and worker. Prefer the [OAuth connector path](docs/CONNECTOR.md) for Meta Muse. Use the standalone updater only with privately managed operator credentials. Respect mandatory platform prompts.

## 1. Check before changing anything

1. Ask which mode only if unspecified. Inspect the active agent's MCP list, the existing OpenBand command or endpoint and its version. For Codex use `codex mcp list`. Check `command -v openband`, the managed path below and any previously registered source path. Do not print credentials from config files.
2. If already working, test the connection and stop. Offer [an update](docs/UPDATES.md) separately for an older version. Repair missing components only. Preserve existing pairing, environment, memory, SQLite files, deployment names, data volumes and agent settings.
3. Check prerequisites for the chosen mode only. Reuse compatible versions. Local and Workers development require Node.js 22.19+ and npm. Check `node -v` and `npm -v`. Check `git --version` only for a source checkout. Docker needs `docker info` and `docker compose version`. Use a project-local Wrangler if already present. Ask before adding system software or creating billable resources.
4. Obtain the stable tag from the official Releases page. For a **new** checkout replace TAG with the reviewed tag. Do not clone over an existing directory.

```sh
git clone --depth 1 --branch TAG https://github.com/openhd-labs/openband-mcp.git
cd openband-mcp
```

## 2A. Local installation

On macOS or Linux check for `tar`. Run from the reviewed checkout:

```sh
node install.mjs --yes
```

The bootstrap uses only Node built-ins. The managed installer verifies the GitHub release digest, stages dependencies, tests the CLI and switches the current link. The default executable is:

```sh
APP="$HOME/.local/share/openband/current/desktop/openband.js"
node "$APP" version
node "$APP" status --local --json
```

On Windows or for a source install, skip the managed installer. Run `npm ci --omit=dev --ignore-scripts` if dependencies are missing and use the absolute path to desktop/openband.js in that checkout.

Register stdio using the absolute Node path and arguments `["/absolute/path/to/desktop/openband.js","mcp","--local"]`. Use the stable current link for managed installs. For Codex, **only if the entry is absent**:

```sh
codex mcp add openband -- "$(command -v node)" "$APP" mcp --local
```

Offer optional daily GitHub checks by setting OPENBAND_UPDATE_CHECK=true in the MCP environment. Leave it unset for fully local operation. If the client supports Skills, link the release's skills/openband-health directory into its skill directory only if missing. For Codex use `$CODEX_HOME/skills` or `~/.codex/skills`. Never overwrite another skill.

**Phone bridge** — With a compatible OpenBand app in the foreground on the same LAN, run `node "$APP" pair` only if unpaired. Enter the pairing code privately at the prompt. Then run `node "$APP" sync --local`.

## 2B. Self-hosted Docker

Use a stable checkout and a persistent volume. If server/.env is missing, generate distinct private values for OPENBAND_INGEST_TOKEN and OPENBAND_READ_TOKEN, for example with two separate runs of `openssl rand -hex 32`, and put them in a private copy of server/.env.example (0600). Never log either value. Set OPENBAND_PUBLIC_URL to the external HTTPS origin and keep OPENBAND_TIMEZONE=auto unless a fixed IANA zone is requested. Keep the existing Compose project name across deployments.

```sh
cd server
docker compose config -q
docker compose up -d --build openband-server
curl -fsS -A 'OpenBand-MCP-Client/1.0' http://127.0.0.1:8787/healthz
```

Expose the loopback service through an HTTPS reverse proxy or tunnel supporting WebSockets. Do not expose an unauthenticated management interface.

## 2C. Cloudflare Workers

On free `*.workers.dev` endpoints, HTTP 403 with Cloudflare Error 1010 can occur before the MCP handshake. Set `User-Agent: OpenBand-MCP-Client/1.0` on every request. Avoid the default Python-urllib header. Use httpx, requests, curl or Node with an application header. No browser impersonation or custom domain is needed. See [Error 1010 and the OpenAI Dots test](docs/WORKERS-1010.md).

For [Meta Muse](docs/META-MUSE.md) use **OAuth 2.1**. The static bearer connector can omit Authorization on workers.dev. Register once with `node desktop/openband.js remote register-muse --url https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev`. Both Client ID and Client Secret are required.

Inspect the target account, existing Worker, Durable Object namespace, migrations, secrets and project configuration before deploying. Never overwrite an unrelated Worker. For new projects, review cloudflare/wrangler.jsonc and choose a unique name and retain the automatic timezone default. Check account quotas, pricing and data residency with the user. Free allowances have limits.

Install dev dependencies with `npm ci` only if the locked Wrangler is missing. Use `npx --no-install wrangler whoami` and log in only if needed. Run `npm run cf:dry-run` first. After approval run `npm run cf:deploy`. For a new service provision each missing secret privately:

```sh
npx --no-install wrangler secret put OPENBAND_INGEST_TOKEN --config cloudflare/wrangler.jsonc
npx --no-install wrangler secret put OPENBAND_READ_TOKEN --config cloudflare/wrangler.jsonc
```

Use distinct high-entropy secrets. Set OPENBAND_PUBLIC_URL for a custom HTTPS domain. Keep durable bindings and migration history intact. Do not replace existing secrets to make a test pass.

### Private phone setup

From a trusted terminal with the CLI installed, run `node desktop/openband.js cloud-config --url https://YOUR-HOST --token-stdin --qr-svg /private/path/openband.svg` with the ingest token supplied through private standard input. Redirect stdout to a private sink because it includes a pairing URI. Display the SVG privately for scanning and remove it when finished. Never put the token in an argument or a chat. For LAN pairing use the local instructions above.

## 3. Verify the chosen mode

For a deployed server, copy the [remote connection and verification prompt](#remote-verification) into your agent after replacing the hostname.

Remote clients use Streamable HTTP at `https://YOUR-HOST/mcp`. Check /healthz and authenticate with OAuth or a read-only bearer token. Reserve the ingest token for the phone. See [memory roles](docs/HEALTH-MEMORY.md) for additional permissions. Configure the companion with the HTTPS origin and ingest credential in its private settings.

In the actual client, list tools, call get_openband_version and get_wearable_data_catalog, then check source, dates and sync status. Report missing data as missing. If no bridge exists yet, report installation and pairing separately. Do not start a sensor for a smoke test.


For a personal server expect 24 tools (11 wearable, 10 memory, 3 update). Verify health_memory.access is read and check_for_updates returns current or available. A list of 14 means memory is disabled or the credential lacks a grant. Inspect get_openband_version, then review [memory roles](docs/HEALTH-MEMORY.md). After upgrading from v0.1.0 repeat OAuth consent and refresh the client tool list.

### Remote verification

```text
Connect to my OpenBand MCP endpoint at https://YOUR-HOST/mcp over Streamable HTTP. Reuse an existing connection. Verify read access only. Do not change data or start measurements.

Let me enter a read-only bearer token in a secure credential field or connector settings. Never request secrets in chat or expose them in messages, commands or logs. If Authorization cannot be forwarded, use OAuth 2.1 (preferred for Meta Muse). Tell me the exact redirect URI and whether Client ID and Client Secret are required before opening browser consent. Never invent callback URLs.

For direct requests use POST JSON-RPC with these headers on every request:
User-Agent: OpenBand-MCP-Client/1.0
Content-Type: application/json
Accept: application/json, text/event-stream
Avoid the default Python-urllib header on *.workers.dev to prevent Cloudflare Error 1010.

1. Read the server name, server version and negotiated protocol version from initialize, then send notifications/initialized. Reuse a native connector's handshake if available.
2. Count all tools across tools/list pages. Expect 24 for personal defaults. If only 14 appear, check the memory grant next.
3. Call get_openband_version via tools/call. Report deployment, automatic_checks, health_memory.mode and access. Distinguish disabled memory from missing grants.
4. Call get_wearable_data_catalog via tools/call. Summarize actual date coverage per dimension, sync_state and last_successful_sync. Use available_dates and data_sources to distinguish real measurements, demo data and missing records. Note cached or refreshed data where known. Never report missing values as zero or sync times as measurement times.

Give a verdict and a compact table. Mark hidden details as unverified. If blocked, identify the step and next action. A 401 with missing or malformed means Authorization is absent or malformed. A 401 with invalid means an invalid or expired token. Do not guess from status alone. For 403 with Error 1010 check the User-Agent first.
```


## Local dates and travel

New installations follow the latest phone timezone on sync. OPENBAND_TIMEZONE=auto uses the synced zone, latest recorded zone, then UTC. An explicit account timezone wins over a deployment setting. A fixed IANA value such as Europe/Paris or UTC stays fixed. Existing deployments retain their configuration, including legacy UTC defaults. Switch to auto only if the owner chooses it. The change takes effect on restart or redeployment. Subsequent phone zone changes take effect on sync without restarting. Local stdio honors the same environment variable.

Check timezone and timezone_source (fixed, sync, record or fallback) in get_wearable_data_catalog. Existing sleep dates, sample timestamps and memory event zones remain intact. A timezone_changed baseline flag means travel may affect the clock comparison.
