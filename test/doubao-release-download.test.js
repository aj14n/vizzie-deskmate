import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { prepareConnectorRelease, prepareLocalConnectorRelease } from '../bridge/doubao-release-download.js';

import { releaseFeed } from '../src/doubao-updates.js';
import { confirmConnectorRelease, fetchConnectorCatalog } from '../bridge/doubao-update-proof.js';
import { resolvePluginId } from '../src/doubao-plugin-config.js';

const version = '1.2.3', commit = 'a'.repeat(40);
const name = 'vizzie-deskmate-doubao-' + version + '.zip';
const download = 'https://github.com/aj14n/vizzie-deskmate/releases/download/v' + version + '/' + name;
const cdn = 'https://release-assets.githubusercontent.com/fixture/connector';
const latestManifest = 'https://github.com/aj14n/vizzie-deskmate/releases/latest/download/vizzie-release.json';
const taggedManifest = download.replace(name, 'vizzie-release.json');
const cdnManifest = 'https://release-assets.githubusercontent.com/fixture/manifest';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

async function packageBytes(extra = {}, changeRecord = () => {}) {
  const zip = new JSZip();
  const sources = { 'scripts/install-doubao.mjs': 'test fixture; never execute', ...extra };
  const files = {};
  for (const [name, contents] of Object.entries(sources)) {
    files[name] = sha(contents);
    zip.file(name, contents, { createFolders: false });
  }
  const record = { product: 'vizzie-deskmate-doubao', version, pluginId: resolvePluginId(), files };
  changeRecord(record);
  zip.file('release.json', JSON.stringify(record), { createFolders: false });
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

function mockFeed(t, zip, downloadResponse = () => { throw Error('Unexpected download'); }) {
  const asset = { name, state: 'uploaded', size: zip.length, browser_download_url: download, digest: 'sha256:' + sha(zip) };
  const release = { draft: false, prerelease: false, tag_name: 'v' + version, target_commitish: commit, assets: [asset] };
  t.mock.method(globalThis, 'fetch', async (request, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers, undefined);
    assert.equal(options.referrerPolicy, 'no-referrer');
    if (request === releaseFeed) {
      assert.equal(options.redirect, 'error');
      return Response.json(release);
    }
    assert.equal(options.redirect, 'manual');
    return downloadResponse(request);
  });
  return release;
}

function mockRateLimitedFeed(t, zip) {
  const manifest = { version, commit, sha256: sha(zip), size: zip.length };
  const responses = {
    ['GET ' + releaseFeed]: () => new Response(null, {status:403,headers:{'x-ratelimit-remaining':'0'}}),
    ['GET ' + latestManifest]: () => Response.redirect(taggedManifest, 302),
    ['GET ' + taggedManifest]: () => Response.redirect(cdnManifest, 302),
    ['GET ' + cdnManifest]: () => Response.json(manifest),
    ['HEAD ' + download]: () => Response.redirect(cdn, 302),
    ['HEAD ' + cdn]: () => new Response(null, {headers:{'content-length':String(zip.length)}}),
    ['GET ' + download]: () => Response.redirect(cdn, 302),
    ['GET ' + cdn]: () => new Response(zip),
  };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers, undefined);
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.redirect, url === releaseFeed ? 'error' : 'manual');
    const request = (options.method || 'GET') + ' ' + url;
    requests.push(request);
    assert.ok(responses[request], 'Unexpected request: ' + request);
    return responses[request]();
  });
  return { manifest, requests, responses };
}

async function privateDirectory(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-release-check-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('local selection requires the exact ZIP and the same live release proof as a download', async t => {
  const directory = await privateDirectory(t), zip = await packageBytes();
  mockFeed(t, zip);
  const input = path.join(directory, 'selected');
  await fs.writeFile(input, zip);
  const prepared = await prepareLocalConnectorRelease(version, directory, input);
  assert.equal(await fs.readFile(path.join(prepared, 'scripts/install-doubao.mjs'), 'utf8'), 'test fixture; never execute');
  assert.equal(JSON.parse(await fs.readFile(path.join(prepared, 'release.json'))).version, version);
  if (process.platform !== 'win32') assert.equal((await fs.stat(prepared)).mode & 0o777, 0o700);
  const changed = Buffer.from(zip);
  changed[0] ^= 1;
  await fs.writeFile(input, changed);
  await assert.rejects(prepareLocalConnectorRelease(version, directory, input), { issue: 'package_invalid' });
  await assert.rejects(prepareLocalConnectorRelease('1.2.2', directory, input), { issue: 'release_changed' });
});

test('invalid names, manifest substitutions and oversize expanded files fail without a partially prepared directory', async t => {
  for (const [name, extra, change] of [
    ['parent', { '../escaped': 'x' }], ['alternate stream', { 'a:b': 'x' }],
    ['windows device', { 'aux.md': 'x' }], ['case collision', { LICENSE: 'x', license: 'y' }],
    ['wrong hash', {}, r => { r.files['scripts/install-doubao.mjs'] = '0'.repeat(64); }],
    ['undeclared', { extra: 'x' }, r => { delete r.files.extra; }],
    ['overflow', { large: Buffer.alloc(12 * 1024 * 1024 + 1, 65) }],
  ]) await t.test(name, async t => {
    const directory = await privateDirectory(t), zip = await packageBytes(extra, change);
    const input = path.join(directory, 'selected');
    mockFeed(t, zip);
    await fs.writeFile(input, zip);
    await assert.rejects(prepareLocalConnectorRelease(version, directory, input), /校验失败/);
    assert.deepEqual(await fs.readdir(directory), ['selected']);
  });
});

test('the fixed release URL can stream an anonymous GitHub asset and produce a verified installation', async t => {
  const directory = await privateDirectory(t), zip = await packageBytes();
  const requests = [];
  mockFeed(t, zip, url => {
    requests.push(url);
    if (url === download) return Response.redirect(cdn, 302);
    assert.equal(url, cdn);
    return new Response(zip);
  });
  const staged = await prepareConnectorRelease(version, directory);
  assert.deepEqual(requests, [download, cdn]);
  assert.deepEqual(JSON.parse(await fs.readFile(staged + '.proof.json', 'utf8')), { version, commit, sha256: sha(zip) });
  assert.equal(JSON.parse(await fs.readFile(path.join(staged, 'release.json'))).version, version);
});

test('failed downloads do not leave a partially staged installation', async t => {
  const directory = await privateDirectory(t), zip = await packageBytes();
  let response;
  mockFeed(t, zip, url => {
    assert.equal(url, download);
    return response;
  });
  for (const [invalid, issue] of [
    [Response.redirect('https://example.test/package.zip', 302), 'package_invalid'],
    [Response.redirect('http://release-assets.githubusercontent.com/fixture', 302), 'package_invalid'],
    [new Response(null, { status: 404 }), 'package_pending'],
    [new Response(null, { status: 403 }), 'network'],
    [new Response(zip.subarray(1)), 'package_invalid'],
    [new Response(Buffer.alloc(zip.length + 1)), 'package_invalid'],
    [new Response(Buffer.alloc(zip.length)), 'package_invalid'],
  ]) {
    response = invalid;
    await assert.rejects(prepareConnectorRelease(version, directory), { issue });
    assert.deepEqual(await fs.readdir(directory), []);
  }
});

test('cutover rechecks the source and rejects a withdrawn or replaced release after waiting', async t => {
  const zip = await packageBytes(), proof = {version, commit, sha256: sha(zip)};
  const release = mockFeed(t, zip);
  await confirmConnectorRelease(version, proof);
  release.target_commitish = 'b'.repeat(40);
  await assert.rejects(confirmConnectorRelease(version, proof), { updateError: 'release_changed' });
  release.target_commitish = commit;
  release.assets[0].digest = 'sha256:' + 'c'.repeat(64);
  await assert.rejects(confirmConnectorRelease(version, proof), { updateError: 'release_changed' });
  release.assets.length = 0;
  await assert.rejects(confirmConnectorRelease(version, proof), { updateError: 'release_changed' });
});

test('only a rate-limited release API uses the tagged manifest and verifies its live ZIP', async t => {
  const directory = await privateDirectory(t), zip = await packageBytes();
  const {manifest, requests, responses} = mockRateLimitedFeed(t, zip);
  const staged = await prepareConnectorRelease(version, directory);
  assert.deepEqual(requests, [
    'GET ' + releaseFeed, 'GET ' + latestManifest, 'GET ' + taggedManifest, 'GET ' + cdnManifest,
    'HEAD ' + download, 'HEAD ' + cdn, 'GET ' + download, 'GET ' + cdn,
  ]);
  const proof = JSON.parse(await fs.readFile(staged + '.proof.json', 'utf8'));
  assert.deepEqual(proof, {version,commit,sha256:manifest.sha256});
  await confirmConnectorRelease(version, proof);
  manifest.sha256 = 'b'.repeat(64);
  await assert.rejects(confirmConnectorRelease(version, proof), {updateError:'release_changed'});
  manifest.sha256 = proof.sha256;
  responses['HEAD ' + cdn] = () => new Response(null,{status:404});
  await assert.rejects(confirmConnectorRelease(version, proof), {updateError:'release_changed'});
  responses['GET ' + latestManifest] = () => new Response(null,{status:404});
  await assert.rejects(confirmConnectorRelease(version, proof), {updateError:'release_changed'});
});

test('non-rate-limited API failures never consult the release manifest', async t => {
  const {requests, responses} = mockRateLimitedFeed(t, await packageBytes());
  responses['GET ' + releaseFeed] = () => new Response(null,{status:404});
  assert.deepEqual(await fetchConnectorCatalog(), {});
  assert.deepEqual(requests.splice(0), ['GET ' + releaseFeed]);
  for (const status of [401,403,500]) {
    responses['GET ' + releaseFeed] = () => new Response(null,{status});
    await assert.rejects(fetchConnectorCatalog());
    assert.deepEqual(requests.splice(0), ['GET ' + releaseFeed]);
  }
});

test('rate-limit fallback rejects invalid tags, redirects, manifests and ZIP sizes', async t => {
  const zip = await packageBytes();
  const {manifest, requests, responses} = mockRateLimitedFeed(t, zip);
  for (const [request, response, unexpected] of [
    ['GET ' + latestManifest, Response.redirect(taggedManifest.replace('/aj14n/', '/other/'),302), 'GET ' + taggedManifest],
    ['GET ' + latestManifest, Response.redirect(taggedManifest + '?extra=true',302), 'GET ' + taggedManifest],
    ['GET ' + taggedManifest, Response.redirect('https://example.test/file',302), 'GET https://example.test/file'],
    ['GET ' + cdnManifest, Response.json({...manifest,version:'1.2.4'}), 'HEAD ' + download],
    ['GET ' + cdnManifest, Response.json({...manifest,sha256:'bad'}), 'HEAD ' + download],
    ['GET ' + cdnManifest, Response.json({...manifest,url:download}), 'HEAD ' + download],
    ['GET ' + cdnManifest, new Response('x'.repeat(8 * 1024 + 1)), 'HEAD ' + download],
    ['HEAD ' + cdn, new Response(null,{headers:{'content-length':String(zip.length - 1)}}), 'GET ' + download],
  ]) {
    const original = responses[request];
    responses[request] = () => response;
    await assert.rejects(confirmConnectorRelease(version, manifest), {updateError:'release_unavailable'});
    assert.ok(!requests.splice(0).includes(unexpected));
    responses[request] = original;
  }
});

test('a verified package reports a measured disk shortfall before extracting files',async t=>{
  const directory=await privateDirectory(t), zip=await packageBytes();
  mockFeed(t, zip);
  t.mock.method(fs,'statfs',async()=>({bsize:4096n,bavail:0n}));
  const input=path.join(directory,'selected');
  await fs.writeFile(input,zip);
  const parsed=await JSZip.loadAsync(zip);
  let size=0;for(const entry of Object.values(parsed.files))size+=(await entry.async('nodebuffer')).length;
  await assert.rejects(prepareLocalConnectorRelease(version,directory,input),{issue:'disk_full',missingBytes:size});
  assert.deepEqual(await fs.readdir(directory),['selected']);
});
