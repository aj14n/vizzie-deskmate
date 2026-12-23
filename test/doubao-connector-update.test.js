import test from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { connectorUpdater, readUpdate, recordUpdate, updateJobName } from '../bridge/doubao-connector-update.js';
import { installVerifiedRelease, verifiedInstallation } from '../scripts/connector-install-client.mjs';

async function installation(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd-update-test-')));
  const root = path.join(base, 'personal data'), release = path.join(base, 'versions', 'previous');
  await fs.mkdir(root);
  await fs.mkdir(release, {recursive:true});
  const installed = {version:'0.2.15', data:root, release, port:4322, binary:process.execPath, label:'com.vizzie.deskmate.doubao.test'};
  await fs.writeFile(path.join(base, 'installation.json'), JSON.stringify(installed));
  await fs.writeFile(path.join(root, 'service-installation.json'), '{}');
  t.after(() => fs.rm(base, {recursive:true,force:true}));
  return {base, root, release, current:installed.version, installed};
}

test('paired update is durable, version-only and single-flight across bridge instances', async t => {
  const info = await installation(t), launches = [];
  const controller = () => connectorUpdater({...info, launch:(...args) => launches.push(args)});
  assert.throws(() => controller().start('0.2.14'));
  assert.throws(() => controller().start('https://example.org/install'));
  assert.equal(controller().start('0.2.16', {busy:true}).phase, 'waiting');
  assert.deepEqual(controller().start('0.2.16'), controller().status());
  assert.throws(() => controller().start('0.2.17'));
  assert.equal(launches.length, 1);
  const [root, binary, [worker, base, data, id]] = launches[0];
  assert.equal(binary, process.execPath);
  assert.equal(base, info.base);
  assert.equal(data, root);
  assert.equal(worker, path.join(info.release, 'scripts', 'run-connector-update.mjs'));
  recordUpdate(root, id, {phase:'failed', error:'请重试'});
  assert.equal(controller().start('0.2.16').phase, 'preparing');
  assert.throws(() => recordUpdate(root, id, {phase:'done'}));
  assert.equal(launches.length, 2);
});

test('same-version repair is explicit, shares an active job and cannot hide a failed repair', async t => {
  const info = await installation(t);
  let jobs = 0;
  const updater = connectorUpdater({...info,ready:()=>true,launch:()=>jobs++});
  assert.throws(() => updater.start(info.current), {issue:'release_changed'});
  const start = () => updater.start(info.current,{repair:true});
  const attempt = start();
  assert.deepEqual(start(),attempt);
  assert.equal(jobs,1);
  recordUpdate(info.root,attempt.attemptId,{phase:'failed',issue:'restored'});
  assert.equal(updater.status().issue,'restored');
  assert.throws(() => updater.start('0.1.0',{repair:true}), {issue:'release_changed'});
});

test('a missed OS launch becomes retryable, including after a service restart', async t => {
  const info = await installation(t);
  const updater = connectorUpdater({...info, launch(){}});
  updater.start('0.2.16');
  const state = readUpdate(info.root);
  await fs.writeFile(path.join(info.root,'connector-update.json'), JSON.stringify({...state, pid:process.pid, updatedAt:1}));
  assert.equal(updater.status().phase, 'failed');
  assert.equal(updater.start('0.2.16').phase, 'preparing');
  assert.notEqual(readUpdate(info.root).id, state.id);
});

test('isolated worker reports busy, installs independently and completes only after health and version verification', async t => {
  const { runUpdate } = await import('../scripts/run-connector-update.mjs');
  const info = await installation(t), phases = [];
  const updater = connectorUpdater({...info, launch(){}});
  updater.start('0.2.16', {busy:true});
  const id = readUpdate(info.root).id;
  const fakeService = http.createServer((req,res) => res.end(JSON.stringify({product:'vizzie-deskmate',version:'0.2.16',connected:true})));
  await new Promise(resolve => fakeService.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => fakeService.close(resolve)));
  const replacement = {...info.installed, version:'0.2.16',port:fakeService.address().port};
  let staging;
  await runUpdate(info.base, info.root, id, {
    prepare:async (version, stage) => {
      assert.equal(version,'0.2.16');
      staging = stage;
      stage = await fs.mkdtemp(path.join(stage,'verified-'));
      await fs.writeFile(stage+'.proof.json',JSON.stringify({version,sha256:'a'.repeat(64),commit:'b'.repeat(40)}));
      await fs.mkdir(path.join(stage,'scripts'));
      await fs.writeFile(path.join(stage,'scripts','install-doubao.mjs'), [
        "import fs from 'node:fs'; import path from 'node:path';",
        "if(process.argv[2]!=='update'||process.env.VIZZIE_UPDATE_WAIT!=='1')process.exit(2);",
        "console.log(JSON.stringify({updatePhase:'waiting'}));",
        "console.log(JSON.stringify({updatePhase:'installing'}));",
        "fs.writeFileSync(path.join(process.env.VIZZIE_INSTALL_ROOT,'installation.json'),"+JSON.stringify(JSON.stringify(replacement))+");",
      ].join('\n'));
      return stage;
    },
    install:(stage, base, installed, phase) => installVerifiedRelease(stage, base, installed, value => {phase(value); phases.push(updater.status().phase);}),
  });
  assert.deepEqual(phases, ['waiting', 'installing']);
  assert.deepEqual(updater.status(), {phase:'done', version:'0.2.16', attemptId:id});
  await assert.rejects(fs.stat(staging), {code:'ENOENT'});
  await assert.rejects(verifiedInstallation(info.base, info.root, '0.2.15'));
});

test('worker conceals downloader diagnostics and never installs after verification failure', async t => {
  const { runUpdate } = await import('../scripts/run-connector-update.mjs');
  const info = await installation(t), updater = connectorUpdater({...info, launch(){}});
  updater.start('0.2.16');
  const prepare = t.mock.fn(async () => { throw Error('internal private diagnostic'); });
  const install = t.mock.fn();
  await runUpdate(info.base, info.root, readUpdate(info.root).id, { prepare, install });
  assert.equal(prepare.mock.callCount(), 1);
  assert.equal(install.mock.callCount(), 0);
  assert.equal(updater.status().phase,'failed');
  assert.doesNotMatch(JSON.stringify(updater.status()), /private diagnostic/);
  assert.equal(JSON.parse(await fs.readFile(path.join(info.base,'installation.json'))).version,info.current);
});

test('macOS independent update job survives the exit of the initiating process', {
  skip: process.env.VD_VERIFY_LAUNCHD !== '1' || process.platform !== 'darwin',
}, async t => {
  const info = await installation(t);
  const target = 'gui/' + process.getuid() + '/' + updateJobName(info.root);
  t.after(() => {spawnSync('/bin/launchctl',['bootout',target],{stdio:'ignore'});});
  const marker = path.join(info.root,'updater finished');
  const module = new URL('../bridge/doubao-connector-update.js', import.meta.url).href;
  const code = 'import { launchUpdateJob } from '+JSON.stringify(module)+'; launchUpdateJob(...JSON.parse(process.argv[1]));';
  const worker = 'setTimeout(()=>require("node:fs").writeFileSync(process.argv[1],"complete"),500)';
  execFileSync(process.execPath, ['--input-type=module','-e',code,JSON.stringify([info.root,process.execPath,['-e',worker,marker]])]);
  for (let i=0;i<80;i++) {
    if (await fs.readFile(marker,'utf8').catch(() => '') === 'complete') return;
    await new Promise(resolve => setTimeout(resolve,125));
  }
  assert.fail('OS job did not complete after its submitter exited');
});

test('a stale worker cannot switch releases or overwrite a new request even if its PID was reused', async t => {
  const { confirmConnectorRelease } = await import('../bridge/doubao-update-proof.js');
  const info = await installation(t), updater = connectorUpdater({...info, launch(){}});
  const proof = { version:'0.2.16', commit:'1'.repeat(40), sha256:'a'.repeat(64) };
  const base = 'https://github.com/aj14n/vizzie-deskmate/releases/download/v' + proof.version + '/';
  const tagged = base + 'vizzie-release.json';
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.endsWith('/latest/download/vizzie-release.json')) return Response.redirect(tagged);
    if (url === tagged) return Response.json({ ...proof, size: 4096 });
    assert.equal(options.method, 'HEAD');
    return new Response(null, { headers: { 'content-length': '4096' } });
  });
  updater.start(proof.version);
  const old = readUpdate(info.root);
  recordUpdate(info.root, old.id, {phase:'waiting'});
  const priorOwner = process.env.VIZZIE_UPDATE_REQUEST_ID, priorData = process.env.VIZZIE_DOUBAO_DATA;
  t.after(() => {
    if (priorOwner === undefined) delete process.env.VIZZIE_UPDATE_REQUEST_ID; else process.env.VIZZIE_UPDATE_REQUEST_ID = priorOwner;
    if (priorData === undefined) delete process.env.VIZZIE_DOUBAO_DATA; else process.env.VIZZIE_DOUBAO_DATA = priorData;
  });
  process.env.VIZZIE_DOUBAO_DATA=info.root;
  process.env.VIZZIE_UPDATE_REQUEST_ID=old.id;
  await confirmConnectorRelease(proof.version,proof);
  const receipt = path.join(info.root,'connector-update-'+old.id+'.json');
  await fs.writeFile(receipt, JSON.stringify({...readUpdate(info.root),pid:process.pid,updatedAt:1}));
  await assert.rejects(confirmConnectorRelease(proof.version,proof),{updateError:'release_changed'});
  assert.equal(updater.status().phase,'failed');
  updater.start(proof.version);
  assert.notEqual(readUpdate(info.root).id,old.id);
  // Even a fresh heartbeat from the previous worker cannot restore its ownership.
  await fs.writeFile(receipt, JSON.stringify({ ...old, updatedAt: Date.now() }));
  await assert.rejects(confirmConnectorRelease(proof.version,proof),{updateError:'release_changed'});
  assert.throws(() => recordUpdate(info.root,old.id,{phase:'installing'}));
  assert.equal(updater.status().phase,'preparing');
});

test('recovery binds a click to a single failure, counts real attempts and never launches stale login', async t => {
  const {runUpdate} = await import('../scripts/run-connector-update.mjs');
  const {updateFailure} = await import('../bridge/doubao-update-issues.js');
  const info = await installation(t), version = '0.2.16';
  const updater = () => connectorUpdater({...info,launch(){}});
  const loginCalls = [], downloadCalls = [];
  async function fail(attempt,issue) {
    await runUpdate(info.base,info.root,attempt.attemptId,{
      login:async binary => loginCalls.push(binary),
      prepare:async version => { downloadCalls.push(version); throw updateFailure(issue,4321); },
    });
    return updater().status();
  }
  const first = await fail(updater().start(version), 'access_denied');
  assert.equal(first.failureCount,1);
  const stale = {issue:'access_denied',attemptId:first.attemptId};
  assert.deepEqual(updater().start(version,{recovery:{...stale,issue:'doubao_login'}}),first);
  const second = await fail(updater().start(version,{recovery:stale}),'access_denied');
  assert.deepEqual(updater().start(version,{recovery:stale}),second);
  assert.equal(second.failureCount,2);
  assert.equal(updater().status().failureCount,2);
  const third = await fail(updater().start(version),'network');
  assert.equal(third.failureCount,1);
  const fourth = await fail(updater().start(version),'doubao_login');
  assert.equal(fourth.failureCount,1);
  const fifth = await fail(updater().start(version,{recovery:{issue:fourth.issue,attemptId:fourth.attemptId}}),'disk_full');
  assert.equal(fifth.missingBytes,4321);
  assert.deepEqual(loginCalls,[info.installed.binary]);
  assert.deepEqual(downloadCalls, Array(5).fill(version));
  const nextVersion = await fail(updater().start('0.2.17'),'disk_full');
  assert.equal(nextVersion.failureCount,1);
});

test('legacy receipts are readable, unknown diagnostics and forged byte estimates are never exposed', async t => {
  const info = await installation(t), controller = connectorUpdater({...info,launch(){}});
  await fs.writeFile(path.join(info.root,'connector-update.json'),JSON.stringify({phase:'failed',version:'0.2.16',
    error:'更新未完成，已恢复之前的连接器，可以重试。'}));
  assert.equal(controller.status().issue,'restored');
  const attempt=controller.start('0.2.16');
  recordUpdate(info.root,attempt.attemptId,{phase:'failed',issue:'new_private_code',error:'private-diagnostic',missingBytes:456});
  assert.equal(controller.status().issue,'local_problem');
  assert.equal(controller.status().missingBytes,undefined);
  assert.doesNotMatch(JSON.stringify(controller.status()),/private/);
});

test('installer IPC allowlists old and new failures and never copies subprocess text',async t=>{
  const info=await installation(t), stage=path.join(info.base,'fake-installer'),script=path.join(stage,'scripts','install-doubao.mjs');
  await fs.mkdir(path.dirname(script),{recursive:true});
  await fs.writeFile(stage+'.proof.json','{}');
  for(const [tag,code,issue] of [['restored',1,'restored'],['release_unavailable',1,'network'],['disk_full',1,'disk_full'],
    [null,4,'doubao_login'],['uninstalled',1,'uninstalled'],['bad private',1,'local_problem']]){
    await fs.writeFile(script,"console.error('private diagnostic');console.log("+JSON.stringify(JSON.stringify({updateError:tag,missingBytes:9001,error:'private diagnostic'}))+");process.exit("+code+");");
    await assert.rejects(installVerifiedRelease(stage,info.base,info.installed,()=>{}),error=>{
      assert.equal(error.issue,issue);
      assert.equal(error.missingBytes,tag==='disk_full'?9001:undefined);
      assert.doesNotMatch(error.userMessage,/private/);
      return true;
    });
  }
});

test('disk deficits are measured and broad filesystem permission failures do not imply administrator policy',async()=>{
  const {checkUpdateSpace,publicUpdateFailure}=await import('../bridge/doubao-update-issues.js');
  await assert.rejects(checkUpdateSpace('/fixture',501,async()=>({bavail:4n,bsize:100n})),{issue:'disk_full',missingBytes:101});
  await checkUpdateSpace('/fixture',400,async()=>({bavail:4n,bsize:100n}));
  await checkUpdateSpace('/fixture',400,async()=>{throw Error('unsupported');});
  for(const code of ['ENOSPC','EDQUOT']) {
    const failure=publicUpdateFailure({cause:{code}});
    assert.equal(failure.issue,'disk_full');assert.equal(failure.missingBytes,undefined);
  }
  assert.equal(publicUpdateFailure({code:'EPERM'}).issue,'local_problem');
  assert.equal(publicUpdateFailure({code:'ERROR_ACCESS_DISABLED_BY_POLICY'}).issue,'policy_blocked');
});

test('explicit Doubao login shows only the official local PNG and retains no raw CLI diagnostics', async t => {
  const {loginForUpdate}=await import('../bridge/doubao-update-login.js');
  const info=await installation(t),png=path.join(info.base,'official-login.png');
  await fs.writeFile(png,Buffer.from('89504e470d0a1a0a','hex'));
  const shown=[];
  let child;
  const launch=(file,args,options)=>{
    assert.deepEqual(args,['login','--qr=png']);
    assert.deepEqual(options.stdio,['ignore','pipe','pipe']);
    child=new EventEmitter();
    child.stdout=new PassThrough();
    child.stderr=new PassThrough();
    child.kill=()=>child.emit('close',null);
    child.stderr.write('private-token\n');
    child.stdout.write('QR_IMAGE='+png+'\n');
    return child;
  };
  const show=bytes=>{
    const viewer=new EventEmitter();
    viewer.kill=()=>{viewer.closed=true;viewer.emit('close');};
    viewer.bytes=bytes;
    shown.push(viewer);
    if (shown.length===1) child.stderr.write('QR_IMAGE='+png+'\n');
    else setImmediate(()=>child.emit('close',0));
    return viewer;
  };
  await loginForUpdate(process.execPath,{launch,show});
  assert.equal(shown.length,2);
  assert.ok(shown.every(viewer=>viewer.closed && viewer.bytes.equals(Buffer.from('89504e470d0a1a0a','hex'))));
  await assert.rejects(loginForUpdate(process.execPath,{launch,show:()=>{
    const viewer=new EventEmitter();
    viewer.kill=()=>{};
    setImmediate(()=>viewer.emit('close'));
    return viewer;
  }}),{issue:'doubao_login'});
  await fs.writeFile(png,'private-token');
  await assert.rejects(loginForUpdate(process.execPath,{launch,show:()=>assert.fail('bad PNG opened')}),error=>{
    assert.equal(error.issue,'doubao_login');
    assert.doesNotMatch(error.message,/private-token|official-login/);
    return true;
  });
});

test('a failed loopback health check is a local recovery issue',async t=>{
  const info=await installation(t);
  t.mock.method(globalThis,'fetch',async()=>{throw Object.assign(Error('private health detail'),{code:'ECONNREFUSED'});});
  await assert.rejects(verifiedInstallation(info.base,info.root,info.current),{issue:'local_problem'});
});

test('automatic download ignores the former opt-out and starts once even during a turn', async t => {
  const info = await installation(t), launch = t.mock.fn();
  await fs.writeFile(path.join(info.root, 'connector-preferences.json'), '{"autoUpdate":false}');
  const controller = () => connectorUpdater({ ...info, ready: () => true, launch });
  const start = () => controller().start('0.2.16', {busy:true,automatic:true});
  const first = start();
  assert.equal(first.phase, 'preparing');
  assert.deepEqual(start(), first);
  recordUpdate(info.root, first.attemptId, { phase: 'failed', issue: 'doubao_login' });
  assert.equal(start().phase, 'failed');
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(controller().start('0.2.16').phase, 'preparing');
  assert.equal(launch.mock.callCount(), 2);
});

test('a transient download failure can retry once, a newer release is independent', async t => {
  const info = await installation(t);
  const updater = connectorUpdater({ ...info, ready: () => true, launch() {} });
  const start = (version = '0.2.16') => updater.start(version, {automatic:true});
  for (let n = 1; n <= 2; n++) {
    const job = start();
    assert.equal(job.phase, 'preparing');
    recordUpdate(info.root, job.attemptId, {phase:'failed',issue:'network'});
    assert.equal(updater.status().failureCount, n);
  }
  assert.equal(start().phase, 'failed');
  assert.equal(start('0.2.17').phase, 'preparing');
});
