import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { json } from 'node:stream/consumers';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { catalogFor, freePort, installationFiles, pairingToken as token, writeTestRelease } from './doubao-release-fixture.js';
import { activateInstallation, recoverPendingActivation } from '../scripts/doubao-activation.mjs';
import { defaultLabel, readRecord, sha256, writeRecord } from '../scripts/doubao-files.mjs';
import {
  acquireMaintenance,
  health,
  macPlist,
  ownsWindowsTask,
  pairedRequest,
  service,
  windowsTask,
  withServiceLock,
} from '../scripts/doubao-service.js';
import { migrationControl } from '../scripts/setup/migration-control.mjs';
import { runPreparation } from '../scripts/install-doubao.mjs';
import { runUpdate } from '../scripts/run-connector-update.mjs';
import { prepareCli } from '../scripts/doubao-cli.mjs';
import { cliBaseline } from '../bridge/doubao-command.js';
import { connectorUpdater, readUpdate } from '../bridge/doubao-connector-update.js';
import { body, createChat, fixture as startBridge, until } from './doubao-server-fixture.js';
import { updateFailure } from '../bridge/doubao-update-issues.js';

const setup = () => ({
  challenge: sha256('a'.repeat(64)),
  expiresAt: Date.now() + 3600000,
  mode: 'setup',
});
const noCli = { activate: async () => {} };
const fail = (issue) => () => Promise.reject(updateFailure(issue));

function apply(base, previous, next, options) {
  return withServiceLock(previous?.port ?? next.port, (guard) =>
    activateInstallation({
      base,
      guard,
      previous,
      next,
      automatic: !!previous?.managed,
      cli: noCli,
      manage: assert.fail,
      preflight: async () => {},
      ...options,
    })
  );
}

async function mockService(t, { legacy = false } = {}) {
  const files = await installationFiles(t, { legacy });
  const { base, old, next, register } = files;
  const { port } = old;
  const state = {
    busy: false,
    lease: null,
    requests: [],
    version: old.version,
    instanceId: randomUUID(),
    calls: [],
  };
  const bridge = http.createServer(async (req, res) => {
    const send = (code, body) =>
      res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (req.url === '/health')
      return send(200, {
        product: 'vizzie-deskmate',
        version: state.version,
        instanceId: state.instanceId,
        connected: legacy,
        localReady: !legacy,
        maintenance: !!state.lease,
      });
    if (req.headers.authorization !== 'Bearer ' + token) return send(401, {});
    const body = req.method === 'POST' ? await json(req) : {};
    state.requests.push([req.url, body]);
    if (req.url === '/connector-update') return send(200, { phase: 'idle' });
    if (req.url === '/setup/approve') return send(200, { approved: true });
    if (req.url !== '/maintenance') return send(404, {});
    if (body.active === false) {
      if (body.owner !== state.lease || body.instanceId !== state.instanceId) return send(409, {});
      state.lease = null;
      return send(200, { maintenance: false });
    }
    if (state.busy) return send(409, { code: 'active_tasks' });
    if (body.probe) return send(200, { eligible: true, idleChecked: true });
    state.lease = body.owner;
    return send(200, {
      maintenance: true,
      idleChecked: !state.noIdleCheck,
      instanceId: state.instanceId,
    });
  });
  const listen = async () => {
    bridge.listen(port, '127.0.0.1');
    await once(bridge, 'listening');
  };
  await listen();
  t.after(() => bridge.listening && new Promise((resolve) => bridge.close(resolve)));
  const manage = async (action, { record }) => {
    state.calls.push(action);
    state.lease = null;
    if (action === 'stop') return new Promise((resolve) => bridge.close(resolve));
    if (!bridge.listening) await listen();
    state.version = record.version;
    state.instanceId = randomUUID();
    await register(record);
    return { localReady: true, version: record.version };
  };
  const activate = (options) => apply(base, old, next, { manage, ...options });
  return { ...files, state, activate, manage, bridge, listen };
}

test('a single OS-owned lock excludes competing installers and is released after a failure', async () => {
  const port = await freePort();
  await assert.rejects(
    withServiceLock(port, async () => {
      await assert.rejects(withServiceLock(port, assert.fail), /已有维护操作/);
      throw Error('fixture failed');
    }),
    /fixture failed/
  );
  await withServiceLock(port, async (guard) => assert.equal(guard.port, port));
});

async function assertServiceAvailable(record) {
  const status = await health(record.port);
  assert.equal(status.version, record.version);
  assert.equal(status.localReady, true);
  assert.equal((await pairedRequest(record, '/connector-update')).phase, 'idle');
}

test('preflight, withdrawn targets, CLI contention and active tasks leave the paired service running', async (t) => {
  const { activate, state, old, marker } = await mockService(t);
  const same = state.instanceId;

  for (const [issue, options] of [
    ['package_invalid', { preflight: fail('package_invalid') }],
    ['release_changed', { confirm: fail('release_changed') }],
    ['cli_busy', { cli: { activate: fail('cli_busy') } }],
    ['cli_unknown', { cli: { activate: fail('cli_unknown') } }],
    ['active_tasks', { confirm: () => { state.busy = true; } }],
  ]) {
    await assert.rejects(activate(options), { issue });
    await assertServiceAvailable(old);
    assert.equal(state.instanceId, same);
    assert.equal(state.lease, null);
    assert.deepEqual(await readRecord(marker), old);
    assert.deepEqual(state.calls, []);
  }
  state.busy = false;
  state.noIdleCheck = true;
  await assert.rejects(acquireMaintenance(old, { update: true }), { issue: 'repair' });
  assert.equal(state.lease, null);
});

test('CLI-only upgrades recheck the release and the running service after waiting for the lock', async t => {
  const { base, data, old, state, bridge } = await mockService(t);
  for (const issue of ['release_changed', 'interrupted']) {
    const id = randomUUID();
    await writeRecord(path.join(data, 'connector-stable-update.json'), {
      id, stage: 'switch', phase: 'installing', cliOnly: true,
      candidate: { ...old, release: path.join(base, 'versions', 'stale') },
      catalog: catalogFor(old.version),
    });
    let withdrawn = false, installed = false, checked;
    await runUpdate(base, data, id, {
      preflight: async ({ release }) => { checked = release; },
      confirm: async () => { if (withdrawn) throw updateFailure('release_changed'); },
      prepareCli: async () => ({
        binary: old.binary,
        async activate({ beforeInstall }) {
          if (issue === 'interrupted') await new Promise(resolve => bridge.close(resolve));
          else withdrawn = true;
          await beforeInstall();
          installed = true;
        },
      }),
    });
    assert.equal(checked, old.release);
    assert.equal(installed, false);
    assert.equal(readUpdate(data).issue, issue);
    assert.deepEqual(state.calls, []);
    if (issue === 'release_changed') await assertServiceAvailable(old);
  }
});

test('a trial failure restores the old combination without replacing user data, then a successful retry commits once', async (t) => {
  const { activate, old, next, state, marker, manage, data } = await mockService(t);
  const files = ['pairing-token', 'history', 'attachment', 'favorite'];
  for (const name of files.slice(1)) await fs.writeFile(path.join(data, name), 'user-' + name);
  const snapshots = () =>
    Promise.all(files.map((name) => fs.readFile(path.join(data, name), 'utf8')));
  const original = await snapshots();
  await assert.rejects(
    activate({
      manage: async (action, opts) => {
        assert.deepEqual(await readRecord(marker), old);
        const result = await manage(action, opts);
        return action === 'trial' ? { ...result, version: '0.0.0' } : result;
      },
    }),
    { issue: 'restored' }
  );
  assert.deepEqual(state.calls, ['trial', 'restore']);
  assert.deepEqual(await readRecord(marker), old);
  assert.equal(state.version, old.version);
  await assertServiceAvailable(old);
  const result = await activate();
  assert.deepEqual(result, { ...next, previous: old });
  assert.deepEqual(await readRecord(marker), result);
  assert.deepEqual(await snapshots(), original);
});

test('the original pairing loads the same session once after CLI contention and a failed trial', async (t) => {
  const { base, data, old, next, register } = await installationFiles(t, { live: true });
  let now = 0;
  const start = () => startBridge(t, {
    root: data, port: old.port, binary: path.join(data, 'no-cli'), historyDelays: [],
    discoverSkills: async () => [],
    createUpdater: (options) => connectorUpdater({ ...options, now: () => now }),
  });
  let live = await start();
  try {
    // The original panel keeps its first token and port even through rollback.
    const { request } = live;
    const first = (await health(old.port)).instanceId;
    const { id } = await createChat(request);
    let session;
    const submit = async (prompt, method) => {
      const { b, fake } = live;
      const response = await request('/chats/' + id + '/turn', { ...body(), prompt });
      assert.equal(response.status, 202);
      const chat = b.store.get(id);
      await until(() => fake.pending.has(chat.sessionId));
      await fake.finish(chat);
      session ??= chat.sessionId;
      assert.ok(session);
      assert.equal(chat.sessionId, session);
      const registrations = fake.registrations.splice(0).filter((row) => row.chatId === id);
      assert.deepEqual(registrations.map((row) => [row.method, row.sessionId]), [[method, session]]);
      assert.deepEqual(fake.prompts.splice(0).map((row) => [row.id, row.text]), [[session, prompt]]);
      now += 30001;
    };
    await submit('First turn', 'new');
    await assert.rejects(
      apply(base, old, next, { cli: { activate: fail('cli_busy') }, manage: assert.fail }),
      { issue: 'cli_busy' }
    );
    assert.equal((await health(old.port)).instanceId, first);
    await submit('After the busy check', 'load');
    const manage = async (action, { record }) => {
      if (action === 'trial') {
        await live.close();
        return { localReady: false };
      }
      assert.equal(action, 'restore');
      await register(record);
      live = await start();
    };
    await assert.rejects(apply(base, old, next, { manage }), { issue: 'restored' });
    assert.notEqual((await health(old.port)).instanceId, first);
    await submit('After the rollback', 'load');
  } finally {
    await live.close();
  }
});

test('an uninstalled or foreign installation cannot be replaced by a delayed worker', async (t) => {
  const { activate, registration, state, old } = await mockService(t);
  await fs.unlink(registration);
  await assert.rejects(activate(), { issue: 'uninstalled' });
  await writeRecord(registration, {
    root: old.data,
    label: old.label,
    port: old.port,
    entry: '/elsewhere',
  });
  await assert.rejects(activate(), { issue: 'repair' });
  assert.deepEqual(state.calls, []);
});

test('existing setup, repair and reauthorization work before login, offline, without restarting or changing the deadline', async (t) => {
  const { base, state } = await mockService(t);
  for (const mode of ['setup', 'authorize', 'repair']) {
    const request = { ...setup(), mode };
    const result = await runPreparation({
      base, setup: request, local: true, confirm: assert.fail, prepare: assert.fail,
    });
    assert.ok(result.approved && result.existing);
    assert.deepEqual(state.requests.splice(0), [
      ['/connector-update', {}],
      ['/setup/approve', { challenge: request.challenge, expiresAt: request.expiresAt }],
    ]);
  }
  await assert.rejects(runPreparation({ base, setup: { ...setup(), expiresAt: Date.now() - 1 } }), {
    issue: 'authorization',
  });
});

test('a broken runtime keeps reauthorization local and a repair bound to the original installation', async (t) => {
  const { base, old, marker, register, state } = await mockService(t);
  const broken = { ...old, port: await freePort(), node: path.join(base, 'missing-node') };
  await writeRecord(marker, broken);
  await register(broken);
  const run = (mode) =>
    runPreparation({ base, setup: { ...setup(), mode }, local: true, prepare: assert.fail });
  await assert.rejects(run('authorize'), { issue: 'authorization' });
  await assert.rejects(run('repair'), { issue: 'repair', download: true });
  assert.deepEqual(await readRecord(marker), broken);

  // Another installation takes over while the first one's local check fails.
  const stat = fs.lstat;
  t.mock.method(fs, 'lstat', async (file, ...args) => {
    if (file === broken.node) {
      await writeRecord(marker, old);
      await register(old);
    }
    return stat(file, ...args);
  });
  await assert.rejects(runPreparation({ base, setup: setup(), prepare: assert.fail }), { issue: 'repair' });
  assert.deepEqual(await readRecord(marker), old);
  assert.deepEqual(state.requests, []);
});

test('legacy waiting keeps the service alive until all tasks finish and stores the real previous Node alongside the new combination', async (t) => {
  const { activate, state, old, marker, base } = await mockService(t, { legacy: true });
  const link = path.join(base, 'current');
  await fs.symlink(old.release, link, process.platform === 'win32' ? 'junction' : 'dir');
  state.busy = true;
  const result = await activate({
    setup: setup(),
    onWaiting: (error) => {
      assert.equal(error.issue, 'active_tasks');
      assert.deepEqual(state.calls, []);
      state.busy = false;
    },
  });
  assert.deepEqual(state.calls, ['trial']);
  assert.deepEqual(result.previous, { ...old, node: process.execPath });
  assert.deepEqual(await readRecord(marker), result);
  await assert.rejects(fs.lstat(link), { code: 'ENOENT' });
  assert.ok((await fs.lstat(old.release)).isDirectory());
});

test('legacy cancellation requires the initiating verifier, current account and unchanged tasks across files, including a lost receipt', async (t) => {
  const { old, data } = await installationFiles(t, { legacy: true });
  const tasks = [
    { id: randomUUID(), seq: 4, state: 'waiting_permission' },
    { id: randomUUID(), seq: 8, state: 'waiting_input' },
  ];
  const folder = path.join(data, 'chats', sha256('original-user').slice(0, 24));
  await fs.mkdir(folder, { recursive: true });
  const save = async (task, seq) => {
    const requestId = randomUUID();
    await writeRecord(path.join(folder, task.id + '.json'), {
      requestId,
      seq: seq + 2,
      events: [{ kind: 'user', seq, requestId }],
    });
  };
  for (const task of tasks) await save(task, task.seq - 1);
  let user = 'other-user';
  let onIdentity;
  const cancelled = [];
  const gate = migrationControl(old, setup(), {
    identity: async () => {
      await onIdentity?.();
      return user;
    },
    request: async (_record, route, body) => {
      if (route === '/chats') return tasks;
      cancelled.push([route, body]);
      throw Error('lost cancellation receipt');
    },
  });
  await withServiceLock(old.port, async (guard) => {
    guard.migration = gate.handle;
    const status = (key) =>
      fetch('http://127.0.0.1:' + guard.lockPort + '/migration/status', {
        headers: { Origin: 'null', Authorization: 'Setup ' + key.repeat(64) },
      });
    assert.equal((await status('b')).status, 401);
    assert.deepEqual(await (await status('a')).json(), { active: true });
    const send = (rows = tasks, verifier = 'a', origin = 'null') =>
      fetch('http://127.0.0.1:' + guard.lockPort + '/migration/stop', {
        method: 'POST',
        headers: { Origin: origin, Authorization: 'Setup ' + verifier.repeat(64) },
        body: JSON.stringify({ tasks: rows }),
      });
    assert.equal((await send(tasks, 'a', 'https://example.invalid')).status, 403);
    assert.equal((await send(tasks, 'b')).status, 401);
    assert.equal((await send()).status, 409);
    user = 'original-user';
    assert.equal((await send(tasks.slice(0, 1))).status, 409);
    // The legacy endpoint cancels by chat, even if another turn has replaced
    // the one we just verified while the account command was still running.
    let reads = 0;
    onIdentity = async () => {
      if (++reads === 2) await save(tasks[0], tasks[0].seq);
    };
    assert.equal((await send()).status, 409);
    assert.equal(await gate.stopAllowed(), false);
    onIdentity = undefined;
    await save(tasks[0], tasks[0].seq + 1);
    assert.equal((await send()).status, 409);
    assert.deepEqual(cancelled, []);
    tasks[0].seq += 2;
    assert.equal((await send()).status, 202);
    assert.equal(cancelled.length, 2);
    assert.equal(await gate.stopAllowed(), true);
    user = 'other-user';
    await assert.rejects(gate.stopAllowed(), { issue: 'account_changed' });
  });
});

test('an interrupted legacy per-file upgrade recovers only its previous program, never stale user files', async (t) => {
  const { base, old, marker, data, manage, state } = await mockService(t, { legacy: true });
  const directory = '.activation-abc123';
  await fs.mkdir(path.join(base, directory));
  const next = { ...old, version: '0.2.26', release: path.join(base, 'versions', 'legacy-next') };
  await writeRecord(path.join(base, 'pending-activation.json'), {
    directory,
    previous: old,
    next,
    entries: [{ name: 'installation.json', existed: true }],
  });
  await writeRecord(marker, next);
  const recover = (options) => withServiceLock(old.port, (guard) =>
    recoverPendingActivation(base, guard, { manage, ...options }));
  state.busy = true;
  const grant = setup();
  await assert.rejects(recover({
    setup: grant,
    onWaiting: () => t.mock.method(Date, 'now', () => grant.expiresAt),
  }), { issue: 'authorization' });
  assert.deepEqual(state.calls, []);
  assert.deepEqual(await readRecord(marker), next);
  state.busy = false;
  await recover({ setup: setup() });
  assert.deepEqual(state.calls, ['repair']);
  assert.deepEqual(await readRecord(marker), { ...old, node: process.execPath });
  assert.equal(await fs.readFile(path.join(data, 'pairing-token'), 'utf8'), token);
  await assert.rejects(fs.stat(path.join(base, 'pending-activation.json')), { code: 'ENOENT' });
});

test('fixed launchers quote user paths and request only per-user restart', () => {
  const cfg = {
    entry: '/A & B/设计/start-connector.sh',
    root: '/A & B',
    label: defaultLabel,
    environmentPath: '/usr/bin',
  };
  const plist = macPlist(cfg);
  assert.match(plist, /A &amp; B/);
  assert.match(plist, /<key>Umask<\/key><integer>63/);
  assert.match(plist, /<key>KeepAlive<\/key><true/);
  const task = windowsTask({ ...cfg, userSid: 'S-1-5-21-1234', entry: "C:\\A & B\\O'Neil\\start-connector.ps1" });
  assert.match(task, /<LogonTrigger>.*<UserId>S-1-5-21-1234<\/UserId><\/LogonTrigger>/);
  assert.match(task, /<Principal id="Author"><UserId>S-1-5-21-1234<\/UserId>/);
  assert.ok(task.includes('A &amp; B\\O&apos;Neil'));
  assert.match(task, /InteractiveToken.*LeastPrivilege/);
  assert.match(task, /RestartOnFailure/);
  assert.match(task, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
});

test(
  'after a power loss a stale trial cannot select the broken candidate on the next OS start',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const { base, old, next } = await installationFiles(t);
    const start = path.join(base, 'start-connector.sh');
    await fs.copyFile(new URL('../scripts/setup/start-connector.sh', import.meta.url), start);
    await fs.mkdir(path.join(old.release, 'bridge'), { recursive: true });
    await fs.writeFile(
      path.join(old.release, 'bridge', 'doubao-server.js'),
      'console.log(process.env.VIZZIE_DOUBAO_DATA);'
    );
    await writeRecord(path.join(base, 'trial.json'), {
      ...next,
      node: '/missing/broken',
      key: randomUUID(),
      proof: randomUUID(),
      lockPort: old.port + 1,
    });
    const child = spawn('/bin/bash', [start], { stdio: ['ignore', 'pipe', 'inherit'] });
    let output = '';
    child.stdout.on('data', (bytes) => (output += bytes));
    assert.deepEqual(await once(child, 'close'), [0, null]);
    assert.equal(output.trim(), old.data);
  }
);

test(
  'isolated OS job survives a failed trial, reuses its registration and repairs offline',
  {
    skip:
      process.env.VIZZIE_TEST_UPDATER_OS !== '1' || !['darwin', 'win32'].includes(process.platform),
  },
  async (t) => {
    const { base, data, marker, registration, old: record, next, cleanup } = await installationFiles();
    const { port } = record;
    t.after(async () => {
      await withServiceLock(port, (guard) => service('uninstall', { base, guard, record }));
      await cleanup();
    });
    async function program(target, reported = target.version, trial = true) {
      const dir = path.join(target.release, 'bridge');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, 'doubao-server.js'),
        `
      const http=require('node:http'),crypto=require('node:crypto');
      import(${JSON.stringify(new URL('../scripts/doubao-service.js', import.meta.url).href)})
        .then(({ watchWindowsLauncher }) => watchWindowsLauncher(() => process.exit()));
      const instanceId=crypto.randomUUID();
      http.createServer(async (req,res)=>{
        const send=body=>res.end(JSON.stringify(body));
        if (req.url==='/health') return send({product:'vizzie-deskmate',version:${JSON.stringify(reported)},instanceId,localReady:true,connected:false});
        if (req.headers.authorization!=='Bearer ${token}')return res.writeHead(401).end('{}');
        if (req.url==='/setup/approve')return send({approved:true});
        if (req.url==='/connector-update')return send({phase:'idle',trial:${trial} && process.env.VIZZIE_TRIAL &&
          crypto.createHash('sha256').update(process.env.VIZZIE_TRIAL).digest('hex')});
        if (req.url!=='/maintenance')return res.writeHead(404).end('{}');
        let input='';for await(const chunk of req)input+=chunk;
        const body=JSON.parse(input);
        if(body.probe)return send({eligible:true,idleChecked:true});
        if(body.active===false)return send({maintenance:false});
        send({maintenance:true,instanceId,idleChecked:true});
      }).listen(Number(process.env.VIZZIE_DOUBAO_PORT),'127.0.0.1');
    `
      );
    }
    const install = (previous, target) => apply(base, previous, target, { manage: service });
    await program(record);
    const pending = path.join(base, 'pending-installation.json');
    const stale = { ...record, version: '0.2.25', release: path.join(base, 'versions', 'stale'), managed: false };
    await writeRecord(pending, stale);
    const steps = [];
    const result = await runPreparation({
      base, setup: { ...setup(), mode: 'repair' }, target: record, development: true,
      prepare: async (_, previous) => { assert.equal(previous, null); return record; },
      prepareCli: async () => noCli, onStep: step => steps.push(step),
      activate: args => activateInstallation({ ...args, preflight: async () => {} }),
    });
    assert.equal(result.approved, true);
    assert.deepEqual(await readRecord(pending), stale);
    if (process.platform === 'win32')
      assert.deepEqual(steps.filter(step => step.startsWith('task_')), ['task_query','task_stop','task_register','task_start']);
    const installed = await readRecord(marker);
    assert.equal(installed.release, record.release);
    const first = (await fs.stat(registration)).mtimeMs;
    const repair = { ...next, version: record.version };
    await program(repair, repair.version, false);
    await assert.rejects(install(installed, repair), { issue: 'restored' });
    assert.equal((await readRecord(marker)).release, record.release);
    await program(next, '0.0.0');
    await assert.rejects(install(installed, next), { issue: 'restored' });
    await assertServiceAvailable(installed);
    await program(next);
    const updated = await install(installed, next);
    assert.equal(updated.version, next.version);
    assert.equal((await fs.stat(registration)).mtimeMs, first);
    assert.equal(await fs.readFile(path.join(data, 'pairing-token'), 'utf8'), token);
    await withServiceLock(port, async (guard) => {
      await service('stop', { base, guard, record: updated });
      await service('repair', { base, guard, record: updated });
    });
    await assertServiceAvailable(updated);
  }
);

for (const outcome of ['released', 'old ACP', 'release_changed', 'authorization', 'network', 'restarted']) {
  test('legacy migration keeps one cutover while waiting for the shared CLI: ' + outcome, async (t) => {
    const { base, state, old, next, manage, bridge, listen, marker } = await mockService(t, { legacy: true });
    const grant = setup();
    const calls = [];
    const stale = outcome === 'old ACP';
    let clock = 0, version = stale ? cliBaseline : '2.39.2', external = !stale;
    const runtime = {
      binary: next.binary,
      current: () => version,
      busy: () => external || bridge.listening,
      stage: () => calls.push('stage'),
      install: () => {
        calls.push('install');
        if (outcome === 'network') throw updateFailure('network');
        version = cliBaseline;
      },
    };
    const run = runPreparation({
      base, setup: grant, prepare: async () => next,
      prepareCli: () => prepareCli(base, null, {
        launcher: async () => runtime,
        clock: { now: () => clock, sleep: (ms) => { clock += ms; } },
        version: () => version, features: async () => {},
        connect: async () => {
          calls.push('ACP');
          if (bridge.listening) throw updateFailure('doubao_upgrade');
        },
      }),
      confirm: async () => {
        if (!external && outcome === 'release_changed') throw updateFailure(outcome);
      },
      onWaiting: (error) => calls.push(error.issue),
      sleep: async (ms) => {
        assert.ok(ms > 0 && ms <= 2000, 'do not leave a released CLI idle for another 30s');
        assert.equal(clock, 10000);
        assert.deepEqual(state.calls, ['stop']);
        assert.equal(bridge.listening, false);
        external = false;
        if (outcome === 'authorization') t.mock.method(Date, 'now', () => grant.expiresAt);
        if (outcome === 'restarted') await listen();
      },
      activate: (args) => activateInstallation({ ...args, preflight: async () => {}, manage }),
    });
    if (outcome === 'released' || stale) {
      assert.equal((await run).approved, true);
      assert.deepEqual(calls, stale ? ['ACP', 'ACP'] : ['stage', 'cli_busy', 'install', 'ACP']);
      assert.deepEqual(state.calls, ['stop', 'trial']);
      await assert.rejects(
        runPreparation({ base, setup: setup(), target: { ...old, port: old.port + 1 } }),
        { issue: 'repair' }
      );
    } else {
      const restarted = outcome === 'restarted';
      await assert.rejects(run, { issue: restarted ? 'repair' : outcome });
      const expected = ['stage', 'cli_busy'];
      if (outcome === 'network') expected.push('install');
      assert.deepEqual(calls, expected);
      assert.deepEqual(state.calls, restarted ? ['stop'] : ['stop', 'restore']);
      assert.equal((await readRecord(marker)).release, old.release);
      assert.equal(bridge.listening, true);
    }
  });
}

test('an expired lease or a restarted legacy instance cannot authorize a shutdown', async (t) => {
  const { activate, state } = await mockService(t, { legacy: true });
  for (const [issue, change] of [
    ['active_tasks', { busy: true }],
    ['repair', { instanceId: randomUUID() }],
  ]) {
    const confirm = async () => {
      if (state.lease) Object.assign(state, change);
    };
    await assert.rejects(activate({ confirm }), { issue });
    assert.deepEqual(state.calls, []);
    state.busy = false;
  }
});

test('Windows cutover accepts the original Node bootstrap or managed task only for the registered installation', () => {
  const root = 'C:\\Example & 设计\\data';
  const cfg = { root, entry: 'C:\\Example & 设计\\start-connector.ps1' };
  const old = {
    node: 'C:\\Old Node\\node.exe',
    entry: 'C:\\Example & 设计\\versions\\previous\\bridge\\doubao-server.js',
  };
  const legacy = {
    Execute: old.node,
    Arguments: '--require "' + root + '\\start-bridge.cjs" "' + old.entry + '"',
    WorkingDirectory: root,
  };
  const current = {
    Execute: 'powershell.exe',
    Arguments: '-NoProfile -NonInteractive -WindowStyle Hidden -File "' + cfg.entry + '"',
    WorkingDirectory: root,
  };
  assert.equal(ownsWindowsTask(legacy, cfg, old), true);
  assert.equal(ownsWindowsTask(current, cfg, cfg), true);
  for (const action of [legacy, current]) {
    assert.equal(
      ownsWindowsTask({ ...action, WorkingDirectory: root + '-elsewhere' }, cfg, old),
      false
    );
    assert.equal(ownsWindowsTask({ ...action, Execute: 'other.exe' }, cfg, old), false);
    assert.equal(
      ownsWindowsTask({ ...action, Arguments: action.Arguments + ' other' }, cfg, old),
      false
    );
    assert.equal(ownsWindowsTask(action, cfg, null), false);
  }
});

async function stagedRelease(base, name) {
  const release = path.join(base, 'versions', name);
  const { proof } = await writeTestRelease(release, { expanded: true });
  await writeRecord(path.join(release, '.prepared'), proof);
  return release;
}

test('a committed switch only retires an exact, unreferenced installation tree', async (t) => {
  const { base, activate, old, next, data, marker } = await mockService(t);
  const stage = (suffix) => stagedRelease(base, 'verified-' + suffix);
  const orphan = await stage('abc123');
  const pending = await stage('def456');
  const scheduled = await stage('ghi789');
  const target = { ...next, release: await stage('jkl012') };
  const previous = await stage('mno345');
  old.release = previous;
  const legacy = await stagedRelease(base, '0.2.27-0123456789ab-' + randomUUID());
  old.previous = { ...old, managed: false, release: legacy };
  await fs.writeFile(path.join(legacy, 'personal-file'), 'keep');
  await writeRecord(marker, old);
  await writeRecord(path.join(data, 'connector-stable-update.json'), {
    phase: 'waiting',
    candidate: { ...next, release: scheduled, previous: { ...old, release: pending } },
  });
  const personal = [
    ['pqr678', 'personal-file'],
    ['stu901', 'scripts/setup/personal.txt'],
    ['vwx234', 'node_modules/example/lib/personal.txt'],
    ['yzA567', 'node_modules/example/lib/installed.js'],
    ['BCD890', 'scripts/setup/first-install.mjs'],
  ];
  const preserved = [];
  for (const [suffix, relative] of personal) {
    const file = path.join(await stage(suffix), relative);
    await fs.writeFile(file, 'keep');
    preserved.push(file);
  }
  const linked = await stage('EFG123');
  await fs.symlink(data, path.join(linked, 'scripts', 'linked'), 'junction');
  const alias = path.join(base, 'versions', 'verified-HIJ456');
  const targetOfLink = await stage('NOP345');
  await fs.symlink(targetOfLink, alias, 'junction');
  const unverified = await stage('KLM789');
  await fs.rm(path.join(unverified, '.prepared'));
  await activate({ next: target });
  await assert.rejects(fs.lstat(orphan), { code: 'ENOENT' });
  for (const dir of [target.release, previous, legacy, pending, scheduled, linked, unverified])
    assert.ok((await fs.lstat(dir)).isDirectory());
  for (const file of [...preserved, path.join(legacy, 'personal-file')])
    assert.equal(await fs.readFile(file, 'utf8'), 'keep');
  assert.ok((await fs.lstat(alias)).isSymbolicLink());
  assert.ok((await fs.stat(alias)).isDirectory());
  assert.ok((await fs.lstat(path.join(linked, 'scripts', 'linked'))).isSymbolicLink());
  assert.equal(await fs.readFile(path.join(data, 'pairing-token'), 'utf8'), token);
});

test('uncommitted journals or incomplete update state defer cleanup', async (t) => {
  for (const state of [
    'pending-installation.json',
    'trial.json',
    'installation.json.test.next',
    'connector-stable-update.json',
  ]) {
    const { base, data, activate } = await mockService(t);
    const release = await stagedRelease(base, 'verified-abc123');
    await writeRecord(path.join(state.startsWith('connector') ? data : base, state), {
      phase: 'preparing',
      release,
    });
    await activate();
    assert.ok((await fs.lstat(release)).isDirectory());
  }
});

test('an old Node can be removed only with its original license and no new files, links or references', async (t) => {
  for (const type of [
    'verified',
    'untracked',
    'modified',
    'license',
    'linked',
    'reused',
    'root-link',
  ]) {
    const { base, data, old, activate, marker } = await mockService(t);
    const retire = await stagedRelease(base, 'verified-abc123');
    const root = path.join(base, 'runtimes');
    if (type === 'root-link') await fs.symlink(data, root, 'junction');
    const dir = path.join(root, 'darwin-arm64-' + 'd'.repeat(64));
    await fs.mkdir(dir, { recursive: true });
    const node = path.join(dir, process.platform === 'win32' ? 'node.exe' : 'node');
    await fs.writeFile(node, type === 'modified' ? 'private' : 'node');
    await fs.writeFile(path.join(dir, 'LICENSE'), type === 'license' ? 'private' : 'license');
    if (type === 'untracked') await fs.writeFile(path.join(dir, 'personal.txt'), 'private');
    if (type === 'linked') await fs.symlink(data, path.join(dir, 'files'), 'junction');
    if (type === 'reused') old.node = node;
    old.previous = {
      ...old,
      release: retire,
      node,
      nodeSha256: sha256('node'),
      nodeLicenseSha256: sha256('license'),
    };
    await writeRecord(marker, old);
    await activate();
    if (type === 'verified') await assert.rejects(fs.lstat(dir), { code: 'ENOENT' });
    else assert.ok((await fs.lstat(dir)).isDirectory(), type);
  }
});
