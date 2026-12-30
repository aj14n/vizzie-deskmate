import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  claimSetup,
  createSetup,
  preparationInstruction,
  validSetup,
  stopMigration,
  migrationActive,
} from '../src/doubao-onboarding.js';
import { bootstrapFiles } from '../src/doubao-bootstrap.js';
import { VERSION } from '../bridge/doubao-version.js';

test('the single Agent command binds the launcher, challenge, expiry and action without team configuration', () => {
  const setup = createSetup();
  const challenge = createHash('sha256').update(setup.verifier).digest('hex');
  for (const [platform, file] of [['MacIntel', 'vizzie-setup.sh'], ['Win32', 'vizzie-setup.ps1']]) {
    const hash = createHash('sha256').update(bootstrapFiles[file]).digest('hex');
    for (const mode of ['setup', 'repair', 'authorize']) {
      const text = preparationInstruction({ setup, mode, platform });
      if (platform === 'Win32') {
        const command = preparationInstruction({ setup, mode, platform, commandOnly: true });
        assert.match(command, /^& \{ .+ \}$/);
        assert.ok(text.split('\n').includes(command));
        assert.match(command, /Get-FileHash -LiteralPath \$f -Algorithm SHA256/);
        assert.ok(command.includes(hash) && command.includes([challenge, setup.expiresAt, mode].join(' ')));
        assert.doesNotMatch(command, /approved|请在本机/);
      }
      assert.ok(text.includes('https://github.com/aj14n/vizzie-deskmate/releases/download/v' + VERSION + '/' + file));
      assert.ok(text.includes(hash));
      assert.equal(text.split(challenge).length, 2);
      assert.ok(text.includes([challenge, setup.expiresAt, mode].join(' ')));
      assert.equal(text.match(/curl(?:\.exe)? -qfsSL/g).length, 1);
      assert.ok(!text.includes(setup.verifier));
      assert.doesNotMatch(text, /10 分钟|latest\/download|\.pkg|pairingCode|配对码|--skill-package|--panel-config|团队技能|知识包|knowledge\.phase/);
    }
  }
  assert.throws(() => preparationInstruction({ setup, platform: 'Linux' }), /桌面版/);
});

test('a preparation retry keeps the original challenge for up to one day without extending it', (t) => {
  const now = Date.now(),
    expiry = now + 24 * 60 * 60_000;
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

test('only valid connector grants and matching migration sessions can advance preparation', async t => {
  const setup = createSetup(), base = 'http://localhost:4332';
  const token = 'a'.repeat(64);
  const replies = [
    new Response('{}', { status: 202 }), Response.json({token:'bad'}), Response.json({token}),
    new Response(null, {status:401}), Response.json({active:true}), Response.json({accepted:true}),
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push({url, options});
    return replies.shift();
  });
  assert.equal(await claimSetup(base, setup), undefined);
  assert.equal(await claimSetup(base, setup), undefined);
  assert.equal(await claimSetup(base, setup), token);
  assert.equal(await claimSetup(base, { ...setup, expiresAt: 1 }), undefined);
  assert.equal(await migrationActive(base, null), false);
  assert.equal(await migrationActive(base, setup), false);
  assert.equal(await migrationActive(base, setup), true);
  const task = { id:'task', seq:8, requestId:'request' };
  assert.equal(await stopMigration(base, setup, [{...task, title:'private title'}]), true);
  assert.deepEqual(JSON.parse(requests.at(-1).options.body), {tasks:[task]});
  assert.equal(await migrationActive(base, setup), false);
  const status = 'http://localhost:4333/migration/status';
  assert.deepEqual(requests.map(r => r.url), [
    ...Array(3).fill(base + '/setup/claim'), status, status, 'http://localhost:4333/migration/stop', status,
  ]);
  for (const {options} of requests) {
    assert.equal(options.headers.Authorization, 'Setup ' + setup.verifier);
    assert.equal(options.redirect, 'error');
  }
});

test('authorization will not send its verifier to a nonlocal or ambiguous target', async (t) => {
  const setup = createSetup();
  const request = t.mock.method(globalThis, 'fetch', assert.fail);
  for (const base of [
    'https://example.invalid',
    'http://user@localhost:4322',
    'http://127.0.0.1:4322/path',
    'http://localhost:4322/?query=1',
    'http://localhost:80',
  ]) {
    await assert.rejects(claimSetup(base, setup));
    await assert.rejects(stopMigration(base, setup, []));
    assert.equal(await migrationActive(base, setup), false);
    assert.equal(request.mock.callCount(), 0, base);
  }
  assert.equal(validSetup({ ...setup, expiresAt: Date.now() + 86400000 + 60000 }), false);
});
