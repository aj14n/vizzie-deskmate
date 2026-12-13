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

export const releaseFeed = 'https://api.github.com/repos/aj14n/vizzie-deskmate/releases/latest';
export const maxReleaseBytes = 16 * 1024 * 1024;
export const releasesPage = 'https://github.com/aj14n/vizzie-deskmate/releases';
const maxMetadataBytes = 256 * 1024;
const isRecord = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;

function connectorName(version) {
  return 'vizzie-deskmate-doubao-' + version + '.zip';
}

export function connectorReleaseUrl(version) {
  if (!isVersion(version)) throw Error('正式版本信息无效。');
  return releasesPage + '/download/v' + version + '/' + connectorName(version);
}

export function releaseFeedUrl(value) {
  if (value !== releaseFeed) throw Error('发行清单地址无效。');
  return value;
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

export function parseCatalog(data) {
  if (!data || data.draft !== false || data.prerelease !== false ||
      typeof data.tag_name !== 'string' || !data.tag_name.startsWith('v') ||
      !isVersion(data.tag_name.slice(1)) || typeof data.target_commitish !== 'string' ||
      !/^[a-f0-9]{40}$/.test(data.target_commitish) || !Array.isArray(data.assets)) {
    throw Error('正式版本信息无效。');
  }
  const version = data.tag_name.slice(1);
  const name = connectorName(version);
  const assets = data.assets.filter(asset => asset?.name === name);
  if (assets.length === 0) return {};
  const [asset] = assets;
  if (assets.length !== 1 || asset.state !== 'uploaded' ||
      typeof asset.digest !== 'string' || !asset.digest.startsWith('sha256:')) {
    throw Error('正式安装包信息无效。');
  }
  return parseConnectorCatalog({ connector: {
    version, url: asset.browser_download_url, commit: data.target_commitish,
    sha256: asset.digest.slice(7), size: asset.size,
  } });
}

export async function readReleaseJson(response, maxBytes = maxMetadataBytes) {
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

async function isRateLimited(response) {
  if (response.status === 429 || response.headers.get('x-ratelimit-remaining') === '0') {
    await response.body?.cancel().catch(() => {});
    return true;
  }
  const data = await readReleaseJson(response, 8 * 1024).catch(() => null);
  return typeof data?.message === 'string' &&
    /^(API rate limit exceeded|You have exceeded a secondary rate limit)\b/i.test(data.message);
}

export async function fetchCatalog(feed = releaseFeed, signal) {
  const response = await fetch(releaseFeedUrl(feed), {
    credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal,
  });
  if (response.status === 200) return parseCatalog(await readReleaseJson(response));
  if ((response.status === 403 || response.status === 429) && await isRateLimited(response)) {
    throw Object.assign(Error('GitHub 发布查询已达到频率上限。'), { code: 'rate_limited' });
  }
  if (!response.bodyUsed) await response.body?.cancel().catch(() => {});
  // GitHub returns 404 for a release that is unavailable to anonymous readers.
  if (response.status === 404) return {};
  throw Error('无法读取正式版本。');
}
