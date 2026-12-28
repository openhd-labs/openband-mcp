import { z } from 'zod';

export const DAY_MS = 86400000;
export const DEFAULT_SUBJECT_ID = 'self';
export const DEFAULT_DEVICE_NAME = 'OpenBand wearable';

export const L1_CORE_KINDS = Object.freeze([
  'heart_rate',
  'sleep',
  'activity',
  'spo2',
  'hrv',
  'temperature',
  'workout',
  'ecg',
  'device_battery'
]);

export const L1_METADATA_KINDS = Object.freeze([
  'device_capabilities'
]);

export const L2_EXPERIMENTAL_KINDS = Object.freeze([
  'blood_pressure',
  'blood_glucose',
  'blood_lipids',
  'respiratory_rate',
  'sleep_apnea',
  'hypoxia',
  'cardiac_load',
  'lorenz_rr',
  'ecg_analysis',
  'body_composition',
  'gsr'
]);

export const L3_FORBIDDEN_KINDS = Object.freeze([]);

export const AUTHORIZATION_REQUIRED_KINDS = L3_FORBIDDEN_KINDS;
export const WEARABLE_KINDS = Object.freeze([...L1_CORE_KINDS, ...L2_EXPERIMENTAL_KINDS]);
export const ALL_RECORD_KINDS = Object.freeze([...WEARABLE_KINDS, ...L1_METADATA_KINDS]);

export const EXPERIMENTAL_ESTIMATE_NOTICE =
  'Wearable experimental estimate only. Not a medical device measurement and must not be used for medical diagnosis or treatment decisions.';

export const NON_MEDICAL_DISCLAIMER =
  'OpenBand wearable metrics are for personal wellness and fitness tracking only, not for medical diagnosis, treatment, or clinical assessment.';

export const wearableUnits = Object.freeze({
  heart_rate: {
    bpm: 'bpm',
    ppg_bpm: 'bpm',
    ecg_bpm: 'bpm',
    ppg_sample_offsets: 'samples',
    ecg_sample_offsets: 'samples'
  },
  sleep: {
    asleep_minutes: 'min',
    stages: 'intervals'
  },
  activity: {
    steps: 'count',
    activity_score: 'SDK index',
    distance_sdk: 'SDK unit',
    energy_sdk: 'SDK unit',
    met: 'MET',
    stress: 'SDK index'
  },
  spo2: {
    percent: '%'
  },
  hrv: {
    sdk_hrv: 'SDK HRV index'
  },
  temperature: {
    body_celsius: '°C',
    skin_celsius: '°C'
  },
  workout: {
    mode: 'SDK mode',
    steps: 'count',
    activity_score: 'SDK index',
    average_bpm: 'bpm',
    distance_meters: 'm',
    distance_sdk: 'SDK unit',
    energy_cal: 'cal',
    energy_kcal: 'kcal',
    energy_sdk: 'SDK unit',
    pause_count: 'count',
    duration_seconds: 's',
    aerobic_seconds: 's',
    pace_sdk: 'SDK unit',
    minute_bpm: 'bpm',
    minute_steps: 'count',
    session_crc: 'SDK session identifier',
    minute_distance_sdk: 'SDK unit',
    minute_distance_meters: 'm',
    minute_energy_cal: 'cal',
    minute_energy_kcal: 'kcal',
    minute_energy_sdk: 'SDK unit',
    minute_activity_score: 'SDK index',
    minute_paused: '0/1'
  },
  ecg: {
    sample_rate_hz: 'Hz',
    adc: 'ADC counts',
    sample_offset: 'samples',
    total_samples: 'samples',
    heart_rate: 'bpm'
  },
  device_battery: {
    percent: '%',
    charging: '0/1',
    low: '0/1',
    sdk_battery_level: 'SDK level'
  },
  blood_pressure: {
    systolic: 'mmHg',
    diastolic: 'mmHg',
    manual: '0/1'
  },
  blood_glucose: {
    glucose_sdk: 'SDK raw value',
    risk_level_sdk: 'SDK index',
    glucose: 'mmol/L'
  },
  blood_lipids: {
    total_cholesterol: 'mmol/L',
    triglycerides: 'mmol/L',
    hdl: 'mmol/L',
    ldl: 'mmol/L',
    uric_acid: 'µmol/L'
  },
  respiratory_rate: {
    breaths_per_min: 'breaths/min',
    rate: 'breaths/min'
  },
  sleep_apnea: {
    events: 'count',
    index: 'SDK index',
    flag: '0/1'
  },
  hypoxia: {
    duration_sdk: 'SDK unit',
    duration_seconds: 's',
    duration_minutes: 'min',
    index: 'SDK index'
  },
  cardiac_load: {
    load: 'SDK index',
    index: 'SDK index'
  },
  lorenz_rr: {
    rr_bytes: 'raw bytes',
    rr_ms: 'ms',
    intervals_ms: 'ms'
  },
  ecg_analysis: {
    heart_rate: 'bpm',
    qtc_ms: 'ms',
    hrv_index: 'SDK index',
    diagnosis_code: 'SDK code'
  },
  body_composition: {
    bmi: 'kg/m²',
    body_fat_percent: '%',
    muscle_percent: '%',
    water_percent: '%',
    bone_mass_kg: 'kg',
    bmr_kcal: 'kcal',
    impedance_ohm: 'Ω'
  },
  gsr: {
    emotion_level_sdk: 'SDK index',
    skin_moisture_sdk: 'SDK index',
    conductance_us: 'µS',
    resistance_kohm: 'kΩ',
    index: 'SDK index'
  }
});

const L1_CORE_SET = new Set(L1_CORE_KINDS);
const L2_EXPERIMENTAL_SET = new Set(L2_EXPERIMENTAL_KINDS);

export function isL1CoreKind(kind) {
  return L1_CORE_SET.has(kind);
}

export function isExperimentalKind(kind) {
  return L2_EXPERIMENTAL_SET.has(kind);
}

export function kindTier(kind) {
  if (L1_CORE_SET.has(kind)) return 'L1_core';
  if (L2_EXPERIMENTAL_SET.has(kind)) return 'L2_experimental';
  if (kind === 'device_capabilities') return 'L1_metadata';
  return 'unknown';
}

export function validTimezone(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    return Boolean(new Intl.DateTimeFormat('en', { timeZone: value }));
  } catch {
    return false;
  }
}

export function dayAt(time, timezone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const tz = validTimezone(timezone) ? timezone : Intl.DateTimeFormat().resolvedOptions().timeZone;
  const parts = new Intl.DateTimeFormat('en', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(time);
  const part = type => parts.find(item => item.type === type).value;
  return [part('year'), part('month'), part('day')].join('-');
}

export function offsetDay(day, offset) {
  return new Date(Date.parse(day + 'T00:00:00Z') + offset * DAY_MS).toISOString().slice(0, 10);
}

export function validDay(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(day)) return false;
  return Number.isFinite(Date.parse(day + 'T00:00:00Z')) &&
    day >= '1900-01-01' &&
    day <= '9998-12-31' &&
    offsetDay(day, 0) === day;
}

export const instantSchema = z.string().datetime({ offset: true });
export const timezoneSchema = z.string().refine(validTimezone, 'Invalid IANA timezone');
export const daySchema = z.string().refine(validDay, 'Invalid YYYY-MM-DD date');
export const cursorSchema = z.number().int().nonnegative().safe();
export const subjectIdSchema = z.string().min(1).max(128).default(DEFAULT_SUBJECT_ID);
export const seriesSchema = z.record(
  z.string().min(1).max(48),
  z.array(z.number().finite()).min(1).max(4096)
);

const baseRecordSchema = z.object({
  id: z.string().min(1).max(256),
  day: daySchema,
  timezone: timezoneSchema,
  device: z.string().max(128).default(DEFAULT_DEVICE_NAME),
  firmware: z.string().max(64).nullable().default(null),
  source: z.enum(['wearable', 'synthetic']),
  subject_id: subjectIdSchema.optional(),
  revision: z.number().int().nonnegative().safe().optional()
});

const sleepStageSchema = z.object({
  start: instantSchema,
  end: instantSchema,
  stage: z.enum(['deep', 'light', 'rem', 'insomnia', 'awake'])
});

const sleepRecordSchema = baseRecordSchema.extend({
  kind: z.literal('sleep'),
  start: instantSchema,
  end: instantSchema,
  asleep_minutes: z.number().nonnegative().max(1440).nullable().default(null),
  stages: z.array(sleepStageSchema).max(1440).optional(),
  experimental_estimate: z.literal(false).optional()
});

const heartRateRecordSchema = baseRecordSchema.extend({
  kind: z.literal('heart_rate'),
  time: instantSchema,
  bpm: z.number().int().min(1).max(300),
  values: seriesSchema.optional(),
  experimental_estimate: z.literal(false).optional()
});

const workoutRecordSchema = baseRecordSchema.extend({
  kind: z.literal('workout'),
  time: instantSchema,
  end: instantSchema.optional(),
  workout_type: z.string().min(1).max(64).optional(),
  values: seriesSchema,
  experimental_estimate: z.literal(false).optional()
});

const l1SeriesKinds = [
  'activity',
  'spo2',
  'hrv',
  'temperature',
  'ecg',
  'device_battery',
  'device_capabilities'
];

const l1SeriesRecordSchema = baseRecordSchema.extend({
  kind: z.enum(l1SeriesKinds),
  time: instantSchema,
  end: instantSchema.optional(),
  values: seriesSchema,
  experimental_estimate: z.literal(false).optional()
});

const l2ExperimentalRecordSchema = baseRecordSchema.extend({
  kind: z.enum(L2_EXPERIMENTAL_KINDS),
  time: instantSchema,
  end: instantSchema.optional(),
  values: seriesSchema,
  experimental_estimate: z.literal(true).default(true),
  non_medical_notice: z.string().max(512).default(EXPERIMENTAL_ESTIMATE_NOTICE)
});

export function normalizeRecord(record, defaultSubjectId = DEFAULT_SUBJECT_ID) {
  const normalized = {
    ...record,
    subject_id: record.subject_id || defaultSubjectId,
    device: record.device || DEFAULT_DEVICE_NAME
  };
  if (isExperimentalKind(normalized.kind)) {
    normalized.experimental_estimate = true;
    normalized.non_medical_notice = normalized.non_medical_notice || EXPERIMENTAL_ESTIMATE_NOTICE;
  }
  return normalized;
}

export const recordSchema = z.discriminatedUnion('kind', [
  sleepRecordSchema,
  heartRateRecordSchema,
  workoutRecordSchema,
  l1SeriesRecordSchema,
  l2ExperimentalRecordSchema
]).transform(record => normalizeRecord(record));

export const syncBatchSchema = z.object({
  version: z.literal(1).default(1),
  bridge: z.string().min(1).max(128),
  subject_id: subjectIdSchema.default(DEFAULT_SUBJECT_ID),
  cursor: cursorSchema,
  timezone: timezoneSchema,
  more: z.boolean().optional(),
  records: z.array(recordSchema).max(512)
});

export const syncPageSchema = z.object({
  version: z.literal(1),
  bridge: z.string().min(1).max(128),
  cursor: cursorSchema,
  more: z.boolean(),
  timezone: timezoneSchema,
  records: z.array(recordSchema).max(128)
});
