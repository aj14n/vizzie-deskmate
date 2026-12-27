import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { historyRecovery } from '../bridge/doubao-history.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';
import { rememberEvents, sessionReplies } from '../src/doubao-session.js';

const text = (messageId, value, sessionUpdate = 'agent_message_chunk') => ({
  sessionUpdate, messageId, content: { type: 'text', text: value },
});
const user = (id, value) => text(id, value, 'user_message_chunk');
const tool = (status, id = 'delegate') => ({ sessionUpdate: 'tool_call', toolCallId: id, status });

function fixture(t, chat = { sessionId: 'bound', cwd: '/test', requests: {}, state: 'done', events: [], seq: 0 }, canReplay = () => true) {
  const signals = new EventEmitter();
  const corrections = [];
  let reads = 0, closes = 0, accountMatches = true;
  const event = (requestId, kind, data) => chat.events.push({ requestId, kind, data, seq: ++chat.seq });
  const history = historyRecovery({
    delays: [0], sameAccount: async () => accountMatches, idle: () => true, canReplay,
    append(_, correction) {
      corrections.push(correction);
      if (correction.progress !== undefined) event(correction.requestId,'history_progress',{running:correction.progress});
      else event(correction.requestId, correction.checked ? 'history_checked' : 'native_history', correction.data || {});
      return true;
    },
    createClient() {
      reads++;
      const events = new EventEmitter();
      return Object.assign(events, {
        async start() {},
        async load(sessionId, cwd, servers) {
          assert.equal(sessionId, chat.sessionId);
          assert.equal(cwd, chat.cwd);
          assert.deepEqual(servers, []);
          const { promise, resolve } = Promise.withResolvers();
          const emit = update => events.emit('notification', {
            method: 'session/update', params: { sessionId, update },
          });
          signals.emit('read', { emit, resolve });
          return promise;
        },
        close() { closes++; signals.emit('closed'); return true; },
      });
    },
  });
  t.after(() => history.close());
  function send(id, prompt, stream, reason) {
    event(id, 'user', { text: prompt });
    const turn = { chat };
    history.begin(turn);
    event(id, 'started', { sessionId: chat.sessionId, verifyHistory: turn.verifyHistory });
    for (const update of stream) event(id, turn.verifyHistory ? 'native_pending' : 'native', update);
    const pending = history.pendingReply(chat, id, 'done', reason);
    event(id, 'finished', { ...pending, state: 'done', stopReason: 'end_turn' });
    return turn;
  }
  async function read(reopen = false) {
    const pending = once(signals, 'read');
    history.schedule(chat, { reopen });
    return (await pending)[0];
  }
  async function replay(updates, reopen = false) {
    const { emit, resolve } = await read(reopen);
    for (const update of updates) emit(update);
    resolve({});
    await new Promise(setImmediate);
  }
  // The production scheduler deliberately unrefs delays.
  const timer = setTimeout(() => {}, 3000);
  t.after(clearTimeout.bind(null, timer));
  return { chat, corrections, send, read, replay, history, closed: () => once(signals, 'closed'),
    switchAccount: () => { accountMatches = false; }, get reads() { return reads; }, get closes() { return closes; } };
}

test('a foreground prompt never waits for an earlier reader, and late messages keep the original request ID', async t => {
  const f = fixture(t);
  f.send('first', 'Design a card', [tool('in_progress'), text('note', 'Started'), tool('failed')]);
  const blocked = await f.read();
  const closed = f.closed();
  const turn = f.send('second', '7 + 8?', [text('stale', 'Other work'), text('answer', '15')]);
  assert.equal(turn.verifyHistory, true);
  await closed;
  blocked.emit(user('user1', 'Design a card'));
  blocked.emit(text('old', 'Ignore'));
  blocked.resolve({});
  await f.replay([user('user1', 'Design a card'), tool('completed'), text('note', 'Started'),
    text('card', 'Your card'), user('user2', '7 + 8?'), text('answer', '15')]);
  assert.deepEqual(f.corrections.map(({ requestId, data }) => [requestId, data.answers.map(a => a.text)]),
    [['first', ['Your card']], ['second', ['15']]]);
  f.history.schedule(f.chat);
  assert.equal(f.reads, 2);
});

test('streaming history ignores large unrelated messages and recovers after more than 40000 updates', async t => {
  const f = fixture(t);
  f.send('known', 'Earlier', [text('confirmed', 'Visible')]);
  f.send('missing', 'Later', [tool('in_progress')]);
  const { emit, resolve } = await f.read();
  emit(user('a', 'Earlier'));
  emit(text('unneeded', 'x'.repeat(9 * 1024 * 1024)));
  emit(user('b', 'Later'));
  emit(tool('completed'));
  for (let i = 0; i < 40001; i++) emit(text('answer', '好'));
  resolve({});
  await new Promise(setImmediate);
  assert.equal(f.corrections.length, 1);
  assert.equal(f.corrections[0].requestId, 'missing');
  assert.deepEqual(f.corrections[0].data.answers.map(a => a.text), ['好'.repeat(40001)]);
});

test('an account change during read cannot publish into the old conversation', async t => {
  const f = fixture(t);
  f.send('missing', 'Later', [tool('failed')]);
  const { emit, resolve } = await f.read();
  emit(user('a', 'Later')); emit(tool('completed')); emit(text('answer', 'Untrusted'));
  f.switchAccount();
  const closed = f.closed();
  resolve({});
  await closed;
  await new Promise(setImmediate);
  assert.deepEqual(f.corrections, []);
});

test('a legacy shared workspace never advertises or starts replay, but keeps live reply ownership checks', async t => {
  const f = fixture(t, undefined, () => false);
  f.send('first', 'Make a card', [tool('failed')]);
  assert.equal(f.chat.events.at(-1).data.checkingReplyUntil, undefined);
  f.history.schedule(f.chat, { reopen: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.reads, 0);
  const turn = f.send('second', '7 + 8?', [text('answer', '15')], 'end_turn');
  assert.equal(turn.verifyHistory, true);
  assert.equal(f.chat.events.at(-1).data.liveReplyId, 'answer');
});

test('a stuck load exhausts the original deadline, closes once and allows a new read only on reopen', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  f.send('first', 'Make a card', [tool('failed')]);
  const until = f.chat.events.at(-1).data.checkingReplyUntil;
  t.mock.timers.tick(89_000);
  const pending = f.read();
  t.mock.timers.tick(1);
  const stuck = await pending;
  t.mock.timers.tick(until - Date.now() - 1);
  await new Promise(setImmediate);
  assert.deepEqual(f.corrections, []);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(f.closes, 1);
  assert.deepEqual(f.corrections, [{ requestId: 'first', checked: true }]);
  f.history.schedule(f.chat);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(f.reads, 1);
  const reopen = f.read(true);
  t.mock.timers.tick(1);
  const retry = await reopen;
  for (const [reader, answer] of [[stuck, 'Stale'], [retry, 'Card']]) {
    reader.emit(user('u', 'Make a card'));
    reader.emit(tool('completed'));
    reader.emit(text('result', answer));
    reader.resolve({});
  }
  await new Promise(setImmediate);
  assert.deepEqual(f.corrections.slice(1).map(c => c.data.answers[0].text), ['Card']);
});

test('the timeout cannot append a marker on behalf of a changed account', async t => {
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  f.send('first', 'Make a card', [tool('failed')]);
  const pending = f.read();
  t.mock.timers.tick(1);
  const stuck = await pending;
  f.switchAccount();
  t.mock.timers.tick(90_000);
  await new Promise(setImmediate);
  stuck.resolve({});
  await new Promise(setImmediate);
  assert.deepEqual(f.corrections, []);

  const restored = fixture(t, structuredClone(f.chat));
  restored.history.schedule(restored.chat);
  t.mock.timers.tick(1);
  await new Promise(setImmediate);
  assert.equal(restored.reads, 0);
  const reopen = restored.read(true);
  t.mock.timers.tick(1);
  (await reopen).resolve({});
  await new Promise(setImmediate);
  assert.deepEqual(restored.corrections, [{ requestId: 'first', checked: true }]);
});

test('overlapping replay keeps a uniquely matched follow-up and never attaches an unseen trailing output to it', async t => {
  const f = fixture(t);
  f.send('first', 'Make a card', [text('notice', 'Started'), tool('failed')]);
  f.send('second', '7 + 8?', [text('answer', '15')]);
  await f.replay([user('u1', 'Make a card'), tool('completed'), text('notice', 'Started'),
    user('u2', '7 + 8?'), text('answer', '15'), text('late', 'Card')]);
  assert.deepEqual(f.corrections.filter(c => c.data).map(c => [c.requestId, c.data.answers.map(a => a.text)]),
    [['second', ['15']]]);
});

test('replay can reassign a late answer that ended the next live stream', async t => {
  const f = fixture(t);
  f.send('first', 'Make a card', [tool('failed'), text('notice','Started')]);
  f.send('second', '7 + 8?', [text('answer','15')], 'end_turn');
  f.send('third', '8 + 9?', [text('card','Card is ready')], 'end_turn');
  const sessions = {}, panel = rememberEvents(sessions,new Map(),'chat',structuredClone(f.chat.events));
  const bodies = replies => replies.map(turn => turn.body.map(row => row.text));
  assert.deepEqual(bodies(sessionReplies(panel)).at(-1), ['Card is ready']);
  const first = [user('u1','Make a card'), tool('completed'), text('notice','Started'), text('card','Card is ready')];
  for (const replay of [first, [...first, user('u2','7 + 8?'), text('answer','15'), user('u3','8 + 9?'), text('sum','17')]]) {
    await f.replay(replay, true);
    const expected = [['Started','Card is ready'], ['15'], replay === first ? [] : ['17']];
    assert.deepEqual(bodies(doubaoReplies(f.chat.events, f.chat.state)),expected);
    panel.restarting = true;
    rememberEvents(sessions,new Map(),'chat',f.chat.events,{...f.chat,reset:true});
    assert.deepEqual(bodies(sessionReplies(panel)),expected);
  }
});

test('a follow-up can still be verified when a previous load recovered only the first answer', async t => {
  const f = fixture(t);
  f.send('first', 'Make a card', [text('note', 'Started'), tool('failed')]);
  f.send('second', '7 + 8?', [text('answer', '15')]);
  const original = [user('u1', 'Make a card'), tool('completed'), text('note', 'Started'), text('card', 'Here')];
  await f.replay(original);
  await f.replay([...original, user('u2', '7 + 8?'), text('answer', '15')], true);
  assert.deepEqual(f.corrections.filter(row => row.data).map(row => row.requestId), ['first', 'second']);
});

test('exhausted checks stay dormant on ordinary turns and retry once on explicit reopen', async t => {
  const f = fixture(t);
  f.send('first', 'Make a card', [tool('failed'), text('note', 'Started')]);
  await f.replay([]);
  f.send('normal', '7 + 8?', [text('answer', '15')], 'end_turn');
  f.history.schedule(f.chat);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.reads, 1);
  await f.replay([user('u1', 'Make a card'), tool('completed'), text('card', 'Your card')], true);
  assert.equal(f.reads, 2);
  assert.deepEqual(f.corrections.filter(c => c.data).map(c => c.requestId), ['first']);
});

test('direct follow-up confirmation excludes reused output, mixed streams and outstanding tools', t => {
  for (const [stream, trusted] of [
    [[text('answer', '1'), text('answer', '5')], true],
    [[text('note', '15')], false],
    [[text('other', 'Started')], false],
    [[text('late', 'Other work'), text('answer', '15')], false],
    [[tool('failed'), text('answer', '15')], false],
    [[text(undefined, '15')], false],
  ]) {
    const f = fixture(t);
    f.send('first', 'Make a card', [tool('failed'), text('note', 'Started')]);
    f.send('next', '7 + 8?', stream, 'end_turn');
    const finished = f.chat.events.at(-1).data;
    assert.equal(finished.liveReplyId, trusted ? 'answer' : undefined);
    assert.equal(!!finished.checkingReplyUntil, !trusted);
  }
});

test('a recovered interrupted request stays resolved on restart and ambiguous gaps stay empty', async t => {
  const chat = {
    sessionId: 'bound', cwd: '/test', state: 'interrupted', requests: { a: { state: 'interrupted' } },
    seq: 2, events: [
      { seq: 1, kind: 'user', requestId: 'a', data: { text: 'Make a card' } },
      { seq: 2, kind: 'started', requestId: 'a', data: { sessionId: 'bound' } },
    ],
  };
  const incomplete = fixture(t, structuredClone(chat));
  await incomplete.replay([user('u', 'Make a card'), text('first', 'Draft'), text('other', 'Another result')]);
  assert.deepEqual(incomplete.corrections, [{ requestId: 'a', checked: true }]);

  const f = fixture(t, chat);
  await f.replay([user('u', 'Make a card'), text('first', 'Card')]);
  assert.equal(f.corrections[0].data.answers[0].text, 'Card');
  const restarted = fixture(t, structuredClone(chat));
  restarted.history.schedule(restarted.chat, { reopen: true });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(restarted.reads, 0);
});
