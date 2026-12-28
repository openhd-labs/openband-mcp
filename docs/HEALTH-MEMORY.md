# Health Memory

Memory records user reports separately from wearable samples. Independent local and remote installations do not share data by default.

| Mode | Behavior |
| --- | --- |
| manual | Read and write only on request. This is the initial mode. |
| assisted | Include recent context in summaries. Save only on request. |
| automatic | Also save clearly stated routine facts during health conversations. |
| paused | Stop routine use and writes. Explicit review and deletion remain available. |

Ask the agent to check get_health_context with status_only=true before choosing a mode. Use health_memory_settings to change it. The agent must obtain confirmation for sensitive records and never treat an inferred pattern as a medical fact. Client confirmation fields are declarations, not a substitute for access control.

Use get_health_profile for dated facts, log_health_event for events and log_daily_checkin for feelings. Use query_health_memory to locate entries before correcting or deleting one by ID and revision. Deleting a record removes that ID's revisions, not other dates or backups.

## Hosting

Set OPENBAND_MEMORY_ACCOUNTS privately as a JSON array of accounts with a unique subject, IANA timezone and distinct read or write credentials. Each credential must be a separate high-entropy secret. Match subject to the incoming wearable subject_id, normally self. Never put these credentials in a public configuration file. A scoped read credential grants current non-sensitive queries. A write credential can change or delete memory. Limit write access to trusted personal agents.

Memory access through OAuth is off by default. Review the consent screen and account scope before granting any access. Keep shared server-level credentials private. For different owners use separate deployments.

## Optional exchange

Only configure a separate sync token for an intended pairing. Set OPENBAND_MEMORY_URL, OPENBAND_MEMORY_SUBJECT and OPENBAND_MEMORY_SYNC_TOKEN through a private environment. Run `node desktop/openband.js memory-sync` to preview. Only after reviewing both sides and confirming the destination, add `--apply`. This exchanges ordinary entries and deletion markers. Sensitive categories, raw wearable data and permissions stay separate. Inspect free text before enabling exchange. Resolve conflicts with the owner and repeat the preview.
