import test from 'node:test';
import assert from 'node:assert/strict';
import { groupHistory, beginDelivery, pendingInput, retryInput, unconfirmed, canRewind, prependPage, hasSubmission, recentChats, releaseIdleSessions, replaceHistory, setSummary, needsRecovery, rememberEvents, sessionReplies } from '../src/doubao-session.js';

const history = (...rows) => new Map(rows.map(row => [row.id, row]));
const event = (seq, kind, data = {}, requestId = 'first') => ({ seq, kind, data, requestId, at: seq });
const user = event(1, 'user', { text: 'First' }), started = event(2, 'started');
const done = event(3, 'finished', { state: 'done' });

test('only contiguous messages appear, live or replayed, and a restart may change state at the same cursor', () => {
  const sessions = {}, chats = history({ id: 'A', seq: 0 });
  const session = rememberEvents(sessions, chats, 'A', [user], { seq: 1, state: 'connecting' });
  rememberEvents(sessions, chats, 'A', [done], { seq: 3, state: 'done' });
  assert.deepEqual(session.events, [user]);
  assert.equal(session.state, 'connecting');
  assert.equal(needsRecovery(session, 1, 1), true);
  rememberEvents(sessions, chats, 'A', [started, user, done]);
  assert.deepEqual(session.events, [user, started, done]);
  assert.equal(session.state, 'done');
  assert.equal(needsRecovery(session, 3, 3), false);
  assert.equal(needsRecovery(session, 3, 4), true);
  const second = event(4, 'user', { text: 'Next' }, 'second');
  rememberEvents(sessions, chats, 'A', [second, event(5, 'started', {}, 'second')], { seq: 5, state: 'running' });
  rememberEvents(sessions, chats, 'A', [done], { seq: 3, state: 'done' });
  assert.equal(session.state, 'running');
  setSummary(chats, { id: 'A', seq: 3, state: 'done' });
  const row = chats.get('A');
  assert.equal(row.seq, 5);
  assert.equal(row.state, 'running');
  assert.equal(row.updatedAt, second.at);
  assert.equal(sessionReplies(session).at(-1).status, null);
  rememberEvents(sessions, chats, 'A', [], { seq: 5, state: 'interrupted' });
  assert.equal(session.state, 'interrupted');
  assert.equal(chats.get('A').state, 'interrupted');
});

test('unopened chats use the journal sequence even when timestamps disagree', () => {
  const sessions = {}, stale = { id: 'B', seq: 31, state: 'running' };
  const updated = { ...stale, seq: 32, state: 'done' };
  const a = rememberEvents(sessions, new Map(), 'A', [user, started]);
  rememberEvents(sessions, new Map(), 'B', [event(32, 'canvas_finished', { reconciled: true }, 'other')]);
  const rows = history(stale);
  replaceHistory(rows, [updated, stale, { id: 'A', seq: 5, updatedAt: 4, state: 'done' }, { id: 'A', seq: 4, updatedAt: 5, state: 'running' }]);
  assert.deepEqual(rows.get('B'), updated);
  assert.equal(rows.get('A').state, 'done');
  assert.deepEqual(a.events, [user, started]);
  const chats = history({id:'A', seq:2, updatedAt:1}, {id:'B', seq:32, updatedAt:4});
  rememberEvents(sessions,chats,'A',[done,event(4,'history_progress',{running:true})], {seq:4,state:'done'});
  assert.equal(chats.get('A').updatedAt,done.at);
  rememberEvents(sessions,chats,'A',[event(5,'history_progress',{running:false})]);
  assert.deepEqual(recentChats(chats).map(row=>row.id),['B','A']);
});

test('a missing request is safe to submit only after a complete, current read', () => {
  const session = rememberEvents({}, new Map(), 'A', [user]);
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
    const { draft } = rememberEvents(sessions, new Map(), 'A', []);
    Object.assign(draft, input, edit);
    beginDelivery(draft, attempt);
    rememberEvents(sessions, new Map(), 'B', [started]);
    assert.equal(unconfirmed(draft).requestId, attempt.requestId);
    rememberEvents(sessions, new Map(), 'A', [user, started, event(3, 'finished', { state: 'failed', rejected: true })]);
    for (const key of Object.keys(edit)) assert.deepEqual(draft[key], edit[key]);
    assert.deepEqual(sessions.A.events[0], user);
    assert.equal(draft.restored, undefined);
    assert.equal(draft.delivery, undefined);
  }
});

test('only definite failures return input to the editor, without broadening permissions', () => {
  for (const [events, restore] of [
    [[event(2, 'finished', { state: 'failed' })], true],
    [[started, event(3, 'finished', { state: 'failed', rejected: true })], true],
    [[started, event(3, 'finished', { state: 'failed', historyOnly: true })], false],
    [[started, event(3, 'finished', { state: 'interrupted' })], false],
    [[started, done], false],
  ]) {
    const sessions = {};
    const { draft } = rememberEvents(sessions, new Map(), 'A', []);
    Object.assign(draft, input, { sending: 'pending', permissionChoice: {mode:'ask_always'} });
    beginDelivery(draft, attempt);
    rememberEvents(sessions, new Map(), 'A', [user]);
    assert.equal(unconfirmed(draft), undefined);
    assert.equal(pendingInput(draft).requestId, attempt.requestId);
    assert.equal(draft.sending, undefined);
    assert.equal(draft.prompt, '', 'preparation leaves an editable draft');
    assert.deepEqual(draft.attachments, []);
    rememberEvents(sessions, new Map(), 'A', events);
    assert.equal(draft.permissionChoice.mode, 'ask_always');
    assert.equal(draft.historyOnly, events.at(-1).data.historyOnly);
    assert.deepEqual(draft.restored, restore ? ['first'] : undefined);
    assert.deepEqual(retryInput(draft), restore ? { ...attempt, phase:'retry' } : undefined);
    assert.equal(pendingInput(draft), undefined);
    assert.equal(unconfirmed(draft), undefined);
    const { prompt, attachments, skill, skillOffset, detached } = draft;
    assert.deepEqual({ prompt, attachments, skill, skillOffset, detached }, restore ? input :
      { prompt: '', attachments: [], skill: '', skillOffset: undefined, detached: undefined });
    // Reopening the journal alone must not hide old failures.
    const reopened = rememberEvents({}, new Map(), 'A', sessions.A.events);
    assert.equal(reopened.draft.restored, undefined);
  }
});

test('compacted snapshots preserve older pages, the draft and newer live events', () => {
  const sessions = {}, rows = history({ id: 'A', title: 'Existing', seq: 90 });
  const latest = [event(80, 'user', { text: 'Latest' }, 'second'), event(85, 'started', {}, 'second')];
  const late = event(91, 'finished', { state: 'done' }, 'second');
  const chat = rememberEvents(sessions, rows, 'A', [late], {seq:91,state:'done'});
  chat.draft.prompt = 'unsent';
  rememberEvents(sessions, rows, 'A', latest, { reset: true, before: 80, state: 'running', seq: 90 });
  assert.equal(chat.cursor, 91);
  assert.equal(chat.state, 'done');
  assert.equal(chat.before, 80);
  assert.equal(needsRecovery(chat, 90, 90), false);
  assert.equal(hasSubmission(chat, { seq: 91, requests: {} }, 'unknown', 91), false);
  const previous = { events: [user, done, event(90, 'session')], state: 'running', seq: 99 };
  prependPage(chat, previous);
  prependPage(chat, previous);
  rememberEvents(sessions, rows, 'A', latest, { reset: true, before: 80, state: 'running', seq: 90 });
  assert.equal(chat.cursor, 91);
  assert.equal(chat.state, 'done');
  assert.equal(chat.before, undefined);
  assert.deepEqual(chat.events.map(e => e.seq), [1, 3, 80, 85, 90, 91]);
  rememberEvents(sessions, rows, 'A', [...latest, late], { reset: true, before: 80, state: 'done', seq: 92 });
  assert.equal(chat.before, undefined);
  assert.equal(chat.draft.prompt, 'unsent');
  assert.deepEqual(chat.events.map(e => e.seq), [1, 3, 80, 85, 90, 91]);
  assert.equal(rows.get('A').title, 'Existing');
  rememberEvents(sessions, rows, 'A', [event(130, 'user', { text: 'New' }, 'third')],
    { reset: true, before: 130, state: 'idle', seq: 150, historyOnly: true });
  assert.equal(chat.before, 130, 'a large gap can still be paged');
  assert.equal(chat.draft.historyOnly, true);
});

test('panel cache cleanup preserves local work and pending delivery', () => {
  const sessions = {};
  const retained = ['', 'open', 'draft', 'unknown', 'scroll', 'busy', 'detached', 'restored'];
  for (const id of ['idle', ...retained]) {
    rememberEvents(sessions, new Map(), id, [user, started, done], { seq:3, state:'done' });
  }
  sessions.draft.draft.prompt = 'next';
  beginDelivery(sessions.unknown.draft, attempt);
  sessions.scroll.draft.readTop = 0;
  sessions.busy.state = 'waiting_permission';
  sessions.detached.draft.detached = true;
  sessions.restored.draft.restored = ['first'];
  releaseIdleSessions(sessions, 'open', 0);
  assert.deepEqual(Object.keys(sessions), retained);
});

test('full lists retire evicted chats while partial updates preserve other entries', () => {
  const rows = Array.from({ length: 500 }, (_, i) => ({ id: String(i), updatedAt: 500 - i, seq: i }));
  const current = { id: 'new', seq: 3, updatedAt: 501 };
  const next = history(...rows);
  setSummary(next, current);
  assert.equal(next.size, 501);
  replaceHistory(next, [{ ...current, seq: 1 }, ...rows.slice(0, 499)]);
  const refreshed = recentChats(next);
  assert.equal(refreshed.length, 500);
  assert.deepEqual(refreshed[0], current);
  assert.equal(refreshed.at(-1).id, '498');
});

test('live fragments coalesce once across gaps, duplicates and a snapshot', () => {
  const sessions = {}, chats = history({id:'A',seq:0});
  const chunk = seq => event(seq,'native',{sessionUpdate:'agent_message_chunk',messageId:'stream',
    content:{type:'text',text:'绿色方块'}});
  const receive = (events, snapshot) => rememberEvents(sessions,chats,'A',events,snapshot);
  const session = receive([user, started, chunk(4), chunk(3), chunk(4)]);
  assert.equal(session.events.length, 3);
  receive(structuredClone(session.events), {reset:true,seq:4,state:'running'});
  receive([chunk(5),chunk(5)]);
  assert.equal(session.events.at(-1).data.content.text, '绿色方块'.repeat(3));
  receive([event(6,'finished',{state:'done'}),event(7,'user',{text:'再试一次'},'next')], {seq:7,state:'connecting'});
  assert.equal(session.state, 'connecting');
  assert.equal(session.cursor, 7);
});

test('a missing Codex thread keeps already displayed messages read-only across a restart', () => {
  const sessions = {}, chats = new Map();
  const events = [user, started, event(3, 'codex', {type:'agentMessage', id:'answer', text:'Original'}), event(4,'finished',{state:'done'})];
  const chat = rememberEvents(sessions, chats, 'A', events, {seq:4, state:'done'});
  chat.restarting = true;
  rememberEvents(sessions, chats, 'A', [], {agent:'codex', seq:4, state:'done', reset:true, events:[], historyOnly:true});
  assert.equal(chat.draft.historyOnly, true);
  assert.deepEqual(chat.events, events);
  assert.equal(needsRecovery(chat, 4), false);
});

test('a replacement cursor requires the same user boundary and cannot overwrite a fresh stream twice', () => {
  const sessions = {}, rows = history({id:'A',seq:4,state:'running',updatedAt:4});
  const chunk = (seq,text) => event(seq,'native',{sessionUpdate:'agent_message_chunk',messageId:'one',content:{type:'text',text}});
  const chat = rememberEvents(sessions,rows,'A',[user,started,chunk(3,'原'),chunk(4,'文')]);
  const reset = {seq:2,state:'interrupted',events:[user,started],reset:true};
  assert.equal(canRewind(chat,reset),false);
  chat.restarting = true;
  for (const invalid of [{...reset,reset:false},{...reset,events:[{...user,requestId:'other'},started]},
    {...reset,events:[{...user,data:{text:'different'}},started]},{...reset,events:[user,chunk(4,'stale')]}]) {
    assert.equal(canRewind(chat,invalid),false);
  }
  const replacement = structuredClone(sessions);
  const next = [user, started, event(3,'user',{text:'Next'},'next'), event(4,'started',{},'next')];
  rememberEvents(replacement,new Map(),'A',next,{reset:true,seq:4,state:'running',events:next});
  assert.deepEqual(replacement.A.events, next);
  assert.equal(sessionReplies(replacement.A)[0].body[0].text,'原文');
  const expired = new Set(rows.values());
  const live = structuredClone(sessions), current = new Map(rows);
  const waiting = {id:'A',seq:5,state:'waiting_permission',updatedAt:3};
  setSummary(current,waiting,expired);
  rememberEvents(live,current,'A',[...next.slice(2),event(5,'permission',{},'next')],waiting);
  rememberEvents(live,current,'A',reset.events,reset,expired);
  assert.equal(live.A.state,'waiting_permission');
  assert.deepEqual(current.get('A'),waiting);
  rememberEvents(sessions,rows,'A',reset.events,reset,expired);
  assert.equal(chat.cursor,2);
  assert.equal(rows.get('A').state,'interrupted');
  assert.equal(rows.get('A').seq,2);
  assert.equal(sessionReplies(chat)[0].body[0].text,'原文');
  rememberEvents(sessions,rows,'A',[event(3,'session')]);
  rememberEvents(sessions,rows,'A',reset.events,reset);
  assert.equal(chat.cursor,3);
  assert.equal(chat.events.at(-1).kind,'session');
});

test('history keeps drafts, prioritizes waiting chats and preserves recency within groups', () => {
  const now = Date.now();
  const row = (id, state, updatedAt = now) => ({ id, state, updatedAt, title: '新对话', seq: Number(!!state) });
  const rows = [row('empty'), row('draft'), row('job', 'running'), row('ask', 'waiting_input'),
    row('allow', 'waiting_permission'), row('past', 'done', 0)];
  const sessions = { draft: { draft: { prompt: 'unsent' } } };
  const groups = groupHistory(rows, sessions, [{ id: 'local' }]);
  assert.deepEqual(groups.map(group => [group.label, ...group.items.map(item => item.id)]), [
    ['', 'local'], ['进行中', 'ask', 'allow', 'job'], ['今天', 'draft'], ['更早', 'past'],
  ]);
  assert.deepEqual(groupHistory([], {}, []), []);
});
