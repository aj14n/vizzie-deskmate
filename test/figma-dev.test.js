import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { VERSION } from '../bridge/doubao-version.js';
import buildConfigs from '../rollup.config.mjs';
import { prepareDevBuild } from '../scripts/figma-dev.mjs';
import { connectorArchive } from '../scripts/package-doubao.mjs';
import { json, sha256, zipFiles } from '../scripts/release-archive.mjs';
import { CONNECTOR_PORT, DEV_SETUP } from '../src/doubao-plugin-config.js';

async function fixture(t, version = VERSION, extras = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-dev-build-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bytes = await zipFiles({
    'release.json': json({ product: 'vizzie-deskmate-doubao', version }),
    'Install.command': 'Mac', 'Install.cmd': 'Windows', ...extras,
  });
  const filename = 'local.zip', hash = sha256(bytes), archive = path.join(root, filename);
  await fs.writeFile(archive, bytes);
  await fs.writeFile(path.join(root, 'SHA256SUMS'), hash + '  ' + filename + '\n');
  return { root, hash, archive };
}

test('local plugin isolates the manifest, bootstrap and team config from generic release artifacts', async t => {
  const { root, hash, archive } = await fixture(t);
  const file = path.join(root, 'team.json');
  const team = { skillPackage: 'example', installUrl: 'https://example.test/install', minimumSkillVersion: '0.3.4' };
  await fs.writeFile(file, json(team));
  const args = ['--archive', archive, '--team-config', file, '--plugin-id', 'vizzie-deskmate-dev-test'];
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
  await fs.writeFile(path.join(development.staging, 'code.js'), '/* plugin */');
  await fs.writeFile(path.join(development.staging, 'index.html'), '<head></head><body>vizzie-team-config</body>');
  const directory = path.join(root, 'output', 'figma-dev');
  assert.deepEqual(await development.writePanel(), {
    manifest: path.join(directory, 'manifest.json'), pluginId: 'vizzie-deskmate-dev-test', port: 4332, version: VERSION, team: true,
  });
  const manifest = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json')));
  assert.equal(manifest.id, 'vizzie-deskmate-dev-test');
  assert.equal(manifest.enablePrivatePluginApi, true);
  assert.deepEqual(manifest.networkAccess.allowedDomains.filter(d => d.includes('localhost')).sort(), [
    'http://localhost:4332', 'ws://localhost:4332',
  ]);
  const html = await fs.readFile(path.join(directory, 'index.html'), 'utf8');
  assert.ok(html.includes(JSON.stringify(team)));
  // Even a development panel without a team tag must never enter a connector archive.
  await assert.rejects(connectorArchive({ 'index.html': html.replace(/<script.*<\/script>/, '') }), /开发面板/);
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

test('a private installer requires matching external team settings and accepts a per-file checksum', async t => {
  const config = { skillPackage: 'example', installUrl: 'https://example.test/install' };
  const { root, archive } = await fixture(t, VERSION, { 'team-source/team.json': json(config) });
  await fs.rename(path.join(root, 'SHA256SUMS'), archive + '.sha256');
  const file = path.join(root, 'external.json');
  const build = () => prepareDevBuild(['--archive', archive, '--team-config', file], root);
  await assert.rejects(prepareDevBuild(['--archive', archive], root), /团队安装包/);
  await fs.writeFile(file, json({ ...config, skillPackage: 'other' }));
  await assert.rejects(build(), /团队安装包/);
  await fs.writeFile(file, json({ ...config, minimumSkillVersion: '0.3.4' }));
  assert.equal((await build()).port, 4332);
});
