import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import JSZip from 'jszip';
import { assertGenericPanel, figmaArtifactFiles, pluginId, readPanel, versionedPanel, writeArtifact } from '../scripts/figma-prepare.mjs';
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

test('Figma release numbers are stamped cleanly without mutating the source panel', async () => {
  const html = '<head></head><body>panel</body>';
  const { panel } = artifact(html);
  const numbered = versionedPanel(panel, 12);
  assert.match(numbered['index.html'].toString(), /<meta\s+name="vizzie-panel-version"\s+content="Ver\.12"\s*\/?\s*>/);
  assert.equal(panel['index.html'].toString(), html);
  for (const value of [0, -1, 1.5, '0.2.21', '12', null, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => versionedPanel(panel, value), /发布序号/);
  }
  const stale = artifact(html.replace('</head>', '<meta name="vizzie-panel-version" content="Ver.1"></head>'));
  assert.throws(() => versionedPanel(stale.panel, 12), /已包含版本/);
  assert.throws(() => versionedPanel(artifact('<body>no head</body>').panel, 12), /<\/head>/);
  assert.throws(() => assertGenericPanel(artifact('<meta name="vizzie-development">').panel), /开发面板/);
  const archive = await JSZip.loadAsync(await connectorArchive(panel));
  assert.equal(await archive.file('public-doubao/index.html').async('string'), html);
  assert.deepEqual(Object.keys(await figmaArtifactFiles(commit, artifact(html))).includes('SHA256SUMS'), true);
});

test('plugin ID and private plugin API flags resolve safely from environment', () => {
  assert.equal(resolvePluginId({}), DEFAULT_PLUGIN_ID);
  assert.equal(resolvePluginId({ VIZZIE_PLUGIN_ID: ' 123456789 ' }), '123456789');
  assert.throws(() => resolvePluginId({ VIZZIE_PLUGIN_ID: 'bad id!' }), /VIZZIE_PLUGIN_ID/);
  assert.equal(resolvePrivatePluginApi({}), false);
  assert.equal(resolvePrivatePluginApi({ VIZZIE_ENABLE_PRIVATE_PLUGIN_API: '1' }), true);
  assert.equal(resolvePrivatePluginApi({ VIZZIE_ENABLE_PRIVATE_PLUGIN_API: 'true' }), true);
});
