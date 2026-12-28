import { randomBytes } from 'node:crypto';
import { renderSVG, renderUnicodeCompact } from 'uqr';
import { maskToken, normalizeBaseUrl } from './remote.js';

export const CLOUD_CONFIG_SCHEME = 'openband://cloud-config';
export const CLOUD_CONFIG_VERSION = 1;
export const LAN_PAIR_SCHEME = 'openband://lan-pair';
export const LAN_PAIR_VERSION = 1;

export function buildCloudConfigUri({ url, token }) {
  const normalizedUrl = normalizeBaseUrl(url);
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  if (!cleanToken) {
    throw new Error(
      'Missing ingest token. Pass --token <OPENBAND_INGEST_TOKEN>, pipe via --token-stdin, or set OPENBAND_INGEST_TOKEN.'
    );
  }
  if (/[\r\n]/.test(cleanToken)) {
    throw new Error('Ingest token must be a single line without newline characters.');
  }
  return `${CLOUD_CONFIG_SCHEME}?v=${CLOUD_CONFIG_VERSION}&url=${encodeURIComponent(normalizedUrl)}&token=${encodeURIComponent(cleanToken)}`;
}

export function renderCloudConfigQr(uri) {
  return renderUnicodeCompact(uri, { ecc: 'L', border: 2 });
}

export function renderQrSvg(uri) {
  return renderSVG(uri, {
    ecc: 'L',
    border: 3,
    whiteColor: '#ffffff',
    blackColor: '#000000'
  });
}

export function formatCloudConfigOutput({ url, token, format = 'text', qr = false, qrSvgPath = null }) {
  const normalizedUrl = normalizeBaseUrl(url);
  const cleanToken = typeof token === 'string' ? token.trim() : '';
  const uri = buildCloudConfigUri({ url: normalizedUrl, token: cleanToken });

  if (format === 'json') {
    return JSON.stringify(
      {
        version: CLOUD_CONFIG_VERSION,
        url: normalizedUrl,
        token_preview: maskToken(cleanToken),
        uri,
        ...(qrSvgPath ? { qr_svg_path: qrSvgPath } : {}),
        note: 'Uses OPENBAND_INGEST_TOKEN (write token for OpenBand APP sync). Treat the URI as a secret.'
      },
      null,
      2
    );
  }

  if (!qr && !qrSvgPath) {
    return uri;
  }

  const lines = [
    'OpenBand Cloud Sync Config (OpenBand APP: Scan QR or Paste Config)',
    `Server: ${normalizedUrl}`,
    ...(qrSvgPath ? [`QR SVG saved: ${qrSvgPath} (0600)`] : []),
    'Note: Must use OPENBAND_INGEST_TOKEN (write token). Treat this QR/URI as a secret.'
  ];
  if (qr) {
    lines.push('', renderCloudConfigQr(uri));
  }
  lines.push('', uri);
  return lines.join('\n');
}

export function generateLanPairing() {
  return {
    id: randomBytes(16).toString('hex'),
    secret: randomBytes(32).toString('hex')
  };
}

export function buildLanPairUri({ id, secret }) {
  const normId = typeof id === 'string' ? id.trim().toLowerCase() : '';
  const normSecret = typeof secret === 'string' ? secret.trim().toLowerCase() : '';
  if (!/^[0-9a-f]{32}$/.test(normId)) {
    throw new Error('LAN pairing id must be 32 hexadecimal characters.');
  }
  if (!/^[0-9a-f]{64}$/.test(normSecret)) {
    throw new Error('LAN pairing secret must be 64 hexadecimal characters.');
  }
  return `${LAN_PAIR_SCHEME}?v=${LAN_PAIR_VERSION}&id=${normId}&secret=${normSecret}`;
}

export function renderLanPairQr(uri) {
  return renderUnicodeCompact(uri, { ecc: 'L', border: 2 });
}

export function formatLanPairOutput({ id, secret, pairingPath, format = 'text', qr = true, qrSvgPath = null }) {
  const normId = typeof id === 'string' ? id.trim().toLowerCase() : '';
  const normSecret = typeof secret === 'string' ? secret.trim().toLowerCase() : '';
  const uri = buildLanPairUri({ id: normId, secret: normSecret });
  const note = 'Scan with OpenBand APP -> Device -> LAN Direct -> Scan QR (or Paste Code). Treat the URI as a secret.';

  if (format === 'json') {
    return JSON.stringify(
      {
        version: LAN_PAIR_VERSION,
        id: normId,
        secret_preview: maskToken(normSecret),
        uri,
        pairing_path: pairingPath ?? null,
        ...(qrSvgPath ? { qr_svg_path: qrSvgPath } : {}),
        note
      },
      null,
      2
    );
  }

  if (!qr && !qrSvgPath) {
    return uri;
  }

  const lines = [
    'OpenBand LAN Direct Pairing (Scan with OpenBand APP -> Device -> LAN Direct -> Scan QR)',
    ...(pairingPath ? [`Pairing saved: ${pairingPath} (0600)`] : []),
    ...(qrSvgPath ? [`QR SVG saved: ${qrSvgPath} (0600)`] : []),
    `Bridge ID: ${normId}`,
    'Note: Treat this QR/URI as a secret.'
  ];
  if (qr) {
    lines.push('', renderLanPairQr(uri));
  }
  lines.push('', uri);
  return lines.join('\n');
}
