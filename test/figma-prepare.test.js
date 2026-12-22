import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { figmaArtifactFiles, pluginId, readExternalTeamConfig, readPanel, teamPanel, writeArtifact, writeTeamArtifact } from '../scripts/figma-prepare.mjs';
import { DEFAULT_PLUGIN_ID, resolvePluginId, resolvePrivatePluginApi } from '../src/doubao-plugin-config.js';
import { connectorArchive } from '../scripts/package-doubao.mjs';
import { setupAssets } from '../scripts/prepare-release.mjs';
import { VERSION } from '../bridge/doubao-version.js';
import { releaseFeed, setupFeed } from '../src/doubao-updates.js';

const online = 'https://example.test/stable/updates.json';
const commit = 'abcd'.repeat(10);
const manifest = {
  ...JSON.parse(await fs.readFile(new URL('../public/manifest.json', import.meta.url))),
  id: pluginId, networkAccess: { allowedDomains: [new URL(online).origin] },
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

test('the packaged panel needs both direct feeds and no REST API access', async t => {
  const root = await directory(t);
  const panel = artifact(releaseFeed + ' ' + setupFeed).panel;
  const local = { ...manifest, networkAccess: { allowedDomains: ['http://localhost:4322'] } };
  panel['manifest.json'] = Buffer.from(JSON.stringify(local));
  for (const [name, bytes] of Object.entries(panel)) await fs.writeFile(path.join(root, name), bytes);
  assert.deepEqual(await readPanel(root), panel);
  for (const html of [releaseFeed, setupFeed, releaseFeed + ' ' + setupFeed + ' https://api.github.com']) {
    await fs.writeFile(path.join(root, 'index.html'), html);
    await assert.rejects(readPanel(root), /正式更新清单/);
  }
  await fs.writeFile(path.join(root, 'index.html'), panel['index.html']);
  local.networkAccess.allowedDomains.push('https://api.github.com');
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify(local));
  await assert.rejects(readPanel(root), /正式更新清单/);
});

test('the setup manifest pins the exact archive bytes for both supported platforms', () => {
  const mac = Buffer.from('mac'), windows = Buffer.from('windows');
  const assets = setupAssets(mac, windows);
  const manifest = JSON.parse(assets['vizzie-setup.json']);
  assert.equal(manifest.version, VERSION);
  assert.deepEqual(Object.keys(manifest.platforms).sort(), ['darwin-arm64', 'win32-x64']);
  for (const [platform, bytes] of [['darwin-arm64', mac], ['win32-x64', windows]]) {
    const name = 'vizzie-deskmate-first-use-' + VERSION + '-' + platform + '.zip';
    assert.deepEqual(assets[name], bytes);
    assert.deepEqual(manifest.platforms[platform], {
      name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    });
  }
  assert.throws(() => setupAssets(mac, Buffer.alloc(0)), /不能为空/);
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

test('Figma release numbers are scoped to the numbered team panel', () => {
  const html = '<head></head><body>vizzie-team-config</body>';
  const { panel } = artifact(html);
  const config = { skillPackage: 'example.skill', enterpriseOnly: true };
  const numbered = teamPanel(panel, config, 12);
  const named = teamPanel(panel, config, 12, 'Demo "Tools" & <Beta>')['index.html'].toString();
  assert.ok(named.includes('name="vizzie-team-plugin" content="Demo &quot;Tools&quot; &amp; &lt;Beta>"'));
  assert.ok(!numbered['index.html'].includes('vizzie-team-plugin'));
  assert.match(numbered['index.html'].toString(), /<meta\s+name="vizzie-panel-version"\s+content="Ver\.12"\s*\/?\s*>/);
  assert.equal(panel['index.html'].toString(), html);
  assert.ok(!teamPanel(panel, config)['index.html'].includes('vizzie-panel-version'));
  for (const value of [0, -1, 1.5, '0.2.21', '12', null, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => teamPanel(panel, config, value), /发布序号/);
  }
  const stale = artifact(html.replace('</head>', '<meta name="vizzie-panel-version" content="Ver.1"></head>'));
  assert.throws(() => teamPanel(stale.panel, config, 12), /已包含版本/);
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
  const tag = teamHtml.match(/<script\s+id="vizzie-team-config"\s+type="application\/json">([^<]*)<\/script>\s*<\/head>/);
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
  const setup = createSetup();
  const assets = setupAssets(Buffer.from('mac'), Buffer.from('windows'));
  const challenge = createHash('sha256').update(setup.verifier).digest('hex');
  for (const [platform, file] of [['MacIntel', 'vizzie-setup.sh'], ['Win32', 'vizzie-setup.ps1']]) {
    const text = preparationInstruction({ setup, team: config, platform });
    assert.ok(text.includes('https://github.com/aj14n/vizzie-deskmate/releases/download/v' + VERSION + '/' + file));
    assert.ok(text.includes(createHash('sha256').update(assets[file]).digest('hex')));
    assert.equal(text.split(challenge).length, 2);
    assert.equal(text.match(/curl(?:\.exe)? -qfsSL/g).length, 1);
    assert.doesNotMatch(text, /<版本>|<平台>|api\.github\.com|vizzie-setup\.json/);
    const launcher = assets[file].toString();
    assert.ok(launcher.includes(setupFeed));
    assert.match(launcher, /--agent\s+--setup-challenge\s+\S+\s+--panel-config\s*$/m);
    assert.match(text, /知识包.*可选/);
    assert.match(text, /knowledge\.phase.*pending.*无需等待/);
    assert.match(text, /扫码.*手机.*确认/);
    assert.match(text, /重试.*完整安装命令/);
    assert.match(text, /仅当.*approved.*true.*10\s*分钟.*Figma/);
    assert.doesNotMatch(text, /提醒我.*启用团队插件/);
    for (const secret of [setup.verifier, team.skillPackage, native.updates.publicKey, '--skill-package', '--skill-version']) {
      assert.ok(!(text + launcher).includes(secret));
    }
  }
  assert.throws(() => preparationInstruction({ setup, team: config, platform: 'Linux' }), /桌面版/);
});
