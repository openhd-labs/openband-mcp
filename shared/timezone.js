import {validTimezone} from './schema.js';

// Existing IANA values, including UTC, are explicit overrides. Only "auto" follows the phone.
export function fixedZone(value) {
  if (!value || value === 'auto') return null;
  if (!validTimezone(value)) throw new Error('OPENBAND_TIMEZONE must be auto or an IANA timezone.');
  return value;
}

export function zoneInfo(cache, bridge, override) {
  if (validTimezone(override)) return {timezone:override,timezone_source:'fixed'};
  const status = cache?.syncStatus?.(bridge);
  // A sync with no new records can still report a new zone after travel.
  const recent = !bridge || bridge === '*'
    ? status?.bridges?.find(row=>row.bridge !== 'demo' && validTimezone(row.timezone))
    : null;
  const phone = recent?.timezone ?? status?.timezone;
  if (validTimezone(phone)) return {timezone:phone,timezone_source:'sync'};
  const record = cache?.latestAny?.(bridge)?.timezone;
  if (validTimezone(record)) return {timezone:record,timezone_source:'record'};
  return {timezone:'UTC',timezone_source:'fallback'};
}
