import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTeamConfig, readTeamConfig, TEAM_CONFIG_SCRIPT_ID } from '../src/doubao-team-config.js';

const config = { skillPackage: 'example-team', installUrl: 'https://example.invalid/install?from=figma' };

test('the team panel reads its two settings from an inert JSON script', () => {
  const script = { tagName: 'SCRIPT', type: 'application/json', textContent: JSON.stringify(config) };
  const document = { getElementById: id => id === TEAM_CONFIG_SCRIPT_ID ? script : null };
  assert.deepEqual(readTeamConfig(document), config);
  assert.equal(readTeamConfig({ getElementById: () => null }), null);
  assert.equal(readTeamConfig({ getElementById: () => ({ ...script, textContent: '[' }) }), null);
  assert.equal(readTeamConfig({ getElementById: () => ({ ...script, type: 'text/javascript' }) }), null);
});

test('team configuration rejects malformed package names and unsafe install URLs', () => {
  for (const skillPackage of [' ../example', '../example', 'example,other', 'example/team', 'example\n', 'a'.repeat(129)]) {
    assert.equal(parseTeamConfig({ ...config, skillPackage }), null);
  }
  for (const installUrl of [
    '/install', 'javascript:alert(1)', 'http://example.invalid', 'https://', 'https://user:secret@example.invalid',
    ' https://example.invalid', 'https://example.invalid\\install', 'https://example.invalid/\ninstall',
  ]) assert.equal(parseTeamConfig({ ...config, installUrl }), null);
  assert.equal(parseTeamConfig({ ...config, extra: 'unexpected' }), null);
  assert.deepEqual(parseTeamConfig({ ...config, installUrl: 'HTTPS://Example.invalid' }), {
    ...config, installUrl: 'https://example.invalid/',
  });
});

test('prepared team distributions can provide a trusted setup URL and minimum knowledge version', () => {
  const prepared = { ...config, setupUrl: 'https://example.invalid/prepared.zip', minimumSkillVersion: '0.3.1' };
  assert.deepEqual(parseTeamConfig(prepared), prepared);
  const setupSha256 = 'a'.repeat(64);
  assert.deepEqual(parseTeamConfig({ ...prepared, setupSha256 }), { ...prepared, setupSha256 });
  assert.equal(parseTeamConfig({ ...config, setupSha256 }), null);
  assert.equal(parseTeamConfig({ ...prepared, setupSha256: 'anything' }), null);
  for (const setupUrl of ['file:///tmp/setup', 'http://localhost/setup', 'https://user:secret@example.invalid/setup', 'https://example.invalid/\nsetup']) {
    assert.equal(parseTeamConfig({ ...prepared, setupUrl }), null);
  }
  for (const minimumSkillVersion of ['latest', '0.3', '0.3.1\n', '0.3.1 --other', 3]) {
    assert.equal(parseTeamConfig({ ...prepared, minimumSkillVersion }), null);
  }
});

test('a team may require enterprise-only skills without allowing a silent opt out', () => {
  const team = { skillPackage:'demo', enterpriseOnly:true };
  assert.deepEqual(parseTeamConfig(team),team);
  assert.equal(parseTeamConfig({ ...team, installUrl:'https://example.test/plugin' }), null);
  assert.equal(parseTeamConfig({ ...team, enterpriseOnly:false }), null);
});
