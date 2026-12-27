import { sha256 } from '../scripts/doubao-files.mjs';
import { isVersion } from './doubao-version.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip/dist/jszip.js';
import { checkUpdateSpace, isUpdateIssue, publicUpdateFailure, updateFailure } from './doubao-update-issues.js';
import { fetchReleaseAsset, verifyAsset } from './doubao-update-proof.js';

const maxFiles = 256;
const maxFile = 32 * 1024 * 1024;
const maxUnpacked = 64 * 1024 * 1024;
const corrupt = () => updateFailure('package_invalid');

function safeFile(name) {
  return name.length <= 200 && name.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part) &&
    !part.endsWith('.') && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));
}

// Extraction, preflight and retirement use the same file inventory.
export function releaseManifest(contents) {
  const { product, version, files } = JSON.parse(contents);
  if (product !== 'vizzie-deskmate-doubao' || !isVersion(version) ||
      !files || typeof files !== 'object' || Array.isArray(files)) throw corrupt();
  for (const [name, digest] of Object.entries(files)) {
    if (!safeFile(name) || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw corrupt();
  }
  const setupSha256 = files['scripts/setup/first-install.mjs'];
  if (!setupSha256 || !files['scripts/install-doubao.mjs'] || !files['production.zip'] ||
      !files['bridge/doubao-server.js']) throw corrupt();
  return { version, files, proof: { manifestHash: sha256(contents), setupSha256 } };
}

async function inflate(entry, limit) {
  if (limit <= 0) throw corrupt();
  let size = 0;
  const chunks = [];
  return new Promise((resolve, reject) => {
    const stream = entry.internalStream('uint8array');
    stream.on('data', chunk => {
      size += chunk.length;
      if (size > limit) {
        stream.pause();
        reject(corrupt());
      } else {
        chunks.push(chunk);
      }
    });
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks, size)));
    stream.resume();
  });
}

export async function prepareConnectorRelease(catalog, destination, source) {
  const zip = source
    ? verifyAsset(catalog.connector, await fs.readFile(source))
    : await fetchReleaseAsset(catalog, catalog.connector);
  if (!path.isAbsolute(destination)) throw Error('更新暂存目录必须是绝对路径。');
  const dir = await fs.mkdtemp(path.join(destination, 'verified-'));
  try {
    // The publisher emits a single-disk ZIP without a comment or ZIP64 records.
    // Bound the central directory count before JSZip allocates entry objects.
    const end = zip.length - 22;
    if (end < 0 || zip.readUInt32LE(end) !== 0x06054b50 || zip.readUInt32LE(end + 4) !== 0 ||
        zip.readUInt16LE(end + 20) !== 0) throw corrupt();
    const count = zip.readUInt16LE(end + 10);
    if (!count || count > maxFiles || zip.readUInt16LE(end + 8) !== count) throw corrupt();
    const centralStart = zip.readUInt32LE(end + 16);
    if (centralStart + zip.readUInt32LE(end + 12) !== end) throw corrupt();
    let cursor = centralStart, declaredTotal = 0;
    for (let index = 0; index < count; index++) {
      if (cursor + 46 > end || zip.readUInt32LE(cursor) !== 0x02014b50) throw corrupt();
      const declared = zip.readUInt32LE(cursor + 24);
      declaredTotal += declared;
      if (declared > maxFile || declaredTotal > maxUnpacked) throw corrupt();
      cursor += 46 + zip.readUInt16LE(cursor + 28) + zip.readUInt16LE(cursor + 30) + zip.readUInt16LE(cursor + 32);
    }
    if (cursor !== end) throw corrupt();
    const archive = await JSZip.loadAsync(zip);
    const entries = Object.values(archive.files);
    if (entries.length !== count) throw corrupt();
    const names = new Set();
    for (const entry of entries) {
      const name = entry.name, folded = name.toLowerCase();
      const type = typeof entry.unixPermissions === 'number' ? entry.unixPermissions & 0o170000 : 0;
      if (entry.dir || entry.unsafeOriginalName !== name || !safeFile(name) || names.has(folded) ||
        (type && type !== 0o100000)) throw corrupt();
      names.add(folded);
    }
    await checkUpdateSpace(dir, declaredTotal, fs.statfs);
    const manifest = archive.file('release.json');
    if (!manifest) throw corrupt();
    const manifestBytes = await inflate(manifest, 128 * 1024);
    const record = releaseManifest(manifestBytes);
    if (record.version !== catalog.version || Object.keys(record.files).length !== entries.length - 1) throw corrupt();
    let total = manifestBytes.length;
    for (const file of entries) {
      if (file.name === 'release.json') continue;
      if (!Object.hasOwn(record.files, file.name)) throw corrupt();
      const contents = await inflate(file, Math.min(maxFile, maxUnpacked - total));
      total += contents.length;
      if (sha256(contents) !== record.files[file.name]) throw corrupt();
      const output = path.join(dir, file.name);
      await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      await fs.writeFile(output, contents, { flag: 'wx', mode: 0o600 });
    }
    await fs.writeFile(path.join(dir, 'release.json'), manifestBytes, { flag: 'wx', mode: 0o600 });
    return dir;
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    if ((error.code && /^E[A-Z]+$/.test(error.code)) || isUpdateIssue(error.issue)) throw publicUpdateFailure(error);
    throw corrupt();
  }
}
