import { dayAt, validDay } from './queries.js';
const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const word = (bytes, index) => bytes[index] + 256 * bytes[index + 1];

function check(condition) {
  if (!condition) throw new Error('Invalid or incomplete OpenBand response');
}

function timestamp(bytes, reference) {
  const [month, day, hour, minute] = bytes;
  const year = Number(reference.slice(0, 4));
  const date = new Date(year, month - 1, day, hour, minute);
  if (month === 12 && reference.slice(5, 7) === '01') date.setFullYear(year - 1);
  check(date.getMonth() + 1 === month && date.getDate() === day &&
    date.getHours() === hour && date.getMinutes() === minute);
  return date;
}

function tags(bytes) {
  const result = new Map();
  for (let i = 0; i < bytes.length && bytes[i];) {
    const size = bytes[i + 1];
    check(i + 2 + size <= bytes.length);
    result.set(bytes[i], bytes.slice(i + 2, i + 2 + size));
    i += 2 + size;
  }
  return result;
}

const present = n => n > 0 && n < 255;
const scalar = object => Object.fromEntries(Object.entries(object)
  .filter(([, n]) => Number.isFinite(n)).map(([key, n]) => [key, [n]]));

function series(kind, time, values) {
  return { id: kind + ':' + time, kind, day: dayAt(new Date(time), timezone), time, values };
}

export const historyKinds = ['heart_rate', 'activity', 'temperature', 'spo2', 'hrv',
  'respiratory_rate', 'sleep_apnea', 'cardiac_load', 'hypoxia', 'blood_pressure',
  'blood_glucose', 'blood_lipids'];

function dayBlock(bytes, day) {
  const fields = tags(bytes);
  const clock = fields.get(0xB1);
  check(clock?.length === 4);
  const date = timestamp(clock, day);
  check(dayAt(date, timezone) === day);
  const rows = [];
  function add(kind, fields, minute = 0) {
    const values = scalar(fields);
    if (Object.keys(values).length) rows.push(series(kind,
      new Date(+date + minute * 60000).toISOString(), values));
  }

  const rates = {};
  for (const [tag, key] of [[0xB5, 'ecg'], [0xB4, 'ppg']]) {
    const raw = fields.get(tag) ?? [];
    if (!raw.some(present)) continue;
    rates[key + '_bpm'] = raw.filter(present);
    rates[key + '_sample_offsets'] = raw.map((_, i) => i).filter(i => present(raw[i]));
  }
  const values = rates.ecg_bpm ?? rates.ppg_bpm;
  if (values) rows.push({ ...series('heart_rate', date.toISOString(), rates),
    bpm: Math.round(values.reduce((a, b) => a + b) / values.length) });

  const activity = fields.get(0xB2);
  if (activity?.length >= 8) {
    const be = i => activity[i] * 256 + activity[i+1];
    const met = fields.get(0xBF)?.[0], stress = fields.get(0xC1)?.[0];
    add('activity', { steps: be(0), activity_score: be(2), distance_sdk: be(4),
      energy_sdk: be(6), met: present(met) ? met / 10 : null, stress: present(stress) ? stress : null });
  }
  const temp = fields.get(0xC3);
  if (temp?.length === 4) {
    const degrees = n => n >= 120 && n <= 480 ? n / 10 : null;
    add('temperature', { skin_celsius: degrees(word(temp, 0)), body_celsius: degrees(word(temp, 2)) });
  }
  const bp = fields.get(0xB8);
  if (bp?.length === 2 && bp.every(present)) add('blood_pressure', { systolic: bp[0], diastolic: bp[1] });
  const blood = fields.get(0xBE);
  if (blood?.length === 2 && word(blood, 0) !== 65535 && (word(blood, 0) & 8191))
    add('blood_glucose', { glucose_sdk: word(blood, 0) & 8191, risk_level_sdk: word(blood, 0) >> 13 });
  const lipids = fields.get(0xC2);
  if (lipids?.length === 10) {
    const value = i => [0,65535].includes(word(lipids,i)) ? null : word(lipids,i) / (i === 8 ? 10 : 100);
    add('blood_lipids', { total_cholesterol: value(0), triglycerides: value(2),
      hdl: value(4), ldl: value(6), uric_acid: value(8) });
  }

  const o = fields.get(0xB9), h = fields.get(0xB7);
  for (let i = 0; i < 5; i++) {
    const rate = fields.get(0xB6)?.[i];
    if (present(rate)) add('respiratory_rate', { breaths_per_min: rate }, i);
    if (o?.length === 30) {
      if (o[i] > 0 && o[i] <= 100) {
        add('spo2', { percent: o[i] }, i);
        if (o[5+i] < 255) add('sleep_apnea', { events: o[5+i], flag: o[10+i] <= 1 ? o[10+i] : null }, i);
        if (o[15+i] < 255) add('hypoxia', { duration_sdk: o[15+i] }, i);
      }
      if (present(o[20+i])) add('cardiac_load', { load: o[20+i] }, i);
    }
    // OpenBand's index uses successive differences of rates, not RR milliseconds.
    if (h?.length === 51) {
      const group = h.slice(1+i*10, 11+i*10).filter(x => x >= 30 && x <= 210);
      if (group.length < 2) continue;
      const delta = group.slice(1).reduce((sum, x, j) => sum + Math.abs(x - group[j]), 0);
      add('hrv', { sdk_hrv: Math.round(delta * 10 / (group.length - 1)) % 211 }, i);
    }
  }
  return rows;
}

export function history(packets, day, offset) {
  const end = packets.at(-1);
  check(validDay(day) && end?.[0] === 0xDF && end?.length >= 8 && word(end, 1) === 65535 && end[7] === offset);
  let block = 0;
  let index = 0;
  const records = [];
  while (index < packets.length - 1) {
    const head = packets[index++];
    block++;
    check(head[0] === 0xDF && word(head, 1) === block && head[3] === 0 && head[13] > 4);
    const bytes = [];
    let part = 1;
    while (index < packets.length - 1 && packets[index][3] !== 0) {
      const packet = packets[index++];
      check(packet[0] === 0xDF && word(packet, 1) === block && packet[3] === part && packet.length > 4);
      bytes.push(...packet.slice(4, head[13]));
      part++;
    }
    check(part > 1 && (!head[6] || part === head[6] + 1));
    records.push(...dayBlock(bytes, day));
  }
  check(block === word(end, 3));
  return records;
}

export function sleep(packets, day, offset) {
  check(validDay(day) && packets.length);
  const data = packets.flatMap((p, i) => {
    check(p.length >= 20 && p[0] === 0xE0 && p[1] === packets.length - 1 - i &&
      p[2] === packets[0][2] && p[3] === offset);
    return p.slice(4, 20);
  });
  if (packets.length === 1 && !packets[0][2] && data.every(n => !n)) return [];
  const records = [];
  for (let i = 0; i < data.length && data[i];) {
    const length = word(data, i+1), limit = i + length;
    check(data[i] === 0xA1 && length >= 42 && limit <= data.length);
    let summary, stages = [];
    for (let j = i+3; j < limit;) {
      const tag = data[j++];
      if (tag !== 0xA5) {
        const size = data[j++];
        check(j + size <= limit);
        if (tag === 0xA3) summary = data.slice(j,j+size);
        j += size;
        continue;
      }
      check(summary?.length >= 36);
      const count = word(data,j), type = summary[35];
      j += 2;
      const size = type === 2 ? Math.ceil(count / 4) : count;
      check(j + size <= limit && (type === 2 || (type === 1 && size % 2 === 0)));
      const start = timestamp(summary, day);
      const seconds = word(summary,33);
      check(seconds > 0 && !stages.length);
      for (let k = 0; k < (type === 2 ? count : size / 2); k++) {
        const code = type === 2 ? (data[j+(k>>2)] >> (6-2*(k%4))) & 3 : data[j+2*k] >> 5;
        const stage = ['deep','light','rem', type === 2 ? 'awake' : 'insomnia','awake'][code];
        check(stage);
        const t = +start + k * seconds * 1000;
        const end = new Date(t + seconds * 1000).toISOString();
        if (stages.at(-1)?.stage === stage) stages.at(-1).end = end;
        else stages.push({ start: new Date(t).toISOString(), end, stage });
      }
      j += size;
    }
    check(summary?.length >= 31);
    const start = timestamp(summary, day), end = timestamp(summary.slice(4), day);
    check(dayAt(end, timezone) === day && end > start && end - start <= 86400000);
    const minutes = word(summary,19) + word(summary,21) + word(summary,23);
    check(minutes <= (end-start)/60000);
    if (stages.length) check(stages.at(-1).end === end.toISOString());
    records.push({ id: 'sleep:' + start.toISOString(), kind: 'sleep', day,
      start: start.toISOString(), end: end.toISOString(), asleep_minutes: minutes || null, stages });
    i = limit;
  }
  check(records.length);
  return records;
}

export function battery([p], time) {
  check(p?.[0] === 0xA0 && p.length >= 7);
  return [series('device_battery', time, scalar({
    percent: p[5] === 1 && p[6] <= 100 ? p[6] : null,
    sdk_battery_level: p[4], charging: Number(p[3] === 1), low: Number(p[3] === 2)
  }))];
}

const uint32 = (b, i) => word(b,i) + 65536 * word(b,i+2);

export function workouts(packets) {
  check(packets.length);
  const data = packets.flatMap((packet, i) => {
    check(packet[0] === 0xD4 && word(packet,1) === i+1 && word(packet,3) === packets.length);
    return packet.slice(5);
  });
  const rows = [];
  let expected;
  for (let i = 0; i < data.length && data[i];) {
    const tag = data[i++];
    const size = tag === 0xA2 ? word(data,i) : data[i];
    i += tag === 0xA2 ? 2 : 1;
    check(i + size <= data.length);
    const b = data.slice(i,i+size);
    i += size;
    if (tag === 0xA2) {
      check(rows.length === 1 && size >= 13);
      const v = rows.at(-1).values;
      for (const [key, n] of Object.entries({ minute_bpm: b[2], minute_steps: word(b,5),
        minute_distance_sdk: word(b,7), minute_energy_sdk: word(b,9), minute_activity_score: word(b,11) })) {
        (v[key] ??= []).push(n);
      }
      continue;
    }
    check(tag === 0xA1 && !rows.length);
    const fields = tags(b), clock = fields.get(0xB1), stats = fields.get(0xB2);
    check(clock?.length >= 8 && stats?.length >= 19);
    const start = uint32(clock,0), end = uint32(clock,4);
    if (!start && !end) return [];
    check(start > 0 && end >= start);
    expected = word(fields.get(0xB3) ?? [],3);
    const values = scalar({ mode: word(fields.get(0xB5) ?? [],0), duration_seconds: end-start,
      session_crc: word(fields.get(0xB4) ?? [],0), steps: uint32(stats,8), activity_score: uint32(stats,12), distance_sdk: uint32(stats,0),
      energy_sdk: uint32(stats,4), pause_count: fields.get(0xB3)?.[0],
      average_bpm: present(stats[17]) ? stats[17] : null });
    rows.push({ ...series('workout', new Date(start*1000).toISOString(), values),
      end: new Date(end*1000).toISOString() });
  }
  if (expected) check(rows[0]?.values.minute_bpm?.length === expected);
  return rows;
}

export function rr(packets, day, offset) {
  check(packets.length);
  if (packets.length === 1 && packets[0][0] === 0x70 && word(packets[0],1) === 0) return [];
  const rows = [];
  const blocks = word(packets[0],3);
  for (let i = 0; i < packets.length;) {
    const h = packets[i], bytes = [];
    check(h[7] === offset && h[8]+2000 === Number(day.slice(0,4)) && h[13] < 60);
    const date = timestamp(h.slice(9),day);
    date.setSeconds(h[13]);
    check(dayAt(date,timezone) === day);
    for (let j = 0; j <= h[6]; j++) {
      const p = packets[i++];
      check(p?.[0] === 0x70 && p.length >= 20 && word(p,1) === rows.length+1 &&
        word(p,3) === blocks && p[5] === j && p[6] === h[6]);
      bytes.push(...p.slice(j ? 7 : 16,20));
    }
    const length = word(h,14);
    check(length > 0 && length <= bytes.length && length <= 4096);
    rows.push(series('lorenz_rr', date.toISOString(), { rr_bytes: bytes.slice(0,length) }));
  }
  check(rows.length === blocks);
  return rows;
}

export function capture(action, { waves = [], packets = [], samples = [] }, time) {
  if (action === 'oxygen' || action === 'live') return { samples, records: [] };
  if (action === 'ppg' || action === 'motion') {
    const frames = action === 'ppg' ? waves : packets;
    return { frames, format: 'raw_ble_notifications', records: [] };
  }
  const records = [];
  if (action === 'ecg') {
    const adc = [];
    for (const p of waves) {
      check(p.length >= 8 && (p.length-5)%3 === 0);
      for (let i = 1; i < p.length-4; i+=3) {
        const raw = p[i]*65536 + p[i+1]*256 + p[i+2];
        if (raw !== 0x808080) adc.push((raw << 10) >> 10);
      }
    }
    if (new Set(adc).size > 1) {
      const header = packets.find(p => p[3] === 0);
      const rate = header && word(header,4);
      records.push(series('ecg',time,{ adc, sample_offset: [0], total_samples: [adc.length],
        ...(rate ? {sample_rate_hz:[rate]} : {}) }));
      const p = packets.findLast(p => p[3] === 1 && present(p[5]));
      if (p) records.push(series('ecg_analysis',time,scalar({heart_rate:p[5],
        hrv_index: present(p[7]) ? p[7] : null, qtc_ms: word(p,14) || null})));
    }
  } else if (action === 'gsr') {
    const p = packets.at(-1);
    if (p?.[3] === 0 && p[4] === 100 && p.length >= 7)
      records.push(series(action,time,scalar({emotion_level_sdk:p[5],skin_moisture_sdk:p[6]})));
  } else if (action === 'body_composition') {
    const parts = packets.filter(p => p[3] === 1);
    const bytes = parts.flatMap((p,i) => {
      check(p[4] === i+1 && p[5] === parts.length && p.length >= 20);
      return p.slice(6,20);
    });
    check(bytes.length >= 30 && bytes[0] === 0xA0);
    const fields = ['bmi','body_fat_percent','fat_sdk','ffm_sdk','muscle_percent','muscle_mass_sdk',
      'subcutaneous_fat_sdk','body_water_sdk','water_percent','skeletal_muscle_sdk','bone_mass_kg',
      'protein_proportion_sdk','protein_mass_sdk','bmr_kcal'];
    const values = {};
    fields.forEach((key,i) => {
      const n = word(bytes,2+i*2);
      if (n && n !== 65535) values[key] = [n/10];
    });
    if (Object.keys(values).length) records.push(series(action,time,values));
  }
  return { records };
}

// A7 flags are indexed by page. Missing pages leave support unknown.
export function capabilities(pages) {
  const values = {};
  for (const p of pages) {
    check(p[0] === 0xA7 && p.length >= 20);
    switch (p[19]) {
      case 1:
        values.blood_pressure = [Number(p[1] >= 1 && p[1] <= 4)];
        values.spo2 = [Number(p[8] !== 0)];
        break;
      case 2:
        values.workout = [Number(Boolean(p[5] || p[16]))];
        values.hrv = [Number(p[8] !== 0 && p[8] !== 5)];
        values.sleep = [Number(p[13] !== 0)];
        values.ecg = [Number(p[15] !== 0)];
        values.ecg_type = [p[15]];
        break;
      case 3:
        values.temperature = [Number(p[7] !== 0)];
        values.temperature_type = [p[7]];
        break;
      case 4:
        values.body_composition = [Number(p[2] === 1)];
        values.blood_lipids = [Number(p[1] !== 0)];
        break;
      case 5:
        values.gsr = [Number(p[2] !== 0)];
        break;
    }
  }
  return values;
}
