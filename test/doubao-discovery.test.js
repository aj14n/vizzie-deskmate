import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverTeamPackage } from '../bridge/doubao-discovery.js';

test('team discovery requires compatible metadata, a live command and matching loaded resources',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'vd-team-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const workspace=path.join(root,'agent_mode/123/workspace'),pkg=path.join(workspace,'plugins/1'),skill=path.join(pkg,'skills/check'),runtime=path.join(workspace,'.user_skills/check');
  await fs.mkdir(skill,{recursive:true});await fs.writeFile(path.join(skill,'SKILL.md'),'---\nname: check\nmetadata:\n  display_name: Test\n---\n');await fs.writeFile(path.join(skill,'rules.json'),'{"value":1}');
  const manifest=version=>fs.writeFile(path.join(pkg,'plugin.json'),JSON.stringify({name:'example-skills',version}));const discover=commands=>discoverTeamPackage('123',commands??[{name:'check'}],root,'example-skills');
  await manifest('0.2.0');assert.equal((await discover()).status,'incompatible');
  await manifest('0.2.3');assert.equal((await discover()).status,'version_mismatch');
  await fs.cp(skill,runtime,{recursive:true});assert.equal((await discover()).status,'ready');
  assert.equal((await discover([])).status,'unavailable');
  await fs.writeFile(path.join(runtime,'rules.json'),'{"value":2}');assert.equal((await discover()).status,'version_mismatch');
  await fs.copyFile(path.join(skill,'rules.json'),path.join(runtime,'rules.json'));await manifest('1.0.0');assert.equal((await discover()).status,'incompatible');
});

test('discovery leaves a verified skill ready while other skills sync', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-team-partial-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode', '123', 'workspace');
  const pkg = path.join(workspace, 'plugins', 'team');
  const manifest = { name: 'example-skills', version: '0.2.4' };
  for (const skill of ['first', 'second']) {
    const cached = path.join(pkg, 'skills', skill);
    await fs.mkdir(cached, { recursive: true });
    await fs.writeFile(path.join(cached, 'SKILL.md'), '---\nname: ' + skill + '\n---\n');
  }
  await fs.writeFile(path.join(pkg, 'plugin.json'), JSON.stringify(manifest));
  const sync = skill => fs.cp(path.join(pkg, 'skills', skill), path.join(workspace, '.user_skills', skill), { recursive: true });
  const discover = (...names) => discoverTeamPackage('123', names.map(name => ({ name })), root, 'example-skills');
  await sync('first');
  let result = await discover('first');
  assert.equal(result.status, 'partial');
  const first = result.packages[0].skills.find(skill => skill.name === 'first');
  const second = result.packages[0].skills.find(skill => skill.name === 'second');
  assert.deepEqual([first.name, first.available, first.verified, first.reason], ['first', true, true, undefined]);
  assert.deepEqual([second.name, second.available, second.verified], ['second', false, false]);
  assert.match(second.reason, /尚未加载/);

  result = await discover('first', 'second');
  assert.equal(result.status, 'partial');
  assert.match(result.packages[0].skills.find(skill => skill.name === 'second').reason, /更新团队插件/);
  await sync('second');
  assert.equal((await discover('first', 'second')).status, 'ready');

  await fs.rm(path.join(pkg, 'skills', 'second', 'SKILL.md'));
  result = await discover('first', 'second');
  assert.equal(result.status, 'partial');
  assert.match(result.packages[0].skills.find(skill => skill.name === 'second').reason, /无法读取/);

  await fs.cp(pkg, path.join(workspace, 'plugins', 'duplicate'), { recursive: true });
  assert.equal((await discover('first')).status, 'ambiguous');
});

test('no configured skill package ignores legacy service selection', async t => {
  const previous = process.env.VIZZIE_SKILL_PACKAGE;
  process.env.VIZZIE_SKILL_PACKAGE = 'example-skills';
  t.after(() => {
    if (previous === undefined) delete process.env.VIZZIE_SKILL_PACKAGE;
    else process.env.VIZZIE_SKILL_PACKAGE = previous;
  });
  const result = await discoverTeamPackage('123', [], '/unused');
  assert.deepEqual(result, { status: 'unconfigured', packages: [], message: '' });
});
