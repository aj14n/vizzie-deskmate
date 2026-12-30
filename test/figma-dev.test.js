import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { scratch, testRelease } from './doubao-release-fixture.js';
import path from 'node:path';
import test from 'node:test';
import { VERSION } from '../bridge/doubao-version.js';
import buildConfigs from '../rollup.config.mjs';
import { prepareDevBuild } from '../scripts/figma-dev.mjs';
import { sha256, zipFiles } from '../scripts/release-archive.mjs';
import { CONNECTOR_PORT, DEV_SETUP } from '../src/doubao-plugin-config.js';

async function fixture(t, version = VERSION) {
  const root = await scratch(t, 'vd-dev-build-');
  const bytes = await zipFiles(await testRelease(version));
  const filename = 'local.zip', hash = sha256(bytes), archive = path.join(root, filename);
  await fs.writeFile(archive, bytes);
  await fs.writeFile(path.join(root, 'SHA256SUMS'), hash + '  ' + filename + '\n');
  return { root, hash, archive };
}

test('local plugin isolates the manifest and bootstrap from generic release artifacts', async t => {
  const { root, hash, archive } = await fixture(t);
  const args = ['--archive', archive, '--plugin-id', 'vizzie-deskmate-dev-test'];
  const development = await prepareDevBuild(args, root);
  const [ui] = buildConfigs({ development });
  assert.equal(CONNECTOR_PORT, 4322);
  assert.equal(DEV_SETUP, null);
  assert.equal(development.port, 4332);
  assert.ok(Math.abs(development.port - CONNECTOR_PORT) > 1, 'maintenance ports must stay available');
  assert.ok(ui.output.file.startsWith(development.staging + '/'));
  const config = ui.plugins.find(p => p.name === 'vizzie-plugin-config').load(path.resolve('src/doubao-plugin-config.js'));
  const { PLUGIN_ID, CONNECTOR_PORT: port, DEV_SETUP: setup } =
    await import('data:text/javascript,' + encodeURIComponent(config));
  assert.equal(PLUGIN_ID, development.pluginId);
  assert.equal(port, 4332);
  assert.ok(setup.instructions.includes(hash));
  assert.ok(setup.instructions.includes(await fs.realpath(archive)));
  assert.match(setup.command, /VIZZIE_DOUBAO_PORT=['"]?4332/);
  assert.ok(setup.command.includes('com.vizzie.deskmate.doubao.dev-4332'));
  assert.ok(setup.command.includes('VIZZIE_INSTALL_ROOT='));
  assert.ok(setup.command.includes('VIZZIE_DOUBAO_DATA='));
  if (process.platform === 'win32') {
    const verify = setup.command.indexOf('Get-FileHash');
    assert.ok(verify > 0 && verify < setup.command.indexOf('tar.exe -xf dev.zip'));
    assert.ok(setup.command.includes(hash));
    assert.ok(setup.command.includes("Join-Path $env:LOCALAPPDATA 'doubao_cli\\app\\current\\doubao.exe'"));
    assert.ok(setup.command.includes('Test-Path -LiteralPath $cli -PathType Leaf'));
    assert.match(setup.suffix, /finally .*Pop-Location/);
  }
  await fs.writeFile(path.join(development.staging, 'code.js'), '/* plugin */');
  await fs.writeFile(path.join(development.staging, 'index.html'), '<head></head><body>panel</body>');
  const directory = path.join(root, 'output', 'figma-dev');
  assert.deepEqual(await development.writePanel(), {
    manifest: path.join(directory, 'manifest.json'), pluginId: 'vizzie-deskmate-dev-test', port: 4332, version: VERSION,
  });
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json')));
  assert.equal(manifest.id, 'vizzie-deskmate-dev-test');
  assert.equal(manifest.enablePrivatePluginApi, true);
  assert.deepEqual(manifest.networkAccess.allowedDomains.filter(d => d.includes('localhost')).sort(), [
    'http://localhost:4332', 'http://localhost:4333', 'ws://localhost:4332',
  ]);
  const html = await fs.readFile(path.join(directory, 'index.html'), 'utf8');
  assert.ok(html.includes('<meta name="vizzie-development">'));
  await assert.rejects(fs.stat(path.join(root, 'public-doubao')), { code: 'ENOENT' });
  await assert.rejects(prepareDevBuild(['--archive', archive], root), /其他插件/);
});

test('development builds fail before packaging an unverified, stale or misdirected candidate', async t => {
  const { root, archive } = await fixture(t, '0.0.0');
  const build = (...args) => prepareDevBuild(['--archive', archive, ...args], root);
  await assert.rejects(build('--output', '../public-doubao'), /单个目录/);
  await assert.rejects(build('--plugin-id', '123456'), /独立/);
  await assert.rejects(build(), /需要版本/);
  await fs.appendFile(archive, 'changed');
  await assert.rejects(build(), /SHA-256/);
  await assert.rejects(fs.stat(path.join(root, 'output')), { code: 'ENOENT' });
});
