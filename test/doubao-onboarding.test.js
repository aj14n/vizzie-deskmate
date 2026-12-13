import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { claimSetup, createSetup, preparationInstruction, validSetup } from '../src/doubao-onboarding.js';
import { connectorReleaseUrl, releaseFeed } from '../src/doubao-updates.js';
import { VERSION } from '../bridge/doubao-version.js';

test('the copied Agent instruction includes only a public challenge and verified sources', () => {
  const setup = createSetup();
  const text = preparationInstruction({ setup });
  assert.ok(text.includes(releaseFeed));
  assert.ok(!text.includes(setup.verifier));
  assert.doesNotMatch(text, /pairingCode|配对码|--skill-package/);
  const digest = createHash('sha256').update(setup.verifier).digest('hex');
  assert.ok(text.includes('/bin/bash ./Install.command --agent --setup-challenge ' + digest));
  assert.ok(text.includes('cmd.exe /d /c Install.cmd --agent --setup-challenge ' + digest));
  assert.notEqual(createSetup().verifier, setup.verifier);
  const expired = { ...setup, expiresAt: Date.now() - 1 };
  assert.equal(validSetup(expired), false);
  assert.throws(() => preparationInstruction({ setup: expired }));
  const connector = { version: VERSION, url: connectorReleaseUrl(VERSION), size: 1024, sha256: 'd'.repeat(64), commit: 'a'.repeat(40) };
  assert.ok(preparationInstruction({ setup, connector }).includes(connector.sha256));
  assert.throws(() => preparationInstruction({ setup, connector: { ...connector, url: 'https://example.org' } }));
  const old = { ...connector, version: '0.2.19', url: connectorReleaseUrl('0.2.19') };
  assert.ok(preparationInstruction({ setup, connector: old }).includes(releaseFeed));
});

test('team preparation includes the signed-off source and validated package arguments', () => {
  const setup = createSetup();
  const team = { skillPackage: 'example', minimumSkillVersion: '0.3.4', installUrl: 'https://example.org/plugin',
    setupUrl: 'https://example.org/installer.zip', setupSha256: 'f'.repeat(64) };
  const text = preparationInstruction({ setup, team });
  assert.ok(text.includes(team.setupUrl) && text.includes(team.setupSha256));
  assert.ok(text.includes('--skill-package example --skill-version 0.3.4'));
  assert.ok(!text.includes(releaseFeed));
  assert.throws(() => preparationInstruction({ setup, team: { ...team, skillPackage: 'a --flag' } }));
});

test('the panel keeps waiting for a valid connector grant and stops after expiry', async t => {
  const setup = createSetup();
  const token = 'a'.repeat(64);
  const replies = [new Response('{}', { status: 202 }), new Response('{"token":"bad"}'),
    new Response(JSON.stringify({ token }))];
  const base = 'http://localhost:4322';
  const call = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    assert.equal(url, base + '/setup/claim');
    assert.equal(opts.headers.Authorization, 'Setup ' + setup.verifier);
    assert.equal(opts.redirect, 'error');
    return replies.shift();
  });
  assert.equal(await claimSetup(base, setup), undefined);
  assert.equal(await claimSetup(base, setup), undefined);
  assert.equal(await claimSetup(base, setup), token);
  assert.equal(await claimSetup(base, { ...setup, expiresAt: 1 }), undefined);
  assert.equal(call.mock.callCount(), 3);
});
