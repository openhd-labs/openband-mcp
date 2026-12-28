import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { dayAt } from './queries.js';

import { normalizeRecord, recordSchema } from '../shared/schema.js';
import { z } from 'zod';
import { history, sleep, battery, workouts, rr, capture, historyKinds, capabilities } from './wearable.js';
export { history, sleep };

const execute = promisify(execFile);
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

export function loadBand(directory) {
  try {
    const id = readFileSync(join(directory, 'band.uuid'), 'utf8').trim();
    if (!process.env.OPENBAND_BLE_NAME) throw new Error('Set OPENBAND_BLE_NAME to the exact advertised name for this paired device.');
    if (!/^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(id)) throw new Error('Invalid band.uuid');
    return id.toUpperCase();
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function transfer(directory, id, action, offset) {
  const bin = join(directory, 'bin');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const executable = join(bin, 'band');
  const sources = ['Band.swift', 'Info.plist'].map(name => join(import.meta.dirname, 'ble', name));
  const built = statSync(executable, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (sources.some(file => statSync(file).mtimeMs > built)) {
    const temp = join(bin, randomUUID());
    await execute('xcrun', ['swiftc', sources[0], '-Xlinker', '-sectcreate', '-Xlinker', '__TEXT',
      '-Xlinker', '__info_plist', '-Xlinker', sources[1], '-o', temp], { timeout: 60000 });
    renameSync(temp, executable);
  }
  const { stdout } = await execute(executable, [id, action, String(offset)], {
    timeout: 90000, maxBuffer: 4 * 1024 * 1024
  });
  return JSON.parse(stdout);
}

const sensors = ['oxygen', 'ecg', 'ppg', 'motion', 'gsr', 'body_composition'];
export const MEASURE_SENSORS = ['hr', ...sensors];

export async function measureSensor(reader, sensor) {
  if (!MEASURE_SENSORS.includes(sensor)) {
    throw new Error(`Unsupported sensor "${sensor}". Valid sensors: ${MEASURE_SENSORS.join(', ')}`);
  }
  if (sensor === 'hr') {
    const result = await reader.refresh({ kind: 'live' });
    const samples = result.samples ?? [];
    const available = result.state === 'measured' && samples.length > 0;
    return {
      ...reader.info(result),
      sensor: 'hr',
      timezone: result.timezone ?? timezone,
      received_at: result.received_at ?? null,
      timestamp_source: 'mac_reception',
      data_sources: available ? ['wearable'] : [],
      data_status: available ? 'available' : 'measurement_unavailable',
      samples,
      sample_count: samples.length
    };
  }
  const result = await reader.refresh({ kind: 'measure:' + sensor });
  const available = result.state === 'measured';
  return {
    ...reader.info(result),
    sensor,
    timezone: result.timezone ?? timezone,
    received_at: result.received_at ?? null,
    timestamp_source: 'mac_reception',
    data_sources: available ? ['wearable'] : [],
    data_status: available ? 'available' : 'measurement_unavailable',
    samples: result.samples ?? [],
    records: result.records ?? [],
    frames: result.frames,
    format: result.format
  };
}

export async function readBand(directory, id, cache, action, day, request = transfer) {
  const today = dayAt(new Date(), timezone);
  const offset = (Date.parse(today) - Date.parse(day)) / 86400000;
  if (!Number.isInteger(offset) || offset < 0 || offset > 6) return { state: 'cache_only', timezone };
  const bridge = 'ble:' + id;
  const progress = cache.progress(bridge);
  const result = await request(directory, id, action, offset);
  if (result.error) return { state: result.error, timezone };
  const now = result.received_at ?? new Date().toISOString();
  const decorate = record => {
    const normalized = normalizeRecord({
      ...record, timezone, firmware: result.firmware || null,
      device: process.env.OPENBAND_BLE_NAME, source: 'wearable', transport: 'mac_bluetooth'
    });
    recordSchema.parse(normalized);
    return normalized;
  };
  const active = action === 'live' || sensors.includes(action);
  if (active) {
    const data = capture(action, result, now);
    const records = data.records.map(decorate);
    if (!records.length && !data.frames?.length && !data.samples?.length)
      return { state: 'no_live_reading', timezone };
    if (records.length && !cache.apply(bridge, progress.cursor, { cursor: progress.cursor+1, records }, now))
      return { state: 'concurrent_sync', timezone };
    return { ...data, records, state: 'measured', timezone, received_at: now };
  }
  if (dayAt(new Date(), timezone) !== today) return { state: 'day_changed', timezone };
  const rows = [];
  let kinds;
  switch (action) {
    case 'daily':
      rows.push(...sleep(result.sleepPackets, day, offset));
      // fall through
    case 'history':
      rows.push(...history(result.packets, day, offset));
      kinds = action === 'daily' ? ['sleep', ...historyKinds] : historyKinds;
      break;
    case 'battery':
      rows.push(...battery(result.packets, now));
      kinds = ['device_battery'];
      break;
    case 'rr':
      rows.push(...rr(result.packets, day, offset));
      kinds = ['lorenz_rr'];
      break;
    case 'workout':
      rows.push(...workouts(result.packets));
      kinds = ['workout'];
      break;
    default: throw new Error('Unknown Bluetooth action');
  }
  const counts = {};
  for (const row of rows) counts[row.kind] = (counts[row.kind] ?? 0) + 1;
  const records = rows.map(decorate);
  if (result.capabilities?.length) {
    const values = capabilities(result.capabilities);
    if (!kinds.includes('device_capabilities')) kinds = [...kinds,'device_capabilities'];
    records.push(decorate({ id:'device_capabilities:ble', kind:'device_capabilities', day:today, time:now, values }));
  }
  if (!cache.apply(bridge, progress.cursor, { cursor: progress.cursor + 1, records }, now)) {
    return { state: 'concurrent_sync', timezone };
  }
  return { state: 'synced', timezone, refreshed_day: day, refreshed_kind: kinds[0],
    refreshed_kinds: kinds, received_by_kind: counts, received_records: rows.length };
}

// Keep each transport's cursor independent. Prefer a direct record at the same instant.
export function withPhoneHistory(cache, band, phone) {
  if (!phone) return cache;
  return {
    ...cache,
    rangeWithBridge(key, kind, start, end, options) {
      const rows = cache.rangeWithBridge(key, kind, start, end, options);
      if (key !== band || options?.includeAllBridges || options?.include_all_bridges ||
          !['heart_rate', 'sleep'].includes(kind)) return rows;
      const merged = new Map();
      const previous = cache.rangeWithBridge(phone, kind, start, end, options);
      for (const row of [...previous, ...rows]) {
        const { record } = row;
        if (row.bridge === phone && (record.source !== 'wearable' || record.device !== process.env.OPENBAND_BLE_NAME)) continue;
        const instant = Date.parse(record.time ?? record.start);
        if (row.bridge === band || !merged.has(instant)) merged.set(instant, row);
      }
      return [...merged.values()];
    },
    range(key, kind, start, end, options) {
      return this.rangeWithBridge(key, kind, start, end, options).map(({ record, bridge }) =>
        bridge === phone ? { ...record, transport: 'phone_bridge' } : record);
    },
    latest(key, kind, options) {
      const current = cache.latest(key, kind, options);
      if (key !== band || !['heart_rate', 'sleep'].includes(kind)) return current;
      const previous = cache.latest(phone, kind);
      return previous?.source === 'wearable' && previous.device === process.env.OPENBAND_BLE_NAME &&
        (!current || previous.day > current.day) ? previous : current;
    }
  };
}

export function createBandReader(directory, id, cache, noSync, cooldownMs, request = transfer) {
  const pending = new Map();
  const completed = new Map();
  let queue = Promise.resolve();

  function refresh({ kind = 'sleep', date = dayAt(new Date(), timezone), force = false } = {}) {
    const action = kind.startsWith('measure:') && sensors.includes(kind.slice(8)) ? kind.slice(8)
      : historyKinds.includes(kind) ? 'history'
      : ({ sleep: 'daily', device_capabilities: 'daily', device_battery: 'battery',
           workout: 'workout', lorenz_rr: 'rr', live: 'live' })[kind];
    if (noSync || !action || (action === 'battery' && date !== dayAt(new Date(),timezone)))
      return { state: 'cache_only', timezone };
    const key = action + ':' + date;
    if (action === 'history' && pending.has('daily:' + date)) return pending.get('daily:' + date);
    if (pending.has(key)) return pending.get(key);
    if (!force && Date.now() - completed.get(key) < cooldownMs) return { state: 'cached', timezone };
    const task = queue.then(() => readBand(directory, id, cache, action, date, request))
      .then(result => {
        if (result.state === 'synced') {
          completed.set(key, Date.now());
          if (action === 'daily') completed.set('history:' + date, Date.now());
          result.refreshed_kind = kind;
        }
        return result;
      })
      .catch(error => {
        console.error('OpenBand Bluetooth:', error.code ?? error.name);
        return { state: 'bluetooth_error', timezone };
      })
      .finally(() => pending.delete(key));
    pending.set(key, task);
    queue = task;
    return task;
  }

  function info(result) {
    return {
      source: 'mac_bluetooth', sync_state: result.state,
      last_successful_sync: cache.progress('ble:' + id).synced_at || null,
      refreshed_day: result.refreshed_day ?? null,
      refreshed_kind: result.refreshed_kind ?? null,
      refreshed_kinds: result.refreshed_kinds ?? [],
      received_by_kind: result.received_by_kind ?? {},
      received_records: result.received_records ?? null,
      cache_policy: 'received_by_kind counts this transfer, including repeated records. Queries can include earlier cached data.',
      bluetooth_history_timestamp: 'five_minute_interval_start',
      next_step: ['synced', 'idle', 'measured', 'cached', 'cache_only'].includes(result.state) ? null :
        'Check Mac Bluetooth permissions, wear the OpenBand nearby and disconnect other clients.'
    };
  }
  return { refresh, info };
}

export function registerLiveTool(server, reader) {
  server.registerTool('measure_sensor', {
    description: 'Explicitly requested short Mac BLE measurement only. Choose oxygen, ECG, raw optical or motion frames, skin response or body composition. Do not start for history queries. ECG may require electrode contact. Experimental estimates are non-medical.',
    inputSchema: { sensor: z.enum(sensors) },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, async ({ sensor }) => {
    const result = await reader.refresh({ kind: 'measure:' + sensor });
    const available = result.state === 'measured';
    const content = { ...reader.info(result), sensor, timezone, received_at: result.received_at ?? null,
      timestamp_source: 'mac_reception', data_sources: available ? ['wearable'] : [],
      data_status: available ? 'available' : 'measurement_unavailable',
      samples: result.samples ?? [], records: result.records ?? [],
      frames: result.frames, format: result.format };
    return { content: [{ type: 'text', text: JSON.stringify(content) }], structuredContent: content };
  });
  server.registerTool('measure_heart_rate', {
    description: 'Start a short OpenBand reading via Mac Bluetooth. Times are Mac reception times.',
    inputSchema: {},
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true }
  }, async () => {
    const result = await reader.refresh({ kind: 'live' });
    const samples = result.samples ?? [];
    const content = {
      ...reader.info(result), samples, sample_count: samples.length,
      data_sources: samples.length ? ['wearable'] : [], timestamp_source: 'mac_reception',
      timezone, data_status: samples.length ? 'available' : 'measurement_unavailable'
    };
    return { content: [{ type: 'text', text: JSON.stringify(content) }], structuredContent: content };
  });
}
