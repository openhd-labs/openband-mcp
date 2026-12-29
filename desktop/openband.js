#!/usr/bin/env node
import { VERSION } from '../shared/updates.js';
import { desktopUpdates, manage } from './manage.js';
import { existsSync, readFileSync, mkdirSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { discover, fetchPage, parsePairing, sync } from './bridge.js';
import {
  clearRemoteConfig,
  createRemoteAdapter,
  createRemoteClient, registerMuse,
  loadRemoteConfig,
  maskToken,
  remoteConfigPath,
  resolveRemoteConfig,
  saveRemoteConfig
} from './remote.js';
import {
  buildCloudConfigUri,
  buildLanPairUri,
  formatCloudConfigOutput,
  formatLanPairOutput,
  generateLanPairing,
  renderQrSvg
} from './cloud-config.js';
import { formatOutput } from './format.js';
import {
  MEASURE_SENSORS,
  createBandReader,
  loadBand,
  measureSensor,
  registerLiveTool,
  withPhoneHistory
} from './bluetooth.js';
import { openCache } from '../shared/cache.js';
import { WEARABLE_KINDS, seedDemo, validDay } from '../shared/queries.js';
import { syncHealthMemory } from './memory-sync.js';
import { openHealthMemory } from '../shared/health-memory.js';
import {
  MEMORY_ALL_KEYS,
  MEMORY_EVENT_KEYS,
  MEMORY_KEYS,
  MEMORY_KINDS,
  MEMORY_MODES
} from '../shared/health-memory-core.js';
import { createCacheAdapter, createOpenBandMcpServer } from '../shared/mcp-tools.js';

const USAGE = `Usage:
  openband <command> [options]

Commands (Operations):
  version                             Print installed version
  install [--yes]                     Install official stable release in a managed directory
  update [--check | --target vX.Y.Z --yes | --rollback --yes]
  pair [--qr [--no-qr] [--qr-svg <file>] [--format text|json]]
                                      Pair with local OpenBand phone bridge over LAN (or generate QR for phone)
  sync                                Sync today’s Bluetooth heart rate or incremental phone data
  status                              Show current mode, sync state, and data source status
  doctor                              Run mode-aware diagnostics (local SQLite/pairing or remote API)
  mcp                                 Start local stdio MCP (adds live measurement for Bluetooth)
  measure <sensor>                    Run short Mac Bluetooth live measurement (${MEASURE_SENSORS.join('|')})
  memory <subcommand>                 Manage Health Memory (status|mode|context|profile|log|query)
  memory-sync [--apply]               Preview or run optional two-way non-sensitive memory sync
  remote register-muse --url <url>    Register Meta Muse OAuth (prints a secret to this terminal)
  remote set --url <url> [--token t]  Save remote openband-server URL & read token
  remote status                       Show active remote configuration (token masked)
  remote clear                        Remove saved remote configuration
  cloud-config --url <url> --token <t> [--token-stdin] [--qr|--no-qr] [--qr-svg <file>] [--format text|json]
                                      Generate OpenBand APP Cloud Sync URI & QR (uses OPENBAND_INGEST_TOKEN)

Commands (Data Queries):
  brief     [--date YYYY-MM-DD] [--days 30] [--all-bridges]
  compare   --event <key> [--days 30] [--date YYYY-MM-DD] [--all-bridges] [--include-sensitive]
  summary   [--date YYYY-MM-DD]
  personal-baseline [--date YYYY-MM-DD] [--days 30] [--all-bridges]
  baseline  [--date YYYY-MM-DD] [--days 30] [--all-bridges]
  sleep     [--date YYYY-MM-DD] [--days 30] [--all-bridges]
  trend     [--date YYYY-MM-DD | --end-date YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD] [--days 7] [--all-bridges]
  hr        [--days 7 | --from YYYY-MM-DD --to YYYY-MM-DD | --date YYYY-MM-DD --samples [--start-time T] [--end-time T] [--summary-only]]
  workouts  [--date YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD] [--days 14] [--minutes] [--max-hr 190]
  records   --kind <kind> [--date YYYY-MM-DD] [--offset 0] [--limit 48] [--start-time T] [--end-time T] [--summary-only]
  catalog   [--date YYYY-MM-DD]
  export    [--from YYYY-MM-DD --to YYYY-MM-DD | --date YYYY-MM-DD] [--days 7] [--format json|csv|obsidian] [--all-bridges]

Health Memory Subcommands:
  memory status
  memory mode <manual|assisted|automatic|paused> [--confirm]
  memory context [--date YYYY-MM-DD] [--days 3] [--include-sensitive]
  memory profile [--date YYYY-MM-DD] [--include-sensitive]
  memory log --type event|checkin|profile --key <k> --value <v> [--date YYYY-MM-DD] [--time HH:MM] [--confirm]
  memory query [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--kind profile|event|checkin] [--key <k>] [--include-sensitive] [--include-revisions] [--limit 50] [--offset 0]

Global Options:
  --demo                        Use 30-day in-memory synthetic demo data
  --local                       Force local Bluetooth or LAN mode (ignore remote config)
  --phone                       Select local phone Bridge instead of Mac Bluetooth
  --no-sync, --offline          Skip device sync and read local SQLite cache only
  --url <url>                   Remote openband-server URL (overrides OPENBAND_URL)
  --token <token>               Remote read token (overrides OPENBAND_TOKEN)
  --format <fmt>                Output format: json|markdown (export also supports csv|obsidian)
  --json, --markdown            Output format shorthand flags
  --timeout <ms>                Remote HTTP timeout in ms (default: 10000)
  -h, --help                    Show this help`;

const DEFAULT_SYNC_COOLDOWN_MS = 60_000;

const directory = process.env.OPENBAND_DATA_DIR ?? join(homedir(), '.openband');
const pairingPath = join(directory, 'pairing.json');

function parseCliArgs(argv) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      apply: { type: 'boolean', default: false },
      yes: {type:'boolean'}, check: {type:'boolean'}, rollback: {type:'boolean'}, target:{type:'string'},
      demo: { type: 'boolean', default: false },
      phone: { type: 'boolean', default: false },
      local: { type: 'boolean', default: false },
      'no-sync': { type: 'boolean', default: false },
      offline: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      url: { type: 'string' },
      token: { type: 'string' },
      'token-stdin': { type: 'boolean', default: false },
      qr: { type: 'boolean' },
      'no-qr': { type: 'boolean', default: false },
      'qr-svg': { type: 'string' },
      date: { type: 'string' },
      'start-date': { type: 'string' },
      'end-date': { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      days: { type: 'string' },
      'baseline-days': { type: 'string' },
      'all-bridges': { type: 'boolean', default: false },
      event: { type: 'string' },
      type: { type: 'string' },
      key: { type: 'string' },
      value: { type: 'string' },
      time: { type: 'string' },
      confirm: { type: 'boolean', default: false },
      confirmed: { type: 'boolean', default: false },
      'include-sensitive': { type: 'boolean', default: false },
      'include-revisions': { type: 'boolean', default: false },
      kind: { type: 'string' },
      samples: { type: 'boolean', default: false },
      minutes: { type: 'boolean', default: false },
      'include-minutes': { type: 'boolean', default: false },
      'max-hr': { type: 'string' },
      'start-time': { type: 'string' },
      'end-time': { type: 'string' },
      'summary-only': { type: 'boolean', default: false },
      offset: { type: 'string' },
      limit: { type: 'string' },
      format: { type: 'string' },
      json: { type: 'boolean', default: false },
      markdown: { type: 'boolean', default: false },
      timeout: { type: 'string' }
    }
  });
}

function resolveFormat(values, command) {
  if (values.json && values.markdown) {
    throw new Error('Cannot combine --json and --markdown.');
  }
  if (command === 'cloud-config' || command === 'pair') {
    if (values.markdown) {
      throw new Error(`Invalid --markdown for "openband ${command}". Expected --format text or --format json.`);
    }
    const format = values.format ?? (values.json ? 'json' : 'text');
    if (!['text', 'json'].includes(format)) {
      throw new Error(`Invalid --format "${format}". Expected one of: text, json.`);
    }
    return format;
  }
  const format = values.format ?? (values.markdown ? 'markdown' : 'json');
  const allowed = command === 'export'
    ? ['json', 'csv', 'obsidian', 'markdown']
    : ['json', 'markdown'];
  if (!allowed.includes(format)) {
    throw new Error(`Invalid --format "${format}". Expected one of: ${allowed.join(', ')}.`);
  }
  return format;
}

function parseOptionalInt(raw, name, { min, max }) {
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`Invalid --${name} "${raw}". Expected an integer.`);
  }
  const value = Number.parseInt(raw, 10);
  if (value < min || value > max) {
    throw new Error(`--${name} must be between ${min} and ${max}.`);
  }
  return value;
}

function parseOptionalDate(raw, name = 'date') {
  if (raw === undefined) return undefined;
  if (!validDay(raw)) {
    throw new Error(`Invalid --${name} "${raw}". Expected YYYY-MM-DD.`);
  }
  return raw;
}

function localToday() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function inclusiveDaysBetween(fromDay, toDay) {
  const [fy, fm, fd] = fromDay.split('-').map(Number);
  const [ty, tm, td] = toDay.split('-').map(Number);
  const diffMs = Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd);
  return Math.round(diffMs / 86_400_000) + 1;
}

function resolveDateRange(values, defaultDays) {
  const explicitDays = parseOptionalInt(values.days ?? values['baseline-days'], 'days', { min: 1, max: 90 });
  const from = parseOptionalDate(values.from, 'from');
  const to = parseOptionalDate(values.to, 'to');
  const fallbackEnd = parseOptionalDate(values.date ?? values['end-date']);

  if (from || to) {
    const endDate = to ?? fallbackEnd ?? localToday();
    if (from) {
      const span = inclusiveDaysBetween(from, endDate);
      if (span < 1) {
        throw new Error(`Invalid date range: --from (${from}) must be on or before --to (${endDate}).`);
      }
      if (span > 90) {
        throw new Error(`Date range ${from}..${endDate} spans ${span} days (maximum 90).`);
      }
      return { end_date: endDate, days: span };
    }
    return { end_date: endDate, days: explicitDays ?? defaultDays };
  }

  return { end_date: fallbackEnd, days: explicitDays ?? defaultDays };
}

function resolveSyncCooldownMs() {
  const raw = process.env.OPENBAND_SYNC_COOLDOWN_MS;
  if (raw === undefined || raw === '') return DEFAULT_SYNC_COOLDOWN_MS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SYNC_COOLDOWN_MS;
  return parsed;
}

function dedupeQualityFlags(flags) {
  const seen = new Set();
  const result = [];
  for (const flag of flags) {
    if (!flag || typeof flag !== 'object') continue;
    const key = `${flag.code ?? ''}:${flag.message ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(flag);
  }
  return result;
}

function summarizeCatalogCoverage(catalog) {
  const dims = Array.isArray(catalog?.dimensions) ? catalog.dimensions : [];
  const available = dims.filter(d => (d.total_days ?? 0) > 0 || (d.records ?? 0) > 0 || d.latest_available_day);
  let earliest = null;
  let latest = null;
  for (const d of available) {
    const e = d.date_range?.earliest ?? d.latest_available_day ?? null;
    const l = d.date_range?.latest ?? d.latest_available_day ?? null;
    if (e && (!earliest || e < earliest)) earliest = e;
    if (l && (!latest || l > latest)) latest = l;
  }
  return {
    total_dimensions: dims.length,
    available_dimensions: available.length,
    earliest_date: earliest,
    latest_date: latest,
    dimensions_with_data: available.map(d => ({
      kind: d.kind,
      total_days: d.total_days ?? 0,
      latest_available_day: d.latest_available_day ?? null
    }))
  };
}

function loadPairing() {
  try {
    const { id, secret } = JSON.parse(readFileSync(pairingPath, 'utf8'));
    return parsePairing(id + '.' + secret);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function promptSecret(promptText) {
  if (process.stdin.isTTY) {
    const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const rl = createInterface({ input: process.stdin, output: sink, terminal: true, historySize: 0 });
    process.stderr.write(promptText);
    try {
      return await rl.question('');
    } finally {
      rl.close();
      process.stderr.write('\n');
    }
  }
  return readFileSync(0, 'utf8');
}

function savePairing(pairing) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const temporaryPath = pairingPath + '.' + randomUUID();
  writeFileSync(temporaryPath, JSON.stringify(pairing), { mode: 0o600, flag: 'wx' });
  renameSync(temporaryPath, pairingPath);
}

async function pair() {
  const code = await promptSecret('Paste pairing code from OpenBand phone app and press Enter (hidden): ');
  const pairing = parsePairing(code);
  await fetchPage(pairing, await discover(pairing.id), 0);
  savePairing(pairing);
  console.log('Paired with OpenBand Bridge.');
}

function writeQrSvgFile(svgPath, uri) {
  const target = svgPath.trim();
  if (!target) throw new Error('Invalid --qr-svg path.');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const tempPath = `${target}.${randomUUID()}`;
  writeFileSync(tempPath, renderQrSvg(uri), { mode: 0o600, flag: 'wx' });
  renameSync(tempPath, target);
  return target;
}

function pairQr(values, format) {
  const pairing = parsePairing((() => {
    const generated = generateLanPairing();
    return `${generated.id}.${generated.secret}`;
  })());
  savePairing(pairing);
  const qrSvgPath = values['qr-svg']
    ? writeQrSvgFile(values['qr-svg'], buildLanPairUri({ id: pairing.id, secret: pairing.secret }))
    : null;
  const showQr = format === 'json' ? false : (values['no-qr'] ? false : (values.qr === true || !qrSvgPath));
  console.log(formatLanPairOutput({
    id: pairing.id,
    secret: pairing.secret,
    pairingPath,
    format,
    qr: showQr,
    qrSvgPath
  }));
}

async function handleRemoteCommand(subcommand, values, format) {
  if (!subcommand || subcommand === 'status') {
    const resolved = resolveRemoteConfig(directory, { url: values.url, token: values.token });
    const payload = resolved
      ? {
          configured: true,
          url: resolved.url,
          url_source: resolved.urlSource,
          token_configured: Boolean(resolved.token),
          token_preview: maskToken(resolved.token),
          token_source: resolved.tokenSource,
          config_path: remoteConfigPath(directory)
        }
      : {
          configured: false,
          url: null,
          token_configured: false,
          config_path: remoteConfigPath(directory),
          next_step: 'Run "openband remote set --url https://<domain> --token <READ_TOKEN>" or set OPENBAND_URL and OPENBAND_TOKEN.'
        };
    console.log(formatOutput('status', payload, format));
    return;
  }

  if (subcommand === 'set') {
    const url = values.url ?? process.env.OPENBAND_URL;
    if (!url) {
      throw new Error('Missing --url. Example: openband remote set --url https://openband.example.org --token <READ_TOKEN>');
    }
    let token = values.token ?? process.env.OPENBAND_TOKEN ?? process.env.OPENBAND_READ_TOKEN;
    if (!token) {
      token = (await promptSecret('Paste OPENBAND_READ_TOKEN and press Enter (hidden): ')).trim();
    }
    const saved = saveRemoteConfig(directory, { url, token });
    const payload = {
      ok: true,
      url: saved.url,
      token_preview: maskToken(saved.token),
      config_path: remoteConfigPath(directory)
    };
    console.log(formatOutput('status', payload, format));
    return;
  }

  if (subcommand === 'clear') {
    const removed = clearRemoteConfig(directory);
    const payload = {
      ok: true,
      removed,
      config_path: remoteConfigPath(directory)
    };
    console.log(formatOutput('status', payload, format));
    return;
  }

  throw new Error(`Unknown remote subcommand "${subcommand}". Use: openband remote <set|status|clear>`);
}

function createLocalContext({ demo, phone, noSync = false, cooldownMs = resolveSyncCooldownMs() }) {
  const pairing = demo ? null : loadPairing();
  const band = demo || phone ? null : loadBand(directory);
  const bridge = band ? 'ble:' + band : demo ? 'demo' : (pairing?.id ?? '');
  const cache = openCache(demo ? null : directory);
  if (demo) seedDemo(cache, new Date());

  if (band) {
    const reader = createBandReader(directory, band, cache, noSync, cooldownMs);
    const adapter = createCacheAdapter({
      cache: withPhoneHistory(cache, bridge, pairing?.id),
      bridge, refresh: reader.refresh, meta: reader.info
    });
    return {
      mode: 'local', bridge, pairing, cache, cooldownMs, noSync, adapter, reader,
      refreshOnce: reader.refresh, info: reader.info, close: () => cache.close()
    };
  }

  let activePairing = pairing;
  let activeBridge = bridge;
  let lastVerifiedAddress;
  let lastAttemptAt = 0;
  let lastSyncResult = null;

  function reloadPairing() {
    if (demo) return activePairing;
    let fresh = null;
    try {
      fresh = loadPairing();
    } catch {
      fresh = null;
    }
    const changed = fresh?.id !== activePairing?.id || fresh?.secret !== activePairing?.secret;
    if (changed) {
      activePairing = fresh;
      activeBridge = fresh?.id ?? '';
      lastVerifiedAddress = undefined;
      lastAttemptAt = 0;
      lastSyncResult = null;
    }
    return activePairing;
  }

  function hasCachedData() {
    const currentBridge = activeBridge;
    const progress = cache.progress(currentBridge);
    if (progress?.synced_at || (progress?.cursor ?? 0) > 0) return true;
    if (typeof cache.latestAny === 'function' && cache.latestAny(currentBridge)) return true;
    return false;
  }

  async function refresh({ force = false } = {}) {
    if (demo) return { state: 'demo' };
    const currentPairing = reloadPairing();
    if (!currentPairing) return { state: 'unpaired' };
    if (!force && noSync) {
      return { state: hasCachedData() ? 'cached' : 'offline' };
    }
    if (!force && cooldownMs > 0 && lastAttemptAt > 0 && (Date.now() - lastAttemptAt) < cooldownMs) {
      return hasCachedData() ? { state: 'cached' } : (lastSyncResult ?? { state: 'unreachable' });
    }
    try {
      const result = await sync(cache, currentPairing, { address: lastVerifiedAddress });
      lastVerifiedAddress = result.address;
      lastAttemptAt = Date.now();
      lastSyncResult = result;
      return result;
    } catch {
      lastVerifiedAddress = undefined;
      lastAttemptAt = Date.now();
      lastSyncResult = { state: 'unreachable' };
      return lastSyncResult;
    }
  }

  let inFlight;
  function refreshOnce(options) {
    if (options?.force) {
      return refresh({ force: true });
    }
    inFlight ??= refresh().finally(() => { inFlight = undefined; });
    return inFlight;
  }

  function info(result) {
    reloadPairing();
    const progress = cache.progress(activeBridge);
    return {
      source: demo ? 'synthetic_demo' : 'phone_bridge',
      sync_state: result.state,
      last_successful_sync: demo ? null : progress.synced_at || null,
      next_step: result.state === 'unpaired'
        ? 'Open the phone app and run openband pair, or configure remote mode via OPENBAND_URL and OPENBAND_TOKEN.'
        : result.state === 'unreachable'
          ? 'Open OpenBand on the paired phone and check the local Wi-Fi connection.'
          : null
    };
  }

  const adapter = createCacheAdapter({
    cache,
    resolveBridge: () => {
      reloadPairing();
      return activeBridge;
    },
    refresh: () => refreshOnce(),
    meta: (syncResult) => info(syncResult)
  });

  return {
    mode: demo ? 'demo' : 'local',
    get bridge() {
      reloadPairing();
      return activeBridge;
    },
    get pairing() {
      return reloadPairing();
    },
    cache,
    cooldownMs,
    noSync,
    adapter,
    refreshOnce,
    info,
    close: () => cache.close()
  };
}

async function runDoctorRemote(remoteConfig, client, adapter, values, format) {
  const date = parseOptionalDate(values.date ?? values['end-date']);
  const checks = [];
  let healthz = null;
  let status = null;
  let catalog = null;
  let qualityFlags = [];

  try {
    healthz = await client.healthz();
    checks.push({ name: 'remote_healthz', status: 'ok', detail: `HTTP OK (${remoteConfig.url}/healthz)` });
  } catch (error) {
    checks.push({ name: 'remote_healthz', status: 'error', detail: error.message });
  }

  try {
    status = await client.status();
    checks.push({
      name: 'remote_status',
      status: 'ok',
      detail: `Authenticated (${status.total_records ?? status.records ?? 'ok'} records, sync=${status.sync_state ?? 'ok'})`
    });
  } catch (error) {
    checks.push({ name: 'remote_status', status: 'error', detail: error.message });
  }

  try {
    catalog = await adapter.getWearableDataCatalog({ date });
    const cov = summarizeCatalogCoverage(catalog);
    checks.push({
      name: 'catalog_coverage',
      status: cov.available_dimensions > 0 ? 'ok' : 'warn',
      detail: `${cov.available_dimensions}/${cov.total_dimensions} dimensions (${cov.earliest_date ?? 'none'} ~ ${cov.latest_date ?? 'none'})`
    });
    if (cov.latest_date) {
      try {
        const sleep = await adapter.getSleepSummary({ date: date ?? cov.latest_date });
        qualityFlags = dedupeQualityFlags(sleep.quality_flags ?? []);
      } catch {
        // Ignore optional sleep quality check errors in doctor.
      }
    }
  } catch (error) {
    checks.push({ name: 'catalog_coverage', status: 'error', detail: error.message });
  }

  if (qualityFlags.length) {
    checks.push({
      name: 'data_quality',
      status: 'warn',
      detail: `${qualityFlags.length} quality flag(s): ${qualityFlags.map(f => f.code).join(', ')}`
    });
  }

  const payload = {
    mode: 'remote',
    ok: checks.every(c => c.status !== 'error'),
    remote_url: remoteConfig.url,
    healthz,
    status,
    catalog_coverage: catalog ? summarizeCatalogCoverage(catalog) : null,
    quality_flags: qualityFlags,
    checks
  };
  console.log(formatOutput('doctor', payload, format));
}

async function runDoctorLocal(ctx, values, format) {
  const date = parseOptionalDate(values.date ?? values['end-date']);
  const checks = [];
  const sqlitePath = ctx.mode === 'demo' ? ':memory:' : join(directory, 'cache.sqlite');
  const sqliteExists = ctx.mode === 'demo' ? true : existsSync(sqlitePath);
  const sqliteSize = ctx.mode === 'demo' ? null : (sqliteExists ? statSync(sqlitePath).size : 0);

  checks.push({
    name: 'sqlite_cache',
    status: sqliteExists ? 'ok' : 'warn',
    detail: ctx.mode === 'demo'
      ? 'In-memory synthetic demo cache'
      : `${sqlitePath} (${sqliteSize} bytes)`
  });

  if (ctx.mode !== 'demo') {
    checks.push(ctx.reader ? { name: 'bluetooth', status: 'ok', detail: 'OpenBand configured' } : {
      name: 'pairing',
      status: ctx.pairing ? 'ok' : 'warn',
      detail: ctx.pairing ? `Paired with bridge ${ctx.pairing.id}` : 'Not paired (run "openband pair" or configure remote mode)'
    });
  }

  const progress = ctx.cache.progress(ctx.bridge);
  const syncState = ctx.mode === 'demo'
    ? 'demo'
    : (ctx.reader || ctx.pairing ? (progress.synced_at ? 'cached' : 'idle') : 'unpaired');

  checks.push({
    name: 'last_sync',
    status: ctx.mode === 'demo' || progress.synced_at ? 'ok' : 'warn',
    detail: ctx.mode === 'demo'
      ? 'Synthetic demo mode (no LAN sync required)'
      : (progress.synced_at ? `Last synced at ${progress.synced_at} (cursor=${progress.cursor})` : 'No completed sync recorded yet')
  });

  const catalog = await ctx.adapter.getWearableDataCatalog({ date });
  const cov = summarizeCatalogCoverage(catalog);
  checks.push({
    name: 'catalog_coverage',
    status: cov.available_dimensions > 0 ? 'ok' : 'warn',
    detail: `${cov.available_dimensions}/${cov.total_dimensions} dimensions (${cov.earliest_date ?? 'none'} ~ ${cov.latest_date ?? 'none'})`
  });

  let qualityFlags = [];
  if (cov.latest_date) {
    try {
      const targetDay = date ?? cov.latest_date;
      const [sleep, baseline] = await Promise.all([
        ctx.adapter.getSleepSummary({ date: targetDay }),
        ctx.adapter.getRecoveryBaseline({ date: targetDay })
      ]);
      qualityFlags = dedupeQualityFlags([
        ...(sleep.quality_flags ?? []),
        ...(baseline.quality_flags ?? [])
      ]);
    } catch {
      // Ignore optional quality inspection errors.
    }
  }

  if (qualityFlags.length) {
    checks.push({
      name: 'data_quality',
      status: 'warn',
      detail: `${qualityFlags.length} quality flag(s): ${qualityFlags.map(f => f.code).join(', ')}`
    });
  } else {
    checks.push({
      name: 'data_quality',
      status: 'ok',
      detail: 'No quality flags detected on latest day'
    });
  }

  const payload = {
    mode: ctx.mode,
    ok: checks.every(c => c.status !== 'error'),
    sqlite: {
      path: sqlitePath,
      exists: sqliteExists,
      size_bytes: sqliteSize
    },
    pairing: {
      configured: Boolean(ctx.pairing),
      path: pairingPath,
      bridge_id: ctx.pairing?.id ?? (ctx.mode === 'demo' ? 'demo' : null)
    },
    sync: {
      sync_state: syncState,
      last_successful_sync: ctx.mode === 'demo' ? null : (progress.synced_at || null),
      cursor: progress.cursor ?? 0,
      cooldown_ms: ctx.cooldownMs,
      no_sync: ctx.noSync
    },
    catalog_coverage: cov,
    quality_flags: qualityFlags,
    checks
  };
  console.log(formatOutput('doctor', payload, format));
}

function parseMemoryValue(raw) {
  if (raw === undefined) {
    throw new Error('Missing --value for "openband memory log".');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('--value must be a non-empty string or number.');
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return trimmed;
}

function parseOptionalTime(raw) {
  if (raw === undefined) return undefined;
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(raw)) {
    throw new Error(`Invalid --time "${raw}". Expected 24-hour HH:MM.`);
  }
  return raw;
}

async function handleMemoryCommand(positionals, values, format, remoteConfig, timeoutMs) {
  if (values.demo) {
    throw new Error('The --demo flag does not apply to "openband memory".');
  }
  const [, subcommand, modeArg] = positionals;
  const validSubcommands = ['status', 'mode', 'context', 'profile', 'log', 'query'];
  if (!subcommand || !validSubcommands.includes(subcommand)) {
    throw new Error(
      `Unknown or missing memory subcommand${subcommand ? ` "${subcommand}"` : ''}. Use: openband memory <${validSubcommands.join('|')}>`
    );
  }
  if (subcommand === 'mode') {
    if (positionals.length !== 3) {
      throw new Error(`Usage: openband memory mode <${MEMORY_MODES.join('|')}> [--confirm]`);
    }
    if (!MEMORY_MODES.includes(modeArg)) {
      throw new Error(`Invalid memory mode "${modeArg}". Expected one of: ${MEMORY_MODES.join(', ')}.`);
    }
  } else if (positionals.length !== 2) {
    throw new Error(`Unexpected arguments for "openband memory ${subcommand}". Run "openband --help" for usage.`);
  }

  const confirmed = Boolean(values.confirm || values.confirmed);
  const includeSensitive = Boolean(values['include-sensitive']);
  const includeRevisions = Boolean(values['include-revisions']);

  if (remoteConfig) {
    const client = createRemoteClient({
      url: remoteConfig.url,
      token: remoteConfig.token,
      timeoutMs
    });

    if (subcommand === 'status') {
      const data = await client.memoryStatus();
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'mode') {
      const data = await client.memorySettings({ mode: modeArg, confirmed });
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'context') {
      const date = parseOptionalDate(values.date ?? values['end-date']);
      const days = parseOptionalInt(values.days, 'days', { min: 1, max: 90 }) ?? 3;
      const data = await client.memoryContext({ date, days, include_sensitive: includeSensitive });
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'profile') {
      const date = parseOptionalDate(values.date ?? values['end-date']);
      const data = await client.memoryProfile({ date, include_sensitive: includeSensitive });
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'log') {
      const type = values.type ?? values.kind;
      if (!type || !MEMORY_KINDS.includes(type)) {
        throw new Error(`Invalid or missing --type for "openband memory log". Expected one of: ${MEMORY_KINDS.join(', ')}.`);
      }
      const key = values.key;
      if (!key || !MEMORY_KEYS[type].includes(key)) {
        throw new Error(`Invalid or missing --key "${key ?? ''}" for type "${type}". Valid keys: ${MEMORY_KEYS[type].join(', ')}.`);
      }
      const value = parseMemoryValue(values.value);
      const day = parseOptionalDate(values.date);
      const time = parseOptionalTime(values.time);
      if (type === 'profile' && time !== undefined) {
        throw new Error('--time is only supported for --type event or checkin (not profile).');
      }
      const entry = {
        key,
        value,
        ...(day ? { day } : {}),
        ...(time ? { time } : {})
      };
      const data = await client.memoryLog({ kind: type, entries: [entry], confirmed });
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'query') {
      const startDate = parseOptionalDate(values.from ?? values['start-date'], 'from');
      const endDate = parseOptionalDate(values.to ?? values['end-date'] ?? values.date, 'to');
      const kind = values.kind ?? values.type;
      if (kind !== undefined && !MEMORY_KINDS.includes(kind)) {
        throw new Error(`Invalid --kind "${kind}". Expected one of: ${MEMORY_KINDS.join(', ')}.`);
      }
      const key = values.key;
      if (key !== undefined && !MEMORY_ALL_KEYS.includes(key)) {
        throw new Error(`Invalid --key "${key}". Valid keys: ${MEMORY_ALL_KEYS.join(', ')}.`);
      }
      const limit = parseOptionalInt(values.limit, 'limit', { min: 1, max: 100 }) ?? 50;
      const offset = parseOptionalInt(values.offset, 'offset', { min: 0, max: 100_000 }) ?? 0;
      const data = await client.memoryQuery({
        start_date: startDate,
        end_date: endDate,
        kind,
        key,
        include_sensitive: includeSensitive,
        include_revisions: includeRevisions,
        limit,
        offset
      });
      console.log(formatOutput('memory', data, format));
      return;
    }
  }

  // Local mode: operate directly on openHealthMemory(directory)
  const memory = openHealthMemory(directory);
  try {
    if (subcommand === 'status') {
      const data = memory.statusInfo();
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'mode') {
      const data = memory.configure(modeArg, confirmed);
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'context') {
      const date = parseOptionalDate(values.date ?? values['end-date']);
      const days = parseOptionalInt(values.days, 'days', { min: 1, max: 90 }) ?? 3;
      const data = memory.context({
        ...(date ? { date } : {}),
        days,
        include_sensitive: includeSensitive
      });
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'profile') {
      const date = parseOptionalDate(values.date ?? values['end-date']) ?? memory.statusInfo().local_today;
      const data = {
        mode: memory.mode(),
        date,
        profile: memory.profile(date, includeSensitive)
      };
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'log') {
      const type = values.type ?? values.kind;
      if (!type || !MEMORY_KINDS.includes(type)) {
        throw new Error(`Invalid or missing --type for "openband memory log". Expected one of: ${MEMORY_KINDS.join(', ')}.`);
      }
      const key = values.key;
      if (!key || !MEMORY_KEYS[type].includes(key)) {
        throw new Error(`Invalid or missing --key "${key ?? ''}" for type "${type}". Valid keys: ${MEMORY_KEYS[type].join(', ')}.`);
      }
      const value = parseMemoryValue(values.value);
      const day = parseOptionalDate(values.date);
      const time = parseOptionalTime(values.time);
      if (type === 'profile' && time !== undefined) {
        throw new Error('--time is only supported for --type event or checkin (not profile).');
      }
      const entry = {
        key,
        value,
        ...(day ? { day } : {}),
        ...(time ? { time } : {})
      };
      const data = memory.save(type, { entries: [entry], confirmed });
      console.log(formatOutput('memory', data, format));
      return;
    }

    if (subcommand === 'query') {
      const startDate = parseOptionalDate(values.from ?? values['start-date'], 'from');
      const endDate = parseOptionalDate(values.to ?? values['end-date'] ?? values.date, 'to');
      const kind = values.kind ?? values.type;
      if (kind !== undefined && !MEMORY_KINDS.includes(kind)) {
        throw new Error(`Invalid --kind "${kind}". Expected one of: ${MEMORY_KINDS.join(', ')}.`);
      }
      const key = values.key;
      if (key !== undefined && !MEMORY_ALL_KEYS.includes(key)) {
        throw new Error(`Invalid --key "${key}". Valid keys: ${MEMORY_ALL_KEYS.join(', ')}.`);
      }
      const limit = parseOptionalInt(values.limit, 'limit', { min: 1, max: 100 }) ?? 50;
      const offset = parseOptionalInt(values.offset, 'offset', { min: 0, max: 100_000 }) ?? 0;
      const data = memory.query({
        ...(startDate ? { start_date: startDate } : {}),
        ...(endDate ? { end_date: endDate } : {}),
        ...(kind ? { kind } : {}),
        ...(key ? { key } : {}),
        include_sensitive: includeSensitive,
        include_revisions: includeRevisions,
        limit,
        offset
      });
      console.log(formatOutput('memory', data, format));
      return;
    }
  } finally {
    memory.close();
  }
}

async function handleMeasureCommand(positionals, values, format, remoteConfig, noSync) {
  const [, sensor] = positionals;
  if (positionals.length !== 2 || !sensor || !MEASURE_SENSORS.includes(sensor)) {
    throw new Error(
      `Usage: openband measure <${MEASURE_SENSORS.join('|')}>`
    );
  }
  if (values.demo) {
    throw new Error('"openband measure" requires a real Mac Bluetooth band and does not support --demo.');
  }
  if (noSync) {
    throw new Error('"openband measure" performs a live Mac Bluetooth reading and cannot run with --offline or --no-sync.');
  }
  if (values.phone) {
    throw new Error('"openband measure" only supports local Mac Bluetooth mode (do not pass --phone).');
  }
  if (remoteConfig) {
    throw new Error(
      '"openband measure" is only available in local Mac Bluetooth mode. Pass --local (with ~/.openband/band.uuid configured) to measure directly from this Mac.'
    );
  }

  const ctx = createLocalContext({ demo: false, phone: false, noSync: false });
  try {
    if (!ctx.reader) {
      throw new Error(
        `No Mac Bluetooth band configured at ${join(directory, 'band.uuid')}. Configure your OpenBand UUID in band.uuid first (see INSTALL.md).`
      );
    }
    const result = await measureSensor(ctx.reader, sensor);
    console.log(formatOutput('measure', result, format));
    if (result.data_status !== 'available') {
      process.exitCode = 1;
    }
  } finally {
    ctx.close();
  }
}

function handleCloudConfigCommand(positionals, values, format) {
  if (values.demo) {
    throw new Error('The --demo flag does not apply to "openband cloud-config".');
  }
  if (positionals.length !== 1) {
    throw new Error('Unexpected arguments for "openband cloud-config". Run "openband --help" for usage.');
  }
  if (values.token !== undefined && values['token-stdin']) {
    throw new Error('Cannot combine --token and --token-stdin.');
  }
  if (values.qr === true && values['no-qr']) {
    throw new Error('Cannot combine --qr and --no-qr.');
  }

  const url = values.url ?? process.env.OPENBAND_URL;
  if (!url || !url.trim()) {
    throw new Error(
      'Missing --url. Pass --url https://<domain> or set OPENBAND_URL.'
    );
  }

  let token;
  if (values['token-stdin']) {
    token = readFileSync(0, 'utf8').trim();
  } else {
    token = values.token ?? process.env.OPENBAND_INGEST_TOKEN;
  }
  if (!token || !token.trim()) {
    throw new Error(
      'Missing ingest token. Pass --token <OPENBAND_INGEST_TOKEN>, pipe via --token-stdin, or set OPENBAND_INGEST_TOKEN.'
    );
  }

  const cleanToken = token.trim();
  let savedReadToken = null;
  try {
    savedReadToken = loadRemoteConfig(directory)?.token ?? null;
  } catch {
    // Ignore unreadable remote.json when checking for read-token reuse.
  }
  const envReadToken = process.env.OPENBAND_READ_TOKEN?.trim() || null;
  if ((envReadToken && cleanToken === envReadToken) || (savedReadToken && cleanToken === savedReadToken)) {
    process.stderr.write(
      'OpenBand warning: Provided token matches a configured read token (OPENBAND_READ_TOKEN). Android cloud sync requires OPENBAND_INGEST_TOKEN (write token).\n'
    );
  }

  const qrSvgPath = values['qr-svg']
    ? writeQrSvgFile(values['qr-svg'], buildCloudConfigUri({ url, token: cleanToken }))
    : null;

  const showQr = format === 'json'
    ? false
    : (values['no-qr'] ? false : (values.qr === true ? true : (!qrSvgPath && Boolean(process.stdout.isTTY))));

  console.log(formatCloudConfigOutput({ url, token: cleanToken, format, qr: showQr, qrSvgPath }));
}

async function main() {
  const { positionals, values } = parseCliArgs(process.argv.slice(2));
  const [command, subcommand] = positionals;

  if (values.help || !command) {
    console.log(USAGE);
    return;
  }

  const format = resolveFormat(values, command);
  const timeoutMs = parseOptionalInt(values.timeout, 'timeout', { min: 500, max: 120_000 }) ?? 10_000;
  const noSync = Boolean(values['no-sync'] || values.offline);

  if (command === 'version') { console.log(VERSION); return; }
  if (command === 'install' || command === 'update') {
    if (positionals.length !== 1 || values.demo || (values.rollback && command !== 'update'))
      throw new Error('Invalid managed installation options.');
    console.log(JSON.stringify(await manage(command,values)));
    return;
  }
  const updates = desktopUpdates(directory, noSync || values.demo,
    process.env.OPENBAND_UPDATE_CHECK === 'true');
  if (command === 'memory-sync') {
    if (noSync || values.demo || values.phone || values.local || values.url || values.token || positionals.length !== 1)
      throw new Error('Use memory-sync [--apply] with dedicated memory settings only.');
    const result = await syncHealthMemory(directory,{apply:values.apply,timeout:timeoutMs});
    console.log(JSON.stringify(result));
    if (result.conflicts.length) process.exitCode=1;
    return;
  }
  if (values.apply) throw new Error('--apply is only available with memory-sync.');

  if (command === 'remote') {
    if (values.demo) throw new Error('The --demo flag does not apply to "openband remote".');
    if (subcommand === 'register-muse') {
      if (noSync || values.token || positionals.length !== 2) throw new Error('Use remote register-muse --url <origin> without tokens or offline flags.');
      const client = await registerMuse(values.url, timeoutMs);
      console.log(values.json || values.format === 'json' ? JSON.stringify(client) : [
        'Endpoint: ' + client.endpoint, 'Client ID: ' + client.client_id, 'Client Secret: ' + client.client_secret,
        'Token authentication: ' + client.token_endpoint_auth_method, 'Scope: ' + client.scope
      ].join('\n'));
      return;
    }
    await handleRemoteCommand(subcommand, values, format);
    return;
  }

  if (command === 'cloud-config') {
    handleCloudConfigCommand(positionals, values, format);
    return;
  }

  const remoteConfig = (!values.demo && !values.local && !values.phone)
    ? resolveRemoteConfig(directory, { url: values.url, token: values.token })
    : null;

  if (command === 'memory') {
    await handleMemoryCommand(positionals, values, format, remoteConfig, timeoutMs);
    return;
  }

  if (command === 'measure') {
    await handleMeasureCommand(positionals, values, format, remoteConfig, noSync);
    return;
  }

  if (positionals.length !== 1) {
    throw new Error(`Unexpected arguments for "${command}". Run "openband --help" for usage.`);
  }

  if (command === 'pair') {
    if (values.demo) throw new Error('The demo does not need pairing.');
    if (values.qr === true || values['no-qr'] || values['qr-svg']) {
      pairQr(values, format);
      return;
    }
    await pair();
    return;
  }

  const supportedCommands = [
    'mcp', 'sync', 'status', 'doctor',
    'brief', 'compare', 'summary', 'personal-baseline', 'baseline', 'sleep', 'trend', 'hr', 'workouts', 'records', 'catalog', 'export'
  ];
  if (!supportedCommands.includes(command)) {
    throw new Error(`Unknown command "${command}". Run "openband --help" for usage.`);
  }

  if (remoteConfig) {
    const client = createRemoteClient({
      url: remoteConfig.url,
      token: remoteConfig.token,
      timeoutMs
    });
    const adapter = createRemoteAdapter(client);

    if (command === 'mcp') {
      const server = createOpenBandMcpServer(adapter, { name:'openband', updates });
      await server.connect(new StdioServerTransport());
      return;
    }

    if (command === 'status' || command === 'sync') {
      const status = await client.status();
      const payload = {
        mode: 'remote',
        remote_url: remoteConfig.url,
        ...status,
        note: command === 'sync'
          ? 'Remote mode reads from openband-server; phone sync is pushed directly from the mobile app.'
          : undefined
      };
      console.log(formatOutput('status', payload, format));
      return;
    }

    if (command === 'doctor') {
      await runDoctorRemote(remoteConfig, client, adapter, values, format);
      return;
    }

    await runQueryCommand(command, values, format, adapter, { isRemote: true });
    return;
  }

  // Local Bluetooth, LAN or demo mode
  // For doctor, avoid stalling on LAN sync by inspecting local cache directly.
  const ctx = createLocalContext({
    demo: values.demo,
    phone: values.phone,
    noSync: noSync || command === 'doctor'
  });
  try {
    if (command === 'status' || command === 'sync') {
      const result = command === 'sync'
        ? await ctx.refreshOnce({ force: !noSync })
        : { state: values.demo ? 'demo' : (ctx.reader || ctx.pairing ? 'idle' : 'unpaired') };
      console.log(formatOutput('status', { mode: ctx.mode, ...ctx.info(result) }, format));
      if (command === 'sync' && !['synced', 'demo', 'cached'].includes(result.state)) {
        process.exitCode = 1;
      }
      return;
    }

    if (command === 'doctor') {
      await runDoctorLocal(ctx, values, format);
      return;
    }

    if (command === 'mcp') {
      const memory = values.demo ? null : openHealthMemory(directory);
      const server = createOpenBandMcpServer(ctx.adapter, { name:'openband', updates, memory });
      if (ctx.reader && !noSync) registerLiveTool(server, ctx.reader);
      await server.connect(new StdioServerTransport());
      // Keep SQLite cache open while stdio MCP transport is active.
      process.once('SIGINT', () => { memory?.close(); ctx.close(); process.exit(0); });
      process.once('SIGTERM', () => { memory?.close(); ctx.close(); process.exit(0); });
      return;
    }

    await runQueryCommand(command, values, format, ctx.adapter, { isRemote: false, isDemo: values.demo });
  } finally {
    if (command !== 'mcp') {
      ctx.close();
    }
  }
}

async function runQueryCommand(command, values, format, adapter, { isRemote = false, isDemo = false } = {}) {
  const date = parseOptionalDate(values.date ?? values['end-date']);
  const days = parseOptionalInt(values.days ?? values['baseline-days'], 'days', { min: 1, max: 90 });
  const includeAllBridges = Boolean(values['all-bridges']);
  const includeSensitive = Boolean(values['include-sensitive']);
  const startTime = values['start-time'];
  const endTime = values['end-time'];
  const summaryOnly = Boolean(values['summary-only']);

  if (command === 'summary') {
    const data = await adapter.getDailySummary({ date });
    console.log(formatOutput('summary', data, format));
    return;
  }

  if (command === 'personal-baseline') {
    const data = await adapter.getPersonalBaseline({date, baseline_days: days ?? 30, include_all_bridges: includeAllBridges});
    console.log(formatOutput(command, data, format));
    return;
  }

  if (command === 'baseline') {
    const data = await adapter.getRecoveryBaseline({
      date,
      baseline_days: days ?? 30,
      include_all_bridges: includeAllBridges
    });
    console.log(formatOutput('baseline', data, format));
    return;
  }

  if (command === 'sleep') {
    const data = await adapter.getSleepSummary({
      date,
      baseline_days: days ?? 30,
      include_all_bridges: includeAllBridges
    });
    console.log(formatOutput('sleep', data, format));
    return;
  }

  if (command === 'trend') {
    const range = resolveDateRange(values, 7);
    const data = await adapter.getHealthTrend({
      end_date: range.end_date,
      days: range.days,
      include_all_bridges: includeAllBridges
    });
    console.log(formatOutput('trend', data, format));
    return;
  }

  if (command === 'brief') {
    const data = await adapter.getMorningBrief({
      date,
      baseline_days: days ?? 30,
      include_all_bridges: includeAllBridges
    });
    console.log(formatOutput('brief', data, format));
    return;
  }

  if (command === 'compare') {
    const eventKey = values.event;
    if (!eventKey) {
      throw new Error(`Missing --event for "openband compare". Valid event keys: ${MEMORY_EVENT_KEYS.join(', ')}`);
    }
    if (!MEMORY_EVENT_KEYS.includes(eventKey)) {
      throw new Error(`Unsupported --event "${eventKey}". Valid event keys: ${MEMORY_EVENT_KEYS.join(', ')}`);
    }
    if (isRemote) {
      const data = await adapter.compareEventImpact({
        event_key: eventKey,
        date,
        days: days ?? 30,
        include_all_bridges: includeAllBridges,
        include_sensitive: includeSensitive
      });
      console.log(formatOutput('compare', data, format));
      return;
    }
    if (isDemo) {
      throw new Error('The --demo flag does not apply to "openband compare" (Health Memory is not enabled in demo mode).');
    }
    const memory = openHealthMemory(directory);
    try {
      const data = await adapter.compareEventImpact({
        memory,
        event_key: eventKey,
        date,
        days: days ?? 30,
        include_all_bridges: includeAllBridges,
        include_sensitive: includeSensitive
      });
      console.log(formatOutput('compare', data, format));
    } finally {
      memory.close();
    }
    return;
  }

  if (command === 'export') {
    const range = resolveDateRange(values, 7);
    const data = await adapter.getHealthTrend({
      end_date: range.end_date,
      days: range.days,
      include_all_bridges: includeAllBridges
    });
    console.log(formatOutput('export', data, format));
    return;
  }

  if (command === 'hr') {
    if (values.samples) {
      const data = await adapter.getHeartRateSamples({
        date,
        start_time: startTime,
        end_time: endTime,
        summary_only: summaryOnly
      });
      console.log(formatOutput('hr', data, format));
      return;
    }
    const range = resolveDateRange(values, 7);
    const data = await adapter.getHeartRateTrend({ end_date: range.end_date, days: range.days });
    console.log(formatOutput('hr', data, format));
    return;
  }

  if (command === 'workouts') {
    const includeMinutes = Boolean(values.minutes || values['include-minutes']);
    const maxHr = parseOptionalInt(values['max-hr'], 'max-hr', { min: 100, max: 240 });
    const range = resolveDateRange(values, 14);
    const data = await adapter.getWorkouts({
      end_date: range.end_date,
      days: range.days,
      include_minutes: includeMinutes,
      ...(maxHr !== undefined ? { max_hr: maxHr } : {})
    });
    console.log(formatOutput('workouts', data, format));
    return;
  }

  if (command === 'catalog') {
    const data = await adapter.getWearableDataCatalog({ date });
    console.log(formatOutput('catalog', data, format));
    return;
  }

  if (command === 'records') {
    const kind = values.kind;
    if (!kind) {
      throw new Error(`Missing --kind for "openband records". Valid kinds: ${WEARABLE_KINDS.join(', ')}`);
    }
    if (!WEARABLE_KINDS.includes(kind)) {
      throw new Error(`Unsupported kind "${kind}". Valid kinds: ${WEARABLE_KINDS.join(', ')}`);
    }
    const offset = parseOptionalInt(values.offset, 'offset', { min: 0, max: 100_000 }) ?? 0;
    const limit = parseOptionalInt(values.limit, 'limit', { min: 1, max: 128 }) ?? 48;
    const data = await adapter.getWearableRecords({
      kind,
      date,
      offset,
      limit,
      start_time: startTime,
      end_time: endTime,
      summary_only: summaryOnly
    });
    console.log(formatOutput('records', data, format));
    return;
  }
}

main().catch(error => {
  console.error('OpenBand:', error.message);
  process.exitCode = 1;
});
