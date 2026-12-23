import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverAccountSkills } from '../bridge/doubao-discovery.js';

async function recordInstall(root, workspace, skills) {
  const dir = path.join(root, 'sandbox_envs_dir', '.state');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Preferences'), JSON.stringify({
    saman: { user_agent_workspace: { remote_skill_install_info_v2: { [workspace]: { skills } } } },
  }));
}

test('discoverAccountSkills lists all READY Doubao skills and promotes only ENTERPRISE skills with VD metadata', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-skills-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const writeSkill = async (dir, name, text) => {
    await fs.mkdir(path.join(dir, name), { recursive: true });
    await fs.writeFile(path.join(dir, name, 'SKILL.md'), text);
  };
  await writeSkill(path.join(workspace, '.skills'), 'team-curated',
    '---\nname: team-curated\ndescription: Curated team skill\nmetadata:\n  display_name: Team Curated\n  vd_scope: plugin\n  vd_tier: curated\n  vd_order: "20"\n---\n');
  await writeSkill(path.join(workspace, '.skills'), 'team-community',
    '---\nname: team-community\ndescription: Community team skill\nmetadata:\n  vd_tier: community\n  vd_order: "5"\n---\n');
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
    { name: 'off-tool', id: 'o1', skill_source_type: 'ENTERPRISE', status: 'DISABLED', order: 0 },
    { name: 'team-curated', id: 't1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 10 },
    { name: 'team-community', id: 't2', skill_source_type: 'ENTERPRISE', status: 'READY', order: 11 },
  ]);

  const found = await discoverAccountSkills('123', [{ name: 'my-skill' }], root);
  assert.deepEqual(
    found.map(item => [item.name, item.key, item.sourceType, item.scope, item.available, item.verified]),
    [
      ['team-curated', 'plugin:team-curated', 'plugin', 'plugin', true, true],
      ['team-community', 'plugin:team-community', 'plugin', 'plugin', true, true],
      ['ent-tool', 'enterprise:e1', 'enterprise', 'other', true, true],
      ['sys-tool', 'system:s1', 'system', 'other', true, true],
      ['store-tool', 'store:st1', 'store', 'other', true, true],
      ['my-skill', 'personal:my-skill', 'personal', 'other', true, true],
    ]
  );
  assert.equal(found[0].displayName, 'Team Curated');
  assert.equal(found[2].displayName, 'Ent Tool');
});

test('discoverAccountSkills rejects invalid userId and skips symlink escapes', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-guard-'));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-outside-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));
  await assert.rejects(discoverAccountSkills('not-digits', [], root), /无效/);

  const workspace = path.join(root, 'agent_mode/123/workspace');
  await fs.mkdir(path.join(workspace, '.skills'), { recursive: true });
  await fs.writeFile(path.join(outside, 'SKILL.md'), '---\nname: escape\n---\n');
  await fs.symlink(outside, path.join(workspace, '.skills/escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await recordInstall(root, workspace, [
    { name: 'escape', id: 'x1', skill_source_type: 'ENTERPRISE', status: 'READY', order: 0 },
  ]);
  assert.deepEqual(await discoverAccountSkills('123', [], root), []);
});
