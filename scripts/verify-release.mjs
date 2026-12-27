// Release-time read-only checks. The installed updater has no dependency on
// GitHub's API or on the two frozen Latest entry points.
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { releasesPage, stableFeed } from '../bridge/doubao-version.js';
import { connectorName, fetchReleaseAsset, readBytes, releaseAssets, tagged } from '../bridge/doubao-update-proof.js';
import { sha256 } from './doubao-files.mjs';

// The build and both anonymous audits must walk the same validated set.
// This module also runs before npm ci, so it cannot import the packager.
export const catalogName = 'vizzie-stable.json';
const legacyVersion = '0.2.25';

async function download(url, redirect = 'follow', timeout = 30000) {
  const response = await fetch(url, {
    redirect,
    credentials: 'omit',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(timeout),
  });
  if (redirect === 'manual') return response;
  if (!response.ok || !response.url.startsWith('https://') || !response.body)
    throw Error('无法匿名读取 ' + path.basename(new URL(url).pathname) + '。');
  return response;
}

// Exact anonymous 0.2.25 release bytes. Comparing two observations alone
// would accept an already changed Latest if the same wrong files stayed up.
const legacyManifests = {
  'vizzie-release.json': '7468ecaf041c450b2ce09182ead3ef0643f5b211258e8e1c9f3cf0f6674ef5f8',
  'vizzie-setup.json': '004ce57b02b626431135092219ad3baf6f69edb9b239acc4f3885d1dc3826612',
};
const fixedScripts = [
  {
    name: 'vizzie-setup.sh',
    size: 1900,
    sha256: 'a542dfd82a02de9a3a21b0e6993a890472cea3341d2cb7e37448c6142d03f5d4',
  },
  {
    name: 'vizzie-setup.ps1',
    size: 2457,
    sha256: '89a6e5a51f1af13c904b00319aeff50a866f36fae9e34947d6f0cb93b90c6261',
  },
];

export async function verifyLegacyAsset({ name, size, sha256: expected }) {
  const response = await download(tagged(legacyVersion, name), 'follow', 180000);
  const digest = createHash('sha256');
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > size) throw Error('旧版制品大小已变化。');
    digest.update(chunk);
  }
  if (length !== size || digest.digest('hex') !== expected)
    throw Error('旧版制品与已核准版本不匹配。');
}

export async function verifyLegacy(verifyAsset = verifyLegacyAsset) {
  const targets = [...fixedScripts];
  for (const [name, expected] of Object.entries(legacyManifests)) {
    const first = await download(releasesPage + '/latest/download/' + name, 'manual');
    await first.body?.cancel();
    const url = tagged(legacyVersion, name);
    if (
      ![301, 302, 303, 307, 308].includes(first.status) ||
      first.headers.get('location') !== url
    ) {
      throw Error('旧版 Latest 跳转发生变化。');
    }
    const response = await download(url);
    const bytes = await readBytes(response, 8192, false);
    if (sha256(bytes) !== expected) throw Error('旧版清单与已核准版本不匹配。');
    const record = JSON.parse(bytes);
    if (name === 'vizzie-release.json') {
      targets.push({ name: connectorName(legacyVersion), size: record.size, sha256: record.sha256 });
    } else targets.push(...Object.values(record.platforms));
  }
  for (const item of targets) await verifyAsset(item);
  return Object.values(legacyManifests).join('.');
}

export async function verifyPublished(bytes, { branch = false } = {}) {
  const catalog = JSON.parse(bytes);
  const assets = releaseAssets(catalog);
  const url = branch
    ? stableFeed + '?verify=' + Date.now()
    : tagged(catalog.version, catalogName);
  const response = await download(url, branch ? 'error' : 'follow');
  if (!(await readBytes(response, 8192, false)).equals(bytes))
    throw Error('公开清单与已核准制品不匹配。');
  for (const entry of assets) await fetchReleaseAsset(catalog, entry);
}

if (process.argv[1] === import.meta.filename) {
  const [file, expected, source] = process.argv.slice(2);
  const proof = await verifyLegacy();
  if (expected && expected !== proof) throw Error('旧版首装或更新入口已变化。');
  if (file) await verifyPublished(await fs.readFile(file), { branch: source === 'branch' });
  console.log(proof);
}
