import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { scratch } from './doubao-release-fixture.js';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { assertGenericPanel, figmaArtifactFiles, pluginId, readPanel, versionedPanel, writeArtifact } from '../scripts/figma-prepare.mjs';
import { DEFAULT_PLUGIN_ID, resolvePluginId, resolvePrivatePluginApi } from '../src/doubao-plugin-config.js';
import { stableFeed } from '../bridge/doubao-version.js';

const commit = 'abcd'.repeat(10);
const manifest = {
  ...JSON.parse(await fs.readFile(new URL('../public/manifest.json', import.meta.url))),
  id: pluginId, networkAccess: { allowedDomains: ['http://localhost:4322'] },
};

function artifact(html = stableFeed) {
  return {
    panel: {
      'manifest.json': Buffer.from(JSON.stringify(manifest)),
      'code.js': Buffer.from('console.log("canvas")'),
      'index.html': Buffer.from(html),
    },
  };
}

test('the built panel has one auditable message target matching the manifest', async () => {
  const panel = await readPanel(path.resolve('public-doubao'));
  const targets = [...panel['index.html'].toString().matchAll(/pluginId:"([^"]+)"/g)];
  assert.deepEqual(targets.map(match => match[1]), [JSON.parse(panel['manifest.json']).id]);
});

test('the packaged panel requires the registered plugin, stable channel and no Latest or REST API', async t => {
  const root = await scratch(t);
  const { panel } = artifact();
  for (const [name, bytes] of Object.entries(panel)) await fs.writeFile(path.join(root, name), bytes);
  assert.deepEqual(await readPanel(root), panel);
  for (const html of ['other',stableFeed + ' releases/latest/download/', stableFeed + ' https://api.github.com']) {
    await fs.writeFile(path.join(root, 'index.html'), html);
    await assert.rejects(readPanel(root), /正式更新清单/);
  }
  await fs.writeFile(path.join(root, 'index.html'), panel['index.html']);
  const setManifest = changes =>
    fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({ ...manifest, ...changes }));
  await setManifest({ id: pluginId + '0' });
  await assert.rejects(readPanel(root), /目标插件/);
  await setManifest({ networkAccess: { allowedDomains: ['https://api.github.com'] } });
  await assert.rejects(readPanel(root), /正式更新清单/);

  // The public release and organization paths read the same panel. Only
  // the public release must reject private flags and legacy installer links.
  const generic = () => readPanel(root, { publicRelease: true });
  await setManifest({ id: 'fixture-org' });
  await assert.rejects(generic(), /通用安装包/);
  for (const enablePrivatePluginApi of [true, false]) {
    await setManifest({ id: DEFAULT_PLUGIN_ID, enablePrivatePluginApi });
    await assert.rejects(generic(), /通用安装包/);
  }
  await setManifest({ id: DEFAULT_PLUGIN_ID });
  await generic();
  for (const name of ['code.js', 'index.html']) {
    await fs.appendFile(path.join(root, name), 'fixture-darwin-arm64.pkg');
    await assert.rejects(generic(), /通用安装包/);
    await fs.writeFile(path.join(root, name), panel[name]);
  }
});

test('portable output has verifiable hashes and safely reuses identical files', async t => {
  const root = await scratch(t);
  const bundle = artifact();
  const [output, repeated] = await Promise.all([writeArtifact(root, commit, bundle), writeArtifact(root, commit, bundle)]);
  assert.equal(repeated, output);
  assert.deepEqual((await fs.readdir(output)).sort(), [
    'BUILD.json', 'LICENSE', 'NOTICE.md', 'SHA256SUMS', 'THIRD_PARTY_NOTICES.md', 'code.js', 'index.html', 'manifest.json',
  ]);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(output, 'BUILD.json'), 'utf8')), {
    commit, pluginId, name: manifest.name, updateFeed: stableFeed,
  });
  const sums = await fs.readFile(path.join(output, 'SHA256SUMS'), 'utf8');
  for (const name of (await fs.readdir(output)).filter(name => name !== 'SHA256SUMS')) {
    const bytes = await fs.readFile(path.join(output, name));
    assert.ok(sums.split('\n').includes(createHash('sha256').update(bytes).digest('hex') + '  ' + name));
  }
  assert.deepEqual(await fs.readdir(root), [path.basename(output)]);
  await assert.rejects(writeArtifact(root, commit, artifact(stableFeed + '?different')), /原目录已保留/);
  assert.equal(await fs.readFile(path.join(output, 'index.html'), 'utf8'), stableFeed);
});

test('unrelated files at the output path are preserved', async t => {
  const root = await scratch(t);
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
