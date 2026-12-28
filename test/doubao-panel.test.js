import test from 'node:test';
import { runPanel } from './doubao-panel-browser.js';

// Keep the manual socket scenarios in one test file. Node runs files in parallel
// and every panel needs its own cold Chrome profile.
async function session({ $, tick, native, check, connector, open }) {
  const capabilities = {
    connected: true, canvas: { protocol: 4 }, detachedSelection: true, models: [{ id: 'model' }],
    permissionOptions: [{ value: 'ask_risky' }, { value: 'ask_always' }], accountScope: 'A', accountSkillProtocol: 2,
    skills: [{ name: 'poster', key: 'enterprise:poster', sourceType: 'enterprise', available: true, verified: true }],
  };
  const [a, b, c] = ['A', 'B', 'C'].map(id => ({ id, title: id, state: 'idle', seq: 0, events: [], updatedAt: Date.now() }));
  Object.assign(a, { state: 'failed', permissionMode: 'always_allow', seq: 2, events: [
    { seq: 1, requestId: 'older', kind: 'user', data: { text: 'earlier message' } },
    { seq: 2, requestId: 'older', kind: 'finished', data: { state: 'failed', error: 'Earlier failure' } },
  ] });
  const posts = [], figma = { fileKey: 'doc', fileName: 'First file', pageId: 'one', snapshots: [] };
  const browser = await connector({ manualReady: true, async onHost(message) {
    if (message.type !== 'snapshot' || figma.manual) return;
    figma.snapshots.push(message);
    if (figma.error) return native({ type: 'snapshot', requestId: message.requestId, error: figma.error });
    await figma.delay;
    native({ ...message, selection: { fileKey: figma.fileKey, fileName: figma.fileName, pageId: figma.pageId, pageName: 'Cover', detached: message.detached } });
  } });
  const { init, routes, first } = browser;
  const hold = ({ path, body, headers }) => {
    const post = { path, ...body, scope: headers['X-Vizzie-Skill-Package'], ...Promise.withResolvers() };
    posts.push(post);
    return post.promise;
  };
  Object.assign(routes, { '/capabilities': capabilities, 'POST /refresh': capabilities, '/chats': [a, b], 'POST /chats': c });
  for (const chat of [a, b, c]) {
    const path = '/chats/' + chat.id;
    routes[path] = routes[path + '/events'] = chat;
    routes['POST ' + path + '/turn'] = routes['POST ' + path + '/cancel'] = hold;
  }
  figma.panelId = init.requestId;
  const event = (seq, kind, data = {}) => ({ seq, kind, data, requestId: 'first', at: seq });
  const start = async historyState => {
    if (historyState) {
      // Recovery scenarios control the arrival of every selection and replay.
      figma.manual = true;
      a.state = historyState;
      a.events = [event(1, 'user', { text: 'history\n'.repeat(85) }), event(2, 'started')];
    }
    native({ ...init, protocol: 4, receiptLookup: historyState && 1, config: { token: 'test', chatId: a.id } });
    const socket = await first;
    await socket.receive({ type: 'ready', chats: [a, b] });
    await tick();
    check(!browser.requests.some(r => r.path === '/chats'), 'did not use the handshake list');
    const delayed = Promise.withResolvers(), list = routes['/chats'];
    routes['/chats'] = () => delayed.promise;
    await open('A');
    routes['/chats'] = list;
    delayed.resolve([a, b]);
    check($('#conv-title').innerText === 'A' && $('[role=textbox]') === $('#prompt-editor'), 'history did not open');
    return socket;
  };
  return { ...browser, a, b, figma, capabilities, posts, event, start };
}

test('selection and retry belong to the original draft across chats and pages', t => runPanel(t, async ({
  $, tick, native, check, start, a, b, emit, beginTurn, figma, capabilities, posts, requests, host, click, open, editor, input, attach, routes,
}) => {
  await start();
  // Leave A while Figma is still capturing the selection. Its request and replies belong to A.
  await click('#run-settings-btn');
  await click('[data-run-perm=ask_risky]');
  await click('#run-close-btn');
  await click('#composer-skill-btn');
  await click('[data-select="enterprise:poster"]');
  await input($('[data-skill=poster]'), ' design');
  await attach('brief.txt');
  check($('#draft-attachments'), 'attachment not ready');
  figma.error = 'Selection unavailable';
  await click('#send-btn');
  check(!posts.length && document.body.innerText.includes(figma.error), 'capture error must block submission');
  delete figma.error;
  const lost = Promise.withResolvers();
  figma.delay = lost.promise;
  await click('#send-btn');
  const requestId = figma.snapshots.at(-1).requestId;
  dispatchEvent(new MessageEvent('message', {source:window, data:{pluginMessage:{type:'snapshot',requestId,selection:{}}}}));
  native({type:'placement-result',requestId,existing:true});
  await tick(15000);
  check(!posts.length && document.body.innerText.includes('未能读取 Figma 选区，消息未发送。请回到画布后再发送。'),
    'foreign placement or timed out selection reached dispatch');
  const capture = Promise.withResolvers();
  figma.delay = capture.promise;
  await click('#send-btn');
  lost.resolve();
  await tick();
  check(!posts.length && $('#send-btn').disabled, 'late selection answered a new send');
  await open('B');
  check($('#run-settings-btn').title.includes('始终询问'), 'missing mode widened the old chat');
  // Match A's cursor so a misrouted message would render instead of waiting behind a gap.
  const previous = 'previous-b';
  emit(b, 'user', { text: 'B history' }, previous, 'connecting');
  emit(b, 'finished', { state: 'done' }, previous);
  await input('B draft');
  capture.resolve();
  await tick();
  const first = posts[0], snapshot = figma.snapshots.at(-1);
  check(first?.path === '/chats/A/turn' && first.panelId === figma.panelId && first.requestId === snapshot.requestId &&
    snapshot.chatId === a.id && snapshot.previewBudget === 16 * 1024 * 1024 - 3, 'snapshot owner or budget');
  check(first.skill === 'poster' && first.prompt === ' design' && first.permissionMode === 'ask_risky' &&
    first.expectedSkillAccount === 'A' && first.expectedSkillKey === 'enterprise:poster' && first.attachments[0].data === 'YWJj', 'lost the original skill, attachment or permission');
  const reads = () => requests.filter(r => r.path === '/chats' && r.method === 'GET').length;
  const before = reads();
  a.title = '更新标题';
  emit(a, 'user', { text: first.prompt }, first.requestId, 'connecting');
  emit(a, 'history_progress', { running: false }, 'older');
  first.resolve({});
  await tick();
  check(reads() === before, 'a late POST reread the history list');
  const listing = Promise.withResolvers();
  routes['/chats'] = () => listing.promise;
  await click('#history-drawer-btn');
  check($('[data-chat-id=A]').textContent.includes('更新标题'), 'a late POST discarded the live summary');
  routes['/chats'] = [a,b];
  listing.resolve([a,b]);
  await click('#history-drawer-btn');
  const log = $('#messages-area').innerText;
  check($('#send-btn')?.disabled === false && editor().textContent === 'B draft' && log.includes('B history') && !log.includes('design'), 'A replaced B');
  emit(a, 'finished', { state: 'failed', error: 'Preparation failed' }, first.requestId);
  await tick();

  await click('#send-btn');
  const other = posts[1];
  check(other?.path === '/chats/B/turn' && !Object.hasOwn(other, 'permissionMode') && other.prompt === 'B draft' &&
    !other.scope && !other.skill && !other.minimumSkillVersion && !other.attachments.length, 'B inherited A settings');
  other.resolve(Response.json({ error: '任务太多' }, { status: 429 }));
  await tick(30);
  check(editor().textContent === 'B draft' && host.some(m =>
    m.type === 'release-page' && m.chatId === 'B' && m.requestId === other.requestId), 'rejection erased the draft or kept its page');

  // A preparation failure restores the skill and attachment. A page change in the same file needs no confirmation.
  await open('A');
  check($('[data-skill=poster]') && $('#draft-attachments') && document.body.innerText.includes('Preparation failed'), 'lost draft');
  check($('#messages-area').innerText.includes('earlier message') && !$('#messages-area').innerText.includes('design'), 'wrong history hidden');
  figma.pageId = 'two';
  await click('#send-btn');
  const confirmed = posts[2];
  check(confirmed?.selection.pageId === figma.pageId && confirmed.retryOf === first.requestId && confirmed.requestId !== first.requestId &&
    confirmed.permissionMode === 'ask_risky' && confirmed.attachments[0].data === 'YWJj', 'wrong retry');
  confirmed.resolve({});
  emit(a, 'user', { text: confirmed.prompt, retryOf: first.requestId }, confirmed.requestId, 'connecting');
  emit(a, 'finished', { state: 'failed', error: 'Not sent' }, confirmed.requestId);
  await tick();

  // Different files can have the same page name and ID. Confirm only the
  // destination on the notice the user actually clicked.
  figma.fileKey = 'doc-b';
  figma.fileName = 'Second file ' + 'LongTitle'.repeat(10);
  await click('#send-btn');
  const notice = $('.vd-notice');
  check(posts.length === 3 && notice.innerText.includes(figma.fileName + ' / Cover'), 'missing destination');
  check(notice.scrollWidth <= notice.clientWidth + 1 &&
    $('.vd-notice .vd-mini-btn').getBoundingClientRect().right <= innerWidth, 'confirmation off screen');
  figma.fileKey = 'doc-c';
  figma.fileName = 'Third file';
  await click('.vd-notice .vd-mini-btn');
  check(posts.length === 3 && $('.vd-notice').innerText.includes('Third file'), 'stale authorization');
  await click('.vd-notice .vd-mini-btn');
  const rejected = posts.at(-1);
  check(posts.length === 4 && rejected.selection.fileKey === figma.fileKey &&
    rejected.retryOf === confirmed.requestId && rejected.attachments[0].data === 'YWJj', 'wrong retry target');
  rejected.resolve({});
  beginTurn(a, rejected.requestId, rejected.prompt);
  emit(a, 'finished', { state: 'failed', historyOnly: true, rejected: true }, rejected.requestId);
  await tick();
  check(!$('#send-btn') && !$('#draft-attachments') && $('.vd-readonly'), 'read-only chat accepted a send');
  await click('.vd-readonly .vd-mini-btn');
  check(posts.at(-1) === rejected && !$('[data-skill=poster]') && !$('#draft-attachments') && !editor().textContent, 'carried or sent the old input');
  await input('new');

  native({ type: 'selection', selection: { total: 101 } });
  await tick();
  check($('#send-btn').disabled, 'selection overflow ignored');
  await click('.vd-notice .vd-mini-btn');
  await click('#send-btn');
  check(posts.at(-1).path === '/chats/C/turn' && posts.at(-1).selection.detached, 'selection opt-out ignored');
}, session, 320));

test('a pending or unconfirmed send never overwrites a newer turn or replays it', t => runPanel(t, async ({
  $, tick, check, start, b, emit, beginTurn, posts, click, open, editor, input, figma,
}) => {
  await start();
  await open('B');
  await input('哪里', document.createElement('br'), '  继续 ');
  // A stream can finish before its HTTP acknowledgement. An old acknowledgement cannot unlock a new send.
  await click('#send-btn');
  const plain = posts[0];
  check(plain?.path === '/chats/B/turn' && plain.prompt === '哪里\n  继续 ' && !plain.scope, 'B request changed');
  await click('#run-settings-btn');
  await click('[data-run-perm=ask_risky]');
  await click('#run-close-btn');
  beginTurn(b, plain.requestId, plain.prompt);
  await tick();
  await input('next');
  editor().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
  await tick();
  check(posts.length === 1, 'sent while busy');
  emit(b, 'finished', { state: 'done' }, plain.requestId);
  await tick();
  await click('#send-btn');
  plain.resolve({});
  await tick();
  check(posts.length === 2 && $('#send-btn').disabled, 'late response unlocked the next send');

  // An incomplete lookup cannot authorize another POST. A definitive miss can reuse the same request.
  const pending = posts[1];
  check(!Object.hasOwn(plain, 'permissionMode') && pending.permissionMode === 'ask_risky', 'permission edit applied to the wrong turn');
  pending.reject();
  await tick();
  await click('#send-btn');
  check(posts.length === 2 && editor().textContent === 'next', 'unverified send replayed or lost');
  b.requests = {};
  await click('#send-btn');
  const retry = posts[2];
  check(retry?.requestId === pending.requestId, 'retry changed request ID');
  b.requests[retry.requestId] = {};
  retry.reject();
  await tick();
  figma.error = 'Selection unavailable';
  await click('#send-btn');
  check(posts.length === 3 && !document.body.innerText.includes(figma.error), 'accepted send replayed or marked unsent');
  delete figma.error;
  await input('new draft');
  beginTurn(b, retry.requestId, retry.prompt);
  emit(b, 'finished', { state: 'done' }, retry.requestId);
  await tick();
  check(editor().textContent === 'new draft', 'old start erased edits');

  // The connector recorded the whole turn before the HTTP response was lost.
  await click('#send-btn');
  const accepted = posts[3], { requestId } = accepted;
  b.events.push(
    { seq: ++b.seq, requestId, kind: 'user', data: { text: accepted.prompt } },
    { seq: ++b.seq, requestId, kind: 'started', data: {} },
    { seq: ++b.seq, requestId, kind: 'finished', data: { state: 'done' } },
  );
  accepted.reject();
  await tick();
  check(posts.length === 4 && !editor().textContent && $('#messages-area').innerText.includes('new draft'), 'lost acknowledgement');
}, session));

test('the built panel stops both waiting turns and ignores a late response', t => runPanel(t, async ({ $, tick, check, start, a, emit, beginTurn, posts, click }) => {
  await start();
  check(innerWidth === 400 && innerHeight === 680, 'expected default panel size');
  const stop = () => $('#stop-btn');
  for (const [id, kind, state, data] of [
    ['turn-a', 'permission', 'waiting_permission', { id: 'read', tool: { title: 'Read' }, options: [{ kind: 'allow_once', optionId: 'once' }] }],
    ['turn-b', 'question', 'waiting_input', { id: 'style', fields: [{
      key: 'color', title: 'Color', default: 'blue', options: [{ value: 'blue', title: 'Blue' }],
      custom: { key: 'color:text', title: 'Other' },
    }] }],
  ]) {
    beginTurn(a, id, id);
    if (kind === 'permission') {
      emit(a, 'canvas_started', { callId: 'write', writes: true, binding: { requestId: id, fileKey: 'doc', pageId: '1:1' } }, id);
      emit(a, 'canvas_finished', { callId: 'write', state: 'unknown' }, id);
    }
    emit(a, kind, data, id, state);
    await tick();
    if (kind === 'question') {
      await click('form input:not(:checked)');
      check($('form button[type=submit]').disabled && !$('form .vd-interact-head button') && !$('form legend').innerText.includes('*'),
        'blank custom answer enabled submission or showed redundant controls');
      check($('form textarea') && $('form [role=alert]')?.innerText === '请填写「Color」。', 'empty custom choice submitted');
      await click('form input[value=blue]');
      check(!$('form textarea') && !$('form [role=alert]'), 'preset kept the custom answer');
    }
    const button = stop();
    button?.getAnimations().forEach(animation => animation.finish());
    if (!button?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || button.disabled) throw Error(id + ' cannot stop');
    const { x, y, width, height } = button.getBoundingClientRect();
    const target = document.elementFromPoint(x + width / 2, y + height / 2);
    if (!button.contains(target)) throw Error(id + ' stop is obscured');
    button.click();
    button.click();
    await tick();
    if (posts.at(-1)?.requestId !== id || !stop()?.disabled) throw Error(id + ' did not stop its own turn');
    if (kind === 'permission') emit(a, 'finished', { state: 'cancelled' }, id);
  }
  check(document.body.innerText.includes('已停止') && document.body.innerText.includes('earlier message'),
    'stopping hid the status or earlier work');
  posts[0].resolve({});
  await tick();
  if (!stop()?.disabled) throw Error('old response unlocked next stop');
  posts[1].resolve({});
  await tick();
  if (stop()?.disabled !== false) throw Error('second stop did not settle');
  check(posts.length === 2 && posts.every(c => c.path === '/chats/A/cancel'), 'duplicate or misrouted stop');
}, session, 400));

test('recovery retries the missing prefix and keeps the canvas connected', t => runPanel(t, async ({
  $, tick, check, click, sockets, host, event, a, routes, start, input,
}) => {
  const socket = await start('running');
  const reads = [];
  let online = false;
  a.seq = 5;
  a.state = 'done';
  routes['/chats/A/events'] = ({ search, signal }) => {
    if (!reads.length) {
      reads.push(search);
      return new Promise((_, reject) => signal.onabort = () => reject(Error('hung read')));
    }
    reads.push(search);
    if (new URLSearchParams(search).get('after') === '2') return { seq:4, state:'done', events:[event(3,'finished',{state:'done'}),event(4,'session')] };
    if (!online) throw Error('events offline');
    return { seq:5, state:'done', events:[event(5,'session')] };
  };
  await input('follow up');
  await socket.receive({ type:'event', chatId:'A', event:event(6,'session') });
  await socket.receive({ type:'canvas_receipt_lookup', lookupId:'check' });
  await tick(25000);
  check($('#send-btn').disabled && host.some(m => m.lookupId === 'check'), 'incomplete replay must still allow canvas recovery');
  check(reads.length >= 4 && reads.length < 15, 'missing or unbounded retry loop');
  // Two choices can race before the drawer disables itself. A failed last
  // choice must leave the original chat blocked until its replay catches up.
  routes['/chats/B'] = () => Response.json({ error: '打开失败' }, { status: 404 });
  await click('#history-drawer-btn');
  $('[data-chat-id=A]').click();
  $('[data-chat-id=B]').click();
  await tick(30);
  check($('.vd-notice')?.innerText.includes('打开失败') && $('#send-btn').disabled, 'failed navigation unlocked a missing prefix');
  online = true;
  await tick(8500);
  check(!$('#send-btn').disabled && sockets.length === 1, 'replay never caught up');
  check(reads.every((query,i) => new URLSearchParams(query).get('after') === (i < 2 ? '2' : '4')), 'skipped the missing message');

  await socket.receive({ type: 'event', chatId: 'B', event: event(32, 'canvas_finished', { reconciled: true }),
    summary: { id: 'B', title: 'Recovered', state: 'failed', seq: 32, updatedAt: 32 } });
  await tick();
  check($('[data-chat-id=B]').textContent.includes('Recovered') && $('.user-text').textContent.includes('history'),
    'background summary did not update independently');
}, session));

test('disconnect and navigation retire obsolete reads while preserving the draft and reading position', t => runPanel(t, async ({
  $, tick, native, check, outgoing, sockets, host, event, a, routes, start, input, open,
}) => {
  let writes = 0, stale, signal, opening;
  const snapshot = () => host.findLast(m => m.type === 'snapshot');
  const late = { seq: 3, state: 'running', events: [event(3, 'started')] };
  const list = routes['/chats'];
  routes['POST /chats/A/turn'] = () => { writes++; };
  routes['/chats'] = () => stale ? stale.promise.then(() => [{ ...a, id: 'stale' }]) : list;
  routes['/chats/A'] = () => opening?.promise ?? a;
  routes['/chats/A/events'] = call => {
    signal = call.signal;
    return stale?.promise ?? { ...a, events: [] };
  };

  const socket = await start('done');
  const editor = $('[role=textbox]');
  await input('unsent');
  $('#send-btn').click();
  socket.close();
  native({ ...snapshot(), selection: { pageId: 'old' } });
  await tick(2100);
  check(snapshot() && !writes && editor.textContent === 'unsent', 'a retired selection reached dispatch');

  // A newer connection can report an interruption at the same event number.
  const old = Promise.withResolvers();
  stale = old;
  await sockets[1].receive({ type: 'ready', chats:list });
  sockets[1].close();
  check(signal.aborted, 'disconnect left a read active');
  stale = undefined;
  a.state = 'interrupted';
  await tick(2100);
  await sockets[2].receive({ type: 'ready', chats: list });
  await sockets[1].receive({ type: 'event', chatId: 'A', event: event(3, 'started') });
  old.resolve(late);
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
  prior.resolve(late);
  opening.resolve(a);
  opening = undefined;
  await tick();
  check(outgoing.filter(m => m.type === 'chat_view').at(-1).chatId === 'B' && !$('#stop-btn')
    && !$('.vd-turns') && !$('[data-chat-id=stale]') && !$('#btn-new-chat').disabled, 'old reads affected another chat');

  a.events.push(event(3, 'session'), event(4, 'session'));
  a.seq = 4;
  await open('A');
  check(log.scrollTop === 0 && editor.textContent === 'unsent', 'switch lost reading position or draft');
  $('#send-btn').click();
  native({ ...snapshot(), selection: { pageId: 'current' } });
  await tick();
  check(writes === 1 && log.scrollTop > 0, 'explicit send did not resume following');
}, session));

async function skillPanel({ tick, native, connector }) {
  const item = (key, name, metadata) => ({ name, key, metadata, sourceType: key.split(':')[0], available: true, verified: true });
  const skills = [
    item('enterprise:e1', 'card', { display_name: '春日海报', vd_tier: 'curated' }),
    item('enterprise:e2', 'shared', { display_name: '同名技能', vd_tier: 'community', vd_author: 'designer@example.com' }),
    item('personal:shared', 'shared', { display_name: '同名技能', vd_tier: 'community', vd_author: 'designer@example.com' }),
  ];
  const chat = { id: 'new', title: '新对话', state: 'idle', seq: 0, events: [], model: 'm', updatedAt: Date.now() };
  const writes = [], turns = [], migrations = [];
  const migrated = Promise.withResolvers();
  let historyRead = false;
  const { init, routes, first } = await connector({ manualReady: true, onHost(message) {
    if (message.type === 'save-favorites') {
      writes.push(message.names);
      migrations.push(message.migrating);
      if (historyRead) migrated.resolve();
    }
    if (message.type === 'snapshot') native({ ...message, selection: { fileKey: 'doc', pageId: 'one', nodes: [] } });
  } });
  routes['/capabilities'] = routes['POST /refresh'] = {
    accountSkillProtocol: 2, accountScope: 'A', skills, model: 'm', models: [{ id: 'm' }], preferred: { model: 'm' },
    connected: true, canvas: { protocol: 6 }, version: '0.2.26',
  };
  routes['POST /chats'] = routes['/chats/new'] = routes['/chats/new/events'] = chat;
  routes['POST /chats/new/turn'] = ({ body }) => { turns.push(body); };
  routes['/chats'] = [{ ...chat, id: 'old', title: '上次对话' }];
  native({ ...init, protocol: 6, config: { token: 'paired', chatId: 'old' }, favorites: ['card', 'shared'] });
  const socket = await first;
  await tick(250);
  historyRead = true;
  await socket.receive({ type: 'ready', chats:routes['/chats'] });
  // Cards can render before the old chat establishes who owns the legacy favorites.
  await migrated.promise;
  await tick();
  return { skills, writes, turns, migrations };
}

for (const width of [320, 400]) test(`skills preserve the selected source, favorite and draft at ${width}px`, t =>
  runPanel(t, async ({ $, tick, check, click, skills, writes, turns, migrations }) => {
    check(writes.at(-1)?.join() === 'account:A:enterprise:e1', 'ambiguous favorite inherited or owner lost');
    const liked = $('.vd-welcome-card .is-liked');
    check(liked && liked.getBoundingClientRect().right < innerWidth, 'quick start clipped or not favorited');
    await click('#welcome-more-skills');
    const search = $('#page-search');
    check(search === document.activeElement, 'search did not receive focus');
    const query = async value => {
      search.value = value;
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await tick();
    };
    await query('missing');
    check($('#page-list .vd-empty') && $('#page-search') === search, 'empty result removed search');
    await query('designer');
    for (const [key, source] of [['enterprise:e2','企业'], ['personal:shared','个人']]) {
      const row = $('[data-select="' + key + '"]');
      check(row && !row.innerText.includes(source) && row.innerText.includes('designer'), 'visible source or missing author');
      check(row.closest('.vd-skill-row').scrollWidth <= $('#page-list').clientWidth, 'row overflowed');
    }
    await click('#page-list [data-like="personal:shared"]');
    check(migrations.join() === 'true,true,false', 'manual selection treated like an automatic migration');
    check(writes.at(-1).includes('account:A:personal:shared') && !writes.at(-1).includes('account:A:enterprise:e2'), 'wrong favorite');
    check(!$('#view-skills [data-filter]') && !$('.vd-skills-foot'), 'removed skill controls returned');
    await click('#page-list [data-group=design] .vd-group-heading');
    check($('#page-list [data-select="personal:shared"]') && !$('#page-list [data-select="enterprise:e2"]'), 'independent group toggle');
    await click('#page-list [data-group=liked] .vd-group-heading');
    check(!$('#page-list [data-select]') && $('#page-search') === search, 'collapsed groups lost search');
    await query('');
    check($('#page-list [data-select="enterprise:e2"]'), 'search overwrote saved group state');
    await click('#page-close-btn');
    await click('#composer-skill-btn');
    const filter = $('#popover-search');
    filter.value = 'shared';
    filter.dispatchEvent(new Event('input', { bubbles:true }));
    await tick();
    filter.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick(60);
    const editor = $('#prompt-editor');
    check(editor.querySelector('[data-skill-key="personal:shared"]') && document.activeElement === editor, 'keyboard selection lost its key or focus');
    editor.append('保留原输入');
    editor.dispatchEvent(new Event('input', { bubbles:true }));
    skills.pop();
    await click('#composer-skill-btn');
    await click('#popover-refresh-btn');
    if ($('#popover-close-btn')) await click('#popover-close-btn');
    check($('#send-btn').disabled && editor.innerText.includes('保留原输入'), 'unavailable skill switched sources');
    const remove = [...document.querySelectorAll('button')].find(button => button.textContent.trim() === '移除技能');
    check(remove, 'missing removal action');
    remove.click();
    await tick();
    check(!editor.querySelector('[data-skill]') && editor.innerText.includes('保留原输入'), 'removed skill returned or text disappeared');
    await click('#composer-skill-btn');
    await click('[data-select="enterprise:e2"]');
    await click('#send-btn');
    check(turns.length === 1 && turns[0].expectedSkillAccount === 'A' && turns[0].expectedSkillKey === 'enterprise:e2' &&
      turns[0].prompt.includes('保留原输入'), 'wrong source, account or text sent');
  }, skillPanel, width));

test('ordinary input remains available after the last skill is disabled', t =>
  runPanel(t, async ({ $, input, check, click, skills, turns }) => {
    await click('#welcome-more-skills');
    skills.length = 0;
    await click('#page-refresh-btn');
    await click('#page-close-btn');
    check(!$('#composer-skill-btn') && $('.vd-welcome .vd-example'), 'missing examples without skills');
    await input('普通问题');
    await click('#send-btn');
    check(turns.length === 1 && turns[0].prompt === '普通问题' && !turns[0].skill && !turns[0].expectedSkillKey, 'ordinary input changed');
  }, skillPanel, 320));
