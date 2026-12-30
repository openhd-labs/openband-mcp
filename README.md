<img width="2460" height="936" alt="IMG_20261229_165051" src="https://github.com/user-attachments/assets/7af363dc-baf6-4e8f-a1fb-0cf051cda6b6" />

# OpenBand MCP

Ask your agent how last night compares with your usual sleep, what changed this week, and how much data supports the answer.

**Meta Muse · OpenAI Dots · Claude · Google Gemini · Codex / Claude Code**

[OpenBand Pro S1](https://openband.dev) · [MIT license](LICENSE)

[1. Install MCP](#1-install-openband-mcp) · [2. Connect your band](#2-connect-your-band) · [3. Connect your personal agent](#3-connect-your-personal-agent)

## 1. Install OpenBand MCP

Copy **one** prompt into an agent that can run commands. If you already have a server, keep its HTTPS address and skip to step 2.

**Cloud or self-hosted** · Choose this for a remote personal agent, such as Meta Muse or OpenAI Dots.

```text
Deploy the latest stable release from https://github.com/openhd-labs/openband-mcp using INSTALL.md. Check for existing installations first. Help me choose Cloudflare Workers or Docker and ask before creating resources. Verify /healthz, give me the HTTPS /mcp endpoint and prepare a private phone setup QR code. Keep credentials and QR codes out of chat and logs.
```

**Local** · Choose this for an agent that runs on the same computer.

```text
Install the latest stable release of https://github.com/openhd-labs/openband-mcp locally using INSTALL.md. Reuse existing tools, data and settings. Register local stdio MCP in my agent and guide me through private phone pairing or compatible Mac Bluetooth setup. Keep secrets out of chat and logs.
```

[Installation guide](INSTALL.md) · [Latest release](https://github.com/openhd-labs/openband-mcp/releases/latest)

## 2. Connect your band

**OpenBand Pro S1** appears in Bluetooth as **`Band Pro S1`**. Install **OpenBand APP** on your phone:

- **Android**: Download the signed APK ([`openband-android-v0.1.1.apk`](https://github.com/openhd-labs/openband-mcp/releases/download/android-v0.1.1/openband-android-v0.1.1.apk) · [Release & SHA-256](https://github.com/openhd-labs/openband-mcp/releases/tag/android-v0.1.1)). The Android release ships signed binaries only.
- **iOS**: [Contact OpenBand](https://openband.dev/pages/contact) for app access.

You can also skip phone setup with [direct Bluetooth on a compatible Mac](INSTALL.md#2a-local-installation) or [try the demo](#explore-without-a-device).

1. Allow Bluetooth, select your band in the app and sync once.
2. For a hosted server, scan the private cloud configuration QR code from step 1 in Cloud Sync. For local use, keep the app open on the same network and complete private pairing with the computer.
3. Check that the app has synced records. Keep the phone upload credential separate from the agent's read credential.

## 3. Connect your personal agent

For **local stdio**, ask the agent on your computer to list OpenBand tools and check data coverage. For a **remote server**, replace YOUR-HOST below and paste this prompt into the agent you want to use. [Meta Muse](docs/META-MUSE.md) requires both OAuth client fields.

```text
Connect to https://YOUR-HOST/mcp using Streamable HTTP. Follow the read-only connection checklist at https://github.com/openhd-labs/openband-mcp/blob/main/INSTALL.md#remote-verification. Reuse existing settings. Use secure credential entry or OAuth 2.1, never ask for secrets in chat. Report the server version, tool count, memory access, available dates and last successful sync. Do not start measurements or change data.
```

Expect **24 tools** on a default personal server running v0.1.3. A successful connection with no records means you still need a sync. See [Workers Error 1010](docs/WORKERS-1010.md) for HTTP client troubleshooting.

## Ask your first question

> How did I sleep last night compared with my last 30 days? Show the number of nights you used.

> What time do I usually go to bed and wake up? How much did that shift this week?

> Use my morning brief and any check-ins I have allowed you to read. Which changes stand out?

[Personal baseline](docs/PERSONAL-BASELINE.md) compares eight measurements with your own history. [Health Memory](docs/HEALTH-MEMORY.md) adds self-reported context when permitted. The baseline also works with memory disabled.

## Explore without a device

From a checked-out stable release, with Node.js 22.19 or newer and npm:

```sh
npm ci --omit=dev --ignore-scripts
node desktop/openband.js brief --demo --markdown
node desktop/openband.js hr --demo --samples --json
```

Demo records are synthetic. Real data requires a compatible device or a populated server.

## What agents can do

- Review sleep stages, resting heart rate, oxygen saturation, activity, temperature and workout history.
- Inspect individual records and quality flags before interpreting trends. HRV is a device index, not milliseconds.
- Save user-reported routines and check-ins with permission. Compare recorded events with later outcomes.
- Check for releases and offer update instructions without letting a hosted MCP process replace its own code.

[Agent Skill](skills/openband-health/SKILL.md) · [Updates and rollback](docs/UPDATES.md) · [Release notes](CHANGELOG.md) · [Security](SECURITY.md)

OpenBand is for personal wellness. Wearable estimates cannot diagnose a condition or guide treatment.
