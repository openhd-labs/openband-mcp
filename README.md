![OpenBand by OpenHD Labs](assets/openband.svg)

# OpenBand MCP

**Ask about last night's sleep, see the measurements behind the answer, and keep your data where you choose.**

OpenBand connects a compatible wearable to an AI agent through the Model Context Protocol. Run it on your computer or host your own HTTPS endpoint. The CLI uses the same queries as the agent.

[Install with an agent](INSTALL.md) · [Download releases](https://github.com/openhd-labs/openband-mcp/releases) · [Health Memory](docs/HEALTH-MEMORY.md) · [Privacy](PRIVACY.md)

On free `*.workers.dev` endpoints, HTTP 403 with Cloudflare Error 1010 can occur before the MCP handshake. Set `User-Agent: OpenBand-MCP-Client/1.0` on every request. Avoid the default Python-urllib header. Use httpx, requests, curl or Node with an application header. No browser impersonation or custom domain is needed. See [Error 1010 and the GPT Dot test](docs/WORKERS-1010.md).

For [Meta Muse](docs/META-MUSE.md) use **OAuth 2.1**. The static bearer connector can omit Authorization on workers.dev. Register once with `node desktop/openband.js remote register-muse --url https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev`. Both Client ID and Client Secret are required.

## Try it in a conversation

> How much time did I spend asleep last night? Show time awake separately. Tell me if any samples are missing.

> Compare my resting heart rate with my previous 14 days. How many nights had enough data?

> On evenings when I logged caffeine, how did my sleep differ from evenings when I explicitly logged none?

OpenBand separates measured data, self-reports and synthetic examples. It distinguishes missing samples from zero and reports whether a query refreshed the device or used stored records.

## Choose a home for your data

| Mode | Where it runs | What you need |
| --- | --- | --- |
| Local | Your computer, over stdio | Node.js and a compatible phone bridge on the same network, or a configured Bluetooth device on macOS |
| Self-hosted | Your server, over HTTPS | Docker Compose, persistent storage and an HTTPS endpoint |
| Cloudflare | Workers and a SQLite-backed Durable Object | A Cloudflare account and Wrangler or Workers Builds |

**Local install prompt**

```text
Install OpenBand locally from https://github.com/openhd-labs/openband-mcp. Follow INSTALL.md, reuse existing tools and settings, then verify MCP in my agent.
```

**Remote install prompt**

```text
Deploy OpenBand from https://github.com/openhd-labs/openband-mcp using INSTALL.md. Check what is already installed, ask me to choose Docker or Cloudflare, then verify the remote MCP connection.
```

## Explore without a device

From a checked-out stable release, with Node.js 22.19 or newer and npm:

```sh
npm ci --omit=dev --ignore-scripts
node desktop/openband.js brief --demo --markdown
node desktop/openband.js hr --demo --samples --json
```

Demo records are synthetic. Real data requires a compatible device or a populated server. Companion apps are versioned separately. Check [Releases](https://github.com/openhd-labs/openband-mcp/releases) for available assets.

## What agents can do

- Review sleep stages, resting heart rate, oxygen saturation, activity, temperature and workout history.
- Inspect individual records and quality flags before interpreting trends. HRV is a device index, not milliseconds.
- Save user-reported routines and check-ins with permission. Compare recorded events with later outcomes.
- Check for releases and offer update instructions without letting a hosted MCP process replace its own code.

[Agent Skill](skills/openband-health/SKILL.md) · [Updates and rollback](docs/UPDATES.md) · [Release notes](CHANGELOG.md) · [Security](SECURITY.md)

OpenBand is for personal wellness. Wearable estimates cannot diagnose a condition or guide treatment.
