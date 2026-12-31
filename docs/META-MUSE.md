# Connect Meta Muse using OAuth 2.1

Use the free Workers address. In a reported Meta Muse test on `*.workers.dev`, static bearer mode sent no Authorization header to the Worker. The server returned HTTP 401 with `missing or malformed Bearer token`. OAuth worked on the same hostname. A Cloudflare 403 with [Error 1010](WORKERS-1010.md) is a separate HTTP client issue.

## Register once

From a trusted OpenBand checkout with dependencies installed, run this command in a private terminal. Replace the hostname with your own. The CLI needs no read or phone token to register.

```sh
node desktop/openband.js remote register-muse --url https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev
```

Each run registers a new client. Reuse existing credentials. The command sends a POST to `/oauth/register` with `client_secret_post` and both callback URLs:

- `https://agent.meta.ai/api/hatch/oauth/callback`
- `https://muse.ai/api/hatch/oauth/callback`

The output includes a secret in plain text. Keep it in a password manager. Do not post terminal output in chats, tickets or shared logs. The command does not store these credentials locally.

## Configure Muse

| Field | Value |
| --- | --- |
| Endpoint | Your HTTPS Worker URL ending in /mcp |
| Authentication | OAuth 2.1 |
| Client ID | Required. Copy Client ID from the command. |
| Client Secret | Required. Copy Client Secret from the command. |
| Token endpoint authentication | `client_secret_post` |
| Scope | `openband:read openband:memory:read` |

Leave neither credential blank. The client secret identifies the connector. On the OpenBand authorization page, verify the hostname and read-only permissions. Enter OPENBAND_READ_TOKEN or your separate OPENBAND_OAUTH_PASSCODE. Never use the phone ingest token. Pasted leading and trailing whitespace is ignored on updated servers. Older deployments may require manually removing it.

This setup targets the default personal read-only deployment. If the configured grant differs, review [memory settings](HEALTH-MEMORY.md) before approving. After consent, refresh the tool list. Expect 24 tools and health_memory.access=read from get_openband_version.

## Upgrade an existing Worker

Use the [OAuth connector upgrade](CONNECTOR.md). Keep both grants inside their connectors.
