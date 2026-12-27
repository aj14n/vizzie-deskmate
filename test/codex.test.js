import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { once } from 'node:events';
import { body, fixture, panelSocket } from './doubao-server-fixture.js';
import { beginDelivery, blankSession, rememberEvents, sessionReplies } from '../src/doubao-session.js';
import { isActiveTaskState } from '../bridge/doubao-operation-contract.js';

test('Codex without a Doubao login recovers a lost turn/start acknowledgement without replay', { timeout:10000 }, async t => {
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
      console.log(JSON.stringify({ id, result }));
    });
  `);
  const bridge = await fixture(t, { root, binary, codexBinary:binary, identity:undefined, retryStartup:true });
  t.after(() => fs.rm(root, { recursive:true, force:true }));
  const { request } = bridge;
  const caps = await (await request('/capabilities')).json();
  assert.equal(caps.agent, 'codex');
  const endpoint = { ...bridge, codexScope:caps.accountScope };
  const first = await panelSocket(t, endpoint);
  assert.equal(first.messages[0].type, 'ready');
  const { id } = await (await request('/chats', { agent:'codex', accountScope:caps.accountScope })).json();
  const input = { ...body(), agent:'codex', model:'native' };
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
  const starts = await fs.readFile(path.join(root, 'codex', 'starts'), 'utf8');
  assert.equal(starts.trim().split('\n').length, 1);
  assert.equal(JSON.parse(starts).threadId, 'original');
});
