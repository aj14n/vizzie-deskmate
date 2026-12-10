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
