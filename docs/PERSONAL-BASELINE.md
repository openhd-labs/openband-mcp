# Personal baseline

Ask “What is usual for me?” with `get_personal_baseline` on local stdio, Docker or Cloudflare. It reads wearable history independently of Health Memory. Nothing is saved as a memory. The same result is included under `personal_baseline` in `get_morning_brief`. The existing `baseline` and `get_recovery_baseline` still provide recovery statistics.

Use an optional local `date` (YYYY-MM-DD), `baseline_days` (1–90, default 30) and `include_all_bridges` (default false). The reference window ends the day before the target. Use one device when possible to avoid duplicated activity. CLI and authenticated HTTP equivalents are `node desktop/openband.js personal-baseline --days 30 --json` and `GET /api/v1/personal-baseline?baseline_days=30`.

| Measurement | Daily value |
| --- | --- |
| Sleep and deep sleep | Longest sleep session by net minutes on each wake date. Use valid stages excluding awake time, otherwise reported sleep duration. Missing stages give no deep sleep estimate. |
| Bedtime and wake time | Main session start and end in the recorded local timezone. Changes are signed minutes, including across midnight. |
| Resting heart rate | The same low-sample estimate used by the recovery tool. |
| SDK HRV and oxygen saturation | Daily means of valid samples. SDK HRV is an index. Oxygen differences are percentage points. |
| Steps | Sum of activity samples. An incomplete current day has no difference from the full-day median. |

Each metric reports its target value, historical median, difference, observed days and maturity. Missing values stay null. Resting HR and HRV compare days with matching sleep-record coverage. A sleep record does not prove continuous wear. Review data sources and quality flags before drawing conclusions.

Maturity counts available days independently for each metric. Below 7 is collecting, 7–13 preliminary, 14–29 usable and 30 or more established. These describe data coverage only. Sparse results are descriptive, not clinical thresholds.

In assisted or automatic mode the MCP morning brief can also include non-sensitive profile facts, recent events and check-ins under `health_context`. Manual and paused modes do not attach personal entries automatically. Keep self-reports separate from measurements. A shared date does not establish cause.
