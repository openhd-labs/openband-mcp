import { NON_MEDICAL_DISCLAIMER, offsetDay, validDay, wearableUnits } from './schema.js';
import { MEMORY_EVENT_KEYS, SENSITIVE_MEMORY_KEYS } from './health-memory-core.js';

export { MEMORY_EVENT_KEYS };

const CHECKIN_KEYS = Object.freeze(['fatigue', 'energy', 'mood', 'stress']);

const ABSENT_EXACT_VALUES = new Set([
  '0', '0.0', 'none', 'no', 'false', 'nil', 'null', 'zero', 'absent',
  'skipped', 'skip', 'off', 'clean', 'sober', 'dry', 'n/a', 'na',
]);

const ABSENT_PATTERNS = [
  /^(no|none|zero|without|avoided|skipped|did\s*not|didn't)\b/i,
  /^0+(\.0+)?(\s*(cups?|drinks?|ml|mg|g|min|mins|minutes?|hrs?|hours?|times?|shots?|glasses?|cans?|bottles?))?$/i,
];

const INTERPRETATION_NOTE =
  'Observational correlation only — not causation. Unrecorded days are kept in a separate cohort and are never treated as absence of the event.';

function round(value, digits = 1) {
  if (value == null || !Number.isFinite(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function mean(values, digits = 1) {
  if (!values.length) return null;
  const total = values.reduce((sum, v) => sum + v, 0);
  return round(total / values.length, digits);
}

function median(values, digits = 1) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round(raw, digits);
}

function computeSleepStages(sessions) {
  let hasStages = false;
  const totals = { deep: 0, light: 0, rem: 0, awake: 0 };
  for (const session of sessions) {
    if (!Array.isArray(session.stages) || !session.stages.length) continue;
    for (const seg of session.stages) {
      const start = Date.parse(seg.start);
      const end = Date.parse(seg.end);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
      hasStages = true;
      const minutes = (end - start) / 60000;
      if (seg.stage in totals) totals[seg.stage] += minutes;
    }
  }
  if (!hasStages) return null;
  return {
    deep: round(totals.deep, 1),
    light: round(totals.light, 1),
    rem: round(totals.rem, 1),
    awake: round(totals.awake, 1)
  };
}

function computeRestingHeartRate(records) {
  const bpms = records
    .map(r => r.bpm)
    .filter(v => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!bpms.length) return null;
  const sliceCount = Math.max(1, Math.min(bpms.length, Math.ceil(bpms.length * 0.1)));
  return mean(bpms.slice(0, sliceCount), 1);
}

export function classifyEventValue(value) {
  if (typeof value === 'number') {
    return value === 0 ? 'absent' : 'present';
  }
  if (typeof value === 'boolean') {
    return value ? 'present' : 'absent';
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (!normalized) return 'absent';
    if (ABSENT_EXACT_VALUES.has(normalized)) return 'absent';
    if (ABSENT_PATTERNS.some(re => re.test(normalized))) return 'absent';
    return 'present';
  }
  return 'present';
}

function queryAllMemory(memory, params) {
  const entries = [];
  let offset = 0;
  const pageSize = 100;
  while (true) {
    const page = memory.query({ ...params, offset, limit: pageSize });
    if (Array.isArray(page.entries)) {
      entries.push(...page.entries);
    }
    if (page.next_offset == null) break;
    offset = page.next_offset;
  }
  return entries;
}

function summarizeMetric(values, unit, digits = 1) {
  return {
    n: values.length,
    mean: mean(values, digits),
    median: median(values, digits),
    ...(unit !== undefined ? { unit } : {})
  };
}

function computeDelta(withMetric, withoutMetric, unit, digits = 1) {
  const meanDiff = withMetric.mean != null && withoutMetric.mean != null
    ? round(withMetric.mean - withoutMetric.mean, digits)
    : null;
  const medianDiff = withMetric.median != null && withoutMetric.median != null
    ? round(withMetric.median - withoutMetric.median, digits)
    : null;
  return {
    mean_diff: meanDiff,
    median_diff: medianDiff,
    ...(unit !== undefined ? { unit } : {})
  };
}

function emptyCohort() {
  return {
    n: 0,
    dates: [],
    physiology: {
      sleep_net_minutes: summarizeMetric([], 'min'),
      sleep_deep_minutes: summarizeMetric([], 'min'),
      sleep_rem_minutes: summarizeMetric([], 'min'),
      sleep_efficiency_pct: summarizeMetric([], '%'),
      resting_hr_bpm: summarizeMetric([], 'bpm'),
      avg_hr_bpm: summarizeMetric([], 'bpm'),
      sdk_hrv: summarizeMetric([], wearableUnits.hrv.sdk_hrv)
    },
    checkins: Object.fromEntries(
      CHECKIN_KEYS.map(key => [key, { n: 0, mean: null, median: null, text_count: 0 }])
    )
  };
}

function buildCohort(dates, physioByDay, checkinsByDay) {
  const sleepNet = [];
  const sleepDeep = [];
  const sleepRem = [];
  const sleepEff = [];
  const restingHr = [];
  const avgHr = [];
  const sdkHrv = [];

  const checkinNumeric = Object.fromEntries(CHECKIN_KEYS.map(k => [k, []]));
  const checkinTextCount = Object.fromEntries(CHECKIN_KEYS.map(k => [k, 0]));

  for (const day of dates) {
    const p = physioByDay.get(day);
    if (p) {
      if (p.sleep_net_minutes != null) sleepNet.push(p.sleep_net_minutes);
      if (p.sleep_deep_minutes != null) sleepDeep.push(p.sleep_deep_minutes);
      if (p.sleep_rem_minutes != null) sleepRem.push(p.sleep_rem_minutes);
      if (p.sleep_efficiency_pct != null) sleepEff.push(p.sleep_efficiency_pct);
      if (p.resting_hr_bpm != null) restingHr.push(p.resting_hr_bpm);
      if (p.avg_hr_bpm != null) avgHr.push(p.avg_hr_bpm);
      if (p.sdk_hrv != null) sdkHrv.push(p.sdk_hrv);
    }
    const dayCheckins = checkinsByDay.get(day);
    if (dayCheckins) {
      for (const key of CHECKIN_KEYS) {
        const entry = dayCheckins.get(key);
        if (!entry) continue;
        if (typeof entry.value === 'number' && Number.isFinite(entry.value)) {
          checkinNumeric[key].push(entry.value);
        } else {
          checkinTextCount[key] += 1;
        }
      }
    }
  }

  return {
    n: dates.length,
    dates: [...dates],
    physiology: {
      sleep_net_minutes: summarizeMetric(sleepNet, 'min'),
      sleep_deep_minutes: summarizeMetric(sleepDeep, 'min'),
      sleep_rem_minutes: summarizeMetric(sleepRem, 'min'),
      sleep_efficiency_pct: summarizeMetric(sleepEff, '%'),
      resting_hr_bpm: summarizeMetric(restingHr, 'bpm'),
      avg_hr_bpm: summarizeMetric(avgHr, 'bpm'),
      sdk_hrv: summarizeMetric(sdkHrv, wearableUnits.hrv.sdk_hrv)
    },
    checkins: Object.fromEntries(
      CHECKIN_KEYS.map(key => [
        key,
        {
          n: checkinNumeric[key].length,
          mean: mean(checkinNumeric[key], 1),
          median: median(checkinNumeric[key], 1),
          text_count: checkinTextCount[key]
        }
      ])
    )
  };
}

function buildDeltas(withCohort, withoutCohort) {
  return {
    baseline_cohort: 'explicit_without_event',
    physiology: {
      sleep_net_minutes: computeDelta(
        withCohort.physiology.sleep_net_minutes,
        withoutCohort.physiology.sleep_net_minutes,
        'min'
      ),
      sleep_deep_minutes: computeDelta(
        withCohort.physiology.sleep_deep_minutes,
        withoutCohort.physiology.sleep_deep_minutes,
        'min'
      ),
      sleep_rem_minutes: computeDelta(
        withCohort.physiology.sleep_rem_minutes,
        withoutCohort.physiology.sleep_rem_minutes,
        'min'
      ),
      sleep_efficiency_pct: computeDelta(
        withCohort.physiology.sleep_efficiency_pct,
        withoutCohort.physiology.sleep_efficiency_pct,
        '%'
      ),
      resting_hr_bpm: computeDelta(
        withCohort.physiology.resting_hr_bpm,
        withoutCohort.physiology.resting_hr_bpm,
        'bpm'
      ),
      avg_hr_bpm: computeDelta(
        withCohort.physiology.avg_hr_bpm,
        withoutCohort.physiology.avg_hr_bpm,
        'bpm'
      ),
      sdk_hrv: computeDelta(
        withCohort.physiology.sdk_hrv,
        withoutCohort.physiology.sdk_hrv,
        wearableUnits.hrv.sdk_hrv
      )
    },
    checkins: Object.fromEntries(
      CHECKIN_KEYS.map(key => [
        key,
        computeDelta(withCohort.checkins[key], withoutCohort.checkins[key])
      ])
    )
  };
}

export function compareEventImpact(cache, memory, {
  bridge = null,
  eventKey,
  endDay = null,
  days = 30,
  includeAllBridges = false,
  includeSensitive = false
} = {}) {
  if (!eventKey || !MEMORY_EVENT_KEYS.includes(eventKey)) {
    throw Object.assign(
      new Error(`Invalid event key "${eventKey ?? ''}". Expected one of: ${MEMORY_EVENT_KEYS.join(', ')}.`),
      { statusCode: 400 }
    );
  }
  const spanDays = Number.isInteger(days) && days >= 1 && days <= 90 ? days : null;
  if (!spanDays) {
    throw Object.assign(new Error('Parameter "days" must be an integer between 1 and 90.'), { statusCode: 400 });
  }
  if (!memory) {
    throw Object.assign(new Error('Health memory is unavailable.'), { statusCode: 400 });
  }

  const memStatus = memory.statusInfo();
  const resolvedEndDay = endDay && validDay(endDay) ? endDay : memStatus.local_today;
  const startDay = offsetDay(resolvedEndDay, -(spanDays - 1));
  const eventStartDay = offsetDay(startDay, -1);
  const eventEndDay = offsetDay(resolvedEndDay, -1);

  if (memStatus.mode === 'paused') {
    const empty = emptyCohort();
    return {
      status: 'memory_paused',
      message: 'Health memory is paused. Resume health memory mode before running event impact comparisons.',
      event_key: eventKey,
      alignment: 'event_on_d_minus_1_to_wake_day_d',
      window: {
        start_date: startDay,
        end_date: resolvedEndDay,
        days: spanDays,
        event_start_date: eventStartDay,
        event_end_date: eventEndDay
      },
      include_all_bridges: Boolean(includeAllBridges),
      include_sensitive: Boolean(includeSensitive),
      memory_mode: memStatus.mode,
      cohorts: {
        with_event: empty,
        explicit_without_event: emptyCohort(),
        unrecorded_days: emptyCohort()
      },
      deltas: buildDeltas(empty, empty),
      data_sources: [],
      interpretation_note: INTERPRETATION_NOTE,
      non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
    };
  }

  const queryOpts = includeAllBridges ? { includeAllBridges: true } : {};

  // Fetch wearable L1 physiology records for wake days [startDay, resolvedEndDay]
  const sleepRecords = cache.range(bridge, 'sleep', startDay, resolvedEndDay, queryOpts);
  const hrRecords = cache.range(bridge, 'heart_rate', startDay, resolvedEndDay, queryOpts);
  const hrvRecords = cache.range(bridge, 'hrv', startDay, resolvedEndDay, queryOpts);
  const allWearable = [...sleepRecords, ...hrRecords, ...hrvRecords];

  const sleepByDay = new Map();
  for (const r of sleepRecords) {
    if (!sleepByDay.has(r.day)) sleepByDay.set(r.day, []);
    sleepByDay.get(r.day).push(r);
  }
  const hrByDay = new Map();
  for (const r of hrRecords) {
    if (!hrByDay.has(r.day)) hrByDay.set(r.day, []);
    hrByDay.get(r.day).push(r);
  }
  const hrvByDay = new Map();
  for (const r of hrvRecords) {
    const vals = r.values?.sdk_hrv;
    if (!Array.isArray(vals)) continue;
    if (!hrvByDay.has(r.day)) hrvByDay.set(r.day, []);
    hrvByDay.get(r.day).push(...vals.filter(v => typeof v === 'number' && Number.isFinite(v)));
  }

  const physioByDay = new Map();
  const wakeDays = [];
  for (let i = 0; i < spanDays; i += 1) {
    const day = offsetDay(startDay, i);
    wakeDays.push(day);

    const daySleep = sleepByDay.get(day) ?? [];
    const stages = computeSleepStages(daySleep);
    const measuredSleep = daySleep.filter(s => s.asleep_minutes != null);
    const rawAsleep = measuredSleep.length
      ? round(measuredSleep.reduce((s, r) => s + r.asleep_minutes, 0), 1)
      : null;
    const netSleep = stages
      ? round(stages.deep + stages.light + stages.rem, 1)
      : rawAsleep;
    const bounds = daySleep
      .map(s => ({ startMs: Date.parse(s.start), endMs: Date.parse(s.end) }))
      .filter(b => Number.isFinite(b.startMs) && Number.isFinite(b.endMs) && b.endMs > b.startMs);
    let efficiency = null;
    if (bounds.length && netSleep != null) {
      const spanMin = (Math.max(...bounds.map(b => b.endMs)) - Math.min(...bounds.map(b => b.startMs))) / 60000;
      if (spanMin > 0) {
        efficiency = round(Math.min(100, (netSleep / spanMin) * 100), 1);
      }
    }

    const dayHr = hrByDay.get(day) ?? [];
    const hrBpms = dayHr.map(r => r.bpm).filter(v => typeof v === 'number' && Number.isFinite(v));
    const dayHrv = hrvByDay.get(day) ?? [];

    physioByDay.set(day, {
      sleep_net_minutes: netSleep,
      sleep_deep_minutes: stages ? stages.deep : null,
      sleep_rem_minutes: stages ? stages.rem : null,
      sleep_efficiency_pct: efficiency,
      resting_hr_bpm: computeRestingHeartRate(dayHr),
      avg_hr_bpm: mean(hrBpms, 1),
      sdk_hrv: mean(dayHrv, 1)
    });
  }

  // Query D-1 events and wake-day D check-ins from Health Memory
  const effectiveIncludeSensitive = Boolean(includeSensitive);
  const events = queryAllMemory(memory, {
    start_date: eventStartDay,
    end_date: eventEndDay,
    kind: 'event',
    key: eventKey,
    include_sensitive: effectiveIncludeSensitive
  });

  const eventsByDay = new Map();
  for (const entry of events) {
    if (!eventsByDay.has(entry.day)) eventsByDay.set(entry.day, []);
    eventsByDay.get(entry.day).push(entry);
  }

  const checkins = queryAllMemory(memory, {
    start_date: startDay,
    end_date: resolvedEndDay,
    kind: 'checkin',
    include_sensitive: effectiveIncludeSensitive
  });
  // query() returns entries ordered newest-first; keep first seen (latest) per day+key
  const checkinsByDay = new Map();
  for (const entry of checkins) {
    if (!CHECKIN_KEYS.includes(entry.key)) continue;
    if (!checkinsByDay.has(entry.day)) checkinsByDay.set(entry.day, new Map());
    const map = checkinsByDay.get(entry.day);
    if (!map.has(entry.key)) map.set(entry.key, entry);
  }

  const withEventDays = [];
  const explicitWithoutDays = [];
  const unrecordedDays = [];

  for (const wakeDay of wakeDays) {
    const nightDay = offsetDay(wakeDay, -1);
    const nightEvents = eventsByDay.get(nightDay);
    if (!nightEvents || nightEvents.length === 0) {
      unrecordedDays.push(wakeDay);
      continue;
    }
    const hasPresent = nightEvents.some(e => classifyEventValue(e.value) === 'present');
    if (hasPresent) {
      withEventDays.push(wakeDay);
    } else {
      explicitWithoutDays.push(wakeDay);
    }
  }

  const withCohort = buildCohort(withEventDays, physioByDay, checkinsByDay);
  const withoutCohort = buildCohort(explicitWithoutDays, physioByDay, checkinsByDay);
  const unrecordedCohort = buildCohort(unrecordedDays, physioByDay, checkinsByDay);
  const deltas = buildDeltas(withCohort, withoutCohort);

  const sensitiveOmitted = SENSITIVE_MEMORY_KEYS.has(eventKey) && !effectiveIncludeSensitive;
  const status = withCohort.n === 0 && withoutCohort.n === 0 ? 'insufficient_data' : 'available';

  return {
    status,
    ...(sensitiveOmitted ? {
      note: `"${eventKey}" is a sensitive health memory key. Pass include_sensitive=true (write role required) to include sensitive entries.`
    } : {}),
    event_key: eventKey,
    alignment: 'event_on_d_minus_1_to_wake_day_d',
    window: {
      start_date: startDay,
      end_date: resolvedEndDay,
      days: spanDays,
      event_start_date: eventStartDay,
      event_end_date: eventEndDay
    },
    include_all_bridges: Boolean(includeAllBridges),
    include_sensitive: effectiveIncludeSensitive,
    memory_mode: memStatus.mode,
    cohorts: {
      with_event: withCohort,
      explicit_without_event: withoutCohort,
      unrecorded_days: unrecordedCohort
    },
    deltas,
    data_sources: [...new Set(allWearable.map(r => r.source))],
    interpretation_note: INTERPRETATION_NOTE,
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}
