import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { nodePath, preparedDependencies, stagePreparedNode } from '../scripts/setup/prepared-runtime.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function fixture(t, platform) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd-prepared-fixture-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'unpacked');
  const base = path.join(root, 'application');
  const relativeNode = nodePath(platform.split('-')[0]);
  const wheels = ['wheels/first-cp313-cp313-fixture.whl', 'wheels/second-cp313-cp313-fixture.whl'];
  const files = {
    [relativeNode]: 'node binary fixture',
    'node/LICENSE': 'license fixture',
    'production.zip': 'production fixture',
    'python.tar.gz': 'python fixture',
    [wheels[0]]: 'first wheel fixture',
    [wheels[1]]: 'second wheel fixture',
  };
  async function write(name, bytes) {
    const target = path.join(source, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, bytes);
  }
  await Promise.all(Object.entries(files).map(([name, bytes]) => write('prepared/' + name, bytes)));
  const lock = 'lockfile fixture';
  const requirements = 'requirements fixture';
  await write('package-lock.json', lock);
  await write('scripts/doubao-python-requirements.txt', requirements);
  const metadata = JSON.stringify({
    schema: 1, platform, lockSha256: sha256(lock), requirementsSha256: sha256(requirements), wheels,
    files: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, sha256(bytes)])),
  });
  await write('prepared/runtime.json', metadata);
  return { base, source, write, digest: sha256(metadata) };
}

test('platform preparation stages Node in the install root and reuses byte-identical files', async t => {
  for (const platform of ['darwin-arm64', 'win32-x64']) await t.test(platform, async t => {
    const { source, base, digest } = await fixture(t, platform);
    const first = await stagePreparedNode(source, base, platform);
    assert.equal(first.digest, digest);
    assert.ok(first.node.startsWith(base + path.sep));
    assert.deepEqual(await stagePreparedNode(source, base, platform), first);
    assert.equal(await fs.readFile(first.node, 'utf8'), 'node binary fixture');
    const dependencies = await preparedDependencies(source, digest, platform);
    assert.equal(await fs.readFile(dependencies.productionArchive, 'utf8'), 'production fixture');
    assert.equal(await fs.readFile(dependencies.pythonArchive, 'utf8'), 'python fixture');
  });
});

test('prepared dependencies must match the platform, digest and actual bytes', async t => {
  const platform = 'darwin-arm64';
  const { source, write, digest } = await fixture(t, platform);
  assert.equal(await preparedDependencies(source), null);
  await assert.rejects(preparedDependencies(source, digest, 'win32-x64'), /校验/);
  await assert.rejects(preparedDependencies(source, '0'.repeat(64), platform), /校验/);
  await write('prepared/production.zip', 'different dependencies');
  await assert.rejects(preparedDependencies(source, digest, platform), /校验/);
});

for (const file of ['package-lock.json', 'scripts/doubao-python-requirements.txt']) {
  test('a changed ' + file + ' prevents staging the prepared runtime', async t => {
    const platform = 'darwin-arm64';
    const { base, source, write } = await fixture(t, platform);
    await write(file, 'different lockfile');
    await assert.rejects(stagePreparedNode(source, base, platform), /校验/);
  });
}

test('an existing runtime with changed executable bytes is never executed or replaced silently', async t => {
  const platform = 'darwin-arm64';
  const { base, source } = await fixture(t, platform);
  const { node } = await stagePreparedNode(source, base, platform);
  await fs.writeFile(node, 'changed');
  await assert.rejects(stagePreparedNode(source, base, platform), /校验/);
  assert.equal(await fs.readFile(node, 'utf8'), 'changed');
});
