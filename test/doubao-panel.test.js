import test from 'node:test';
import { runPanel } from './doubao-panel-browser.js';

// Only the Figma host and connector are simulated. Exercise the shipped editor and controls.
async function session({ $, tick, native, check }) {
  const capabilities = {
    connected: true, canvas: { protocol: 4 }, detachedSelection: true, models: [{ id: 'model' }],
    permissionOptions: [{ value: 'ask_risky' }, { value: 'ask_always' }], accountSkillProtocol: 1,
    skills: [{ name: 'poster', key: 'plugin:poster', scope: 'plugin', sourceType: 'plugin', available: true, verified: true }],
  };
  const [a, b, c] = ['A', 'B', 'C'].map(id => ({ id, title: id, state: 'idle', seq: 0, events: [], updatedAt: Date.now() }));
  Object.assign(a, { state: 'failed', permissionMode: 'always_allow', seq: 2, events: [
    { seq: 1, requestId: 'older', kind: 'user', data: { text: 'earlier message' } },
    { seq: 2, requestId: 'older', kind: 'finished', data: { state: 'failed', error: 'Earlier failure' } },
  ] });
  const socket = Promise.withResolvers(), posts = [];
  const figma = { pageId: 'one', snapshots: [] };
  window.postMessage = async ({ pluginMessage: message }) => {
    if (message?.type === 'init') {
      figma.panelId = message.requestId;
      native({ ...message, protocol: 4, config: { token: 'test', chatId: a.id } });
    }
    if (message?.type === 'snapshot') {
      figma.snapshots.push(message);
      if (figma.error) return native({ type: 'error', requestId: message.requestId, error: figma.error });
      await figma.delay;
      native({ ...message, selection: { fileKey: 'doc', pageId: figma.pageId, detached: message.detached } });
    }
  };
  window.WebSocket = class { constructor() { socket.resolve(this); } send() {} close() {} };
  window.fetch = async (url, { body, headers }) => {
    const path = new URL(url).pathname;
    if (path === '/capabilities' || path === '/refresh') return Response.json(capabilities);
    if (path === '/chats') return Response.json(body ? c : [a, b]);
    if (path.endsWith('/turn') || path.endsWith('/cancel')) {
      const post = { path, ...JSON.parse(body), scope: headers['X-Vizzie-Skill-Package'], ...Promise.withResolvers() };
      posts.push(post);
      return post.promise;
    }
    return Response.json([a, b, c].find(chat => path.startsWith('/chats/' + chat.id)) || {});
  };
  const ws = await socket.promise;
  const deliver = message => ws.onmessage({ data: JSON.stringify(message) });
  const emit = (chat, { requestId }, kind, data = {}) => {
    const event = { seq: ++chat.seq, requestId, kind, data };
    chat.events.push(event);
    deliver({ type: 'event', chatId: chat.id, event });
  };
  const click = selector => {
    const button = $(selector);
    check(button && !button.disabled, 'not clickable ' + selector);
    button.click();
    return tick();
  };
  const editor = () => $('[role=textbox]');
  const type = (...text) => {
    editor().replaceChildren(...text);
    editor().dispatchEvent(new Event('input', { bubbles: true }));
    return tick();
  };
  await deliver({ type: 'ready' });
  await tick();
  return { a, b, emit, deliver, figma, capabilities, posts, click, editor, type };
}

test('selection and retry belong to the original draft across chats and pages', t => runPanel(t, async ({
  $, tick, native, check, a, b, emit, deliver, figma, capabilities, posts, click, editor, type,
}) => {
  // Leave A while Figma is still capturing the selection. Its request and replies belong to A.
  await click('#run-settings-btn');
  await click('[data-run-perm=ask_risky]');
  await click('#run-close-btn');
  await click('#composer-skill-btn');
  await click('[data-select="plugin:poster"]');
  await type($('[data-skill=poster]'), ' design');
  const drop = new DataTransfer(), input = $('input[type=file]');
  drop.items.add(new File(['abc'], 'brief.txt'));
  input.files = drop.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
  while (!$('#draft-attachments')) await tick();
  figma.error = 'Selection unavailable';
  await click('#send-btn');
  check(!posts.length && document.body.innerText.includes(figma.error), 'capture error must block submission');
  delete figma.error;
  const capture = Promise.withResolvers();
  figma.delay = capture.promise;
  await click('#send-btn');
  await click('#history-drawer-btn');
  await click('[data-chat-id=B]');
  await tick();
  // Match A's cursor so a misrouted message would render instead of waiting behind a gap.
  const previous = { requestId: 'previous-b' };
  emit(b, previous, 'user', { text: 'B history' });
  emit(b, previous, 'finished', { state: 'done' });
  await type('B draft');
  capture.resolve();
  await tick();
  const first = posts[0], snapshot = figma.snapshots.at(-1);
  check(first?.path === '/chats/A/turn' && first.panelId === figma.panelId && first.requestId === snapshot.requestId &&
    snapshot.chatId === a.id && snapshot.previewBudget === 16 * 1024 * 1024 - 3, 'snapshot owner or budget');
  check(first.skill === 'poster' && first.prompt === ' design' && first.permissionMode === 'ask_risky' &&
    first.expectedSkillScope === 'plugin' && first.expectedSkillKey === 'plugin:poster' && first.attachments[0].data === 'YWJj', 'lost the original skill, attachment or permission');
  first.resolve(Response.json({}));
  emit(a, first, 'user', { text: first.prompt });
  await tick();
  const log = $('#messages-area').innerText;
  check($('#send-btn')?.disabled === false && editor().textContent === 'B draft' && log.includes('B history') && !log.includes('design'), 'A replaced B');
  emit(a, first, 'finished', { state: 'failed', error: 'Preparation failed' });
  a.state = 'failed';
  await tick();

  await click('#send-btn');
  const other = posts[1];
  check(other?.path === '/chats/B/turn' && other.permissionMode === 'ask_always' && other.prompt === 'B draft' &&
    !other.scope && !other.skill && !other.minimumSkillVersion && !other.attachments.length, 'B inherited A settings');
  other.resolve(Response.json({}));

  // A preparation failure restores the skill and attachment. A page change requires an explicit confirmation.
  await click('#history-drawer-btn');
  await click('[data-chat-id=A]');
  check($('[data-skill=poster]') && $('#draft-attachments') && document.body.innerText.includes('Preparation failed'), 'lost draft');
  check($('#messages-area').innerText.includes('earlier message') && !$('#messages-area').innerText.includes('design'), 'wrong history hidden');
  figma.pageId = 'two';
  await click('#send-btn');
  check(posts.length === 2, 'sent to another page');
  await click('.vd-target-confirm');
  const confirmed = posts[2];
  check(confirmed?.selection.pageId === figma.pageId && confirmed.retryOf === first.requestId && confirmed.requestId !== first.requestId &&
    confirmed.permissionMode === 'ask_risky' && confirmed.attachments[0].data === 'YWJj', 'wrong retry');
  figma.pageId = 'one';
  confirmed.resolve(Response.json({ confirmTarget: 'changed' }, { status: 409 }));
  await tick();
  await click('#send-btn');
  check(posts.at(-1) !== confirmed && !posts.at(-1).confirmTarget, 'implicit target confirmation');
  posts.at(-1).resolve(Response.json({ confirmTarget: 'changed' }, { status: 409 }));
  await tick();
  await click('.vd-target-confirm');
  check(posts.at(-1).confirmTarget === 'changed', 'missing target confirmation');
  posts.at(-1).resolve(Response.json({ code: 'history_full' }, { status: 409 }));
  await tick();
  check($('#history-drawer-btn').ariaExpanded === 'true' && $('#draft-attachments'), 'history limit lost the draft');
  await click('#history-drawer-btn');
  await click('#send-btn');
  const rejected = posts.at(-1);
  rejected.resolve(Response.json({}));
  emit(a, rejected, 'user', { text: rejected.prompt });
  emit(a, rejected, 'started');
  emit(a, rejected, 'finished', { state: 'failed', historyOnly: true, rejected: true });
  await tick();
  check(!$('#send-btn') && $('#draft-attachments'), 'read-only chat accepted a send');
  await click('#btn-new-chat');
  check(posts.at(-1) === rejected && $('[data-skill=poster]') && $('#draft-attachments'), 'draft transfer failed or auto-sent');

  native({ type: 'selection', selection: { total: 13 } });
  await tick();
  check($('#send-btn').disabled, 'selection overflow ignored');
  await click('.vd-target-confirm');
  capabilities.detachedSelection = false;
  await deliver({ type: 'ready' });
  await tick();
  await click('#selection-btn');
  check($('#send-btn').disabled && $('#draft-attachments'), 'cannot undo opt-out after a downgrade');
  capabilities.detachedSelection = true;
  await deliver({ type: 'ready' });
  await tick();
  await click('.vd-target-confirm');
  await click('#send-btn');
  check(posts.at(-1).path === '/chats/C/turn' && posts.at(-1).selection.detached, 'selection opt-out ignored');
}, session));

test('a pending or unconfirmed send never overwrites a newer turn or replays it', t => runPanel(t, async ({
  $, tick, check, b, emit, posts, click, editor, type,
}) => {
  await click('#history-drawer-btn');
  await click('[data-chat-id=B]');
  await tick();
  await type('哪里', document.createElement('br'), '  继续 ');
  // A stream can finish before its HTTP acknowledgement. An old acknowledgement cannot unlock a new send.
  await click('#send-btn');
  const plain = posts[0];
  check(plain?.path === '/chats/B/turn' && plain.prompt === '哪里\n  继续 ' && !plain.scope, 'B request changed');
  await click('#run-settings-btn');
  await click('[data-run-perm=ask_risky]');
  await click('#run-close-btn');
  emit(b, plain, 'user', { text: plain.prompt });
  emit(b, plain, 'started');
  await tick();
  await type('next');
  editor().dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: 'Enter' }));
  await tick();
  check(posts.length === 1, 'sent while busy');
  emit(b, plain, 'finished', { state: 'done' });
  b.state = 'done';
  await tick();
  await click('#send-btn');
  plain.resolve(Response.json({}));
  await tick();
  check(posts.length === 2 && $('#send-btn').disabled, 'late response unlocked the next send');

  // An incomplete lookup cannot authorize another POST. A definitive miss can reuse the same request.
  const pending = posts[1];
  check(plain.permissionMode === 'ask_always' && pending.permissionMode === 'ask_risky', 'permission edit applied to the wrong turn');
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
  await click('#send-btn');
  check(posts.length === 3, 'already accepted send replayed');
  await type('new draft');
  emit(b, retry, 'user', { text: retry.prompt });
  emit(b, retry, 'started');
  emit(b, retry, 'finished', { state: 'done' });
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

test('the built panel stops both waiting turns and ignores a late response', t => runPanel(t, async ({ $, tick, check, a, emit, posts }) => {
  check(innerWidth === 400 && innerHeight === 680, 'expected default panel size');
  const stop = () => $('#stop-btn');
  for (const [id, kind, data] of [
    ['turn-a', 'permission', { id: 'read', tool: { title: 'Read' }, options: [{ kind: 'allow_once', optionId: 'once' }] }],
    ['turn-b', 'question', { id: 'style', fields: [{ key: 'color', title: 'Color' }] }],
  ]) {
    const turn = { requestId: id };
    emit(a, turn, 'user', { text: id });
    emit(a, turn, 'started', {});
    if (kind === 'permission') {
      emit(a, turn, 'canvas_started', { callId: 'write', writes: true, binding: { requestId: id, fileKey: 'doc', pageId: '1:1' } });
      emit(a, turn, 'canvas_finished', { callId: 'write', state: 'unknown' });
    }
    emit(a, turn, kind, data);
    await tick();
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
    if (kind === 'permission') emit(a, turn, 'finished', { state: 'cancelled' });
  }
  if (!document.body.innerText.includes('已停止') || !document.querySelector('[role="alert"]')?.checkVisibility()) {
    throw Error('stopping must not hide a pending write warning or the stop result');
  }
  posts[0].resolve(Response.json({}));
  await tick();
  if (!stop()?.disabled) throw Error('old response unlocked next stop');
  posts[1].resolve(Response.json({}));
  await tick();
  if (stop()?.disabled !== false) throw Error('second stop did not settle');
  check(posts.length === 2 && posts.every(c => c.path === '/chats/A/cancel'), 'duplicate or misrouted stop');
}, session, 400));

test('a paired panel upgrades in place and resumes the saved conversation without sending', t => runPanel(t, async ({ $, tick, native, check }) => {
  const chat = { id:'saved', title:'原来的对话', state:'idle', seq:0, events:[], model:'model' };
  const version = '0.2.26';
  const connector = { version, size:1000, sha256:'a'.repeat(64), commit:'b'.repeat(40),
    url:'https://github.com/aj14n/vizzie-deskmate/releases/download/v0.2.26/vizzie-deskmate-doubao-0.2.26.zip' };
  let phase = 'idle', socket, restarting = false;
  const writes = [], views = [];
  window.postMessage = ({pluginMessage:m}) => {
    if (m?.type === 'init') native({...m, protocol:6, config:{token:'paired',chatId:chat.id}});
  };
  window.WebSocket = class {
    readyState = 1;
    static OPEN = 1;
    constructor() { socket = this; }
    send() {}
    close() {}
  };
  window.fetch = async (url, {body}) => {
    const route = new URL(url).pathname;
    if (body) writes.push([route,JSON.parse(body)]);
    if (restarting) throw Error('service restarting');
    if (route === '/connector-release') return Response.json({connector});
    if (route === '/connector-update') {
      if (body) phase = 'preparing';
      return Response.json({phase,version,updateProtocol:2,backgroundUpdate:true});
    }
    if (route === '/capabilities') return Response.json({version:phase === 'done' ? version : '0.2.25',
      connected:true,releaseManifestProtocol:1,canvas:{protocol:phase === 'done' ? 6 : 5},models:[{id:'model'}]});
    if (route === '/chats') return Response.json([chat]);
    if (route.startsWith('/chats/saved')) return Response.json(chat);
    throw Error(route);
  };
  const watch = new MutationObserver(() => { if ($('#view-settings') || $('.vd-setup')) views.push('left chat'); });
  watch.observe(document.documentElement,{childList:true,subtree:true});
  if (document.readyState === 'loading') await new Promise(resolve => document.addEventListener('DOMContentLoaded',resolve));
  await tick(500);
  check(phase === 'preparing' && $('.vd-upgrade') && !socket, 'did not start in-place update');
  check($('#send-btn').disabled, 'can send before upgrade');
  phase = 'waiting';
  await tick(2200);
  check($('.vd-upgrade').textContent.includes('任务结束'), 'waiting state is missing');
  phase = 'installing';
  await tick(2200);
  check($('.vd-upgrade').textContent.includes('安装更新'), 'installation state is missing');
  restarting = true;
  await tick(2200);
  check($('.vd-upgrade') && !socket, 'lost update on restart');
  restarting = false;
  phase = 'done';
  await tick(2200);
  check(socket, 'no reconnect');
  await socket.onmessage({data:JSON.stringify({type:'ready'})});
  await tick();
  watch.disconnect();
  check(!views.length && !$('.vd-upgrade') && $('#conv-title').textContent === chat.title, 'did not restore chat');
  check(writes.length === 1 && writes[0][0] === '/connector-update' && writes[0][1].automatic && writes[0][1].version === version,
    'unexpected writes ' + JSON.stringify(writes));
}));

async function recoveryFixture({ $, tick, native, check }) {
  const chat = { id:'saved', title:'原对话', state:'idle', seq:0, events:[], model:'m', updatedAt:Date.now() };
  const other = { ...chat, id:'late-chat', title:'旧账号' };
  const version = '0.2.26';
  const connector = { version, size:1000, sha256:'a'.repeat(64), commit:'b'.repeat(40),
    url:'https://github.com/aj14n/vizzie-deskmate/releases/download/v0.2.26/vizzie-deskmate-doubao-0.2.26.zip' };
  const s = { protocol:6, updateProtocol:2, manifest:1, account:'A', phase:'idle', reads:0, posts:[], turns:[], sockets:[] };
  const receipt = () => Response.json({ phase:s.phase, issue:s.issue, failureCount:s.failures, ...(s.phase !== 'idle' && { version: s.targetVersion || version }), updateProtocol:s.updateProtocol, backgroundUpdate:true });
  window.postMessage = ({ pluginMessage:m }) => {
    if (m?.type === 'init') native({ ...m, protocol:6, config:{ token:'paired', chatId:chat.id } });
    if (m?.type === 'snapshot') native({ ...m, selection:{ fileKey:'doc', pageId:'page' } });
  };
  window.WebSocket = class {
    static OPEN = 1;
    readyState = 1;
    constructor() { s.sockets.push(this); }
    send() {}
    close() { this.readyState = 3; }
  };
  window.fetch = async (url, { body }) => {
    const route = new URL(url).pathname;
    if (s.offline) throw Error('service restarting');
    if (route === '/health') return Response.json({ product:'vizzie-deskmate', connected:true });
    if (route === '/connector-release') {
      const target = s.targetVersion || version;
      return Response.json({
        connector: {
          ...connector,
          version: target,
          url: `https://github.com/aj14n/vizzie-deskmate/releases/download/v${target}/vizzie-deskmate-doubao-${target}.zip`,
        },
      });
    }
    if (route === '/connector-update') {
      if (body) {
        s.posts.push(JSON.parse(body));
        s.phase = 'preparing';
        if (s.loseReply) { s.statusError = 503; throw Error('lost update reply'); }
      } else {
        s.reads++;
        if (s.statusError) return Response.json({ error:'Status unavailable' }, { status:s.statusError });
        if (s.hold === s.reads) {
          const result = receipt();
          return new Promise(resolve => { s.release = () => resolve(result); });
        }
      }
      return receipt();
    }
    if (route.endsWith('/turn')) { s.turns.push(JSON.parse(body)); return Response.json({}); }
    if (route === '/capabilities') {
      if (s.account === 'changed') return Response.json({ issue:'account_changed', error:'豆包账号已切换' }, { status:400 });
      return Response.json({
        version: s.current || (s.protocol === 6 ? version : '0.2.25'),
        accountScope: s.account,
        connected: true,
        releaseManifestProtocol: s.manifest,
        canvas: { protocol: s.protocol },
        models: [{ id: 'm', name:s.modelName }],
        accountSkillProtocol: 1, skills:s.skills,
      });
    }
    if (route.startsWith('/chats') && s.account === 'changed') {
      s.blockedReads = (s.blockedReads || 0) + 1;
      return Response.json({ issue:'account_changed', error:'豆包账号已切换' }, { status:409 });
    }
    if (route === '/chats/late-chat/events') return Response.json(other);
    if (route === '/chats') return Response.json(body ? chat : s.account === 'B' ? [chat] : [chat, other]);
    if (route === '/chats/late-chat') return new Promise(resolve => { s.late = () => resolve(Response.json(other)); });
    if (route.startsWith('/chats/saved') || route.startsWith('/chats/new')) return Response.json(chat);
    throw Error(route);
  };
  async function ready(n) {
    for (let count = 0; count < 80 && !s.sockets[n]; count++) await tick(50);
    check(s.sockets[n], 'missing socket ' + n);
    await s.sockets[n].onmessage({ data:JSON.stringify({ type:'ready' }) });
    await tick(150);
  }
  function wake() {
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
  }
  async function draft() {
    const editor = $('[role=textbox]');
    editor.replaceChildren('草稿内容');
    editor.dispatchEvent(new Event('input', { bubbles:true }));
    const drop = new DataTransfer(), input = $('input[type=file]');
    drop.items.add(new File(['abc'], 'brief.txt'));
    input.files = drop.files;
    input.dispatchEvent(new Event('change', { bubbles:true }));
    for (let count = 0; count < 100 && !$('#draft-attachments'); count++) await tick(10);
    check($('#draft-attachments') && !$('#send-btn').disabled, 'missing ready draft');
  }
  return { s, chat, other, ready, wake, draft };
}

test('wake, network recovery and a lost update receipt submit one upgrade, keep draft and attachments, and isolate account switches', t => runPanel(t, async ({ $, tick, check, s, chat, ready, wake, draft }) => {
  s.loseReply = true;
  s.modelName = 'Doubao Seed 2.0 Pro';
  s.skills = [{ name:'poster', key:'plugin:poster', scope:'plugin', available:true, verified:true }];
  await ready(0);
  const label = $('#run-model-label');
  check(innerWidth === 320 && innerHeight === 680 && $('#composer-skill-btn'), 'expected narrow skill toolbar');
  check(label.scrollWidth <= label.clientWidth + 1, 'clipped model name');
  await draft();
  check(s.posts.length === 0, 'early update before protocol downgrade');
  const views = [];
  const watch = new MutationObserver(() => { if ($('#view-settings') || $('.vd-setup')) views.push('left chat'); });
  watch.observe(document.documentElement, { childList:true, subtree:true });
  s.protocol = 5;
  wake();
  await tick(400);
  check(s.posts.length === 1 && s.posts[0].automatic && $('.vd-upgrade') && $('#send-btn').disabled, 'did not submit single in-place upgrade after lost reply');
  s.statusError = 0;
  for (const phase of ['waiting', 'installing']) {
    s.phase = phase;
    wake();
    await tick(2200);
    check(!$('.vd-welcome').checkVisibility() && $('#draft-attachments').checkVisibility(), 'suggestions displaced recovery');
    check(!$('#run-settings-btn').checkVisibility(), 'empty model picker during recovery');
    check($('.vd-upgrade').textContent.includes(phase === 'waiting' ? '任务结束' : '安装更新'), 'lost receipt was not reconciled');
  }
  s.offline = true;
  wake();
  await tick(2200);
  s.offline = false;
  s.phase = 'done';
  s.protocol = 6;
  wake();
  await ready(1);
  watch.disconnect();
  check(!views.length && !$('.vd-upgrade') && $('#conv-title').textContent === chat.title && !$('#send-btn').disabled, 'chat not restored');
  check($('[role=textbox]').textContent.includes('草稿内容') && $('.vd-draft-chip-name')?.textContent === 'brief.txt', 'lost draft or attachment across upgrade');
  check($('.vd-welcome').checkVisibility() && $('#run-settings-btn').checkVisibility() && $('#composer-skill-btn'), 'toolbar not restored');
  const reads = s.reads;
  await tick(4500);
  check(s.reads === reads, 'polling after recovery');
  check(s.posts.length === 1 && s.turns.length === 0, 'duplicate update or automatic turn');
  $('#history-drawer-btn').click();
  await tick(50);
  $('[data-chat-id=late-chat]').click();
  await tick(50);
  check(typeof s.late === 'function', 'no pending A chat');
  s.account = 'changed';
  wake();
  await tick(250);
  check($('#view-settings') && !$('#draft-attachments') && s.sockets[1].readyState === 3, 'old session still active');
  s.account = 'B';
  Object.assign(chat, { id:'new', title:'新账号会话' });
  $('#settings-refresh-btn').click();
  await ready(2);
  check($('#conv-title')?.textContent === chat.title, 'B not ready');
  s.late();
  await tick(150);
  check($('#conv-title')?.textContent === chat.title && !$('#draft-attachments') && !document.body.innerText.includes('旧账号')
    && !document.body.innerText.includes('草稿内容') && !s.turns.length, 'A overwrote B');
}, recoveryFixture, 320));

test('a late idle receipt from a prior socket cannot enable sending while installing', t => runPanel(t, async ({ $, tick, check, s, ready, wake, draft }) => {
  await ready(0);
  await draft();
  s.hold = s.reads + 1;
  $('#settings-btn').click();
  await tick(50);
  $('#settings-close-btn').click();
  await tick(50);
  check(!!s.release, 'old receipt not held');
  s.sockets[0].onclose();
  s.phase = 'installing';
  wake();
  await ready(1);
  s.release();
  await tick(500);
  $('#send-btn').click();
  await tick(150);
  check(!s.turns.length && $('#send-btn').disabled, 'turns=' + s.turns.length + ' reads=' + s.reads + ' label=' + $('#conn-label').textContent);
}, recoveryFixture));

test('missing canvas protocol never triggers an automatic update', t => runPanel(t, async ({ s, tick, check }) => {
  s.protocol = undefined;
  await tick(1500);
  check(s.reads > 0, 'no status lookup');
  check(!s.posts.length, 'unexpected update ' + JSON.stringify(s.posts));
}, recoveryFixture));

test('unknown update protocol exposes an enabled recovery action after grace period', t => runPanel(t, async ({ $, s, tick, check }) => {
  s.protocol = 5;
  s.updateProtocol = undefined;
  await tick(48000);
  check(!s.posts.length && !!$('.vd-service button:not(:disabled)'), 'reads=' + s.reads + ' ' + $('.vd-service')?.textContent);
}, recoveryFixture));

test('completed update stops polling and drops updating label after account switch', t => runPanel(t, async ({ $, s, tick, check, ready, wake }) => {
  s.phase = 'done';
  await ready(0);
  s.account = 'changed';
  wake();
  await tick(300);
  check($('#view-settings') && $('#conn-label').textContent !== '正在更新', 'wrong label=' + $('#conn-label').textContent);
  const before = s.reads;
  await tick(8500);
  check(s.reads === before, 'extra reads=' + (s.reads - before) + ' label=' + $('#conn-label').textContent);
}, recoveryFixture));

test('delayed update receipt on a new socket blocks sending until resolved', t => runPanel(t, async ({ $, s, tick, check, ready, draft, wake }) => {
  await ready(0);
  await draft();
  s.sockets[0].onclose();
  s.phase = 'installing';
  s.hold = s.reads + 1;
  wake();
  await ready(1);
  check(!!s.release, 'no new status query');
  await tick(200);
  const pendingLabel = $('#conn-label').textContent;
  check(pendingLabel !== '已连接' && $('#send-btn').disabled, 'allowed send before receipt: ' + pendingLabel);
  $('#send-btn').click();
  await tick(150);
  s.release();
  await tick(250);
  check(!s.turns.length && $('#send-btn').disabled, 'POSTs=' + s.turns.length + ' after=' + $('#conn-label').textContent);

  s.sockets[1].onclose();
  s.phase = 'idle';
  s.hold = s.reads + 1;
  wake();
  await ready(2);
  check($('#send-btn').disabled, 'allowed send before idle receipt');
  s.release();
  await tick(250);
  check(!s.turns.length && !$('#send-btn').disabled && $('[role=textbox]').textContent.includes('草稿内容'), 'idle receipt did not restore draft and send');
}, recoveryFixture));

test('account change during waiting allows refresh and reconnect to the new account after update completes', t => runPanel(t, async ({ $, s, chat, tick, check, ready }) => {
  s.targetVersion = '0.2.27';
  s.current = '0.2.26';
  await ready(0);
  check(s.posts.length === 1, 'missing upgrade');
  s.phase = 'waiting';
  await tick(2300);
  s.account = 'changed';
  await s.sockets[0].onmessage({ data:JSON.stringify({ type:'account_issue', issue:'account_changed' }) });
  await tick(300);
  check($('#view-settings'), 'missing account change');
  const before = s.reads;
  s.phase = 'done';
  s.current = '0.2.27';
  s.account = 'B';
  Object.assign(chat, { id:'new', title:'新账号会话' });
  await tick(8800);
  const refresh = $('#settings-refresh-btn');
  const reconnect = Array.from(document.querySelectorAll('button')).find(x => x.textContent.includes('重新连接'));
  check((!refresh.disabled || (reconnect && !reconnect.disabled)) && s.reads === before,
    'refresh disabled=' + refresh.disabled + ' reads=' + (s.reads - before));
  (!refresh.disabled ? refresh : reconnect).click();
  await ready(1);
  check($('#conn-label').textContent === '已连接' && $('#conv-title')?.textContent === chat.title, 'did not reconnect to B');
}, recoveryFixture));

test('open settings drops previous account permission cards and stops reading chats on account change', t => runPanel(t, async ({ $, s, other, tick, check, ready }) => {
  s.targetVersion = '0.2.27';
  s.current = '0.2.26';
  Object.assign(other, { state:'waiting_permission', seq:3, events:[
    { seq:1, requestId:'earlier', kind:'user', data:{ text:'request from A' } },
    { seq:2, requestId:'earlier', kind:'started', data:{} },
    { seq:3, requestId:'earlier', kind:'permission', data:{ id:'read', tool:{ title:'Read' }, options:[{ kind:'allow_once', optionId:'once' }] } },
  ] });
  await ready(0);
  s.phase = 'waiting';
  await tick(2300);
  $('#settings-btn').click();
  await tick(200);
  check($('.waiting-task')?.innerText.includes('旧账号'), 'missing initial waiting task');
  s.account = 'changed';
  await s.sockets[0].onmessage({ data:JSON.stringify({ type:'account_issue', issue:'account_changed' }) });
  await tick(6500);
  check(!$('.waiting-task') && !s.blockedReads, 'task=' + !!$('.waiting-task') + ' reads=' + s.blockedReads);
}, recoveryFixture));

test('account recovery cannot reuse the idle check from before the new socket was ready', t => runPanel(t, async ({ $, s, tick, check, ready, draft, wake }) => {
  await ready(0);
  await draft();
  await s.sockets[0].onmessage({ data:JSON.stringify({ type:'account_issue', issue:'account_unavailable' }) });
  await tick(50);
  check($('#send-btn').disabled, 'account verification not paused');
  wake();
  for (let i = 0; i < 80 && !s.sockets[1]; i++) await tick(50);
  check(s.sockets[1], 'missing replacement socket');
  s.phase = 'installing';
  s.hold = s.reads + 1;
  await ready(1);
  check(!!s.release && $('[role=textbox]').textContent.includes('草稿内容'), 'missing status check or draft');
  const blocked = $('#send-btn').disabled;
  $('#send-btn').click();
  await tick(100);
  s.release();
  await tick(100);
  check(blocked && !s.turns.length && $('#send-btn').disabled, 'blocked=' + blocked + ' turns=' + s.turns.length);
}, recoveryFixture));

test('protocol 5 offers retry after update status returns HTTP 404', t => runPanel(t, async ({ $, s, tick, check }) => {
  s.protocol = 5;
  s.statusError = 404;
  await tick(48000);
  const retry = Array.from(document.querySelectorAll('.vd-service button')).find(b => b.textContent.includes('重新检查'));
  check(!s.posts.length && retry && !retry.disabled, 'missing retry after ' + s.reads + ' reads');
  const box = retry.getBoundingClientRect();
  check(retry.contains(document.elementFromPoint(box.x + box.width/2, box.y + box.height/2)), 'retry is obscured');
  s.statusError = 0;
  retry.click();
  await tick(600);
  check(s.posts.length === 1 && s.posts[0].automatic, 'update posts=' + s.posts.length);
}, recoveryFixture, 320));

test('wake reads share one request and a new socket invalidates a late manual refresh', t => runPanel(t, async ({ $, s, tick, check, ready, wake, draft }) => {
  await ready(0);
  await draft();
  const request = window.fetch;
  const focus = Promise.withResolvers(), refresh = Promise.withResolvers();
  let focusReads = 0, manualReads = 0;
  window.fetch = async (url, options) => {
    const route = new URL(url).pathname;
    if (route === '/capabilities' && !manualReads) {
      focusReads++;
      await focus.promise;
    }
    if (route === '/refresh') {
      manualReads++;
      return refresh.promise;
    }
    return request(url, options);
  };
  wake();
  wake();
  await tick(50);
  check(focusReads === 1, 'overlapping wake requests');
  focus.resolve();
  await tick(100);
  check($('[role=textbox]').textContent.includes('草稿内容') && !$('#send-btn').disabled, 'same account lost draft');
  $('#settings-btn').click();
  await tick(100);
  $('#settings-refresh-btn').click();
  await tick(50);
  check(manualReads === 1, 'manual refresh not pending');
  s.sockets[0].onclose();
  wake();
  await ready(1);
  refresh.resolve(Response.json({ accountScope:'A', canvas:{ protocol:5 }, version:'0.2.25', connected:true }));
  await tick(150);
  check($('#view-settings') && !$('#settings-refresh-btn').disabled && !s.posts.length, 'late refresh applied');
  $('#settings-close-btn').click();
  await tick(100);
  check($('#draft-attachments') && $('[role=textbox]').textContent.includes('草稿内容') && !$('#send-btn').disabled, 'late refresh blocked draft');
}, recoveryFixture));

test('a changed scope on the same paired connector clears the prior draft without a socket notice', t => runPanel(t, async ({ $, s, tick, check, ready, wake, draft }) => {
  await ready(0);
  await draft();
  s.account = 'B';
  wake();
  await tick(150);
  check($('#view-settings') && s.sockets[0].readyState === 3 && !$('#draft-attachments') && !document.body.innerText.includes('草稿内容'), 'changed scope kept previous account');
}, recoveryFixture));
