import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import JSZip from 'jszip';
import { migrationResources } from '../scripts/migration/resources.mjs';

const run = promisify(execFile);

test('bundled notices preserve the license text from shipped browser dependencies', async () => {
  const { migrationFiles } = migrationResources();
  const notices = migrationFiles['THIRD_PARTY_NOTICES.md'];
  for (const license of [
    '@noble/hashes/LICENSE', 'sax/LICENSE.md', 'yaml/LICENSE',
    'svelte/LICENSE.md', 'esm-env/LICENSE', 'clsx/license', 'style-inject/LICENSE',
    'lie/license.md', 'immediate/LICENSE.txt', 'setimmediate/LICENSE.txt', 'pako/LICENSE',
  ]) {
    const original = await fs.readFile(new URL('../node_modules/' + license, import.meta.url), 'utf8');
    assert.ok(notices.includes(original.replaceAll('\r\n', '\n').trim()), license);
  }
  assert.ok(notices.includes('Jean-loup Gailly and Mark Adler'));
  assert.ok(notices.includes('Forbes Lindesay'));
  assert.ok(migrationFiles['node_modules/jszip/LICENSE.markdown'].includes('Stuart Knightley'));
});

test('organization-panel migration kit runs standalone and validates a selected release using its shipped dependencies', async t => {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd-migration-kit-')));
  t.after(() => fs.rm(dir, {recursive:true,force:true}));
  const kit = path.join(dir,'helper');
  const {migrationFiles, launchers} = migrationResources();
  for (const [name, contents] of Object.entries(migrationFiles)) {
    const out = path.join(kit,name);
    await fs.mkdir(path.dirname(out),{recursive:true});
    await fs.writeFile(out,contents);
  }
  const version = '1.2.3', zip = new JSZip();
  const hash = x => createHash('sha256').update(x).digest('hex');
  const source = [
    "import fs from 'node:fs/promises';",
    "import path from 'node:path';",
    "const record=path.join(process.env.VIZZIE_INSTALL_ROOT,'installation.json');",
    "const old=JSON.parse(await fs.readFile(record,'utf8'));",
    "await fs.writeFile(record,JSON.stringify({...old,version:'1.2.3'}));",
  ].join('\n');
  zip.file('scripts/install-doubao.mjs',source,{createFolders:false});
  zip.file('release.json',JSON.stringify({product:'vizzie-deskmate-doubao',version,files:{'scripts/install-doubao.mjs':hash(source)}}));
  const bytes = await zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
  const name = 'vizzie-deskmate-doubao-' + version + '.zip';
  const manifest = { version, commit: 'a'.repeat(40), size: bytes.length, sha256: hash(bytes) };
  const mockRelease = [
    "const manifest=" + JSON.stringify(manifest) + ";",
    "const latest='https://github.com/aj14n/vizzie-deskmate/releases/latest/download/vizzie-release.json';",
    "const tagged=latest.replace('/latest/download/', '/download/v'+manifest.version+'/');",
    "const live=globalThis.fetch;",
    "globalThis.fetch=async(url,opts)=>{",
    "  if(url.startsWith('http://127.0.0.1:'))return live(url,opts);",
    "  if(url===latest)return Response.redirect(tagged);",
    "  if(url===tagged)return Response.json(manifest);",
    "  if(opts.method==='HEAD'&&url===tagged.replace('vizzie-release.json'," + JSON.stringify(name) + "))return new Response(null,{headers:{'content-length':String(manifest.size)}});",
    "  throw Error('unexpected download');",
    "};",
  ].join('\n');
  await fs.writeFile(path.join(kit,'input.zip'),bytes);
  const check = [
    "import {prepareLocalConnectorRelease} from './bridge/doubao-release-download.js';",
    mockRelease,
    "console.log(await prepareLocalConnectorRelease('1.2.3',process.cwd(),'input.zip'));",
  ].join('\n');
  const {stdout} = await run(process.execPath,['--input-type=module','-e',check],{cwd:kit});
  assert.equal(await fs.readFile(path.join(stdout.trim(),'scripts/install-doubao.mjs'),'utf8'),source);

  const base = path.join(dir,'previous install'), root = path.join(base,'data');
  await fs.mkdir(root,{recursive:true});
  const server = http.createServer((req,res) => res.end(JSON.stringify({product:'vizzie-deskmate',connected:true,version})));
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  await fs.writeFile(path.join(kit,'target.json'), JSON.stringify({version}));
  await fs.writeFile(path.join(base,'installation.json'), JSON.stringify({version,port:server.address().port,data:root}));
  const command = path.join(kit,'更新设计同桌连接器.command');
  await fs.writeFile(command,launchers.mac,{mode:0o755});
  const env = {...process.env,VIZZIE_INSTALL_ROOT:base};
  const result = process.platform === 'darwin' ? await run('/bin/bash',[command],{env})
    : await run(process.execPath,['scripts/migration/migrate.mjs'],{cwd:kit,env});
  assert.match(result.stdout,/已经是这个版本/);

  // Exercise a manually downloaded release. Only the file picker and GitHub metadata are simulated.
  await fs.writeFile(path.join(kit,'target.json'),JSON.stringify({version:'latest',selectArchive:true}));
  const old = {version:'1.1.0',port:server.address().port,data:root};
  const record = path.join(base,'installation.json');
  const setup = path.join(kit,'mock-native.mjs');
  await fs.writeFile(setup,[
    "import cp from 'node:child_process';",
    "import {syncBuiltinESMExports} from 'node:module';",
    "cp.spawnSync = (cmd,args,options) => {",
    "  const picker=args.some(x=>x.includes('choose file')||x.includes('OpenFileDialog'));",
    "  if (picker) return {status:0, stdout:process.env.TEST_ARCHIVE};",
    "  if (cmd.includes('osascript')||options?.env?.VIZZIE_UPDATE_DIALOG) return {status:1,stdout:''};",
    "  throw Error('unexpected desktop action');",
    "};",
    "syncBuiltinESMExports();",
    mockRelease,
  ].join('\n'));
  const runHelper = archive => run(process.execPath,['--import',setup,'scripts/migration/migrate.mjs'],{
    cwd:kit,env:{...env,TEST_ARCHIVE:archive},
  });
  await fs.writeFile(record,JSON.stringify(old));
  await fs.writeFile(path.join(kit,'wrong.zip'),'incorrect package');
  const rejected = await runHelper(path.join(kit,'wrong.zip'));
  assert.match(rejected.stdout,/校验失败/);
  assert.equal(JSON.parse(await fs.readFile(record,'utf8')).version,old.version);
  const selected = await runHelper(path.join(kit,'input.zip'));
  assert.match(selected.stdout,/更新完成/);
  assert.equal(JSON.parse(await fs.readFile(record,'utf8')).version,version);
});
