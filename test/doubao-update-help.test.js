import test from 'node:test';
import assert from 'node:assert/strict';
import { copyRepairInstruction, hasUpdateDestination, openUpdateDestination, repairInstruction } from '../src/doubao-update-help.js';
import { openUpdateDesktop } from '../bridge/doubao-update-desktop.js';

function replaceGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis,name);
  Object.defineProperty(globalThis,name,{value,configurable:true});
  t.after(() => { if (original) Object.defineProperty(globalThis,name,original); else delete globalThis[name]; });
}

test('a clipboard handoff contains the actionable version and only bounded diagnostic fields', async t => {
  let copied;
  replaceGlobal(t,'navigator',{clipboard:{writeText:async text => {copied=text;}}});
  await copyRepairInstruction({currentVersion:'0.2.14',targetVersion:'0.2.15',phase:'failed',issue:'restored',error:'private-file',token:'private-token'});
  assert.match(copied,/检查并修复.*设计同桌/);
  assert.match(copied,/0\.2\.14/);
  assert.match(copied,/0\.2\.15/);
  assert.match(copied,/已恢复旧版/);
  assert.match(copied,/releases\/latest\/download\/vizzie-release\.json/);
  assert.doesNotMatch(copied,/api\.github\.com|expanded_assets/);
  assert.doesNotMatch(copied,/private-file|private-token/);
  assert.doesNotMatch(repairInstruction({currentVersion:'bad\nvalue',targetVersion:'javascript:bad',phase:'constructor',issue:'untrusted detail'}),/bad|constructor|untrusted/);
});

test('sandbox clipboard fallback removes its hidden field and does not report denied copies as successful', async t => {
  let appended, removed = 0, focused = 0, allow = true;
  replaceGlobal(t,'navigator',{clipboard:{writeText:async () => {throw Error('denied');}}});
  replaceGlobal(t,'document',{
    activeElement:{focus:() => focused++},
    createElement:() => ({style:{},setAttribute(){},select(){},remove(){removed++;}}),
    body:{appendChild:field => {appended=field;}},
    execCommand:cmd => cmd==='copy' && allow,
  });
  await copyRepairInstruction({issue:'repair'});
  assert.match(appended.value,/自动恢复未完成/);
  assert.match(appended.style.cssText, /(?:^|;)\s*opacity\s*:\s*0(?:\s*;|$)/);
  allow=false;
  await assert.rejects(copyRepairInstruction({}),/复制修复指令/);
  assert.equal(removed,2);assert.equal(focused,2);
});

test('desktop recovery supports only the two fixed operating system actions',async () => {
  const calls = [];
  for (const platform of ['darwin','win32']) for (const key of ['doubaoWork','storage']) {
    await openUpdateDesktop(key, platform, async (cmd,args) => calls.push([cmd,args]));
  }
  assert.deepEqual(calls[0],['/usr/bin/open',['-b','com.work.pc.doubao']]);
  assert.match(calls[1][1][0],/settings.Storage$/);
  assert.match(calls[2][1].at(-1),/doubaoworkapp:/);
  assert.match(calls[3][1].at(-1),/ms-settings:storagesense/);
  await assert.rejects(openUpdateDesktop('https://example.com','darwin',()=>assert.fail()),/未知/);
  let sent;
  await openUpdateDestination('storage',async (...args) => {sent=args;});
  assert.equal(sent[0],'/connector-update/open');
  assert.deepEqual(sent[1],{destination:'storage'});
  assert.equal(hasUpdateDestination('doubaoWork'),false);
  await assert.rejects(openUpdateDestination('doubaoWork'),/开通/);
  assert.equal(hasUpdateDestination('__proto__'),false);
  await assert.rejects(openUpdateDestination('https://example.com/'),/开通/);
});


test('release help opens the official release page without sending local data', async t => {
  let link;
  replaceGlobal(t, 'document', { createElement: () => (link = { click() { this.opened = true; } }) });
  await openUpdateDestination('releases');
  assert.equal(link.opened, true);
  assert.equal(link.href, 'https://github.com/aj14n/vizzie-deskmate/releases/latest');
  assert.equal(link.rel, 'noopener noreferrer');
  await openUpdateDestination('guide');
  assert.equal(link.href, 'https://github.com/aj14n/vizzie-deskmate/blob/main/docs/guide.md');
});
