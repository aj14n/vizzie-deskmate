import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { skillVisuals } from '../bridge/doubao-skill-visuals.js';
import { panelSkills, featuredSkills } from '../src/v7-catalog.js';
import { accountFavorites, bindLegacyFavorites, migrateSkillFavorites, toggleSkillFavorite } from '../src/doubao-skill-favorites.js';

const row = (name, key, metadata = {}) => ({
  name, key, sourceType: key.split(':')[0], metadata, available: true, verified: true,
});

test('quick start orders curated skills, then fills from this account’s favorites, skipping helpers', () => {
  const curated = { vd_tier: 'curated' };
  const items = panelSkills([
    row('member', 'store:1', { vd_tier: 'community', vd_order: '1' }),
    row('ordinary', 'system:2', { vd_tier: 'unsupported' }),
    row('unliked', 'enterprise:3'),
    row('first', 'personal:first', { ...curated, vd_order: '0' }),
    row('last', 'system:5', { ...curated, vd_order: '40' }),
    row('second', 'store:6', { ...curated, vd_order: '10' }),
    { ...row('off', 'enterprise:7', curated), available: false },
    { ...row('helper', 'enterprise:8', curated), isSupport: true },
    { ...row('unverified', 'system:9', curated), verified: false },
  ]);
  const likes = ['account:A:system:2', 'account:A:store:1', 'account:A:system:5', 'account:A:enterprise:8'];
  const names = account => featuredSkills(items, accountFavorites(likes, account)).map(s => s.name);
  assert.deepEqual(names('A'), ['first', 'second', 'last', 'member']);
  assert.deepEqual(names('B'), ['first', 'second', 'last']);
  assert.deepEqual(featuredSkills([], new Set()), []);
  assert.deepEqual(featuredSkills(items.filter(s => s.tier !== 'curated'), accountFavorites(likes, 'A')).map(s => s.name),
    ['member', 'ordinary']);
  assert.equal(items.find(s => s.name === 'ordinary').tier, 'other');
});

test('only a verified owner inherits an unambiguous old enterprise favorite, once', () => {
  const original = ['card', 'shared'];
  const owned = [{ id: 'old' }];
  const skills = panelSkills([row('card', 'enterprise:1'), row('shared', 'enterprise:2'), row('shared', 'personal:shared')]);
  const pending = bindLegacyFavorites(original, 'old');
  const migrate = (names, items = skills, chats = owned) => migrateSkillFavorites(names, items, 'A', 'prior', chats);
  assert.equal(migrate(original), original, 'plain names alone are no proof');
  assert.equal(migrate(pending, [], owned), pending);
  assert.equal(migrate(pending, skills, [{ id: 'other' }]), pending);
  assert.equal(migrateSkillFavorites(pending, skills, '', 'prior', owned), pending);
  const partial = panelSkills([row('shared', 'enterprise:2'), { ...row('shared', 'personal:shared'), available: false }]);
  assert.deepEqual(migrate(pending, partial), [pending[0]], 'an unavailable duplicate still blocks identity inheritance');
  const migrated = migrate(pending);
  assert.deepEqual(migrated, ['account:A:enterprise:1']);
  assert.equal(migrate(migrated, skills.filter(s => s.sourceType !== 'personal')), migrated);
  const [renamed] = panelSkills([row('card', 'enterprise:1', { display_name: 'New', vd_tier: 'curated', vd_order: '12' })]);
  assert.equal(accountFavorites(migrated, 'A').has(renamed.key), true);
  assert.equal(accountFavorites(migrated, 'B').has(renamed.key), false);
  assert.equal(accountFavorites(migrated, 'A').has('enterprise:replacement'), false);
  assert.deepEqual(toggleSkillFavorite(renamed, migrated, 'A'), []);
  assert.deepEqual(toggleSkillFavorite(renamed, [], ''), []);
  assert.deepEqual(migrate(['account:prior:plugin:card', 'account:prior:personal:shared', 'account:other:plugin:card']),
    ['account:A:enterprise:1', 'account:A:personal:shared', 'account:other:plugin:card']);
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
---
  display_name: ignored
`;
const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 11 11"><rect width="1" height="1" fill="#ccf"/></svg>';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');

test('fixed local assets fall back independently without changing skill eligibility', async t => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd-display-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'skills/check'), vd = path.join(dir,'vd');
  await fs.mkdir(vd, { recursive: true });
  const icon = path.join(vd, 'icon.svg'), alternate = path.join(vd, 'icon.png'), art = path.join(vd, 'artwork.png');
  const read = async () => panelSkills([{
    ...row('check','personal:check'), ...await skillVisuals(dir,'check',header),
  }])[0];
  const first = await read();
  assert.deepEqual([first.displayName, first.description, first.order, first.author, first.tier, first.icon, first.artwork],
    ['Show: test', 'short', 123, 'sample@example.com', 'community', '', '']);
  await fs.writeFile(alternate, png);
  assert.match((await read()).icon, /^data:image\/png/);
  await fs.writeFile(icon, svg);
  assert.match((await read()).icon, /^data:image\/svg/);
  const huge = Buffer.from(png);
  huge.writeUInt32BE(8000, 16);
  for (const bytes of [huge, png.subarray(0,24), Buffer.alloc(513*1024), svg]) {
    await fs.writeFile(art,bytes);
    const item = await read();
    assert.equal(item.artwork,'');
    assert.ok(item.icon && item.key === 'personal:check');
  }
  await fs.writeFile(art,png);
  for (const markup of ['<svg><script/></svg>', '<svg onload="bad"/>', '<svg><use href="https://example.test"/></svg>',
    '<svg><path fill="url(https://example.test)"/></svg>', '<svg><style/></svg>', '<svg>','<!DOCTYPE svg><svg/>']) {
    await fs.writeFile(icon, markup);
    const item = await read();
    assert.match(item.icon, /^data:image\/png/);
    assert.ok(item.artwork && item.key === 'personal:check');
  }
  await fs.rename(art, path.join(root, 'other.png'));
  await fs.symlink(path.join(root, 'other.png'), art, 'file');
  await fs.rm(alternate);
  const unsafe = await read();
  assert.deepEqual([unsafe.icon, unsafe.artwork, unsafe.key], ['', '', 'personal:check']);
});
