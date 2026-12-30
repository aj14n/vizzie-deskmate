import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { body, fixture, panelSocket, until } from './doubao-server-fixture.js';
import { beginDelivery, blankSession, rememberEvents, sessionReplies } from '../src/doubao-session.js';
import { isActiveTaskState } from '../bridge/doubao-operation-contract.js';
import { windowsCodexBinary } from '../bridge/codex-binary.js';

test('Windows prefers PATH and follows the registered Codex desktop package across updates', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-codex-bin-'));
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  const install = async dir => {
    await fs.mkdir(dir, { recursive:true });
    const file = path.join(dir, 'codex.exe');
    await fs.writeFile(file, '', { mode:0o755 });
    return file;
  };
  const bin = path.join(root, 'CLI tools');
  const cli = await install(bin);
  let app = path.join(root, 'Windows Apps', 'Codex_1');
  const lookup = t.mock.fn(async () => app);
  const search = 'relative;"' + bin + '"';
  assert.equal(await windowsCodexBinary(search, lookup), cli);
  assert.equal(lookup.mock.callCount(), 0);
  await fs.unlink(cli);
  const bundled = await install(path.join(app, 'app', 'resources'));
  assert.equal(await windowsCodexBinary(search, lookup), bundled);
  app = path.join(root, 'Windows Apps', 'Codex_2');
  const updated = await install(path.join(app, 'app', 'resources'));
  assert.equal(await windowsCodexBinary(search, lookup), updated);
});

test('Windows ignores relative or missing Codex package locations', async () => {
  for (const location of ['', 'relative', path.join(os.tmpdir(), 'vd-missing-codex')]) {
    await assert.rejects(windowsCodexBinary('', async () => location), /未找到 Codex CLI/);
  }
});

async function codexFixture(t, script, options) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-codex-'));
  const binary = path.join(root, 'cli.cjs');
  await fs.writeFile(binary, `
    if (process.argv[2] === 'auth') { console.error('not logged in'); process.exit(1); }
    const fs = require('node:fs');
    require('node:readline').createInterface({ input:process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (id == null) return;
      let result = {};
      if (method === 'account/read') result.account = { type:'chatgpt', email:'user@example.test' };
      if (method === 'model/list') result.data = [{ model:'native', supportedReasoningEfforts:[{reasoningEffort:'medium'}] }];
      if (method === 'skills/list') result.data = [];
      if (method === 'thread/start') result.thread = { id:'original' };
      ${script}
      console.log(JSON.stringify({ id, result }));
    });
  `);
  const bridge = await fixture(t, { root, binary, codexBinary:binary, identity:undefined, retryStartup:true, ...options });
  // On Windows the app-server child can still own its cwd while exiting after stdin closes.
  t.after(() => fs.rm(root, { recursive:true, force:true, maxRetries:8 }));
  return bridge;
}

test('Doubao remains available when Windows cannot query the Codex package', async t => {
  const bridge = await codexFixture(t, '', {
    identity:'1234', retryStartup:false,
    codexBinary:() => windowsCodexBinary('', async () => { throw Error('AppX unavailable'); }),
  });
  const capabilities = await (await bridge.request('/capabilities')).json();
  assert.equal(capabilities.connected, true);
  assert.equal(capabilities.codex, undefined);
});

test('both agents reconnect after the last panel closes and idle resources are released', async t => {
  const idle = 60_000;
  const bridge = await codexFixture(t, '', { identity:'1234', retryStartup:false, acpIdleMs:idle });
  const capabilities = async () => (await bridge.request('/capabilities')).json();
  const initial = await capabilities();
  assert.ok(initial.connected && initial.codex.connected);
  const endpoint = { ...bridge, codexScope:initial.codex.accountScope };
  const { socket } = await panelSocket(t, endpoint);

  const discovery = bridge.b.client;
  t.mock.timers.enable({ apis:['setTimeout'] });
  socket.close(1000, 'panel-closed');
  await once(socket, 'close');
  // The server may observe the WebSocket close after the client.
  await until(() => { t.mock.timers.tick(idle); return discovery.closed; });
  t.mock.timers.reset();
  assert.equal((await (await fetch(bridge.url + '/health')).json()).connected, false);

  const reopened = await capabilities();
  assert.equal(reopened.connected, true);
  assert.deepEqual(reopened.codex?.models, initial.codex.models);
  assert.equal(reopened.codex.accountScope, initial.codex.accountScope);
  const next = await panelSocket(t, endpoint);
  assert.equal(next.messages[0].type, 'ready');
});

async function codexChat(t, script, options = {}) {
  const bridge = await codexFixture(t, script, options);
  const { root, request } = bridge;
  const caps = await (await request('/capabilities')).json();
  assert.equal(caps.agent, 'codex');
  const endpoint = { ...bridge, codexScope:caps.accountScope };
  const first = await panelSocket(t, endpoint);
  assert.equal(first.messages[0].type, 'ready');
  const { id } = await (await request('/chats', { agent:'codex', accountScope:caps.accountScope })).json();
  const input = { ...body(), agent:'codex', model:'native' };
  return { endpoint, first, id, input, request, server:path.join(root, 'codex', 'server') };
}

test('Codex rechecks enabled skills and sends the selected native path for a shared name', async t => {
  const { first, id, input, request, server } = await codexChat(t, `
    if (method === 'skills/list') {
      const skills = ['system', 'user', 'disabled'].map(scope => ({
        name:'demo', path:'C:/Codex Skills/' + scope + '/SKILL.md', scope, enabled:scope !== 'disabled',
      }));
      result.data = [{ skills:params.forceReload ? skills.reverse() : skills }];
    }
    if (method === 'turn/start') {
      fs.writeFileSync('selected', JSON.stringify(params.input.find(item => item.type === 'skill')));
      result.turn = { id:'turn' };
      setImmediate(() => console.log(JSON.stringify({ method:'turn/completed',
        params:{ threadId:'original', turn:{ id:'turn', status:'completed' } } })));
    }
  `);
  const caps = await (await request('/capabilities')).json();
  assert.equal(caps.skills.length, 2);
  const personal = caps.skills.find(s => s.sourceType === 'personal');
  assert.ok(personal && !personal.path);
  assert.equal((await request('/chats/' + id + '/turn', {
    ...input, skill:personal.name, expectedSkillKey:personal.key, expectedSkillAccount:caps.accountScope,
  })).status, 202);
  await until(() => first.messages.some(m => m.event?.kind === 'finished'));
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(server, 'selected'), 'utf8')),
    { type:'skill', name:'demo', path:'C:/Codex Skills/user/SKILL.md' });
});

test('Codex without a Doubao login recovers a lost turn/start acknowledgement without replay', { timeout:10000 }, async t => {
  const { endpoint, first, id, input, request, server } = await codexChat(t, `
    if (method === 'turn/start') {
      fs.appendFileSync('starts', JSON.stringify(params) + '\\n');
      process.exit(1); // Native execution succeeded but the client never got its turn ID.
    }
    if (method === 'thread/read') {
      const saved = JSON.parse(fs.readFileSync('starts', 'utf8'));
      result.thread = { id:params.threadId, turns:[{ id:'turn', status:'completed', items:[
        { type:'userMessage', clientId:saved.clientUserMessageId, content:saved.input },
        { type:'agentMessage', id:'answer', text:'已完成', phase:'final_answer' },
      ] }] };
    }
  `);
  const closed = once(first.socket, 'close');
  assert.equal((await request('/chats/' + id + '/turn', input)).status, 202);
  await closed;

  const sessions = { [id]:blankSession() };
  const session = sessions[id], history = new Map();
  session.draft.prompt = input.prompt;
  beginDelivery(session.draft, { ...input, attachments:[], detached:false });
  for (const { event, summary } of first.messages.filter(m => m.type === 'event'))
    rememberEvents(sessions, history, id, [event], summary);
  assert.equal(session.state, 'running');
  assert.equal((await request('/capabilities')).status, 200);
  const next = await panelSocket(t, endpoint);
  assert.equal(next.messages[0].chats[0].id, id);
  const read = await (await request('/chats/' + id + '?requestId=' + input.requestId)).json();
  rememberEvents(sessions, history, id, read.events, read);
  assert.equal(session.state, 'done');
  assert.equal(isActiveTaskState(session.state), false);
  assert.equal(session.draft.delivery, undefined);
  assert.deepEqual(sessionReplies(session).map(reply => reply.body[0].text), ['已完成']);
  assert.equal((await request('/chats/' + id + '/turn', input)).status, 200);
  const starts = await fs.readFile(path.join(server, 'starts'), 'utf8');
  assert.equal(starts.trim().split('\n').length, 1);
  assert.equal(JSON.parse(starts).threadId, 'original');
});

test('Codex keeps models available through a skill timeout and scopes terminal cleanup to the turn', async t => {
  const { endpoint, first, id, input, request, server } = await codexChat(t, `
    if (method === 'skills/list') return; // Models are ready but the skill scan is stalled.
    fs.appendFileSync('requests', line + '\\n');
    const threadId = 'original', turnId = 'turn';
    const emit = (method, data) => console.log(JSON.stringify({ method, params:{ threadId, turnId, ...data } }));
    if (method === 'turn/start') {
      result.turn = { id:turnId };
      for (const [id, source] of [['old','unifiedExecInteraction'], ['current','unifiedExecStartup']])
        emit('item/started', { item:{ type:'commandExecution', id, source, processId:id } });
    }
    if (method === 'turn/interrupt') emit('turn/completed', { turn:{ id:turnId, status:'interrupted' } });
    if (method === 'thread/backgroundTerminals/terminate') return; // No acknowledgement.
  `, { cancelGraceMs:100 });
  const route = '/chats/' + id;
  assert.equal((await request(route + '/turn', input)).status, 202);
  await until(() => first.messages.some(m => m.event?.data?.id === 'current'));
  assert.equal((await request(route + '/cancel', { requestId:input.requestId })).status, 202);
  await until(() => first.messages.some(m => m.event?.kind === 'finished' && m.event.data.state === 'cancelled'));
  assert.equal(first.socket.readyState, first.socket.OPEN);

  const calls = (await fs.readFile(path.join(server, 'requests'), 'utf8')).trim().split('\n').map(JSON.parse);
  const params = method => calls.find(m => m.method === method).params;
  assert.equal(params('initialize').capabilities.experimentalApi, true);
  assert.equal(params('thread/start').cwd, undefined);
  assert.equal(params('turn/start').cwd, path.join(endpoint.root, 'codex', endpoint.codexScope, id));
  const terminals = calls.filter(m => m.method.startsWith('thread/backgroundTerminals/'));
  assert.deepEqual(terminals.map(m => [m.method, m.params]),
    [['thread/backgroundTerminals/terminate', { threadId:'original', processId:'current' }]]);
});
