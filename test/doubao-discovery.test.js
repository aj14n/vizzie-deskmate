import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { clearAccountSkillCache, discoverAccountSkills } from '../bridge/doubao-discovery.js';

async function recordInstall(root, workspace, skills) {
  const dir = path.join(root, 'sandbox_envs_dir', '.state');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Preferences'), JSON.stringify({
    saman: { user_agent_workspace: { remote_skill_install_info_v2: { [workspace]: { skills } } } },
  }));
}

async function writeSkill(dir, name, text) {
  await fs.mkdir(path.join(dir, name), { recursive: true });
  await fs.writeFile(path.join(dir, name, 'SKILL.md'), text);
}

test('discoverAccountSkills lists READY skills, promotes only ENTERPRISE + vd_scope: plugin, and sorts team > personal > general', async t => {
  clearAccountSkillCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-skills-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  await writeSkill(path.join(workspace, '.skills'), 'team-curated',
    '---\nname: team-curated\ndescription: Curated team skill\nmetadata:\n  display_name: Team Curated\n  vd_scope: plugin\n  vd_tier: curated\n  vd_order: "20"\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'team-community',
    '---\nname: team-community\ndescription: Community team skill\nmetadata:\n  vd_scope: plugin\n  vd_tier: community\n  vd_order: "5"\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'ent-tier-only',
    '---\nname: ent-tier-only\ndescription: Enterprise tier only\nmetadata:\n  vd_tier: curated\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'ent-tool',
    '---\nname: ent-tool\ndescription: Enterprise helper\nmetadata:\n  display_name: Ent Tool\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'sys-tool',
    '---\nname: sys-tool\ndescription: System helper\nmetadata:\n  vd_scope: plugin\n  vd_tier: curated\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'store-tool',
    '---\nname: store-tool\ndescription: Store helper\nmetadata:\n  vd_scope: plugin\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'off-tool',
    '---\nname: off-tool\ndescription: Disabled helper\nmetadata:\n  vd_scope: plugin\n---\n');
  await writeSkill(path.join(workspace, '.user_skills'), 'my-skill',
    '---\nname: my-skill\ndescription: Personal helper\nmetadata:\n  vd_scope: plugin\n  vd_tier: curated\n---\n');
  await writeSkill(path.join(workspace, '.user_skills'), 'off-tool',
    '---\nname: off-tool\ndescription: Disabled shadow copy\n---\n');
  await fs.mkdir(path.join(workspace, '.user_skills/broken-skill'), { recursive: true });
  await recordInstall(root, workspace, [
    { name: 'sys-tool', id: 's1', skill_source_type: 'SYSTEM', status: 'READY', order: 2 },
    { name: 'store-tool', id: 'st1', skill_source_type: 'STORE', status: 'READY', order: 3 },
    { name: 'ent-tool', id: 'e1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 1 },
    { name: 'ent-tier-only', id: 'e2', skill_source_type: 'ENTERPRISE', status: 'READY', order: 4 },
    { name: 'off-tool', id: 'o1', skill_source_type: 'ENTERPRISE', status: 'DISABLED', order: 0 },
    { name: 'team-curated', id: 't1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 10 },
    { name: 'team-community', id: 't2', skill_source_type: 'ENTERPRISE', status: 'READY', order: 11 },
  ]);

  const found = await discoverAccountSkills('123', [{ name: 'my-skill' }], root);
  assert.deepEqual(
    found.map(item => [item.name, item.key, item.sourceType, item.scope]),
    [
      ['team-curated', 'plugin:team-curated', 'plugin', 'plugin'],
      ['team-community', 'plugin:team-community', 'plugin', 'plugin'],
      ['my-skill', 'personal:my-skill', 'personal', 'other'],
      ['ent-tool', 'enterprise:e1', 'enterprise', 'other'],
      ['sys-tool', 'system:s1', 'system', 'other'],
      ['store-tool', 'store:st1', 'store', 'other'],
      ['ent-tier-only', 'enterprise:e2', 'enterprise', 'other'],
    ]
  );
  assert.equal(found[0].displayName, 'Team Curated');
  assert.equal(found[3].displayName, 'Ent Tool');
});

test('discoverAccountSkills applies team > personal > general priority and avoids null/empty order sorting first', async t => {
  clearAccountSkillCache();
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-prio-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  await writeSkill(path.join(workspace, '.skills'), 'shared-team',
    '---\nname: shared-team\nmetadata:\n  vd_scope: plugin\n---\n');
  await writeSkill(path.join(workspace, '.user_skills'), 'shared-team',
    '---\nname: shared-team\ndescription: Personal shadow\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'shared-gen',
    '---\nname: shared-gen\ndescription: General\n---\n');
  await writeSkill(path.join(workspace, '.user_skills'), 'shared-gen',
    '---\nname: shared-gen\ndescription: Personal override\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'null-order', '---\nname: null-order\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'empty-order', '---\nname: empty-order\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'first-order', '---\nname: first-order\n---\n');
  await recordInstall(root, workspace, [
    { name: 'shared-team', id: 'st-team', skill_source_type: 'STORE', status: 'READY', order: 1 },
    { name: 'shared-team', id: 'ent-team', skill_source_type: 'ENTERPRISE', status: 'READY', order: 2 },
    { name: 'shared-gen', id: 'st-gen', skill_source_type: 'STORE', status: 'READY', order: 1 },
    { name: 'null-order', id: 'n1', skill_source_type: 'SYSTEM', status: 'READY', order: null },
    { name: 'empty-order', id: 'e1', skill_source_type: 'SYSTEM', status: 'READY', order: '' },
    { name: 'first-order', id: 'f1', skill_source_type: 'SYSTEM', status: 'READY', order: 1 },
  ]);

  const found = await discoverAccountSkills('123', [], root);
  assert.deepEqual(
    found.map(item => [item.name, item.key, item.scope]),
    [
      ['shared-team', 'plugin:shared-team', 'plugin'],
      ['shared-gen', 'personal:shared-gen', 'other'],
      ['first-order', 'system:f1', 'other'],
      ['empty-order', 'system:e1', 'other'],
      ['null-order', 'system:n1', 'other'],
    ]
  );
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
  await fs.writeFile(path.join(otherPersonal, 'SKILL.md'), '---\nname: cross-account\nmetadata:\n  vd_scope: plugin\n---\n');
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
