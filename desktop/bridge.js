import { Bonjour } from 'bonjour-service';
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';
import { z } from 'zod';
import { validDay, wearableUnits } from './queries.js';

const maxFrame = 1024 * 1024;
const timeout = 2500;
const discoverTimeout = 5000;
const discoverRetryDelays = [1500, 3200];
const serviceType = 'openband';
const instant = z.string().datetime({ offset: true });
const timezone = z.string().refine(value => {
  try { return Boolean(new Intl.DateTimeFormat('en', { timeZone: value })); }
  catch { return false; }
});
const cursor = z.number().int().nonnegative().safe();
const base = z.object({
  id: z.string().min(1).max(256), day: z.string().refine(validDay), timezone,
  device: z.string(), firmware: z.string().nullable().default(null), source: z.enum(['wearable', 'synthetic'])
});
const series = z.record(z.string().max(48), z.array(z.number().finite()).min(1).max(4096));
const extraKinds = Object.keys(wearableUnits).filter(kind => !['sleep', 'heart_rate'].includes(kind));
const record = z.union([
  base.extend({
    kind: z.literal('sleep'), start: instant, end: instant,
    asleep_minutes: z.number().nonnegative().max(1440).nullable().default(null),
    stages: z.array(z.object({
      start: instant, end: instant, stage: z.enum(['deep', 'light', 'rem', 'insomnia', 'awake'])
    })).max(1440).optional()
  }),
  base.extend({
    kind: z.literal('heart_rate'), time: instant, bpm: z.number().int().min(1).max(300),
    values: series.optional()
  }),
  base.extend({
    kind: z.enum([...extraKinds, 'device_capabilities']), time: instant, end: instant.optional(), values: series
  })
]);
const syncPage = z.object({
  version: z.literal(1), bridge: z.string(), cursor, more: z.boolean(),
  timezone, records: z.array(record).max(128)
});

export function parsePairing(code) {
  const parts = /^([a-f0-9]{32})\.([a-f0-9]{64})$/i.exec(code.trim());
  if (!parts) throw new Error('Paste the pairing code shown by the OpenBand phone app.');
  return { id: parts[1].toLowerCase(), secret: parts[2].toLowerCase() };
}

export function discover(id, wait = discoverTimeout) {
  return new Promise((resolve, reject) => {
    const bonjour = new Bonjour(undefined, finish);
    let timer;
    const retryTimers = [];
    let browser;
    let settled = false;
    function finish(error, address) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const retryTimer of retryTimers) clearTimeout(retryTimer);
      browser?.stop();
      bonjour.destroy();
      if (error) reject(error);
      else resolve(address);
    }
    browser = bonjour.find({ type: serviceType, protocol: 'tcp' }, service => {
      if (service.name !== 'openband-' + id) return;
      const addresses = service.addresses ?? [];
      const host = addresses.find(address => address.includes('.')) ?? service.host;
      if (host) finish(null, { host, port: service.port });
    });
    for (const delay of discoverRetryDelays) {
      if (wait > delay) {
        retryTimers.push(setTimeout(() => {
          if (!settled) browser?.update?.();
        }, delay));
      }
    }
    timer = setTimeout(() => finish(new Error('Paired phone was not found on the local network.')), wait);
  });
}

function key(secret, label) {
  return createHmac('sha256', Buffer.from(secret, 'hex')).update('openband-v1/' + label).digest();
}

export function seal(secret, label, payload, aad = Buffer.alloc(0)) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret, label), nonce);
  cipher.setAAD(aad);
  return Buffer.concat([nonce, cipher.update(JSON.stringify(payload)), cipher.final(), cipher.getAuthTag()]);
}

export function open(secret, label, payload, aad = Buffer.alloc(0)) {
  if (payload.length < 28) throw new Error('Incomplete encrypted payload.');
  const decipher = createDecipheriv('aes-256-gcm', key(secret, label), payload.subarray(0, 12));
  decipher.setAAD(aad);
  decipher.setAuthTag(payload.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(payload.subarray(12, -16)), decipher.final()]).toString());
}

export function frame(payload) {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(payload.length);
  return Buffer.concat([header, payload]);
}

function exchange(address, request) {
  return new Promise((resolve, reject) => {
    const socket = createConnection(address);
    const chunks = [];
    let bytes = 0;
    let expected;
    const timer = setTimeout(() => socket.destroy(new Error('Phone synchronization timed out.')), timeout);
    socket.once('connect', () => socket.write(frame(request)));
    socket.once('error', reject);
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('Phone closed the connection before returning a complete page.'));
    });
    socket.on('data', chunk => {
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > maxFrame + 4) {
        socket.destroy(new Error('Phone response exceeded the size limit.'));
        return;
      }
      if (expected === undefined && bytes >= 4) {
        expected = Buffer.concat(chunks, bytes).readUInt32BE();
      }
      if (expected !== undefined && (expected < 28 || expected > maxFrame)) {
        socket.destroy(new Error('Invalid phone response size.'));
      } else if (expected !== undefined && bytes >= expected + 4) {
        const reply = Buffer.concat(chunks, bytes);
        if (bytes !== expected + 4) {
          socket.destroy(new Error('Unexpected trailing data from the phone.'));
          return;
        }
        resolve(reply.subarray(4));
        socket.destroy();
      }
    });
  });
}

export async function fetchPage(pairing, address, after) {
  const request = seal(pairing.secret, 'request', { version: 1, after });
  const reply = await exchange(address, request);
  const page = syncPage.parse(open(pairing.secret, 'response', reply, request.subarray(0, 12)));
  if (page.bridge !== pairing.id || page.cursor < after ||
      (page.cursor === after && (page.more || page.records.length > 0))) {
    throw new Error('Phone returned an invalid synchronization cursor.');
  }
  return page;
}

export async function sync(cache, pairing, options = {}) {
  if (!pairing) return { state: 'unpaired' };
  let address = options.address ?? await discover(pairing.id);
  const deadline = Date.now() + (options.maxDurationMs ?? 30_000);
  let canRediscover = Boolean(options.address);
  let timezone;
  do {
    const after = cache.progress(pairing.id).cursor;
    let page;
    try {
      page = await fetchPage(pairing, address, after);
    } catch (error) {
      if (!canRediscover) throw error;
      canRediscover = false;
      address = await discover(pairing.id);
      page = await fetchPage(pairing, address, after);
    }
    canRediscover = false;
    timezone = page.timezone;
    const applied = cache.apply(pairing.id, after, page, new Date().toISOString(), !page.more);
    if (applied && !page.more) return { state: 'synced', timezone, address };
  } while (Date.now() < deadline);
  return { state: 'partial', timezone, address };
}
