import fs from 'node:fs/promises';
import path from 'node:path';
import { updateFailure } from './doubao-update-issues.js';
import { connectorReleaseUrl, fetchCatalog, parseConnectorCatalog, readReleaseJson, releaseFeed, releasesPage } from '../src/doubao-updates.js';

const manifestName = 'vizzie-release.json';
const latestManifest = releasesPage + '/latest/download/' + manifestName;
const taggedManifestPrefix = releasesPage + '/download/v';
const assetOrigins = new Set(['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com']);
const redirects = new Set([301, 302, 303, 307, 308]);
const invalidRelease = () => updateFailure('package_invalid');
const releaseAbsent = response => response.status === 404 || response.status === 410;

function requestAsset(url, signal, method) {
  return fetch(url, {
    method, signal, credentials: 'omit', redirect: 'manual', cache: 'no-store', referrerPolicy: 'no-referrer',
  });
}

async function discard(response) {
  await response.body?.cancel().catch(() => {});
}

function redirectTarget(response, from) {
  const location = response.headers.get('location');
  if (!location) throw invalidRelease();
  try {
    return new URL(location, from);
  } catch {
    throw invalidRelease();
  }
}

async function fetchReleaseAsset(url, signal, method = 'GET') {
  for (let hop = 0; ; hop++) {
    const response = await requestAsset(url, signal, method);
    if (!redirects.has(response.status)) return response;
    await discard(response);
    const next = redirectTarget(response, url);
    if (hop === 3 || !assetOrigins.has(next.origin) || next.username || next.password || next.hash) {
      throw invalidRelease();
    }
    url = next.href;
  }
}

export function fetchConnectorAsset(version, signal, method) {
  return fetchReleaseAsset(connectorReleaseUrl(version), signal, method);
}

async function fetchManifestCatalog(signal) {
  const latest = await requestAsset(latestManifest, signal, 'GET');
  await discard(latest);
  if (releaseAbsent(latest)) return {};
  if (!redirects.has(latest.status)) throw invalidRelease();
  const taggedManifest = redirectTarget(latest, latestManifest).href;
  const manifestSuffix = '/' + manifestName;
  if (!taggedManifest.startsWith(taggedManifestPrefix) || !taggedManifest.endsWith(manifestSuffix)) throw invalidRelease();
  const version = taggedManifest.slice(taggedManifestPrefix.length, -manifestSuffix.length);
  const url = connectorReleaseUrl(version);
  const response = await fetchReleaseAsset(taggedManifest, signal);
  if (response.status !== 200) {
    await discard(response);
    if (releaseAbsent(response)) return {};
    throw invalidRelease();
  }
  const manifest = await readReleaseJson(response, 8 * 1024);
  if (manifest?.version !== version || Object.keys(manifest).length !== 4 || Object.hasOwn(manifest, 'url')) {
    throw invalidRelease();
  }
  const catalog = parseConnectorCatalog({ connector: { ...manifest, url } });
  const asset = await fetchConnectorAsset(version, signal, 'HEAD');
  await discard(asset);
  if (releaseAbsent(asset)) return {};
  if (asset.status !== 200 || asset.headers.get('content-length') !== String(catalog.connector.size)) {
    throw invalidRelease();
  }
  return catalog;
}

export async function fetchConnectorCatalog(signal = AbortSignal.timeout(10000)) {
  try {
    return await fetchCatalog(releaseFeed, signal);
  } catch (error) {
    if (error?.code !== 'rate_limited') throw error;
    return fetchManifestCatalog(signal);
  }
}

function releaseError(updateError) {
  return Object.assign(updateFailure(updateError === 'release_unavailable' ? 'network' : updateError), { updateError });
}

export async function currentConnectorRelease(version) {
  let release;
  try {
    release = (await fetchConnectorCatalog()).connector;
  } catch {
    throw releaseError('release_unavailable');
  }
  if (!release || release.version !== version) throw releaseError('release_changed');
  return release;
}

// A long-running design task may outlive the release recommendation.
export async function confirmConnectorRelease(version, proof) {
  const released = await currentConnectorRelease(version);
  const owner = process.env.VIZZIE_UPDATE_REQUEST_ID;
  if (owner) {
    const root = process.env.VIZZIE_DOUBAO_DATA;
    const pointer = await fs.readFile(path.join(root, 'connector-update.json'), 'utf8').then(JSON.parse);
    const invalid = () => releaseError('release_changed');
    if (!/^[a-f0-9-]{36}$/.test(owner) || pointer.id !== owner) throw invalid();
    const progress = await fs.readFile(path.join(root, 'connector-update-' + owner + '.json'), 'utf8').then(JSON.parse);
    const heartbeatAge = Date.now() - progress.updatedAt;
    if (progress.id !== owner || !Number.isSafeInteger(progress.updatedAt) ||
        heartbeatAge < 0 || heartbeatAge >= 90000) throw invalid();
  }
  if (proof?.version !== version || proof.commit !== released.commit || proof.sha256 !== released.sha256) {
    throw releaseError('release_changed');
  }
}
