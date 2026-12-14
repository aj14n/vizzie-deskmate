import assert from 'node:assert/strict';
import test from 'node:test';
import { hasNewerRelease, parseConnectorCatalog, releaseFeed, setupFeed, maxReleaseBytes } from '../src/doubao-updates.js';

const name = 'vizzie-deskmate-doubao-1.2.3.zip';
const url = 'https://github.com/aj14n/vizzie-deskmate/releases/download/v1.2.3/' + name;
const commit = 'a'.repeat(40);
const sha256 = 'b'.repeat(64);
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

test('both catalogs are fixed public release assets', () => {
  const base = 'https://github.com/aj14n/vizzie-deskmate/releases/latest/download/';
  assert.equal(releaseFeed, base + 'vizzie-release.json');
  assert.equal(setupFeed, base + 'vizzie-setup.json');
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
    { version: '1.2.3-rc.1' }, { size: 0 }, { size: '55' }, { size: maxReleaseBytes + 1 }, { path: '/local/install.zip' },
  ]) assert.throws(() => parseConnectorCatalog({connector:{...expected.connector,...fields}}));
});
