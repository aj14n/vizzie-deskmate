import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  connectorUpdater,
  readUpdate,
  recordUpdate,
  updateJobName,
} from '../bridge/doubao-connector-update.js';
import { randomUUID } from 'node:crypto';
import { defaultLabel, writeRecord } from '../scripts/doubao-files.mjs';
import { catalogFor, installationFiles } from './doubao-release-fixture.js';
import { fixture as startBridge } from './doubao-server-fixture.js';
import { runUpdate } from '../scripts/run-connector-update.mjs';
import { activateInstallation } from '../scripts/doubao-activation.mjs';

async function installation(t, live) {
  const { base, old: installed, next, marker } = await installationFiles(t, { label: defaultLabel, live });
  const { data: root, release, port, version: current } = installed;
  return { base, root, release, port, current, installed, next, marker };
}

test(
  'macOS independent update job survives the exit of the initiating process',
  {
    skip: process.env.VD_VERIFY_LAUNCHD !== '1' || process.platform !== 'darwin',
  },
  async (t) => {
    const info = await installation(t);
    const target = 'gui/' + process.getuid() + '/' + updateJobName(info.root);
    t.after(() => {
      spawnSync('/bin/launchctl', ['bootout', target], { stdio: 'ignore' });
    });
    const marker = path.join(info.root, 'updater finished');
    const module = new URL('../bridge/doubao-connector-update.js', import.meta.url).href;
    const code =
      'import { launchUpdateJob } from ' +
      JSON.stringify(module) +
      '; launchUpdateJob(...JSON.parse(process.argv[1]));';
    const worker =
      'setTimeout(()=>require("node:fs").writeFileSync(process.argv[1],"complete"),500)';
    execFileSync(process.execPath, [
      '--input-type=module',
      '-e',
      code,
      JSON.stringify([info.root, process.execPath, ['-e', worker, marker]]),
    ]);
    for (let i = 0; i < 80; i++) {
      if ((await fs.readFile(marker, 'utf8').catch(() => '')) === 'complete') return;
      await new Promise((resolve) => setTimeout(resolve, 125));
    }
    assert.fail('OS job did not complete after its submitter exited');
  }
);

test('disk deficits are measured and broad filesystem permission failures do not imply administrator policy', async () => {
  const { checkUpdateSpace, publicUpdateFailure } = await import(
    '../bridge/doubao-update-issues.js'
  );
  await assert.rejects(
    checkUpdateSpace('/fixture', 501, async () => ({ bavail: 4n, bsize: 100n })),
    { issue: 'disk_full', missingBytes: 101 }
  );
  await checkUpdateSpace('/fixture', 400, async () => ({ bavail: 4n, bsize: 100n }));
  await checkUpdateSpace('/fixture', 400, async () => {
    throw Error('unsupported');
  });
  for (const code of ['ENOSPC', 'EDQUOT']) {
    const failure = publicUpdateFailure({ cause: { code } });
    assert.equal(failure.issue, 'disk_full');
    assert.equal(failure.missingBytes, undefined);
  }
  assert.equal(publicUpdateFailure({ code: 'EPERM' }).issue, 'local_problem');
  assert.equal(
    publicUpdateFailure({ code: 'ERROR_ACCESS_DISABLED_BY_POLICY' }).issue,
    'policy_blocked'
  );
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function controller(t, { forced = false, live = false } = {}) {
  const info = await installation(t, live);
  const state = {
    active: false,
    checks: 0,
    released: 0,
    launches: [],
    latest: catalogFor(live ? info.next.version : '0.2.29', undefined, forced ? '0.2.28' : '0.2.27'),
  };
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Date.now() });
  const updater = connectorUpdater({
    ...info,
    hasActiveChats: () => state.active,
    cliRequired: () => !!state.cliRequired,
    releaseIdle: async () => {
      state.releasedWhileDraining = updater.draining();
      state.released++;
    },
    catalog: async () => {
      state.checks++;
      if (state.offline) throw Error('offline');
      if (state.onCatalog) await state.onCatalog();
      return state.latest;
    },
    launch: (_dir, _node, args) => state.launches.push(args.at(-1)),
  });
  t.after(updater.close);
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await tick();
  };
  const complete = (changes) => recordUpdate(info.root, state.launches.at(-1), changes);
  const rollback = async () => {
    await updater.check();
    complete({ phase: 'waiting' });
    await advance(1001);
    assert.equal(updater.status().phase, 'installing');
    assert.equal(updater.draining(), true);
    complete({ phase: 'failed', issue: 'restored' });
    assert.equal(updater.status().required, true);
    assert.equal(updater.draining(), false);
  };
  return { info, state, updater, advance, complete, rollback };
}

test('a custom root or nonstandard service cannot start a real background update', async (t) => {
  const info = await installation(t);
  const catalog = t.mock.fn(assert.fail);
  const updater = connectorUpdater({ ...info, catalog });
  t.after(updater.close);
  updater.panels(1);
  await updater.check();
  await updater.retry();
  assert.equal(catalog.mock.callCount(), 0);
  assert.deepEqual(updater.status(), { phase: 'idle', required: false });
});

test('one shared download on opening, every 30 minutes while open, then 30 seconds fully idle across files', async (t) => {
  const { state, updater, advance, complete } = await controller(t);
  updater.panels(1);
  updater.panels(2);
  await tick();
  assert.equal(state.checks, 1);
  assert.equal(state.launches.length, 1);
  complete({ phase: 'waiting', candidate: { version: '0.2.29' } });
  await advance(30 * 60000);
  assert.equal(state.checks, 2);
  assert.equal(state.launches.length, 1);
  updater.panels(1);
  await advance(35000);
  assert.equal(state.released, 0);
  updater.panels(0);
  await advance(1);
  assert.equal(state.released, 1);
  assert.equal(state.releasedWhileDraining, false);
  assert.equal(updater.draining(), false);
  await advance(29998);
  updater.panels(1);
  await advance(100);
  assert.equal(state.launches.length, 1);
  state.active = true;
  updater.activity();
  updater.panels(0);
  await advance(60000);
  assert.equal(state.launches.length, 1);
  state.active = false;
  updater.activity();
  await advance(1);
  await advance(29998);
  assert.equal(state.launches.length, 1);
  await advance(1);
  assert.equal(state.launches.length, 2);
  assert.equal(updater.status().phase, 'installing');
  assert.equal(updater.status().required, false);
  assert.equal(updater.draining(), false);
});

test('a confirmed minimum blocks only new requests and busy CLI retries without another panel or download', async (t) => {
  const { state, updater, advance, complete } = await controller(t, { forced: true });
  updater.panels(1);
  await tick();
  assert.equal(updater.status().required, true);
  assert.equal(updater.draining(), false);
  state.active = true;
  complete({ phase: 'waiting' });
  await advance(1100);
  assert.equal(state.launches.length, 1);
  assert.equal(updater.draining(), false);
  state.active = false;
  updater.activity();
  await advance(1);
  assert.equal(state.launches.length, 2);
  assert.equal(state.releasedWhileDraining, true);
  assert.equal(updater.draining(), true);
  complete({ phase: 'waiting', issue: 'cli_busy', retryAt: Date.now() + 30000 });
  updater.panels(2);
  assert.equal(updater.draining(), true);
  await advance(1001);
  assert.equal(updater.status().issue, 'cli_busy');
  await advance(28999);
  assert.equal(state.launches.length, 3);
  assert.equal(state.checks, 1);
  assert.equal(updater.draining(), true);
  complete({ phase: 'failed', issue: 'network' });
  assert.equal(updater.draining(), false);
  state.offline = true;
  await updater.check();
  assert.equal(updater.status().required, true);
});

test('discovery can resume after a successful CLI-only switch or a restored connector, even while new sends are blocked', async (t) => {
  const { state, updater, complete, advance, rollback } = await controller(t);
  state.latest = catalogFor('0.2.27', undefined, '0.2.27');
  state.cliRequired = true;
  updater.panels(1);
  await tick();
  assert.equal(updater.draining(), false);
  complete({ phase: 'waiting' });
  await advance(1001);
  assert.equal(state.releasedWhileDraining, true);
  assert.equal(updater.draining(), true);
  complete({ phase: 'done' });
  assert.equal(updater.draining(), false);
  assert.equal(updater.status().required, true);
  state.cliRequired = false;
  state.latest = catalogFor('0.2.29', undefined, '0.2.28');
  await rollback();
});

test('a failed trial stays suppressed until a different artifact arrives, stale workers cannot override it', async (t) => {
  const { state, updater, complete, info } = await controller(t);
  await updater.check();
  const first = state.launches[0];
  complete({ phase: 'failed', issue: 'restored' });
  await updater.retry();
  assert.equal(state.checks, 1);
  await updater.check();
  assert.equal(state.launches.length, 1);
  state.latest = { ...state.latest, minSupportedVersion: '0.2.29' };
  await updater.check();
  assert.equal(state.launches.length, 1);
  assert.equal(updater.status().required, true);
  state.latest = catalogFor('0.2.30', Buffer.from('fixed build'));
  await updater.check();
  assert.equal(state.launches.length, 2);
  assert.throws(() => recordUpdate(info.root, first, { phase: 'done' }), /替代/);
  assert.equal(updater.status().version, '0.2.30');
  complete({ phase: 'done' });
  state.latest = catalogFor('0.2.26', undefined, '0.2.26');
  await updater.check();
  assert.equal(state.launches.length, 2);
  assert.equal(updater.status().phase, 'failed');
  assert.equal(updater.status().issue, 'release_changed');
});

test('a forced rollback can be retried once by the paired panel, never by status polls', async (t) => {
  const { state, updater, info, advance, complete, rollback } = await controller(t, { forced: true });
  await rollback();
  await advance(60000);
  await updater.check();
  const route = '/connector-update/retry';
  const panel = await startBridge(t, {
    root: info.root, binary: path.join(info.root, 'no-cli'), createUpdater: () => updater,
  });
  try {
    const read = async () => (await panel.request('/connector-update')).json();
    const failed = await read();
    assert.equal(failed.required, true);
    assert.equal(failed.issue, 'restored');
    const checks = state.checks;
    assert.equal((await panel.request(route)).status, 405);
    assert.equal((await panel.request('/connector-update', {})).status, 405);
    assert.equal((await panel.request(route, {}, { Authorization: 'Bearer wrong' })).status, 401);
    assert.equal((await panel.request(route, {}, { Origin: 'https://example.invalid' })).status, 403);
    const owner = randomUUID();
    const lease = await (await panel.request('/maintenance', { owner })).json();
    assert.equal(lease.maintenance, true);
    assert.deepEqual(await (await panel.request(route, {})).json(), failed);
    const release = { owner, instanceId: lease.instanceId, active: false };
    assert.equal((await panel.request('/maintenance', release)).status, 200);
    assert.deepEqual(await read(), failed);
    assert.equal(state.checks, checks);
    assert.equal(state.launches.length, 2);
    const response = await panel.request(route, {}, { Origin: 'null' });
    assert.equal(response.status, 200);
    const preparing = await response.json();
    assert.equal(preparing.phase, 'preparing');
    assert.deepEqual(preparing, await read());
    assert.equal(state.launches.length, 3);
    assert.equal(state.checks, checks + 1);
    complete({ phase: 'failed', issue: 'restored' });
    await updater.check();
    assert.equal(state.launches.length, 3);
    t.mock.method(updater, 'retry', () => {
      throw Error('private diagnostic');
    });
    const unavailable = await panel.request(route, {});
    assert.deepEqual(await unavailable.json(), { ...failed, issue: 'local_problem' });
  } finally {
    await panel.close();
  }
});

test('manual retry rechecks activity, installation ownership and the target without racing a scheduled check', async (t) => {
  const { state, updater, info, complete, rollback } = await controller(t, { forced: true });
  await rollback();
  state.active = true;
  await updater.retry();
  assert.equal(state.checks, 1);
  state.active = false;
  state.offline = true;
  await updater.retry();
  state.offline = false;
  await updater.check();
  assert.equal(state.launches.length, 2);
  state.onCatalog = () => { state.active = true; };
  await updater.retry();
  assert.equal(state.launches.length, 2);
  state.active = false;
  state.onCatalog = () => writeRecord(info.marker, { ...info.installed, activationId: randomUUID() });
  await updater.retry();
  assert.equal(state.launches.length, 2);
  await writeRecord(info.marker, info.installed);
  state.onCatalog = undefined;
  const before = state.checks;
  await Promise.all([updater.check(), updater.retry(), updater.retry()]);
  assert.equal(state.checks, before + 1);
  assert.equal(state.launches.length, 3);
  await updater.retry();
  assert.equal(state.launches.length, 3);
  complete({ phase: 'failed', issue: 'uninstalled' });
  await updater.retry();
  assert.equal(state.launches.length, 3);
  complete({ phase: 'failed', issue: 'restored' });
  state.latest = catalogFor('0.2.27', undefined, '0.2.27');
  await updater.retry();
  assert.equal(state.launches.length, 3);
  assert.equal(updater.status().required, true);
  assert.equal(updater.status().issue, 'release_changed');
});

test('a recommendation behind an already supported installation does not trigger a downgrade', async (t) => {
  const { state, updater } = await controller(t);
  state.latest = catalogFor('0.2.26', undefined, '0.2.26');
  await updater.check();
  assert.equal(state.launches.length, 0);
  assert.deepEqual(updater.status(), { phase: 'idle', required: false });
});

test('CLI retries reuse verified files and reject tampering or a withdrawn release before switching', async (t) => {
  const { info, state, updater, advance } = await controller(t, { live: true });
  await startBridge(t, { root: info.root, port: info.port, createUpdater: () => updater });
  const releases = path.join(info.base, 'versions');
  let downloads = 0, checks = 0, cliAttempts = 0;
  const options = {
    prepare: async () => {
      downloads++;
      const release = await fs.mkdtemp(path.join(releases, 'verified-'));
      await fs.writeFile(path.join(release, 'proof'), 'original');
      return { ...info.installed, version: state.latest.version, release };
    },
    preflight: async ({ release }) => {
      checks++;
      if ((await fs.readFile(path.join(release, 'proof'), 'utf8')) !== 'original')
        throw Object.assign(Error('changed'), { issue: 'package_invalid' });
    },
    prepareCli: async () => {
      if (++cliAttempts <= 4) throw Object.assign(Error('offline'), { issue: 'network' });
      return { activate: async () => {} };
    },
    confirm: async () => {
      throw Object.assign(Error('user@example.invalid'), { issue: 'release_changed' });
    },
    activate: args => activateInstallation({ ...args, manage: assert.fail }),
  };
  const worker = async () => {
    await runUpdate(info.base, info.root, state.launches.at(-1), options);
    return readUpdate(info.root);
  };
  const retry = async () => {
    await updater.check();
    return worker();
  };
  for (let i = 0; i < 3; i++) assert.equal((await retry()).issue, 'network');
  assert.equal((await fs.readdir(releases)).filter((name) => name.startsWith('verified-')).length, 1);
  assert.deepEqual([downloads, checks, cliAttempts], [1, 2, 3]);
  state.latest.scripts['win32-x64'].sha256 = 'd'.repeat(64);
  const changed = await retry();
  assert.deepEqual([downloads, checks, cliAttempts], [2, 2, 4]);
  const file = path.join(changed.candidate.release, 'proof');
  await fs.writeFile(file, 'changed');
  const invalid = await retry();
  assert.equal(invalid.issue, 'package_invalid');
  assert.equal(invalid.candidate, null);
  assert.equal(cliAttempts, 4);
  assert.equal((await retry()).phase, 'waiting');
  assert.equal(updater.status().phase, 'waiting');
  assert.deepEqual([downloads, checks, cliAttempts], [3, 3, 5]);
  assert.equal(await fs.readFile(file, 'utf8'), 'changed');
  await advance(30001);
  assert.equal(updater.status().phase, 'installing');
  assert.equal((await worker()).issue, 'release_changed');
  assert.deepEqual([downloads, checks, cliAttempts], [3, 4, 6]);
  assert.ok(!JSON.stringify(updater.status()).includes('example.invalid'));
});

test('a withdrawn forced target never lowers a confirmed floor and is rechecked even while the panel is closed', async (t) => {
  const { state, updater, advance, complete } = await controller(t, { forced: true });
  await updater.check();
  complete({ phase: 'waiting' });
  state.latest = catalogFor('0.2.27', undefined, '0.2.27');
  await updater.check();
  assert.equal(updater.status().required, true);
  assert.equal(updater.status().issue, 'release_changed');
  assert.equal(state.launches.length, 1);
  state.latest = catalogFor('0.2.30', Buffer.from('corrected'), '0.2.28');
  await advance(60001);
  assert.equal(state.launches.length, 2);
  assert.equal(updater.status().version, '0.2.30');
  assert.equal(updater.status().required, true);
});
