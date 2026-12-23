import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { claimSetup, createSetup, preparationInstruction, validSetup } from '../src/doubao-onboarding.js';
import { setupAssets } from '../scripts/prepare-release.mjs';
import { VERSION } from '../bridge/doubao-version.js';

test('the copied Agent instruction uses the one-command installer without team knowledge pack copy', () => {
  const setup = createSetup();
  const challenge = createHash('sha256').update(setup.verifier).digest('hex');
  const assets = setupAssets(Buffer.from('mac'), Buffer.from('windows'));
  for (const [platform, file] of [['MacIntel', 'vizzie-setup.sh'], ['Win32', 'vizzie-setup.ps1']]) {
    const text = preparationInstruction({ setup, platform });
    assert.ok(text.includes('https://github.com/aj14n/vizzie-deskmate/releases/download/v' + VERSION + '/' + file));
    assert.ok(text.includes(createHash('sha256').update(assets[file]).digest('hex')));
    assert.equal(text.split(challenge).length, 2);
    assert.equal(text.match(/curl(?:\.exe)? -qfsSL/g).length, 1);
    assert.ok(!text.includes(setup.verifier));
    assert.doesNotMatch(text, /pairingCode|配对码|--skill-package|--panel-config|团队技能|知识包|knowledge\.phase/);
  }
  assert.throws(() => preparationInstruction({ setup, platform: 'Linux' }), /桌面版/);
});

test('a QR retry keeps the original challenge for up to one day without extending it', t => {
  const now = Date.now(), expiry = now + 24 * 60 * 60_000;
  t.mock.timers.enable({ apis: ['Date'], now });
  const setup = createSetup();
  const text = preparationInstruction({ setup, platform: 'MacIntel' });
  t.mock.timers.setTime(expiry - 1);
  assert.equal(preparationInstruction({ setup, platform: 'MacIntel' }), text);
  for (const time of [expiry, expiry + 1]) {
    t.mock.timers.setTime(time);
    assert.equal(validSetup(setup), false);
    assert.throws(() => preparationInstruction({ setup, platform: 'MacIntel' }), /过期/);
  }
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
