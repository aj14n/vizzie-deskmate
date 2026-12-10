import assert from 'node:assert/strict';
import test from 'node:test';
import { hasNewerRelease, fetchCatalog, parseCatalog, parseConnectorCatalog, releaseFeed, releaseFeedUrl, maxReleaseBytes } from '../src/doubao-updates.js';

const name = 'vizzie-deskmate-doubao-1.2.3.zip';
const url = 'https://github.com/aj14n/vizzie-deskmate/releases/download/v1.2.3/' + name;
const commit = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);
const asset = { name, browser_download_url: url, digest: 'sha256:' + sha256, size: 55, state: 'uploaded' };
const release = { draft: false, prerelease: false, tag_name: 'v1.2.3', target_commitish: commit, assets: [asset] };
const expected = { connector: { version: '1.2.3', url, commit, sha256, size: 55 } };

test('compare exact stable versions independently and ignore unknown installations', () => {
  for (const [old, next] of [['0.2.9','0.2.10'],['0.2.11','0.3.0'],['0.9.10','1.0.0']]) {
    assert.equal(hasNewerRelease(old,next),true);
    assert.equal(hasNewerRelease(next,old),false);
    assert.equal(hasNewerRelease(next,next),false);
  }
  for (const invalid of [undefined, '', '0.2', '0.2.1-rc.1', 'foo', '0.02.1']) {
    assert.equal(hasNewerRelease(invalid,'2.0.0'),false);
    assert.equal(hasNewerRelease('0.2.1',invalid),false);
  }
});

test('the feed only accepts the latest release API from this repository', () => {
  assert.equal(releaseFeedUrl(releaseFeed), 'https://api.github.com/repos/aj14n/vizzie-deskmate/releases/latest');
  for (const url of [releaseFeed + '?token=test', releaseFeed + '/', 'https://example.test/releases/latest', '']) {
    assert.throws(() => releaseFeedUrl(url));
  }
});

test('only a verified connector on the stable release is offered', () => {
  assert.deepEqual(parseCatalog(release), expected);
  assert.deepEqual(parseCatalog({ ...release, assets: [{ name: 'panel.zip' }, asset] }), expected);
  assert.deepEqual(parseCatalog({ ...release, assets: [] }), {});
  for (const fields of [
    { draft: true }, { prerelease: true }, { target_commitish: 'main' }, { tag_name: 'latest' },
    { tag_name: 'v1.2.3-rc.1' }, { assets: [asset, asset] },
  ]) assert.throws(() => parseCatalog({ ...release, ...fields }));
  for (const fields of [
    { digest: null }, { digest: 'sha256:invalid' }, { state: 'open' }, { size: maxReleaseBytes + 1 },
    { size: 0 }, { browser_download_url: url.replace('v1.2.3/', 'v1.2.4/') },
    { browser_download_url: url.replace('/aj14n/', '/another/') }, { browser_download_url: url + '?private=true' },
  ]) assert.throws(() => parseCatalog({ ...release, assets: [{ ...asset, ...fields }] }));
});

test('paired release catalogs contain only the pinned connector fields', () => {
  assert.deepEqual(parseConnectorCatalog(JSON.parse(JSON.stringify(expected))), expected);
  assert.deepEqual(parseConnectorCatalog({}), {});
  for (const invalid of [[], null, {connector:null}, {...expected, other:true}]) {
    assert.throws(() => parseConnectorCatalog(invalid));
  }
  for (const fields of [
    { url: url.replace('/aj14n/', '/another/') }, { url: url + '?private=true' },
    { version: '1.2.4' }, { sha256: sha256.toUpperCase() }, { commit: 'main' },
    { size: '55' }, { size: maxReleaseBytes + 1 }, { path: '/local/install.zip' },
  ]) assert.throws(() => parseConnectorCatalog({connector:{...expected.connector,...fields}}));
});

test('release checks are anonymous, bounded and fail closed on a private or unavailable release', async t => {
  let response = Response.json(release);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, releaseFeed);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.referrerPolicy, 'no-referrer');
    assert.equal(options.headers, undefined);
    return response;
  });
  assert.deepEqual(await fetchCatalog(), expected);
  response = new Response('', { status: 404, headers: {'x-ratelimit-remaining':'0'} });
  assert.deepEqual(await fetchCatalog(), {});
  for (const invalid of [new Response('x'.repeat(256 * 1024 + 1)), new Response('<html>'), new Response('', { status: 503 })]) {
    response = invalid;
    await assert.rejects(fetchCatalog());
  }
});

test('only confirmed GitHub rate limits identify a catalog fallback', async t => {
  let response;
  t.mock.method(globalThis, 'fetch', async () => response);
  for (const limited of [
    new Response('', {status:429}),
    new Response('', {status:403,headers:{'x-ratelimit-remaining':'0'}}),
    Response.json({message:'API rate limit exceeded for this address.'},{status:403}),
    Response.json({message:'You have exceeded a secondary rate limit.'},{status:403}),
  ]) {
    response = limited;
    await assert.rejects(fetchCatalog(), {code:'rate_limited'});
  }
  for (const denied of [
    Response.json({message:'Resource not accessible by integration'},{status:403}),
    new Response('rate limit exceeded',{status:403}),
    new Response('x'.repeat(8 * 1024 + 1),{status:403}),
    new Response('',{status:503,headers:{'x-ratelimit-remaining':'0'}}),
  ]) {
    response = denied;
    await assert.rejects(fetchCatalog(), error => error.code === undefined);
  }
});
