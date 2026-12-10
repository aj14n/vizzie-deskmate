import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { checkUpdateSpace, isUpdateIssue, publicUpdateFailure, updateFailure } from './doubao-update-issues.js';
import { currentConnectorRelease, fetchConnectorAsset } from './doubao-update-proof.js';
import { resolvePluginId } from '../src/doubao-plugin-config.js';

const maxFiles = 256;
const maxFile = 12 * 1024 * 1024;
const maxUnpacked = 40 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const corrupt = () => updateFailure('package_invalid');

async function downloadArchive(release) {
  try {
    const response = await fetchConnectorAsset(release.version, AbortSignal.timeout(90000));
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw updateFailure(response.status === 404 || response.status === 410 ? 'package_pending' : 'network');
    }
    return await readArchive(response, release.size);
  } catch (error) {
    throw isUpdateIssue(error?.issue) ? error : updateFailure('network');
  }
}

async function readArchive(response, expectedBytes) {
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    if (Number(response.headers.get('content-length')) > expectedBytes) throw corrupt();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > expectedBytes) throw corrupt();
      chunks.push(value);
    }
    if (size !== expectedBytes) throw corrupt();
    return Buffer.concat(chunks, size);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function safeFile(name) {
  return name.length <= 200 && name.split('/').every(part => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part) &&
    !part.endsWith('.') && !/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));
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

async function unpack(release, zip, destination) {
  if (zip.length !== release.size || hash(zip) !== release.sha256) throw corrupt();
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
    const record = JSON.parse(manifestBytes);
    if (record.product !== 'vizzie-deskmate-doubao' || record.version !== release.version ||
      record.pluginId !== resolvePluginId() || !record.files || Array.isArray(record.files) ||
      typeof record.files !== 'object' || Object.keys(record.files).length !== entries.length - 1 ||
      !Object.hasOwn(record.files, 'scripts/install-doubao.mjs')) throw corrupt();
    let total = manifestBytes.length;
    for (const file of entries) {
      if (file.name === 'release.json') continue;
      if (!Object.hasOwn(record.files, file.name) || !/^[a-f0-9]{64}$/.test(record.files[file.name])) throw corrupt();
      const contents = await inflate(file, Math.min(maxFile, maxUnpacked - total));
      total += contents.length;
      if (hash(contents) !== record.files[file.name]) throw corrupt();
      const output = path.join(dir, file.name);
      await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      await fs.writeFile(output, contents, { flag: 'wx', mode: 0o600 });
    }
    await fs.writeFile(path.join(dir, 'release.json'), manifestBytes, { flag: 'wx', mode: 0o600 });
    const { version, commit, sha256 } = release;
    await fs.writeFile(dir + '.proof.json', JSON.stringify({version,commit,sha256}), { flag:'wx', mode:0o600 });
    return dir;
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true });
    if ((error.code && /^E[A-Z]+$/.test(error.code)) || isUpdateIssue(error.issue)) throw publicUpdateFailure(error);
    throw corrupt();
  }
}

export async function prepareConnectorRelease(version, destination) {
  const release = await currentConnectorRelease(version);
  const archive = await downloadArchive(release);
  return unpack(release, archive, destination);
}

export async function prepareLocalConnectorRelease(version, destination, archiveFile) {
  const release = await currentConnectorRelease(version);
  const file = await fs.open(archiveFile, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size !== release.size) throw corrupt();
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const result = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!result.bytesRead) throw corrupt();
      offset += result.bytesRead;
    }
    return await unpack(release, bytes, destination);
  } finally { await file.close(); }
}
