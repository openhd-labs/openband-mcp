# Upgrade a Worker through OAuth

For a standard single-version workers.dev deployment, use the Cloudflare OAuth Code Mode connector to deploy and the existing OpenBand OAuth connector to verify. Keep both grants in their connectors. Never give Cloudflare credentials to OpenBand or export a token.

## 1. Plan offline

1. Identify the account, Worker name and exact MCP endpoint. Pause concurrent deployments and back up data and configuration. Through OpenBand OAuth record the server version, tool names, memory access, update policy, timezone and source where available, and historical date coverage per dimension. Use initialize, tools/list, get_openband_version and get_wearable_data_catalog. Never copy records into a deployment job.
2. Use the [official release](https://github.com/openhd-labs/openband-mcp/releases/tag/v0.1.7). Verify release-manifest.json, openband-connector.mjs and openband-worker-v0.1.7.js.gz against their GitHub release API SHA-256 digests before running code. Check the manifest hashes, tag, supported source (0.1.1 through 0.1.6), no migrations and rollback eligibility. Stop for a mismatch. Skip a current installation. Older installed instructions may predate offline planning.
3. On a machine with Node 22 or later create job.json using the real script, endpoint and installed version. The agent needs a way to transfer generated files directly into the connector's code argument. Do not transcribe Base64 in chat.

```json
{"worker":"test","endpoint":"https://test.example.workers.dev/mcp","action":"upgrade","platform":"muse","from":"0.1.6","target":"v0.1.7"}
```

```sh
node openband-connector.mjs job.json jobs openband-worker-v0.1.7.js.gz
```

This prints the plan and creates a fresh directory without network requests. Muse, Claude, Codex and unknown clients use a conservative 100000-byte budget for JSON containing code. The connector cannot discover the host input ceiling from inside a call. If the client has a **confirmed** larger budget, append it in bytes before approval. Allow for platform framing.

| Budget | Normal Cloudflare execute calls | Provider writes with automatic KV |
| --- | ---: | ---: |
| 100000 | 3 | 6 |
| 120000 | 2 | 5 |
| 240000 | 1 | 2 |

Use the generator's actual counts. These figures exclude the user's decision, OpenBand reads, retries, recovery and mandatory platform prompts. A separate Cloudflare plan call is optional for diagnostics only (action=plan). To pin its returned version ID supply previous in the upgrade job. Without it, the first call captures the active ID. The installed semantic version is checked separately via OpenBand OAuth.

## 2. Approve once and run

Present the account, endpoint, installed and target versions, transfer method, calls, provider writes, configuration preservation, cleanup and compatible rollback together. Obtain one decision covering all of these. Respect every required platform prompt. Stop if scope changes. Recheck the OpenBand source version immediately before executing.

Pass files as code to Cloudflare execute. The first call checks endpoint, active deployment, runtime, bindings, manual redirects, gzip, multipart and SHA-256 before writing. Redirects are rejected. Keep the same account throughout.

- **Inline**. Submit jobs/execute.js once.
- **KV**. Submit jobs/stage-0.js once. This creates a randomly named temporary namespace and writes the first fragment with a 900-second TTL. Alternatively set namespace in job.json to an approved dedicated 32-hex namespace ID before generating. Existing namespaces are never deleted.
- Save the successful staged result object (part 0, prefix, namespace, previous and status) as receipt.json locally. Bind it without network access.

```sh
node openband-connector.mjs bind jobs receipt.json
```

Submit jobs/ready/stage-1.js if generated, require staged for part 1, then submit jobs/ready/execute.js. Never send unbound templates. The final call checks compressed and raw digests, stages the Worker, compares bindings and deployment state, activates it and attempts to delete only the matching temporary namespace. Keep the previous and next IDs.

## 3. Verify through OpenBand OAuth

For verify_with_openband_oauth, check /healthz, reconnect, initialize and compare tools/list (24 by default, 14 with memory disabled), get_openband_version (target, deployment, memory permissions and update policy) and get_wearable_data_catalog (timezone, source and historical coverage). Allow expected new tools and legitimate phone zone changes. Empty history is not a measurement. Verify phone writes separately. Report actual prompts and elapsed time separately from calls.

- For retry_with_kv regenerate offline with automatic transport before approval. For budget_exceeded stop and use a capable client. Never silently increase the budget.
- For retry_read wait for KV propagation and retry only the bound final file once within TTL. No Worker upload has started. For cleanup=review or interruption inspect the account, receipt ID and unique title. Clean up only a verified job-owned namespace. Keys expire independently. For stopped or an ambiguous result inspect live and staged versions before further action. Never replay writes blindly.
- On persistent confirmed regression after a fresh read (wrong version, broken health, lost tools, permissions, timezone or coverage), use the preapproved rollback once if history and bindings still match. For transient OAuth or network failure, concurrent changes or uncertain state stop for review. Generate a fresh job with action=rollback, worker, endpoint, previous and next from the deployment receipt. Run `node openband-connector.mjs rollback.json recovery`, submit recovery/execute.js, then repeat verification against the previous version. This restores code only. Escalate if recovery fails.
