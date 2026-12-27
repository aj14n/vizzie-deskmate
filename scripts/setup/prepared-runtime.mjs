import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import JSZip from 'jszip/dist/jszip.js';
import { fetchReleaseAsset, verifyAsset } from '../../bridge/doubao-update-proof.js';
import { updateFailure } from '../../bridge/doubao-update-issues.js';
import { releaseManifest } from '../../bridge/doubao-release-download.js';
import {
  optional,
  platform,
  privateDirectory,
  sha256,
  tar,
  writeFile,
  writeRecord,
} from '../doubao-files.mjs';

const exec = promisify(execFile);
const invalid = () => updateFailure('package_invalid');
const executable = process.platform === 'win32' ? 'node.exe' : 'node';

export async function fileMatches(file, hash) {
  const info = await optional(fs.lstat(file));
  return info?.isFile() && sha256(await fs.readFile(file)) === hash;
}

// A silent upgrade can precede the next panel release. Keep its exact
// platform script so that a later offline repair needs no download.
export async function cacheSetupLauncher(base, catalog, download) {
  const entry = catalog.scripts[platform];
  if (!entry) throw invalid();
  const folder = await privateDirectory(path.join(base, 'launchers'));
  const file = path.join(folder, entry.sha256 + (process.platform === 'win32' ? '.ps1' : '.sh'));
  if (await fileMatches(file, entry.sha256)) return;
  const bytes = download
    ? verifyAsset(entry, await download(catalog, entry))
    : await fetchReleaseAsset(catalog, entry);
  await writeFile(file, bytes);
}

export function runtimeDirectory(base, runtime) {
  return path.join(base, 'runtimes', platform + '-' + runtime.sha256);
}

// Reuse is keyed only by the authenticated Node archive on this platform.
// Never replace a binary that a committed or in-flight combination might use.
export async function stageNode(base, catalog, { source, download, development } = {}) {
  if (development) {
    const nodeSha256 = sha256(await fs.readFile(process.execPath));
    const dir = await privateDirectory(path.join(base, 'runtimes', 'dev-' + nodeSha256));
    const node = path.join(dir, path.basename(process.execPath));
    await fs.copyFile(process.execPath, node, fs.constants.COPYFILE_EXCL).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    return { node, nodeSha256 };
  }
  const runtime = catalog.platforms[platform];
  if (!runtime) throw invalid();
  const destination = runtimeDirectory(base, runtime);
  const directory = await privateDirectory(path.dirname(destination));
  const nodeSha256 = runtime.executableSha256;
  const cached = async dir => {
    const node = path.join(dir, executable);
    if (await fileMatches(node, nodeSha256)) return { node, nodeSha256 };
  };
  const existing = await optional(fs.lstat(destination));
  const primary = existing?.isDirectory() && await cached(destination);
  if (primary) return primary;
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith(path.basename(destination) + '-')) continue;
    const repaired = await cached(path.join(directory, entry.name));
    if (repaired) return repaired;
  }
  const stage = await fs.mkdtemp(path.join(directory, '.node-'));
  try {
    const archive = source || download
      ? verifyAsset(runtime, source ? await fs.readFile(source) : await download(catalog, runtime))
      : await fetchReleaseAsset(catalog, runtime);
    const zip = await JSZip.loadAsync(archive);
    if (Object.keys(zip.files).length !== 2 || !zip.file('LICENSE') || !zip.file(executable))
      throw invalid();
    const staged = path.join(stage, executable);
    if (source && (await fileMatches(process.execPath, nodeSha256))) {
      await fs.copyFile(process.execPath, staged, fs.constants.COPYFILE_EXCL);
      if (!(await fileMatches(staged, nodeSha256))) throw invalid();
    } else {
      const bytes = await zip.file(executable).async('nodebuffer');
      if (sha256(bytes) !== nodeSha256) throw invalid();
      await fs.writeFile(staged, bytes, { flag: 'wx', mode: 0o700 });
    }
    const license = await zip.file('LICENSE').async('nodebuffer');
    await fs.writeFile(path.join(stage, 'LICENSE'), license, {
      flag: 'wx',
      mode: 0o600,
    });
    // A damaged runtime may still be referenced by a previous combination.
    // Repair into a distinct directory instead of mutating that combination.
    const target = (await optional(fs.lstat(destination)))
      ? destination + '-' + path.basename(stage).slice(-6)
      : destination;
    await fs.rename(stage, target);
    return { node: path.join(target, executable), nodeSha256, nodeLicenseSha256: sha256(license) };
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

export async function releaseInventory(directory) {
  return releaseManifest(await fs.readFile(path.join(directory, 'release.json')));
}

export async function prepareDependencies(directory, version) {
  // Only the production archive is consumed here. Check it before extraction.
  // The complete on-disk inventory is checked by selfTest before any imports.
  const { files, proof, version: packaged } = await releaseInventory(directory);
  const archive = path.join(directory, 'production.zip');
  if (packaged !== version || !(await fileMatches(archive, files['production.zip']))) throw invalid();
  if (process.platform === 'linux')
    await exec('unzip', ['-qq', archive, '-d', directory], { timeout: 60000 });
  else await exec(tar, ['-xf', archive, '-C', directory], { timeout: 60000, windowsHide: true });
  await writeRecord(path.join(directory, '.prepared'), proof);
  return proof;
}

export async function selfTest(candidate) {
  const { node, nodeSha256, release, version, manifestHash } = candidate;
  if (!(await fileMatches(node, nodeSha256))) throw invalid();
  const inventory = await releaseInventory(release);
  if (inventory.version !== version || (manifestHash && inventory.proof.manifestHash !== manifestHash))
    throw invalid();
  for (const [file, digest] of Object.entries(inventory.files)) {
    if (!(await fileMatches(path.join(release, file), digest))) throw invalid();
  }
  // Only import the service and its actual graph. No port, account or data access.
  const { stdout } = await exec(
    node,
    [
      '--input-type=module',
      '-e',
      "import './bridge/doubao-server.js';import {VERSION} from './bridge/doubao-version.js';process.stdout.write(VERSION)",
    ],
    {
      cwd: release,
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, NODE_OPTIONS: '', NODE_PATH: '' },
    }
  );
  if (stdout !== version) throw invalid();
}
