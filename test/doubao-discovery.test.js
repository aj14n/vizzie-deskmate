import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { panelSkills } from '../src/v7-catalog.js';
import { clearAccountSkillCache, discoverAccountSkills, resolveAccountSkill, skillAccountScope } from '../bridge/doubao-discovery.js';

async function recordInstall(root, workspace, skills, otherWorkspaces = {}) {
  const dir = path.join(root, 'sandbox_envs_dir', '.state');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Preferences'), JSON.stringify({
    saman: { user_agent_workspace: { remote_skill_install_info_v2: { ...otherWorkspaces, [workspace]: { skills } } } },
  }));
}

async function writeSkill(dir, name, text) {
  await fs.mkdir(path.join(dir, name), { recursive: true });
  await fs.writeFile(path.join(dir, name, 'SKILL.md'), text);
}

test('Windows lists and resolves slash-keyed installs only for the matching workspace', {
  skip: process.platform !== 'win32',
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-win-skills-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const slashKey = workspace.replaceAll('\\', '/');
  const entry = { name: 'demo', id: 's1', skill_source_type: 'SYSTEM', status: 'READY' };
  await recordInstall(root, slashKey, [entry]);
  for (const user of ['123', '456']) {
    await writeSkill(path.join(root, 'agent_mode', user, 'workspace/.skills'), 'demo', '---\nname: demo\n---\n');
  }
  const discover = (user, commands, _, selection) => discoverAccountSkills(user, commands, root, selection);
  assert.deepEqual(await discover('456'), []);
  assert.deepEqual(panelSkills(await discover('123')).map(s => s.key), ['system:s1']);
  const select = () => resolveAccountSkill('123', {
    skill: 'demo', expectedSkillKey: 'system:s1', expectedSkillAccount: skillAccountScope('123'),
  }, discover);
  assert.equal(await select(), await fs.realpath(path.join(workspace, '.skills/demo/SKILL.md')));

  // A native entry takes precedence even if an earlier slash-keyed install is still READY.
  await recordInstall(root, workspace, [{ ...entry, status: 'DISABLED' }], { [slashKey]: { skills: [entry] } });
  await assert.rejects(select(), /刷新/);
  assert.deepEqual(await discover('123'), []);
});

test('tier and display order are independent of installation source', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-skills-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const remote = path.join(workspace, '.skills'), personal = path.join(workspace, '.user_skills');
  const write = (dir, name, tier, order) => writeSkill(dir, name,
    '---\nname: ' + name + '\nmetadata:\n  vd_tier: ' + tier + '\n  vd_order: ' + order + '\n---\n');
  await write(personal, 'mine', 'curated', 10);
  await write(remote, 'company', 'unsupported', 1);
  await write(remote, 'shared', 'community', 3);
  await write(remote, 'system', 'curated', 20);
  await write(remote, 'off', 'curated', 1);
  await write(personal, 'off', 'community', 1);
  await recordInstall(root, workspace, [
    { name: 'company', id: 'e1', skill_source_type: 'ENTERPRISE', status: 'READY' },
    { name: 'system', id: 's1', skill_source_type: 'SYSTEM', status: 'READY' },
    { name: 'shared', id: 'st1', skill_source_type: 'STORE', status: 'READY' },
    { name: 'off', id: 'e2', skill_source_type: 'ENTERPRISE', status: 'DISABLED' },
  ]);
  const items = panelSkills(await discoverAccountSkills('123', [], root));
  assert.deepEqual(items.map(s => [s.key, s.tier]), [
    ['personal:mine', 'curated'], ['system:s1', 'curated'], ['personal:off', 'community'],
    ['store:st1', 'community'], ['enterprise:e1', 'other'],
  ]);
});

test('same-name selections are resolved against the current source even inside the display cache lifetime', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-source-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const entry = { name: 'shared', id: 'e1', skill_source_type: 'ENTERPRISE', status: 'READY' };
  await recordInstall(root, workspace, [entry]);
  for (const folder of ['.skills', '.user_skills']) {
    await writeSkill(path.join(workspace, folder), 'shared', '---\nname: shared\n---\n');
  }
  const discover = (user, commands, _, selection) => discoverAccountSkills(user, commands, root, selection);
  const select = (key, user = '123') => resolveAccountSkill(user,
    { skill: 'shared', expectedSkillKey: key, expectedSkillAccount: skillAccountScope('123') }, discover);
  const items = await discover('123');
  assert.deepEqual(items.map(s => s.key).sort(), ['enterprise:e1','personal:shared']);
  assert.ok(items.every(s => s.ambiguousName && !s.file));
  await assert.rejects(select(undefined), /刷新/);
  await assert.rejects(select('enterprise:e1','234'), /刷新/);
  for (const [key, folder] of [['enterprise:e1','.skills'], ['personal:shared','.user_skills']]) {
    assert.equal(await select(key), await fs.realpath(path.join(workspace, folder, 'shared/SKILL.md')));
  }
  await fs.rm(path.join(workspace, '.user_skills/shared/SKILL.md'));
  await assert.rejects(select('personal:shared'), /刷新/);
  await recordInstall(root, workspace, [{ ...entry, id: 'e2' }]);
  await assert.rejects(select('enterprise:e1'), /刷新/);
  await recordInstall(root, workspace, [entry, { ...entry, id:'s1', skill_source_type:'STORE' }]);
  await assert.rejects(select('enterprise:e1'), /刷新/);
  await assert.rejects(select('store:s1'), /刷新/);
});

test('discoverAccountSkills caches scans until invalidated', async t => {
  clearAccountSkillCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  await writeSkill(path.join(workspace, '.skills'), 'demo', '---\nname: demo\ndescription: v1\n---\n');
  await recordInstall(root, workspace, [
    { name: 'demo', id: 'd1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 1 },
  ]);

  const first = await discoverAccountSkills('123', [], root);
  assert.equal(first[0].description, 'v1');
  // Overwrite SKILL.md without changing directory mtime or Preferences.
  await fs.writeFile(path.join(workspace, '.skills/demo/SKILL.md'), '---\nname: demo\ndescription: v2\n---\n');
  const cached = await discoverAccountSkills('123', [], root);
  assert.equal(cached[0].description, 'v1');
  clearAccountSkillCache();
  const refreshed = await discoverAccountSkills('123', [], root);
  assert.equal(refreshed[0].description, 'v2');
});

test('discoverAccountSkills rejects invalid userId and skips symlink escapes', async t => {
  clearAccountSkillCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-guard-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-outside-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await assert.rejects(discoverAccountSkills('not-digits', [], root), /无效/);

  const workspace = path.join(root, 'agent_mode/123/workspace');
  const otherPersonal = path.join(root, 'agent_mode/456/workspace/.user_skills/cross-account');
  await fs.mkdir(path.join(workspace, '.skills'), { recursive: true });
  await fs.mkdir(otherPersonal, { recursive: true });
  await fs.writeFile(path.join(outside, 'SKILL.md'), '---\nname: escape\n---\n');
  await fs.writeFile(path.join(otherPersonal, 'SKILL.md'), '---\nname: cross-account\n---\n');
  await fs.symlink(outside, path.join(workspace, '.skills/escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await fs.symlink(otherPersonal, path.join(workspace, '.skills/cross-account'), process.platform === 'win32' ? 'junction' : 'dir');
  await recordInstall(root, workspace, [
    { name: 'escape', id: 'x1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 0 },
    { name: 'cross-account', id: 'x2', skill_source_type: 'ENTERPRISE', status: 'READY', order: 1 },
  ]);
  assert.deepEqual(await discoverAccountSkills('123', [], root), []);

  // Redirecting the entire .skills directory to another account's .user_skills must also be rejected.
  const hijackedWorkspace = path.join(root, 'agent_mode/789/workspace');
  await fs.mkdir(hijackedWorkspace, { recursive: true });
  await fs.symlink(path.join(root, 'agent_mode/456/workspace/.user_skills'), path.join(hijackedWorkspace, '.skills'), process.platform === 'win32' ? 'junction' : 'dir');
  await recordInstall(root, hijackedWorkspace, [
    { name: 'cross-account', id: 'x3', skill_source_type: 'ENTERPRISE', status: 'READY', order: 0 },
  ]);
  assert.deepEqual(await discoverAccountSkills('789', [], root), []);
});
