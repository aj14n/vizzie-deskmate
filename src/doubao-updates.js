// Release packages use stable three-part versions. Unknown installations cannot be compared.
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
export const isVersion = value => typeof value === 'string' && versionPattern.test(value);

export function hasNewerRelease(installed, released) {
  if (!isVersion(installed) || !isVersion(released)) return false;
  const current = installed.split('.').map(Number);
  const next = released.split('.').map(Number);
  const index = current.findIndex((part, i) => part !== next[i]);
  return index !== -1 && next[index] > current[index];
}

export function retryableConnectorFailure(status) {
  return status.phase === 'failed' && status.failureCount === 1 &&
    ['network', 'interrupted', 'package_pending', 'release_changed'].includes(status.issue);
}

export const releasesPage = 'https://github.com/aj14n/vizzie-deskmate/releases';
export const releaseFeed = 'https://github.com/aj14n/vizzie-deskmate/releases/latest/download/vizzie-release.json';
export const setupFeed = 'https://github.com/aj14n/vizzie-deskmate/releases/latest/download/vizzie-setup.json';
export const maxReleaseBytes = 16 * 1024 * 1024;
const isRecord = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

function connectorName(version) {
  return 'vizzie-deskmate-doubao-' + version + '.zip';
}

export function connectorReleaseUrl(version) {
  if (!isVersion(version)) throw Error('正式版本信息无效。');
  return releasesPage + '/download/v' + version + '/' + connectorName(version);
}

export function parseConnectorCatalog(data) {
  if (isRecord(data) && Object.keys(data).length === 0) return {};
  const connector = data?.connector;
  if (!isRecord(data) || Object.keys(data).length !== 1 || !Object.hasOwn(data, 'connector') ||
      !isRecord(connector) || Object.keys(connector).length !== 5 ||
      !['version', 'url', 'commit', 'sha256', 'size'].every(key => Object.hasOwn(connector, key))) {
    throw Error('正式安装包信息无效。');
  }
  const { version, url, commit, sha256, size } = connector;
  if (url !== connectorReleaseUrl(version) || typeof commit !== 'string' || !/^[a-f0-9]{40}$/.test(commit) ||
      typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(sha256) ||
      !Number.isSafeInteger(size) || size < 1 || size > maxReleaseBytes) {
    throw Error('正式安装包信息无效。');
  }
  return { connector: { version, url, commit, sha256, size } };
}

export async function readReleaseJson(response, maxBytes = 8 * 1024) {
  if (!response.body) throw Error('无法读取正式版本。');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, json = '';
  try {
    if (Number(response.headers.get('content-length')) > maxBytes) throw Error('发行清单过大。');
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw Error('发行清单过大。');
      json += decoder.decode(value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
