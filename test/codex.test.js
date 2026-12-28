import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { body, fixture, panelSocket, until } from './doubao-server-fixture.js';
import { beginDelivery, blankSession, rememberEvents, sessionReplies } from '../src/doubao-session.js';
import { macCodexBinary } from '../bridge/codex-binary.js';
import { isActiveTaskState } from '../bridge/doubao-operation-contract.js';

async function writeCli(binary, script = '') {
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
}

test('macOS discovers a newly installed desktop CLI on refresh and reuses it across panels',
  { skip:process.platform === 'win32' }, async t => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-app-'));
    t.after(() => fs.rm(home, { recursive:true, force:true }));
    const apps = path.join(home, 'Applications');
    const launcher = path.join(apps, 'ChatGPT.app/Contents/Resources/codex-cli/bin/codex');
    const cli = path.join(home, 'cli.cjs');
    await writeCli(cli);
    let probes = 0;
    const { request } = await fixture(t, { discoverSkills:async () => [], codexBinary:() => {
      probes++;
      return macCodexBinary({ home, applications:[apps], searchPath:'', registered:async () => undefined, fallback:[] });
    } });
    const first = await (await request('/capabilities')).json();
    assert.equal(first.connected, true);
    assert.equal(first.codex, undefined);
    await fs.mkdir(path.dirname(launcher), { recursive:true });
    await fs.writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode:0o755 });
    const next = await (await request('/refresh', {})).json();
    assert.equal(next.accountScope, first.accountScope);
    assert.equal(next.codex.models[0].id, 'native');
    await fs.unlink(launcher);
    assert.equal((await (await request('/capabilities')).json()).codex.connected, true);
    assert.equal(probes, 2);
  });

async function codexChat(t, script, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-codex-'));
  const binary = path.join(root, 'cli.cjs');
  await writeCli(binary, script);
  const bridge = await fixture(t, { root, binary, codexBinary:binary, identity:undefined, retryStartup:true, ...options });
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  const { request } = bridge;
  const caps = await (await request('/capabilities')).json();
  assert.equal(caps.agent, 'codex');
  const endpoint = { ...bridge, codexScope:caps.accountScope };
  const first = await panelSocket(t, endpoint);
  assert.equal(first.messages[0].type, 'ready');
  const { id } = await (await request('/chats', { agent:'codex', accountScope:caps.accountScope })).json();
  const input = { ...body(), agent:'codex', model:'native' };
  return { endpoint, first, id, input, request, server:path.join(root, 'codex', 'server') };
}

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
