import test from 'node:test';
import assert from 'node:assert/strict';
import { hasSubmission, mergeHistory, needsRecovery, rememberEvents, restoreInput } from '../src/doubao-session.js';
import { runPanel } from './doubao-panel-browser.js';

const event = (seq, kind, data = {}, requestId = 'first') => ({ seq, kind, data, requestId, at: seq });
const user = event(1, 'user', { text: 'First' }), started = event(2, 'started');
const done = event(3, 'finished', { state: 'done' });

test('only contiguous messages appear, live or replayed, and a restart may change state at the same cursor', () => {
  const sessions = {}, chats = [{ id: 'A', seq: 0 }];
  const session = rememberEvents(sessions, chats, 'A', [user, done], { seq: 3, state: 'done' });
  assert.deepEqual(session.events, [user]);
  assert.equal(session.state, 'connecting');
  assert.equal(needsRecovery(session, 1, 1), true);
  rememberEvents(sessions, chats, 'A', [started, user, done]);
  assert.deepEqual(session.events, [user, started, done]);
  assert.equal(needsRecovery(session, 3, 3), false);
  assert.equal(needsRecovery(session, 3, 4), true);
  const second = event(4, 'user', { text: 'Next' }, 'second');
  rememberEvents(sessions, chats, 'A', [second, event(5, 'started', {}, 'second')]);
  rememberEvents(sessions, chats, 'A', [done], { seq: 3, state: 'done' });
  assert.equal(session.state, 'running');
  const [row] = mergeHistory(chats, [{ id: 'A', seq: 3, state: 'done' }], sessions);
  assert.equal(row.seq, 5);
  assert.equal(row.state, 'running');
  assert.equal(row.latestOutcome.requestId, 'second');
  assert.equal(row.latestOutcome.reply, null);
  rememberEvents(sessions, chats, 'A', [], { seq: 5, state: 'interrupted' });
  assert.equal(session.state, 'interrupted');
  assert.equal(chats[0].state, 'interrupted');
});

test('unopened chats accept newer summaries and old connectors use timestamps', () => {
  const sessions = {}, stale = { id: 'B', seq: 31, latestOutcome: { canvas: 'uncertain' } };
  const updated = { ...stale, seq: 32, latestOutcome: { canvas: 'verified' } };
  const a = rememberEvents(sessions, [], 'A', [user, started]);
  rememberEvents(sessions, [], 'B', [event(32, 'canvas_finished', { reconciled: true }, 'other')]);
  const rows = mergeHistory([stale], [updated, stale, { id: 'A', updatedAt: 5, state: 'done' },
    { id: 'A', updatedAt: 4, state: 'running' }], sessions);
  assert.deepEqual(rows.find(row => row.id === 'B'), updated);
  assert.equal(rows.find(row => row.id === 'A').state, 'done');
  assert.deepEqual(a.events, [user, started]);
});

test('a missing request is safe to submit only after a complete, current read', () => {
  const session = rememberEvents({}, [], 'A', [user]);
  const empty = { seq: 1, requests: {} };
  assert.equal(hasSubmission(session, empty, 'first', 1), true);
  assert.equal(hasSubmission(session, { seq: 1, requests: { next: {} } }, 'next', 1), true);
  assert.equal(hasSubmission(session, empty, 'next', 1), false);
  for (const read of [{ seq: 1 }, { ...empty, seq: 2 }, { ...empty, seq: 0 }]) {
    assert.throws(() => hasSubmission(session, read, 'next', 1), /无法确认/);
  }
  assert.throws(() => hasSubmission(session, empty, 'next', 2), /无法确认/);
});

const input = { prompt: 'a  b', skill: 'poster', skillOffset: 2, attachments: [{ id: 'file', data: 'eA==' }], detached: true };
const attempt = { ...input, requestId: 'first', fileKey: 'file', pageId: '1' };

test('a start or a rejection never overwrites a newer edit or another conversation', () => {
  for (const edit of [{ prompt: 'later' }, { skillOffset: 1 }, { attachments: [{ id: 'other' }] }, { detached: false }]) {
    const sessions = {};
    const { draft } = rememberEvents(sessions, [], 'A', []);
    Object.assign(draft, input, { attempt }, edit);
    rememberEvents(sessions, [], 'B', [started]);
    assert.deepEqual(draft.attempt, attempt);
    rememberEvents(sessions, [], 'A', [user, started, event(3, 'finished', { state: 'failed', rejected: true })]);
    for (const key of Object.keys(edit)) assert.deepEqual(draft[key], edit[key]);
    const next = {};
    restoreInput(next, draft.rejected.first);
    assert.deepEqual(next, input);
  }
});

test('only definite failures return input to the editor, without broadening permissions', () => {
  for (const [events, restore] of [
    [[event(2, 'finished', { state: 'failed' })], true],
    [[started, event(3, 'finished', { state: 'failed', rejected: true })], true],
    [[started, event(3, 'finished', { state: 'failed', historyOnly: true })], true],
    [[started, event(3, 'finished', { state: 'interrupted' })], false],
    [[started, done], false],
  ]) {
    const sessions = {};
    const { draft } = rememberEvents(sessions, [], 'A', []);
    Object.assign(draft, input, { attempt, sending: Symbol(), permissionMode: 'ask_always' });
    rememberEvents(sessions, [], 'A', [user]);
    assert.equal(draft.sending, undefined);
    rememberEvents(sessions, [], 'A', events);
    assert.equal(draft.permissionMode, 'ask_always');
    assert.equal(draft.historyOnly, events.at(-1).data.historyOnly);
    assert.deepEqual(draft.restored, restore ? ['first'] : undefined);
    assert.deepEqual(draft.retry, restore ? attempt : undefined);
    assert.equal(draft.submitted, undefined);
    assert.equal(draft.attempt, undefined);
    const { prompt, attachments, skill, skillOffset, detached } = draft;
    assert.deepEqual({ prompt, attachments, skill, skillOffset, detached }, restore ? input :
      { prompt: '', attachments: [], skill: '', skillOffset: undefined, detached: undefined });
    // Reopening the journal alone must not hide old failures.
    const reopened = rememberEvents({}, [], 'A', sessions.A.events);
    assert.equal(reopened.draft.restored, undefined);
  }
});

async function reconnectingPanel({ native }) {
  const first = Promise.withResolvers(), sent = [], sockets = [], host = [];
  const event = (seq, kind, data = {}) => ({ seq, kind, data, requestId: 'first', at: seq });
  const a = { id: 'A', title: 'Chat A', updatedAt: 2, seq: 2, state: 'running',
    events: [event(1, 'user', { text: 'history\n'.repeat(85) }), event(2, 'started')] };
  const b = { id: 'B', title: 'Chat B', updatedAt: 1, seq: 0, state: 'idle', events: [] };
  window.postMessage = ({ pluginMessage }) => {
    if (pluginMessage?.type === 'init') native({ ...pluginMessage, protocol: 4, receiptLookup: 1, config: { token: 'test', chatId: 'A' } });
    else if (pluginMessage) host.push(pluginMessage);
  };
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { sockets.push(this); first.resolve(this); }
    send(data) { sent.push(JSON.parse(data)); }
    receive(message) { return this.onmessage({ data: JSON.stringify(message) }); }
    close() { this.onclose(); }
  };
  const reply = data => ({ ok: true, json: async () => structuredClone(data) });
  const read = path => {
    if (path === '/health') return reply({ product: 'vizzie-deskmate', connected: true });
    if (path === '/capabilities') return reply({ connected: true, canvas: { protocol: 4 },
      models: [{ id: 'test', efforts: ['medium'] }], preferred: { model: 'test', effort: 'medium' } });
    if (path === '/chats') return reply([a, b]);
    return reply(path === '/chats/A' ? a : b);
  };
  window.fetch = url => read(new URL(url).pathname);
  return { socket: await first.promise, sent, sockets, host, event, a, reply, read };
}

test('recovery retries the missing prefix and keeps the canvas connected', t => runPanel(t, async ({
  $, tick, check, socket, sent, sockets, host, event, a, reply, read,
}) => {
  const reads = [];
  const missing = [event(3, 'finished', { state: 'done' }), event(4, 'session')];
  a.seq = 5;
  a.state = 'done';
  window.fetch = async (url, { signal }) => {
    const { pathname, search } = new URL(url);
    if (pathname === '/chats' && reads.length === 1) throw Error('list offline');
    if (pathname !== '/chats/A/events') return read(pathname);
    const n = reads.push({ time: performance.now(), search });
    if (n === 1) return new Promise((_, reject) => signal.onabort = () => reject(Error('hung read')));
    if (n === 2 || n === 7) return reply({ seq: 4, state: 'done', events: missing });
    if (n < 7) throw Error('events offline');
    return reply({ seq: 5, state: 'done', events: [event(5, 'session')] });
  };
  await socket.receive({ type: 'ready' });
  await socket.receive({ type: 'event', chatId: 'A', event: event(4, 'session') });
  await socket.receive({ type: 'canvas_receipt_lookup', lookupId: 'check' });
  // Chrome advances virtual time through a timeout, a list failure and failed replays.
  await tick(29000);
  check($('#btn-new-chat').disabled && host.some(m => m.lookupId === 'check'), 'incomplete replay must still allow canvas recovery');
  await tick(8000);
  check(!$('#btn-new-chat').disabled && sockets.length === 1 && reads.length === 8, 'replay never caught up');
  check(sent.filter(m => m.type === 'received').length === 1, 'wrong live receipt count');
  [5500, 1000, 2000, 4000, 8000, 8000, 8000].forEach((delay, i) => {
    const delta = reads[i + 1].time - reads[i].time;
    check(Math.abs(delta - delay) < 200, 'recovery delay ' + delta);
    check(reads[i].search === '?after=2', 'skipped the missing message');
  });
  check(reads.at(-1).search === '?after=4', 'retried from the wrong cursor');

  await socket.receive({ type: 'event', chatId: 'B', event: event(32, 'canvas_finished', { reconciled: true }),
    summary: { id: 'B', title: 'Recovered', state: 'failed', seq: 32, updatedAt: 32 } });
  await tick();
  check($('[data-chat-id=B]').textContent.includes('Recovered') && $('.user-text').textContent.includes('history'),
    'background summary did not update independently');
}, reconnectingPanel));

test('disconnect and navigation retire obsolete reads while preserving the draft and reading position', t => runPanel(t, async ({
  $, tick, native, check, socket, sent, sockets, host, event, a, reply, read,
}) => {
  let writes = 0, stale, signal, opening;
  const snapshot = () => host.findLast(m => m.type === 'snapshot');
  const late = { seq: 3, state: 'running', events: [event(3, 'started')] };
  window.fetch = (url, options) => {
    const { pathname } = new URL(url);
    if (pathname === '/chats/A/turn') writes++;
    if (pathname === '/chats' && stale) return stale.promise.then(() => reply([{ ...a, id: 'stale' }]));
    if (pathname === '/chats/A' && opening) return opening.promise;
    if (pathname === '/chats/A/events') {
      signal = options.signal;
      return stale?.promise || reply({ ...a, events: [] });
    }
    return read(pathname);
  };

  a.state = 'done';
  await socket.receive({ type: 'ready' });
  await tick();
  const editor = $('[role=textbox]');
  editor.textContent = 'unsent';
  editor.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  $('#send-btn').click();
  socket.close();
  native({ ...snapshot(), selection: { pageId: 'old' } });
  await tick(2100);
  check(snapshot() && !writes && editor.textContent === 'unsent', 'a retired selection reached dispatch');

  // A newer connection can report an interruption at the same event number.
  const old = Promise.withResolvers();
  stale = old;
  await sockets[1].receive({ type: 'ready' });
  sockets[1].close();
  check(signal.aborted, 'disconnect left a read active');
  stale = undefined;
  a.state = 'interrupted';
  await tick(2100);
  await sockets[2].receive({ type: 'ready' });
  await sockets[1].receive({ type: 'event', chatId: 'A', event: event(3, 'started') });
  old.resolve(reply(late));
  await tick();
  check(!$('#stop-btn') && !$('#send-btn').disabled, 'stale connection changed the turn');

  const log = $('#messages-area');
  check(log.scrollTop > 0, 'did not follow the conversation');
  log.scrollTop = 0;
  log.dispatchEvent(new Event('scroll'));
  const prior = Promise.withResolvers();
  stale = prior;
  await sockets[2].receive({ type: 'event', chatId: 'A', event: event(4, 'session') });
  $('#history-drawer-btn').click();
  await tick();
  check($('[data-chat-id="A"] [aria-label="连接中断"]'), 'restart state missing');
  stale = undefined;
  opening = Promise.withResolvers();
  $('[data-chat-id="A"]').click();
  $('[data-chat-id="B"]').click();
  await tick();
  check(signal.aborted, 'navigation left a read active');
  prior.resolve(reply(late));
  opening.resolve(reply(a));
  opening = undefined;
  await tick();
  check(sent.filter(m => m.type === 'chat_view').at(-1).chatId === 'B' && !$('#stop-btn')
    && !$('.vd-turns') && !$('[data-chat-id=stale]') && !$('#btn-new-chat').disabled, 'old reads affected another chat');

  a.events.push(event(3, 'session'), event(4, 'session'));
  a.seq = 4;
  $('#history-drawer-btn').click();
  await tick();
  $('[data-chat-id="A"]').click();
  await tick();
  check(log.scrollTop === 0 && editor.textContent === 'unsent', 'switch lost reading position or draft');
  $('#send-btn').click();
  native({ ...snapshot(), selection: { pageId: 'current' } });
  await tick();
  check(writes === 1 && log.scrollTop > 0, 'explicit send did not resume following');
}, reconnectingPanel));
