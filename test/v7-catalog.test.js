import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { discoverTeamPackage } from '../bridge/doubao-discovery.js';
import { discoverManagedTeam, teamPackageManager, teamPaths } from '../bridge/doubao-team-package.js';
import { skillVisuals } from '../bridge/doubao-skill-visuals.js';
import { panelSkills, featuredSkills, isSkillFavorited, toggleSkillFavorite } from '../src/v7-catalog.js';

test('quick start shows examples until there are visible, usable plugin skills', () => {
  const item = { scope: 'plugin', ready: true, order: 5 };
  const unavailable = [{ ...item, ready: false }, { ...item, visibility: 'hidden' }, { ...item, scope: 'other' }];
  assert.deepEqual(featuredSkills([]), []);
  assert.deepEqual(featuredSkills(unavailable), []);
  const [helper] = panelSkills([{...item, name: 'test-helper', visibility:'featured', isSupport:true}]);
  assert.equal(helper.isSupport, true);
  assert.deepEqual(featuredSkills([{...helper, ready:true}]), []);
  const featured = { ...item, visibility: 'featured', order: 9 };
  const sorted = [1, 2, 3, 4].map(order => ({...item, order}));
  assert.deepEqual(featuredSkills([...unavailable, ...sorted.slice().reverse(), featured]), [featured, ...sorted.slice(0, 3)]);
});

const header = `---
name: check
description: >-
  long
  description
metadata:
  display_name: "Show: test"
  display_description: short # plain text only
  vd_tier: community
  vd_order: 000123
  vd_author: sample@example.com
  vd_visibility: featured
  vd_icon: vd/icon.svg
  vd_artwork: vd/artwork.png
---
  display_name: ignored
`;
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 11 11"><rect width="1" height="1" fill="#ccf"/></svg>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');

async function temporary(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd-display-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return root;
}

test('V7 catalog preserves the first runtime decision for each command and normalizes optional display data', () => {
  const [first, second, third, ...rest] = panelSkills([
    { name: '  ' }, null,
    { name: ' check ', available: true, verified: false, reason: 'pending', packageHash: 'pkg', displayName: 'Check' },
    { name: 'check', available: true, verified: true },
    { name: 'other', description: 'Long', metadata: { vd_visibility: 'invalid', vd_order: '1000000' } },
    { name: 'third', metadata: { vd_tier: 'curated', vd_visibility: 'hidden', vd_order: 0 } },
  ]);
  assert.equal(rest.length, 0);
  assert.deepEqual([first.name, first.displayName, first.available, first.verified, first.reason, first.packageHash],
    ['check', 'Check', true, false, 'pending', 'pkg']);
  assert.notEqual(first.seed, second.seed);
  assert.equal(first.seed, panelSkills([{ name: 'check', displayName: 'Renamed' }])[0].seed);
  assert.deepEqual([second.displayName, second.description, second.scope, second.order, second.visibility],
    ['other', 'Long', 'other', 9999, 'normal']);
  assert.deepEqual([third.scope, third.tier, third.visibility, third.order], ['plugin', 'curated', 'hidden', 0]);
});

test('both sources deliver the same metadata and packaged art, with live verification and resource refresh', async t => {
  const root = await temporary(t);
  const workspace = path.join(root, 'agent_mode/123/workspace');
  const source = path.join(workspace, 'plugins/demo');
  const runtime = path.join(workspace, '.user_skills/check');
  const commands = [{ name: 'check', description: 'runtime fallback' }];
  const paths = teamPaths(path.join(root,'store'), path.join(root,'home'), 'demo');
  let version, bytes;
  const manager = teamPackageManager({ paths, release: async () => ({version}), download: async () => bytes });
  const local = () => discoverTeamPackage('123', commands, root, 'demo');
  const managed = () => discoverManagedTeam(paths, commands);
  const previousHashes = new Map();
  for (const [v, color] of [['0.3.1', '#ccf'], ['0.3.2', '#bbb']]) {
    const icon = svg.replace('#ccf', color);
    const zip = new JSZip();
    version = v;
    for (const [name, content] of Object.entries({
      'plugin.json': JSON.stringify({ name: 'demo', version }),
      'skills/check/SKILL.md': header,
      'skills/check/vd/icon.svg': icon,
      'skills/check/vd/artwork.png': png,
    })) {
      zip.file(name, content);
      await fs.mkdir(path.dirname(path.join(source, name)), { recursive: true });
      await fs.writeFile(path.join(source, name), content);
    }
    bytes = await zip.generateAsync({ type: 'nodebuffer' });
    manager.start(version);
    await manager.wait();
    assert.equal(manager.status().phase, 'done');
    assert.equal((await local()).status, 'version_mismatch');
    assert.equal((await discoverManagedTeam(paths, [])).status, 'unavailable');
    await fs.cp(path.join(source,'skills/check'), runtime, { recursive: true });
    for (const fetch of [local, managed]) {
      const result = await fetch();
      assert.equal(result.status, 'ready');
      const record = result.packages[0].skills[0];
      assert.equal(record.description, 'long description');
      const [item] = panelSkills([record]);
      assert.deepEqual([item.displayName, item.description, item.visibility, item.order, item.author, item.verified],
        ['Show: test', 'short', 'featured', 123, 'sample@example.com', true]);
      assert.equal(item.icon, 'data:image/svg+xml;base64,' + Buffer.from(icon).toString('base64'));
      assert.equal(item.artwork, 'data:image/png;base64,' + png.toString('base64'));
      if (previousHashes.has(fetch)) assert.notEqual(item.packageHash, previousHashes.get(fetch));
      previousHashes.set(fetch, item.packageHash);
    }
  }
});

test('unsafe, missing and broken resources independently fall back without changing command eligibility', async t => {
  const root = await temporary(t);
  const dir = path.join(root, 'skills/check'), vd = path.join(dir,'vd');
  await fs.mkdir(vd, { recursive: true });
  const icon = path.join(vd, 'icon.svg'), art = path.join(vd, 'artwork.png');
  const read = async (text = header) => panelSkills([{
    name: 'check', available: true, verified: true, ...await skillVisuals(dir,'check',text),
  }])[0];
  assert.equal((await read()).icon, '');
  await fs.writeFile(icon, svg);
  assert.ok((await read()).icon);
  assert.equal((await read()).artwork, '');
  const huge = Buffer.from(png);
  huge.writeUInt32BE(8000, 16);
  for (const bytes of [huge, png.subarray(0,24), Buffer.alloc(513*1024), svg]) {
    await fs.writeFile(art,bytes);
    const item = await read();
    assert.equal(item.artwork,'');
    assert.ok(item.icon && item.available && item.verified);
  }
  await fs.writeFile(art,png);
  for (const markup of ['<svg><script/></svg>', '<svg onload="bad"/>', '<svg><use href="https://example.test"/></svg>',
    '<svg><path fill="url(https://example.test)"/></svg>', '<svg><style/></svg>', '<svg>','<!DOCTYPE svg><svg/>']) {
    await fs.writeFile(icon, markup);
    const item = await read();
    assert.equal(item.icon, '');
    assert.ok(item.artwork && item.available && item.verified);
  }
  await fs.writeFile(path.join(root, 'other.png'), png);
  await fs.symlink(root, path.join(vd, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
  for (const relative of ['../../other.png','vd/link/other.png','file:///other.png','/other.png','vd/./artwork.png','vd/icon.svg']) {
    assert.equal((await read(header.replace('vd/artwork.png',relative))).artwork, '');
  }
});

test('scoped favorites isolate accounts and sources while preserving legacy team favorites', () => {
  const [team, personal, system] = panelSkills([
    { name: 'alpha', scope: 'plugin', ready: true },
    { name: 'beta', scope: 'other', sourceType: 'personal', sourceId: 'beta', ready: true },
    { name: 'gamma', scope: 'other', sourceType: 'system', sourceId: 'sys-1', ready: true },
  ]);
  assert.equal(team.sourceLabel, '');
  assert.equal(personal.sourceLabel, '个人');
  assert.equal(system.sourceLabel, '系统');

  // Legacy bare-name entries match team skills only, never general skills.
  const legacy = ['alpha', 'beta'];
  assert.equal(isSkillFavorited(team, legacy, 'acc-1'), true);
  assert.equal(isSkillFavorited(personal, legacy, 'acc-1'), false);

  // Scoped favorites do not leak across accounts.
  const afterAdd = toggleSkillFavorite(personal, [], 'acc-1');
  assert.equal(isSkillFavorited(personal, afterAdd, 'acc-1'), true);
  assert.equal(isSkillFavorited(personal, afterAdd, 'acc-2'), false);
  assert.deepEqual(featuredSkills([personal, system], afterAdd, 'acc-1'), [personal]);
  assert.deepEqual(featuredSkills([personal, system], afterAdd, 'acc-2'), []);

  // Toggling off a legacy team favorite removes both bare and scoped entries.
  const afterRemoveTeam = toggleSkillFavorite(team, legacy, 'acc-1');
  assert.equal(isSkillFavorited(team, afterRemoveTeam, 'acc-1'), false);
  assert.deepEqual(afterRemoveTeam, ['beta']);
});
