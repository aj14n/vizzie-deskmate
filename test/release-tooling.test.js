import test from 'node:test';
import assert from 'node:assert/strict';
import { checkPython } from '../scripts/check-python.mjs';
import { releaseChecksums, releaseFiles } from '../scripts/prepare-release.mjs';
import { sha256 } from '../scripts/release-archive.mjs';
import { assertPublicBuildEnvironment, assertPublicPanel } from '../scripts/figma-prepare.mjs';
import { DEFAULT_PLUGIN_ID } from '../src/doubao-plugin-config.js';
import { VERSION } from '../bridge/doubao-version.js';

test('probe Python 3 before running discovery once with the selected interpreter', () => {
  for (const [platform, command] of [['darwin', ['python3']], ['linux', ['python3']], ['win32', ['py', '-3']]]) {
    const calls = [];
    checkPython(platform, (program, args) => {
      calls.push([program, ...args]);
      return { status: 0 };
    });
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].slice(0, -1), [...command, '-c']);
    assert.match(calls[0].at(-1), /version_info/);
    assert.deepEqual(calls[1], [...command, '-m', 'unittest', 'discover', '-s', 'test', '-p', '*_test.py']);
  }
});

test('only failed probes allow a fallback, including when the selected interpreter cannot start discovery', () => {
  const probes = [];
  checkPython('win32', (program, args) => {
    if (args.includes('-c')) probes.push(program);
    return { status: program === 'python' ? 0 : 1 };
  });
  assert.deepEqual(probes, ['py', 'python3', 'python']);
  assert.throws(() => checkPython('linux', () => ({ status: null, error: Error('ENOENT') })), /找不到.*Python 3/);
  for (const result of [{ status: 1 }, { status: null, error: Error('ENOENT') }]) {
    const calls = [];
    assert.throws(() => checkPython('linux', (program, args) => {
      calls.push(program);
      return args.includes('-c') ? { status: 0 } : result;
    }), /Python 单测失败/);
    assert.deepEqual(calls, ['python3', 'python3']);
  }
});

function panel(manifest = { id: DEFAULT_PLUGIN_ID }) {
  return {
    'manifest.json': Buffer.from(JSON.stringify(manifest)),
    'code.js': Buffer.from('canvas'),
    'index.html': Buffer.from('panel'),
  };
}

test('public builds reject inherited organization settings and the optional installer switch', () => {
  assertPublicBuildEnvironment({});
  for (const key of ['VIZZIE_PLUGIN_ID', 'VIZZIE_ENABLE_PRIVATE_PLUGIN_API', 'VIZZIE_MAC_INSTALLER']) {
    assert.throws(() => assertPublicBuildEnvironment({ [key]: '1' }), new RegExp(key));
  }
});

test('public releases reject private manifests and stale installer links even with a default manifest', async () => {
  assertPublicPanel(panel());
  for (const candidate of [
    panel({ id: 'fixture-org' }),
    panel({ id: DEFAULT_PLUGIN_ID, enablePrivatePluginApi: true }),
    panel({ id: DEFAULT_PLUGIN_ID, enablePrivatePluginApi: false }),
    ...['code.js', 'index.html'].map(file => ({ ...panel(), [file]: Buffer.from('fixture-darwin-arm64.pkg') })),
  ]) {
    await assert.rejects(releaseFiles('a'.repeat(40), candidate), /通用安装包/);
  }
});

test('the ten prepared files supply the release checksums and only an explicit digest adds the signed installer', async () => {
  const files = await releaseFiles('a'.repeat(40), panel(), platform => Buffer.from(platform));
  const base = releaseChecksums(files);
  assert.equal(Object.keys(base).length, 10);
  for (const [name, bytes] of Object.entries(files)) assert.equal(base[name], sha256(bytes));
  const digest = 'f'.repeat(64);
  const name = `vizzie-deskmate-${VERSION}-darwin-arm64.pkg`;
  assert.deepEqual(releaseChecksums(files, digest), { ...base, [name]: digest });
  assert.throws(() => releaseChecksums(files, 'invalid'), /SHA-256/);
  delete files['vizzie-setup.ps1'];
  assert.throws(() => releaseChecksums(files), /十个/);
  files[name.replace('.pkg', '-local.pkg')] = Buffer.from('local');
  assert.throws(() => releaseChecksums(files, digest), /十个/);
});
