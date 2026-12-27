import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DoubaoStore } from '../bridge/doubao-store.js';
import { journalRoute, prependPage, rememberEvents } from '../src/doubao-session.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'vd-chat-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const restart = (user = 'example') => new DoubaoStore(root, user);
  return { store: restart(), restart };
}

function begin(store, chat, text = 'Update') {
  const id = randomUUID();
  store.accept(chat, id, 'sent-once', { text, selection: { fileKey: 'document-a', pageId: '1:1' } }, text);
  chat.state = 'running';
  chat.sessionId ||= randomUUID();
  store.event(chat, 'started', { sessionId: chat.sessionId });
  return id;
}
function finish(store, chat) {
  chat.state = 'done';
  store.event(chat, 'finished', { state: chat.state, stopReason: 'end_turn' });
}
const chunk = text => ({ sessionUpdate: 'agent_message_chunk', messageId: 'answer', content: { type: 'text', text } });

test('streaming never rewrites the conversation, including delayed work, and reconnect gets the complete reply', t => {
  const { store, restart } = fixture(t);
  const chat = store.create('ask_risky');
  const id = begin(store, chat);
  const saves = t.mock.method(store, 'save');
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'setImmediate'] });
  const part = '绿色方块';
  for (let i = 0; i < 1000; i++) {
    const event = store.event(chat, 'native', chunk(part));
    assert.equal(event.seq, i + 3);
    assert.equal(event.data.content.text, part, 'live messages contain the delta');
  }
  t.mock.timers.tick(60_000);
  assert.equal(saves.mock.callCount(), 0);
  assert.equal(store.updates(chat,1001).reset,true,'even one coalesced delta must replace the previous text');
  const replay = store.updates(chat, 510);
  assert.equal(replay.reset, true);
  assert.equal(replay.seq, 1002);
  assert.equal(replay.permissionMode, 'ask_risky');
  assert.equal(doubaoReplies(replay.events, replay.state)[0].body[0].text, part.repeat(1000));
  assert.equal(chat.events.length, 3);
  assert.equal(store.list()[0].seq, chat.seq);
  finish(store, chat);
  assert.equal(saves.mock.callCount(), 1);

  const next = restart();
  const loaded = next.get(chat.id);
  assert.equal(loaded.seq, replay.seq + 1);
  assert.equal(loaded.permissionMode, 'ask_risky');
  assert.equal(loaded.sessionId, chat.sessionId);
  assert.deepEqual(loaded.requests[id], { state: 'done', fingerprint: 'sent-once' });
  assert.equal(doubaoReplies(loaded.events, loaded.state)[0].body[0].text, part.repeat(1000));
  assert.equal(next.list()[0].state, 'done');
  const cursor = loaded.seq;
  assert.deepEqual(next.updates(loaded, cursor), { events: [], seq: cursor, state: 'done', updatedAt: loaded.updatedAt });
  begin(next, loaded, 'Continue');
  assert.equal(loaded.sessionId, chat.sessionId);
  assert.deepEqual(next.updates(loaded, cursor).events.map(e => e.kind), ['user', 'started']);
});

test('long chats keep complete history without rewriting old text at every checkpoint', t => {
  const { store, restart } = fixture(t);
  const chat = store.create();
  for (let i = 0; i < 12; i++) {
    begin(store, chat);
    store.event(chat, 'native', chunk('Earlier answer ' + i));
    finish(store, chat);
  }
  const file = store.file(chat.id);
  const previous = fs.readFileSync(file, 'utf8');
  const blocker = file + '.tmp';
  fs.mkdirSync(blocker);
  const before = structuredClone(chat);
  assert.throws(() => begin(store, chat, 'not accepted'), /无法保存对话/);
  assert.deepEqual(chat, before);
  fs.rmdirSync(blocker);
  assert.equal(fs.readFileSync(file, 'utf8'), previous);
  assert.deepEqual(restart().get(chat.id).events, chat.events);

  const first = chat.events[0].requestId;
  for (let i = 0; i < 13; i++) {
    begin(store, chat);
    finish(store, chat);
  }
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(!saved.includes('Earlier answer'));
  const parts = JSON.parse(saved).events.parts;
  assert.equal(parts.length, 2);
  const next = restart(), loaded = next.get(chat.id);
  assert.deepEqual(loaded.events, chat.events);
  next.event(loaded, 'history_checked', {}, first);
  assert.deepEqual(restart().get(chat.id).events, loaded.events);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).events.parts, parts);

  const manifest = fs.readFileSync(file, 'utf8');
  for (const invalid of [parts.slice(1), [...parts].reverse()]) {
    const broken = JSON.parse(manifest);
    broken.events.parts = invalid;
    fs.writeFileSync(file, JSON.stringify(broken));
    assert.throws(() => next.read(chat.id, file));
  }
  fs.writeFileSync(file, manifest);
  fs.writeFileSync(file + '.' + parts[0] + '.part', '[]');
  assert.throws(() => next.read(chat.id, file), /Damaged history part/);
});

test('restart preserves authorization and unresolved writes without automatically confirming, resending or losing progress', t => {
  const { store, restart } = fixture(t);
  const chat = store.create();
  const id = begin(store, chat);
  store.event(chat, 'native', chunk('Partial reply'));
  chat.state = 'waiting_permission';
  store.event(chat, 'permission', { id: 'confirm', options: [{ optionId: 'allow_once' }] });
  const waiting = restart().get(chat.id);
  assert.equal(waiting.state, 'interrupted');
  assert.equal(waiting.events.at(-1).kind, 'permission');
  assert.equal(waiting.requests[id].fingerprint, 'sent-once');
  assert.equal(doubaoReplies(waiting.events, waiting.state)[0].permissions.length, 0);

  chat.state = 'running';
  store.event(chat, 'permission_resolved', { id: 'confirm', optionId: 'allow_once' });
  chat.toolReceipts = { write: { requestId: id, state: 'unknown', digest: 'a'.repeat(64) } };
  const binding = { requestId: id, fileKey: 'document-a', pageId: '1:1' };
  store.event(chat, 'canvas_started', { callId: 'write', writes: true, binding });
  const next = restart();
  assert.ok(next.chats.has(chat.id), 'pending writes are available at startup without an open panel');
  const loaded = next.get(chat.id);
  assert.deepEqual(loaded.toolReceipts, chat.toolReceipts);
  const [interrupted] = doubaoReplies(loaded.events, loaded.state);
  assert.deepEqual([interrupted.requestId, interrupted.status, interrupted.canvas], [id, 'missing_reply', []]);
  loaded.toolReceipts.write.state = 'done';
  next.event(loaded, 'canvas_finished', {
    callId: 'write', state: 'done', reconciled: true, result: { fileKey: binding.fileKey, pageId: binding.pageId, deliverables: [] },
  }, id);
  const [row] = next.list();
  const [reply] = doubaoReplies(loaded.events, loaded.state);
  assert.equal(row.events, undefined);
  assert.equal(reply.steps.at(-1).status, 'completed');
  assert.equal(row.seq,loaded.seq);
  assert.ok(JSON.stringify(loaded.events).includes('Partial reply'));
  assert.equal(restart().chats.size, 0);
});

function legacy(store, time, overrides = {}, prepare) {
  const id = randomUUID(), requestId = randomUUID();
  const chat = {
    id, title: 'Old chat ' + time, renamed: true, createdAt: time, updatedAt: time,
    state: 'done', sessionId: randomUUID(), requestId, permissionMode: 'ask_risky',
    requests: { [requestId]: { state: 'done', fingerprint: 'accepted' } },
    seq: 2, events: [
      { seq: 1, at: time, kind: 'user', requestId, data: { text: 'Hello', selection: { fileKey: 'old-' + time } } },
      { seq: 2, at: time, kind: 'finished', requestId, data: { state: 'done' } },
    ], ...overrides,
  };
  prepare?.(chat);
  const file = join(store.root, id + '.json');
  fs.writeFileSync(file, JSON.stringify(chat));
  return { chat, file };
}

test('legacy migration leaves originals readable, skips isolated corruption, and opens only needed chats on restart', t => {
  const { store, restart } = fixture(t);
  const a = legacy(store, 100, { eventLimitReached: true, limitError: 'Old limit' });
  const b = legacy(store, 200, { nativeSessionId: '56789', permissionMode: 'ask_always' });
  fs.writeFileSync(join(store.root, randomUUID() + '.json'), '{"id":');
  fs.writeFileSync(join(store.root, randomUUID() + '.json'), JSON.stringify(a.chat));
  const migrated = restart();
  assert.equal(migrated.chats.size, 0);
  const list = migrated.list();
  assert.deepEqual(list.map(row => [row.title, row.fileKey]), [[b.chat.title, 'old-200'], [a.chat.title, 'old-100']]);
  const first = migrated.get(a.chat.id);
  assert.ok(migrated.sessionInUse(b.chat.sessionId, first));
  assert.ok(!migrated.sessionInUse(a.chat.sessionId, first));
  assert.equal(first.cwd, join(store.root, 'workspace'));
  assert.equal(first.permissionMode, 'ask_risky');
  assert.ok(!first.eventLimitReached && !first.historyOnly);
  first.title = 'Renamed';
  migrated.save(first);
  assert.deepEqual(migrated.list().map(row => row.id), list.map(row => row.id));
  begin(migrated, first);
  finish(migrated, first);
  assert.deepEqual(JSON.parse(fs.readFileSync(a.file)), a.chat);
  assert.deepEqual(JSON.parse(fs.readFileSync(b.file)), b.chat);
  const next = restart();
  assert.equal(next.list()[0].id, first.id);
  assert.equal(next.get(first.id).sessionId, first.sessionId);
  assert.equal(next.get(b.chat.id).nativeSessionId, '56789');
  assert.deepEqual(restart('unrelated').list(), []);
});

function legacyRead(store, time, change) {
  return legacy(store, time, {}, chat => {
    const { id: chatId, requestId } = chat;
    const binding = { chatId, requestId, fileKey: 'old-' + time, pageId: '1:1' };
    const callId = randomUUID(), key = `example/${chatId}/${requestId}/${callId}`;
    const receipt = { state: 'unknown', requestId, digest: 'a'.repeat(64) };
    const data = { callId, binding, writes: false };
    chat.events.splice(1, 0, { seq: 2, at: time, requestId, kind: 'canvas_started', data });
    chat.events.at(-1).seq = ++chat.seq;
    chat.toolReceipts = { [key]: receipt };
    change?.({ chat, key, receipt, data });
  });
}

test('cache eviction only drops idle chats with a durable copy', t => {
  const { store } = fixture(t);
  const [idle, draft, reading, pending, dirty] = Array.from({length:5}, () => {
    const chat = store.create();
    begin(store, chat);
    finish(store, chat);
    return chat;
  });
  const blank = store.create();
  store.protect({}, [draft.id]);
  pending.toolReceipts = { write:{state:'unknown'} };
  store.save(pending);
  store.event(dirty, 'native', chunk('not saved yet'));
  store.releaseCached(chat => chat === reading, 0);
  assert.equal(store.chats.has(idle.id), false);
  for (const chat of [blank, draft, reading, pending, dirty]) assert.equal(store.get(chat.id), chat);
  assert.deepEqual(store.get(idle.id).events, idle.events);
  assert.equal(store.list().length, 5);
});

test('only an unambiguous read can release an unresolved legacy receipt', t => {
  const { store, restart } = fixture(t);
  const read = legacyRead(store, 1).chat;
  const protectedChats = [
    ({data}) => { delete data.writes; },
    ({data}) => { data.writes = true; },
    ({data}) => { data.binding.requestId = randomUUID(); },
    ({receipt}) => { delete receipt.requestId; },
    ({receipt}) => { receipt.write = { targets: [] }; },
    ({receipt}) => { receipt.result = { deliverables: [{ nodeId: '1:4' }] }; },
    ({chat, key, receipt}) => { chat.toolReceipts = { [key.replace('example', 'other')]: receipt }; },
    ({chat}) => { chat.toolReceipts.unknown = { state: 'unknown' }; },
    ({chat, data}) => { chat.events.push({ ...chat.events[1], seq: ++chat.seq, data: { ...data, writes: true } }); },
  ].map((change, i) => legacyRead(store, i + 2, change).chat);
  const next = restart();
  assert.ok(!next.chats.has(read.id));
  assert.deepEqual(new Set(next.chats.keys()), new Set(protectedChats.map(chat => chat.id)));
});

test('old inspections reopen without the raw payload and keep export links, steps and original files', t => {
  const { store, restart } = fixture(t);
  const text = 'Private node contents';
  function complete({chat, receipt, data}) {
    const { callId, binding } = data, { fileKey, pageId, requestId } = binding;
    const asset = { id: 'b'.repeat(64), name: 'source.png' };
    const result = { fileKey, pageId, results: [
      { id: '1:4', characters: text }, { nodeId: '1:4', fillIndex: 0, asset },
    ] };
    Object.assign(receipt, { state: 'done', result });
    const finished = chat.events.pop();
    // Early images relied on their receipt instead of an explicit canvasCallId.
    chat.events.push({ seq: 3, requestId, kind: 'image', data: asset },
      { seq: 4, requestId, kind: 'canvas_finished', data: { callId, state: 'done', result } },
      { ...finished, seq: 5 });
    chat.seq = 5;
  }
  const { chat, file } = legacyRead(store, 1, complete);
  const uncertain = [
    row => { delete row.data.writes; },
    row => { row.receipt.result.deliverables = [{ nodeId: '1:4' }]; },
    row => { row.chat.events[3].data.reconciled = true; },
    row => { row.receipt.inputCount = 1; },
  ].map((change, i) => legacyRead(store, i + 2, row => { complete(row); change(row); }));
  const expected = doubaoReplies(chat.events, chat.state);
  assert.equal(expected[0].steps[0].images[0].name, 'source.png');
  const next = restart(), opened = next.get(chat.id);
  assert.deepEqual(doubaoReplies(opened.events, opened.state), expected);
  assert.ok(!JSON.stringify(opened).includes(text));
  assert.deepEqual(opened.events[3].data.result.results,
    [{ id: '1:4' }, { nodeId: '1:4', fillIndex: 0, asset: { id: 'b'.repeat(64) } }]);
  for (const row of uncertain) assert.ok(JSON.stringify(next.get(row.chat.id)).includes(text));
  assert.equal(next.file(chat.id), file);
  next.save(opened);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), chat);
  assert.deepEqual(doubaoReplies(restart().get(chat.id).events, chat.state), expected);
});

test('500 conversations evict only the oldest idle one after acceptance, with no resurrection after restart', t => {
  const { store, restart } = fixture(t);
  const { chat: pending } = legacy(store, 1, { toolReceipts: { op: { state: 'unknown' } } });
  const { chat: viewed } = legacy(store, 2);
  const { chat: draft } = legacy(store, 3);
  const { chat: oldest, file } = legacyRead(store, 4, ({receipt}) => { receipt.state = 'pending'; });
  for (let i = 5; i <= 500; i++) legacy(store, i);
  const next = restart();
  assert.equal(next.list().length, 500);
  t.mock.timers.enable({ apis:['setTimeout'] });
  const panel = {}, other = { viewId:'panel' };
  next.protect(panel, [viewed.id]);
  next.protect(other, [draft.id]);
  next.release(other, true);
  const fresh = next.create();
  assert.equal(next.list().length, 500);
  assert.equal(restart().has(fresh.id), false);
  begin(next, fresh);
  assert.equal(next.list().length, 500);
  assert.ok(!next.has(oldest.id));
  for (const id of [pending.id, viewed.id, draft.id, fresh.id]) assert.ok(next.has(id));
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), oldest);
  const replacement = { viewId:other.viewId };
  next.protect(replacement, [draft.id]);
  next.release(other, true);
  t.mock.timers.tick(60_000);
  begin(next, next.create());
  assert.ok(next.has(draft.id), 'a delayed close did not remove the new draft lease');
  next.release(replacement, true);
  t.mock.timers.tick(60_000);
  begin(next, next.create());
  assert.ok(!next.has(draft.id), 'an abandoned panel eventually releases its draft');
  fs.writeFileSync(next.indexFile, '{broken');
  const rebuilt = restart();
  assert.equal(rebuilt.list().length, 500);
  assert.ok(!rebuilt.has(oldest.id));
  assert.equal(rebuilt.get(fresh.id).state, 'interrupted');

  const all = rebuilt.list().map(row => row.id);
  rebuilt.protect(panel, all);
  const extra = rebuilt.create();
  begin(rebuilt, extra);
  assert.equal(rebuilt.list().length, 501);
  rebuilt.protect(panel, all.filter(id => id !== viewed.id));
  assert.equal(rebuilt.list().length, 500);
  assert.ok(rebuilt.has(extra.id) && !rebuilt.has(viewed.id));
  rebuilt.release(panel);
});

test('older pages contain complete requests, including corrections delivered after newer replies', t => {
  const { store } = fixture(t);
  const chat = store.create();
  // Pagination works on live events. Persistence is exercised by the restart cases.
  t.mock.method(store, 'save', () => {});
  const ids = [];
  for (let i = 0; i < 27; i++) {
    ids.push(begin(store, chat, String(i)));
    store.event(chat, 'native', chunk('Part'));
    store.event(chat, 'native', chunk(' two'));
    finish(store, chat);
  }
  const sessions = {}, rows = new Map();
  const reset = snapshot => rememberEvents(sessions, rows, chat.id, snapshot.events, { ...snapshot, reset:true });
  const session = reset(structuredClone(store.snapshot(chat)));
  while (session.before) prependPage(session, structuredClone(store.page(chat, session.before)));
  session.draft.prompt = 'not sent';
  const params = new URL(journalRoute(chat.id, session), 'http://localhost').searchParams;
  const loaded = { from: Number(params.get('from')), through: Number(params.get('through')) };
  store.event(chat, 'native_history', {
    sessionId: chat.sessionId, tools: [], answers: [{ messageId: 'other', text: 'First', final: true }],
  }, ids[0]);
  const recent = store.snapshot(chat);
  assert.equal(recent.seq, chat.seq);
  assert.ok(recent.before > 0);
  assert.deepEqual(recent.events.filter(e => e.kind === 'user').map(e => e.requestId), ids.slice(-12));
  assert.ok(!recent.events.some(e => e.requestId === ids[0]));
  assert.equal(recent.requests, undefined);
  const evidence = chat.events.filter(e => e.requestId === ids[0] && ['user','started','finished'].includes(e.kind));
  assert.deepEqual(store.snapshot(chat, ids[0]).requests, { [ids[0]]: { state:'done', events:evidence } });
  assert.deepEqual(store.snapshot(chat, randomUUID()).requests, {});
  const middle = store.page(chat, recent.before);
  const first = store.page(chat, middle.before);
  assert.equal(first.before, undefined);
  assert.equal(first.events.at(-1).kind, 'native_history');
  const all = [...first.events, ...middle.events, ...recent.events].sort((a, b) => a.seq - b.seq);
  assert.deepEqual(all, chat.events);
  const resumed = store.snapshot(chat, undefined, Number(params.get('after')), loaded);
  assert.deepEqual(resumed.refreshed, chat.events.filter(e => e.requestId === ids[0]));
  reset(resumed);
  assert.deepEqual(session.events, all);
  assert.equal(session.before, undefined);
  store.event(chat, 'canvas_finished', { reconciled:true, state:'done', callId:randomUUID() }, ids[1]);
  const restarted = store.updates(chat, 0, loaded);
  assert.equal(restarted.reset, true);
  reset(restarted);
  assert.deepEqual(session.events, chat.events);
  assert.equal(session.draft.prompt, 'not sent');
  assert.equal(session.cursor, chat.seq);
  assert.deepEqual(doubaoReplies(all, chat.state).map(r => r.requestId), ids);
});
