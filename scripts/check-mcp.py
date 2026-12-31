#!/usr/bin/env python3
"""Read-only OpenBand personal MCP smoke test. Python 3.9+, no packages."""
import getpass
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
import warnings

UA = "OpenBand-MCP-Client/1.0"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def main():
    url = (os.getenv("OPENBAND_MCP_URL") or input("Trusted /mcp URL: ")).strip()
    target = urllib.parse.urlsplit(url)
    loopback = target.scheme == "http" and target.hostname in ("127.0.0.1", "::1", "localhost")
    if (not target.hostname or (target.scheme != "https" and not loopback)
            or target.username is not None or target.query or target.fragment or target.path != "/mcp"):
        sys.exit("Use https://YOUR-HOST/mcp without credentials, query or fragment.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    token = os.getenv("OPENBAND_READ_TOKEN") or getpass.getpass("Read token (hidden): ")
    if not token or any(c.isspace() for c in token):
        sys.exit("Set OPENBAND_READ_TOKEN privately. Do not use the phone token.")
    headers = {"User-Agent": UA, "Authorization": "Bearer " + token,
               "Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
    opener = urllib.request.build_opener(NoRedirect)
    count = 0

    def rpc(method, params, notify=False):
        nonlocal count
        count += 1
        body = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notify:
            body["id"] = count
        request = urllib.request.Request(url, data=json.dumps(body).encode(), headers=headers)
        try:
            with opener.open(request, timeout=20) as response:
                if notify:
                    return
                reply = json.loads(response.read(2_000_000))
        except urllib.error.HTTPError as error:
            text = error.read(16384).decode(errors="ignore").lower()
            if error.code == 403 and ("error code: 1010" in text or "error 1010" in text
                                      or "browser signature" in text or ">1010<" in text):
                sys.exit("FAIL: Cloudflare 1010 at " + method + ". Check the outgoing application User-Agent.")
            sys.exit(f"FAIL: HTTP {error.code} at {method}. Check the endpoint and access grant.")
        if reply.get("id") != count or "result" not in reply or reply["result"].get("isError"):
            sys.exit("FAIL: invalid MCP response at " + method)
        return reply["result"]

    init = rpc("initialize", {"protocolVersion": "2025-03-26", "capabilities": {},
                              "clientInfo": {"name": "OpenBand-MCP-Client", "version": "1.0"}})
    headers["MCP-Protocol-Version"] = init["protocolVersion"]
    rpc("notifications/initialized", {}, True)
    names = {tool["name"] for tool in rpc("tools/list", {})["tools"]}
    info = rpc("tools/call", {"name": "get_openband_version", "arguments": {}})["structuredContent"]
    expected = os.getenv("OPENBAND_EXPECT_VERSION", "0.1.7").lstrip("v")
    required = {"get_health_context", "get_wearable_data_catalog", "check_for_updates"}
    legacy = expected in ("0.1.1", "0.1.2")
    if not legacy:
        required.add("get_personal_baseline")
    passed = (info["version"] == expected == init["serverInfo"]["version"]
              and len(names) == (23 if legacy else 24) and required <= names)
    print(json.dumps({"result": "PASS" if passed else "FAIL", "user_agent": UA,
                      "workers_dev": target.hostname.endswith(".workers.dev"),
                      "version": info["version"], "deployment": info["deployment"],
                      "tools": len(names), "memory_access": info.get("health_memory", {}).get("access")}))
    if not passed:
        sys.exit(1)


if __name__ == "__main__":
    try:
        main()
    except getpass.GetPassWarning:
        sys.exit("Hidden input unavailable. Use a private OPENBAND_READ_TOKEN environment variable.")
    except Exception as exc:
        sys.exit("FAIL: " + type(exc).__name__ + ". Check network, URL and MCP response.")
