import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import { updateFeedback, updateIssue } from '../src/components/connector-update-feedback.js';
import { hasNewerRelease, parseConnectorCatalog, retryableConnectorFailure } from '../src/doubao-updates.js';
import { readUpdateInteractions } from '../src/doubao-update-interactions.js';
import { hasUpdateDestination } from '../src/doubao-update-help.js';
import { panelSkills } from '../src/v7-catalog.js';
import { applySkillMinimum, readTeamConfig } from '../src/doubao-team-config.js';
import { createSetup, setupChallenge, validSetup } from '../src/doubao-onboarding.js';
import { MAX_ASSET_BYTES, MAX_INPUT_BYTES } from '../bridge/doubao-operation-contract.js';
import * as session from '../src/doubao-session.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';

function componentScript(name) {
  const source = fs.readFileSync(new URL(`../src/components/${name}.svelte`, import.meta.url), 'utf8');
  const script = source.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)[1];
  return ts.createSourceFile(name + '.ts', script, ts.ScriptTarget.ESNext, true);
}

function compile(source) {
  return new vm.Script(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText);
}

const ast = componentScript('DoubaoApp');

// Run the component's state and handlers without mounting the DOM or scheduling
// effects. Expose state to each test and evaluate derived values on demand.
const declarations = ast.statements.flatMap(statement => {
  if (ts.isFunctionDeclaration(statement)) return statement.getText(ast);
  if (!ts.isVariableStatement(statement)) return [];
  return [...statement.declarationList.declarations].map(declaration => {
    const init = declaration.initializer;
    const call = init && ts.isCallExpression(init) && init.expression.getText(ast);
    if (call === '$derived' || call === '$derived.by') {
      const value = init.arguments[0].getText(ast);
      const getter = call === '$derived' ? `() => (${value})` : value;
      return `Object.defineProperty(globalThis, '${declaration.name.text}', { get: ${getter} });`;
    }
    return `var ${declaration.getText(ast)};`;
  });
});
const compiled = compile(declarations.join('\n'));
const lifecycle = ast.statements
  .filter(node => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) &&
    ['onMount', 'onDestroy'].includes(node.expression.expression.getText(ast)))
  .map(node => node.getText(ast)).join('\n');

function view(overrides = {}) {
  const sessions = {};
  session.rememberEvents(sessions, [], 'A', []).draft.prompt = 'task';
  session.rememberEvents(sessions, [], 'B', []);
  const context = vm.createContext({
    CONNECTOR_PORT: overrides.CONNECTOR_PORT ?? 4322, crypto, readTeamConfig,
    document: Object.assign(new EventTarget(), { hidden: false, getElementById() {}, querySelector() {} }),
    $state: Object.assign(value => value, { raw: value => value }),
  });
  compiled.runInContext(context);
  Object.assign(context, {
    MAX_ASSET_BYTES, MAX_INPUT_BYTES, doubaoReplies, panelSkills, ...session, sessions,
    updateFeedback, updateIssue, hasUpdateDestination, retryableConnectorFailure, hasNewerRelease,
    parseConnectorCatalog, applySkillMinimum, createSetup, setupChallenge, validSetup, AbortSignal, AbortController, setTimeout, clearTimeout,
    window: new EventTarget(), WebSocket: { OPEN: 1 }, token: 'local', executorProtocol: 4,
    connection: 'online', synchronization: 'synced', minimized: true, chatId: 'A',
    model: 'sol', capabilities: liveCapabilities(),
    reviewedCatalog: true, releases: { connector: { version: '0.2.15' } },
    installed: { connector: '0.2.22', manifest: true },
    save: () => {}, showView: async () => {}, makeId: () => 'request',
    fail: error => { throw error; },
    api: route => assert.fail('unexpected request ' + route),
    ...overrides,
  });
  return { context };
}

const settled = () => new Promise(resolve => setImmediate(resolve));
const event = (seq, kind, data = {}, requestId = 'turn-a') => ({ seq, at: seq, kind, data, requestId });
const user = event(1, 'user', { text: 'First turn' });
const started = event(2, 'started');
const row = (id, seq, state) => ({ id, seq, state, updatedAt: seq, title: id });

const liveCapabilities = () => ({
  models: [{ id: 'sol', efforts: ['medium'] }], preferred: { model: 'sol', effort: 'medium' },
  version: '0.2.14', connected: true, canvas: { protocol: 4 },
});

const noNewEvents = route => route === '/chats' ? [] : { seq: 2, state: 'done', events: [] };

function reconnectingPanel(read, readCapabilities = liveCapabilities) {
  const timers = new Map();
  let nextId = 1, now = 0;
  const fakeSetTimeout = (fn, ms = 0) => {
    const id = nextId++;
    timers.set(id, { fn, at: now + ms, ms });
    return id;
  };
  const fakeClearTimeout = id => { timers.delete(id); };
  const native = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    send() {}
    close() { this.readyState = 3; this.onclose?.(); }
    message(payload) { this.onmessage({ data: JSON.stringify(payload) }); }
  }
  const { context } = view({
    WebSocket: Socket, executorReceiptLookup: 1,
    setTimeout: fakeSetTimeout, clearTimeout: fakeClearTimeout,
    connection: 'reconnecting', synchronization: 'syncing',
    chats: [row('A', 2, 'running')],
    api(route, body, signal) {
      assert.equal(body, undefined, 'recovery must use only reads');
      if (route === '/capabilities') return readCapabilities();
      if (route === '/connector-update') return { phase: 'idle', updateProtocol: 2 };
      return read(route, signal);
    },
    sendNative: message => native.push(message),
    showView: async next => { context.view = next; }, fail: e => { context.error = e.message; },
  });
  session.rememberEvents(context.sessions, context.chats, 'A', [user, started]);
  context.connectEvents();
  const delays = () => [...timers.values()].map(t => t.ms);
  async function advance(ms) {
    const target = now + ms;
    while (timers.size) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > target) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].fn();
      await settled();
    }
    now = target;
  }
  return { context, native, ws: context.socket, advance, delays };
}

test('each update issue offers its own recovery and unclassified receipts never imply a permission problem', () => {
  const expected = {
    access_denied: 'releases', network: 'retry', release_changed: 'catalog', package_invalid: 'retry',
    package_pending: 'catalog', doubao_login: 'login', disk_full: 'storage', restored: 'retry', repair: 'copy', interrupted: 'retry',
    doubao_upgrade: 'retry', local_problem: 'retry', policy_blocked: 'copy', uninstalled: 'copy',
  };
  for (const [issue, action] of Object.entries(expected)) assert.equal(updateFeedback({ issue }, () => true).action, action);
  assert.equal(updateFeedback({ issue: 'access_denied' }, () => true).label, '查看发布页');
  assert.equal(updateFeedback({ issue: 'disk_full' }, () => false).action, 'retry');
  assert.match(updateFeedback({ issue: 'disk_full', missingBytes: 1048577 }, () => true).message, /2 MB/);
  assert.doesNotMatch(updateFeedback({ issue: 'disk_full', missingBytes: -8 }, () => true).message, /MB/);
  assert.equal(updateFeedback({ issue: 'package_invalid', failureCount: 2 }, () => true).action, 'copy');
  assert.equal(updateFeedback({ issue: 'restored', failureCount: 2 }, () => true).action, 'retry');
  for (const issue of ['doubao_login', 'network', 'disk_full', 'policy_blocked', 'access_denied']) {
    assert.equal(updateFeedback({ issue, failureCount: 3 }, () => true).action, expected[issue]);
  }
  assert.equal(updateIssue({ error: '更新未完成，已恢复之前的连接器，可以重试。' }), 'restored');
  assert.equal(updateIssue({ issue: 'unknown', error: '403 access denied at a proxy' }), 'local_problem');
  assert.equal(updateIssue({ error: '下载没有完成。' }), 'local_problem');
});

function updateAccessPanel(issue = 'access_denied') {
  const calls = [], opened = [];
  let receipt = { phase: 'failed', version: '0.2.15', attemptId: 'attempt-a', issue };
  const { context } = view({
    connectorUpdate: { ...receipt }, updater: 'available',
    openUpdateDestination: async key => { opened.push(key); },
    async api(route, body) {
      assert.equal(route, '/connector-update');
      if (body) { calls.push(JSON.parse(JSON.stringify(body))); receipt = { phase: 'preparing', version: body.version }; }
      return { ...receipt, updateProtocol: 2 };
    },
  });
  return { context, calls, opened, change: next => { receipt = { ...receipt, ...next }; } };
}

test('opening the release page never submits an update or sends local details', async () => {
  const { context, calls, opened } = updateAccessPanel();
  await context.recoverUpdate('releases', 'access_denied');
  assert.deepEqual(opened, ['releases']);
  assert.deepEqual(calls, []);
});

test('a package received outside the current panel can be selected without an earlier permission visit', async () => {
  const { context, calls } = updateAccessPanel();
  context.downloadMigrationHelper = async (version, options) => {
    assert.equal(version, '0.2.15'); assert.equal(options.selectArchive, true); return '更新助手.command';
  };
  await context.recoverUpdate('helper', 'access_denied');
  assert.match(context.migrationHint, /更新助手.command/);
  assert.deepEqual(calls, []);
});

test('Doubao sign-in requires an explicit click and a matching receipt', async () => {
  const { context, calls } = updateAccessPanel('doubao_login');
  await context.readConnectorUpdate();
  assert.deepEqual(calls, []);
  await context.recoverUpdate('login', 'doubao_login');
  assert.deepEqual(calls, [{ version: '0.2.15', recovery: { issue: 'doubao_login', attemptId: 'attempt-a' } }]);
});

test('a replaced login receipt cannot retry a different attempt', async () => {
  const { context, calls, change } = updateAccessPanel('doubao_login');
  await context.readConnectorUpdate();
  change({attemptId: 'next-attempt'});
  await context.recoverUpdate('login', 'doubao_login');
  assert.deepEqual(calls, []);
});

test('copying repair instructions passes only bounded context and displays an acknowledgment', async () => {
  let copied;
  const { context } = view({
    connectorUpdate: { phase: 'failed', version: '0.2.15', error: '/private/path-should-not-leak', attemptId: 'local-only' },
    installed: { connector: '0.2.13' }, helperFailed: true,
    copyRepairInstruction: async data => { copied = JSON.parse(JSON.stringify(data)); },
  });
  await context.recoverUpdate('copy', 'repair');
  assert.deepEqual(copied, { currentVersion: '0.2.13', targetVersion: '0.2.15', phase: 'migration', issue: 'repair' });
  assert.equal(context.copyMessage, '修复指令已复制');
});

test('checking a retired recommendation or an unpublished package does not submit the stale version', async () => {
  for (const [issue, releases] of [['release_changed', {}], ['release_changed', { connector: {version:'0.2.16'} }], ['package_pending', { connector: {version:'0.2.15'} }]]) {
    const { context, calls } = updateAccessPanel(issue);
    context.releases = releases;
    context.checkReleases = async () => true;
    await context.recoverUpdate('catalog', issue);
    assert.deepEqual(calls, []);
  }
});

const releaseCatalog = { connector: {
  version: '0.2.16',
  url: 'https://github.com/aj14n/vizzie-deskmate/releases/download/v0.2.16/vizzie-deskmate-doubao-0.2.16.zip',
  sha256: 'a'.repeat(64), commit: 'b'.repeat(40), size: 1024,
} };
const waitForAbort = signal => new Promise((_, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});

test('unpaired panels and unknown legacy versions do not query the release endpoint', async () => {
  const calls = [];
  const { context } = view({
    token: '', view: 'setup', teamConfig: { native: {} },
    api: async route => { calls.push(route); return releaseCatalog; },
  });
  await context.checkReleases();
  context.token = 'paired';
  for (const version of ['0.2.19', '0.2.21-rc.1', '0.2.99', '']) {
    context.recordInstalled({ version });
    await context.checkReleases(true);
    assert.equal(context.releases.connector, undefined);
  }
  assert.deepEqual(calls, []);
});

test('launch schedules background downloads across paired versions, even with the former preference disabled', async () => {
  for (const version of ['0.2.20', '0.2.21', '0.2.22', '0.2.24', '0.2.25']) {
    const next = '0.2.26';
    const posts = [], lookups = [];
    const { context } = view({
      installed: {connector: '', manifest: false}, releases: {},
      api: async (route, body, signal) => {
        if (route === '/connector-release') {
          assert.equal(body, undefined);
          assert.equal(signal.aborted, false);
          lookups.push(route);
          return { connector: { ...releaseCatalog.connector, version: next, url: releaseCatalog.connector.url.replaceAll('0.2.16', next) } };
        }
        assert.equal(route, '/connector-update');
        if (body) posts.push(JSON.parse(JSON.stringify(body)));
        return { phase: posts.length ? 'preparing' : 'idle', version: next, updateProtocol: 2,
          ...(version === '0.2.20' ? {} : version === '0.2.25' ? {backgroundUpdate:true} : {autoUpdate:false}) };
      },
      downloadMigrationHelper: () => assert.fail('unexpected helper'),
    });
    context.recordInstalled({ version, releaseManifestProtocol: version >= '0.2.22' ? 1 : undefined });
    await settled();
    assert.deepEqual(lookups, ['/connector-release']);
    assert.equal(context.releases.connector?.version, next);
    await context.readConnectorUpdate();
    let scheduled;
    context.setTimeout = (fn, delay) => { assert.equal(delay, 0); scheduled = fn; };
    context.scheduleConnectorUpdate();
    await scheduled();
    assert.deepEqual(posts, [version === '0.2.25' ? {version:next, automatic:true} : {version:next}]);
    assert.equal(context.connectorUpdate.phase, 'preparing');
  }
});

test('a paired protocol mismatch updates without a synced socket, then returns to the chat', async () => {
  const posts = [], connections = [];
  let protocol = 3;
  const { context } = view({
    installed: {connector:'',manifest:false}, releases:{}, connection:'connecting',
    connect: back => connections.push(back),
    api: async (route, body) => {
      if (route === '/capabilities') return { ...liveCapabilities(), version:'0.2.16', canvas:{protocol}, releaseManifestProtocol:1 };
      if (route === '/connector-release') return releaseCatalog;
      assert.equal(route, '/connector-update');
      if (body) posts.push(body.version);
      return {phase:posts.length ? 'preparing' : 'idle', version:'0.2.16', updateProtocol:2, autoUpdate:false};
    },
  });
  assert.throws(() => context.validateCapabilities({version:'0.2.15', releaseManifestProtocol:1, canvas:{protocol}}));
  await context.readConnectorUpdate();
  assert.equal(context.synchronized, false);
  assert.equal(context.canAutoUpdate, true);
  await context.updateConnector('0.2.16', undefined, true);
  assert.deepEqual(posts, ['0.2.16']);
  protocol = 4;
  await context.syncInstalled();
  assert.deepEqual(connections, [true]);
  assert.equal(context.draft.prompt, 'task');
});

test('background jobs avoid dev, newer protocols and duplicate work, and defer transient retries', () => {
  for (const overrides of [{CONNECTOR_PORT:4332}, {connectorAhead:true}, {updater:'legacy'},
    {connectorUpdate:{phase:'installing'}}, {connectorUpdate:{phase:'idle',backgroundUpdate:false}}]) {
    const { context } = view({updater:'available', ...overrides});
    assert.equal(context.canAutoUpdate, false);
  }
  const failure = {phase:'failed', issue:'network', failureCount:1, version:'0.2.16'};
  const { context } = view({updater:'available', installed:{connector:'0.2.15'}, releases:releaseCatalog,
    connectorUpdate:failure, setTimeout: (_, ms) => { assert.equal(ms, 60_000); return 1; }});
  assert.equal(context.retryPending, true);
  assert.equal(typeof context.scheduleConnectorUpdate(), 'function');
  failure.failureCount++;
  assert.equal(context.retryPending, false);
});

test('older versions without a release lookup use the standalone helper only when idle', async () => {
  for (const phase of ['idle', 'waiting', 'installing']) {
    const downloads = [];
    const { context } = view({
      installed: { connector: '0.2.19', manifest: false },
      api: async (route, body) => {
        assert.equal(route, '/connector-update');
        assert.equal(body, undefined);
        return { phase, version: '0.2.22', updateProtocol: 2, autoUpdate: true };
      },
      downloadMigrationHelper: async version => { downloads.push(version); return '更新助手'; },
    });
    await context.migrateLegacy();
    assert.equal(context.canAutoUpdate, false);
    assert.equal(context.updater, 'legacy');
    assert.equal(context.reachedVersion('latest', '0.2.21'), false);
    context.installed = { connector: '0.2.22', manifest: true };
    assert.equal(context.reachedVersion('latest', '0.2.22'), true);
    assert.deepEqual(downloads, phase === 'idle' ? ['latest'] : []);
  }
});

test('empty or malformed paired release data replaces stale recommendations and refreshes are throttled', async () => {
  let calls = 0, now = 1000000;
  const { context } = view({
    Date: { now: () => now },
    api: async () => ++calls === 1 ? {} : { connector: { ...releaseCatalog.connector, size: 0 } },
  });
  assert.equal(await context.checkReleases(), true);
  assert.equal(context.releases.connector, undefined);
  await Promise.all([context.checkReleases(), context.checkReleases(true)]);
  assert.equal(calls, 1);
  now += context.updateRetryInterval;
  assert.equal(await context.checkReleases(true), false);
  assert.equal(calls, 2);
  assert.equal(context.releases.connector, undefined);
  assert.equal(context.releaseError, true);
});

test('paired release checks allow a ten-second connector lookup and abort at twelve seconds', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let signal;
  const { context } = view({
    api: (route, body, active) => {
      signal = active;
      return waitForAbort(active);
    },
  });
  const pending = context.checkReleases();
  t.mock.timers.tick(11999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  assert.equal(await pending, false);
  assert.equal(context.releaseError, true);
  assert.equal(context.checkingReleases, false);
});

test('unmount aborts a pending paired release check without applying an error or result', async () => {
  const cleanup = [];
  let catalogSignal;
  const { context } = view({
    onMount: mount => cleanup.push(mount()),
    onDestroy: destroy => cleanup.push(destroy),
    setInterval() {}, clearInterval() {},
    sendNative() {},
    api: (route, body, signal) => {
      catalogSignal = signal;
      return waitForAbort(signal);
    },
  });
  vm.runInContext(lifecycle, context);
  const pending = context.checkReleases();
  await settled();
  for (const dispose of cleanup) dispose();
  assert.equal(catalogSignal.aborted, true);
  await pending;
  assert.equal(context.releaseError, false);
  assert.equal(context.releases.connector?.version, '0.2.15');
});

test('a late connector release result cannot update a different pairing', async () => {
  let complete, catalogSignal;
  const { context } = view({
    async connect() { assert.equal(catalogSignal.aborted, true); },
    api: (route, body, signal) => {
      catalogSignal = signal;
      return new Promise(resolve => { complete = resolve; });
    },
  });
  const pending = context.checkReleases();
  await settled();
  await context.pair('replacement');
  complete(releaseCatalog);
  await pending;
  assert.equal(context.releases.connector, undefined);
  assert.equal(context.releaseError, false);
});

test('a release withdrawn during the updater capability check is never submitted', async () => {
  let complete;
  const calls = [];
  const { context } = view({
    api: (route, body) => {
      calls.push({ route, body });
      return new Promise(resolve => { complete = resolve; });
    },
  });
  const pending = context.updateConnector('0.2.15');
  context.releases = {};
  complete({ phase: 'idle', updateProtocol: 2 });
  await pending;
  assert.deepEqual(calls, [{ route: '/connector-update', body: undefined }]);
});

test('updating from settings works during a turn without accessing the chat or selection', async () => {
  const calls = [];
  let state = { phase: 'idle' };
  const { context } = view({
    view: 'settings', chatId: '', selection: null, sessions: {}, chats: [row('A', 1, 'running')],
    async api(route, body) {
      assert.equal(route, '/connector-update');
      calls.push(body ? { ...body } : 'GET');
      if (body) state = { phase: 'waiting', version: body.version };
      return { ...state, updateProtocol: 2 };
    },
  });
  await Promise.all([context.updateConnector('0.2.15'), context.updateConnector('0.2.15')]);
  await settled();
  assert.deepEqual(calls, ['GET', { version: '0.2.15' }, 'GET']);
  assert.equal(context.view, 'settings');
  assert.equal(context.connectorUpdate.phase, 'waiting');
  state = { phase: 'failed', version: '0.2.15', error: '下载失败，请重试。' };
  await context.readConnectorUpdate();
  assert.equal(context.connectorUpdate.error, state.error);
  await context.updateConnector('0.2.15');
  assert.equal(context.connectorUpdate.phase, 'waiting');
});

test('older download protocols use the helper only when idle', async t => {
  for (const [status, expected] of [
    [{ phase: 'idle', version: '0.2.14' }, ['0.2.15']],
    [{ phase: 'failed', version: '0.2.14' }, ['0.2.15']],
    [{ phase: 'waiting', version: '0.2.14' }, []],
    [{ phase: 'installing', version: '0.2.14' }, []],
    [{ ready: true }, ['0.2.15']],
  ]) await t.test(status.phase ?? 'unrecognized receipt', async () => {
    const downloads = [];
    const { context } = view({
      ...(status.version && { installed: { connector: status.version } }),
      async api(route, body) {
        assert.equal(route, '/connector-update');
        assert.equal(body, undefined);
        return status;
      },
      downloadMigrationHelper: async version => { downloads.push(version); return '更新助手'; },
    });
    await context.updateConnector('0.2.15');
    assert.equal(context.updater, 'legacy');
    assert.deepEqual(downloads, expected);
  });
});

test('only a known paired legacy connector switches an update click to the migration helper', async () => {
  for (const [installed, status, support] of [['0.2.13', 404, 'legacy'], ['0.2.13', 401, 'unknown'], ['', 404, 'unknown']]) {
    const downloads = [];
    const { context } = view({
      installed: { connector: installed }, connection: 'incompatible',
      async api(route, body) {
        assert.equal(route, '/connector-update');
        assert.equal(body, undefined);
        throw Object.assign(Error('unavailable'), { status });
      },
      downloadMigrationHelper: async version => { downloads.push(version); return '更新助手'; },
    });
    await context.updateConnector('0.2.15');
    assert.equal(context.updater, support);
    assert.deepEqual(downloads, support === 'legacy' ? ['0.2.15'] : []);
  }
});

test('upgrade settings recover only unresolved prompts in actually waiting tasks, including legacy summaries', async () => {
  const routes = [];
  let resumed = false;
  const api = async route => {
    routes.push(route);
    if (route === '/chats') return [
      { id: 'old', title: '继续任务', updatedAt: 3, state: resumed ? 'running' : 'waiting_permission' },
      { id: 'waiting', updatedAt: 5, state: 'waiting_input', seq: 5 },
      { id: 'busy', state: 'running' }, { id: 'finished', state: 'done' },
    ];
    if (route.includes('/old/')) return { seq: 3, state: 'waiting_permission', events: [
      user, event(2, 'permission', { id: 'p', tool: { title: '写入文档' }, options: [{ optionId: 'once' }] }),
    ] };
    return { seq: 5, state: 'waiting_input', events: [
      user, event(2, 'question', { id: 'answered' }), event(3, 'question_resolved', { id: 'answered', action: 'cancel' }),
      event(4, 'question', { id: 'still-waiting' }),
    ] };
  };
  const first = await readUpdateInteractions(api, [], undefined);
  assert.deepEqual(first.map(t => [t.id, t.permissions.map(p => p.id), t.questions.map(q => q.id)]), [
    ['old', ['p'], []], ['waiting', [], ['still-waiting']],
  ]);
  resumed = true;
  const second = await readUpdateInteractions(api, first, undefined);
  assert.deepEqual(second.map(t => t.id), ['waiting']);
  assert.deepEqual(routes, ['/chats', '/chats/old/events?after=0', '/chats/waiting/events?after=0', '/chats']);
});

test('a dropped submission response is reconciled without replaying the POST', async () => {
  let posts = 0, polls = 0;
  const { context } = view({
    async api(route, body) {
      if (body) { posts++; throw Object.assign(Error('restart'), { network: true }); }
      if (++polls === 2) throw Object.assign(Error('restarting'), { network: true });
      return polls === 1 ? { phase: 'idle', updateProtocol: 2 } : { phase: 'installing', version: '0.2.15', updateProtocol: 2 };
    },
  });
  await context.updateConnector('0.2.15');
  await settled();
  assert.equal(context.awaitingUpdateReceipt, true);
  await context.updateConnector('0.2.15');
  await context.readConnectorUpdate();
  assert.equal(context.connectorUpdate.phase, 'installing');
  assert.equal(context.awaitingUpdateReceipt, false);
  assert.equal(posts, 1);
});

test('both an accepted and an unacknowledged update expose recovery after a stalled restart and clear it when verified', async () => {
  for (const accepted of [false, true]) {
    let now = 1_000, online = false;
    const { context } = view({
      Date: { now: () => now }, connection: 'reconnecting',
      installed: { connector: '0.2.15' }, connectorUpdate: accepted ? { phase: 'installing', version: '0.2.15' } : { phase: 'idle' },
      awaitingUpdateReceipt: !accepted, async api(route, body) {
        assert.equal(body, undefined, 'polling must never replay the installation');
        if (!online) throw Object.assign(Error('restart'), { network: true });
        return { phase: 'done', version: '0.2.15', updateProtocol: 2 };
      },
    });
    await context.readConnectorUpdate();
    assert.equal(context.recoveryNeeded, false);
    now += 46_000;
    await context.readConnectorUpdate();
    assert.equal(context.updating, true);
    assert.equal(context.recoveryNeeded, true);
    assert.equal(context.assistantFallback, true);
    online = true;
    context.connection = 'online';
    await context.readConnectorUpdate();
    assert.equal(context.recoveryNeeded, false);
    assert.equal(context.awaitingUpdateReceipt, false);
    assert.equal(context.assistantFallback, false);
  }
});

test('cold offline startup with no catalog offers repair without inventing an installer version', async () => {
  let now = 1_000, copied;
  const { context } = view({
    Date: { now: () => now }, connection: 'offline', linkIssue: 'connector', releases: {},
    api: async () => { throw Object.assign(Error('unreachable'), { network: true }); },
    copyRepairInstruction: async info => { copied = info; },
  });
  await context.readConnectorUpdate();
  assert.equal(context.recoveryNeeded, false);
  now += 46_000;
  await context.readConnectorUpdate();
  assert.equal(context.recoveryNeeded, true);
  await context.recoverUpdate('copy', 'repair');
  assert.equal(context.copyMessage, context.copiedUpdateHelp);
  assert.equal(copied.targetVersion, undefined);
  assert.equal(copied.phase, 'offline');
});

test('a late capability read on a different pairing cannot start an update', async () => {
  let respond;
  const { context } = view({ api(route, body) {
    assert.equal(body, undefined);
    return new Promise(resolve => { respond = resolve; });
  } });
  const pending = context.updateConnector('0.2.15');
  context.token = 'other-pairing';
  respond({ phase: 'idle' });
  await pending;
  assert.equal(context.updater, 'unknown');
});

test('migration instructions clear only after authenticating a compatible connector at the requested version', async () => {
  for (const version of ['0.2.13', '0.2.14', '0.2.15']) {
    const panel = reconnectingPanel(noNewEvents,
      () => ({ ...liveCapabilities(), version }));
    panel.context.migrationTarget = '0.2.14';
    panel.context.migrationHint = '请打开更新助手';
    panel.ws.message({ type: 'ready' });
    await settled();
    assert.equal(panel.context.migrationHint, version === '0.2.13' ? '请打开更新助手' : '');
    assert.equal(panel.context.migrationTarget, version === '0.2.13' ? '0.2.14' : '');
  }
});

test('an idle receipt preserves a rejected update until the paired socket verifies the requested version', async () => {
  for (const [version, protocol, repaired] of [['0.2.14', 4, false], ['0.2.15', 3, false], ['0.2.15', 4, true], ['0.2.16', 4, true]]) {
    const { context, ws } = reconnectingPanel(noNewEvents,
      () => ({ ...liveCapabilities(), version, canvas: { protocol } }));
    const read = context.api;
    let posts = 0;
    context.api = (route, body, signal) => {
      if (!body) return read(route, body, signal);
      assert.equal(route, '/connector-update');
      assert.equal(body.version, '0.2.15');
      posts++;
      throw Object.assign(Error('installation record requires repair'), { status: 409, issue: 'repair' });
    };
    await context.updateConnector('0.2.15');
    await settled();
    context.copyRepairInstruction = async () => {};
    await context.copyUpdateHelp('repair');
    await context.readConnectorUpdate();
    assert.equal(context.connectorUpdate.phase, 'idle');
    assert.equal(context.actionIssue, 'repair');
    assert.equal(context.repairFor.version, '0.2.15');
    assert.equal(context.copyMessage, context.copiedUpdateHelp);
    ws.message({ type: 'ready' });
    await settled();
    assert.equal(context.actionIssue, repaired ? '' : 'repair');
    assert.equal(context.copyMessage, repaired ? '' : context.copiedUpdateHelp);
    assert.equal(posts, 1);
  }
});

test('repairing a failed helper clears the hint only for its pairing and target', async () => {
  for (const [pairing, version, cleared] of [['local', '0.2.15', true], ['local', '0.2.13', false], ['other', '0.2.15', false]]) {
    const { context, ws } = reconnectingPanel(noNewEvents,
      () => ({ ...liveCapabilities(), version }));
    context.downloadMigrationHelper = async () => { throw Error('download failed'); };
    await context.useMigrationHelper('0.2.15');
    assert.equal(context.helperFailed, true);
    context.token = pairing;
    context.connectEvents();
    context.socket.message({ type: 'ready' });
    await settled();
    assert.equal(context.helperFailed, !cleared);
    assert.equal(!!context.migrationHint, !cleared);
    assert.equal(context.actionIssue, cleared ? '' : 'repair');
    assert.notEqual(ws, context.socket);
  }
});

test('a verified local repair preserves a copy confirmation for a different update target', async () => {
  const { context, ws } = reconnectingPanel(noNewEvents);
  context.copyRepairInstruction = async () => {};
  context.setLocalIssue('repair', '0.2.15');
  await context.copyUpdateHelp('repair');
  context.setLocalIssue('repair', '0.2.14');
  ws.message({ type: 'ready' });
  await settled();
  assert.equal(context.actionIssue, '');
  assert.equal(context.copyMessage, context.copiedUpdateHelp);
});

test('copy can be repeated, including after a clipboard failure, without launching another app', async () => {
  const writes = [], toasts = [], opened = [];
  const {context} = view({
    toast: text => toasts.push(text),
    openUpdateDestination: async key => opened.push(key),
    copyRepairInstruction: async info => {
      writes.push(info);
      if (writes.length === 3) throw Error('denied');
    },
  });
  for (let i = 0; i < 4; i++) {
    await context.recoverUpdate('copy','repair');
    if (i === 2) assert.match(context.copyMessage, /剪贴板/);
    else assert.equal(context.copyMessage, context.copiedUpdateHelp);
  }
  assert.deepEqual(opened, []);
  assert.equal(writes.length, 4);
  assert.deepEqual(writes[1], writes[0]);
  assert.deepEqual(toasts, ['已重新复制修复指令']);
});

test('reconnecting during a repeated copy clears the offline acknowledgment', async () => {
  const { context, ws } = reconnectingPanel(noNewEvents);
  context.linkIssue = 'connector';
  context.releases = {};
  context.copyRepairInstruction = async () => {};
  await context.recoverUpdate('copy','repair');
  let finish;
  context.copyRepairInstruction = () => new Promise(resolve => { finish = resolve; });
  const copying = context.recoverUpdate('copy', 'repair');
  assert.equal(context.copyMessage, context.copiedUpdateHelp);
  context.linkIssue = '';
  ws.message({ type: 'ready' });
  await settled();
  assert.equal(context.connected, true);
  finish();
  await copying;
  assert.equal(context.copyMessage, '');
});

test('a typed status read failure exposes the remedy without installing, and a healthy read clears it', async () => {
  let healthy = false;
  const { context } = view({ async api(route, body) {
    assert.equal(route, '/connector-update');
    assert.equal(body, undefined);
    if (healthy) return { phase: 'idle', updateProtocol: 2 };
    throw Object.assign(Error('cannot read receipt'), { status: 409, issue: 'disk_full', missingBytes: 4096 });
  } });
  await context.updateConnector('0.2.15');
  assert.equal(context.actionIssue, 'disk_full');
  assert.equal(context.repairFor.missingBytes, 4096);
  assert.equal(context.repairFor.version, undefined);
  healthy = true;
  await context.readConnectorUpdate();
  assert.equal(context.actionIssue, '');
});

test('a reconnected incompatible connector cannot receive canvas calls or submit new design work', async () => {
  let respond;
  const panel = reconnectingPanel(() => assert.fail('business requests require compatibility'),
    () => new Promise(resolve => { respond = resolve; }));
  panel.ws.message({ type: 'ready' });
  panel.ws.message({ type: 'canvas_call' });
  assert.equal(panel.context.connected, false);
  assert.equal(panel.native.length, 0);
  respond({ ...liveCapabilities(), version: '0.2.13', canvas: { protocol: 2 } });
  await settled();
  assert.equal(panel.context.view, 'settings');
  assert.equal(panel.context.connection, 'incompatible');
  assert.equal(panel.context.installed.connector, '0.2.13');
  assert.equal(panel.context.synchronized, false);
  assert.equal(panel.native.length, 0);
});

test('skill readiness follows the selected package and each skill independently', () => {
  const { context } = view();
  const ready = { name: 'a', available: true, verified: true };
  const pending = { name: 'b', available: false, verified: true, reason: '豆包还未加载此技能。' };
  const team = { status: 'partial', packages: [{ version: '0.2.3', skills: [ready, pending] }] };
  const skills = context.teamSkills(team);
  assert.deepEqual(skills, [ready, pending]);
  assert.equal(context.skillReady(ready, team.status), true);
  assert.equal(context.skillReady(pending, team.status), false);
  assert.equal(context.skillReady({ ...pending, available: true }, 'ready'), true);
  assert.equal(context.teamSkills({ ...team, status: 'ambiguous' }).length, 0);
  assert.equal(context.skillReady(ready, 'version_mismatch'), false);
});

const exampleTeamConfig = { skillPackage: 'example-team', installUrl: 'https://example.invalid/install' };
const exampleSkill = { name: 'example-skill', available: true, verified: true, packageHash: 'example-digest' };
const teamCapabilities = (status, skills = []) => ({
  ...liveCapabilities(),
  teamSkillProtocol: 1,
  team: { status, packages: skills.length ? [{ version: '0.2.3', skills }] : [] },
});

test('the panel hides outdated team skills until a refresh meets the minimum skill version', () => {
  const { context: panel } = view({ teamConfig: { ...exampleTeamConfig, minimumSkillVersion: '0.3.10' } });
  for (const status of ['ready', 'partial']) {
    for (const version of ['0.3.9', undefined, '0.03.12', '0.3.10', '0.4.0']) {
      const caps = teamCapabilities(status, [exampleSkill]);
      caps.team.packages[0].version = version;
      panel.validateCapabilities(caps);
      const team = panel.capabilities.team;
      if (version === '0.3.10' || version === '0.4.0') {
        assert.equal(panel.teamSkills(team)[0].name, exampleSkill.name);
        assert.equal(panel.teamGuidance(team), '');
      } else {
        assert.equal(panel.teamSkills(team).length, 0);
        assert.match(panel.teamGuidance(team), /0\.3\.10/);
        assert.equal(panel.connected, true);
      }
    }
  }
});

test('the panel negotiates team scope without sending it to unsupported connectors', async () => {
  const calls = [];
  let legacy = true;
  const { context: panel } = view({
    teamConfig: exampleTeamConfig,
    async api(route, body, signal, scoped) {
      assert.equal(route, '/capabilities');
      calls.push(scoped);
      return legacy ? liveCapabilities() : teamCapabilities(scoped ? 'ready' : 'unconfigured', scoped ? [exampleSkill] : []);
    },
  });
  await panel.readCapabilities(() => true, true);
  assert.deepEqual(calls.splice(0), [false]);
  legacy = false;
  assert.equal((await panel.readCapabilities(() => true, true)).team.status, 'ready');
  assert.deepEqual(calls.splice(0), [false, true]);
  await panel.readCapabilities(() => false, true);
  assert.deepEqual(calls.splice(0), [false]);
  panel.teamConfig = null;
  await panel.readCapabilities(() => true, true);
  assert.deepEqual(calls, [false]);
});

test('nearby return events reload the native catalog once for newly installed team commands', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [];
  const { context: panel } = view({
    teamConfig: exampleTeamConfig, minimized: false,
    capabilities: teamCapabilities('missing'),
    async api(route, body, signal, scoped) {
      calls.push({ route, scoped });
      if (route === '/capabilities') return teamCapabilities('unavailable', [{ ...exampleSkill, available: false }]);
      assert.equal(route, '/refresh');
      return teamCapabilities('ready', [exampleSkill]);
    },
  });
  panel.refreshTeamOnReturn();
  t.mock.timers.tick(20);
  panel.refreshTeamOnReturn();
  t.mock.timers.tick(49);
  assert.equal(calls.length, 0, 'the most recent return event resets the timer');
  t.mock.timers.tick(1);
  await settled();
  assert.deepEqual(calls, [{ route: '/capabilities', scoped: true }, { route: '/refresh', scoped: true }]);
  assert.equal(panel.capabilities.team.status, 'ready');
  assert.equal(panel.refreshing, false);
  panel.refreshTeamOnReturn();
  t.mock.timers.tick(100);
  await settled();
  assert.equal(calls.length, 2, 'focus on a healthy team does not reread the catalog');
  panel.teamInstallPending = true;
  panel.refreshTeamOnReturn();
  t.mock.timers.tick(50);
  await settled();
  assert.equal(calls.length, 4, 'a requested installation permits a focus refresh');
  assert.equal(panel.teamInstallPending, false);
});

test('returning after enabling an empty enterprise catalog refreshes the native session', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const empty = teamCapabilities('unavailable');
  Object.assign(empty.team, {nativeUpdates:true,issue:'disabled'});
  const { context: panel } = view({
    teamConfig: exampleTeamConfig, minimized: false, capabilities: empty,
    async api(route) {
      if (route === '/capabilities') return empty;
      assert.equal(route, '/refresh');
      return teamCapabilities('ready', [exampleSkill]);
    },
  });
  panel.refreshTeamOnReturn();
  t.mock.timers.tick(50);
  await settled();
  assert.equal(panel.capabilities.team.status,'ready');
  assert.equal(panel.capabilities.team.packages[0].skills[0].name, exampleSkill.name);
});

function nativeTeam(status, issue) {
  const caps = teamCapabilities(status, status === 'ready' ? [exampleSkill] : []);
  Object.assign(caps.team, {nativeUpdates: true, issue});
  return caps;
}

function installingPanel(api) {
  return view({ teamConfig: exampleTeamConfig, minimized: false, capabilities: nativeTeam('missing'), api }).context;
}

test('a late enterprise install appears after refresh even if settings read the catalog in between', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const calls = [], notices = [];
  let installed = false;
  const panel = installingPanel(async (route, body, signal, scoped) => {
    if (route === '/chats') return [];
    assert.equal(scoped, true);
    calls.push(route);
    return installed ? nativeTeam('ready') : nativeTeam('missing');
  });
  panel.toast = message => notices.push(message);
  await panel.refreshFrom('技能列表');
  await panel.syncInstalled(); // opening settings must not cancel the delayed checks
  for (let second = 1; second <= 35; second++) {
    if (second === 18) installed = true;
    t.mock.timers.tick(1000);
    await settled();
  }
  assert.equal(panel.capabilities.team.status, 'ready');
  assert.equal(calls.filter(route => route === '/refresh').length, 1);
  assert.ok(calls.every(route => route === '/refresh' || route === '/capabilities'));
  assert.ok(!notices.includes('技能列表已刷新'));
  const reads = calls.length;
  t.mock.timers.tick(60000);
  await settled();
  assert.equal(calls.length, reads);
});

test('background install checks stop on a source conflict or a new connection and are bounded when missing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const scenario of ['source_conflict', 'reconnect', 'missing']) {
    let reads = 0;
    const panel = installingPanel(async route => {
      if (route === '/refresh') return nativeTeam('unavailable', 'syncing');
      assert.equal(route, '/capabilities');
      reads++;
      return scenario === 'source_conflict' ? nativeTeam('unavailable', scenario) : nativeTeam('missing');
    });
    await panel.refreshConnection(true);
    if (scenario === 'reconnect') panel.closeSocket();
    for (let second = 0; second < 65; second++) {
      t.mock.timers.tick(1000);
      await settled();
    }
    if (scenario === 'missing') assert.ok(reads > 1 && reads <= 8);
    else assert.equal(reads, scenario === 'reconnect' ? 0 : 1);
    assert.equal(panel.nativeSettleTimer, undefined);
  }
});

test('a second refresh supersedes an in-flight install check, and hiding the panel stops further reads', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let finish, reads = 0;
  const panel = installingPanel(async route => {
    if (route === '/refresh') return nativeTeam('missing');
    reads++;
    if (reads === 1) return new Promise(resolve => { finish = resolve; });
    return nativeTeam('unavailable', 'syncing');
  });
  await panel.refreshConnection(true);
  t.mock.timers.tick(2000);
  await settled();
  await panel.refreshConnection(true);
  finish(nativeTeam('ready'));
  await settled();
  assert.equal(panel.capabilities.team.status, 'missing');
  t.mock.timers.tick(2000);
  await settled();
  assert.equal(panel.capabilities.team.issue, 'syncing');
  panel.document.hidden = true;
  t.mock.timers.tick(10000);
  await settled();
  assert.equal(panel.nativeSettleTimer, undefined);
  assert.equal(reads, 2);
});

test('unusable team states have actionable guidance without exposing connector diagnostics', () => {
  const { context: panel } = view();
  assert.match(panel.teamGuidance({ status: 'ambiguous' }), /只保留一个团队插件版本/);
  assert.match(panel.teamGuidance({ status: 'incompatible' }), /更新团队插件/);
  assert.match(panel.teamGuidance({ status: 'version_mismatch' }), /新建对话/);
  assert.match(panel.teamGuidance({ status: 'unavailable' }), /启用团队插件/);
  assert.equal(panel.teamGuidance({ status: 'unavailable', issue: 'account_unavailable', message: 'private fixture' }),
    '暂时无法确认豆包账号。请确认已登录豆包工作，再点「刷新」。');
  assert.match(panel.teamGuidance({ status: 'missing' }), /启用团队插件.*全部技能.*同步/);
  for (const [issue, action] of [['permission',/管理员/],['syncing',/正在同步/],['disabled',/启用/],
      ['local_access',/读取权限/],['source_conflict',/来源/]]) {
    assert.match(panel.teamGuidance({status:'unavailable', issue, message:'private fixture'}),action);
  }
  for (const status of ['ready', 'unconfigured']) assert.equal(panel.teamGuidance({ status }), '');
  panel.teamConfig = exampleTeamConfig;
  panel.connection = 'reconnecting';
  assert.match(panel.teamGuidance(undefined), /重连后会自动加载/);
});

test('a confirmed account switch discards visible and cached state and ignores older reads', async () => {
  const previous = Promise.withResolvers();
  let closed = false, failure;
  const { context: panel } = view({
    teamConfig: exampleTeamConfig, capabilities: teamCapabilities('ready', [exampleSkill]),
    chats: [row('A', 1, 'running')], selection: { pageId: 'previous' },
    fileIndex: { chatId: 'A' },
    socket: { close: () => { closed = true; } },
    fail: error => { failure = error.message; },
    async api(route) {
      if (route === '/chats/B') return previous.promise;
      throw Object.assign(Error('账号已切换'), { issue: 'account_changed' });
    },
  });
  panel.draft.skill = exampleSkill.name;
  session.rememberEvents(panel.sessions, panel.chats, 'A', [user]);
  const opening = panel.openChat('B');
  await panel.syncInstalled();
  previous.resolve({ state: 'done', events: [user, started] });
  assert.equal(await opening, false);
  assert.equal(failure, '账号已切换');
  assert.equal(panel.capabilities, null);
  assert.equal(panel.connected, false);
  assert.equal(closed, true);
  assert.equal(panel.chats.length, 0);
  assert.equal(panel.events.length, 0);
  assert.equal(panel.selection, null);
  assert.equal(panel.fileIndex, undefined);
  assert.equal(panel.chatId, '');
  assert.equal(Object.keys(panel.sessions).length, 0);
});

test('initial organization pairing verifies the account before fetching any chat history', async () => {
  const calls = [];
  let failure;
  const { context: panel } = view({
    teamConfig: exampleTeamConfig, connection: 'offline', chatId: 'previous-chat',
    fail: error => { failure = error.message; },
    async api(route, body, signal, scoped) {
      calls.push({ route, scoped });
      assert.equal(route, '/capabilities');
      if (!scoped) return teamCapabilities('unconfigured');
      throw Object.assign(Error('账号已切换'), { issue: 'account_changed' });
    },
    refreshHistory: () => assert.fail('previous account history must not be fetched'),
  });
  await panel.connect();
  assert.deepEqual(calls, [{ route: '/capabilities', scoped: false }, { route: '/capabilities', scoped: true }]);
  assert.equal(failure, '账号已切换');
  assert.equal(panel.connection, 'offline');
  assert.equal(panel.chatId, '');
});

test('an older focus read cannot restore a missing team over the newly installed catalog', async () => {
  const complete = [];
  const { context: panel } = view({
    teamConfig: exampleTeamConfig, capabilities: teamCapabilities('missing'),
    api: () => new Promise(resolve => complete.push(resolve)),
  });
  const older = panel.syncInstalled(true), newer = panel.syncInstalled(true);
  complete[1](teamCapabilities('ready', [exampleSkill]));
  await newer;
  complete[0](teamCapabilities('missing'));
  await older;
  assert.equal(panel.capabilities.team.status, 'ready');
});

test('the result of an automatic catalog refresh cannot overwrite the next connection', async () => {
  let finish;
  const { context: panel } = view({
    teamConfig: exampleTeamConfig, capabilities: teamCapabilities('unavailable', [{ ...exampleSkill, available: false }]),
    api: () => new Promise(resolve => { finish = resolve; }),
  });
  const refresh = panel.refreshConnection(true);
  panel.socketGeneration++;
  panel.validateCapabilities(teamCapabilities('ready', [exampleSkill]));
  finish(teamCapabilities('missing'));
  await refresh;
  assert.equal(panel.capabilities.team.status, 'ready');
  assert.equal(panel.refreshing, false);
});

test('collapse leaves the native message relay live and expansion opens the same pending approval', async () => {
  const source = {}, origin = 'https://www.figma.com';
  const actions = [];
  const { context } = view({
    nativeSender: { source, origin }, minimized: false, resizingPanel: false, popover: 'selection',
    socket: { readyState: 1, send: data => actions.push(JSON.parse(data)) }, WebSocket: { OPEN: 1 },
    sendNative: message => actions.push(message), tick: async () => {},
    restoreButton: { focus: () => actions.push('focus-restore') },
    minimizeButton: { focus: () => actions.push('focus-minimize') },
    scrollToLatest: async () => actions.push('scroll'),
    api: async (route, body) => actions.push({ route, body }),
  });

  context.togglePanel();
  assert.equal(actions.at(-1).type, 'set-panel-minimized');
  assert.equal(actions.at(-1).minimized, true);
  await context.applyPanelState(true);
  assert.equal(actions.at(-1), 'focus-restore');
  context.native({ source, origin, data: { pluginMessage: { type: 'canvas_result', callId: 'write-a' } } });
  assert.equal(actions.at(-1).callId, 'write-a');
  context.togglePanel();
  assert.equal(actions.at(-1).minimized, false);
  session.rememberEvents(context.sessions, [], 'A', [user, started, event(3, 'permission')]);
  context.draft.readTop = 0;
  await context.applyPanelState(false);
  assert.deepEqual(actions.slice(-2), ['scroll', 'focus-minimize']);
  await context.permission('permission-a', 'allow-a');
  assert.equal(actions.at(-1).route, '/chats/A/permission');
  assert.equal(actions.at(-1).body.id, 'permission-a');
});

const nativeCode = compile(fs.readFileSync(new URL('../src/doubao-code.ts', import.meta.url), 'utf8'));

function nativeHost(executeOperations, fileKey = 'file-a', stored = new Map()) {
  const calls = [], sent = [];
  const page = { type: 'PAGE', id: '1:1', selection: [{ id: '1:3' }] };
  const node = { type: 'FRAME', id: '2:1', parent: page };
  let position = { x: 40, y: 120 };
  const viewport = {
    bounds: { x: 100, y: 200, width: 600 },
    zoom: 2,
    scrollAndZoomIntoView: nodes => calls.push(['zoom', ...nodes]),
  };
  const figma = {
    fileKey, viewport, currentPage: page,
    showUI: () => calls.push(['show']), on: () => {},
    setCurrentPageAsync: async page => calls.push(['page', page]),
    getNodeByIdAsync: async id => id === node.id ? node : null,
    clientStorage: {
      getAsync: async key => stored.get(key),
      setAsync: async (key, value) => stored.set(key, value),
      deleteAsync: async key => stored.delete(key),
    },
    ui: {
      postMessage: message => sent.push(message),
      resize: (width, height) => calls.push(['resize', width, height]),
      getPosition: () => ({
        windowSpace: position,
        canvasSpace: {
          x: viewport.bounds.x + position.x / viewport.zoom,
          y: viewport.bounds.y + position.y / viewport.zoom,
        },
      }),
      reposition: (x, y) => {
        calls.push(['reposition', x, y]);
        position = { x: (x - viewport.bounds.x) * viewport.zoom, y: (y - viewport.bounds.y) * viewport.zoom };
      },
    },
  };
  nativeCode.runInNewContext({
    figma, __html__: '', exports: {}, setTimeout, clearTimeout, Uint8Array,
    require: name => name === './doubao-operations' ? { executeOperations } : { CANVAS_PROTOCOL: 1 },
  });
  return { figma, calls, sent, node };
}

test('native collapse docks the existing panel and restores its position without touching the canvas', async () => {
  const { figma, calls, sent } = nativeHost();
  const selection = figma.currentPage.selection;
  await figma.ui.onmessage({ type: 'set-panel-minimized', minimized: true });
  assert.equal(sent.at(-1).minimized, true);
  assert.deepEqual(calls, [['show'], ['resize', 200, 38], ['reposition', 594, 206]]);
  figma.viewport.bounds.x = 400;
  figma.viewport.zoom = 1;
  await figma.ui.onmessage({ type: 'set-panel-minimized', minimized: false });
  assert.equal(sent.at(-1).minimized, false);
  assert.deepEqual(calls.slice(3), [['resize', 400, 680], ['reposition', 440, 320]]);
  assert.equal(figma.currentPage.selection, selection);
});

test('node navigation distinguishes a different file and a deleted target', async () => {
  const { figma, calls, sent, node } = nativeHost();
  const links = [];
  figma.openExternal = url => links.push(url);
  await figma.ui.onmessage({ type: 'open-node', fileKey: 'other-file', nodeId: node.id });
  assert.deepEqual(links, ['https://www.figma.com/design/other-file?node-id=2%3A1']);
  await figma.ui.onmessage({ type: 'open-node', fileKey: '../invalid', nodeId: node.id });
  assert.equal(sent.at(-1).type, 'error');
  assert.equal(links.length, 1);
  await figma.ui.onmessage({ type: 'open-node', fileKey: figma.fileKey, nodeId: 'deleted' });
  assert.match(sent.at(-1).error, /已删除/);
  assert.deepEqual(calls, [['show']]);
  await figma.ui.onmessage({ type: 'open-node', fileKey: figma.fileKey, nodeId: node.id });
  assert.equal(figma.currentPage.selection[0], node);
  assert.deepEqual(calls.slice(1).map(call => call[0]), ['page', 'zoom']);
});

test('placing an image is idempotent per file, chat and digest, including after navigation or a lost receipt', async () => {
  const { figma, sent, calls } = nativeHost();
  const page = figma.currentPage;
  const nodes = new Map();
  figma.viewport.center = { x: 800, y: 400 };
  figma.getNodeByIdAsync = async id => nodes.get(id);
  figma.setCurrentPageAsync = async target => { figma.currentPage = target; };
  figma.createImage = () => ({ hash: 'hash', getSizeAsync: async () => ({ width: 200, height: 100 }) });
  figma.createRectangle = () => {
    const id = '1:' + (nodes.size + 1);
    const node = { id, type: 'RECTANGLE', parent: figma.currentPage, resize(width, height) { Object.assign(this, { width, height }); } };
    nodes.set(id, node);
    return node;
  };
  const request = {
    type: 'place-image', action: 'place', fileKey: figma.fileKey, requestId: 'a'.repeat(36),
    chatId: 'b'.repeat(36), assetId: 'c'.repeat(64), name: 'preview.png', bytes: new Uint8Array([1, 2, 3]),
  };
  const send = async fields => {
    await figma.ui.onmessage({ ...request, ...fields });
    return sent.at(-1);
  };
  assert.equal((await send({ action: 'lookup' })).existing, false);
  assert.equal(nodes.size, 0);
  await Promise.all([send({}), send({})]);
  assert.deepEqual(sent.slice(-2).map(response => response.existing), [false, true]);
  const original = nodes.get('1:1');
  assert.equal(nodes.size, 1);
  assert.equal(original.fills[0].imageHash, 'hash');
  assert.deepEqual([original.x, original.y, original.width, original.height], [700, 350, 200, 100]);
  figma.currentPage = { id: '2:1', type: 'PAGE' };
  assert.equal((await send({ action: 'locate', bytes: undefined })).existing, true);
  assert.equal(figma.currentPage, page);
  assert.equal(page.selection[0], original);
  assert.equal(calls.at(-1)[1], original);
  original.removed = true;
  assert.equal((await send({ action: 'locate', bytes: undefined })).missing, true);
  assert.equal(nodes.size, 1);
  assert.equal((await send({})).existing, false);
  assert.equal((await send({ assetId: 'd'.repeat(64) })).existing, false);
  assert.equal((await send({ chatId: 'a'.repeat(36) })).existing, false);
  assert.equal(nodes.size, 4);
  assert.match((await send({ fileKey: 'other' })).error, /目标文件/);
  figma.createRectangle = () => { throw Error('read only'); };
  assert.match((await send({ assetId: 'e'.repeat(64) })).error, /画布权限/);
  assert.equal((await send({ assetId: 'e'.repeat(64), action: 'lookup' })).existing, false);
  assert.equal(nodes.size, 4);
});

test('a compact native receipt preserves its named deliverables for retries', async () => {
  const deliverables = [{ fileKey: 'file-a', nodeId: '2:1', name: '交付实例' }];
  let executions = 0;
  const { figma, sent } = nativeHost(async () => {
    executions++;
    return { fileKey: 'file-a', pageId: '1:1', deliverables, results: [{ id: 'op', nodeId: '2:1', text: 'x'.repeat(9000) }] };
  });
  const call = {
    type: 'canvas_call', operationKey: 'user/chat/turn/call', callId: 'call',
    binding: { chatId: 'chat', requestId: 'turn' }, expiresAt: Date.now() + 5000, digest: 'digest', operations: [],
  };
  await figma.ui.onmessage(call);
  await figma.ui.onmessage(call);
  assert.equal(executions, 1);
  assert.equal(sent.at(-1).result.requiresReadback, true);
  assert.deepEqual(sent.at(-1).result.deliverables, deliverables);
});

function knowledgeCapabilities(checkedAt) {
  return { ...teamCapabilities('ready', [exampleSkill]), teamUpdateProtocol: 1, teamUpdate: { phase: 'idle', checkedAt } };
}

test('a late knowledge check cannot change the newly paired panel', async () => {
  let resolve;
  const { context } = view({
    teamConfig: exampleTeamConfig, capabilities: knowledgeCapabilities(),
    api: () => new Promise(done => { resolve = done; }),
  });
  const pending=context.syncKnowledge('check');
  context.token='other'; context.capabilities={teamUpdate:{phase:'idle',installedVersion:'2.0.0'}};
  resolve({phase:'done',installedVersion:'1.0.0'});
  await pending;
  assert.equal(context.capabilities.teamUpdate.installedVersion,'2.0.0');
});

test('background status reads and manual knowledge checks never request installation or login', async () => {
  const calls = [];
  const { context } = view({
    teamConfig: exampleTeamConfig, capabilities: knowledgeCapabilities(Date.now()),
    api: async (route, body) => { calls.push({ route, body }); return { latestVersion:'1.0.0' }; },
  });
  await context.syncKnowledge('check');
  assert.equal(calls.length, 0);
  await context.syncKnowledge('status');
  await context.syncKnowledge('refresh');
  assert.deepEqual(calls.map(c => c.route), ['/team-plugin/update', '/team-plugin/check']);
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(Object.keys(calls[1].body), []);
});

test('knowledge install requires permission and sends only the chosen version with team scope', async t => {
  for (const [name, result, shouldInstall] of [
    ['allowed', { latestVersion: '1.0.0' }, true],
    ['denied with a cached version', { latestVersion: '1.0.0', checkIssue: 'permission' }, false],
    ['missing version', {}, false],
  ]) await t.test(name, async () => {
    const calls = [];
    const { context } = view({
      teamConfig: exampleTeamConfig, capabilities: knowledgeCapabilities(),
      async api(route, body, signal, scoped) {
        calls.push({ route, body: { ...body }, scoped });
        if (route === '/team-plugin/check') return result;
        return { phase: 'downloading' };
      },
    });
    await context.syncKnowledge('install');
    const check = { route: '/team-plugin/check', body: { login: true }, scoped: true };
    const update = { route: '/team-plugin/update', body: { version: '1.0.0', login: true }, scoped: true };
    assert.deepEqual(calls, shouldInstall ? [check, update] : [check]);
  });
});

test('first verified connection checks knowledge immediately without waiting for the interval', async () => {
  const panel = reconnectingPanel(noNewEvents, knowledgeCapabilities);
  const original=panel.context.api, calls=[];
  panel.context.teamConfig = exampleTeamConfig;
  panel.context.api=(route,body,signal,scoped)=>{
    if(route==='/team-plugin/check'){calls.push({body,scoped});return {phase:'idle',latestVersion:'1.0.0'};}
    return original(route,body,signal,scoped);
  };
  panel.ws.message({type:'ready'});
  await settled();
  assert.equal(calls.length,1);assert.equal(calls[0].scoped,true);assert.deepEqual(Object.keys(calls[0].body),[]);
});

test('favorites survive a host restart independently of connection changes', async () => {
  const { figma, sent } = nativeHost();
  figma.currentPage.selection = [];
  await figma.ui.onmessage({ type: 'save-favorites', names: ['poster', 'avatar'] });
  await figma.ui.onmessage({ type: 'save-config', token: '', chatId: '' });
  await figma.ui.onmessage({ type: 'init', requestId: 'reload' });
  assert.equal(sent.at(-1).type, 'init');
  assert.deepEqual([...sent.at(-1).favorites], ['poster', 'avatar']);
  await figma.ui.onmessage({ type: 'save-favorites', names: [] });
  await figma.ui.onmessage({ type: 'init', requestId: 'reload2' });
  assert.equal(sent.at(-1).favorites.length, 0);
});

test('native storage resumes pending setup and removes its verifier after automatic connection', async () => {
  const { figma, sent } = nativeHost();
  figma.currentPage.selection = [];
  const setup = { verifier: 'a'.repeat(64), expiresAt: Date.now() + 60000 };
  await figma.ui.onmessage({ type: 'save-config', token: '', setup });
  await figma.ui.onmessage({ type: 'init', requestId: 'waiting' });
  assert.equal(sent.at(-1).config.setup.verifier, setup.verifier);
  assert.equal(sent.at(-1).config.setup.expiresAt, setup.expiresAt);
  const token = 'b'.repeat(64);
  await figma.ui.onmessage({ type: 'save-config', token });
  await figma.ui.onmessage({ type: 'init', requestId: 'connected' });
  assert.equal(sent.at(-1).config.token, token);
  assert.equal(sent.at(-1).config.setup, undefined);
});


test('copying starts automatic setup without a second user action', async t => {
  const pending = { verifier: 'a'.repeat(64), expiresAt: Date.now() + 60000 };
  const grants = [], saved = [];
  const { context } = view({
    token: '',
    claimSetup: async () => 'b'.repeat(64), sendNative: data => saved.push(data),
  });
  context.pair = async value => grants.push(value);
  context.saveSetup(pending);
  assert.deepEqual(saved.at(-1).setup, pending);
  t.after(context.watchSetup());
  await settled();
  assert.deepEqual(grants, ['b'.repeat(64)]);
  assert.equal(context.setup, undefined);
});

test('a slow install keeps polling without prompting another installation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let grant, paired;
  const { context } = view({
    connection:'unpaired', setup: { verifier:'a'.repeat(64), expiresAt:Date.now()+1800000 }, token:'',
    claimSetup:async()=>grant,
  });
  context.pair = async value => { paired = value; };
  t.after(context.watchSetup());
  await settled();
  t.mock.timers.tick(60000);
  await settled();
  assert.equal(context.setup.verifier,'a'.repeat(64));
  assert.equal(context.token,'');
  assert.equal(context.error,'');
  assert.equal(context.miniState,'idle');
  grant='b'.repeat(64);
  t.mock.timers.tick(2000);
  await settled();
  assert.equal(paired,grant);
});

test('returning after a missed QR checks the original request immediately and only once', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const setup = createSetup(), grants = [];
  let calls = 0, approve;
  const { context } = view({
    Date, setup, token: '',
    claimSetup: async (_, pending) => {
      assert.deepEqual(pending, setup);
      if (++calls === 3) return new Promise(resolve => { approve = resolve; });
    },
  });
  context.pair = async value => grants.push(value);
  t.after(context.watchSetup());
  await settled();
  context.document.hidden = true;
  t.mock.timers.tick(45 * 60_000);
  await settled();
  assert.deepEqual(context.setup, setup, 'the panel must keep waiting for the renewed login');
  assert.equal(calls, 2);
  context.document.hidden = false;
  context.document.dispatchEvent(new Event('visibilitychange'));
  context.window.dispatchEvent(new Event('focus'));
  assert.equal(calls, 3);
  approve('b'.repeat(64));
  await settled();
  assert.deepEqual(grants, ['b'.repeat(64)]);
  assert.equal(context.setup, undefined);
});

test('a delayed setup check cannot connect a replacement request', async t => {
  let resolve;
  const { context } = view({
    setup: { verifier: 'a'.repeat(64), expiresAt: Date.now() + 60000 }, token: '',
    claimSetup: () => new Promise(done => { resolve = done; }),
  });
  context.pair = () => assert.fail('stale authorization');
  t.after(context.watchSetup());
  context.setup = { verifier: 'b'.repeat(64) };
  resolve('c'.repeat(64));
  await settled();
  assert.equal(context.setup.verifier, 'b'.repeat(64));
});

test('expired requests stop polling and a fresh copy clears the timeout', async t => {
  const { context } = view({
    setup: { verifier: 'a'.repeat(64), expiresAt: 1 }, token: '',
    claimSetup: () => assert.fail('expired request'), sendNative() {},
  });
  t.after(context.watchSetup());
  assert.equal(context.setup, undefined);
  assert.equal(context.setupExpired, true);
  context.saveSetup({ verifier: 'b'.repeat(64), expiresAt: Date.now() + 60000 });
  assert.equal(context.setupExpired, false);
});

test('the ready scene only hands off to chat while still synchronized', () => {
  const shown = [];
  let finish, reduced = false;
  const { context } = view({
    view: 'setup', synchronization: 'syncing', minimized: false, matchMedia: () => ({ matches: reduced }),
    document: { startViewTransition: fn => { shown.push('transition'); fn(); } },
    setTimeout: fn => { finish = fn; }, showView: target => shown.push(target),
  });
  context.finishSetup();
  assert.equal(finish, undefined);
  context.synchronization = 'synced';
  context.finishSetup();
  context.synchronization = 'syncing';
  finish();
  assert.deepEqual(shown, []);
  context.synchronization = 'synced';
  context.finishSetup();
  finish();
  assert.deepEqual(shown, ['transition', 'chat']);
  reduced = true;
  shown.length = 0;
  context.finishSetup();
  finish();
  assert.deepEqual(shown, ['chat']);
});

test('enterprise panels refuse managed copies and reload a healthy native catalog on return', async t => {
  t.mock.timers.enable({ apis:['setTimeout'] });
  const released = version => {
    const caps = teamCapabilities('ready', [exampleSkill]);
    caps.team.nativeUpdates = true;
    Object.assign(caps.team.packages[0], { version, source:'native' });
    return caps;
  };
  const { context:panel } = view({
    teamConfig: { skillPackage: exampleTeamConfig.skillPackage, enterpriseOnly:true }, minimized:false,
    api: async route => { assert.equal(route,'/capabilities'); return released('0.3.5'); },
  });
  panel.validateCapabilities({ ...teamCapabilities('ready', [exampleSkill]), teamUpdateProtocol:1 });
  assert.equal(panel.capabilities.team.status,'missing');
  assert.equal(panel.capabilities.teamUpdateProtocol,undefined);
  panel.validateCapabilities(released('0.3.4'));
  panel.refreshTeamOnReturn();
  t.mock.timers.tick(50);
  await settled();
  assert.equal(panel.capabilities.team.packages[0].version,'0.3.5');
});

test('the paired panel syncs policy on negotiation, keeps chat available on conflict and directs legacy users to update', async () => {
  const calls = [];
  const teamConfig = { enterpriseOnly: true, skillPackage: 'demo', native: { name: 'demo' } };
  const caps = { ...teamCapabilities('ready', [exampleSkill]), teamConfigProtocol: 1 };
  const { context } = view({ teamConfig, connection: 'connecting', api: async (route, body, signal, scoped) => {
    calls.push([route, scoped]);
    if (route === '/capabilities') return caps;
    assert.equal(body, teamConfig);
    throw Object.assign(Error(), { status: 409 });
  } });
  context.validateCapabilities(await context.readCapabilities(() => true, true));
  assert.deepEqual(calls, [['/capabilities', false], ['/team-plugin/config', true]]);
  assert.equal(context.capabilities.team.issue, 'config_conflict');
  context.validateCapabilities({ ...caps, teamConfigProtocol: undefined });
  assert.equal(context.capabilities.team.issue, 'connector_update');
  assert.equal(context.capabilities.team.packages.length, 0);
});

test('attachment picker rejects empty and over-budget files before reading, allowing exactly 16 MiB', async () => {
  const errors = [], reads = [];
  const { context } = view({
    tick: async () => {}, draftAttachments: undefined,
    fail: error => errors.push(error.message),
    FileReader: class {
      readAsDataURL(file) {
        reads.push(file.name);
        this.result = 'data:text/plain;base64,YQ==';
        this.onload();
      }
    },
  });
  const pick = (name, size) => context.addFiles({ currentTarget: { files: [{ name, size }] } });
  await pick('empty', 0);
  await pick('a', 8 * 1024 * 1024);
  await pick('b', 8 * 1024 * 1024);
  await pick('extra', 1);
  assert.deepEqual(reads, ['a', 'b']);
  assert.match(errors[0], /空/);
  assert.match(errors[1], /16 MB/);
  assert.equal(context.draft.attachments.length, 2);
  assert.equal(context.addingFiles, false);
});

test('new attachments scroll into view only in the draft that received them', async () => {
  const list = { scrollTop: 0, scrollHeight: 100 };
  const { context } = view({
    draftAttachments: list, tick: async () => {},
    FileReader: class {
      readAsDataURL() { this.result = 'data:text/plain;base64,YQ=='; this.onload(); }
    },
  });
  const pick = () => context.addFiles({ currentTarget: { files: [{ name: 'sample.txt', size: 1 }] } });
  await pick();
  assert.equal(list.scrollTop, 100);
  list.scrollTop = 0;
  context.tick = async () => { context.chatId = 'B'; };
  await pick();
  assert.equal(list.scrollTop, 0);
});

test('only an explicit paired sync action can request the greeting, even during focus or repeated clicks', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const calls = [];
  let complete;
  const caps = { ...nativeTeam('missing'), teamSyncProtocol:1 };
  const {context: panel} = view({
    teamConfig: {skillPackage:'demo', enterpriseOnly:true}, minimized:false, capabilities:caps,
    api: async (route, body, signal, scoped) => {
      calls.push([route, JSON.stringify(body), scoped]);
      if (route === '/team-plugin/sync') return new Promise(resolve => { complete = resolve; });
      return caps;
    },
  });
  await panel.refreshConnection(true);
  assert.deepEqual(calls.splice(0), [['/refresh','{}',true]]);
  const operation = panel.syncTeamAfterInstall();
  await panel.syncTeamAfterInstall();
  panel.refreshTeamOnReturn();
  t.mock.timers.tick(3000);
  await settled();
  assert.equal(panel.refreshing, true);
  assert.deepEqual(calls, [['/team-plugin/sync','{}',true]]);
  complete(nativeTeam('ready'));
  await operation;
  assert.equal(panel.capabilities.team.status,'ready');
  assert.equal(panel.draft.prompt,'task');
  assert.equal(panel.skillSyncRequest, undefined);
  assert.equal(panel.skillSyncError, '');
});

test('legacy and blocked panels never request a prompt, and late manual sync cannot replace the new account', async () => {
  const calls = [];
  let complete;
  const caps = { ...nativeTeam('missing'), teamSyncProtocol:1 };
  const {context: panel} = view({
    teamConfig: {skillPackage:'demo', enterpriseOnly:true}, capabilities:nativeTeam('missing'),
    api: route => { calls.push(route); return new Promise(resolve => { complete = resolve; }); },
  });
  await panel.syncTeamAfterInstall();
  panel.capabilities = { ...nativeTeam('unavailable','source_conflict'), teamSyncProtocol:1 };
  await panel.syncTeamAfterInstall();
  assert.deepEqual(calls,[]);
  panel.capabilities = caps;
  const first = panel.syncTeamAfterInstall();
  complete(caps);
  await first;
  assert.match(panel.skillSyncError,/未同步成功/);
  const retry = panel.syncTeamAfterInstall();
  panel.socketGeneration++;
  complete(nativeTeam('ready'));
  await retry;
  assert.equal(panel.capabilities.team.status, 'missing');
  assert.equal(calls.length,2);
});

test('the editor ignores a trailing IME caret break but preserves spaces and intentional line breaks',()=>{
  const editor = componentScript('DoubaoEditor');
  const read = editor.statements.find(node => ts.isFunctionDeclaration(node) && node.name.text === 'read');
  const draft = {}, node = { nodeName: 'DIV', querySelector: () => null };
  const context = vm.createContext({ node, draft, Node: { TEXT_NODE: 3 }, remember() {} });
  compile(read.getText(editor)).runInContext(context);
  function prompt(...parts){
    node.childNodes=parts.map(text=>text===null?{nodeName:'BR'}:{nodeType:3,textContent:text});
    node.childNodes.forEach((child,i)=>child.nextSibling=node.childNodes[i+1]);
    context.read();
    return draft.prompt;
  }
  assert.equal(prompt(null,''),'');
  assert.equal(prompt('你好',null,''),'你好');
  assert.equal(prompt('你好',null,'','世界'),'你好\n世界');
  assert.equal(prompt(null,null,''),'\n');
  assert.equal(prompt('\u00a0'),' ');
});

test('detached snapshots skip export without changing an oversized selection', async () => {
  const { figma, sent } = nativeHost();
  let exports = 0;
  const node = { name:'Frame', width:8, height:8, exportAsync() { exports++; throw Error(); } };
  figma.currentPage.selection = Array(13).fill(node);
  await figma.ui.onmessage({ type:'snapshot', requestId:'overflow', previewBudget:8 });
  assert.match(sent.at(-1).error, /12/);
  await figma.ui.onmessage({ type:'snapshot', requestId:'only', detached:true, previewBudget:8 });
  assert.equal(sent.at(-1).selection.detached, true);
  assert.equal(sent.at(-1).selection.nodes.length, 0);
  assert.equal(exports, 0);
  assert.equal(figma.currentPage.selection.length, 13);
  figma.currentPage.selection = [node];
  await figma.ui.onmessage({type:'snapshot', requestId:'preview', previewBudget:8});
  assert.equal(exports, 1);
  assert.match(sent.at(-1).error, /预览/);
});

test('an explicit disconnect is blocked by other work and can be cancelled without losing an attachment', () => {
  const { context: panel } = view({ chats: [row('B', 1, 'running')] });
  panel.draft.prompt = '';
  panel.sessions.B.draft.attachments.push({ id: 'file', data: 'content' });
  panel.disconnect(true);
  assert.equal(panel.token, 'local');
  panel.chats = [row('B',2,'done')];
  panel.disconnect();
  assert.equal(panel.sessions.B.draft.attachments[0].data, 'content');
  assert.equal(panel.token, 'local');
  panel.disconnect(true);
  assert.equal(panel.token, '');
  assert.equal(panel.sessions.B, undefined);
});

test('same account reconnect preserves unsent input while a new account on the same connector gets none', async () => {
  let accountScope = 'a';
  const { context: panel } = view({
    api: async () => ({...liveCapabilities(), accountScope}),
    fail: e => panel.error = e.message,
  });
  panel.validateCapabilities({...liveCapabilities(), accountScope});
  await panel.syncInstalled();
  assert.equal(panel.draft.prompt, 'task');
  accountScope = 'b';
  await panel.syncInstalled();
  assert.equal(panel.sessions.A, undefined);
  assert.equal(panel.chatId, '');
  assert.equal(panel.connected, false);
});

test('the compact panel surfaces waiting chats without losing the current draft', async () => {
  for (const state of ['waiting_input','waiting_permission']) {
    const { context:panel } = view({
      chats: [row('B', 1, 'running')], tick: async () => {},
    });
    session.rememberEvents(panel.sessions, [], 'A', [event(1, 'state', { state })]);
    assert.equal(panel.miniState, state);
    session.rememberEvents(panel.sessions, [], 'A', [event(2, 'state', { state: 'idle' })]);
    panel.chats = [row('B', 2, state)];
    assert.equal(panel.miniState, state);
    await panel.applyPanelState(false);
    assert.equal(panel.drawer, true);
    assert.equal(panel.draft.prompt, 'task');
  }
});

test('canvas chat selection is local to a file and stores no draft data in plugin storage', async () => {
  const stored = new Map();
  async function visit(key, id) {
    const {figma, sent} = nativeHost(undefined,key,stored);
    figma.currentPage.selection = [];
    if (id) await figma.ui.onmessage({type:'save-config', token:'a'.repeat(64), chatId:id, prompt:'private text'});
    await figma.ui.onmessage({type:'init', requestId:key});
    return sent.at(-1).config;
  }
  assert.equal((await visit('one','chat-a')).chatId, 'chat-a');
  assert.equal((await visit('two')).chatId, '');
  assert.equal((await visit('two','chat-b')).chatId, 'chat-b');
  assert.equal((await visit('one')).chatId, 'chat-a');
  assert.doesNotMatch(JSON.stringify([...stored]), /private text/);
});

test('late files and images follow the bottom until the reader scrolls up or edits a field', () => {
  let resize, destroyed = false;
  let top = 0;
  const viewport = {
    get scrollTop() { return top; },
    set scrollTop(value) { top = Math.min(value, this.scrollHeight - this.clientHeight); },
    clientHeight:300, scrollHeight:800,
  };
  const content = {parentElement:viewport, contains:el=>!!el};
  const observed = [];
  const {context:panel} = view({
    messagesElement:viewport, minimized:false,
    ResizeObserver:class {
      constructor(fn) {resize=fn;}
      observe(el) {observed.push(el);}
      disconnect() {destroyed=true;}
    },
  });
  const watcher = panel.watchMessages(content);
  assert.deepEqual(observed, [content,viewport]);
  resize();
  assert.equal(viewport.scrollTop, 500);
  // Chrome may dispatch the previous frame's scroll only after the next
  // attachment list has already grown the message area.
  viewport.scrollHeight = 1000;
  panel.trackScroll();
  resize();
  assert.equal(viewport.scrollTop, 700);
  viewport.scrollTop = 480;
  panel.trackScroll();
  viewport.scrollHeight = 1200;
  resize();
  assert.equal(viewport.scrollTop, 480);
  assert.equal(panel.draft.readTop, 480);
  viewport.scrollTop = 900;
  panel.trackScroll();
  panel.document.activeElement = {matches:()=>true};
  viewport.scrollHeight = 1300;
  resize();
  assert.equal(viewport.scrollTop, 900);
  assert.equal(panel.draft.readTop, undefined);
  panel.document.activeElement = null;
  resize();
  assert.equal(viewport.scrollTop, 1000);
  watcher.destroy();
  assert.equal(destroyed, true);
});

test('a missing placement acknowledgement triggers a single lookup without sending the image again', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const source = fs.readFileSync(new URL('../src/doubao-placement.js',import.meta.url), 'utf8');
  const api = {}, calls = [];
  compile(source).runInNewContext({exports:api, require:()=>({makeId:()=>String(calls.length+1)}), setTimeout, clearTimeout});
  const pending = api.requestPlacement(m=>calls.push(m),{action:'place', bytes:[4], chatId:'A', fileKey:'F',assetId:'image'});
  t.mock.timers.tick(15000);
  assert.deepEqual(calls.map(m=>m.action),['place','locate']);
  assert.equal(calls[1].bytes,undefined);
  assert.equal(calls[1].assetId,'image');
  api.receivePlacement({requestId:'1', existing:false});
  api.receivePlacement({requestId:'2', existing:true});
  assert.equal((await pending).existing,true);
});

test('only explicit retry after a passive sync may opt in to a compatibility greeting', async () => {
  const calls = [];
  const capabilities = {...nativeTeam('missing'),teamSyncProtocol:1,passiveTeamSync:true};
  const {context:panel} = view({
    teamConfig:{skillPackage:'demo',enterpriseOnly:true},capabilities,
    api:async (route,body)=>{
      calls.push([route,JSON.stringify(body)]);
      return {...capabilities,canRetryTeamSync:true};
    },
  });
  await panel.syncTeamAfterInstall();
  assert.deepEqual(calls,[['/team-plugin/sync','{}']]);
  await panel.syncTeamAfterInstall();
  assert.deepEqual(calls[1],['/team-plugin/sync','{"allowGreeting":true}']);
});

test('a new or reused blank conversation does not silently enable broad tool access', async () => {
  for (const [modes, expected] of [
    [['always_allow', 'ask_risky', 'ask_always'], 'ask_always'],
    [['always_allow', 'ask_risky'], 'ask_risky'],
    [[], 'ask_always'],
  ]) {
    let created = 0;
    const {context:panel} = view({
      api:async()=>({state:'idle',events:[],permissionMode:'always_allow'}),
      createChat:async()=>{created++;return true;},
      capabilities:{models:[],permissionOptions:modes.map(value=>({value}))},
    });
    await panel.openChat('A');
    assert.equal(panel.savedPermissionMode, expected);
    panel.draft.prompt = '';
    panel.changePermissionMode('always_allow');
    await panel.newChat();
    assert.equal(created,0);
    assert.equal(panel.draft.permissionMode,undefined);
    assert.equal(panel.savedPermissionMode, expected);
    panel.draft.prompt = 'unsent';
    await panel.newChat();
    assert.equal(created,1);
    assert.equal(panel.draft.prompt, 'unsent');
  }
});

function fileEvents(id) {
  return [
    event(1, 'user', { text: 'file' }, id),
    event(2, 'file', { name: 'example.txt', path: '/temp/example.txt' }, id),
    event(3, 'finished', { state: 'done' }, id),
  ];
}

test('a failed file lookup retries once, then a direct retry restores the original files', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const calls = [], files = {request:[{name:'example.txt'}]};
  const {context:panel} = view({
    api:async (route, body)=>{
      assert.equal(body, undefined);
      calls.push(route);
      if (calls.length===1) throw Object.assign(Error('network'), {network:true});
      if (calls.length===2) throw Object.assign(Error('temporary'), {status:503});
      return files;
    },
  });
  session.rememberEvents(panel.sessions, [], 'A', fileEvents('request'));
  const stop = panel.loadFiles();
  await settled();
  assert.equal(panel.fileIndexFailed,false);
  t.mock.timers.tick(800);
  await settled();
  t.mock.timers.tick(5000);
  await settled();
  assert.equal(panel.fileIndexFailed,true);
  assert.deepEqual(calls,['/chats/A/files','/chats/A/files']);
  stop();
  panel.retryFiles();
  assert.equal(panel.fileRetry,1);
  t.after(panel.loadFiles());
  await settled();
  assert.equal(panel.fileIndexFailed,false);
  assert.deepEqual(panel.fileIndex.files, files);
  assert.equal(panel.fileIndexReady,true);
});

test('late file responses cannot replace results from another chat or account', async () => {
  const files = {second:[{name:'current.txt'}]};
  let resolve;
  const {context:panel} = view({
    api:route=>route==='/chats/A/files' ? new Promise(done=>{resolve=done;}) : files,
  });
  session.rememberEvents(panel.sessions, [], 'A', fileEvents('first'));
  const leave = panel.loadFiles();
  leave();
  panel.chatId = 'B';
  session.rememberEvents(panel.sessions, [], 'B', fileEvents('second'));
  panel.token = 'next';
  const stop = panel.loadFiles();
  await settled();
  resolve({first:[]});
  await settled();
  assert.deepEqual(panel.fileIndex.files, files);
  assert.equal(panel.fileIndex.token,'next');
  assert.equal(panel.fileIndex.chatId,'B');
  stop();
});

test('an attachment read owns the blank chat and delivers late errors only to its owner',async()=>{
  let finish,created=0;
  const {context:panel}=view({
    tick:async()=>{},draftAttachments:undefined,
    createChat:async()=>{created++;return true;},
    FileReader:class { readAsDataURL(){ finish=()=>{this.result='data:,eA==';this.onload();}; } },
  });
  panel.draft.prompt='';
  const read=panel.addFiles({currentTarget:{files:[{name:'first',size:1},{name:'empty',size:0}]}});
  await panel.newChat();
  assert.equal(created,1);
  panel.chatId='B';
  finish();
  await read;
  assert.match(panel.sessions.A.draft.issue,/empty/);
  assert.equal(panel.sessions.A.draft.attachments[0].name,'first');
  assert.equal(panel.sessions.B.draft.attachments.length,0);
  assert.equal(panel.error,'');
});

test('reauthorization keeps drafts when another chat is busy and restores only owned chats', async () => {
  let approval;
  const {context:panel} = view({chats:[row('B',1,'running')],linkIssue:'authorization',
    connection:'offline',cachePairing:'local',downloadMigrationHelper:async (_,options)=>{
      approval = options.approval;
      return 'helper';
    }});
  panel.disconnect(true);
  assert.equal(panel.token,'local');
  await panel.reauthorize();
  assert.equal(approval.challenge,setupChallenge(panel.setup));
  assert.ok(!JSON.stringify(approval).includes(panel.setup.verifier));
  panel.setup = undefined;
  assert.equal(panel.draft.prompt,'task');
  await panel.reauthorize();
  panel.api = async route => route === '/chats' ? [row('A',0,'idle')] : {phase:'idle'};
  panel.connect = async () => panel.refreshHistory();
  await panel.pair('new');
  assert.equal(panel.draft.prompt,'task');
  assert.equal(panel.sessions.B,undefined);
});

test('a pending account check blocks late history replies until the user is verified', async () => {
  let finish;
  const {context:panel} = view({api:()=>new Promise(resolve=>finish=resolve)});
  const opening = panel.openChat('B');
  panel.connectionFailure({issue:'account_unavailable'});
  finish({events:[]});
  assert.equal(await opening,false);
  panel.api = () => assert.fail('history request before verifying the account');
  assert.equal(await panel.openChat('B'),false);
  assert.equal(panel.draft.prompt,'task');
  assert.equal(panel.chatId,'A');
});

test('a paired panel bounds a stalled socket handshake and retries without dropping the draft', async () => {
  const panel = reconnectingPanel(() => []);
  await panel.advance(8000);
  assert.equal(panel.ws.readyState, 3);
  assert.equal(panel.context.connection, 'reconnecting');
  assert.equal(panel.context.token, 'local');
  assert.equal(panel.context.sessions.A.draft.prompt, 'task');
  assert.deepEqual(panel.delays(), [2000]);
});

test('failed CLI discovery on a cold open keeps the pairing and retries even with a release catalog', async () => {
  const { context } = view({
    connection: 'offline', chatId: '', cachePairing: undefined,
    api: async route => route === '/capabilities' ? { ...liveCapabilities(), connected: false } : { phase: 'idle' },
    fail: e => { context.error = e.message; },
    showView: async next => { context.view = next; },
  });
  await context.connect();
  assert.equal(context.connection, 'offline');
  assert.equal(context.awaitingService, true);
  assert.equal(context.token, 'local');
  assert.equal(context.view, 'settings');
});

test('an expired pairing during an event outage stops the loop and waits for explicit authorization', async () => {
  const panel = reconnectingPanel(() => assert.fail('no history before authorization'),
    () => { throw Object.assign(Error('expired'),{status:401}); });
  panel.context.connectorUpdate = {phase:'installing'};
  panel.ws.close();
  await panel.advance(2000);
  assert.equal(panel.context.updating,false);
  assert.equal(panel.context.view, 'settings');
  assert.equal(panel.context.linkIssue, 'authorization');
  assert.equal(panel.context.awaitingService, false);
  assert.equal(panel.context.token, 'local');
  assert.deepEqual(panel.delays(), []);
});

test('recovering CLI discovery preserves the active socket and never sends a task', async () => {
  let healthy = true;
  const panel = reconnectingPanel(route => route === '/chats' ? [] : {seq:2,state:'running',events:[]},
    () => ({...liveCapabilities(), connected:healthy}));
  panel.ws.message({type:'ready'});
  await settled();
  healthy = false;
  panel.ws.message({type:'doubao_disconnected'});
  await settled();
  assert.equal(panel.context.linkIssue,'doubao');
  assert.equal(panel.context.socket,panel.ws);
  healthy = true;
  await panel.context.syncInstalled();
  assert.equal(panel.context.linkIssue,'');
  assert.equal(panel.context.synchronized,true);
  assert.equal(panel.context.sessions.A.draft.prompt,'task');
});

test('wake probes recover a legacy CLI outage and tolerate one missed HTTP response', async () => {
  const panel = reconnectingPanel(route => route === '/chats' ? [] : {seq:2,state:'running',events:[]});
  const {context, ws} = panel;
  ws.message({type:'ready'});
  await settled();
  let checks = 0;
  context.base = 'http://localhost:12345';
  context.fetch = async url => {
    assert.equal(url,context.base+'/health');
    return {ok:true,json:async () => ({product:'vizzie-deskmate',connected:false})};
  };
  context.syncInstalled = () => checks++;
  await context.checkHealth();
  assert.equal(checks,1);
  assert.equal(context.linkIssue,'doubao');
  context.fetch = async () => {throw Error('unresponsive');};
  await context.checkHealth();
  assert.equal(context.socket,ws);
  await context.checkHealth();
  assert.notEqual(context.socket,ws);
  assert.equal(context.connection,'reconnecting');
  assert.equal(context.sessions.A.draft.prompt,'task');
  assert.equal(context.token,'local');
});

test('a temporary login check failure defers history until the paired account is verified', async () => {
  const {context} = view({
    teamConfig: exampleTeamConfig, connection: 'offline', chatId: '', cachePairing: undefined,
    api: async (route, body, signal, scoped) => {
      if (route === '/connector-update') return {phase:'idle'};
      assert.equal(route,'/capabilities');
      const next = teamCapabilities('unconfigured');
      if (scoped) next.team = {status:'unavailable',issue:'account_unavailable'};
      return next;
    },
    refreshHistory: () => assert.fail('must not load prior account data')
  });
  await context.connect();
  assert.equal(context.connection,'offline');
  assert.equal(context.linkIssue,'doubao');
  assert.equal(context.awaitingService,true);
  assert.equal(context.token,'local');
});
