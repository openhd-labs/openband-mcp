function csvCell(value) {
  const text = String(value ?? '');
  const safe = typeof value === 'string' && /^[\s]*[=+@-]/.test(text) ? "'" + text : text;
  return /[",\r\n]/.test(safe) ? '"' + safe.replaceAll('"','""') + '"' : safe;
}
function table(rows) {
  const keys = [...new Set(rows.flatMap(row => Object.keys(row)))];
  if (!keys.length) return '_No records._';
  const line = values => '| '+values.map(v=>String(v ?? '—').replaceAll('|','\\|').replaceAll('\n',' ')).join(' | ')+' |';
  return [line(keys),line(keys.map(()=> '---')),...rows.map(r=>line(keys.map(k=>r[k])))].join('\n');
}
function label(key) {
  return key.replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
}
function render(obj,depth=2) {
  if (Array.isArray(obj)) {
    if (obj.every(x=>x && typeof x==='object' && Object.values(x).every(v=>!v || typeof v!=='object'))) return table(obj);
    return obj.map(x=>typeof x==='object' && x ? render(x,depth+1) : String(x)).join(', ');
  }
  const rows=[],sections=[];
  for (const [k,v] of Object.entries(obj)) {
    if (v && typeof v==='object') sections.push('#'.repeat(Math.min(6,depth))+' '+label(k)+'\n\n'+render(v,depth+1));
    else rows.push('- **'+label(k)+'** '+(v ?? '—'));
  }
  return [rows.join('\n'),...sections].filter(Boolean).join('\n\n');
}
export function formatOutput(kind,data,format='json') {
  if (format==='json') return JSON.stringify(data,null,2);
  if (format==='csv') {
    const columns=['date','sleep_net_minutes','sleep_raw_minutes','bedtime','wake_time','rhr','hr_avg',
      'hrv_avg','spo2_avg','steps','stress_avg','temperature_avg','workout_count','workout_minutes','device_model','bridge_id'];
    return [columns.join(','),...(data.daily??[]).map(row=>columns.map(k=>csvCell(row[k])).join(','))].join('\n');
  }
  return '# OpenBand · '+label(kind)+'\n\n'+render(data)+'\n';
}
