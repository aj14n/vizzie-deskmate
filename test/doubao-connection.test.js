import test from 'node:test';
import assert from 'node:assert/strict';
import { compatibleCanvas, connectionAction, connectorApi, initialConnection, monitorConnection } from '../src/doubao-connection.js';
import { initialPermission } from '../bridge/doubao-operation-contract.js';
import { setupChallenge } from '../src/doubao-onboarding.js';

const base = 'http://localhost:4322';
const token = 'a'.repeat(64);
const current = { product: 'vizzie-deskmate', localReady: true, instanceId: 'running', version: '0.2.27', connected: true };
const capabilities = { accountScope: 'scope', connected: true };
const response = (result, status = 200) => new Response(JSON.stringify(result), { status });
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  const state = initialConnection(), requests = [], host = [], data = {
    '/health': current, '/capabilities': capabilities, '/connector-update': { updateProtocol:3, required:false },
  };
  const shared = {};
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname } = new URL(url);
    requests.push({ pathname, ...init });
    const result = data[pathname];
    if (typeof result === 'function') return result(init);
    return result ? response(result) : response({}, 404);
  });
  const readPairing = t.mock.fn(() => shared.defer || shared);
  const actions = monitorConnection(state, {
    base, api:connectorApi(base, state), offline() {}, online() { return true; },
    host: { panelId:'local-panel', send:message => host.push(message), readPairing },
  });
  t.after(actions.dispose);
  return { state, data, host, requests, actions, shared, readPairing };
}

test('local repair requires continuous failures and never follows a failed account check', async t => {
  const { state, data, actions } = fixture(t);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  data['/health'] = () => { throw Error('down'); };
  await actions.start({ token });
  for (now = 1000; now <= 14000; now += 1000) await actions.check();
  assert.equal(state.stage, 'reconnecting');
  now = 360000;
  await actions.check();
  assert.equal(state.stage, 'reconnecting', 'suspended time excluded');
  for (let i = 0; i < 15; i++) { now += 1000; await actions.check(); }
  assert.equal(connectionAction(state), 'repair');
  data['/health'] = current;
  data['/capabilities'] = () => response({issue:'account_unavailable'}, 409);
  await actions.check();
  assert.equal(state.stage, 'verifying');
  assert.equal(state.hidden, true);
  assert.equal(state.token, token);
  assert.equal(connectionAction(state), '');
  data['/capabilities'] = capabilities;
  await actions.check();
  assert.equal(state.stage, 'online');
  assert.equal(state.hidden, false);
});

test('a confirmed login only masks stale startup errors briefly and never grants access', async t => {
  const { state, data, actions } = fixture(t);
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  data['/health'] = { ...current, starting:true, connected:false };
  data['/capabilities'] = () => response({issue:'login_required'}, 409);
  data['/login/start'] = {state:'done'};
  await actions.start({token});
  assert.equal(state.stage, 'login');
  await actions.login();
  await flush();
  assert.equal(state.stage, 'connecting');
  assert.equal(state.hidden, true);
  now += 16000;
  await actions.check();
  assert.equal(state.stage, 'login');
  await actions.login();
  await flush();
  data['/health'] = current;
  await actions.check();
  assert.equal(state.stage, 'login', 'a live sign-out after startup is authoritative');
});

test('authorization is reread across files before requesting any user action', async t => {
  const { state, data, actions, requests, shared } = fixture(t);
  shared.token = 'b'.repeat(64);
  data['/capabilities'] = ({headers}) => headers.Authorization === 'Bearer ' + shared.token ? response(capabilities) : response({}, 401);
  t.mock.timers.enable({ apis:['setTimeout'] });
  const pairing = Promise.withResolvers();
  shared.defer = pairing.promise;
  const reading = actions.start({ token });
  await flush();
  t.mock.timers.tick(925);
  await flush();
  assert.equal(state.stage, 'verifying');
  pairing.resolve({ token:shared.token });
  await reading;
  shared.defer = false;
  assert.equal(state.token, shared.token);
  await actions.check();
  assert.equal(state.stage, 'online');
  assert.equal(requests.find(r => r.pathname === '/health').headers, undefined);
  actions.lost();
  data['/capabilities'] = () => response({},401);
  await actions.check();
  assert.equal(connectionAction(state), 'authorize');
  assert.equal(state.token, shared.token);
  assert.equal(state.hidden, true);
});

for (const mode of ['setup', 'authorize', 'repair']) {
  test(`a lost ${mode} claim retries before offering a fresh authorization`, async t => {
    const { state, data, actions, readPairing } = fixture(t);
    t.mock.getter(navigator, 'platform', () => 'MacIntel');
    const original = actions.prepare(mode);
    const first = { ...state.setup };
    actions.copied(mode);
    let attempts = 0;
    data['/setup/claim'] = ({ headers }) => {
      if (headers.Authorization !== 'Setup ' + first.verifier) return response({ token });
      if (!attempts++) throw Error('response lost');
      return response({ pending:false }, 202);
    };
    await actions.start({ setup:state.setup });
    assert.equal(state.stage, 'connecting');
    await actions.check();
    assert.equal(attempts, 2);
    assert.equal(readPairing.mock.callCount(), 1);
    assert.equal(connectionAction(state), 'authorize');
    const retry = actions.prepare('authorize');
    assert.notEqual(retry, original);
    assert.ok(!retry.includes(setupChallenge(first)) && retry.includes(setupChallenge(state.setup)));
    actions.copied('authorize');
    await flush();
    assert.equal(state.stage, 'online');
    assert.equal(state.token, token);
    assert.equal(state.setup, undefined);
  });
}

test('pending approval survives transport failure and a second window can finish pairing', async t => {
  const { state, data, actions, shared, host } = fixture(t);
  t.mock.getter(navigator, 'platform', () => 'MacIntel');
  const command = actions.prepare('setup');
  data['/setup/claim'] = () => { throw Error('request lost'); };
  await actions.start({ setup:state.setup });
  data['/setup/claim'] = () => response({ pending:true }, 202);
  await actions.check();
  assert.equal(actions.prepare('setup'), command);
  shared.token = token;
  data['/setup/claim'] = () => response({ pending:false }, 202);
  await actions.check();
  assert.equal(state.stage, 'online');
  assert.equal(state.token, token);
  assert.equal(host.filter(m => m.setup).length, 1);
});

test('only a supported new conversation defaults to allowing all tools', () => {
  const options = ['always_allow','ask_risky','ask_always'].map(value => ({value}));
  assert.equal(initialPermission(options), 'always_allow');
  assert.equal(initialPermission(options, 'ask_risky'), 'ask_risky');
  assert.equal(initialPermission(options.slice(1)), 'ask_always');
  assert.equal(initialPermission(options.slice(1,2)), 'ask_risky');
  assert.equal(initialPermission(options.slice(1,2), 'ask_always'), '');
  assert.equal(initialPermission([]), '');
  assert.equal(compatibleCanvas(5,5), true);
  assert.equal(compatibleCanvas(6,5), false);
  assert.equal(compatibleCanvas(4,5), false);
  assert.equal(compatibleCanvas(null,5), false);
  assert.equal(connectionAction({ update:{required:true,issue:'cli_busy'} }), 'wait');
  assert.equal(connectionAction({ update:{required:false,phase:'failed'} }), '');
});
