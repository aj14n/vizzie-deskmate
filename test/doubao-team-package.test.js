import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { teamPaths,teamPackageManager,installedTeamPackage,bindTeamWorkspace,discoverManagedTeam,unpackTeamPackage } from '../bridge/doubao-team-package.js';

async function fixture(t){
  const base=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'vd-team-package-')));
  t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const paths=teamPaths(path.join(base,'data'),path.join(base,'home'),'example-team');
  return {base,paths};
}
async function archive(version='0.3.0',extra={}){
  const zip=new JSZip();
  zip.file('plugin.json',JSON.stringify({name:'example-team',version}));
  zip.file('skills/vizzie-check-card/SKILL.md','---\nname: vizzie-check-card\ndescription: Verify a card\nmetadata:\n  display_name: 验收卡\n---\nRead ../../framework/rules.json.');
  zip.file('skills/vizzie-check-card/references/rules.json',JSON.stringify({packageVersion:version}));
  zip.file('framework/rules.json',JSON.stringify({version}));
  for(const [name,bytes]of Object.entries(extra))zip.file(name,bytes);
  return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
}
test('installs the whole package, binds local skill discovery and retains shared resources',async t=>{
  const {paths,base}=await fixture(t);const bytes=await archive();
  const manager=teamPackageManager({paths,release:async()=>({version:'0.3.0'}),download:async()=>bytes,
    reload:async record=>{await bindTeamWorkspace(path.join(base,'chat'),record,paths);return true;}});
  manager.start('0.3.0');await manager.wait();assert.equal(manager.status().phase,'done');
  const current=await installedTeamPackage(paths);assert.equal(current.version,'0.3.0');
  assert.equal(JSON.parse(await fs.readFile(path.join(base,'chat/.agents/skills/example-team/framework/rules.json'))).version,'0.3.0');
  const found=await discoverManagedTeam(paths,[{name:'vizzie-check-card'}]);
  assert.equal(found.status,'ready');assert.equal(found.packages[0].source,'managed');
  assert.equal((await discoverManagedTeam(paths,[])).status,'unavailable');
});
test('update waits for active design work, then switches once and preserves the previous version',async t=>{
  const {paths}=await fixture(t);let version='0.3.0',busy=false,downloads=0;
  const manager=teamPackageManager({paths,busy:()=>busy,release:async()=>({version}),download:async(_,v)=>{downloads++;return archive(v);}});
  manager.start(version);await manager.wait();const previous=await installedTeamPackage(paths);
  version='0.3.1';busy=true;manager.start(version);manager.start(version);
  for(let i=0;i<100&&manager.status().phase!=='waiting';i++)await new Promise(r=>setTimeout(r,10));
  assert.equal(manager.status().phase,'waiting');assert.equal((await installedTeamPackage(paths)).version,'0.3.0');
  busy=false;await manager.wait();assert.equal((await installedTeamPackage(paths)).version,'0.3.1');
  assert.equal(downloads,2);assert.ok(await fs.stat(previous.directory));
});
test('failed reload restores the old package and initial failure leaves no active package',async t=>{
  const {paths}=await fixture(t);let version='0.3.0',accept=true;
  const manager=teamPackageManager({paths,release:async()=>({version}),download:(_,v)=>archive(v),reload:async()=>accept});
  manager.start(version);await manager.wait();accept=false;version='0.3.1';
  manager.start(version);await manager.wait();assert.equal(manager.status().phase,'failed');
  assert.equal((await installedTeamPackage(paths)).version,'0.3.0');
  assert.equal(manager.status().issue,'unavailable');
  const second=teamPaths(path.join(paths.store,'isolated'),path.join(paths.store,'other-home'),'example-team');
  const other=teamPackageManager({paths:second,release:async()=>({version}),download:(_,v)=>archive(v),reload:async()=>false});
  other.start(version);await other.wait();assert.equal(await installedTeamPackage(second),null);
});
test('rejects malformed archives, identity/version mismatch and paths outside the package',async t=>{
  const {base}=await fixture(t);
  await assert.rejects(unpackTeamPackage(Buffer.from('invalid'),path.join(base,'bad'),'0.3.0','example-team'));
  await assert.rejects(unpackTeamPackage(await archive(),path.join(base,'wrong'),'0.3.1','example-team'));
  await assert.rejects(unpackTeamPackage(await archive('0.3.0',{'../outside':'bad'}),path.join(base,'escape'),'0.3.0','example-team'));
  const zip=new JSZip();zip.file('plugin.json','{"name":"other","version":"0.3.0"}');
  await assert.rejects(unpackTeamPackage(await zip.generateAsync({type:'nodebuffer'}),path.join(base,'other'),'0.3.0','example-team'));
});
test('never replaces an unmanaged directory or installs a stale requested version',async t=>{
  const {paths}=await fixture(t);await fs.mkdir(paths.link,{recursive:true});await fs.writeFile(path.join(paths.link,'mine'),'keep');
  const manager=teamPackageManager({paths,release:async()=>({version:'0.3.0'}),download:()=>archive()});
  manager.start('0.3.0');await manager.wait();assert.equal(manager.status().issue,'conflict');
  assert.equal(await fs.readFile(path.join(paths.link,'mine'),'utf8'),'keep');
  const clean=await fixture(t);
  const other=teamPackageManager({paths:clean.paths,release:async()=>({version:'0.3.0'}),download:()=>archive()});
  other.start('0.2.9');await other.wait();assert.equal(other.status().issue,'changed');
});
test('download permissions and login failures are explicit; credentials never enter public status',async t=>{
  const {paths}=await fixture(t);const secret='private-credential';
  const manager=teamPackageManager({paths,release:async()=>{throw Object.assign(Error(secret),{issue:'login'});}});
  await manager.check();assert.equal(manager.status().checkIssue,'login');assert.ok(!JSON.stringify(manager.status()).includes(secret));
  manager.start('0.3.0');await manager.wait();assert.ok(!JSON.stringify(manager.status()).includes(secret));
});
test('detects modified and unexpected package files and can repair without deleting the previous copy',async t=>{
  const {paths}=await fixture(t);
  const manager=teamPackageManager({paths,release:async()=>({version:'0.3.0'}),download:()=>archive()});
  manager.start('0.3.0');await manager.wait();const original=await installedTeamPackage(paths);
  await fs.writeFile(path.join(original.directory,'unexpected.md'),'local edit');
  await assert.rejects(installedTeamPackage(paths));
  const status=await manager.check();assert.equal(status.latestVersion,'0.3.0');assert.equal(status.phase,'failed');assert.equal(status.checkIssue,undefined);
  manager.start('0.3.0');await manager.wait();const repaired=await installedTeamPackage(paths);
  assert.notEqual(original.directory,repaired.directory);
  assert.equal(await fs.readFile(path.join(original.directory,'unexpected.md'),'utf8'),'local edit');
});

test('a stopped connector cannot activate a late download',async t=>{
  const {paths}=await fixture(t);let finish;
  const manager=teamPackageManager({paths,release:async()=>({version:'0.3.0'}),download:()=>new Promise(resolve=>{finish=resolve;})});
  manager.start('0.3.0');
  for(let i=0;i<100&&!finish;i++)await new Promise(r=>setTimeout(r,5));
  manager.stop();finish(await archive());await manager.wait();
  assert.equal(await installedTeamPackage(paths),null);assert.equal(manager.status().issue,'interrupted');
});

test('a late registry check cannot overwrite the installed version after an update',async t=>{
  const {paths}=await fixture(t);let latest='0.3.0',releaseCheck;
  const manager=teamPackageManager({paths,release:()=>releaseCheck?new Promise(r=>releaseCheck=r):Promise.resolve({version:latest}),download:(_,v)=>archive(v)});
  manager.start('0.3.0');await manager.wait();
  latest='0.3.1';releaseCheck=true;
  const checking=manager.check();
  while(typeof releaseCheck!=='function')await new Promise(r=>setTimeout(r,5));
  manager.start('0.3.1');
  const resolve=releaseCheck;releaseCheck=null;resolve({version:latest});
  await checking;await manager.wait();
  assert.equal(manager.status().installedVersion,'0.3.1');assert.equal(manager.status().phase,'done');
});
