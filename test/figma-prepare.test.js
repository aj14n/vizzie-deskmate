import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { figmaArtifactFiles, pluginId, readExternalTeamConfig, readPanel, writeArtifact, writeTeamArtifact } from '../scripts/figma-prepare.mjs';
import { DEFAULT_PLUGIN_ID, resolvePluginId, resolvePrivatePluginApi } from '../src/doubao-plugin-config.js';
import { connectorArchive } from '../scripts/package-doubao.mjs';

const online = 'https://example.test/stable/updates.json';
const commit = 'abcd'.repeat(10);
const manifest = {
  id: pluginId, name: 'Vizzie Deskmate Local 设计同桌', main: 'code.js', ui: 'index.html',
  editorType: ['figma'], networkAccess: { allowedDomains: [new URL(online).origin] },
};

async function directory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-figma-prepare-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function artifact(html = online) {
  return {
    online,
    panel: {
      'manifest.json': Buffer.from(JSON.stringify(manifest)),
      'code.js': Buffer.from('console.log("canvas")'),
      'index.html': Buffer.from(html),
    },
  };
}

test('panel must match the registered plugin and production feed', async t => {
  const root = await directory(t);
  for (const [name, bytes] of Object.entries(artifact().panel)) await fs.writeFile(path.join(root, name), bytes);
  assert.deepEqual(await readPanel(root, online), artifact().panel);
  await fs.writeFile(path.join(root, 'index.html'), 'https://example.test/unrelated');
  await assert.rejects(readPanel(root, online), /正式更新清单/);
  await fs.writeFile(path.join(root, 'index.html'), online);
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({ ...manifest, id: pluginId + '0' }));
  await assert.rejects(readPanel(root, online), /目标插件/);
});

test('portable output has verifiable hashes and safely reuses identical files', async t => {
  const root = await directory(t);
  const bundle = artifact();
  const [output, repeated] = await Promise.all([writeArtifact(root, commit, bundle), writeArtifact(root, commit, bundle)]);
  assert.equal(repeated, output);
  assert.deepEqual((await fs.readdir(output)).sort(), [
    'BUILD.json', 'LICENSE', 'NOTICE.md', 'SHA256SUMS', 'THIRD_PARTY_NOTICES.md', 'code.js', 'index.html', 'manifest.json',
  ]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(output, 'BUILD.json'), 'utf8')), {
    commit, pluginId, name: manifest.name, updateFeed: online,
  });
  const sums = await fs.readFile(path.join(output, 'SHA256SUMS'), 'utf8');
  for (const name of (await fs.readdir(output)).filter(name => name !== 'SHA256SUMS')) {
    const bytes = await fs.readFile(path.join(output, name));
    assert.ok(sums.split('\n').includes(createHash('sha256').update(bytes).digest('hex') + '  ' + name));
  }
  assert.deepEqual(await fs.readdir(root), [path.basename(output)]);
  await assert.rejects(writeArtifact(root, commit, artifact(online + '?different')), /原目录已保留/);
  assert.equal(await fs.readFile(path.join(output, 'index.html'), 'utf8'), online);
});

test('unrelated files at the output path are preserved', async t => {
  const root = await directory(t);
  const existing = path.join(root, 'vizzie-deskmate-figma-' + commit);
  await fs.mkdir(existing);
  await fs.writeFile(path.join(existing, 'unrelated.txt'), 'leave this alone');
  await assert.rejects(writeArtifact(root, commit, artifact()), /包含其他文件/);
  assert.deepEqual(await fs.readdir(existing), ['unrelated.txt']);
});

test('team configuration must come from an external file with a valid package and HTTPS link', async t => {
  const root = await fs.realpath(await directory(t));
  const filename = path.join(root, 'team.json');
  const config = { skillPackage: 'example.private-skill', installUrl: 'https://example.test/install' };
  await fs.writeFile(filename, JSON.stringify(config));
  assert.deepEqual(await readExternalTeamConfig(filename), { config, directory: path.join(root, 'figma-team-release') });
  for (const value of [
    { ...config, installUrl: 'http://example.test/install' },
    { ...config, installUrl: 'https://user:password@example.test/install' },
    { ...config, skillPackage: '../examples' },
    { ...config, unexpected: true },
  ]) {
    await fs.writeFile(filename, JSON.stringify(value));
    await assert.rejects(readExternalTeamConfig(filename), /有效的 skillPackage/);
  }
  const malformed = 'fixture-private-value'.repeat(10);
  await fs.writeFile(filename, malformed);
  await assert.rejects(readExternalTeamConfig(filename), { message: '无法读取团队配置 JSON。' });
  await fs.writeFile(filename, ' '.repeat(16 * 1024 + 1));
  await assert.rejects(readExternalTeamConfig(filename), /16 KiB/);
  const repoFile = new URL('../package.json', import.meta.url);
  await assert.rejects(readExternalTeamConfig(repoFile), /源码目录之外/);
});

test('only the isolated team artifact receives the private config and its revised checksum', async t => {
  const root = await fs.realpath(await directory(t));
  const base = path.join(root, 'figma-team-release');
  const html = `<!doctype html><html><head></head><body><script>const configId = "vizzie-team-config"; const feed = "${online}";</script></body></html>`;
  const bundle = artifact(html);
  const input = { skillPackage: 'example.private-skill', installUrl: 'https://example.test/install#</script><script>bad</script>' };
  const [output, repeated] = await Promise.all([
    writeTeamArtifact(base, commit, bundle, input), writeTeamArtifact(base, commit, bundle, input),
  ]);
  assert.equal(output, repeated);
  const updated = await writeTeamArtifact(base, commit, bundle, { ...input, installUrl: 'https://example.test/next' });
  assert.notEqual(updated, output);
  assert.deepEqual((await fs.readdir(base)).sort(), [path.basename(output), path.basename(updated)].sort());
  const teamHtml = await fs.readFile(path.join(output, 'index.html'), 'utf8');
  const tag = teamHtml.match(/<script id="vizzie-team-config" type="application\/json">([^<]*)<\/script>\n<\/head>/);
  assert.deepEqual(JSON.parse(tag[1]), { skillPackage: input.skillPackage, installUrl: new URL(input.installUrl).href });
  assert.equal(teamHtml.replace(tag[0], '</head>'), html);
  assert.equal(bundle.panel['index.html'].toString(), html);
  const sums = await fs.readFile(path.join(output, 'SHA256SUMS'), 'utf8');
  assert.ok(sums.split('\n').includes(createHash('sha256').update(teamHtml).digest('hex') + '  index.html'));
  const teamBuild = JSON.parse(await fs.readFile(path.join(output, 'BUILD.json'), 'utf8'));
  assert.deepEqual(teamBuild, { commit, pluginId, name: manifest.name, updateFeed: online, variant: 'team' });
  for (const name of await fs.readdir(output)) {
    const file = path.join(output, name);
    if (process.platform !== 'win32') assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    if (name !== 'index.html') assert.ok(!(await fs.readFile(file, 'utf8')).includes(input.skillPackage));
  }
  if (process.platform !== 'win32') assert.equal((await fs.stat(base)).mode & 0o777, 0o700);
  await assert.rejects(readPanel(output, online), /通用制品不能包含团队配置/);
  const team = artifact(teamHtml);
  await assert.rejects(figmaArtifactFiles(commit, team), /通用制品不能包含团队配置/);
  await assert.rejects(connectorArchive(team.panel), /通用制品不能包含团队配置/);
  const archive = await JSZip.loadAsync(await connectorArchive(bundle.panel));
  assert.equal(await archive.file('public-doubao/index.html').async('string'), html);
  for (const entry of Object.values(archive.files)) {
    assert.ok(!(await entry.async('string')).includes(input.skillPackage));
  }
  await assert.rejects(writeTeamArtifact(base, commit, artifact(html.replace('vizzie-team-config', 'legacy')), input), /未支持团队配置/);
});

test('plugin ID and private plugin API flags resolve safely from environment', () => {
  assert.equal(resolvePluginId({}), DEFAULT_PLUGIN_ID);
  assert.equal(resolvePluginId({ VIZZIE_PLUGIN_ID: ' 123456789 ' }), '123456789');
  assert.throws(() => resolvePluginId({ VIZZIE_PLUGIN_ID: 'bad id!' }), /VIZZIE_PLUGIN_ID/);
  assert.equal(resolvePrivatePluginApi({}), false);
  assert.equal(resolvePrivatePluginApi({ VIZZIE_ENABLE_PRIVATE_PLUGIN_API: '1' }), true);
  assert.equal(resolvePrivatePluginApi({ VIZZIE_ENABLE_PRIVATE_PLUGIN_API: 'true' }), true);
});

test('organization builds require a public verification policy and keep it out of the setup instruction', async t => {
  const { preparationInstruction, createSetup } = await import('../src/doubao-onboarding.js');
  const dir = await directory(t), file = path.join(dir, 'team.json');
  const catalog = path.join(dir, 'native-skills.json');
  const team = { enterpriseOnly: true, skillPackage: 'private-example' };
  const native = { name: team.skillPackage, version: '1.0.0', skills: { example: 'a'.repeat(64) },
    updates: { anchor: 'example', ids: { example: '123456789' }, publicKey: 'b'.repeat(64) } };
  await fs.writeFile(file, JSON.stringify(team));
  await assert.rejects(readExternalTeamConfig(file), /native-skills/);
  await fs.writeFile(catalog, JSON.stringify({ ...native, privateKey: 'never' }));
  await assert.rejects(readExternalTeamConfig(file), /native-skills/);
  await fs.writeFile(catalog, JSON.stringify(native));
  const { config } = await readExternalTeamConfig(file);
  assert.deepEqual(config, { ...team, configRevision: 1, native });
  const setup = createSetup(), text = preparationInstruction({ setup, team: config });
  assert.match(text, /releases\/latest/);
  assert.match(text, /first-use-/);
  assert.match(text, /--panel-config/);
  for (const secret of [setup.verifier, team.skillPackage, native.updates.publicKey, '--skill-package', '--skill-version']) {
    assert.ok(!text.includes(secret));
  }
});
