import test from 'node:test';
import { runPanel } from './doubao-panel-browser.js';

// Only model the external boundaries. All navigation and edits exercise the
// bundled panel, including the real WebSocket and host message handlers.
async function panel({ $, native, check, tick, connector, editor }) {
  const started = performance.now(), token = 'f'.repeat(64), copied = [];
  let onPlacement;
  const nextPlacement = () => new Promise(resolve => { onPlacement = resolve; });
  const selection = {fileKey:'file',pageId:'page',pageName:'主页',nodes:[]};
  Object.defineProperty(navigator,'platform',{value:'MacIntel',configurable:true});
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text => copied.push(text)}});
  const {init, routes, host, sockets, outgoing, requests, emit, beginTurn} = await connector({onHost(message) {
    if (message.type === 'place-image' && message.action === 'place') onPlacement?.(message);
    if (message.type === 'snapshot') native({ ...message, selection:structuredClone(selection) });
    if (message.type === 'read-pairing') native({ type:'pairing', requestId:message.requestId });
    if (message.type === 'set-panel-minimized') native({type:'panel-state',minimized:message.minimized});
  }});
  const enter = options => {
    const key = new KeyboardEvent('keydown', { key:'Enter', bubbles:true, cancelable:true, ...options });
    editor().dispatchEvent(key);
    return key.defaultPrevented;
  };
  const at = Date.now() - 30000;
  const turn = (id, start, title) => [
    { seq:start, kind:'user', data:{ text:title }, at, requestId:id },
    { seq:start+1, kind:'started', data:{ sessionId:'session' }, at:at+100, requestId:id },
    { seq:start+4, kind:'native', data:{ sessionUpdate:'agent_message_chunk', messageId:id, content:{type:'text',text:title+'结果'} }, at:at+4000, requestId:id },
    { seq:start+6, kind:'finished', data:{ state:'done' }, at:at+12000, requestId:id },
  ];
  const a = { id:'A', title:'历史标题', events:turn('last',80,'历史内容'), seq:86, before:80, state:'done', updatedAt:at, permissionMode:'ask_risky' };
  const b = { id:'B', title:'其他文件', state:'waiting_permission', seq:2, updatedAt:at-30000, events:[] };
  const current = routes['/health'];
  current.instanceId = 'test';
  const capabilities = {
    connected:true, accountScope:'account-A', accountSkillProtocol:2, canvas:{protocol:6}, models:[{id:'m',name:'Model'}],
    permissionOptions:['ask_always','ask_risky','always_allow'].map(value => ({value})), preferred:{model:'m'},
  };
  Object.assign(routes, {
    '/capabilities':capabilities, 'POST /refresh':capabilities,
    'POST /login/cancel': {ok:true},
    'POST /setup/claim': () => Response.json({pending:true},{status:202}),
    'POST /chats':{ id:'C', state:'idle', seq:0, events:[] },
    '/chats':[b,a], '/chats/A':a, '/chats/B':b, '/chats/A/events':({search}) => search === '?before=80'
      ? {seq:a.seq,state:a.state,events:turn('older',10,'更早内容')} : {seq:a.seq,state:a.state,events:[]},
    'POST /chats/A/rename':({body}) => { a.title = body.title; return a; },
  });
  const calls = path => requests.filter(r => r.path === path);
  const turns = () => requests.filter(r => r.path.endsWith('/turn'));
  const accept = chatId => {
    routes['POST /chats/' + chatId + '/turn'] = ({body}) =>
      Response.json({ chatId, requestId:body.requestId, state:'connecting' }, {status:202});
  };
  const wake = async () => { window.dispatchEvent(new Event('focus')); await tick(60); };
  const start = async (config = {token,chatId:'A'}, nodes = []) => {
    selection.nodes = nodes;
    native({...init,protocol:6,receiptLookup:1,selection,config});
    await tick(60);
  };
  const geometry = () => {
    for (const button of document.querySelectorAll('button')) {
      if (!button.checkVisibility() || button.closest('[aria-hidden=true]')) continue;
      const box = button.getBoundingClientRect();
      if (box.width && box.left > 0 && box.left < innerWidth) check(box.right <= innerWidth + 1, 'button clipped ' + button.outerHTML.slice(0,130));
    }
    check(document.documentElement.scrollWidth <= innerWidth, 'panel horizontal overflow');
  };
  const px = (selector, property) => parseFloat(getComputedStyle($(selector))[property]);
  const radius = value => $('#vd-frame').style.setProperty('--vd-radius-compact',value+'px');
  return { started, token, routes, a, b, current, capabilities, host, requests, outgoing, sockets, copied, nextPlacement,
    calls, turns, start, enter, wake, emit, beginTurn, geometry, px, radius, accept, selection };
}

async function home({ $, tick, check, start, routes, calls, click, turns, started, editor, enter, input, attach, emit, sockets,
  wake, outgoing, host, geometry, px, radius, accept, selection, native }) {
  accept('C');
  routes['POST /chats/C/cancel'] = () => Response.json({state:'cancelling'}, {status:202});
  const capabilities = routes['/capabilities'], ready = Promise.withResolvers(), rows = routes['/chats'];
  routes['/capabilities'] = () => ready.promise;
  const history = Promise.withResolvers();
  routes['/chats'] = () => history.promise;
  await start(undefined, [{id:'a',name:'Card',type:'FRAME'}]);
  const elapsed = performance.now() - started, editable = editor()?.isContentEditable;
  check(elapsed < 1000 && editable, `first editor at ${elapsed}ms, editable=${editable}`);
  check($('#conn-label').innerText === '连接豆包中' && !calls('/chats').length, 'first local feedback or premature history');
  await input('旧草稿');
  check($('#send-btn').disabled && !turns().length, 'sent before verification');
  ready.resolve(capabilities);
  await tick(80);
  check(!$('#send-btn').disabled && !calls('/chats/A').length && editor().innerText === '旧草稿', 'history blocked first input or old chat reopened');
  await click('#history-drawer-btn');
  check(calls('/chats').length === 1, 'concurrent history reads were not shared');
  routes['/chats'] = rows;
  history.resolve(rows);
  await tick(30);
  check(calls('/chats').every(r => r.method === 'GET'), 'early empty chat');
  await click('#history-drawer-btn');
  await click('#selection-btn');
  $('#selection-close-btn').focus();
  check(document.activeElement.id === 'selection-close-btn', 'selection close cannot receive focus');
  await click('#selection-close-btn');
  check(document.activeElement.id === 'selection-btn', 'selection keyboard focus lost');
  check($('.vd-history-alert')?.innerText === '1', 'pending task did not badge the drawer');
  await emit(rows[1], 'question', { id:'later' }, 'later', 'waiting_input');
  await tick();
  check($('.vd-history-alert').innerText === '2' && $('#mini-label').textContent === '等待回答', 'mini did not follow the most recent waiting chat');
  check($('#run-settings-btn').title.includes('全部允许'), 'default permission hidden');
  const br = () => document.createElement('br');
  editor().dispatchEvent(new CompositionEvent('compositionstart', {bubbles:true}));
  await input('标  题',br(),'');
  enter({isComposing:true});
  enter({});
  editor().dispatchEvent(new CompositionEvent('compositionend', {bubbles:true}));
  enter({keyCode:229});
  check(!enter({shiftKey:true}), 'shift enter was intercepted');
  await tick(30);
  check(!turns().length && !calls('/chats').some(r => r.method === 'POST'), 'IME submitted');
  radius(15);
  check(px('#send-btn','height') === 32 && px('#send-btn','width') === 32, 'send button geometry');
  geometry();
  const reservation = Promise.withResolvers();
  routes['POST /chats'] = () => reservation.promise;
  enter({});
  await tick(30);
  check(!turns().length, 'sent before the reservation succeeded');
  selection.nodes = [{id:'b',name:'Other',type:'FRAME'}];
  native({type:'selection', selection:structuredClone(selection)});
  const chat = {id:'C',title:'标  题',state:'idle',seq:0,events:[]};
  reservation.resolve(chat);
  await tick(30);
  const first = turns()[0]?.body;
  check(first?.selection.nodes[0]?.id === 'a', 'the first send used a later selection');
  check(host.some(m => m.type === 'bind-page' && m.chatId === 'C' && m.requestId === first.requestId),
    'the new conversation lost its original page');
  check(first?.prompt === '标  题' && first.permissionMode === 'always_allow', 'wrong IME text or initial permission');
  check(calls('/chats').filter(r => r.method === 'POST').length === 1, 'wrong creation count');
  await emit(chat, 'user', {text:first.prompt}, first.requestId, 'connecting');
  check(editor().isContentEditable && !editor().innerText && $('#stop-btn'), 'preparation locked the next draft');
  await input('准备时开始');
  enter({});
  await emit(chat, 'started', {}, first.requestId, 'running');
  check(turns().length === 1 && editor().innerText === '准备时开始', 'a delayed start queued or erased the next input');
  // Include a long path so even narrow fallback fonts on Linux require wrapping.
  const long = '允许当前会话读取并修改项目目录 design-system/components/illustrations/exported-assets 中的设计规范、全部图像和导出文件';
  await emit(chat,'permission',{ id:'permission',tool:{title:'Read'},options:[{kind:'allow_once',optionId:'ok',name:long}] },first.requestId,'waiting_permission');
  const permission = $('.vd-interact-foot .vd-action');
  check(!!permission && permission.innerText === long && permission.offsetHeight > 30 && permission.scrollWidth <= permission.clientWidth, 'permission did not wrap');
  await input('下一行',br(),br(),'');
  await attach('参考图.png');
  enter({});
  await tick(30);
  check($('#stop-btn') && turns().length === 1 && $('#draft-attachments'), 'busy enter queued or lost file');
  await click('#minimize-btn');
  await sockets.at(-1).receive({type:'canvas_receipt_lookup',lookupId:'check'});
  check(host.some(item => item.lookupId === 'check'), 'minimizing detached the canvas');
  await click('#restore-btn');
  await click('#stop-btn');
  check(calls('/chats/C/cancel').at(-1)?.body.requestId === first.requestId, 'stopped another request');
  await emit(chat, 'finished', {state:'cancelled'}, first.requestId);
  await tick(80);
  check($('#send-btn') && turns().length === 1 && $('#draft-attachments') && editor().innerText.includes('下一行'), 'stop consumed next input');
  await wake();
  check(turns().length === 1 && !host.some(item => item.type === 'save-config' && item.chatId), 'replayed on wake or saved chat');
  await click('#send-btn');
  check(turns()[1].body.prompt === '下一行\n' && turns()[1].body.attachments[0].data === 'YWJj', 'intentional newline or attachment lost');
  check(outgoing.some(r => r.type === 'chat_view' && r.chatId === 'C'), 'current view missing');
  native({type:'selection', selection:{...selection, pageId:'second'}});
  await tick();
  check(outgoing.filter(m => m.type === 'target').map(m => m.pageId).join() === 'page,second', 'wrong target registration');
}

for (const width of [320, 400]) test(`history stays complete when ${width === 320 ? 'paging' : 'reset'} finishes last`, t =>
  runPanel(t, async ({ $, start, open, routes, tick, click, input, editor, sockets, check }) => {
    const slow = Promise.withResolvers(), resetLast = innerWidth === 400;
    const page = (seq, text, before) => ({
      before, state:'done', seq:302, events:[
        {seq, requestId:text, kind:'user', data:{text}},
        {seq:seq + 1, requestId:text, kind:'started', data:{sessionId:'session'}},
        {seq:seq + 2, requestId:text, kind:'finished', data:{state:'done'}},
      ],
    });
    const latest = page(300, '最新一轮', 300);
    const older = { ...page(10, '更早一轮'), seq:86 };
    const reset = { ...latest, reset:true };
    routes['/chats/A/events'] = ({search}) => {
      if (search === '?before=80') return resetLast ? older : slow.promise;
      if (search === '?before=300') return page(200, '中间一轮', 200);
      if (!resetLast) return reset;
      if (new URLSearchParams(search).get('from') !== '10') return slow.promise;
      return { ...reset, refreshed:[...older.events, {
        seq:110, requestId:'更早一轮', kind:'native_history',
        data:{sessionId:'session', tools:[], answers:[{messageId:'late', text:'补回的答复', final:true}]},
      }] };
    };
    await start();
    await open('A');
    await input('保留草稿');
    const gap = () => sockets[0].receive({type:'event', chatId:'A', event:latest.events.at(-1)});
    if (resetLast) await gap();
    await click('.vd-earlier button');
    if (!resetLast) await gap();
    await tick(60);
    slow.resolve(resetLast ? reset : older);
    await tick(60);
    const log = $('#messages-area').innerText;
    check(log.includes('最新一轮') && editor().textContent === '保留草稿', 'lost latest turn or local draft');
    check(log.includes(resetLast ? '补回的答复' : '中间一轮'), 'stale response hid history');
  }, panel, width));

async function history({ $, start, open, a, b, routes, click, check, input, editor, calls, turns, outgoing, emit, px, radius, geometry, tick, copied }) {
  await start();
  check(!calls('/chats/A').length && !$('.vd-turns'), 'automatically resumed history');
  await open('A');
  check($('#conv-title').innerText === a.title && $('#messages-area').innerText.includes('历史内容结果'), 'history missing');
  check($('#run-settings-btn').title.includes('按需确认'), 'changed historical permission');
  await input('不要丢');
  radius(15);
  check(px('.vd-earlier button','height') === 26 && px('.vd-earlier button','borderRadius') === 8, 'earlier button affected by compact controls');
  await click('.vd-earlier button');
  check(calls('/chats/A/events').some(r => r.search === '?before=80'), 'incorrect page cursor');
  check(document.querySelectorAll('.vd-msg-user').length === 2 && !$('.vd-earlier'), 'missing or duplicated page');
  check($('.vd-reply-footer.is-earlier') && $('.vd-reply-footer.is-latest') &&
    px('.vd-reply-meta','fontSize') === 10.5 && $('.vd-reply-meta').innerText.includes('用时 12s'), 'completion footer changed');
  await click('.vd-copy-btn');
  check(copied[0] === '更早内容结果', 'wrong response copied');
  $('#conv-title').dispatchEvent(new MouseEvent('dblclick', {bubbles:true}));
  await tick();
  const title = $('#conv-rename-input');
  check(title?.maxLength === 40, 'missing inline rename');
  title.value = '取消';
  title.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
  await tick();
  check(!calls('/chats/A/rename').length, 'escape renamed');
  const listing = Promise.withResolvers(), prior = structuredClone(routes['/chats']);
  if (innerWidth === 320) routes['/chats'] = () => listing.promise;
  await click('#history-drawer-btn');
  await click('[data-chat-id=A] + .vd-drawer-rename');
  const rename = $('.vd-drawer-rename-input');
  rename.value = '重新命名';
  rename.blur();
  await tick(40);
  check(a.title === '重新命名' && $('#conv-title').innerText === a.title, 'title not saved on blur');
  routes['/chats'] = [b,a];
  listing.resolve(prior);
  await tick();
  check($('#conv-title').innerText === a.title, 'late drawer listing undid a confirmed rename');
  await click('[data-chat-id=B]');
  const view = outgoing.filter(m => m.type === 'chat_view').at(-1);
  check(view.chatId === b.id && view.draftChatIds.join() === 'A' && !JSON.stringify(view).includes('不要丢'), 'unprotected or leaked draft');
  await open('A');
  check(editor().textContent === '不要丢', 'lost draft on navigation');
  await emit(a,'user',{text:'之前的输入'},'rejected','connecting');
  await emit(a,'finished',{state:'failed',historyOnly:true,rejected:true},'rejected');
  check(!editor() && !$('#send-btn') && !$('#attach-btn') && $('#messages-area').innerText.includes('历史内容结果'), 'read-only lost work or left composer');
  check($('.vd-readonly button').innerText.includes('新建会话') && px('.vd-readonly button','height') === 26 &&
    px('.vd-readonly button','borderRadius') === 8, 'read-only button style');
  const line = $('.vd-readonly');
  check(getComputedStyle(line,'::before').width === getComputedStyle(line,'::after').width, 'unequal rules');
  geometry();
  await click('.vd-readonly button');
  check(!editor().innerText && !turns().length && !calls('/chats').some(r => r.method === 'POST'), 'read-only was rebound or copied');
}

for (const width of [320, 400]) {
  test(`editable home, IME, permissions and manual follow-up at ${width}px`, t => runPanel(t, home, panel, width));
  test(`paged history, rename and read-only boundaries at ${width}px`, t => runPanel(t, history, panel, width));
}

for (const width of [320, 400]) test('Windows setup and repair offer both copy formats at ' + width, t =>
  runPanel(t, async ({ $, start, check, routes, current, copied, host, click, wake, tick, geometry, token }) => {
    Object.defineProperty(navigator, 'platform', { value:'Win32' });
    routes['/health'] = () => { throw Error('offline'); };
    await start({});
    const ai = '.choices button:first-child', ps = '.choices button:last-child';
    check($(ai).innerText === '复制 AI 安装指令' && $(ps).innerText === '复制 PowerShell 命令', 'Windows actions');
    await click(ai);
    await click(ps);
    check(copied[0].split('\n').includes(copied[1]) && /^& \{ .+ setup \} catch/.test(copied[1]) &&
      $('.prepare').innerText.includes('命令已复制'), 'command or copy destination changed');
    await click('.prepare summary');
    const field = $('.prepare input');
    const diagnose = async text => {
      field.value = text;
      field.dispatchEvent(new Event('input', { bubbles:true }));
      await tick();
      check(!field.value && !$('.prepare').innerText.includes('private'), 'retained user output');
      return $('.prepare details').innerText;
    };
    check((await diagnose('CreateProcess rejected: blocked by policy')).includes('尚未运行'), 'policy confused with repair');
    const receipt = {approved:false,phase:'setup',issue:'repair',error:'private'};
    check((await diagnose(JSON.stringify(receipt))).includes('未注明'), 'guessed cause of legacy repair');
    check((await diagnose(JSON.stringify({...receipt,step:'task_register'}))).includes('注册 Windows 计划任务'), 'missing diagnosis');
    await click('.prepare > button');
    check($(ai).innerText === '复制 AI 修复指令', 'no repair from unpaired panel');
    await click(ps);
    const setup = host.findLast(m => m.type === 'save-config').setup;
    check(setup.mode === 'repair' && setup.commandOnly && copied[2].includes(' repair } catch') &&
      !copied[2].includes(setup.verifier), 'repair repeated setup or exposed verifier');
    geometry();
    routes['/health'] = current;
    await wake();
    check($(ai).innerText === '复制 AI 修复指令', 'repair lost before approval');
    routes['POST /setup/claim'] = {token};
    await wake();
    check(!$('.vd-setup') && $('#prompt-editor'), 'repair did not pair');
  }, panel, width));

async function onboarding({ $, check, start, routes, current, capabilities, token, copied, host, calls, click, wake, tick, px, geometry }) {
  routes['/health'] = () => { throw Error('offline'); };
  await start({});
  check($('.vd-setup') && px('.prepare button','height') === 42 && !calls('/capabilities').length, 'first-time setup');
  geometry();
  check($('.vd-setup h2').innerText === '开始使用设计同桌' && $('.prepare button').innerText === '复制安装指令' &&
    $('#conn-label').innerText === '未连接', 'fresh setup offered an upgrade');
  const manual = innerWidth === 320;
  const focus = $('.guide');
  focus.tabIndex = -1;
  focus.focus();
  let field;
  document.execCommand = command => {
    field = document.activeElement;
    if (!manual && command === 'copy') copied.push(field.value);
    return !manual;
  };
  const denyClipboard = async () => { throw Error('blocked'); };
  if (manual) navigator.clipboard.writeText = denyClipboard;
  await click('.prepare button');
  const setup = host.findLast(m => m.type === 'save-config').setup;
  if (!manual) {
    check(!field && copied.length === 1, 'native clipboard was bypassed');
    navigator.clipboard.writeText = denyClipboard;
    await click('.guide .vd-mini-btn');
  }
  check(field?.style.opacity === '0' && !field.isConnected && document.activeElement === focus, 'clipboard focus or cleanup');
  if (manual) {
    const fallback = $('.prepare textarea');
    check(fallback?.value === field.value && !$('.guide .vd-mini-btn'), 'denied copy reported success');
    fallback.select();
    fallback.dispatchEvent(new Event('copy', { bubbles:true }));
    await tick();
    check($('.guide .vd-mini-btn') && !field.value.includes(setup.verifier), 'manual copy was lost');
  } else {
    check(copied.length === 2 && copied[0] === copied[1] && !copied[0].includes(setup.verifier), 'setup changed or leaked verifier');
  }
  const qr = document.createElement('canvas').toDataURL();
  let id = 0;
  routes['/health'] = current;
  routes['POST /setup/claim'] = {token};
  routes['/capabilities'] = () => Response.json({issue:'login_required'}, {status:409});
  routes['POST /login/start'] = () => ({id:String(++id),state:'waiting',image:qr});
  routes['/login/status'] = () => ({id:String(id),state:'expired'});
  await wake();
  check($('.scan img')?.src === qr && !$('.vd-turns'), 'first paired panel did not start QR');
  // The CLI may be busy with the QR flow when the service retries account verification.
  routes['/capabilities'] = () => Response.json({issue:'account_unavailable'}, {status:409});
  await wake();
  check($('.scan img')?.src === qr && $('#conn-label').innerText === '等待登录' &&
    calls('/login/start').length === 1, 'account probe hid or restarted the active QR');
  const claim = calls('/setup/claim')[0];
  check(claim.headers.Authorization === 'Setup ' + setup.verifier && claim.redirect === 'error' &&
    host.some(m => m.type === 'save-config' && m.token === token && m.wasConnected === true && Object.keys(m).length === 3),
    'pairing depends on login or retains a setup proof');
  await tick(1350);
  check($('.scan.expired') && calls('/login/start').length === 1, 'expired login automatically restarted');
  routes['/capabilities'] = () => Response.json({issue:'login_required'}, {status:409});
  await click('.scan.expired button');
  check(calls('/login/start').length === 2 && $('.scan img'), 'refresh missing');
  await click('.cancel button');
  await tick(3000);
  check(calls('/login/cancel').length === 1 && calls('/login/start').length === 2 && !$('.scan') &&
    $('.vd-setup h2').innerText === '已取消登录', 'cancel restarted or retained QR');
  geometry();
  await click('.signin button');
  current.starting = true;
  routes['/login/status'] = {id:'3',state:'done'};
  await tick(1400);
  await wake();
  check(!$('.vd-setup') && $('#conn-label').innerText === '连接豆包中' &&
    $('#send-btn').disabled, 'stale login_required replaced a confirmed login during startup');
  current.starting = false;
  routes['/capabilities'] = capabilities;
  await wake();
  check($('#prompt-editor')?.isContentEditable && $('#conn-label').innerText === '已连接' &&
    !calls('/chats/A').length && !calls('/chats').some(c => c.method === 'POST'), 'login reentered an old chat');
  check(calls('/login/start').every(c => c.body.panelId === host[0].requestId), 'wrong login panel');
}

async function upgradeGuide({ $, start, check, routes, current, click, host, copied, geometry }) {
  routes['/health'] = {product:current.product, version:innerWidth === 320 ? '0.2.25' : '0.2.26', connected:true};
  routes['/migration/status'] = {active:false};
  await start();
  check($('#conn-label').innerText === '等待更新' && $('.vd-setup h2').innerText === '更新设计同桌连接器' &&
    $('.vd-setup').innerText.includes('已有对话和作品将保留') && $('.guide').innerText.includes('复制更新指令') &&
    $('.prepare button').innerText === '复制更新指令', 'legacy connector offered a fresh install');
  geometry();
  await click('.prepare button');
  const setup = host.findLast(m => m.type === 'save-config')?.setup;
  check(setup?.mode === 'setup' && setup.copied && copied.length === 1 && $('.guide .vd-mini-btn') &&
    $('.guide').innerText.includes('粘贴并发送指令') && !$('.vd-setup').innerText.includes('安装'), 'wrong migration instruction');
  geometry();
}

async function migration({ $, start, check, routes, calls, current, click, token, wake, px, radius, tick, geometry, host }) {
  routes['/health'] = { product:current.product, version:'0.2.25' };
  const rollback = innerWidth === 320;
  const missing = () => Response.json({}, {status:rollback ? 401 : 404});
  routes['/migration/status'] = missing;
  const setup = {mode:'setup',copied:true,verifier:'a'.repeat(64),expiresAt:Date.now()+19000};
  await start({token,setup});
  check($('.guide') && !calls('/chats').length, 'showed legacy work before installer confirmation');
  routes['/migration/status'] = {active:true};
  routes['/chats'] = [
    {id:'A',state:rollback ? 'waiting_input' : 'waiting_permission',title:'旧问题',seq:8,requestId:'old'},
    {id:'B',state:'running',title:'旧任务'.repeat(30),seq:14},
    {id:'C',state:'done',title:'已经完成',seq:4},
  ];
  await wake();
  radius(15);
  await tick();
  const danger = () => $('.tasks .vd-action');
  check(danger()?.textContent.includes('停止全部 2 项任务并更新') && px('.tasks .vd-action','height') === 28 &&
    px('.tasks .vd-action','borderRadius') === 15 && document.querySelectorAll('.tasks button').length === 1, 'migration controls');
  check($('.tasks').innerText.includes(rollback ? '等待回答' : '等待授权') && !$('.tasks').innerText.includes('已经完成'), 'old task status');
  geometry();
  if (rollback) {
    for (const path of ['/migration/status', '/health']) {
      const saved = routes[path];
      routes[path] = missing;
      await wake();
      routes[path] = saved;
      await wake();
      check(danger() && !calls('/migration/stop').length, 'lost migration after missed ' + path);
    }
  }
  routes['POST /migration/stop'] = () => {
    routes['/chats'].splice(0,1);
    return Response.json({}, {status:409});
  };
  await click('.tasks button');
  check(danger()?.innerText.includes('停止并更新') && calls('/migration/stop').length === 1, 'replacement task was stopped without consent');
  routes['POST /migration/stop'] = {accepted:true};
  await click('.tasks button');
  const stops = calls('/migration/stop');
  const tasks = [{id:'A',seq:8,requestId:'old'},{id:'B',seq:14}];
  check(stops.length === 2 && stops.every((stop, index) =>
    JSON.stringify(stop.body) === JSON.stringify({tasks:tasks.slice(index)})), 'wrong or excessive stop request');
  check([...calls('/migration/status'), ...stops].every(call =>
    call.port === '4323' && call.headers.Authorization === 'Setup ' + setup.verifier && call.redirect === 'error'), 'unverified migration');
  check(!danger() && $('.vd-progress-track') && !calls('/capabilities').length, 'legacy service accepted a new action');
  if (rollback) {
    routes['/migration/status'] = missing;
    await tick(16400);
    check($('.guide') && calls('/migration/stop').length === 2, 'stopped again after rollback');
    routes['/migration/status'] = {active:true};
    await wake();
    check(danger(), 'did not resume after rollback');
    await tick(3300);
    await wake();
    check($('.guide') && !danger(), 'expired verifier still controls old tasks');
    await click('.guide .vd-mini-btn');
    const renewed = host.findLast(m => m.type === 'save-config').setup;
    check(danger() && renewed.verifier !== setup.verifier, 'expired proof not renewed');
    routes['/health'] = missing;
    await wake();
    await tick(14000);
    check($('.vd-progress-track'), 'premature repair during handoff');
    await tick(2000);
    check($('.vd-service button')?.innerText.includes('修复'), 'installer disappearance did not offer repair');
  }
  routes['/health'] = current;
  await wake();
  check($('#prompt-editor')?.isContentEditable && !$('.vd-setup') && !calls('/chats/B/cancel').length, 'migration failed to restore panel');
}

async function repair({ $, start, check, routes, current, calls, copied, click, input, editor, px, radius, wake, tick, geometry }) {
  routes['/health'] = () => { throw Error('not reachable'); };
  await start();
  await input('修复后我自己发送');
  await tick(14300);
  check(!$('.vd-service') && !$('.vd-setup') && $('#send-btn').disabled && editor().isContentEditable, 'premature repair');
  await tick(1800);
  radius(15);
  await tick();
  const label = () => $('.vd-service button')?.innerText.trim();
  check(label() === '复制修复指令' && px('.vd-service button','height') === 28 && px('.vd-service button','borderRadius') === 15,
    'repair operation');
  geometry();
  await click('.vd-service button');
  check(copied[0].includes('修复') && label() === '重新复制', 'repair copy failed');
  await tick(16500);
  check(label() === '重新复制' && document.querySelectorAll('.vd-service button').length === 1 &&
    $('.vd-service .vd-module-title-line').offsetHeight <= 20, 'repair action changed or title clipped');
  geometry();
  await click('.vd-service button');
  check(copied.at(-1) === copied[0], 'repair instruction no longer available');
  routes['/health'] = current;
  await wake();
  check(editor().innerText === '修复后我自己发送' && !$('#send-btn').disabled && !$('.vd-service'), 'recovery dropped draft');
  check(!calls('/chats').some(c => c.method === 'POST'), 'sent on recovery');
}

async function account({ $, check, start, open, routes, capabilities, sockets, host, calls, turns, click, input, editor, wake, tick, geometry }) {
  await start();
  await open('A');
  await input('保留现场');
  await click('#run-settings-btn');
  const fail = issue => () => Response.json({ issue }, {status:409});
  routes['/capabilities'] = fail('account_unavailable');
  await sockets.at(-1).receive({ type:'account_issue', issue:'account_unavailable' });
  await tick(80);
  check(!document.body.innerText.includes('历史内容') && !document.body.innerText.includes('保留现场') &&
    !$('.scan') && !$('.vd-service') && !$('.vd-setup') && !$('.vd-popover') && !$('#run-settings-btn') &&
    !editor().isContentEditable, 'unverified account exposed data or started setup');
  routes['/capabilities'] = fail('login_required');
  await wake();
  check(!calls('/login/start').length && $('.vd-setup h2')?.innerText === '登录已失效', 'daily login must be explicit');
  const login = Promise.withResolvers();
  routes['POST /login/start'] = () => login.promise;
  const qr = { id:'daily', state:'waiting', image:document.createElement('canvas').toDataURL() };
  if (innerWidth === 400) login.resolve(qr);
  await click('.signin button');
  check($('.scan') && calls('/login/start').length === 1, 'daily login not started');
  await click('.cancel button');
  if (innerWidth === 320) login.resolve(qr);
  await tick();
  const cancel = calls('/login/cancel');
  check(cancel.length === 1 && Object.keys(cancel[0].body).length === 2 &&
    cancel[0].body.id === qr.id && cancel[0].body.panelId === host[0].requestId &&
    $('.vd-setup h2').innerText === '已取消登录' && !$('.scan'), 'late QR survived cancellation');
  routes['/capabilities'] = fail('account_changed');
  await wake();
  check(calls('/login/start').length === 1 && !$('.scan') && $('.vd-setup h2').innerText === '豆包账号已切换' &&
    !$('#prompt-editor') && !$('.vd-history-drawer'), 'changed account access');
  geometry();
  routes['/capabilities'] = { ...capabilities, accountScope:'account-B' };
  await click('.signin button');
  check($('.vd-setup h2')?.innerText === '豆包账号已切换', 'hot account switch');
  routes['/capabilities'] = capabilities;
  await click('.signin button');
  check($('#conv-title').innerText === '历史标题' && editor().textContent === '保留现场' && !turns().length, 'same-account restoration');
  routes['/connector-update'] = {updateProtocol:3,phase:'preparing',required:false};
  await wake();
  check(!$('#send-btn').disabled && !$('.vd-service'), 'normal update blocked the panel');
  routes['/connector-update'] = {updateProtocol:3,phase:'waiting',required:true,issue:'cli_busy'};
  await wake();
  check(!$('.vd-service button') && $('.vd-service')?.innerText.includes('正在等待豆包空闲') && $('#send-btn').disabled,
    'busy shared CLI offered a forced action');
  for (const [issue, title] of [['service_disabled','系统设置'],['policy_blocked','设备管理员'],['network','立即重试'],['restored','立即重试']]) {
    routes['/connector-update'] = {updateProtocol:3,phase:'failed',required:true,issue};
    await wake();
    check($('.vd-service')?.innerText.includes(title) && editor().textContent === '保留现场', issue);
    geometry();
  }
  const retry = '/connector-update/retry', pending = Promise.withResolvers();
  routes['POST ' + retry] = () => pending.promise;
  check(!calls(retry).length, 'retried automatically');
  await click('.vd-service button');
  await wake();
  check($('.vd-service button')?.disabled && calls(retry).length === 1 && calls(retry)[0].method === 'POST', 'retry did not wait for connector');
  pending.resolve({updateProtocol:3, phase:'done', required:false});
  await tick();
  check(!$('#send-btn').disabled && !turns().length && editor().textContent === '保留现场', 'retry blocked or replayed the draft');
}

for (const width of [320, 400]) {
  for (const flow of [onboarding, upgradeGuide, migration, repair, account]) {
    test(`${flow.name} uses the built panel at ${width}px`, t => runPanel(t, flow, panel, width));
  }
}

test('late assistant output stays with the original request and a timeout remains copyable', t =>
  runPanel(t, async ({ $, check, start, open, a, emit, beginTurn, input, turns, copied, tick }) => {
    await start();
    await open('A');
    await beginTurn(a, 'job', '请助手想个名字', {sessionId:'shared'});
    await emit(a,'finished',{state:'done',checkingReplyUntil:Date.now()+20000},'job');
    await emit(a,'history_progress',{running:true},'job');
    await input('还想问一个问题');
    check(document.querySelectorAll('.vd-thinking').length === 1 && !$('#send-btn').disabled && !turns().length,
      'background job blocked the editor or showed duplicate progress');
    await beginTurn(a, 'second', '还想问一个问题', {sessionId:'shared'});
    await emit(a,'native',{sessionUpdate:'agent_message_chunk',messageId:'body',content:{type:'text',text:'已有内容'}},'second');
    await emit(a,'native',{sessionUpdate:'tool_call',toolCallId:'lookup',title:'Read',status:'in_progress'},'second');
    await emit(a,'finished',{state:'interrupted',timedOut:true},'second');
    await emit(a,'native_history',{sessionId:'shared',answers:[{messageId:'answer',text:'迟到的名字',final:true}],tools:[]},'job',a.state);
    const replies = document.querySelectorAll('.vd-msg-assistant');
    check(replies.length === 3 && replies[1].innerText.includes('迟到的名字') && !replies[1].querySelector('.vd-thinking') &&
      !replies[2].innerText.includes('迟到的名字') && replies[2].innerText.includes('连接超时') && !replies[2].innerText.includes('已停止'), 'misattributed reply or false stop');
    replies[2].querySelector('.vd-copy-btn').click();
    await tick(20);
    check(copied.at(-1) === '已有内容', 'lost partial timeout text');
    replies[2].querySelector('.vd-exec-toggle').click();
    await tick();
    check($('.vd-exec-badge') && $('.vd-exec-steps li') && $('.vd-exec-count')?.innerText.includes('步'), 'missing execution details or step count');
  }, panel, 320));

test('pending assets cannot be inserted, confirmed output is only located, and files retry independently', t =>
  runPanel(t, async ({ $, check, start, open, a, emit, beginTurn, routes, native, host, click, tick, geometry, nextPlacement, calls }) => {
    await start();
    await open('A');
    const assetId = 'a'.repeat(64), previewId = 'b'.repeat(64);
    const bytes = await new Promise(resolve => document.createElement('canvas').toBlob(resolve));
    routes['/chats/A/assets/'+assetId] = routes['/chats/A/assets/'+previewId] = () => new Response(bytes);
    let reads = 0;
    routes['/chats/A/files'] = () => {
      if (++reads < 3) throw Error('read unavailable');
      return {art:[{name:'brief.txt',reference:1,id:'file',bytes:8}]};
    };
    await beginTurn(a, 'art', '创作海报');
    await emit(a,'image',{id:assetId,name:'hero.png',source:'prepared',mimeType:'image/png'},'art');
    await emit(a,'canvas_started',{callId:'image',binding:{requestId:'art',fileKey:'file',pageId:'page'},writes:true,
      images:[{index:0,assetId}]},'art');
    for (let i = 0; i < 200 && !$('.vd-results img'); i++) await tick(10);
    check($('.vd-results img') && !$('.vd-img-canvas-btn') && !host.some(m => m.type === 'place-image'), 'pending preview opened placement');
    const image = $('.vd-results img').src;
    for (let i = 0; i < 10; i++) {
      await emit(a, 'native', {sessionUpdate:'agent_message_chunk', content:{type:'text',text:'进展'}}, 'art');
    }
    const previews = calls('/chats/A/assets/' + assetId);
    check(previews.length === 1 && !previews[0].signal.aborted && $('.vd-results img').src === image,
      'text updates interrupted the loaded image');
    await emit(a,'canvas_finished',{callId:'image',state:'done',result:{fileKey:'file',pageId:'page',results:[],
      placements:[{index:0,assetId,outputId:'3:2'}],deliverables:[{fileKey:'file',nodeId:'3:2',name:'封面'}]}},'art');
    await emit(a,'file',{name:'brief.txt',path:'/sample/brief.txt'},'art');
    await emit(a,'finished',{state:'done'},'art');
    await tick(1000);
    check(!$('details.vd-results').open && $('details.vd-results summary').innerText.includes('1 个图层'), 'canvas results not collapsed');
    await click('details.vd-results summary');
    check(!$('.vd-results img') && $('.vd-node-link')?.innerText.includes('封面') && !host.some(m => m.type === 'open-node'), 'confirmed image was duplicated or auto-selected');
    await click('.vd-node-link');
    check(host.at(-1).nodeId === '3:2' && reads === 2, 'lost target or missing automatic file retry');
    await click('.vd-msg-assistant-text .vd-mini-btn');
    check(reads === 3 && $('.vd-file-list')?.innerText.includes('brief.txt'), 'manual file retry failed');
    await beginTurn(a, 'preview', '另存一张图片');
    await emit(a,'image',{id:previewId,name:'preview.png',source:'published',mimeType:'image/png'},'preview');
    await emit(a,'finished',{state:'done'},'preview');
    for (let i = 0; i < 200 && !$('.vd-img-canvas-btn:enabled'); i++) await tick(10);
    check(previews[0].signal.aborted && calls('/chats/A/assets/' + previewId).length === 1,
      'the next image did not replace the old request');
    const lookup = host.findLast(m => m.type === 'place-image');
    check(lookup.action === 'lookup', 'published image automatically inserted');
    native({type:'placement-result',requestId:lookup.requestId,existing:false});
    const readBytes = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = async function() {
      await tick(120);
      return readBytes.call(this);
    };
    const placing = nextPlacement();
    await click('.vd-img-canvas-btn');
    check($('.vd-img-canvas-btn').disabled, 'placement allowed repeated clicks while reading');
    const place = await placing;
    Blob.prototype.arrayBuffer = readBytes;
    check(place.bytes?.length === bytes.size && place.assetId === previewId, 'manual placement failed');
    native({type:'placement-result',requestId:place.requestId,existing:false});
    await tick(60);
    check($('.vd-img-canvas-btn').innerText.includes('定位图层') && $('.vd-img-canvas-btn').classList.contains('is-canvas'), 'placed action missing');
    geometry();
    await click('.vd-img-canvas-btn');
    check(host.at(-1).action === 'locate' && !host.at(-1).bytes &&
      host.filter(message => message.type === 'place-image' && message.action === 'place').length === 1,
      'locator sent a second image');

    // A removed layer permits an explicit new placement. Losing its receipt
    // must only locate that layer, even if the first reply arrives late.
    native({type:'placement-result',requestId:host.at(-1).requestId,missing:true});
    await tick();
    const replacement = nextPlacement();
    await click('.vd-img-canvas-btn');
    const pending = await replacement;
    await tick(15000);
    const actions = host.filter(m => m.type === 'place-image'), locate = actions.at(-1);
    check(actions.map(m => m.action).join() === 'lookup,place,locate,place,locate' && !locate.bytes &&
      locate.assetId === previewId && locate.chatId === pending.chatId && locate.fileKey === pending.fileKey, 'placement was replayed');
    native({type:'placement-result',requestId:pending.requestId,existing:false});
    await tick();
    check($('.vd-img-canvas-btn').disabled, 'late placement answered the lookup');
    native({type:'placement-result',requestId:locate.requestId,existing:true});
    await tick();
    check($('.vd-img-canvas-btn:enabled')?.innerText.includes('定位图层') && $('#vd-toast')?.innerText === '已定位「preview.png」',
      'lost receipt did not resolve to the indexed layer');
  }, panel, 320));

test('unpaired local connector offers one authorization action without exposing the composer', t =>
  runPanel(t, async ({ $, start, calls, check, routes, token, geometry, editor, px, radius, click, tick, host, wake }) => {
    await start({});
    const action = '.vd-service button';
    check(!editor().isContentEditable && $(action)?.innerText.includes('复制授权指令') &&
      !$('.vd-setup') && !calls('/capabilities').length, 'unpaired local service mistaken for first install');
    const original = px(action, 'borderRadius');
    radius(15);
    geometry();
    check(px(action, 'borderRadius') === 15 && px(action, 'height') === 28, 'authorization bypassed the compact control');
    const copying = Promise.withResolvers();
    navigator.clipboard.writeText = () => copying.promise;
    routes['POST /setup/claim'] = () => Response.json({}, {status:404});
    await click(action);
    check($(action).disabled && $(action).ariaBusy === 'true', 'copy control allowed overlapping writes');
    copying.resolve();
    await tick(50);
    check(!$(action).disabled && $(action).innerText.includes('重新复制'), 'copy stayed disabled');
    $('#vd-frame').style.removeProperty('--vd-radius-compact');
    check(px(action,'borderRadius') === original && original !== 15, 'compact token not restored');
    const setup = host.findLast(m => m.type === 'save-config').setup;
    check(setup.mode === 'authorize' && setup.copied, 'wrong instruction');
    routes['POST /setup/claim'] = {token};
    await wake();
    check(editor().isContentEditable && !$('.vd-service') && !calls('/chats').some(r => r.method === 'POST'),
      'authorization did not recover the blank editor');
  }, panel, 320));

test('capacity rejection leaves a local draft, separate from read-only history and a new chat', t =>
  runPanel(t, async ({ $, start, routes, click, tick, editor, input, turns, calls, check, a, open, wake, outgoing, capabilities, sockets }) => {
    await start();
    await input('没占名额');
    routes['POST /chats/C/turn'] = () => Response.json({ error:'已有 4 个任务在运行' }, {status:409});
    await click('#send-btn');
    check(editor().textContent === '没占名额' && $('.vd-notice')?.innerText.includes('4') && !$('#send-btn').disabled,
      'a rejected reservation locked or erased the input');
    const local = '.vd-drawer-item-main:not([data-chat-id])';
    check(!$(local), 'active home draft duplicated in drawer');
    a.historyOnly = true;
    await open('A');
    check($('.vd-readonly') && !editor() && $(local)?.textContent.includes('没占名额'), 'home draft unavailable after navigation');
    await click('.vd-readonly button');
    check(!editor().textContent && $(local)?.textContent.includes('没占名额') &&
      $('.vd-history-alert')?.innerText === '1', 'blank home inherited a draft or changed pending count');
    await input('另写一条');
    await click('#history-drawer-btn');
    await click(local);
    check(editor().textContent === '没占名额' && $(local)?.textContent.includes('另写一条'), 'local drafts overwrote each other');
    check(!calls('/chats/C').length && !calls('/chats/C/events').length && turns().length === 1 &&
      calls('/chats').filter(r => r.method === 'POST').length === 1, 'resumed, replayed or persisted a rejected reservation');
    check(!outgoing.some(m => m.type === 'chat_view' && (m.draftChatIds.includes('C') || JSON.stringify(m).includes('没占名额'))),
      'local draft sent to the connector');
    routes['/capabilities'] = () => Response.json({issue:'account_unavailable'},{status:409});
    await sockets.at(-1).receive({type:'account_issue',issue:'account_unavailable'});
    await tick(30);
    check(!$(local) && !editor().isContentEditable, 'temporary verification exposed draft');
    routes['/capabilities'] = capabilities;
    await wake();
    check(editor().textContent === '没占名额' && $(local)?.textContent.includes('另写一条'), 'temporary account loss erased draft');
    const delayed = Promise.withResolvers(), reads = calls('/capabilities').length;
    routes['/capabilities'] = () => delayed.promise;
    await wake();
    check(calls('/capabilities').length === reads + 1, 'account verification did not start');
    routes['/capabilities'] = () => Response.json({issue:'account_changed'},{status:409});
    await sockets.at(-1).receive({type:'account_issue',issue:'account_changed'});
    delayed.resolve(capabilities);
    await tick(30);
    check($('.vd-setup h2')?.innerText === '豆包账号已切换' && !editor() && !calls('/login/start').length,
      'stale verification exposed another account');
    routes['/capabilities'] = capabilities;
    await wake();
    check(!editor().textContent && !$(local) && turns().length === 1, 'a confirmed switch kept unbound home data or sent a turn');
  }, panel, 400));

test('attachment limits apply before reads and accepted chips stay on their original draft', t =>
  runPanel(t, async ({ $, start, check, click, open, attach }) => {
    await start();
    const reads = [];
    const reader = FileReader.prototype.readAsDataURL;
    FileReader.prototype.readAsDataURL = function(file) { reads.push(file.name); reader.call(this,file); };
    const max = 8 * 1024 * 1024;
    await attach('empty',0);
    check($('.vd-notice')?.innerText.includes('空文件'), 'empty file');
    await attach('too-large',max+1);
    check($('.vd-notice')?.innerText.includes('8 MB'), 'per-file limit');
    await attach('one',max);
    await attach('two',max);
    await attach('extra',1);
    check($('.vd-notice')?.innerText.includes('16 MB') && reads.join() === 'one,two' &&
      document.querySelectorAll('.vd-draft-chip').length === 2, 'aggregate file budget');
    await open('A');
    check(!$('#draft-attachments'), 'another chat inherited chips');
    await click('#history-drawer-btn');
    await click('.vd-drawer-item-main:not([data-chat-id])');
    check(document.querySelectorAll('.vd-draft-chip').length === 2, 'chips lost on navigation');
    await click('.vd-draft-chip');
    await click('.vd-draft-chip');
    for (let i = 0; i <= 8; i++) await attach('file-'+i, 1);
    const list = $('#draft-attachments');
    check(reads.length === 10 && document.querySelectorAll('.vd-draft-chip').length === 8 &&
      $('.vd-notice')?.innerText.includes('8 个附件') && list.scrollTop + list.clientHeight >= list.scrollHeight - 1,
      'count limit or newest attachment outside scroller');
  }, panel, 320));

test('live and replayed starts update shared permissions without consuming a newer local choice', t =>
  runPanel(t, async ({ $, start, click, input, turns, check, open, a, emit, beginTurn, routes, sockets, tick, wake, accept }) => {
    accept('A');
    a.permissionMode = 'always_allow';
    const mode = () => $('#run-settings-btn').title;
    const choose = async value => {
      await click('#run-settings-btn');
      await click('[data-run-perm='+value+']');
      await click('#run-close-btn');
    };
    await start();
    await open('A');
    check(mode().includes('全部允许'), 'missing history mode');
    // A second panel narrows permissions on the same chat.
    await beginTurn(a, 'external', '另一面板', {permissionMode:'ask_always'});
    await emit(a,'finished',{state:'done'},'external');
    check(mode().includes('始终询问'), 'a live permission change was ignored');
    await input('保持原会话');
    await click('#send-btn');
    const first = turns().at(-1).body;
    check(!Object.hasOwn(first,'permissionMode'), 'stale panel preference sent over newer connector setting');
    await beginTurn(a, first.requestId, first.prompt, {permissionMode:'ask_always'});
    await emit(a,'finished',{state:'done'},first.requestId);

    sockets.at(-1).close();
    const changes = ['user','started','finished'].map((kind,i) => ({
      seq:++a.seq, requestId:'offline', at:Date.now(), kind,
      data:[{text:'离线更新'},{permissionMode:'ask_risky'},{state:'done'}][i],
    }));
    a.events.push(...changes);
    routes['/chats/A/events'] = {seq:a.seq,state:'done',events:changes};
    await wake();
    await tick(250);
    check(mode().includes('按需确认'), 'replayed mode not applied');
    await choose('always_allow');
    await input('本次修改');
    await click('#send-btn');
    const second = turns().at(-1).body;
    check(second.permissionMode === 'always_allow', 'explicit choice dropped');
    await emit(a,'user',{text:second.prompt},second.requestId,'connecting');
    await choose('ask_risky');
    await emit(a,'started',{permissionMode:'ask_always'},second.requestId,'running');
    await emit(a,'finished',{state:'done'},second.requestId);
    check(mode().includes('按需确认'), 'a delayed start replaced the next draft setting');
    await input('下一条');
    await click('#send-btn');
    const third = turns().at(-1).body;
    check(third.permissionMode === 'ask_risky', 'next choice was not sent');
    await beginTurn(a, third.requestId, third.prompt, {permissionMode:'ask_always'});
    check(mode().includes('始终询问'), 'native fallback not reflected');
  }, panel, 400));

test('a lost Doubao login protects the draft and leaves Codex available for a new chat', t =>
  runPanel(t, async ({ $, start, open, click, input, editor, routes, capabilities, sockets, tick, check, wake, a, turns }) => {
    const codex = { ...capabilities, agent:'codex', accountScope:'native', permissionOptions:[],
      models:[{ agent:'codex', id:'other', name:'Native' }], preferred:{ model:'other' } };
    capabilities.codex = codex;
    await start();
    await open('A');
    await input('原对话草稿');
    routes['/capabilities'] = codex;
    routes['/chats'] = [];
    sockets.at(-1).close();
    await tick(350);
    check(!document.body.innerText.includes('历史内容') && !editor().textContent && !editor().isContentEditable,
      'the other login exposed or took over the draft');
    check($('#btn-new-chat').checkVisibility(), 'the surviving agent cannot start a chat');
    await click('#btn-new-chat');
    check($('#run-model-label').innerText.includes('Native') && editor().isContentEditable && !editor().textContent,
      'new chat did not open on Codex');
    routes['/capabilities'] = capabilities;
    routes['/chats'] = [a];
    await wake();
    await open('A');
    check(editor().textContent === '原对话草稿' && !turns().length, 'original draft lost or replayed');
  }, panel, 400));

test('the first confirmed native mode survives capability changes on the same panel', t =>
  runPanel(t, async ({ $, start, input, click, turns, check, emit, beginTurn, capabilities, wake, accept }) => {
    accept('C');
    const options = capabilities.permissionOptions;
    capabilities.permissionOptions = options.filter(item => item.value !== 'always_allow');
    await start();
    await input('询问模式');
    await click('#send-btn');
    const first = turns().at(-1).body, chat = {id:'C',seq:0,events:[]};
    check(first.permissionMode === 'ask_always', 'first send widened permissions');
    await beginTurn(chat, first.requestId, first.prompt, {permissionMode:'ask_always'});
    await emit(chat, 'finished', {state:'done'}, first.requestId);
    capabilities.permissionOptions = options;
    await wake();
    check($('#run-settings-btn').title.includes('始终询问'), 'new capabilities raised existing permissions');
    await input('继续');
    await click('#send-btn');
    check(!Object.hasOwn(turns().at(-1).body,'permissionMode'), 'reset mode on an existing session');
  }, panel, 320));

test('a verified empty first request returns to local drafts and never retries on wake', t =>
  runPanel(t, async ({ $, start, click, input, routes, turns, calls, open, wake, editor, check, tick }) => {
    await start();
    routes['POST /chats/C/turn'] = () => { throw Error('network'); };
    routes['/chats/C'] = {id:'C',events:[],requests:{},seq:0,state:'idle'};
    await input('断线前写的');
    await click('#send-btn');
    check(!$('#send-btn').disabled && editor().textContent === '断线前写的' &&
      $('.vd-notice').innerText.includes('草稿已保留'), 'confirmed miss did not free the composer');
    await open('A');
    await click('#history-drawer-btn');
    await click('.vd-drawer-item-main:not([data-chat-id])');
    await wake();
    await tick(3000);
    check(turns().length === 1 && calls('/chats/C').length === 1 &&
      calls('/chats').filter(r => r.method === 'POST').length === 1, 'replayed a confirmed miss');
    check(editor().textContent === '断线前写的', 'draft not reachable after switching chats');
  }, panel, 320));

test('first-send recovery requires explicit evidence after restart and keeps each draft reachable', t =>
  runPanel(t, async ({ $, start, click, input, routes, turns, calls, open, wake, editor, check, tick, sockets, current }) => {
    await start();
    routes['POST /chats/C/turn'] = () => { sockets.at(-1).close(); throw Error('network'); };
    routes['/chats/C'] = () => Response.json({error:'暂时无法读取'}, {status:404});
    await input('保留这条原稿');
    await click('#send-btn');
    current.instanceId = 'replacement';
    await wake();
    await tick(750);
    check($('#send-btn').disabled && editor().isContentEditable && calls('/chats/C').length >= 1, 'untyped 404 released first attempt');
    await open('A');
    await input('另一段对话');
    await click('#btn-new-chat');
    await input('新的首页草稿');
    routes['/chats/C'] = () => Response.json({issue:'chat_missing'}, {status:500});
    const local = '.vd-drawer-item-main:not([data-chat-id])';
    await click('#history-drawer-btn');
    await click(local);
    check($('#send-btn').disabled && editor().textContent === '保留这条原稿', 'unknown first draft lost or 500 treated as definitive');
    routes['/chats/C'] = () => Response.json({issue:'chat_missing'}, {status:404});
    await tick(1700);
    check(!$('#send-btn').disabled && editor().textContent === '保留这条原稿' &&
      $(local).textContent.includes('新的首页草稿'), 'a confirmed missing chat blocked sending or overwrote a different home draft');
    await open('A');
    check(editor().textContent === '另一段对话' && turns().length === 1, 'another chat affected or first request replayed');
  }, panel, 400));

test('a background first send can settle outside the latest page without losing later typing', t =>
  runPanel(t, async ({ $, start, input, click, open, routes, turns, editor, check, a, accept, host }) => {
    const pending = Promise.withResolvers();
    await start();
    routes['POST /chats/C/turn'] = () => pending.promise;
    await input('初稿');
    await click('#send-btn');
    const {requestId} = turns()[0].body;
    await input('下一版');
    await open('A');
    pending.reject(Error('network'));
    const advanced = { ...a, id:'C', title:'其他面板已继续' };
    routes['/chats'].unshift(advanced);
    routes['/chats/C'] = ({ search }) => {
      check(search === '?requestId=' + requestId, 'wrong receipt');
      const events = a.events.filter(e => e.kind !== 'native').map(e => ({...e,requestId,seq:e.seq-79}));
      return { ...advanced, requests: { [requestId]: { state:'done', events } } };
    };
    await open('C');
    check(editor().textContent === '下一版' && host.some(m => m.type === 'release-page' && m.requestId === requestId), 'draft or target stuck');
    check(!$('.vd-notice'), 'accepted first send still shows a delivery error');
    accept('C');
    await click('#send-btn');
    check(turns().length === 2 && turns()[1].body.prompt === '下一版' && turns()[1].body.requestId !== requestId, 'replayed first send');
  }, panel, 400));

test('a retry captures the selected title before confirming the first send was absent', t =>
  runPanel(t, async ({start,open,input,click,check,turns,a,routes,accept,selection,host,tick}) => {
    a.requests = {};
    await start(undefined,[{id:'a',name:'Spring',type:'TEXT'}]);
    await open('A');
    routes['POST /chats/A/turn'] = () => { throw Error('offline'); };
    await input('放大标题');
    await click('#send-btn');
    const lookup=Promise.withResolvers();
    routes['/chats/A'] = () => lookup.promise;
    accept('A');
    await click('#send-btn');
    check(turns().length === 1,'resent before checking acceptance');
    selection.nodes = [{id:'b',name:'Summer',type:'TEXT'}];
    lookup.resolve(a);
    await tick(80);
    const retry = turns()[1]?.body, binding = host.findLast(m => m.type === 'bind-page');
    check(retry?.selection.nodes[0].id === 'a' && retry.requestId === turns()[0].body.requestId, 'wrong retry target');
    check(binding?.requestId === retry.requestId && binding.snapshotId !== binding.requestId,'stale binding');
  }, panel, 400));

test('a first turn accepted before disconnect is read back without dispatching or erasing a newer draft', t =>
  runPanel(t, async ({ $, start, click, input, routes, turns, calls, wake, editor, check, tick, sockets, current, host }) => {
    await start();
    routes['POST /chats/C/turn'] = () => { sockets.at(-1).close(); throw Error('lost response'); };
    routes['/chats/C'] = () => { throw Error('offline'); };
    await input('已经收到的请求');
    await click('#send-btn');
    const first = turns()[0].body;
    const released = () => host.some(m => m.type === 'release-page' && m.chatId === 'C' && m.requestId === first.requestId);
    check(!released(), 'a lost response released an unconfirmed target');
    await input('继续写下一条');
    const accepted = {
      id:'C',seq:3,state:'done',title:first.prompt,requests:{[first.requestId]:{}},
      events:['user','started','finished'].map((kind,i) => ({seq:i+1,kind,at:Date.now(),requestId:first.requestId,
        data:[{text:first.prompt},{permissionMode:'ask_always'},{state:'done'}][i]})),
    };
    routes['/chats/C'] = accepted;
    routes['/chats/C/events'] = {...accepted, reset:true};
    routes['/chats'].push(accepted);
    current.instanceId = 'restored';
    await wake();
    await tick(800);
    check($('#messages-area').innerText.includes(first.prompt) && editor().textContent === '继续写下一条' &&
      !$('#send-btn').disabled && turns().length === 1 && !$('.vd-drawer-item-main:not([data-chat-id])'),
      'journal recovery replayed or misclassified an accepted first request');
    check(released() && calls('/chats').filter(r => r.method === 'POST').length === 1, 'replay kept its page or reserved another chat');
  }, panel, 400));

test('only a verified new instance can restore a shorter journal without losing visible text', t =>
  runPanel(t, async ({ $, start, click, input, routes, turns, a, b, open, wake, editor, emit, check, tick, sockets, current, copied }) => {
    const id = 'original';
    const events = [
      {seq:1,kind:'user',requestId:id,at:Date.now(),data:{text:'画一个圆'}},
      {seq:2,kind:'started',requestId:id,at:Date.now(),data:{sessionId:'same',permissionMode:'ask_risky'}},
    ];
    Object.assign(a,{events:structuredClone(events),state:'running',seq:2,before:undefined});
    await start();
    await open('A');
    await input('之后的草稿');
    for (const text of ['圆形','是蓝','色的']) {
      await emit(a,'native',{sessionUpdate:'agent_message_chunk',messageId:'color',content:{type:'text',text}},id);
    }
    const durable = {...a,events,seq:2,state:'interrupted'};
    routes['/chats'] = [b,durable];
    routes['/chats/A'] = durable;
    routes['/chats/A/events'] = {...durable,reset:true};
    sockets.at(-1).close();
    await wake();
    await tick(1100);
    const log = () => $('#messages-area').innerText;
    check($('#stop-btn') && log().includes('圆形是蓝色的'), 'same instance rewound a live stream');
    current.instanceId = 'replacement';
    const reads = [];
    routes['/chats/A/events'] = ({ search }) => {
      reads.push(search);
      return {events:[], seq:5, state:'done'};
    };
    await wake();
    await tick(300);
    check($('#stop-btn') && new URLSearchParams(reads[0]).get('after') === '0', 'a replacement must refresh the latest page before accepting reused sequences');
    routes['/chats/A/events'] = {...durable,reset:true};
    await tick(1400);
    check(!$('#stop-btn') && !$('#send-btn').disabled && editor().textContent === '之后的草稿' &&
      log().includes('圆形是蓝色的') && !turns().length, 'restart lost visible output or kept the cursor locked');
    await click('.vd-copy-btn');
    check(copied.at(-1) === '圆形是蓝色的', 'interrupted output not copyable');
    await open('B');
    await open('A');
    check(log().includes('圆形是蓝色的') && editor().textContent === '之后的草稿', 'reopening lost the partial transcript');
    await emit(durable,'native_history',{sessionId:'same',answers:[{messageId:'color',text:'圆形是蓝色的，已完成',final:true}],tools:[]},id,durable.state);
    check(log().includes('圆形是蓝色的，已完成') && log().split('圆形是蓝色的').length === 2 &&
      !$('#send-btn').disabled && !turns().length, 'reused seq duplicated or discarded a recovered response');
  }, panel, 400));

test('background assistant indicators expire without a final socket notification', t =>
  runPanel(t, async ({ $, start, a, open, emit, beginTurn, tick, input, check, turns }) => {
    await start();
    await open('A');
    await input('下个任务');
    for (const [id,delay] of [['early',900],['late',2400]]) {
      await beginTurn(a, id, id, {sessionId:id});
      await emit(a,'finished',{state:'done',stopReason:'end_turn',checkingReplyUntil:Date.now()+delay},id);
      await emit(a,'history_progress',{running:true},id);
    }
    const labels = () => [...document.querySelectorAll('.vd-thinking')].map(e=>e.textContent);
    check(labels().length === 2, 'both assistant indicators expected');
    await tick(1200);
    check(labels().length === 1, 'first deadline not honored');
    await tick(1700);
    check(!labels().length && !$('#send-btn').disabled && !turns().length &&
      $('#messages-area').innerText.includes('未收到最终回复'), 'idle connection kept an expired assistant');
  }, panel, 320));

test('switching agents shows only that agent’s skills and refreshes the Codex selection', t =>
  runPanel(t, async ({ $, start, capabilities, click, check, editor }) => {
    const skill = key => ({ name:'shared', key, sourceType:'personal', available:true, verified:true });
    capabilities.skills = [skill('personal:shared')];
    capabilities.codex = { ...capabilities, agent:'codex', accountScope:'native', permissionOptions:[],
      models:[{ agent:'codex', id:'other', name:'Native' }], preferred:{ model:'other' },
      skills:[skill('codex:one')] };
    await start();
    const switchAgent = async agent => {
      await click('#run-settings-btn');
      await click('[data-agent=' + agent + ']');
      await click('#run-close-btn');
      await click('#welcome-more-skills');
    };
    await switchAgent('codex');
    check($('[data-select="codex:one"]') && !$('[data-select="personal:shared"]'), 'mixed skill catalogs');
    await click('#page-close-btn');
    await switchAgent('doubao');
    check($('[data-select="personal:shared"]') && !$('[data-select="codex:one"]'), 'stale Codex catalog');
    await click('#page-close-btn');
    await switchAgent('codex');
    capabilities.codex.skills = [skill('codex:two')];
    await click('#page-refresh-btn');
    check(!$('[data-select="codex:one"]'), 'stale skill survived refresh');
    await click('[data-select="codex:two"]');
    check(editor().querySelector('[data-skill-key="codex:two"]'), 'wrong skill inserted');
  }, panel, 320));

test('collapsed models keep their selection and both connected agents remain visible', t =>
  runPanel(t, async ({ $, start, capabilities, click, check, geometry, px }) => {
    capabilities.codex = { ...capabilities, agent:'codex', accountScope:'native', permissionOptions:[],
      models:[{ agent:'codex', id:'other', name:'Native' }], preferred:{ model:'other' } };
    await start();
    await click('#run-settings-btn');
    const group = '#run-model-list .vd-group-heading';
    check($(group).innerText.includes('(1)') && px('#run-refresh-btn svg', 'width') === 12, 'model header geometry');
    await click(group);
    check(!$('[data-agent=doubao]') && $('[data-agent=codex]').tabIndex === 0, 'hidden selection blocked keyboard access');
    await click(group);
    check($('[data-agent=doubao]').getAttribute('aria-checked') === 'true', 'collapse changed model');
    await click('#run-close-btn');
    await click('#settings-btn');
    check($('.vd-topo-state').innerText.includes('2 个 Agent') && $('.vd-topo-graph').innerText.includes('Codex'), 'missing agent');
    geometry();
  }, panel, 320));

test('a hundred delivered files share one collapsed list while single downloads remain direct', t =>
  runPanel(t, async ({ $, start, a, check, open, click }) => {
    for (const n of [1, 100]) {
      const add = (kind, data) => a.events.push({ kind, data, seq:++a.seq, requestId:String(n), at:Date.now() });
      add('user', {text:'Export'});
      for (let i=1; i<=n; i++) add('export', {id:n+'-'+i, name:'Poster '+i+'.pdf'});
      add('finished', {state:'done'});
    }
    await start();
    await open('A');
    check($('.vd-file-list button').checkVisibility() && !$('details.vd-results').open, 'wrong default disclosure');
    await click('details.vd-results summary');
    const list = $('details.vd-results .vd-file-list');
    list.scrollTop = list.scrollHeight;
    check(list.clientHeight === 220 && list.children.length === 100 && list.lastElementChild.innerText.includes('100.pdf')
      && list.lastElementChild.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1, 'last export unreachable');
  }, panel, 400));

test('an unfamiliar permission on a restored chat cannot leak the previous tooltip', t =>
  runPanel(t, async ({ $, start, capabilities, a, open, check }) => {
    capabilities.permissionOptions.push({value:'future_mode'});
    a.permissionMode = 'future_mode';
    await start();
    check($('#run-settings-btn').title.includes('全部允许'), 'default permission not shown');
    await open('A');
    check($('#run-settings-btn').title === 'Model' && $('#run-settings-btn').getAttribute('aria-label') === '运行设置',
      'unknown permission left stale or missing labels');
  }, panel, 320));
