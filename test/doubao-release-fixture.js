import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { once } from 'node:events';
import { randomInt, randomUUID } from 'node:crypto';
import { defaultLabel, writeRecord } from '../scripts/doubao-files.mjs';
import { VERSION } from '../bridge/doubao-version.js';
import {
  connectorName,
  platforms,
  runtimeName,
  scriptName,
} from '../bridge/doubao-update-proof.js';
import { json, sha256, zipFiles } from '../scripts/release-archive.mjs';

// Keep this small, independent inventory identical before and after dependency extraction.
const dependency = { 'node_modules/example/lib/installed.js': 'installed' };

export async function testRelease(version, extra = {}, change = () => {}) {
  const files = {
    'scripts/setup/first-install.mjs': 'entry',
    'scripts/install-doubao.mjs': 'install',
    'bridge/doubao-server.js': 'bridge',
    'production.zip': await zipFiles(dependency),
    ...extra,
  };
  const record = {
    product: 'vizzie-deskmate-doubao', version,
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)])),
  };
  change(record);
  return { ...files, 'release.json': json(record) };
}

export async function writeTestRelease(directory, { expanded = false } = {}) {
  const version = '0.2.27';
  const contents = await testRelease(version);
  if (expanded) Object.assign(contents, dependency);
  for (const [file, bytes] of Object.entries(contents)) {
    const target = path.join(directory, file);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
  }
  const setupSha256 = sha256(contents['scripts/setup/first-install.mjs']);
  return { version, proof: { manifestHash: sha256(contents['release.json']), setupSha256 } };
}

export function catalogFor(version, bytes = Buffer.from('connector'), minSupportedVersion = '0.2.27') {
  const asset = (name, data) => ({ name, size: data.length, sha256: sha256(data) });
  const node = '24.14.0';
  const runtimes = {}, scripts = {};
  for (const key of platforms) {
    runtimes[key] = {
      ...asset(runtimeName(node, key), 'archive'),
      version: node,
      executableSha256: sha256('node'),
    };
    scripts[key] = asset(scriptName(key), 'script');
  }
  return {
    schema: 1, version, minSupportedVersion, commit: 'a'.repeat(40),
    connector: asset(connectorName(version), bytes), platforms: runtimes, scripts,
  };
}

export async function scratch(t, prefix = 'vd-test-') {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(folder, { recursive: true, force: true }));
  return folder;
}

export async function freePort() {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = randomInt(20000, 40000);
    const sockets = [net.createServer(), net.createServer()];
    try {
      for (const [index, socket] of sockets.entries()) {
        socket.listen(port + index, '127.0.0.1');
        await once(socket, 'listening');
      }
      return port;
    } catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
    } finally {
      for (const socket of sockets) {
        if (socket.listening) await new Promise(resolve => socket.close(resolve));
      }
    }
  }
  throw Error('no free port pair');
}

export const pairingToken = 'b'.repeat(64);

// The opt-in OS job owns its real registration and uninstalls before cleanup.
export async function installationFiles(t, {
  legacy = false,
  live = false,
  label = defaultLabel + '.audit-' + randomUUID(),
} = {}) {
  const port = await freePort();
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd switch 设计 ')));
  const cleanup = () => fs.rm(base, { recursive: true, force: true });
  const data = path.join(base, 'data');
  const marker = path.join(base, 'installation.json');
  const registration = path.join(data, 'service-installation.json');
  await fs.mkdir(data);
  await fs.writeFile(path.join(data, 'pairing-token'), pairingToken, { mode: 0o600 });
  const old = {
    release: path.join(base, 'versions', 'previous'),
    binary: process.execPath,
    data,
    port,
    label,
    version: live ? VERSION : legacy ? '0.2.25' : '0.2.27',
    ...(!legacy && { node: process.execPath, managed: true, activationId: randomUUID() }),
  };
  const next = {
    ...old,
    managed: true,
    node: process.execPath,
    release: path.join(base, 'versions', 'next'),
    version: live ? VERSION.replace(/\d+$/, patch => String(Number(patch) + 1)) : '0.2.28',
    activationId: randomUUID(),
  };
  const register = record => writeRecord(registration, {
    root: data, port: record.port, label: record.label, node: process.execPath,
    entry: record.managed
      ? path.join(base, process.platform === 'win32' ? 'start-connector.ps1' : 'start-connector.sh')
      : path.join(record.release, 'bridge', 'doubao-server.js'),
  });
  if (t) {
    t.after(cleanup);
    await fs.mkdir(old.release, { recursive: true });
    await writeRecord(marker, old);
    await register(old);
  }
  return { base, data, marker, registration, old, next, cleanup, register };
}
