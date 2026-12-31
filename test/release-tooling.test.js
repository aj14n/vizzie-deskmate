import test from 'node:test';
import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { archiveDependencies } from '../scripts/package-doubao.mjs';
import assert from 'node:assert/strict';
import {
  releaseChecksums,
  releaseFiles,
  releaseFloor,
  catalogName,
} from '../scripts/prepare-release.mjs';
import { json, sha256 } from '../scripts/release-archive.mjs';
import { nodeExecutableSha256 } from '../scripts/package-node.mjs';
import { scratch } from './scratch.js';
import { catalogFor } from './doubao-release-fixture.js';
import { verifyLegacy, verifyLegacyAsset, verifyPublished } from '../scripts/verify-release.mjs';
import { bootstrapFiles } from '../src/doubao-bootstrap.js';
import { releasesPage, stableFeed, VERSION } from '../bridge/doubao-version.js';
import { assertPublicBuildEnvironment } from '../scripts/figma-prepare.mjs';
test('public builds reject inherited organization settings and the optional installer switch', () => {
  assertPublicBuildEnvironment({});
  for (const key of [
    'VIZZIE_PLUGIN_ID',
    'VIZZIE_ENABLE_PRIVATE_PLUGIN_API',
    'VIZZIE_MAC_INSTALLER',
  ]) {
    assert.throws(() => assertPublicBuildEnvironment({ [key]: '1' }), new RegExp(key));
  }
});

test('production dependencies omit build artifacts and reject local data before compression', async t => {
  const directory = scratch(t, 'vd-production-fixture-');
  const module = path.join(directory, 'example');
  await fs.mkdir(module);
  const local = path.posix.join('/', 'Users', 'fixture', 'docs');
  const header = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
  await fs.mkdir(path.join(module, 'examples'));
  for (const file of ['.jekyll-metadata', 'index.ts', 'index.d.ts', 'index.d.cts', 'index.d.mts', 'index.js.map', 'examples/demo.js'])
    await fs.writeFile(path.join(module, file), local);
  await fs.writeFile(path.join(module, 'LICENSE'), 'License text');
  await fs.writeFile(path.join(module, 'index.js'), JSON.stringify(header));
  const archive = await JSZip.loadAsync(await archiveDependencies(directory));
  assert.deepEqual(Object.keys(archive.files), ['node_modules/example/LICENSE', 'node_modules/example/index.js']);
  assert.equal(await archive.file('node_modules/example/LICENSE').async('string'), 'License text');
  for (const sample of [local, header + '\n' + 'A'.repeat(32)]) {
    await fs.writeFile(path.join(module, 'map.txt'), sample);
    await assert.rejects(archiveDependencies(directory), /未脱敏.*example\/map\.txt/);
  }
});

const fixture = () =>
  releaseFiles('a'.repeat(40), {
    previous: catalogFor('0.2.27'),
    connector: async () => Buffer.from('connector'),
    runtime: async (platform) => ({
      bytes: Buffer.from(platform),
      executableSha256: nodeExecutableSha256(platform),
    }),
  });

test('the release manifest is authoritative for every byte and every asset, with no legacy or extra files', async () => {
  const files = await fixture();
  const checksums = releaseChecksums(files);
  for (const [name, bytes] of Object.entries(files)) {
    assert.equal(checksums[name], sha256(bytes));
    assert.doesNotMatch(name, /migration|\.pkg$|first-use|figma|vizzie-(setup|release)\.json/);
  }
  for (const [name, source] of Object.entries(bootstrapFiles))
    assert.ok(files[name].equals(Buffer.from(source)));
  assert.throws(() => releaseChecksums({ ...files, 'vizzie-setup.sh': Buffer.from('changed') }));
  assert.throws(() => releaseChecksums({ ...files, 'extra.zip': Buffer.from('extra') }));
  const expected = {
    commit: 'a'.repeat(40),
    kind: 'ordinary',
    previous: catalogFor('0.2.26', undefined, '0.2.26'),
  };
  assert.throws(() => releaseChecksums(files, expected), /最低版本/);
  assert.throws(() => releaseChecksums(files, { ...expected, commit: 'b'.repeat(40) }), /提交/);
  const invalid = JSON.parse(files[catalogName]);
  invalid.platforms['win32-x64'].executableSha256 = 'e'.repeat(64);
  assert.throws(() => releaseChecksums({ ...files, [catalogName]: json(invalid) }), /Node/);
  const manifest = JSON.parse(files[catalogName]);
  const script = manifest.scripts['darwin-arm64'];
  const changed = Buffer.from(files[script.name]);
  changed[0] ^= 1;
  script.sha256 = sha256(changed);
  assert.throws(() =>
    releaseChecksums({ ...files, [script.name]: changed, [catalogName]: json(manifest) })
  );
  delete files['vizzie-setup.ps1'];
  assert.throws(() => releaseChecksums(files));
});

test('ordinary releases preserve the accepted floor, forced releases raise it to the new version', () => {
  const old = catalogFor('0.2.30', undefined, '0.2.28');
  assert.equal(releaseFloor(old, 'ordinary', '0.2.31'), '0.2.28');
  assert.equal(releaseFloor(old, 'forced', '0.2.31'), '0.2.31');
  assert.throws(() => releaseFloor(old, 'ordinary', '0.2.30'));
  assert.throws(() => releaseFloor(undefined, 'ordinary', '0.2.31'));
  assert.equal(releaseFloor(undefined, 'ordinary', '0.2.27'), '0.2.27');
});

function responseAt(url, data) {
  const response = new Response(data);
  return Object.defineProperty(response, 'url', { value: url });
}

test('legacy audits require the two frozen redirects, manifests and their exact assets', async (t) => {
  const legacy = '0.2.25';
  const manifests = {
    'vizzie-release.json': {
      version: legacy,
      commit: 'eed499c9cd545442ce8a2a48a80ca7ff9120609c',
      sha256: '26eee6167f62b6072726ae61478d26aa1169c1e87401c8010c24283b1799fa5a',
      size: 385825,
    },
    'vizzie-setup.json': {
      version: legacy,
      platforms: {
        'darwin-arm64': {
          name: 'vizzie-deskmate-first-use-0.2.25-darwin-arm64.zip',
          size: 88072467,
          sha256: '25fc3bf46211433ee2c8dc63be57c3e940e185ecfb7be3de63a08036d68f3804',
        },
        'win32-x64': {
          name: 'vizzie-deskmate-first-use-0.2.25-win32-x64.zip',
          size: 110938773,
          sha256: '64ac581d466f0150d272ad50a6c65ab9df0db4dfd158ea5e4984aca51adec3ac',
        },
      },
    },
  };
  let redirect = legacy;
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.credentials, 'omit');
    const name = new URL(url).pathname.split('/').at(-1);
    if (url.includes('latest/download/')) {
      assert.equal(opts.redirect, 'manual');
      return Response.redirect(releasesPage + '/download/v' + redirect + '/' + name);
    }
    assert.equal(url, releasesPage + '/download/v' + legacy + '/' + name);
    return responseAt(url, json(manifests[name]));
  });
  const frozen = [];
  assert.match(await verifyLegacy((entry) => frozen.push(entry)), /^[a-f0-9]{64}\.[a-f0-9]{64}$/);
  assert.equal(frozen.length, 5);
  assert.deepEqual(
    frozen.slice(0, 2).map((entry) => entry.name),
    ['vizzie-setup.sh', 'vizzie-setup.ps1']
  );
  assert.equal(frozen[2].sha256, manifests['vizzie-release.json'].sha256);
  assert.deepEqual(frozen.slice(3), Object.values(manifests['vizzie-setup.json'].platforms));
  manifests['vizzie-release.json'].size++;
  await assert.rejects(verifyLegacy(assert.fail), /旧版清单/);
  redirect = VERSION;
  await assert.rejects(verifyLegacy(), /Latest/);
});

test('tag and stable branch audits each read the correct catalog and all tagged assets', async (t) => {
  const files = await fixture();
  const tag = releasesPage + '/download/v' + VERSION + '/';
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(opts.credentials, 'omit');
    requests.push([url, opts.redirect]);
    return responseAt(url, files[new URL(url).pathname.split('/').at(-1)]);
  });
  for (const branch of [false, true]) {
    await verifyPublished(files[catalogName], { branch });
    const [manifest, ...assets] = requests.splice(0);
    if (branch) {
      assert.ok(manifest[0].startsWith(stableFeed + '?verify='));
      assert.equal(manifest[1], 'error');
    } else assert.deepEqual(manifest, [tag + catalogName, 'follow']);
    const names = Object.keys(files).filter((name) => name !== catalogName);
    assert.deepEqual(assets.sort(), names.map((name) => [tag + name, 'manual']).sort());
  }
  files['vizzie-setup.sh'] = Buffer.from('changed');
  await assert.rejects(verifyPublished(files[catalogName]), { issue: 'package_invalid' });
});

test('legacy asset downloads require HTTPS, bounded size and an exact digest', async (t) => {
  let data = 'test';
  let destination;
  t.mock.method(globalThis, 'fetch', async (url) => responseAt(destination || url, data));
  const entry = { name: 'fixture.zip', sha256: sha256(data), size: data.length };
  await verifyLegacyAsset(entry);
  destination = 'http://example.invalid/';
  await assert.rejects(verifyLegacyAsset(entry), /无法匿名读取/);
  destination = undefined;
  for (data of ['else', 'oversize', '']) await assert.rejects(verifyLegacyAsset(entry));
});
