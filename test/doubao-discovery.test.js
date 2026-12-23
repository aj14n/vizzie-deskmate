import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverAccountSkills, discoverTeamPackage } from '../bridge/doubao-discovery.js';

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

function skillDigest(text) {
  return createHash('sha256').update('SKILL.md\0').update(createHash('sha256').update(text).digest()).digest('hex');
}

async function recordInstall(root, workspace, skills) {
  const dir = path.join(root, 'sandbox_envs_dir', '.state');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Preferences'), JSON.stringify({
    saman: { user_agent_workspace: { remote_skill_install_info_v2: { [workspace]: { skills } } } },
  }));
}

test('enterprise skills use the active workspace install and exact hashes independently of slash commands', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-native-'));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  const dir = path.join(root,'agent_mode/123/workspace/.skills');
  const commands = [{name:'example',description:'Personal copy'}, {name:'unrelated'}];
  const catalog = {name:'team',version:'0.3.4',skills:{}};
  const discover = (list=commands,team='team',index=catalog) => discoverTeamPackage('123',list,root,team,index);
  const text = '---\nname: example\nmetadata:\n  display_name: Example\n---\n';
  const sha = value => createHash('sha256').update(value).digest();
  catalog.skills.example = createHash('sha256').update('SKILL.md\0').update(sha(text))
    .update('refs/data.txt\0').update(sha('abc')).digest('hex');
  assert.equal((await discover()).status, 'missing');
  for (const {name} of commands) {
    await fs.mkdir(path.join(dir,name,'refs'),{recursive:true});
    await fs.writeFile(path.join(dir,name,'SKILL.md'),text);
    await fs.writeFile(path.join(dir,name,'refs/data.txt'),'abc');
  }
  const workspace = path.dirname(dir);
  const entry = { name: 'example', skill_source_type: 'ENTERPRISE', status: 'READY' };
  assert.equal((await discover()).status, 'unavailable');
  await recordInstall(root, path.join(root,'agent_mode/456/workspace'), [entry]);
  assert.equal((await discover()).status, 'unavailable');
  for (const skills of [[], [{...entry, status:'DISABLED'}], [{...entry, status:'DOWNLOADING'}],
    [{...entry, skill_source_type:'STORE'}], [entry, entry]]) {
    await recordInstall(root, workspace, skills);
    assert.equal((await discover()).status, 'unavailable');
  }
  await recordInstall(root, workspace, [entry]);
  const result = await discover([]);
  assert.equal(result.status, 'ready');
  assert.equal(result.packages[0].source,'native');
  assert.deepEqual(result.packages[0].skills.map(s=>s.displayName), ['Example']);
  assert.equal((await discover()).packages[0].skills[0].description, '');
  assert.equal((await discover(commands,'another')).status,'missing');
  assert.equal((await discover(commands,'team',null)).status,'missing');
  await fs.writeFile(path.join(dir,'example/refs/data.txt'),'changed');
  assert.equal((await discover()).status,'version_mismatch');
  await assert.rejects(discover(commands,'team',{...catalog,skills:{'../elsewhere':catalog.skills.example}}),/清单/);
});

test('a matching native catalog never falls back to a ready legacy plugin with the same name', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-coexist-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const legacy = path.join(workspace, 'plugins/old');
  const cached = path.join(legacy, 'skills/check');
  await fs.mkdir(cached, { recursive: true });
  await fs.writeFile(path.join(legacy, 'plugin.json'), JSON.stringify({ name: 'team', version: '0.3.1' }));
  await fs.writeFile(path.join(cached, 'SKILL.md'), 'old');
  await fs.cp(cached, path.join(workspace, '.user_skills/check'), { recursive: true });
  const discover = catalog => discoverTeamPackage('123', [{ name: 'check' }], root, 'team', catalog);
  const catalog = { name: 'team', version: '0.3.2', skills: { check: skillDigest('new') } };
  assert.equal((await discover()).status, 'ready');
  assert.equal((await discover({ ...catalog, name: 'other' })).status, 'ready');
  assert.equal((await discover(catalog)).status, 'missing');
  await assert.rejects(discover({ ...catalog, skills: {} }), /清单/);
  const flat = path.join(workspace, '.skills/check');
  await recordInstall(root, workspace, [{ name: 'check', skill_source_type: 'ENTERPRISE', status: 'READY' }]);
  await fs.mkdir(flat, { recursive: true });
  await fs.writeFile(path.join(flat, 'SKILL.md'), 'old');
  assert.equal((await discover(catalog)).status, 'version_mismatch');
  await fs.writeFile(path.join(flat, 'SKILL.md'), 'new');
  const result = await discover(catalog);
  assert.equal(result.status, 'ready');
  assert.equal(result.packages[0].source, 'native');
  assert.equal(result.packages[0].version, catalog.version);
  assert.equal(result.packages[0].skills[0].packageHash, catalog.skills.check);
});

test('a signed enterprise update follows the installed release without trusting personal skills or mixed versions', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-signed-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const dir = path.join(workspace, '.skills');
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const policy = { name:'demo', version:'0.3.4', skills:{ check:skillDigest('v4'), old:skillDigest('old') },
    updates:{ anchor:'check', ids:{ check:'1', old:'2' },
      publicKey:publicKey.export({ format:'der', type:'spki' }).subarray(-32).toString('hex') } };
  const discover = () => discoverTeamPackage('123', [{ name:'check',description:'personal' }], root, 'demo', policy);
  const records = ['check','old','added'].map((name,i) => ({ name, id:String(i+1), skill_source_type:'ENTERPRISE',status:'READY' }));
  assert.equal((await discover()).status,'missing');
  for (const [status, issue] of [['DISABLED','disabled'],['PERMISSION_DENIED','permission'],['DOWNLOADING','syncing']]) {
    await recordInstall(root,workspace,[{ ...records[0],status }]);
    const result = await discover();
    assert.equal(result.issue,issue);
    assert.deepEqual(result.packages,[]);
  }
  const file = name => path.join(dir,name,'SKILL.md');
  for (const [name,text] of [['check','v4'],['old','old'],['added','pending']]) {
    await fs.mkdir(path.join(dir,name),{recursive:true});
    await fs.writeFile(file(name),text);
  }
  await recordInstall(root,workspace,records);
  assert.equal((await discover()).packages[0].version, '0.3.4');
  await fs.mkdir(path.join(dir,'check/vd'));
  const index = path.join(dir,'check/vd/release.json');
  const publish = async catalog => {
    const signature = sign(null, Buffer.from(JSON.stringify(catalog)), privateKey).toString('hex');
    await fs.writeFile(index,JSON.stringify({ catalog, signature }));
  };
  const next = { name:'demo', skills:{ added:skillDigest('new'), check:skillDigest('v5') }, version:'0.3.5' };
  await publish(next);
  await fs.writeFile(file('check'),'v5');
  assert.equal((await discover()).status, 'version_mismatch');
  await fs.writeFile(file('added'),'new');
  const update = await discover();
  assert.equal(update.status,'ready');
  assert.equal(update.packages[0].version,'0.3.5');
  assert.deepEqual(update.packages[0].skills.map(s=>s.name),['added','check']);
  await recordInstall(root,workspace,[{ ...records[0],id:'999' },...records.slice(1)]);
  const conflict = await discover();
  assert.equal(conflict.status,'unavailable');
  assert.equal(conflict.issue,'source_conflict');
  await recordInstall(root,workspace,records);
  await fs.writeFile(index,(await fs.readFile(index,'utf8')).replace('0.3.5','0.3.6'));
  assert.equal((await discover()).status,'version_mismatch');
  await publish({ ...next, name:'other' });
  assert.equal((await discover()).status,'version_mismatch');
  await publish({ ...next, version:'0.3.3' });
  assert.equal((await discover()).status,'version_mismatch');
  await publish({ ...next, version:'0.3.6' });
  assert.equal((await discover()).packages[0].version,'0.3.6');
  await fs.writeFile(file('added'),'changed');
  assert.equal((await discover()).status,'version_mismatch');
});

test('a local snapshot is explicit, isolated and does not supply enterprise files or slash commands', async t => {
  const { previewDirectory } = await import('../bridge/doubao-native-release.js');
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA : path.join(os.homedir(),'Library','Application Support');
  const data = path.join(base,'Vizzie Deskmate Dev','4332','data');
  assert.equal(previewDirectory(data,4322),undefined);
  assert.equal(previewDirectory(path.join(base,'Vizzie Deskmate','data'),4332),undefined);
  assert.equal(previewDirectory(data,4332),path.join(data,'skill-preview'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-preview-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const dir = path.join(root,'preview');
  const snap = path.join(dir,'local-test/skills/check');
  await fs.mkdir(snap,{recursive:true});
  await fs.writeFile(path.join(snap,'SKILL.md'),'local');
  const catalog = { name:'example', version:'0.3.6', skills:{check:skillDigest('local')} };
  const active = path.join(dir,'active.json');
  const discover = preview => discoverTeamPackage('123',[],root,'example',catalog,preview);
  await fs.writeFile(active,JSON.stringify({catalog,snapshot:'local-test'}));
  assert.equal((await discover()).status,'missing');
  assert.equal((await discover(dir)).packages[0].source,'preview');
  await fs.writeFile(active,JSON.stringify({catalog,snapshot:'../invalid'}));
  assert.equal((await discover(dir)).status,'version_mismatch');
  await fs.rm(active);
  assert.equal((await discover(dir)).status,'missing');
});

test('discoverAccountSkills lists enabled system, store, enterprise, and personal skills while excluding disabled and team names', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-skills-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const writeSkill = async (dir, name, text) => {
    await fs.mkdir(path.join(dir, name), { recursive: true });
    await fs.writeFile(path.join(dir, name, 'SKILL.md'), text);
  };
  await writeSkill(path.join(workspace, '.skills'), 'sys-tool', '---\nname: sys-tool\ndescription: System helper\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'store-tool', '---\nname: store-tool\ndescription: Store helper\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'ent-tool', '---\nname: ent-tool\ndescription: Enterprise helper\nmetadata:\n  display_name: Ent Tool\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'off-tool', '---\nname: off-tool\ndescription: Disabled helper\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'team-only', '---\nname: team-only\ndescription: Should be excluded\n---\n');
  await writeSkill(path.join(workspace, '.user_skills'), 'my-skill', '---\nname: my-skill\ndescription: Personal helper\n---\n');
  await writeSkill(path.join(workspace, '.user_skills'), 'team-only', '---\nname: team-only\ndescription: Impostor personal copy\n---\n');
  await writeSkill(path.join(workspace, '.user_skills'), 'off-tool', '---\nname: off-tool\ndescription: Disabled shadow copy\n---\n');
  await fs.mkdir(path.join(workspace, '.user_skills/broken-skill'), { recursive: true });
  await recordInstall(root, workspace, [
    { name: 'sys-tool', id: 's1', skill_source_type: 'SYSTEM', status: 'READY', order: 2 },
    { name: 'store-tool', id: 'st1', skill_source_type: 'STORE', status: 'READY', order: 3 },
    { name: 'ent-tool', id: 'e1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 1 },
    { name: 'off-tool', id: 'o1', skill_source_type: 'ENTERPRISE', status: 'DISABLED', order: 0 },
    { name: 'team-only', id: 't1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 0 },
  ]);
  const found = await discoverAccountSkills('123', [{ name: 'my-skill' }], root, new Set(['team-only']));
  assert.deepEqual(
    found.map(item => [item.name, item.key, item.sourceType, item.scope, item.available, item.verified]),
    [
      ['ent-tool', 'enterprise:e1', 'enterprise', 'other', true, true],
      ['sys-tool', 'system:s1', 'system', 'other', true, true],
      ['store-tool', 'store:st1', 'store', 'other', true, true],
      ['my-skill', 'personal:my-skill', 'personal', 'other', true, true],
    ]
  );
  assert.equal(found[0].displayName, 'Ent Tool');
});
