import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  cacheSetupLauncher,
  prepareDependencies,
  stageNode,
} from '../scripts/setup/prepared-runtime.mjs';
import { platform } from '../scripts/doubao-files.mjs';
import { scratch } from './scratch.js';
import { catalogFor, writeTestRelease } from './doubao-release-fixture.js';
import { sha256, zipFiles } from '../scripts/release-archive.mjs';

test('Node reuse survives unrelated connector changes and never overwrites a corrupted in-use runtime', async (t) => {
  const base = scratch(t, 'vd-node-');
  const archive = await zipFiles({
    [process.platform === 'win32' ? 'node.exe' : 'node']: 'node',
    LICENSE: 'node license',
  });
  const catalog = catalogFor('1.2.3');
  catalog.platforms[platform] = {
    sha256: sha256(archive),
    size: archive.length,
    executableSha256: sha256('node'),
  };
  const download = t.mock.fn(() => archive);
  const fresh = await stageNode(base, catalog, { download });
  assert.equal(download.mock.callCount(), 1);
  assert.equal(await fs.readFile(fresh.node, 'utf8'), 'node');
  assert.equal(
    await fs.readFile(path.join(path.dirname(fresh.node), 'LICENSE'), 'utf8'),
    'node license'
  );
  catalog.version = '1.2.4';
  const reused = await stageNode(base, catalog, { download: assert.fail });
  assert.equal(reused.node, fresh.node);
  await fs.writeFile(fresh.node, 'changed');
  await assert.rejects(stageNode(base, catalog, { download: () => Buffer.from('invalid') }), {
    issue: 'package_invalid',
  });
  const repaired = await stageNode(base, catalog, { download: () => archive });
  assert.notEqual(repaired.node, fresh.node);
  assert.equal(await fs.readFile(fresh.node, 'utf8'), 'changed');
  assert.equal(await fs.readFile(repaired.node, 'utf8'), 'node');
  assert.equal((await stageNode(base, catalog, { download: assert.fail })).node, repaired.node);
});

test('a candidate extracts dependencies only from its verified production archive', async (t) => {
  const directory = scratch(t);
  const { version, proof } = await writeTestRelease(directory);
  const archive = path.join(directory, 'production.zip');
  const bytes = await fs.readFile(archive);
  await fs.appendFile(archive, 'changed');
  await assert.rejects(prepareDependencies(directory, version), { issue: 'package_invalid' });
  await assert.rejects(fs.stat(path.join(directory, 'node_modules')), { code: 'ENOENT' });

  await fs.writeFile(archive, bytes);
  assert.deepEqual(await prepareDependencies(directory, version), proof);
  assert.equal(
    await fs.readFile(path.join(directory, 'node_modules/example/lib/installed.js'), 'utf8'),
    'installed'
  );
  assert.ok((await fs.readFile(archive)).equals(bytes));
});

test('background setup keeps the approved platform launcher for offline recovery, never reuses altered bytes', async (t) => {
  const base = scratch(t, 'vd-launcher-');
  const bytes = Buffer.from('launcher');
  const entry = { size: bytes.length, sha256: sha256(bytes) };
  const catalog = { scripts: { [platform]: entry } };
  const file = path.join(
    base,
    'launchers',
    entry.sha256 + (process.platform === 'win32' ? '.ps1' : '.sh')
  );
  await cacheSetupLauncher(base, catalog, () => bytes);
  assert.deepEqual(await fs.readFile(file), bytes);
  await cacheSetupLauncher(base, catalog, assert.fail);
  await fs.writeFile(file, 'modified');
  await assert.rejects(
    cacheSetupLauncher(base, catalog, () => Buffer.from('untrusted')),
    { issue: 'package_invalid' }
  );
  await cacheSetupLauncher(base, catalog, () => bytes);
  assert.ok((await fs.readFile(file)).equals(bytes));
});
