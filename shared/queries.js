import {zoneInfo} from './timezone.js';
import {
  AUTHORIZATION_REQUIRED_KINDS,
  DEFAULT_SUBJECT_ID,
  EXPERIMENTAL_ESTIMATE_NOTICE,
  L1_CORE_KINDS,
  L2_EXPERIMENTAL_KINDS,
  L3_FORBIDDEN_KINDS,
  NON_MEDICAL_DISCLAIMER,
  WEARABLE_KINDS,
  dayAt,
  isExperimentalKind,
  isL1CoreKind,
  kindTier,
  offsetDay,
  validDay,
  validTimezone,
  wearableUnits
} from './schema.js';

export { compareEventImpact, classifyEventValue, MEMORY_EVENT_KEYS } from './compare.js';

export {
  AUTHORIZATION_REQUIRED_KINDS,
  EXPERIMENTAL_ESTIMATE_NOTICE,
  L1_CORE_KINDS,
  L2_EXPERIMENTAL_KINDS,
  L3_FORBIDDEN_KINDS,
  NON_MEDICAL_DISCLAIMER,
  WEARABLE_KINDS,
  dayAt,
  isExperimentalKind,
  isL1CoreKind,
  kindTier,
  offsetDay,
  validDay,
  validTimezone,
  wearableUnits
};

const WORKOUT_MODE_LABELS = Object.freeze({
  1: 'outdoor_run',
  2: 'walking',
  3: 'indoor_run',
  4: 'cycling',
  5: 'free_training',
  6: 'hiking',
  7: 'elliptical',
  8: 'rowing',
  9: 'strength_training',
  10: 'yoga'
});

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
  const raw = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return round(raw, digits);
}

function percentile(values, p, digits = 1) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return round(sorted[0], digits);
  const rank = (p / 100) * (sorted.length - 1);
  const low = Math.floor(rank);
  const high = Math.ceil(rank);
  const weight = rank - low;
  const raw = sorted[low] * (1 - weight) + sorted[high] * weight;
  return round(raw, digits);
}

function stddev(values, digits = 1) {
  if (values.length < 2) return null;
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
  const variance = values.reduce((sum, v) => sum + (v - avg) ** 2, 0) / values.length;
  return round(Math.sqrt(variance), digits);
}

function makeQualityFlag(code, severity, message, detail = undefined) {
  const flag = { code, severity, message };
  if (detail !== undefined) flag.detail = detail;
  return flag;
}

function resolveTimezone(cache, bridge, fallback = null) {
  return zoneInfo(cache, bridge, fallback).timezone;
}

function getLocalParts(ms, timezone) {
  const tz = validTimezone(timezone) ? timezone : 'UTC';
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  }).formatToParts(new Date(ms));
  const num = type => Number(parts.find(p => p.type === type)?.value ?? 0);
  return {
    year: num('year'),
    month: num('month'),
    day: num('day'),
    hour: num('hour') === 24 ? 0 : num('hour'),
    minute: num('minute'),
    second: num('second')
  };
}

function localDateTimeToMs(day, hhmm, timezone) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(hhmm).trim());
  if (!match) return NaN;
  const [year, month, dayNum] = day.split('-').map(Number);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = match[3] ? Number(match[3]) : 0;
  if (hour > 23 || minute > 59 || second > 59) return NaN;

  const tz = validTimezone(timezone) ? timezone : 'UTC';
  const targetUtc = Date.UTC(year, month - 1, dayNum, hour, minute, second);
  if (tz === 'UTC' || tz === 'Etc/UTC') return targetUtc;

  let guess = targetUtc;
  for (let i = 0; i < 2; i++) {
    const p = getLocalParts(guess, tz);
    const shownUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = shownUtc - targetUtc;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

function localMinutesFromMidnight(isoTime, timezone) {
  const ms = Date.parse(isoTime);
  if (!Number.isFinite(ms)) return null;
  const p = getLocalParts(ms, timezone);
  return p.hour * 60 + p.minute + p.second / 60;
}

function isTimeOfDayString(value) {
  return typeof value === 'string' && /^\d{1,2}:\d{2}(:\d{2})?$/.test(value.trim());
}

function timeOfDaySeconds(value) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim());
  if (!match) return NaN;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + (match[3] ? Number(match[3]) : 0);
}

function resolveTimeWindow(day, startTime, endTime, timezone) {
  if (!startTime && !endTime) return null;
  const tz = validTimezone(timezone) ? timezone : 'UTC';
  let startMs;
  let endMs;

  if (startTime && endTime && isTimeOfDayString(startTime) && isTimeOfDayString(endTime)) {
    const startSec = timeOfDaySeconds(startTime);
    const endSec = timeOfDaySeconds(endTime);
    if (startSec > endSec) {
      // Cross-midnight window ending on `day` (previous evening -> `day` morning).
      startMs = localDateTimeToMs(offsetDay(day, -1), startTime, tz);
      endMs = localDateTimeToMs(day, endTime, tz);
    } else {
      startMs = localDateTimeToMs(day, startTime, tz);
      endMs = localDateTimeToMs(day, endTime, tz);
    }
  } else {
    if (startTime) {
      startMs = isTimeOfDayString(startTime)
        ? localDateTimeToMs(day, startTime, tz)
        : Date.parse(startTime);
    } else {
      startMs = localDateTimeToMs(day, '00:00:00', tz);
    }
    if (endTime) {
      endMs = isTimeOfDayString(endTime)
        ? localDateTimeToMs(day, endTime, tz)
        : Date.parse(endTime);
    } else {
      endMs = localDateTimeToMs(day, '23:59:59', tz) + 999;
    }
    if (!startTime && Number.isFinite(endMs) && startMs > endMs) {
      startMs = endMs - 86400000;
    }
    if (!endTime && Number.isFinite(startMs) && endMs < startMs) {
      endMs = startMs + 86400000;
    }
  }

  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    throw new Error(`Invalid time window: start_time=${startTime ?? ''}, end_time=${endTime ?? ''}`);
  }

  const startDay = new Date(startMs).toISOString().slice(0, 10);
  const endDay = new Date(endMs).toISOString().slice(0, 10);
  return {
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    fetchStartDay: offsetDay(startDay, -1),
    fetchEndDay: offsetDay(endDay, 1)
  };
}

function recordTimestampMs(record) {
  const raw = record?.time ?? record?.start ?? null;
  if (!raw) return NaN;
  return Date.parse(raw);
}

function summarizeNumericPoints(points, digits = 1) {
  if (!points.length) {
    return {
      count: 0,
      min: null,
      max: null,
      avg: null,
      p10: null,
      p90: null,
      peak_time: null,
      trough_time: null
    };
  }
  let minPoint = points[0];
  let maxPoint = points[0];
  const values = [];
  for (const pt of points) {
    values.push(pt.value);
    if (pt.value < minPoint.value) minPoint = pt;
    if (pt.value > maxPoint.value) maxPoint = pt;
  }
  return {
    count: values.length,
    min: round(minPoint.value, digits),
    max: round(maxPoint.value, digits),
    avg: mean(values, digits),
    p10: percentile(values, 10, digits),
    p90: percentile(values, 90, digits),
    peak_time: maxPoint.time ?? null,
    trough_time: minPoint.time ?? null
  };
}

function detectHrFlatline(hrRecords, minRun = 4) {
  const sorted = sortRecordsChronological(hrRecords).filter(
    r => typeof r.bpm === 'number' && Number.isFinite(r.bpm)
  );
  if (sorted.length < minRun) return [];
  const runs = [];
  let runStart = 0;
  for (let i = 1; i <= sorted.length; i++) {
    if (i < sorted.length && sorted[i].bpm === sorted[runStart].bpm) continue;
    const count = i - runStart;
    if (count >= minRun) {
      runs.push({
        bpm: sorted[runStart].bpm,
        count,
        start_time: sorted[runStart].time ?? null,
        end_time: sorted[i - 1].time ?? null
      });
    }
    runStart = i;
  }
  return runs;
}

function queryOptionsFrom(options = {}) {
  const includeAllBridges = Boolean(options?.includeAllBridges ?? options?.include_all_bridges);
  const out = {};
  if (includeAllBridges) out.includeAllBridges = true;
  if (options?.subjectId) out.subjectId = options.subjectId;
  if (options?.includeDemo) out.includeDemo = true;
  return out;
}

function rangeWithBridgeSafe(cache, bridge, kind, start, end, queryOptions = {}) {
  if (typeof cache.rangeWithBridge === 'function') {
    return cache.rangeWithBridge(bridge, kind, start, end, queryOptions);
  }
  return cache.range(bridge, kind, start, end, queryOptions).map(record => ({
    bridge: typeof bridge === 'string' && bridge !== '*' ? bridge : null,
    record
  }));
}

function checkOtherBridgesFlag(cache, bridge, queryOptions = {}) {
  if (queryOptions.includeAllBridges) return null;
  if (typeof bridge !== 'string' || !bridge.length || bridge === '*') return null;
  if (typeof cache.bridges !== 'function') return null;
  const subjectId = queryOptions.subjectId ??
    (typeof cache.subjectIdForBridge === 'function' ? cache.subjectIdForBridge(bridge) : DEFAULT_SUBJECT_ID);
  const all = cache.bridges(subjectId);
  const others = all.filter(b => b.bridge !== bridge && b.bridge !== 'demo' && b.record_count > 0);
  if (!others.length) return null;
  return makeQualityFlag(
    'other_bridges_available',
    'info',
    `Additional bridges (${others.map(b => b.bridge).join(', ')}) have data for this subject. Pass include_all_bridges=true to aggregate across bridges.`,
    {
      active_bridge: bridge,
      other_bridges: others.map(b => ({ bridge: b.bridge, record_count: b.record_count }))
    }
  );
}

function summarizePhysioWindow(startMs, endMs, physio) {
  const inWindow = list => list.filter(r => {
    const ms = recordTimestampMs(r);
    return Number.isFinite(ms) && ms >= startMs && ms <= endMs;
  });

  const hrList = inWindow(physio.heart_rate);
  const hrBpms = hrList.map(r => r.bpm).filter(v => typeof v === 'number' && Number.isFinite(v));

  const hrvList = inWindow(physio.hrv);
  const hrvVals = extractNumericSeries(hrvList, 'sdk_hrv');

  const spo2List = inWindow(physio.spo2);
  const spo2Vals = extractNumericSeries(spo2List, 'percent');

  const tempList = inWindow(physio.temperature);
  const bodyVals = extractNumericSeries(tempList, 'body_celsius');
  const skinVals = extractNumericSeries(tempList, 'skin_celsius');
  const tempVals = bodyVals.length ? bodyVals : skinVals;

  const actList = inWindow(physio.activity);
  const stepVals = extractNumericSeries(actList, 'steps');
  const stressVals = extractNumericSeries(actList, 'stress');

  return {
    start_time: new Date(startMs).toISOString(),
    end_time: new Date(endMs).toISOString(),
    duration_minutes: round((endMs - startMs) / 60000, 1),
    heart_rate: {
      avg: mean(hrBpms, 1),
      min: hrBpms.length ? Math.min(...hrBpms) : null,
      max: hrBpms.length ? Math.max(...hrBpms) : null,
      count: hrBpms.length
    },
    hrv: {
      avg: mean(hrvVals, 1),
      median: median(hrvVals, 1),
      count: hrvVals.length,
      unit: wearableUnits.hrv.sdk_hrv
    },
    spo2: {
      avg: mean(spo2Vals, 1),
      min: spo2Vals.length ? Math.min(...spo2Vals) : null,
      count: spo2Vals.length
    },
    temperature: {
      avg: mean(tempVals, 2),
      avg_body_celsius: mean(bodyVals, 2),
      avg_skin_celsius: mean(skinVals, 2),
      count: tempVals.length
    },
    steps: {
      total: stepVals.length ? Math.round(stepVals.reduce((s, v) => s + v, 0)) : null
    },
    stress: {
      avg: mean(stressVals, 1),
      count: stressVals.length
    }
  };
}

function computeHrZones(minuteBpm, maxHr = 190) {
  if (!Array.isArray(minuteBpm) || !minuteBpm.length) return null;
  const valid = minuteBpm.filter(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  if (!valid.length) return null;
  const z2Min = Math.round(maxHr * 0.6);
  const z3Min = Math.round(maxHr * 0.7);
  const z4Min = Math.round(maxHr * 0.8);
  const z5Min = Math.round(maxHr * 0.9);
  const counts = [0, 0, 0, 0, 0];
  for (const bpm of valid) {
    if (bpm >= z5Min) counts[4] += 1;
    else if (bpm >= z4Min) counts[3] += 1;
    else if (bpm >= z3Min) counts[2] += 1;
    else if (bpm >= z2Min) counts[1] += 1;
    else counts[0] += 1;
  }
  const total = valid.length;
  const defs = [
    { zone: 1, label: 'recovery', range_pct: '<60%', min_bpm: 0, max_bpm: z2Min - 1 },
    { zone: 2, label: 'endurance', range_pct: '60-69%', min_bpm: z2Min, max_bpm: z3Min - 1 },
    { zone: 3, label: 'aerobic', range_pct: '70-79%', min_bpm: z3Min, max_bpm: z4Min - 1 },
    { zone: 4, label: 'threshold', range_pct: '80-89%', min_bpm: z4Min, max_bpm: z5Min - 1 },
    { zone: 5, label: 'peak', range_pct: '>=90%', min_bpm: z5Min, max_bpm: maxHr }
  ];
  return {
    max_hr: maxHr,
    total_minutes: total,
    zones: defs.map((def, idx) => ({
      ...def,
      minutes: counts[idx],
      pct: round((counts[idx] / total) * 100, 1)
    }))
  };
}

function computeHrRecovery(record, hrSamples) {
  const endMs = record.end ? Date.parse(record.end) : NaN;
  if (!Number.isFinite(endMs) || !Array.isArray(hrSamples) || !hrSamples.length) {
    return { hrr_1min: null, hrr_2min: null };
  }
  const minuteBpm = record.values?.minute_bpm;
  let endBpm = null;
  if (Array.isArray(minuteBpm) && minuteBpm.length) {
    for (let i = minuteBpm.length - 1; i >= 0; i--) {
      if (typeof minuteBpm[i] === 'number' && Number.isFinite(minuteBpm[i]) && minuteBpm[i] > 0) {
        endBpm = minuteBpm[i];
        break;
      }
    }
  }
  const findClosest = (targetMs, minMs, maxMs) => {
    let best = null;
    let bestDist = Infinity;
    for (const s of hrSamples) {
      if (typeof s.bpm !== 'number' || !Number.isFinite(s.bpm)) continue;
      const ms = Date.parse(s.time);
      if (!Number.isFinite(ms) || ms < minMs || ms > maxMs) continue;
      const dist = Math.abs(ms - targetMs);
      if (dist < bestDist) {
        bestDist = dist;
        best = s.bpm;
      }
    }
    return best;
  };
  if (endBpm == null) {
    endBpm = findClosest(endMs, endMs - 90000, endMs + 15000);
  }
  if (endBpm == null) {
    return { hrr_1min: null, hrr_2min: null };
  }
  const bpmAt1Min = findClosest(endMs + 60000, endMs + 30000, endMs + 90000);
  const bpmAt2Min = findClosest(endMs + 120000, endMs + 90000, endMs + 150000);
  const hrr1 = bpmAt1Min != null ? round(endBpm - bpmAt1Min, 1) : null;
  const hrr2 = bpmAt2Min != null ? round(endBpm - bpmAt2Min, 1) : null;
  if (hrr1 == null && hrr2 == null) {
    return { hrr_1min: null, hrr_2min: null };
  }
  return {
    hrr_1min: hrr1,
    hrr_2min: hrr2,
    end_bpm: round(endBpm, 1),
    bpm_at_1min: bpmAt1Min != null ? round(bpmAt1Min, 1) : null,
    bpm_at_2min: bpmAt2Min != null ? round(bpmAt2Min, 1) : null
  };
}

function extractNumericSeries(records, key) {
  const values = [];
  for (const record of records) {
    const arr = record.values?.[key];
    if (Array.isArray(arr)) {
      for (const v of arr) {
        if (typeof v === 'number' && Number.isFinite(v)) values.push(v);
      }
    }
  }
  return values;
}

function sortRecordsChronological(records) {
  return [...records].sort((a, b) => {
    const left = a.time ?? a.start ?? '';
    const right = b.time ?? b.start ?? '';
    return left.localeCompare(right) || a.id.localeCompare(b.id);
  });
}

function computeSleepStages(sessions) {
  let hasStages = false;
  const totals = { deep: 0, light: 0, rem: 0, insomnia: 0, awake: 0 };
  for (const session of sessions) {
    if (!Array.isArray(session.stages) || !session.stages.length) continue;
    hasStages = true;
    for (const seg of session.stages) {
      const startMs = Date.parse(seg.start);
      const endMs = Date.parse(seg.end);
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) continue;
      const mins = (endMs - startMs) / 60000;
      if (seg.stage in totals) totals[seg.stage] += mins;
    }
  }
  if (!hasStages) return null;
  return {
    deep: round(totals.deep, 1),
    light: round(totals.light, 1),
    rem: round(totals.rem, 1),
    insomnia: round(totals.insomnia, 1),
    awake: round(totals.awake, 1)
  };
}

function computeRestingHeartRate(records) {
  if (!records.length) return null;
  const bpms = records
    .map(r => r.bpm)
    .filter(v => typeof v === 'number' && Number.isFinite(v))
    .sort((a, b) => a - b);
  if (!bpms.length) return null;
  if (bpms.length <= 2) return round(bpms[0], 1);
  const lowCount = Math.max(1, Math.ceil(bpms.length * 0.25));
  return median(bpms.slice(0, lowCount), 1);
}

function normalizeTemperatureValues(values) {
  if (!values || typeof values !== 'object') return values;
  const next = { ...values };
  for (const key of ['body_celsius', 'skin_celsius']) {
    if (Array.isArray(next[key])) {
      next[key] = next[key].map(v => (typeof v === 'number' && Number.isFinite(v) ? round(v, 2) : v));
    }
  }
  return next;
}

function workoutModeLabel(mode) {
  if (mode == null) return 'unknown';
  return WORKOUT_MODE_LABELS[mode] ?? `mode_${mode}`;
}

function formatWorkoutSession(record, includeMinutes = false, options = {}) {
  const v = record.values ?? {};
  const mode = v.mode?.[0] ?? null;
  const maxHr = options.maxHr ?? 190;
  const energyKcal = v.energy_kcal?.[0] != null
    ? round(v.energy_kcal[0], 1)
    : (v.energy_cal?.[0] != null ? round(v.energy_cal[0] / 1000, 1) : null);

  const minuteKeys = [
    ['bpm', 'minute_bpm'],
    ['steps', 'minute_steps'],
    ['distance_meters', 'minute_distance_meters'],
    ['distance_sdk', 'minute_distance_sdk'],
    ['energy_cal', 'minute_energy_cal'],
    ['energy_kcal', 'minute_energy_kcal'],
    ['energy_sdk', 'minute_energy_sdk'],
    ['activity_score', 'minute_activity_score'],
    ['paused', 'minute_paused']
  ];
  const hasMinuteSeries = minuteKeys.some(([, rawKey]) => Array.isArray(v[rawKey]) && v[rawKey].length > 0);

  const summary = {
    id: record.id,
    day: record.day,
    start: record.time,
    end: record.end ?? null,
    timezone: record.timezone,
    source: record.source,
    device: record.device,
    mode,
    workout_type: record.workout_type ?? workoutModeLabel(mode),
    duration_seconds: v.duration_seconds?.[0] ?? null,
    aerobic_seconds: v.aerobic_seconds?.[0] ?? null,
    average_bpm: v.average_bpm?.[0] ?? null,
    steps: v.steps?.[0] ?? null,
    distance_meters: v.distance_meters?.[0] ?? null,
    ...(v.distance_sdk && { distance_sdk: v.distance_sdk[0] }),
    ...(v.energy_sdk && { energy_sdk: v.energy_sdk[0] }),
    energy_kcal: energyKcal,
    activity_score: v.activity_score?.[0] ?? null,
    pause_count: v.pause_count?.[0] ?? null,
    has_minute_series: hasMinuteSeries,
    hr_zones: computeHrZones(v.minute_bpm, maxHr),
    hr_recovery: options.hrSamples ? computeHrRecovery(record, options.hrSamples) : { hrr_1min: null, hrr_2min: null }
  };

  if (includeMinutes && hasMinuteSeries) {
    const minuteSeries = {};
    for (const [outKey, rawKey] of minuteKeys) {
      if (Array.isArray(v[rawKey]) && v[rawKey].length > 0) {
        minuteSeries[outKey] = v[rawKey];
      }
    }
    if (!minuteSeries.energy_kcal && Array.isArray(minuteSeries.energy_cal)) {
      minuteSeries.energy_kcal = minuteSeries.energy_cal.map(cal => round(cal / 1000, 2));
    }
    summary.minute_series = minuteSeries;
  }

  return summary;
}

export function wearableStatus(kind, records, supported) {
  if (records.length) return 'available';
  if (supported?.[kind]?.[0] === 0) return 'device_reports_unsupported';
  return 'missing_for_requested_day';
}

export function resolveDefaultDay(cache, bridge, preferredKind = null, fallbackTimezone = null) {
  return dayAt(new Date(), resolveTimezone(cache, bridge, fallbackTimezone));
}

export function seedDemo(cache, now = new Date(), options = {}) {
  const bridge = options.bridge ?? 'demo';
  const subjectId = options.subjectId ?? DEFAULT_SUBJECT_ID;
  const timezone = validTimezone(options.timezone)
    ? options.timezone
    : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const today = dayAt(now, timezone);
  const device = 'OpenBand demo';
  const firmware = 'demo-2.0.0';
  const records = [];

  // Capability advertisement (L1 enabled, L2 off by default)
  records.push({
    id: 'device_capabilities:demo',
    kind: 'device_capabilities',
    day: today,
    time: now.toISOString(),
    timezone,
    device,
    firmware,
    source: 'synthetic',
    subject_id: subjectId,
    values: {
      heart_rate: [1],
      sleep: [1],
      activity: [1],
      spo2: [1],
      hrv: [1],
      temperature: [1],
      workout: [1],
      ecg: [1],
      device_battery: [1],
      blood_pressure: [0],
      blood_glucose: [0],
      blood_lipids: [0],
      respiratory_rate: [0],
      sleep_apnea: [0],
      hypoxia: [0],
      cardiac_load: [0],
      lorenz_rr: [0],
      ecg_analysis: [0],
      body_composition: [0],
      gsr: [0]
    }
  });

  const workoutSchedule = [
    { offset: -27, mode: 1, type: 'outdoor_run', minutes: 34, avgBpm: 146, steps: 5200, dist: 5100, kcal: 340 },
    { offset: -24, mode: 2, type: 'walking', minutes: 45, avgBpm: 108, steps: 4900, dist: 3600, kcal: 210 },
    { offset: -21, mode: 4, type: 'cycling', minutes: 50, avgBpm: 132, steps: 0, dist: 15200, kcal: 420 },
    { offset: -19, mode: 5, type: 'free_training', minutes: 40, avgBpm: 124, steps: 1400, dist: 900, kcal: 280 },
    { offset: -16, mode: 1, type: 'outdoor_run', minutes: 38, avgBpm: 149, steps: 5800, dist: 5600, kcal: 385 },
    { offset: -13, mode: 2, type: 'walking', minutes: 35, avgBpm: 104, steps: 3850, dist: 2800, kcal: 165 },
    { offset: -11, mode: 3, type: 'indoor_run', minutes: 30, avgBpm: 144, steps: 4500, dist: 4300, kcal: 295 },
    { offset: -8, mode: 5, type: 'free_training', minutes: 45, avgBpm: 128, steps: 1600, dist: 1050, kcal: 315 },
    { offset: -6, mode: 1, type: 'outdoor_run', minutes: 42, avgBpm: 148, steps: 6350, dist: 6200, kcal: 425 },
    { offset: -4, mode: 4, type: 'cycling', minutes: 48, avgBpm: 134, steps: 0, dist: 14600, kcal: 405 },
    { offset: -2, mode: 2, type: 'walking', minutes: 36, avgBpm: 106, steps: 4100, dist: 2950, kcal: 175 },
    { offset: 0, mode: 1, type: 'outdoor_run', minutes: 32, avgBpm: 145, steps: 4950, dist: 4850, kcal: 325 }
  ];
  const workoutsByOffset = new Map(workoutSchedule.map(w => [w.offset, w]));

  for (let index = 0; index < 30; index++) {
    const dayOffset = index - 29;
    const day = offsetDay(today, dayOffset);
    const wakeBaseMs = Date.parse(day + 'T07:05:00Z') + ((index * 7) % 25) * 60000;
    const asleepMinutes = 395 + ((index * 19) % 76); // 395..470 min
    const awakeMinutes = 12 + (index % 15);
    const totalBedMinutes = asleepMinutes + awakeMinutes;
    const sleepStartMs = wakeBaseMs - totalBedMinutes * 60000;

    // Build realistic multi-cycle sleep stages
    const deepTotal = Math.round(asleepMinutes * (0.19 + (index % 4) * 0.015));
    const remTotal = Math.round(asleepMinutes * (0.21 + (index % 3) * 0.015));
    const lightTotal = asleepMinutes - deepTotal - remTotal;
    const stagePlan = [
      ['light', Math.round(lightTotal * 0.25)],
      ['deep', Math.round(deepTotal * 0.6)],
      ['light', Math.round(lightTotal * 0.25)],
      ['rem', Math.round(remTotal * 0.4)],
      ['awake', Math.max(4, Math.round(awakeMinutes * 0.5))],
      ['deep', deepTotal - Math.round(deepTotal * 0.6)],
      ['light', Math.round(lightTotal * 0.3)],
      ['rem', remTotal - Math.round(remTotal * 0.4)],
      ['awake', awakeMinutes - Math.max(4, Math.round(awakeMinutes * 0.5))],
      ['light', lightTotal - Math.round(lightTotal * 0.25) - Math.round(lightTotal * 0.25) - Math.round(lightTotal * 0.3)]
    ];
    const stages = [];
    let cursorMs = sleepStartMs;
    for (const [stage, mins] of stagePlan) {
      if (mins <= 0) continue;
      const nextMs = cursorMs + mins * 60000;
      stages.push({
        start: new Date(cursorMs).toISOString(),
        end: new Date(nextMs).toISOString(),
        stage
      });
      cursorMs = nextMs;
    }

    records.push({
      id: `sleep:${day}`,
      kind: 'sleep',
      day,
      start: new Date(sleepStartMs).toISOString(),
      end: new Date(cursorMs).toISOString(),
      timezone,
      device,
      firmware,
      asleep_minutes: asleepMinutes,
      stages,
      source: 'synthetic',
      subject_id: subjectId
    });

    // 12 heart rate samples across overnight resting + daytime
    const hrHours = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 22];
    const baseResting = 54 + (index % 6);
    for (let s = 0; s < hrHours.length; s++) {
      const hour = String(hrHours[s]).padStart(2, '0');
      const isOvernight = hrHours[s] <= 5;
      const bpm = isOvernight
        ? baseResting + ((index + s) % 4)
        : baseResting + 10 + ((index * 3 + s * 5) % 24);
      records.push({
        id: `heart_rate:${day}:${hour}`,
        kind: 'heart_rate',
        day,
        time: `${day}T${hour}:00:00Z`,
        timezone,
        device,
        firmware,
        bpm,
        source: 'synthetic',
        subject_id: subjectId
      });
    }

    // Daily activity record
    const w = workoutsByOffset.get(dayOffset);
    const steps = 5400 + ((index * 613) % 4200) + (w ? w.steps : 0);
    records.push({
      id: `activity:${day}`,
      kind: 'activity',
      day,
      time: `${day}T21:30:00Z`,
      timezone,
      device,
      firmware,
      source: 'synthetic',
      subject_id: subjectId,
      values: {
        steps: [steps],
        activity_score: [68 + (index % 26)],
        distance_sdk: [Math.round(steps * 0.72)],
        energy_sdk: [Math.round(steps * 0.042) + (w ? w.kcal : 0)],
        met: [round(1.35 + (index % 7) * 0.12, 2)],
        stress: [28 + ((index * 7) % 28)]
      }
    });

    // SpO2 samples (3/day)
    for (const [idx, hour] of ['03', '08', '20'].entries()) {
      records.push({
        id: `spo2:${day}:${hour}`,
        kind: 'spo2',
        day,
        time: `${day}T${hour}:15:00Z`,
        timezone,
        device,
        firmware,
        source: 'synthetic',
        subject_id: subjectId,
        values: {
          percent: [96 + ((index + idx) % 4)]
        }
      });
    }

    // HRV samples (morning & evening)
    const baseHrv = 54 + ((index * 5) % 19) - (index === 29 ? 2 : 0);
    for (const [idx, hour] of ['06', '22'].entries()) {
      records.push({
        id: `hrv:${day}:${hour}`,
        kind: 'hrv',
        day,
        time: `${day}T${hour}:30:00Z`,
        timezone,
        device,
        firmware,
        source: 'synthetic',
        subject_id: subjectId,
        values: {
          sdk_hrv: [Math.max(30, baseHrv + (idx === 0 ? 3 : -2))]
        }
      });
    }

    // Temperature samples (morning & evening)
    for (const [idx, hour] of ['07', '21'].entries()) {
      records.push({
        id: `temperature:${day}:${hour}`,
        kind: 'temperature',
        day,
        time: `${day}T${hour}:20:00Z`,
        timezone,
        device,
        firmware,
        source: 'synthetic',
        subject_id: subjectId,
        values: {
          body_celsius: [round(36.35 + ((index + idx * 2) % 5) * 0.08, 2)],
          skin_celsius: [round(33.5 + ((index + idx) % 6) * 0.15, 2)]
        }
      });
    }

    // Workout session if scheduled
    if (w) {
      const startMs = Date.parse(`${day}T18:00:00Z`);
      const endMs = startMs + w.minutes * 60000;
      const minuteBpm = Array.from({ length: w.minutes }, (_, m) => {
        const ramp = m < 5 ? -14 + m * 3 : m > w.minutes - 4 ? -10 : 0;
        return Math.max(85, Math.min(185, w.avgBpm + ramp + ((m * 3 + index) % 7) - 3));
      });
      const minuteSteps = Array.from({ length: w.minutes }, (_, m) =>
        w.steps > 0 ? Math.max(0, Math.round(w.steps / w.minutes) + ((m % 5) - 2) * 4) : 0
      );
      records.push({
        id: `workout:${day}:1`,
        kind: 'workout',
        day,
        time: new Date(startMs).toISOString(),
        end: new Date(endMs).toISOString(),
        timezone,
        device,
        firmware,
        source: 'synthetic',
        subject_id: subjectId,
        workout_type: w.type,
        values: {
          mode: [w.mode],
          duration_seconds: [w.minutes * 60],
          aerobic_seconds: [Math.round(w.minutes * 60 * 0.78)],
          average_bpm: [w.avgBpm],
          steps: [w.steps],
          distance_meters: [w.dist],
          energy_kcal: [w.kcal],
          activity_score: [76 + (index % 18)],
          pause_count: [index % 2],
          minute_bpm: minuteBpm,
          minute_steps: minuteSteps
        }
      });
    }

    // Battery snapshot
    const batteryCycle = 100 - ((index % 7) * 11);
    records.push({
      id: `device_battery:${day}`,
      kind: 'device_battery',
      day,
      time: `${day}T21:45:00Z`,
      timezone,
      device,
      firmware,
      source: 'synthetic',
      subject_id: subjectId,
      values: {
        percent: [batteryCycle],
        charging: [batteryCycle >= 98 ? 1 : 0],
        low: [batteryCycle <= 20 ? 1 : 0]
      }
    });
  }

  if (typeof cache.ingest === 'function') {
    cache.ingest(bridge, { cursor: records.length, timezone, records, subject_id: subjectId }, now.toISOString(), { subjectId });
  } else {
    cache.apply(bridge, 0, { cursor: records.length, timezone, records }, now.toISOString());
  }
  return { bridge, seeded_records: records.length, days: 30, latest_day: today };
}

export function sleepSummary(cache, bridge, day, baselineDays = 30, options = {}) {
  const queryOpts = queryOptionsFrom(options);
  const sessionEntries = rangeWithBridgeSafe(cache, bridge, 'sleep', day, day, queryOpts);
  const sessions = sortRecordsChronological(sessionEntries.map(e => e.record));
  const baselineEntries = rangeWithBridgeSafe(
    cache,
    bridge,
    'sleep',
    offsetDay(day, -baselineDays),
    offsetDay(day, -1),
    queryOpts
  );
  const baseline = baselineEntries.map(e => e.record);

  const daily = new Map();
  for (const session of baseline) {
    if (session.asleep_minutes != null) {
      daily.set(session.day, session.asleep_minutes + (daily.get(session.day) ?? 0));
    }
  }
  const values = [...daily.values()];
  const measured = sessions.filter(session => session.asleep_minutes != null);
  const observedAsleep = measured.length
    ? round(measured.reduce((total, session) => total + session.asleep_minutes, 0), 1)
    : null;

  const stageMinutes = computeSleepStages(sessions);
  const rawAsleepMinutes = observedAsleep;
  const netAsleepMinutes = stageMinutes
    ? round(stageMinutes.deep + stageMinutes.light + stageMinutes.rem, 1)
    : rawAsleepMinutes;
  const awakeMinutes = stageMinutes ? stageMinutes.awake : null;

  // Fetch surrounding physiological records across [day-1, day+1] for pre_sleep/sessions/gaps/post_wake
  const physioStartDay = offsetDay(day, -1);
  const physioEndDay = offsetDay(day, 1);
  const physio = {
    heart_rate: cache.range(bridge, 'heart_rate', physioStartDay, physioEndDay, queryOpts),
    hrv: cache.range(bridge, 'hrv', physioStartDay, physioEndDay, queryOpts),
    spo2: cache.range(bridge, 'spo2', physioStartDay, physioEndDay, queryOpts),
    temperature: cache.range(bridge, 'temperature', physioStartDay, physioEndDay, queryOpts),
    activity: cache.range(bridge, 'activity', physioStartDay, physioEndDay, queryOpts)
  };

  let spanMinutes = null;
  let gapMinutes = null;
  const gaps = [];
  let physiologicalWindows = null;

  const validSessionBounds = sessions
    .map(s => ({ session: s, startMs: Date.parse(s.start), endMs: Date.parse(s.end) }))
    .filter(item => Number.isFinite(item.startMs) && Number.isFinite(item.endMs) && item.endMs >= item.startMs);

  if (validSessionBounds.length) {
    const firstStartMs = Math.min(...validSessionBounds.map(b => b.startMs));
    const lastEndMs = Math.max(...validSessionBounds.map(b => b.endMs));
    spanMinutes = round((lastEndMs - firstStartMs) / 60000, 1);

    // Compute unrecorded gaps between consecutive sessions
    let totalGapMin = 0;
    for (let i = 1; i < validSessionBounds.length; i++) {
      const prev = validSessionBounds[i - 1];
      const curr = validSessionBounds[i];
      if (curr.startMs > prev.endMs) {
        const durMin = round((curr.startMs - prev.endMs) / 60000, 1);
        if (durMin > 0) {
          totalGapMin += durMin;
          const physSummary = summarizePhysioWindow(prev.endMs, curr.startMs, physio);
          gaps.push({
            start_time: new Date(prev.endMs).toISOString(),
            end_time: new Date(curr.startMs).toISOString(),
            duration_minutes: durMin,
            physiology: physSummary
          });
        }
      }
    }
    gapMinutes = round(totalGapMin, 1);

    const sessionWindows = validSessionBounds.map(b => ({
      session_id: b.session.id,
      ...summarizePhysioWindow(b.startMs, b.endMs, physio)
    }));

    physiologicalWindows = {
      pre_sleep: summarizePhysioWindow(firstStartMs - 60 * 60000, firstStartMs, physio),
      sessions: sessionWindows,
      gaps: gaps.map(g => ({
        ...g.physiology,
        start_time: g.start_time,
        end_time: g.end_time,
        duration_minutes: g.duration_minutes
      })),
      all_night: summarizePhysioWindow(firstStartMs, lastEndMs, physio),
      post_wake: summarizePhysioWindow(lastEndMs, lastEndMs + 60 * 60000, physio)
    };
  }

  // Quality flags
  const qualityFlags = [];

  if (
    stageMinutes != null &&
    stageMinutes.awake > 0 &&
    rawAsleepMinutes != null &&
    netAsleepMinutes != null &&
    rawAsleepMinutes > netAsleepMinutes + 0.5
  ) {
    qualityFlags.push(makeQualityFlag(
      'sdk_awake_included_in_asleep',
      'warning',
      `Raw SDK asleep_minutes (${rawAsleepMinutes} min) exceeds stage-summed net_asleep_minutes (${netAsleepMinutes} min) by ${round(rawAsleepMinutes - netAsleepMinutes, 1)} min; awake time appears included in raw asleep_minutes.`,
      {
        raw_asleep_minutes: rawAsleepMinutes,
        net_asleep_minutes: netAsleepMinutes,
        awake_minutes: awakeMinutes,
        difference_minutes: round(rawAsleepMinutes - netAsleepMinutes, 1)
      }
    ));
  }

  if (gaps.length && physiologicalWindows) {
    const sessionHrAvgs = physiologicalWindows.sessions
      .map(w => w.heart_rate.avg)
      .filter(v => v != null);
    const baselineSleepHr = sessionHrAvgs.length ? mean(sessionHrAvgs, 1) : null;
    const sleepHrThreshold = baselineSleepHr != null ? Math.max(baselineSleepHr + 10, 72) : 75;
    const dropoutGaps = gaps.filter(g => {
      const noSteps = (g.physiology.steps.total ?? 0) === 0;
      const lowHr = g.physiology.heart_rate.count > 0 && g.physiology.heart_rate.avg <= sleepHrThreshold;
      return g.duration_minutes >= 10 && noSteps && lowHr;
    });
    if (dropoutGaps.length) {
      qualityFlags.push(makeQualityFlag(
        'gap_looks_like_dropout',
        'warning',
        `Detected ${dropoutGaps.length} unrecorded sleep gap(s) >= 10 min with 0 steps and sleeping-level HR (<= ${sleepHrThreshold} bpm), suggesting possible sleep stage dropout rather than true wakefulness.`,
        {
          hr_threshold_bpm: sleepHrThreshold,
          gaps: dropoutGaps.map(g => ({
            start_time: g.start_time,
            end_time: g.end_time,
            duration_minutes: g.duration_minutes,
            avg_bpm: g.physiology.heart_rate.avg,
            steps: g.physiology.steps.total
          }))
        }
      ));
    }
  }

  // HR flatline detection in sleep span (or requested day if no sleep sessions)
  const hrForFlatline = validSessionBounds.length
    ? physio.heart_rate.filter(r => {
        const ms = recordTimestampMs(r);
        const firstStartMs = Math.min(...validSessionBounds.map(b => b.startMs));
        const lastEndMs = Math.max(...validSessionBounds.map(b => b.endMs));
        return Number.isFinite(ms) && ms >= firstStartMs && ms <= lastEndMs;
      })
    : physio.heart_rate.filter(r => r.day === day);
  const flatlineRuns = detectHrFlatline(hrForFlatline, 4);
  if (flatlineRuns.length) {
    qualityFlags.push(makeQualityFlag(
      'hr_flatline_suspect',
      'warning',
      `Detected ${flatlineRuns.length} HR flatline run(s) with >= 4 consecutive identical BPM samples.`,
      {
        max_consecutive_identical: Math.max(...flatlineRuns.map(r => r.count)),
        runs: flatlineRuns
      }
    ));
  }

  const otherBridgesFlag = checkOtherBridgesFlag(cache, bridge, queryOpts);
  if (otherBridgesFlag) qualityFlags.push(otherBridgesFlag);

  const allDevices = [...new Set([...sessions, ...baseline].map(s => s.device).filter(Boolean))];
  if (allDevices.length > 1) {
    qualityFlags.push(makeQualityFlag(
      'device_changed',
      'info',
      `Multiple wearable devices observed across sleep window: ${allDevices.join(', ')}.`,
      { devices: allDevices }
    ));
  }

  const primaryEntry = sessionEntries[0] ?? null;

  return {
    day,
    sessions,
    observed_asleep_minutes: observedAsleep,
    span_minutes: spanMinutes,
    raw_asleep_minutes: rawAsleepMinutes,
    net_asleep_minutes: netAsleepMinutes,
    awake_minutes: awakeMinutes,
    gap_minutes: gapMinutes,
    gaps,
    stage_minutes: stageMinutes,
    physiological_windows: physiologicalWindows,
    quality_flags: qualityFlags,
    device_model: primaryEntry?.record?.device ?? null,
    bridge_id: primaryEntry?.bridge ?? null,
    include_all_bridges: Boolean(queryOpts.includeAllBridges),
    data_status: sessions.length ? 'available' : 'missing_for_requested_day',
    latest_available_day: cache.latest(bridge, 'sleep', queryOpts)?.day ?? null,
    data_sources: [...new Set([...sessions, ...baseline].map(session => session.source))],
    baseline: {
      requested_nights: baselineDays,
      observed_nights: values.length,
      median_asleep_minutes: median(values, 1)
    },
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}

export function heartRateTrend(cache, bridge, end, days = 7) {
  const start = offsetDay(end, 1 - days);
  const grouped = new Map();
  const samples = cache.range(bridge, 'heart_rate', start, end);
  for (const sample of samples) {
    if (!grouped.has(sample.day)) grouped.set(sample.day, []);
    grouped.get(sample.day).push(sample.bpm);
  }
  const daily = Array.from({ length: days }, (_, index) => {
    const day = offsetDay(start, index);
    const values = grouped.get(day) ?? [];
    return {
      day,
      samples: values.length,
      average_bpm: mean(values, 1),
      min_bpm: values.length ? Math.min(...values) : null,
      max_bpm: values.length ? Math.max(...values) : null
    };
  });
  return {
    start,
    end,
    daily,
    observed_days: grouped.size,
    latest_available_day: cache.latest(bridge, 'heart_rate')?.day ?? null,
    data_sources: [...new Set(samples.map(sample => sample.source))],
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}

// A local-time filter on an earlier day uses the zone recorded with each sample.
function timeFilter(day, start, end, zone, window) {
  const windows = new Map([[zone, window]]);
  return (record, ms) => {
    const tz = record.timezone || zone;
    if (!windows.has(tz)) windows.set(tz, resolveTimeWindow(day,start,end,tz));
    const selected = windows.get(tz);
    if (!selected || !Number.isFinite(ms) || ms < selected.startMs || ms > selected.endMs) return false;
    window.matched ??= new Map();
    window.matched.set(tz,{startMs:selected.startMs,endMs:selected.endMs});
    return true;
  };
}

function displayWindow(window) {
  const selected = window.matched ? [...window.matched.values()] : [window];
  return {
    start_time:new Date(Math.min(...selected.map(w=>w.startMs))).toISOString(),
    end_time:new Date(Math.max(...selected.map(w=>w.endMs))).toISOString(),
    ...(selected.length>1 && {record_timezones:[...window.matched.keys()]})
  };
}

export function heartRateSamples(cache, bridge, day, options = {}) {
  const startTime = options.startTime ?? options.start_time ?? null;
  const endTime = options.endTime ?? options.end_time ?? null;
  const summaryOnly = Boolean(options.summaryOnly ?? options.summary_only);

  const tz = resolveTimezone(cache, bridge, options.timezone ?? null);
  const window = resolveTimeWindow(day, startTime, endTime, tz);

  let records;
  if (window) {
    const matches = timeFilter(day,startTime,endTime,tz,window);
    records = cache.range(bridge, 'heart_rate', window.fetchStartDay, window.fetchEndDay)
      .filter(r => {
        const ms = Date.parse(r.time);
        return matches(r, ms);
      })
      .sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
  } else {
    records = cache.range(bridge, 'heart_rate', day, day)
      .sort((left, right) => Date.parse(left.time) - Date.parse(right.time));
  }

  const result = {
    day,
    sample_count: records.length,
    data_status: records.length ? 'available' : 'missing_for_requested_day',
    latest_available_day: cache.latest(bridge, 'heart_rate')?.day ?? null,
    data_sources: [...new Set(records.map(record => record.source))],
    samples: summaryOnly
      ? []
      : records.map(({ time, timezone, bpm, source, transport }) => ({ time, timezone, bpm, source, ...(transport && { transport }) })),
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };

  if (window) {
    result.time_window = displayWindow(window);
  }

  if (summaryOnly) {
    const points = records
      .filter(r => typeof r.bpm === 'number' && Number.isFinite(r.bpm))
      .map(r => ({ value: r.bpm, time: r.time }));
    result.summary_only = true;
    result.summary = summarizeNumericPoints(points, 1);
  }

  return result;
}

export function wearableCatalog(cache, bridge, day) {
  const capability = cache.latest(bridge, 'device_capabilities');
  const dimensions = WEARABLE_KINDS.map(kind => {
    const samples = cache.range(bridge, kind, day, day);
    const experimental = isExperimentalKind(kind);
    const allDays = typeof cache.days === 'function' ? cache.days(bridge, kind) : [];
    const totalDays = allDays.length;
    const dateRange = totalDays
      ? { earliest: allDays[0], latest: allDays[totalDays - 1] }
      : null;
    const availableDates = totalDays > 90 ? allDays.slice(-90) : allDays;

    const entry = {
      kind,
      tier: kindTier(kind),
      experimental_estimate: experimental,
      included_in_summary: isL1CoreKind(kind) && kind !== 'ecg',
      units: wearableUnits[kind],
      device_reports_support: capability?.values?.[kind]?.[0] === undefined
        ? null
        : capability.values[kind][0] === 1,
      status: wearableStatus(kind, samples, capability?.values),
      records: samples.length,
      total_days: totalDays,
      date_range: dateRange,
      available_dates: availableDates,
      latest_available_day: cache.latest(bridge, kind)?.day ?? null,
      data_sources: [...new Set(samples.map(sample => sample.source))]
    };
    if (experimental) {
      entry.non_medical_notice = EXPERIMENTAL_ESTIMATE_NOTICE;
    }
    return entry;
  });

  return {
    day,
    firmware: capability?.firmware ?? null,
    dimensions,
    authorization_required: [...AUTHORIZATION_REQUIRED_KINDS],
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}

function summarizeWearableRecords(kind, records) {
  const fields = {};
  const addPoint = (key, value, time) => {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    if (!fields[key]) fields[key] = [];
    fields[key].push({ value, time });
  };

  for (const record of records) {
    const time = record.time ?? record.start ?? null;
    if (kind === 'heart_rate' && record.bpm != null) {
      addPoint('bpm', record.bpm, time);
    } else if (kind === 'sleep' && record.asleep_minutes != null) {
      addPoint('asleep_minutes', record.asleep_minutes, time);
    }
    if (record.values && typeof record.values === 'object') {
      const vals = kind === 'temperature' ? normalizeTemperatureValues(record.values) : record.values;
      for (const [k, arr] of Object.entries(vals)) {
        if (!Array.isArray(arr)) continue;
        for (const v of arr) addPoint(k, v, time);
      }
    }
  }

  const digits = kind === 'temperature' ? 2 : 1;
  const fieldSummaries = {};
  for (const [key, pts] of Object.entries(fields)) {
    fieldSummaries[key] = summarizeNumericPoints(pts, digits);
  }

  const preferredPrimary = {
    heart_rate: 'bpm',
    sleep: 'asleep_minutes',
    spo2: 'percent',
    hrv: 'sdk_hrv',
    temperature: 'body_celsius',
    activity: 'steps',
    device_battery: 'percent',
    workout: 'duration_seconds'
  }[kind];

  const primaryKey = (preferredPrimary && fieldSummaries[preferredPrimary])
    ? preferredPrimary
    : (Object.keys(fieldSummaries)[0] ?? null);
  const primaryStats = primaryKey
    ? fieldSummaries[primaryKey]
    : summarizeNumericPoints([], digits);

  return {
    record_count: records.length,
    primary_field: primaryKey,
    ...primaryStats,
    fields: fieldSummaries
  };
}

export function wearableRecords(cache, bridge, kind, day, options = {}) {
  if (!WEARABLE_KINDS.includes(kind)) {
    throw new Error(`Unsupported or unauthorized wearable kind: ${kind}`);
  }
  const offset = Math.max(0, Number.isInteger(options.offset) ? options.offset : 0);
  const rawLimit = Number.isInteger(options.limit) ? options.limit : 48;
  const limit = Math.max(1, Math.min(rawLimit, kind === 'ecg' ? 4 : 128));
  const startTime = options.startTime ?? options.start_time ?? null;
  const endTime = options.endTime ?? options.end_time ?? null;
  const summaryOnly = Boolean(options.summaryOnly ?? options.summary_only);

  const capability = cache.latest(bridge, 'device_capabilities');
  const tz = resolveTimezone(cache, bridge, options.timezone ?? null);
  const window = resolveTimeWindow(day, startTime, endTime, tz);

  let rawSamples;
  if (window) {
    const matches = timeFilter(day,startTime,endTime,tz,window);
    rawSamples = cache.range(bridge, kind, window.fetchStartDay, window.fetchEndDay)
      .filter(r => {
        const ms = recordTimestampMs(r);
        return matches(r, ms);
      });
  } else {
    rawSamples = cache.range(bridge, kind, day, day);
  }

  const samples = sortRecordsChronological(rawSamples);
  const experimental = isExperimentalKind(kind);

  const paged = summaryOnly
    ? []
    : samples.slice(offset, offset + limit).map(record => {
        const normalized = kind === 'temperature' && record.values
          ? { ...record, values: normalizeTemperatureValues(record.values) }
          : record;
        if (!experimental) return normalized;
        return {
          ...normalized,
          experimental_estimate: true,
          non_medical_notice: normalized.non_medical_notice || EXPERIMENTAL_ESTIMATE_NOTICE
        };
      });
  const next = offset + paged.length;

  const result = {
    day,
    kind,
    tier: kindTier(kind),
    experimental_estimate: experimental,
    units: wearableUnits[kind],
    total_records: samples.length,
    records: paged,
    data_status: wearableStatus(kind, samples, capability?.values),
    latest_available_day: cache.latest(bridge, kind)?.day ?? null,
    data_sources: [...new Set((summaryOnly ? samples : paged).map(record => record.source))],
    next_offset: !summaryOnly && next < samples.length ? next : null,
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
  if (window) {
    result.time_window = displayWindow(window);
  }
  if (summaryOnly) {
    result.summary_only = true;
    result.summary = summarizeWearableRecords(kind, samples);
  }
  if (experimental) {
    result.non_medical_notice = EXPERIMENTAL_ESTIMATE_NOTICE;
  }
  return result;
}

export function dailySummary(cache, bridge, day, options = {}) {
  // Strictly L1 core dimensions only; L2 experimental metrics are never mixed in.
  const queryOpts = queryOptionsFrom(options);
  const sleepRecords = sortRecordsChronological(cache.range(bridge, 'sleep', day, day, queryOpts));
  const hrRecords = sortRecordsChronological(cache.range(bridge, 'heart_rate', day, day, queryOpts));
  const activityRecords = sortRecordsChronological(cache.range(bridge, 'activity', day, day, queryOpts));
  const spo2Records = sortRecordsChronological(cache.range(bridge, 'spo2', day, day, queryOpts));
  const hrvRecords = sortRecordsChronological(cache.range(bridge, 'hrv', day, day, queryOpts));
  const tempRecords = sortRecordsChronological(cache.range(bridge, 'temperature', day, day, queryOpts));
  const workoutRecords = sortRecordsChronological(cache.range(bridge, 'workout', day, day, queryOpts));
  const batteryRecords = sortRecordsChronological(cache.range(bridge, 'device_battery', day, day, queryOpts));
  const latestBatteryGlobal = cache.latest(bridge, 'device_battery', queryOpts);

  const allDayRecords = [
    ...sleepRecords,
    ...hrRecords,
    ...activityRecords,
    ...spo2Records,
    ...hrvRecords,
    ...tempRecords,
    ...workoutRecords,
    ...batteryRecords
  ];

  // Sleep
  const measuredSleep = sleepRecords.filter(s => s.asleep_minutes != null);
  const sleepAsleepMinutes = measuredSleep.length
    ? round(measuredSleep.reduce((sum, s) => sum + s.asleep_minutes, 0), 1)
    : null;
  const sleep = {
    status: sleepRecords.length ? 'available' : 'missing_for_requested_day',
    sessions_count: sleepRecords.length,
    asleep_minutes: sleepAsleepMinutes,
    stage_minutes: computeSleepStages(sleepRecords),
    start: sleepRecords[0]?.start ?? null,
    end: sleepRecords[sleepRecords.length - 1]?.end ?? null
  };

  // Heart rate
  const hrBpms = hrRecords.map(r => r.bpm).filter(v => typeof v === 'number' && Number.isFinite(v));
  const latestHr = hrRecords[hrRecords.length - 1] ?? null;
  const heartRate = {
    status: hrBpms.length ? 'available' : 'missing_for_requested_day',
    sample_count: hrBpms.length,
    average_bpm: mean(hrBpms, 1),
    resting_bpm: computeRestingHeartRate(hrRecords),
    min_bpm: hrBpms.length ? Math.min(...hrBpms) : null,
    max_bpm: hrBpms.length ? Math.max(...hrBpms) : null,
    latest_bpm: latestHr?.bpm ?? null,
    latest_time: latestHr?.time ?? null
  };

  // HRV
  const hrvValues = extractNumericSeries(hrvRecords, 'sdk_hrv');
  const hrv = {
    status: hrvValues.length ? 'available' : 'missing_for_requested_day',
    sample_count: hrvValues.length,
    average_sdk_hrv: mean(hrvValues, 1),
    latest_sdk_hrv: hrvValues.length ? hrvValues[hrvValues.length - 1] : null,
    unit: wearableUnits.hrv.sdk_hrv
  };

  // SpO2
  const spo2Values = extractNumericSeries(spo2Records, 'percent');
  const spo2 = {
    status: spo2Values.length ? 'available' : 'missing_for_requested_day',
    sample_count: spo2Values.length,
    average_percent: mean(spo2Values, 1),
    min_percent: spo2Values.length ? Math.min(...spo2Values) : null,
    latest_percent: spo2Values.length ? spo2Values[spo2Values.length - 1] : null,
    unit: wearableUnits.spo2.percent
  };

  // Activity
  const stepsValues = extractNumericSeries(activityRecords, 'steps');
  const metValues = extractNumericSeries(activityRecords, 'met');
  const stressValues = extractNumericSeries(activityRecords, 'stress');
  const distanceValues = extractNumericSeries(activityRecords, 'distance_sdk');
  const energyValues = extractNumericSeries(activityRecords, 'energy_sdk');
  const activity = {
    status: activityRecords.length ? 'available' : 'missing_for_requested_day',
    record_count: activityRecords.length,
    steps: stepsValues.length ? Math.round(stepsValues.reduce((sum, v) => sum + v, 0)) : null,
    average_met: mean(metValues, 2),
    average_stress: mean(stressValues, 1),
    distance_sdk: distanceValues.length ? round(distanceValues.reduce((sum, v) => sum + v, 0), 1) : null,
    energy_sdk: energyValues.length ? round(energyValues.reduce((sum, v) => sum + v, 0), 1) : null
  };

  // Temperature
  const bodyTempValues = extractNumericSeries(tempRecords, 'body_celsius');
  const skinTempValues = extractNumericSeries(tempRecords, 'skin_celsius');
  const temperature = {
    status: (bodyTempValues.length || skinTempValues.length) ? 'available' : 'missing_for_requested_day',
    sample_count: tempRecords.length,
    average_body_celsius: mean(bodyTempValues, 2),
    latest_body_celsius: bodyTempValues.length ? round(bodyTempValues[bodyTempValues.length - 1], 2) : null,
    average_skin_celsius: mean(skinTempValues, 2),
    latest_skin_celsius: skinTempValues.length ? round(skinTempValues[skinTempValues.length - 1], 2) : null,
    unit: '°C'
  };

  // Workouts
  const formattedWorkouts = workoutRecords.map(r => formatWorkoutSession(r, false, { maxHr: 190, hrSamples: hrRecords }));
  const totalWorkoutDuration = formattedWorkouts.reduce(
    (sum, item) => sum + (item.duration_seconds ?? 0),
    0
  );
  const workouts = {
    count: formattedWorkouts.length,
    total_duration_seconds: totalWorkoutDuration,
    sessions: formattedWorkouts
  };

  // Intraday profile: split overnight (sleep span or 00:00-07:00 fallback) vs daytime
  const validSleepBounds = sleepRecords
    .map(s => ({ startMs: Date.parse(s.start), endMs: Date.parse(s.end) }))
    .filter(b => Number.isFinite(b.startMs) && Number.isFinite(b.endMs) && b.endMs > b.startMs);

  const summarizeIntradayBucket = (bucketHr, bucketHrv, bucketSpo2, bucketActivity) => {
    const bpms = bucketHr.map(r => r.bpm).filter(v => typeof v === 'number' && Number.isFinite(v));
    const hrvVals = extractNumericSeries(bucketHrv, 'sdk_hrv');
    const spo2Vals = extractNumericSeries(bucketSpo2, 'percent');
    const stepVals = extractNumericSeries(bucketActivity, 'steps');
    const stressVals = extractNumericSeries(bucketActivity, 'stress');
    return {
      heart_rate: {
        avg: mean(bpms, 1),
        min: bpms.length ? Math.min(...bpms) : null,
        max: bpms.length ? Math.max(...bpms) : null,
        resting_bpm: computeRestingHeartRate(bucketHr),
        count: bpms.length
      },
      hrv: {
        avg: mean(hrvVals, 1),
        median: median(hrvVals, 1),
        count: hrvVals.length,
        unit: wearableUnits.hrv.sdk_hrv
      },
      spo2: {
        avg: mean(spo2Vals, 1),
        min: spo2Vals.length ? Math.min(...spo2Vals) : null,
        count: spo2Vals.length
      },
      steps: {
        total: stepVals.length ? Math.round(stepVals.reduce((s, v) => s + v, 0)) : null
      },
      stress: {
        avg: mean(stressVals, 1),
        count: stressVals.length
      }
    };
  };

  let intradayProfile;
  if (validSleepBounds.length) {
    const overnightStartMs = Math.min(...validSleepBounds.map(b => b.startMs));
    const overnightEndMs = Math.max(...validSleepBounds.map(b => b.endMs));
    const prevDay = offsetDay(day, -1);
    const dedup = list => {
      const seen = new Set();
      const out = [];
      for (const item of list) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
      return out;
    };
    const hrPool = dedup([...cache.range(bridge, 'heart_rate', prevDay, prevDay, queryOpts), ...hrRecords]);
    const hrvPool = dedup([...cache.range(bridge, 'hrv', prevDay, prevDay, queryOpts), ...hrvRecords]);
    const spo2Pool = dedup([...cache.range(bridge, 'spo2', prevDay, prevDay, queryOpts), ...spo2Records]);
    const actPool = dedup([...cache.range(bridge, 'activity', prevDay, prevDay, queryOpts), ...activityRecords]);

    const isInSleepSpan = r => {
      const ms = recordTimestampMs(r);
      return Number.isFinite(ms) && ms >= overnightStartMs && ms <= overnightEndMs;
    };
    intradayProfile = {
      window_source: 'sleep_span',
      overnight_window: {
        start_time: new Date(overnightStartMs).toISOString(),
        end_time: new Date(overnightEndMs).toISOString()
      },
      overnight: summarizeIntradayBucket(
        hrPool.filter(isInSleepSpan),
        hrvPool.filter(isInSleepSpan),
        spo2Pool.filter(isInSleepSpan),
        actPool.filter(isInSleepSpan)
      ),
      daytime: summarizeIntradayBucket(
        hrRecords.filter(r => !isInSleepSpan(r)),
        hrvRecords.filter(r => !isInSleepSpan(r)),
        spo2Records.filter(r => !isInSleepSpan(r)),
        activityRecords.filter(r => !isInSleepSpan(r))
      )
    };
  } else {
    const fallbackTz = resolveTimezone(cache, bridge, allDayRecords[0]?.timezone ?? null);
    const isOvernightFallback = r => {
      const ms = recordTimestampMs(r);
      if (!Number.isFinite(ms)) return false;
      const p = getLocalParts(ms, r.timezone ?? fallbackTz);
      return p.hour >= 0 && p.hour < 7;
    };
    intradayProfile = {
      window_source: 'default_00_07',
      overnight_window: null,
      overnight: summarizeIntradayBucket(
        hrRecords.filter(isOvernightFallback),
        hrvRecords.filter(isOvernightFallback),
        spo2Records.filter(isOvernightFallback),
        activityRecords.filter(isOvernightFallback)
      ),
      daytime: summarizeIntradayBucket(
        hrRecords.filter(r => !isOvernightFallback(r)),
        hrvRecords.filter(r => !isOvernightFallback(r)),
        spo2Records.filter(r => !isOvernightFallback(r)),
        activityRecords.filter(r => !isOvernightFallback(r))
      )
    };
  }

  // Device battery
  const latestDayBattery = batteryRecords[batteryRecords.length - 1] ?? null;
  const battery = {
    status: latestDayBattery ? 'available' : 'missing_for_requested_day',
    latest_percent: latestDayBattery?.values?.percent?.[0] ?? null,
    charging: latestDayBattery?.values?.charging?.[0] != null
      ? latestDayBattery.values.charging[0] === 1
      : null,
    low: latestDayBattery?.values?.low?.[0] != null
      ? latestDayBattery.values.low[0] === 1
      : null,
    latest_known: latestBatteryGlobal
      ? {
          day: latestBatteryGlobal.day,
          time: latestBatteryGlobal.time,
          percent: latestBatteryGlobal.values?.percent?.[0] ?? null,
          charging: latestBatteryGlobal.values?.charging?.[0] != null
            ? latestBatteryGlobal.values.charging[0] === 1
            : null,
          low: latestBatteryGlobal.values?.low?.[0] != null
            ? latestBatteryGlobal.values.low[0] === 1
            : null
        }
      : null
  };

  const summaryMap = {
    sleep: sleepRecords.length > 0,
    heart_rate: hrBpms.length > 0,
    hrv: hrvValues.length > 0,
    spo2: spo2Values.length > 0,
    activity: activityRecords.length > 0,
    temperature: bodyTempValues.length > 0 || skinTempValues.length > 0,
    workout: workoutRecords.length > 0,
    device_battery: batteryRecords.length > 0
  };
  const observedDimensions = Object.keys(summaryMap).filter(k => summaryMap[k]);
  const missingDimensions = Object.keys(summaryMap).filter(k => !summaryMap[k]);

  return {
    day,
    sleep,
    heart_rate: heartRate,
    hrv,
    spo2,
    activity,
    temperature,
    workouts,
    device_battery: battery,
    intraday_profile: intradayProfile,
    observed_dimensions: observedDimensions,
    missing_dimensions: missingDimensions,
    data_status: observedDimensions.length ? 'available' : 'missing_for_requested_day',
    data_sources: [...new Set(allDayRecords.map(r => r.source))],
    excluded_experimental_kinds: [...L2_EXPERIMENTAL_KINDS],
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}

function summarizeBaselineMetric(targetValue, baselineDailyMap, unit, digits = 1) {
  const baselineValues = [...baselineDailyMap.values()].filter(v => v != null && Number.isFinite(v));
  const baselineMedian = median(baselineValues, digits);
  const baselineMean = mean(baselineValues, digits);
  const delta = targetValue != null && baselineMedian != null
    ? round(targetValue - baselineMedian, digits)
    : null;
  const pct = targetValue != null && baselineMedian != null && baselineMedian !== 0
    ? round(((targetValue - baselineMedian) / baselineMedian) * 100, 1)
    : null;

  let status = 'available';
  if (targetValue == null && baselineValues.length === 0) status = 'missing';
  else if (targetValue == null) status = 'missing_target_day';
  else if (baselineValues.length === 0) status = 'insufficient_baseline';

  return {
    unit,
    target_value: targetValue != null ? round(targetValue, digits) : null,
    baseline_observed_days: baselineValues.length,
    baseline_median: baselineMedian,
    baseline_mean: baselineMean,
    baseline_min: baselineValues.length ? round(Math.min(...baselineValues), digits) : null,
    baseline_max: baselineValues.length ? round(Math.max(...baselineValues), digits) : null,
    delta_from_median: delta,
    percent_from_median: pct,
    status
  };
}

// A single morning brief reuses the same bounded ranges for both baseline views.
function baselineReader(cache, bridge, day, days, options) {
  const rows = new Map();
  const start = offsetDay(day, -days);
  const scope = queryOptionsFrom(options);
  return kind => {
    if (!rows.has(kind)) rows.set(kind, cache.range(bridge, kind, start, day, scope));
    return rows.get(kind);
  };
}

function groupDaily(records, key, valid, aggregate) {
  const groups = new Map();
  for (const row of records) {
    const samples = key ? row.values?.[key] : [row];
    if (!Array.isArray(samples)) continue;
    for (const sample of samples) {
      if (!valid(sample)) continue;
      if (!groups.has(row.day)) groups.set(row.day, []);
      groups.get(row.day).push(sample);
    }
  }
  return new Map([...groups].map(([date, values]) => [date, aggregate(values)]));
}

function mainSleepByDay(records) {
  const result = new Map();
  for (const row of records) {
    const start = Date.parse(row.start), end = Date.parse(row.end);
    const span = (end - start) / 60000;
    if (!(span > 0 && span <= 1440)) continue;
    // Use only valid, non-overlapping stages within this sleep session.
    let cursor = start;
    const stages = [...(row.stages ?? [])].sort((a,b) => Date.parse(a.start) - Date.parse(b.start));
    const valid = stages.length && stages.every(segment => {
      const a = Date.parse(segment.start), b = Date.parse(segment.end);
      if (!(a >= cursor && b > a && b <= end)) return false;
      cursor = b;
      return true;
    });
    const totals = valid ? computeSleepStages([row]) : null;
    const asleep = totals ? round(totals.deep + totals.light + totals.rem) : row.asleep_minutes;
    if (!(asleep > 0 && asleep <= span + 1)) continue;
    if ((result.get(row.day)?.asleep ?? 0) >= asleep) continue;
    result.set(row.day, {
      asleep, deep: totals?.deep ?? null,
      bedtime: localMinutesFromMidnight(row.start, row.timezone),
      wake: localMinutesFromMidnight(row.end, row.timezone)
    });
  }
  return result;
}

function clockLabel(minutes) {
  if (minutes == null) return null;
  const m = (Math.round(minutes) + 1440) % 1440;
  return [Math.floor(m / 60), m % 60].map(x => String(x).padStart(2, '0')).join(':');
}

export function personalBaseline(cache, bridge, day, days = 30, options = {},
  read = baselineReader(cache, bridge, day, days, options)) {
  const nights = mainSleepByDay(read('sleep'));
  const flags = [];
  const metrics = {};
  const positive = n => Number.isFinite(n) && n > 0;
  const today = dayAt(new Date(), resolveTimezone(cache, bridge, options.timezone));
  const sleepField = key => new Map([...nights].map(([d, row]) => [d, row[key]]));

  function add(name, unit, daily, { stratify = false, clock = false, partial = false } = {}) {
    const target = daily.get(day) ?? null;
    const history = new Map([...daily].filter(([d,v]) => d < day && d < today && Number.isFinite(v)));
    let coverage = null;
    if (stratify) {
      const covered = nights.has(day) || (target == null && [...history.keys()].some(d => nights.has(d)));
      coverage = covered ? 'sleep_covered' : 'no_sleep_record';
      for (const d of history.keys()) if (nights.has(d) !== covered) history.delete(d);
    }
    // Cut the clock at the largest gap so a cluster can cross midnight or noon.
    let origin = 0;
    if (clock && history.size) {
      const times = [...history.values()].sort((a,b) => a-b);
      let gap = times[0] + 1440 - times.at(-1);
      for (let i = 1; i < times.length; i++) {
        if (times[i] - times[i-1] > gap) {
          gap = times[i] - times[i-1];
          origin = times[i];
        }
      }
    }
    const unwrap = n => clock && n < origin ? n + 1440 : n;
    const values = new Map([...history].map(([d,v]) => [d, unwrap(v)]));
    const result = summarizeBaselineMetric(partial || target == null ? null : unwrap(target), values, unit, clock ? 0 : 1);
    const n = result.baseline_observed_days;
    metrics[name] = {
      unit, target_value: clock ? clockLabel(target) : target,
      baseline_median: clock ? clockLabel(result.baseline_median) : result.baseline_median,
      delta_from_median: clock && result.delta_from_median != null
        ? (result.delta_from_median + 2160) % 1440 - 720 : result.delta_from_median,
      baseline_observed_days: n,
      maturity: n < 7 ? 'collecting' : n < 14 ? 'preliminary' : n < 30 ? 'usable' : 'established',
      status: partial && target != null ? 'partial_day' : result.status,
      ...(coverage && { coverage })
    };
  }

  add('sleep_asleep_minutes', 'min', sleepField('asleep'));
  add('deep_sleep_minutes', 'min', sleepField('deep'));
  add('bedtime', 'min', sleepField('bedtime'), {clock:true});
  add('wake_time', 'min', sleepField('wake'), {clock:true});
  add('resting_heart_rate_bpm', 'bpm', groupDaily(read('heart_rate'), null,
    r => positive(r.bpm) && r.bpm <= 300, computeRestingHeartRate), {stratify:true});
  add('sdk_hrv', wearableUnits.hrv.sdk_hrv, groupDaily(read('hrv'), 'sdk_hrv', positive, mean), {stratify:true});
  add('spo2_percent', '%', groupDaily(read('spo2'), 'percent', v => positive(v) && v <= 100, mean));
  add('steps', 'count', groupDaily(read('activity'), 'steps', v => Number.isSafeInteger(v) && v >= 0,
    values => values.reduce((a,b) => a+b, 0)), {partial:day >= today});

  const scope = queryOptionsFrom(options);
  const other = checkOtherBridgesFlag(cache, bridge, scope);
  if (other) flags.push(other);
  const records = ['sleep','heart_rate','hrv','spo2','activity'].flatMap(read);
  if (new Set(records.map(r => r.device).filter(Boolean)).size > 1)
    flags.push(makeQualityFlag('device_changed','info','Multiple devices contributed to this window.'));
  if (new Set(records.map(r=>r.timezone).filter(validTimezone)).size > 1)
    flags.push(makeQualityFlag('timezone_changed','info','Records span multiple time zones. Clock comparisons use recorded local times.'));
  const fields = Object.values(metrics);
  return {
    day, baseline_window: {start:offsetDay(day,-days), end:offsetDay(day,-1), requested_days:days},
    metrics, include_all_bridges:Boolean(scope.includeAllBridges),
    data_status: fields.some(m => m.target_value != null) ? 'available' :
      fields.some(m => m.baseline_observed_days) ? 'baseline_only' : 'missing_for_requested_range',
    data_sources:[...new Set(records.map(r => r.source))], quality_flags:flags,
    non_medical_disclaimer:NON_MEDICAL_DISCLAIMER
  };
}

export function recoveryBaseline(cache, bridge, day, baselineDays = 30, options = {},
  read = baselineReader(cache, bridge, day, baselineDays, options)) {
  const queryOpts = queryOptionsFrom(options);
  const windowStart = offsetDay(day, -baselineDays);
  const windowEnd = offsetDay(day, -1);
  const sleepRange = read('sleep');
  const hrRange = read('heart_rate');
  const hrvRange = read('hrv');
  const spo2Range = read('spo2');
  const tempRange = read('temperature');

  const allRecords = [...sleepRange, ...hrRange, ...hrvRange, ...spo2Range, ...tempRange];

  // Track sleep-covered days for day/night baseline guard
  const sleepCoveredDays = new Set();
  const sleepByDay = new Map();
  for (const s of sleepRange) {
    sleepCoveredDays.add(s.day);
    if (s.asleep_minutes != null) {
      sleepByDay.set(s.day, (sleepByDay.get(s.day) ?? 0) + s.asleep_minutes);
    }
  }
  const targetSleepCovered = sleepCoveredDays.has(day);
  const baselineSleepCoveredDays = [...sleepCoveredDays].filter(d => d !== day).length;

  // Group HR by day
  const hrRecordsByDay = new Map();
  for (const r of hrRange) {
    if (!hrRecordsByDay.has(r.day)) hrRecordsByDay.set(r.day, []);
    hrRecordsByDay.get(r.day).push(r);
  }
  const restingHrByDay = new Map();
  const avgHrByDay = new Map();
  for (const [d, list] of hrRecordsByDay.entries()) {
    restingHrByDay.set(d, computeRestingHeartRate(list));
    avgHrByDay.set(d, mean(list.map(r => r.bpm), 1));
  }

  // Group HRV by day
  const hrvRawByDay = new Map();
  for (const r of hrvRange) {
    const vals = r.values?.sdk_hrv;
    if (!Array.isArray(vals)) continue;
    if (!hrvRawByDay.has(r.day)) hrvRawByDay.set(r.day, []);
    hrvRawByDay.get(r.day).push(...vals);
  }
  const hrvByDay = new Map();
  for (const [d, vals] of hrvRawByDay.entries()) hrvByDay.set(d, mean(vals, 1));

  // Group SpO2 by day
  const spo2RawByDay = new Map();
  for (const r of spo2Range) {
    const vals = r.values?.percent;
    if (!Array.isArray(vals)) continue;
    if (!spo2RawByDay.has(r.day)) spo2RawByDay.set(r.day, []);
    spo2RawByDay.get(r.day).push(...vals);
  }
  const spo2ByDay = new Map();
  for (const [d, vals] of spo2RawByDay.entries()) spo2ByDay.set(d, mean(vals, 1));

  // Group body temperature by day
  const tempRawByDay = new Map();
  for (const r of tempRange) {
    const vals = r.values?.body_celsius;
    if (!Array.isArray(vals)) continue;
    if (!tempRawByDay.has(r.day)) tempRawByDay.set(r.day, []);
    tempRawByDay.get(r.day).push(...vals);
  }
  const tempByDay = new Map();
  for (const [d, vals] of tempRawByDay.entries()) tempByDay.set(d, mean(vals, 2));

  function splitBaseline(map) {
    const target = map.has(day) ? map.get(day) : null;
    const base = new Map();
    for (const [d, v] of map.entries()) {
      if (d !== day && v != null) base.set(d, v);
    }
    return [target, base];
  }

  function stratifySleepCovered(baseMap) {
    const sleepCovered = new Map();
    const dayOnly = new Map();
    for (const [d, v] of baseMap.entries()) {
      if (sleepCoveredDays.has(d)) sleepCovered.set(d, v);
      else dayOnly.set(d, v);
    }
    return { sleepCovered, dayOnly };
  }

  const [targetSleep, baseSleep] = splitBaseline(sleepByDay);
  const [targetRestingHr, baseRestingHr] = splitBaseline(restingHrByDay);
  const [targetAvgHr, baseAvgHr] = splitBaseline(avgHrByDay);
  const [targetHrv, baseHrv] = splitBaseline(hrvByDay);
  const [targetSpo2, baseSpo2] = splitBaseline(spo2ByDay);
  const [targetTemp, baseTemp] = splitBaseline(tempByDay);

  // Day/night guard for resting_heart_rate_bpm and sdk_hrv
  const rhrStrat = stratifySleepCovered(baseRestingHr);
  const hrvStrat = stratifySleepCovered(baseHrv);
  const qualityFlags = [];

  let effectiveBaseRhr = baseRestingHr;
  let rhrStratMode = 'all_days';
  let effectiveBaseHrv = baseHrv;
  let hrvStratMode = 'all_days';
  let mixedWarning = false;
  let mixedFiltered = false;
  const mixedDetail = {
    target_sleep_covered: targetSleepCovered,
    baseline_sleep_covered_days: baselineSleepCoveredDays,
    rhr_sleep_covered_days: rhrStrat.sleepCovered.size,
    rhr_day_only_days: rhrStrat.dayOnly.size,
    hrv_sleep_covered_days: hrvStrat.sleepCovered.size,
    hrv_day_only_days: hrvStrat.dayOnly.size
  };

  if (targetSleepCovered) {
    if (rhrStrat.sleepCovered.size > 0) {
      effectiveBaseRhr = rhrStrat.sleepCovered;
      rhrStratMode = 'sleep_covered_only';
      if (rhrStrat.dayOnly.size > 0) mixedFiltered = true;
    } else if (rhrStrat.dayOnly.size > 0) {
      mixedWarning = true;
    }

    if (hrvStrat.sleepCovered.size > 0) {
      effectiveBaseHrv = hrvStrat.sleepCovered;
      hrvStratMode = 'sleep_covered_only';
      if (hrvStrat.dayOnly.size > 0) mixedFiltered = true;
    } else if (hrvStrat.dayOnly.size > 0) {
      mixedWarning = true;
    }
  } else {
    const hasBaselineSleepForTarget =
      (targetRestingHr != null && rhrStrat.sleepCovered.size > 0) ||
      (targetHrv != null && hrvStrat.sleepCovered.size > 0);
    if (hasBaselineSleepForTarget) {
      mixedWarning = true;
    }
  }

  if (mixedWarning) {
    qualityFlags.push(makeQualityFlag(
      'baseline_mixed_day_night',
      'warning',
      targetSleepCovered
        ? 'Target day has overnight sleep coverage, but baseline has no sleep-covered days for RHR/HRV comparison; comparing against day-only baseline days.'
        : 'Target day lacks overnight sleep coverage while baseline includes sleep-covered days; daytime-only RHR/HRV may not be directly comparable to overnight-covered baseline.',
      { ...mixedDetail, filtered_to_sleep_covered: false }
    ));
  } else if (mixedFiltered) {
    qualityFlags.push(makeQualityFlag(
      'baseline_mixed_day_night',
      'info',
      'Baseline contained both sleep-covered and day-only days; RHR/HRV baseline was restricted to sleep-covered days to match the target day.',
      { ...mixedDetail, filtered_to_sleep_covered: true }
    ));
  }

  // Check target day HR flatline
  const targetHrList = hrRecordsByDay.get(day) ?? [];
  const flatlineRuns = detectHrFlatline(targetHrList, 4);
  if (flatlineRuns.length) {
    qualityFlags.push(makeQualityFlag(
      'hr_flatline_suspect',
      'warning',
      `Detected ${flatlineRuns.length} HR flatline run(s) with >= 4 consecutive identical BPM samples on ${day}.`,
      {
        max_consecutive_identical: Math.max(...flatlineRuns.map(r => r.count)),
        runs: flatlineRuns
      }
    ));
  }

  const otherBridgesFlag = checkOtherBridgesFlag(cache, bridge, queryOpts);
  if (otherBridgesFlag) qualityFlags.push(otherBridgesFlag);

  const distinctDevices = [...new Set(allRecords.map(r => r.device).filter(Boolean))];
  if (distinctDevices.length > 1) {
    qualityFlags.push(makeQualityFlag(
      'device_changed',
      'info',
      `Multiple wearable devices observed across baseline window: ${distinctDevices.join(', ')}.`,
      { devices: distinctDevices }
    ));
  }

  const rhrMetric = {
    ...summarizeBaselineMetric(targetRestingHr, effectiveBaseRhr, 'bpm', 1),
    baseline_sleep_covered_days: rhrStrat.sleepCovered.size,
    baseline_stratified: rhrStratMode
  };
  const hrvMetric = {
    ...summarizeBaselineMetric(targetHrv, effectiveBaseHrv, wearableUnits.hrv.sdk_hrv, 1),
    baseline_sleep_covered_days: hrvStrat.sleepCovered.size,
    baseline_stratified: hrvStratMode
  };

  const metrics = {
    sleep_asleep_minutes: summarizeBaselineMetric(targetSleep, baseSleep, 'min', 1),
    resting_heart_rate_bpm: rhrMetric,
    average_heart_rate_bpm: summarizeBaselineMetric(targetAvgHr, baseAvgHr, 'bpm', 1),
    sdk_hrv: hrvMetric,
    spo2_percent: summarizeBaselineMetric(targetSpo2, baseSpo2, '%', 1),
    body_temperature_celsius: summarizeBaselineMetric(targetTemp, baseTemp, '°C', 2)
  };

  const hasTarget = Object.values(metrics).some(m => m.target_value != null);
  const hasBaseline = Object.values(metrics).some(m => m.baseline_observed_days > 0);
  const dataStatus = hasTarget
    ? 'available'
    : hasBaseline
      ? 'baseline_only'
      : 'missing_for_requested_range';

  return {
    day,
    target_sleep_covered: targetSleepCovered,
    baseline_sleep_covered_days: baselineSleepCoveredDays,
    include_all_bridges: Boolean(queryOpts.includeAllBridges),
    baseline_window: {
      requested_days: baselineDays,
      start: windowStart,
      end: windowEnd,
      sleep_covered_days: baselineSleepCoveredDays
    },
    metrics,
    quality_flags: qualityFlags,
    data_status: dataStatus,
    data_sources: [...new Set(allRecords.map(r => r.source))],
    excluded_experimental_kinds: [...L2_EXPERIMENTAL_KINDS],
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}

export function healthTrend(cache, bridge, endDay, days = 7, options = {}) {
  const clampedDays = Math.max(1, Math.min(Number.isInteger(days) ? days : 7, 90));
  const queryOpts = queryOptionsFrom(options);
  const start = offsetDay(endDay, 1 - clampedDays);

  // Strictly L1 core dimensions only; L2 experimental metrics are never mixed in.
  const sleepEntries = rangeWithBridgeSafe(cache, bridge, 'sleep', start, endDay, queryOpts);
  const hrEntries = rangeWithBridgeSafe(cache, bridge, 'heart_rate', start, endDay, queryOpts);
  const hrvEntries = rangeWithBridgeSafe(cache, bridge, 'hrv', start, endDay, queryOpts);
  const spo2Entries = rangeWithBridgeSafe(cache, bridge, 'spo2', start, endDay, queryOpts);
  const activityEntries = rangeWithBridgeSafe(cache, bridge, 'activity', start, endDay, queryOpts);
  const tempEntries = rangeWithBridgeSafe(cache, bridge, 'temperature', start, endDay, queryOpts);
  const workoutEntries = rangeWithBridgeSafe(cache, bridge, 'workout', start, endDay, queryOpts);

  const allEntries = [
    ...sleepEntries,
    ...hrEntries,
    ...hrvEntries,
    ...spo2Entries,
    ...activityEntries,
    ...tempEntries,
    ...workoutEntries
  ];

  const groupByDay = entries => {
    const map = new Map();
    for (const entry of entries) {
      const d = entry.record.day;
      if (!map.has(d)) map.set(d, []);
      map.get(d).push(entry);
    }
    return map;
  };

  const sleepByDay = groupByDay(sleepEntries);
  const hrByDay = groupByDay(hrEntries);
  const hrvByDay = groupByDay(hrvEntries);
  const spo2ByDay = groupByDay(spo2Entries);
  const actByDay = groupByDay(activityEntries);
  const tempByDay = groupByDay(tempEntries);
  const workoutByDay = groupByDay(workoutEntries);

  const fallbackTz = resolveTimezone(cache, bridge, allEntries[0]?.record?.timezone ?? null);
  const bedtimeOffsets = [];
  const wakeMinutes = [];

  const daily = Array.from({ length: clampedDays }, (_, idx) => {
    const date = offsetDay(start, idx);
    const daySleepEntries = sleepByDay.get(date) ?? [];
    const dayHrEntries = hrByDay.get(date) ?? [];
    const dayHrvEntries = hrvByDay.get(date) ?? [];
    const daySpo2Entries = spo2ByDay.get(date) ?? [];
    const dayActEntries = actByDay.get(date) ?? [];
    const dayTempEntries = tempByDay.get(date) ?? [];
    const dayWorkoutEntries = workoutByDay.get(date) ?? [];

    const dayAllEntries = [
      ...daySleepEntries,
      ...dayHrEntries,
      ...dayHrvEntries,
      ...daySpo2Entries,
      ...dayActEntries,
      ...dayTempEntries,
      ...dayWorkoutEntries
    ];

    // Sleep
    const sleepRecs = sortRecordsChronological(daySleepEntries.map(e => e.record));
    const measuredSleep = sleepRecs.filter(s => s.asleep_minutes != null);
    const sleepRaw = measuredSleep.length
      ? round(measuredSleep.reduce((sum, s) => sum + s.asleep_minutes, 0), 1)
      : null;
    const stages = computeSleepStages(sleepRecs);
    const sleepNet = stages
      ? round(stages.deep + stages.light + stages.rem, 1)
      : sleepRaw;
    const bedtime = sleepRecs[0]?.start ?? null;
    const wakeTime = sleepRecs[sleepRecs.length - 1]?.end ?? null;
    const sleepTz = sleepRecs[0]?.timezone ?? fallbackTz;

    if (bedtime) {
      const m = localMinutesFromMidnight(bedtime, sleepTz);
      if (m != null) bedtimeOffsets.push(m >= 720 ? m - 1440 : m);
    }
    if (wakeTime) {
      const m = localMinutesFromMidnight(wakeTime, sleepTz);
      if (m != null) wakeMinutes.push(m);
    }

    // HR
    const hrRecs = dayHrEntries.map(e => e.record);
    const hrBpms = hrRecs.map(r => r.bpm).filter(v => typeof v === 'number' && Number.isFinite(v));
    const rhr = computeRestingHeartRate(hrRecs);
    const hrAvg = mean(hrBpms, 1);

    // HRV
    const hrvVals = extractNumericSeries(dayHrvEntries.map(e => e.record), 'sdk_hrv');
    const hrvAvg = mean(hrvVals, 1);

    // SpO2
    const spo2Vals = extractNumericSeries(daySpo2Entries.map(e => e.record), 'percent');
    const spo2Avg = mean(spo2Vals, 1);

    // Activity
    const actRecs = dayActEntries.map(e => e.record);
    const stepVals = extractNumericSeries(actRecs, 'steps');
    const stressVals = extractNumericSeries(actRecs, 'stress');
    const steps = stepVals.length ? Math.round(stepVals.reduce((s, v) => s + v, 0)) : null;
    const stressAvg = mean(stressVals, 1);

    // Temperature
    const tempRecs = dayTempEntries.map(e => e.record);
    const bodyVals = extractNumericSeries(tempRecs, 'body_celsius');
    const skinVals = extractNumericSeries(tempRecs, 'skin_celsius');
    const tempAvg = bodyVals.length ? mean(bodyVals, 2) : mean(skinVals, 2);

    // Workouts
    const wRecs = dayWorkoutEntries.map(e => e.record);
    const workoutCount = wRecs.length;
    const workoutMinutes = round(
      wRecs.reduce((sum, r) => sum + ((r.values?.duration_seconds?.[0] ?? 0) / 60), 0),
      1
    );

    const primaryEntry = dayAllEntries[0] ?? null;

    return {
      date,
      sleep_net_minutes: sleepNet,
      sleep_raw_minutes: sleepRaw,
      bedtime,
      wake_time: wakeTime,
      rhr,
      hr_avg: hrAvg,
      hrv_avg: hrvAvg,
      spo2_avg: spo2Avg,
      steps,
      stress_avg: stressAvg,
      temperature_avg: tempAvg,
      workout_count: workoutCount,
      workout_minutes: workoutMinutes,
      device_model: primaryEntry?.record?.device ?? null,
      bridge_id: primaryEntry?.bridge ?? null
    };
  });

  const collect = key => daily.map(d => d[key]).filter(v => v != null && Number.isFinite(v));
  const coverageDays = daily.filter(d =>
    d.sleep_raw_minutes != null ||
    d.hr_avg != null ||
    d.hrv_avg != null ||
    d.spo2_avg != null ||
    d.steps != null ||
    d.temperature_avg != null ||
    d.workout_count > 0
  ).length;

  const sleepDays = daily.filter(d => (d.sleep_net_minutes ?? d.sleep_raw_minutes) != null);
  let bestSleepDay = null;
  let worstSleepDay = null;
  for (const d of sleepDays) {
    const val = d.sleep_net_minutes ?? d.sleep_raw_minutes;
    if (!bestSleepDay || val > (bestSleepDay.sleep_net_minutes ?? bestSleepDay.sleep_raw_minutes)) {
      bestSleepDay = {
        date: d.date,
        sleep_net_minutes: d.sleep_net_minutes,
        sleep_raw_minutes: d.sleep_raw_minutes
      };
    }
    if (!worstSleepDay || val < (worstSleepDay.sleep_net_minutes ?? worstSleepDay.sleep_raw_minutes)) {
      worstSleepDay = {
        date: d.date,
        sleep_net_minutes: d.sleep_net_minutes,
        sleep_raw_minutes: d.sleep_raw_minutes
      };
    }
  }

  const metricKeys = [
    ['sleep_net_minutes', 1],
    ['sleep_raw_minutes', 1],
    ['rhr', 1],
    ['hr_avg', 1],
    ['hrv_avg', 1],
    ['spo2_avg', 1],
    ['steps', 0],
    ['stress_avg', 1],
    ['temperature_avg', 2]
  ];
  const averages = {};
  const medians = {};
  for (const [key, digits] of metricKeys) {
    const vals = collect(key);
    averages[key] = mean(vals, digits);
    medians[key] = median(vals, digits);
  }

  const bedtimeSpread = bedtimeOffsets.length >= 2
    ? round(Math.max(...bedtimeOffsets) - Math.min(...bedtimeOffsets), 1)
    : null;
  const wakeSpread = wakeMinutes.length >= 2
    ? round(Math.max(...wakeMinutes) - Math.min(...wakeMinutes), 1)
    : null;

  const summary = {
    coverage_days: coverageDays,
    sleep_coverage_days: sleepDays.length,
    averages,
    medians,
    total_workouts: daily.reduce((s, d) => s + d.workout_count, 0),
    total_workout_minutes: round(daily.reduce((s, d) => s + d.workout_minutes, 0), 1),
    best_sleep_day: bestSleepDay,
    worst_sleep_day: worstSleepDay,
    sleep_regularity: {
      observed_nights: bedtimeOffsets.length,
      bedtime_std_minutes: stddev(bedtimeOffsets, 1),
      bedtime_spread_minutes: bedtimeSpread,
      wake_time_std_minutes: stddev(wakeMinutes, 1),
      wake_time_spread_minutes: wakeSpread
    }
  };

  const qualityFlags = [];
  const otherBridgesFlag = checkOtherBridgesFlag(cache, bridge, queryOpts);
  if (otherBridgesFlag) qualityFlags.push(otherBridgesFlag);

  const distinctDevices = [...new Set(daily.map(d => d.device_model).filter(Boolean))];
  const distinctBridges = [...new Set(daily.map(d => d.bridge_id).filter(Boolean))];
  if (distinctDevices.length > 1) {
    qualityFlags.push(makeQualityFlag(
      'device_changed',
      'info',
      `Multiple wearable devices observed across ${start}..${endDay}: ${distinctDevices.join(', ')}.`,
      { devices: distinctDevices, bridges: distinctBridges }
    ));
  }

  return {
    start,
    end: endDay,
    days: clampedDays,
    include_all_bridges: Boolean(queryOpts.includeAllBridges),
    daily,
    summary,
    quality_flags: qualityFlags,
    data_status: coverageDays > 0 ? 'available' : 'missing_for_requested_range',
    data_sources: [...new Set(allEntries.map(e => e.record.source))],
    excluded_experimental_kinds: [...L2_EXPERIMENTAL_KINDS],
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}

export function workoutSessions(cache, bridge, endDay, days = 14, options = {}) {
  const includeMinutes = Boolean(options.includeMinutes ?? options.include_minutes);
  const rawMaxHr = options.maxHr ?? options.max_hr;
  const maxHr = typeof rawMaxHr === 'number' && Number.isFinite(rawMaxHr)
    ? Math.max(100, Math.min(240, Math.round(rawMaxHr)))
    : 190;
  const limit = Math.max(1, Math.min(Number.isInteger(options.limit) ? options.limit : 50, 200));
  const start = offsetDay(endDay, 1 - days);
  const raw = cache.range(bridge, 'workout', start, endDay)
    .sort((a, b) => (b.time ?? '').localeCompare(a.time ?? '') || b.id.localeCompare(a.id));
  const hrSamples = raw.length
    ? cache.range(bridge, 'heart_rate', start, offsetDay(endDay, 1))
    : [];
  const sessions = raw.slice(0, limit).map(record =>
    formatWorkoutSession(record, includeMinutes, { maxHr, hrSamples })
  );

  const totalDurationSeconds = raw.reduce((sum, r) => sum + (r.values?.duration_seconds?.[0] ?? 0), 0);
  const totalDistanceMeters = raw.reduce((sum, r) => sum + (r.values?.distance_meters?.[0] ?? 0), 0);
  const totalEnergyKcal = round(
    raw.reduce((sum, r) => {
      const kcal = r.values?.energy_kcal?.[0] ??
        (r.values?.energy_cal?.[0] != null ? r.values.energy_cal[0] / 1000 : 0);
      return sum + kcal;
    }, 0),
    1
  );

  return {
    start,
    end: endDay,
    days,
    max_hr: maxHr,
    total_sessions: raw.length,
    returned_sessions: sessions.length,
    summary: {
      total_duration_seconds: totalDurationSeconds,
      total_distance_meters: round(totalDistanceMeters, 1),
      total_energy_kcal: totalEnergyKcal
    },
    sessions,
    units: wearableUnits.workout,
    data_status: raw.length ? 'available' : 'missing_for_requested_range',
    latest_available_day: cache.latest(bridge, 'workout')?.day ?? null,
    data_sources: [...new Set(raw.map(r => r.source))],
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}

function dedupeQualityFlags(flags) {
  const seen = new Set();
  const out = [];
  for (const flag of flags) {
    if (!flag || !flag.code || seen.has(flag.code)) continue;
    seen.add(flag.code);
    out.push(flag);
  }
  return out;
}

export function morningBrief(cache, bridge, day, baselineDays = 30, options = {}) {
  const sleep = sleepSummary(cache, bridge, day, baselineDays, options);
  const summary = dailySummary(cache, bridge, day, options);
  const read = baselineReader(cache, bridge, day, baselineDays, options);
  const baseline = recoveryBaseline(cache, bridge, day, baselineDays, options, read);
  const personal = personalBaseline(cache, bridge, day, baselineDays, options, read);
  const qualityFlags = dedupeQualityFlags([
    ...(sleep.quality_flags ?? []),
    ...personal.quality_flags,
    ...(baseline.quality_flags ?? [])
  ]);
  const dataSources = [...new Set([
    ...(sleep.data_sources ?? []),
    ...(summary.data_sources ?? []),
    ...personal.data_sources,
    ...(baseline.data_sources ?? [])
  ])];
  const dataStatus = summary.data_status === 'available' || sleep.data_status === 'available'
    ? 'available'
    : 'missing_for_requested_day';

  return {
    day,
    baseline_days: baselineDays,
    include_all_bridges: Boolean(options?.includeAllBridges ?? options?.include_all_bridges),
    data_status: dataStatus,
    data_sources: dataSources,
    quality_flags: qualityFlags,
    sleep,
    summary,
    baseline,
    personal_baseline: personal,
    non_medical_disclaimer: NON_MEDICAL_DISCLAIMER
  };
}
