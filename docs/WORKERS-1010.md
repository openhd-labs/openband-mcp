# Cloudflare 403 / Error 1010 on workers.dev

A personal Worker can serve MCP on its free `https://<worker>.<subdomain>.workers.dev/mcp` address. No domain purchase is required.

## Identify the failure

If the response contains HTTP 403 **and** Cloudflare code 1010 ("Browser Signature Banned"), Browser Integrity Check (BIC) rejected the HTTP request before it reached the Worker. There may be no Worker log or MCP handshake. On shared workers.dev hostnames, you cannot disable BIC or override it with a skip rule in your own zone. See [Cloudflare Error 1010](https://developers.cloudflare.com/support/troubleshooting/http-status-codes/cloudflare-1xxx-errors/error-1010/).

A reported OpenAI Dots cloud computer test hit this with `Python-urllib/3.12`. A plain 403 alone does not identify 1010. For an OpenBand JSON permission error, verify the read credential and OAuth scope. Never use the phone ingest credential for MCP. If you can list 14 tools, the connection already works. Check [memory grants](HEALTH-MEMORY.md).

## Keep the free endpoint

Set a descriptive application header such as `User-Agent: OpenBand-MCP-Client/1.0` on **every** request, including initialization, notifications, tool requests, OAuth calls and retries. Check that any proxy preserves it. Never impersonate a browser or depend on an empty header. Use an HTTP client that lets you set headers, such as httpx, requests, curl or Node fetch. With Python urllib, always supply headers explicitly.

```python
from urllib.request import Request
request = Request(endpoint, data=payload, headers={
    "User-Agent": "OpenBand-MCP-Client/1.0",
    "Authorization": "Bearer " + read_token,
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
})
```

For a quick reachability check, replace the example hostname. This checks the edge only.

```sh
curl -i -A 'OpenBand-MCP-Client/1.0' https://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/healthz
```

## Verify in OpenAI Dots or another cloud computer

Run [check-mcp.py](../scripts/check-mcp.py) using Python 3.9+ from the actual client environment. It needs no third-party packages. Use only your trusted endpoint. Enter the full URL ending in /mcp and a personal read token at the hidden prompt, or supply OPENBAND_MCP_URL and OPENBAND_READ_TOKEN via a private secret manager. Keep tokens out of chat and shell history.

```sh
python3 scripts/check-mcp.py
```

The script checks v0.1.6 by default. Set OPENBAND_EXPECT_VERSION to the installed version for other releases. Expect PASS, workers_dev=true, deployment=cloudflare, version=0.1.6 and tools=24 on the default v0.1.6 deployment. It sends initialize, notifications/initialized, tools/list and get_openband_version. It never requests wearable or memory records. Share only the summary. A script run verifies that environment's HTTP path. Verify a separate native connector in its own UI.

Only if an unmodifiable third-party client consistently returns 1010, consider a Worker custom domain in a zone you control. Scope any [BIC exception](https://developers.cloudflare.com/waf/tools/browser-integrity-check/) to the affected hostname and paths. Keep authentication and other protections enabled.
