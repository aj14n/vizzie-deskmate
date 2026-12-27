import { sha256 } from '../scripts/doubao-files.mjs';
import { isDeepStrictEqual } from 'node:util';
import { hasNewerRelease, isVersion, releasesPage, stableFeed } from './doubao-version.js';
import { updateFailure } from './doubao-update-issues.js';

export const platforms = ['darwin-arm64', 'win32-x64'];
export const connectorName = (version) => 'vizzie-deskmate-doubao-' + version + '.zip';
export const runtimeName = (version, platform) =>
  'vizzie-node-' + version + '-' + platform + '.zip';
export const scriptName = (platform) =>
  platform === 'win32-x64' ? 'vizzie-setup.ps1' : 'vizzie-setup.sh';
const invalid = () => updateFailure('package_invalid');
export const tagged = (version, name) => releasesPage + '/download/v' + version + '/' + name;

// Local archives, network responses and published files have the same proof.
export function verifyAsset(entry, bytes) {
  if (!bytes || bytes.length !== entry.size || sha256(bytes) !== entry.sha256) throw invalid();
  return bytes;
}

export function releaseAssets(catalog) {
  const { connector, platforms, scripts } = validateCatalog(catalog);
  return [connector, ...Object.values(platforms), ...Object.values(scripts)];
}

const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const shape = (obj, keys) =>
  obj &&
  typeof obj === 'object' &&
  !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length &&
  keys.every((key) => Object.hasOwn(obj, key));

function asset(entry, name, limit, extra = []) {
  if (
    !shape(entry, ['name', 'size', 'sha256', ...extra]) ||
    entry.name !== name ||
    !hash(entry.sha256) ||
    !Number.isSafeInteger(entry.size) ||
    entry.size <= 0 ||
    entry.size > limit
  )
    throw invalid();
}

// Never take a URL, executable path or install command from the network.
export function validateCatalog(record) {
  if (
    !shape(record, [
      'schema',
      'version',
      'minSupportedVersion',
      'commit',
      'connector',
      'platforms',
      'scripts',
    ]) ||
    record.schema !== 1 ||
    !isVersion(record.version) ||
    !isVersion(record.minSupportedVersion) ||
    hasNewerRelease(record.version, record.minSupportedVersion) ||
    typeof record.commit !== 'string' ||
    !/^[a-f0-9]{40}$/.test(record.commit) ||
    !shape(record.platforms, platforms) ||
    !shape(record.scripts, platforms)
  )
    throw invalid();
  asset(record.connector, connectorName(record.version), 32 * 1024 * 1024);
  for (const platform of platforms) {
    const node = record.platforms[platform];
    if (!isVersion(node?.version) || !hash(node.executableSha256)) throw invalid();
    asset(node, runtimeName(node.version, platform), 64 * 1024 * 1024, [
      'version',
      'executableSha256',
    ]);
    asset(record.scripts[platform], scriptName(platform), 64 * 1024);
  }
  return record;
}

const assetOrigins = new Set([
  'https://release-assets.githubusercontent.com',
  'https://objects.githubusercontent.com',
]);
const redirects = new Set([301, 302, 303, 307, 308]);
async function get(url, signal, assetRequest = false) {
  for (let hop = 0; ; hop++) {
    const response = await fetch(url, {
      signal,
      credentials: 'omit',
      redirect: 'manual',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
    if (response.status === 200 && response.body) return response;
    await response.body?.cancel().catch(() => {});
    if (!redirects.has(response.status))
      throw updateFailure([404, 410].includes(response.status) ? 'release_changed' : 'network');
    const location = response.headers.get('location');
    if (!assetRequest || !location || hop === 3) throw invalid();
    const next = new URL(location, url);
    if (!assetOrigins.has(next.origin) || next.username || next.password || next.hash)
      throw invalid();
    url = next.href;
  }
}

// Streaming limits apply even if Content-Length is unavailable or false.
// A failed iteration cancels the HTTP body before returning to the caller.
export async function readBytes(response, limit, exact = true) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel().catch(() => {});
    throw invalid();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw invalid();
    chunks.push(chunk);
  }
  if (exact && size !== limit) throw invalid();
  return Buffer.concat(chunks, size);
}

export async function fetchConnectorCatalog(signal = AbortSignal.timeout(10000)) {
  // A fresh query is required even after a long wait with a verified candidate.
  const response = await get(stableFeed + '?check=' + Date.now(), signal);
  const bytes = await readBytes(response, 8192, false);
  try {
    return validateCatalog(JSON.parse(bytes));
  } catch {
    throw invalid();
  }
}

export async function confirmConnectorRelease(proof, fetchCatalog = fetchConnectorCatalog) {
  validateCatalog(proof);
  const current = await fetchCatalog();
  if (!isDeepStrictEqual(proof, current)) throw updateFailure('release_changed');
}

export async function fetchReleaseAsset(catalog, entry) {
  if (!releaseAssets(catalog).includes(entry)) throw invalid();
  const response = await get(tagged(catalog.version, entry.name), AbortSignal.timeout(180000), true);
  return verifyAsset(entry, await readBytes(response, entry.size));
}
