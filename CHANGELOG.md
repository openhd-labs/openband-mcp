# OpenBand MCP v0.1.2

- Register Meta Muse with OAuth 2.1 using `node desktop/openband.js remote register-muse --url https://YOUR-HOST`. Both callback URLs are included. Keep the printed client secret private.
- The approval page ignores surrounding whitespace in pasted passcodes and disables automatic capitalization and spell checking.
- OpenBand clients now send an application User-Agent. The CLI distinguishes Cloudflare Error 1010 from ordinary access denials.
- Run `python3 scripts/check-mcp.py` to verify the personal deployment version and 23 tools without requesting health records. See [Workers troubleshooting](https://github.com/openhd-labs/openband-mcp/blob/v0.1.2/docs/WORKERS-1010.md) and [Meta Muse setup](https://github.com/openhd-labs/openband-mcp/blob/v0.1.2/docs/META-MUSE.md).

For managed local installs, review and approve the update before running it. For Docker and Workers, redeploy externally with existing data, bindings and secrets. No mobile app binaries are included.
