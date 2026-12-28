![OpenBand by OpenHD Labs](assets/openband.svg)

# OpenBand MCP

**Ask about last night's sleep, see the measurements behind the answer, and keep your data where you choose.**

OpenBand connects a compatible wearable to an AI agent through the Model Context Protocol. Run it on your computer or host your own HTTPS endpoint. The CLI uses the same queries as the agent.

[Install with an agent](INSTALL.md) · [Download releases](https://github.com/openhd-labs/openband-mcp/releases) · [Health Memory](docs/HEALTH-MEMORY.md) · [Privacy](PRIVACY.md)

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
