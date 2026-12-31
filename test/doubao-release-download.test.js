import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { zipFiles } from '../scripts/release-archive.mjs';
import { prepareConnectorRelease } from '../bridge/doubao-release-download.js';
import { confirmConnectorRelease, fetchConnectorCatalog, validateCatalog } from '../bridge/doubao-update-proof.js';
import { releasesPage, stableFeed } from '../bridge/doubao-version.js';
import { scratch } from './scratch.js';
import { catalogFor, testRelease } from './doubao-release-fixture.js';

const version = '1.2.3';
const packageBytes = async (extra, change) => zipFiles(await testRelease(version, extra, change));

test('the protected feed is anonymous and fresh, validates the exact tag asset and ignores Latest',async t=>{
  const directory=scratch(t), zip=await packageBytes();
  const catalog=catalogFor(version,zip);
  const url=releasesPage+'/download/v'+version+'/'+catalog.connector.name;
  const cdn='https://release-assets.githubusercontent.com/fixture';
  let redirect=cdn, bytes=zip;
  const calls=[];
  t.mock.method(globalThis,'fetch',async (href,options)=>{
    assert.equal(options.redirect,'manual');
    assert.equal(options.credentials,'omit');
    assert.equal(options.cache,'no-store');
    calls.push(href);
    if(href.startsWith(stableFeed+'?check='))return Response.json(catalog);
    if(href===url)return Response.redirect(redirect);
    if(href===cdn)return new Response(bytes);
    assert.fail(href);
  });
  const proof=await fetchConnectorCatalog();
  const prepared=await prepareConnectorRelease(proof,directory);
  assert.equal(await fs.readFile(path.join(prepared,'scripts/install-doubao.mjs'),'utf8'),'install');
  assert.deepEqual(calls.slice(1),[url,cdn]);
  bytes=Buffer.alloc(zip.length);
  await assert.rejects(prepareConnectorRelease(proof,directory),{issue:'package_invalid'});
  redirect='https://example.invalid/not-approved';
  await assert.rejects(prepareConnectorRelease(proof,directory),{issue:'package_invalid'});
  catalog.minSupportedVersion=version;
  await assert.rejects(confirmConnectorRelease(proof),{issue:'release_changed'});
  catalog.minSupportedVersion='0.2.27';
  catalog.platforms['win32-x64'].sha256='e'.repeat(64);
  await assert.rejects(confirmConnectorRelease(proof),{issue:'release_changed'});
});

test('withdrawals, unavailable or oversized manifests and a target below its required floor fail closed',async t=>{
  const proof=catalogFor(version);
  for(const replacement of [{version:'1.0.0'}, {url:'https://example.invalid'}, {minSupportedVersion:'1.2.4'},
      {version:'0.0.beta'}, {commit:'abc'}, {scripts:{}},{platforms:{}}]) {
    assert.throws(()=>validateCatalog({...proof,...replacement}),{issue:'package_invalid'});
  }
  for(const response of [new Response(null,{status:404}),Response.redirect(releasesPage),new Response(' '.repeat(8193))]){
    const mock=t.mock.method(globalThis,'fetch',async()=>response);
    await assert.rejects(confirmConnectorRelease(proof));
    assert.equal(mock.mock.callCount(),1);
    mock.mock.restore();
  }
  await assert.rejects(confirmConnectorRelease(proof, async()=>catalogFor('1.2.2')),{issue:'release_changed'});
});

test('invalid ZIP paths, digests, links, expanded size and insufficient space never leave a partial candidate', async t=>{
  const directory=scratch(t);
  const archive=path.join(scratch(t),'connector.zip');
  async function unpack(zip) {
    await fs.writeFile(archive,zip);
    return prepareConnectorRelease(catalogFor(version,zip),directory,archive);
  }
  for (const zip of [await packageBytes({'../other':'data'}),await packageBytes({'scripts/INSTALL-DOUBAO.MJS':'other'}),
    await packageBytes({'CON.txt':'data'}),await packageBytes({},record=>{record.files['scripts/install-doubao.mjs']='0'.repeat(64);}),
    await packageBytes({},record=>{record.version='2.0.0';})]){
    await assert.rejects(unpack(zip),{issue:'package_invalid'});
  }
  const zip=await packageBytes();
  const central=zip.readUInt32LE(zip.length-6);
  const expanded=zip.readUInt32LE(central+24);
  zip.writeUInt32LE(0xffffffff,central+24);
  await assert.rejects(unpack(zip),{issue:'package_invalid'});
  zip.writeUInt32LE(expanded,central+24);
  t.mock.method(fs,'statfs',async()=>({bavail:0n,bsize:1024n}));
  await assert.rejects(unpack(zip),error=>error.issue==='disk_full'&&error.missingBytes>0);
  assert.deepEqual(await fs.readdir(directory),[]);
});
