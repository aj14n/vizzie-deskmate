import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import net from 'node:net';
import { WebSocket } from 'ws';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { discoverAccountSkills, skillAccountScope } from '../bridge/doubao-discovery.js';
import { validateTurn } from '../bridge/doubao-server.js';
import { canvasInstructions } from '../bridge/doubao-mcp.js';
import { createCanvasBroker } from '../bridge/doubao-canvas-broker.js';
import { CANVAS_PROTOCOL, EXPORT_CHUNK_BYTES } from '../bridge/doubao-operation-contract.js';
import { CANVAS_CALL_ID_META, mcpConfigFile } from '../bridge/doubao-mcp-connection.js';
import { saveAsset } from '../bridge/doubao-assets.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';
import { DoubaoStore } from '../bridge/doubao-store.js';
import { prepareWorkspace } from '../bridge/doubao-workspace.js';
import { DoubaoACP } from '../bridge/doubao-acp.js';
import { connectorUpdater } from '../bridge/doubao-connector-update.js';
import { acquireMaintenance, inspectInstallation } from '../scripts/doubao-service.js';
import { claimSetup, createSetup } from '../src/doubao-onboarding.js';
import { models, selection, body, FakeACP, fixture, createChat, toolEvent, nativeOperation, nativeClient, until, panelSocket, canvasPeer, toolValue } from './doubao-server-fixture.js';

test('the service starts through a directory alias and checks its own pairing data', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-alias-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const alias = path.join(root, 'alias');
  await fs.symlink(fileURLToPath(new URL('../bridge/', import.meta.url)), alias, 'junction');
  await fs.writeFile(path.join(root, 'pairing-token'), 'invalid');
  await assert.rejects(exec(process.execPath, [path.join(alias, 'doubao-server.js')], {
    env: { ...process.env, VIZZIE_DOUBAO_DATA: root, VIZZIE_DOUBAO_BIN: path.join(root, 'unused') }, timeout: 10000
  }), /本地配对数据损坏/);
});

const exec = promisify(execFile);
const startupError = () => Object.assign(Error('Internal error: MCP server startup failed.'), { code: -32603 });

async function chatFixture(t, options) {
  const bridge = await fixture(t, options);
  const { id } = await createChat(bridge.request);
  const route = '/chats/' + id, chat = bridge.b.store.get(id);
  async function submit(input = body(), current = chat) {
    const count = bridge.fake.prompts.length;
    assert.equal((await bridge.request('/chats/' + current.id + '/turn', input)).status, 202);
    await until(() => bridge.fake.prompts.length === count + 1);
    return bridge.fake.prompts[count];
  }
  return { ...bridge, id, route, chat, submit };
}

async function runningTurn(t, options, input = body()) {
  const bridge = await chatFixture(t, options);
  const prompt = await bridge.submit(input);
  const decide = (id, optionId = 'allow_once') => bridge.request(bridge.route + '/permission', { id, optionId });
  return { ...bridge, input, prompt, decide };
}

async function canvasTurn(t, { receiptLookup, ...options } = {}, input) {
  const bridge = await runningTurn(t, options, input);
  const peer = await canvasPeer(t, bridge, selection, receiptLookup);
  const client = await nativeClient(t, bridge.fake, bridge.id);
  return { ...bridge, peer, client };
}

const canvasContext = (client, args = {}) => client.callTool({name:'figma_context', arguments:args});
const canvasOperations = (client, args) => client.callTool({name:'figma_operations', arguments:args});

function clockedTurn(t, options) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  return runningTurn(t, options);
}

function promptResources(prompt) {
  assert.ok(prompt.blocks.every(block => block.type === 'resource_link'));
  return prompt.blocks;
}
function turnConfig(bridge,chatId,requestId){return mcpConfigFile(path.join(bridge.store.root,'mcp'),chatId,requestId);}
const warmRegistration = fake => fake.registrations.findLast(r=>r.method==='load' && r.connectionId);
const startedRegistration = chat => chat.events.findLast(e=>e.kind==='started').data.mcpRegistration;
async function nativeWire(t, registration) {
  const transport=new StdioClientTransport({...registration,stderr:'pipe'});
  const messages=[];
  transport.onmessage=message=>messages.push(message);
  await transport.start();
  t.after(()=>transport.close());
  const send=message=>transport.send({jsonrpc:'2.0',...message});
  const receive=async id=>{
    await until(()=>messages.some(message=>message.id===id));
    return messages.splice(messages.findIndex(message=>message.id===id),1)[0];
  };
  await send({id:'init',method:'initialize',params:{
    protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'vd-transport-test',version:'1'},
  }});
  assert.equal((await receive('init')).result.serverInfo.name,'vizzie-figma');
  await send({method:'notifications/initialized'});
  const sendCall=(id,args,meta)=>send({id,method:'tools/call',params:{
    name:'figma_operations',arguments:args,...(meta?{_meta:meta}:{}),
  }});
  return {
    sendCall,receive,
    call:async(id,args,meta)=>{
      await sendCall(id,args,meta);
      return (await receive(id)).result;
    },
  };
}

test('bridge authenticates and rejects untrusted origins and host headers',async t=>{const {request,url}=await fixture(t);assert.equal((await fetch(url+'/chats')).status,401);assert.equal((await request('/chats',undefined,{Origin:'https://untrusted.test'})).status,403);const hostStatus=await new Promise((resolve,reject)=>{http.get(url+'/chats',{headers:{Host:'untrusted.test'}},res=>{res.resume();resolve(res.statusCode);}).on('error',reject);});assert.equal(hostStatus,403);assert.equal((await request('/chats')).status,200);});

test('two chats submit independently; duplicate requests do not replay; cancel is scoped',async t=>{
  const {b,fake,request}=await fixture(t);const a=await createChat(request),c=await createChat(request);const input=body();
  assert.equal((await request(`/chats/${a.id}/turn`,input)).status,202);assert.equal((await request(`/chats/${a.id}/turn`,input)).status,200);
  assert.equal((await request(`/chats/${a.id}/turn`,{...input,prompt:'changed'})).status,409);
  assert.equal((await request(`/chats/${c.id}/turn`,body())).status,202);await until(()=>fake.prompts.length===2);
  const first=b.store.get(a.id),second=b.store.get(c.id);
  assert.notEqual(first.sessionId,second.sessionId);
  assert.notEqual(first.cwd,second.cwd);
  await request(`/chats/${a.id}/cancel`,{requestId:input.requestId});
  await until(()=>first.state==='cancelled');
  assert.equal(second.state,'running');
  await fake.finish(second);
  assert.equal(fake.prompts.length,2);assert.equal(fake.prompts[0].text,input.prompt);assert.deepEqual(promptResources(fake.prompts[0]), []);
});

test('a delayed stop cannot cancel a newer turn and an old panel cannot guess its target',async t=>{
  const f=await fixture(t);
  const chat=f.b.store.create(),route='/chats/'+chat.id;
  const first=body(),second=body();
  await f.request(route+'/turn',first);
  await until(()=>chat.state==='running');
  const token=await fs.readFile(path.join(f.root,'pairing-token'),'utf8');
  const payload=JSON.stringify({requestId:first.requestId});
  const delayed=http.request(f.url+route+'/cancel',{method:'POST',headers:{
    Authorization:'Bearer '+token,'Content-Type':'application/json','Content-Length':Buffer.byteLength(payload),
  }});
  const response=once(delayed,'response'),incoming=once(f.b.server,'request');
  delayed.write(payload.slice(0,-1));
  await incoming;
  await f.fake.finish(chat);
  await f.request(route+'/turn',second);
  await until(()=>chat.state==='running');
  delayed.end('}');
  const [rejected]=await response;
  rejected.resume();
  assert.equal(rejected.statusCode,409);
  for(const input of [{},{requestId:randomUUID()}])assert.equal((await f.request(route+'/cancel',input)).status,409);
  assert.equal((await(await f.request(route+'/turn',first)).json()).state,'done');
  assert.equal((await(await f.request(route+'/turn',second)).json()).state,'running');
  assert.equal(chat.requests[second.requestId].state,'running');
  assert.equal(f.fake.prompts.length,2);
  assert.equal((await f.request(route+'/cancel',{requestId:second.requestId})).status,202);
  await until(()=>chat.state==='cancelled');
});

test('only active turn progress refreshes the idle deadline, which pauses while the user must respond', async t => {
  const idle = 10_000;
  const { request, fake, chat, input, route } = await clockedTurn(t, { promptIdleTimeoutMs: idle });
  const { process, id: sessionId } = fake.prompts[0];
  const progress = (sessionId, sessionUpdate) => process.emit('notification', {
    method: 'session/update', params: { sessionId, update: { sessionUpdate } },
  });
  for (let i = 0; i < 2; i++) {
    t.mock.timers.tick(idle * 0.75);
    await new Promise(resolve => setImmediate(resolve));
    progress(sessionId, 'agent_thought_chunk');
    assert.equal(chat.state, 'running');
  }
  assert.ok(!chat.events.some(e => e.data.sessionUpdate === 'agent_thought_chunk'));
  process.emit('request', { id: 100, method: 'session/request_permission', params: {
    sessionId, toolCall: { title: 'Read the selection' }, options: [{ optionId: 'allow_once' }],
  } });
  const permission = chat.events.at(-1);
  process.emit('request', { id: 101, method: 'elicitation/create', params: {
    sessionId, mode: 'form', message: 'Question',
    requestedSchema: { type: 'object', properties: {
      name: { type: 'string', title: 'Name' },
    } },
  } });
  const question = chat.events.at(-1);
  assert.equal(question.kind, 'question');
  t.mock.timers.tick(idle * 2);
  assert.equal(chat.state, 'waiting_input');
  assert.equal((await request(route + '/answer', { id: question.data.id, action: 'decline' })).status, 200);
  t.mock.timers.tick(idle * 2);
  assert.equal(chat.state, 'waiting_permission');
  assert.equal((await request(route + '/permission', { id: permission.data.id, optionId: 'allow_once' })).status, 200);
  assert.equal(chat.events.find(e => e.kind === 'permission_resolved').data.optionId, 'allow_once');
  t.mock.timers.tick(idle * 0.75);
  progress('different-session', 'agent_message_chunk');
  progress(sessionId, 'available_commands_update');
  t.mock.timers.tick(idle * 0.75);
  t.mock.timers.reset();
  await until(() => chat.state === 'failed');
  const reply = doubaoReplies(chat.events,chat.state).at(-1);
  assert.equal(reply.status,'timeout');
  assert.deepEqual(reply.notices,[]);
  assert.doesNotMatch(chat.events.at(-1).data.error,/已停止/);
  assert.ok(process.closed);
  assert.equal((await request(route + '/turn', input)).status, 200);
  assert.equal(fake.prompts.length, 1);
});

test('repeated unacknowledged cancellations stop the task once without blocking its next turn', async t => {
  const { request, submit, fake, chat, route } = await runningTurn(t, { cancelGraceMs: 150 });
  let cancels = 0;
  const first = fake.prompts[0].process;
  first.cancel = () => { cancels++; };
  for (let i = 0; i < 2; i++) assert.equal((await request(route + '/cancel', {requestId:chat.requestId})).status, 202);
  await until(() => chat.state === 'interrupted');
  assert.equal(cancels, 1);
  assert.match(chat.events.at(-1).data.error, /未确认停止/);
  assert.ok(first.closed);
  await submit();
  assert.equal(chat.events.filter(e => e.kind === 'finished').length, 1);
});

test('a native disconnect interrupts an unresolved prompt and rejects late results without a replay', async t => {
  const { b, request, fake } = await fixture(t);
  const chat = b.store.create(), input = body(), route = '/chats/' + chat.id;
  let finish;
  fake.onPrompt = () => new Promise(resolve => { finish = resolve; });
  await request(route + '/turn', input);
  await until(() => !!finish);
  fake.prompts[0].process.emit('disconnect', Error('Agent disconnected'));
  await until(() => chat.state === 'interrupted');
  finish({ stopReason: 'end_turn' });
  assert.equal((await request(route + '/turn', input)).status, 200);
  assert.equal(chat.state, 'interrupted');
  assert.equal(fake.prompts.length, 1);
  assert.equal(chat.events.filter(e => e.kind === 'finished').length, 1);
});

test('only an explicit native completion is reported as done', async t => {
  const { b, request, fake } = await fixture(t);
  const chat = b.store.create(), route = '/chats/' + chat.id;
  for (const stopReason of ['max_tokens', 'max_turn_requests', 'refusal', undefined]) {
    fake.onPrompt = async () => stopReason && { stopReason };
    await request(route + '/turn', body());
    await until(() => chat.state === 'failed');
    assert.equal(chat.events.at(-1).data.stopReason, stopReason);
    assert.ok(chat.events.at(-1).data.error);
  }
});

test('a restart after acceptance but before dispatch preserves one definite failed event without a retry', async t=>{
  const first=await fixture(t),chat=first.b.store.create(),input=body();
  const route='/chats/'+chat.id;
  let release;
  first.fake.onRegister=()=>new Promise(resolve=>{release=resolve;});
  await first.request(route+'/turn',input);
  await until(()=>!!release);
  const beforeDispatch=structuredClone(chat);
  release();
  await first.close();
  first.b.store.save(beforeDispatch);
  for(let i=0;i<2;i++){
    const next=await fixture(t,{root:first.root});
    const failed=await(await next.request(route+'/turn',input)).json();
    assert.equal(failed.state,'failed');
    const history=await(await next.request(route+'/events')).json();
    assert.deepEqual(history.events.map(e=>e.kind),['user','finished']);
    assert.equal(history.events[1].data.state,'failed');
    assert.equal(history.events[1].requestId,input.requestId);
    assert.equal(next.fake.prompts.length,0);
    await next.close();
  }
});

test('concurrent authenticated reconnects share discovery recovery without replaying a cancelled task', async t => {
  const { b, request, fake, url } = await fixture(t);
  const first = b.client;
  first.emit('disconnect', Error('Discovery exited'));
  assert.equal((await (await fetch(url + '/health')).json()).connected, false);
  assert.equal((await fetch(url + '/capabilities')).status, 401);
  assert.equal(fake.registrations.length, 1);
  let release;
  fake.onRegister = () => new Promise(resolve => { release = resolve; });
  const chat = b.store.create(), route = '/chats/' + chat.id;
  await request(route + '/turn', body());
  await until(() => !!release);
  const reconnect = request('/capabilities');
  await request(route + '/cancel', {requestId:chat.requestId});
  await until(() => chat.state === 'cancelled');
  release();
  assert.equal((await (await reconnect).json()).connected, true);
  assert.notEqual(b.client, first);
  assert.equal(fake.registrations.length, 2);
  assert.equal(fake.prompts.length, 0);

  // Two open panels refreshing the same healthy catalog should share one session.
  const gate = Promise.withResolvers();
  fake.onRegister = () => gate.promise;
  const both = Promise.all([b.capabilities(true), b.capabilities(true)]);
  await until(() => fake.registrations.length > 2);
  gate.resolve();
  assert.ok((await both).every(result => result.connected));
  assert.equal(fake.registrations.length, 3);
});

test('an outdated ACP after reconnect offers repair until a compatible session succeeds', async t => {
  const {b, request, fake} = await fixture(t);
  b.client.emit('disconnect');
  fake.onRegister = () => { throw Object.assign(Error('outdated'), {issue:'doubao_upgrade'}); };
  assert.equal((await (await request('/capabilities')).json()).issue, 'doubao_upgrade');
  const repair = await (await request('/connector-update')).json();
  assert.equal(repair.startupIssue, 'doubao_upgrade');
  assert.equal(repair.required,true);
  fake.onRegister = undefined;
  assert.equal((await (await request('/refresh', {})).json()).connected, true);
  assert.equal((await (await request('/connector-update')).json()).startupIssue, undefined);
});

test('a failed discovery candidate backs off until a manual refresh recovers the bridge', async t => {
  const { b, request, fake, url } = await fixture(t);
  const previous = b.client;
  previous.emit('disconnect', Error('Discovery failed'));
  fake.onRegister = ({ process }) => process.emit('disconnect', Error('candidate exited before initialization'));
  assert.equal((await request('/capabilities')).status, 400);
  assert.equal((await (await request('/capabilities')).json()).connected, false);
  assert.equal((await (await fetch(url + '/health')).json()).connected, false);
  assert.equal(fake.registrations.length, 2);
  assert.ok(previous.closed);
  assert.equal(b.client, undefined);
  assert.ok(fake.registrations.at(-1).process.closed);
  fake.onRegister = undefined;
  assert.equal((await (await request('/refresh', {})).json()).connected, true);
  assert.notEqual(b.client, previous);
});

test('ACP registers with the delivery rule and upgrades only unchanged copies on resume', async t => {
  const { b, submit, fake, chat } = await chatFixture(t);
  let atRegistration;
  fake.onRegister = async ({ cwd, method, sessionId }) => {
    atRegistration = { method, sessionId, rule: await fs.readFile(path.join(cwd, 'AGENTS.md'), 'utf8') };
  };
  const input = { ...body(), prompt: '做一张工作室开放日的入场证，上面写 OPEN STUDIO 和 14:00，留出姓名栏。' };
  const prompt = await submit(input);
  const managed = atRegistration.rule;
  assert.equal(atRegistration.method, 'new');
  assert.ok(managed.includes('figma_operations') && !managed.includes(input.prompt));
  assert.equal(prompt.text, input.prompt);
  assert.deepEqual(promptResources(prompt), []);
  const client = await nativeClient(t, fake, chat.id);
  const result = await canvasContext(client);
  assert.deepEqual(toolValue(result), {...selection,liveCanvas:'offline'});
  await fake.finish(chat);

  const original = [
    '# Vizzie Deskmate',
    '用户提到选中的图层、这个标题或当前画布时，调用 vizzie-figma 的 figma_context 查看发送时的选区。读取或修改当前画布用 figma_operations。',
    '把成品保存在当前会话目录，文件用 publish_file 交付，需直接显示的图片用 publish_image。团队图像脚本所需 Python 可用 local_runtime 查询。',
    '',
  ].join('\n\n');
  const handTest = [
    '# Vizzie Deskmate',
    [
      '你在 Figma 插件 Vizzie Deskmate 中工作。用户说「这张海报」「这个标题」或要求改版、制作同系列设计时，先用 figma_context 取发送时的选区，再用 figma_operations 检查原稿。',
      '基于画布原稿制作新设计，默认在当前页复制原稿并编辑副本，保留原稿和可编辑图层。根据用户明确要求也可以修改原节点、只给建议或只出图片。',
      '需要新插画时可用生图工具制作素材，把图片保存到当前会话目录并用 publish_image 发布，再用 figma_operations 的 image 操作放入设计。原生设计技能给出的图片卡片或短链只交付了素材。',
      '画布作品完成后，用 deliverable 标记成品节点，在成功的工具回执中核对节点并导出成品预览。只有 Figma 写入成功才向用户报告已完成画布交付。工具不可用或写入失败时说明实际进度。',
      '只需图片时用 publish_image 在 VD 中展示，其他本地成品用 publish_file 交付。',
    ].join('\n'),
    '团队图像脚本所需 Python 可用 local_runtime 查询。', '',
  ].join('\n\n');
  const firstDeskmate = [
    '# Vizzie Deskmate 设计同桌',
    [
      '你是 Figma 中的 Vizzie Deskmate 设计同桌。请求涉及现有设计时，先用 figma_context 查看发送时的选区，再用 figma_operations 检查相关图层、子层和填充。根据实际结构和用户意图选择操作。',
      '可编辑设计中的局部位图修改，用 export_image_fill 读取目标填充的源图，只把这张素材交给图像工具。将处理结果替换到对应图层的图片填充，保留其余文字、布局和组件的原生可编辑性。基于现稿出一版新设计时，默认复制原稿并编辑副本。',
      '如果目标 Frame 的内容只有一张位图（单一图像层或自身图片填充），编辑该图像时，用原图作参考生成修改后的图片，在当前页原 Frame 旁边并排放置结果，保留原图。用户明确要求覆盖、只点评、只交付图片或文件时，按明示处理。',
      '将生成的图片保存到当前会话目录，通过 publish_image 取得 assetId。用 image 新增图片，用 replace_image_fill 更新指定图层的现有图片填充。只需图片时用 publish_image 展示，其他本地成品用 publish_file 交付。',
      '用 deliverable 标记实际的画布成品，核对成功写入的 Figma 工具回执并导出成品预览。收到成功的写入回执后才报告画布交付完成。工具不可用或写入失败时说明实际进度。',
    ].join('\n'),
    '团队图像脚本所需 Python 可用 local_runtime 查询。', '',
  ].join('\n\n');
  const quickStart = "操作画布仅用本面板的 MCP，不使用电脑操作、浏览器或命令行访问画布。\n本工作区是 Figma 面板。每次受托制作或改稿都先调用 MCP 的 figma_context，以发送时的页面和选区为准，不沿用上轮选区，用 figma_operations 在该处交付，文字用原生 TEXT，成品标 deliverable:true。只讨论、仅预览、只要文件时不写画布。\n单张图片也按作品交付。生成后用 publish_image 登记，用 figma_operations 的 image 放入目标，只登记或只回图片链接都未完成画布交付。";
  const integrated = "操作画布仅用本面板的 MCP，不使用电脑操作、浏览器或命令行访问画布。\n本工作区是 Figma 面板。受托制作或改稿，用 figma_operations 在本轮发送时的目标交付，文字用原生 TEXT，成品标 deliverable:true。简单新建、单层纯色修改争取一次完成。其他改稿用 figma_context 确认目标，不沿用旧选区。\n单张图片也用 image 放入目标。需要可编辑设计时，图片只是素材。按用户意图修改原稿或另做。核对 verified 足够就简短告知，写入不明只读核对，不重做。\n只讨论、仅预览、只要文件时不写画布。讨论直接说设计，不复述工具和节点编号。";
  const singleShape = "操作画布仅用本面板的 MCP，不使用电脑操作、浏览器或命令行访问画布。\n本工作区是 Figma 面板。受托制作或改稿，用 figma_operations 在本轮发送时的目标交付，文字用原生 TEXT，成品标 deliverable:true。\n独立新建单件直接 create，无需先查。默认位置省略坐标，按用途命名。单层纯色改色直接 set，填 fill，nodeId 用 selected（唯一选中）或 last（无选区续改刚交付的单件）。目标不明、简写未命中或其他改稿先用 figma_context 确认，不沿用旧选区。\n单张图片也用 image 放入目标。需要可编辑设计时，图片只是素材。按用户意图修改原稿或另做。核对 verified 足够就简短告知，写入不明只读核对，不重做。\n只讨论、仅预览、只要文件时不写画布。讨论直接说设计，不复述工具和节点编号。";
  const custom = firstDeskmate.replace('Python', 'python');
  for (const [version, previous, expected] of [
    ['original managed file', original, managed],
    ['hand-test managed file', handTest, managed],
    ['first Deskmate managed file', firstDeskmate, managed],
    ['previous native delivery rule', quickStart, managed],
    ['integrated native delivery rule', integrated, managed],
    ['single shape rule', singleShape, managed],
    ['custom single shape rule', singleShape + '!', singleShape + '!'],
    ['edited integrated rule', integrated + '!', integrated + '!'],
    ['user-edited previous rule', quickStart + '\n', quickStart + '\n'],
    ['same-size user edit', custom, custom],
  ]) await t.test(version, async () => {
    const saved = b.store.create();
    saved.cwd = path.join(b.store.root, 'workspaces', saved.id);
    const sessionId = saved.sessionId = randomUUID();
    await fs.mkdir(saved.cwd, { recursive: true });
    await fs.writeFile(path.join(saved.cwd, 'AGENTS.md'), previous);
    const input = { ...body(), prompt: ' 把图里的天空调亮一些\n', selection: {
      ...selection, nodes: [{ id: '4:21', name: '活动页', type: 'FRAME' }],
    } };
    const resumed = await submit(input, saved);
    assert.deepEqual(atRegistration, { method: 'load', sessionId, rule: expected });
    assert.equal(resumed.text, input.prompt);
    assert.deepEqual(promptResources(resumed), []);
    await fake.finish(saved);
  });
});

for (const outcome of ['ready', 'failed']) test('cancelling during native registration prevents dispatch: ' + outcome, async t => {
  const { b, request, chat, fake, route } = await chatFixture(t);
  const input = body(), registration = Promise.withResolvers();
  fake.onRegister = () => registration.promise;
  await request(route + '/turn', input);
  await until(() => fake.registrations.length === 2);
  assert.equal((await request(route + '/cancel', { requestId: input.requestId })).status, 202);
  if (outcome === 'ready') registration.resolve();
  else registration.reject(startupError());
  await until(() => chat.state === 'cancelled');
  assert.deepEqual(fake.registrations.map(r => r.mcpServers.length), [0, 1]);
  assert.equal(fake.prompts.length, 0);
  await assert.rejects(fs.access(turnConfig(b, chat.id, input.requestId)), { code: 'ENOENT' });
});

test('an unprompted registration does not strand the first message on an empty native ID', async t => {
  const {fake,chat,root,request,route,close} = await chatFixture(t);
  fake.onRegister = () => false;
  await request(route + '/turn', body());
  await until(() => chat.state === 'failed');
  assert.equal(chat.events.at(-1).data.mcpRegistration.reason, 'readiness-unknown');
  assert.equal(chat.sessionId, undefined);
  assert.equal(fake.prompts.length, 0);
  await close();

  const restarted = await fixture(t, {root});
  const saved = restarted.b.store.get(chat.id);
  assert.equal(saved.sessionId, undefined);
  assert.equal(saved.cwd, chat.cwd);
  await restarted.request(route + '/turn', body());
  await until(() => restarted.fake.prompts.length === 1);
  assert.equal(restarted.fake.registrations.at(-1).method, 'new');
  assert.equal(restarted.fake.prompts[0].id, saved.sessionId);
  await restarted.fake.finish(saved);
});

test('failed native registration never opens a second transport or sends a prompt', async t => {
  const failStartup = () => { throw startupError(); };
  const cases = [
    { reason: 'startup-failed', method: 'new', handler: failStartup },
    { reason: 'startup-failed', handler: failStartup },
    { reason: 'readiness-unknown', handler: () => false },
    { reason: 'timeout', handler: () => { throw Object.assign(Error('Internal error: MCP servers did not become ready in time.'), { code: -32603 }); } },
    { reason: 'invalid-params', handler: () => { throw Object.assign(Error('Invalid parameters'), { code: -32602 }); } },
  ];
  for (const { reason, method = 'load', handler } of cases) await t.test(method + ' ' + reason, async t => {
    const { b, fake, request, chat, route } = await chatFixture(t);
    if (method === 'load') chat.sessionId = 'original-session';
    const session = chat.sessionId, input = body();
    fake.onRegister = handler;
    await request(route + '/turn', input);
    await until(() => chat.state === 'failed');
    assert.equal(chat.sessionId, session);
    assert.equal(fake.prompts.length, 0);
    assert.deepEqual(fake.registrations.map(r => r.mcpServers.length), [0, 1]);
    assert.equal(fake.registrations.at(-1).method, method);
    assert.equal(chat.events.at(-1).data.mcpRegistration.transport, null);
    assert.equal(chat.events.at(-1).data.mcpRegistration.reason, reason);
    await assert.rejects(fs.access(turnConfig(b, chat.id, input.requestId)), { code: 'ENOENT' });
  });
});

test('a post-prompt startup error never retries the message', async t => {
  const { b, fake, request, chat, route } = await chatFixture(t);
  fake.onPrompt = async () => { throw startupError(); };
  const input = body();
  await request(route + '/turn', input);
  await until(() => chat.state === 'failed');
  assert.equal(fake.prompts.length, 1);
  assert.deepEqual(fake.registrations.map(r => r.mcpServers.length), [0, 1]);
  assert.equal(startedRegistration(chat).transport, 'native');
  await assert.rejects(fs.access(turnConfig(b, chat.id, input.requestId)), { code: 'ENOENT' });
});

test('cancel invalidates only the matching request permission before an old allow can arrive',async t=>{
  const { request, fake, chat } = await runningTurn(t);
  const sessionId=chat.sessionId;fake.emit('request',{id:99,method:'session/request_permission',params:{sessionId,toolCall:{title:'Bash'},options:[{optionId:'allow_once'}]}});
  const permission=chat.events.find(e=>e.kind==='permission').data;
  await request(`/chats/${chat.id}/cancel`,{requestId:chat.requestId});assert.equal((await request(`/chats/${chat.id}/permission`,{id:permission.id,optionId:'allow_once'})).status,409);
  assert.deepEqual(fake.responses.find(r=>r.id===99).result,{outcome:{outcome:'cancelled'}});await until(()=>chat.state==='cancelled');assert.equal(chat.events.find(e=>e.kind==='permission_resolved').data.outcome,'cancelled');
});

test('question answers resume the original prompt and terminated cards reject late clicks', async t => {
  const { b, fake, request, chat: first, submit } = await runningTurn(t);
  const second = b.store.get((await createChat(request)).id);
  await submit(body(), second);
  const ask = chat => fake.emit('request', { id: 97, method: 'elicitation/create', params: {
    sessionId: chat.sessionId, mode: 'form', message: 'Input requested',
    requestedSchema: { type: 'object', properties: {
      question_1: { type: 'string', title: '选一个标题', oneOf: [
        { const: 'option_1', title: '琥珀清晨' }, { const: 'option_2', title: '青蓝午后' },
      ] },
      'question_1:text': { type: 'string', title: '自定义描述...' },
    } },
  } });
  ask(first);
  ask(second);
  const firstCard = first.events.find(event => event.kind === 'question').data;
  const secondCard = second.events.find(event => event.kind === 'question').data;
  const answer = (chat, question, value) => request('/chats/' + chat.id + '/answer', {
    id: question.id, action: 'accept', content: { question_1: value },
  });
  assert.equal(first.state, 'waiting_input');
  assert.equal(second.state, 'waiting_input');
  assert.equal(firstCard.fields[0].custom.key, 'question_1:text');
  assert.equal((await answer(second, firstCard, 'option_2')).status, 409);
  assert.equal((await answer(second, secondCard, 'unknown')).status, 400);
  assert.equal(fake.responses.length, 0);
  await request('/chats/' + first.id + '/cancel', {requestId:first.requestId});
  assert.equal((await answer(first, firstCard, 'option_2')).status, 409);
  assert.deepEqual(fake.responses.find(entry => entry.process === fake.clients.get(first.sessionId)).result, { action: 'cancel' });
  assert.equal(second.state, 'waiting_input');
  assert.equal((await answer(second, secondCard, 'option_2')).status, 200);
  assert.equal((await answer(second, secondCard, 'option_2')).status, 409);
  assert.equal(second.state, 'running');
  assert.deepEqual(fake.responses.find(entry => entry.process === fake.clients.get(second.sessionId)).result, {
    action: 'accept', content: { question_1: 'option_2' },
  });
  assert.deepEqual(second.events.find(event => event.kind === 'question_resolved').data.answers, ['青蓝午后']);
  await fake.finish(second);
  await until(() => first.state === 'cancelled');
  assert.equal(fake.prompts.length, 2);
});

test('native scope, permissions and replay stay bound to their original process across turns',async t=>{
  const { b, request, submit, fake, chat, route } = await chatFixture(t);
  const first={...body(),prompt:'你好',selection:{...selection,nodes:[{id:'old-title',name:'旧标题',text:'old text'}]}};
  await submit(first);
  const firstClient=await nativeClient(t,fake,chat.id);
  const instructions=path.join(chat.cwd,'AGENTS.md');
  assert.ok((await fs.stat(instructions)).isFile());
  assert.equal(firstClient.getInstructions(),canvasInstructions);
  await fs.writeFile(instructions,'User-owned workspace instructions');
  const firstProcess=fake.prompts[0].process;
  const sessionId=chat.sessionId;
  const configFile=turnConfig(b,chat.id,first.requestId);
  const config=JSON.parse(await fs.readFile(configFile,'utf8'));
  assert.equal(fake.prompts[0].text,first.prompt);
  assert.deepEqual(promptResources(fake.prompts[0]), []);
  await request(route+'/cancel',{requestId:first.requestId});
  await until(()=>chat.state==='cancelled');

  const next={...body(),prompt:'把这个标题改成春日上新',selection:{...selection,pageId:'2:3',nodes:[{id:'next-title',name:'新标题',text:'next text'}]}};
  await submit(next);
  const nextClient=await nativeClient(t,fake,chat.id);
  assert.equal(fake.prompts[1].text,next.prompt);
  assert.equal(fake.prompts[1].id,sessionId);
  assert.notEqual(fake.prompts[1].process,firstProcess);
  assert.equal(firstProcess.closed,true);
  assert.equal(await fs.readFile(instructions,'utf8'),'User-owned workspace instructions');
  assert.equal(fake.registrations.at(-1).method,'load');
  assert.deepEqual(toolValue(await canvasContext(nextClient)).nodes.map(n=>n.id),['next-title']);
  assert.equal((await canvasContext(firstClient, {requestId:next.requestId})).isError,true);
  await assert.rejects(fs.readFile(configFile),{code:'ENOENT'});
  assert.equal((await fetch(config.url,{method:'POST',headers:{Authorization:'Bearer '+config.token,'X-Vizzie-Request-Id':first.requestId}})).status,401);
  firstProcess.emit('notification',{method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'stale turn'}}}});
  firstProcess.emit('request',{id:55,method:'session/request_permission',params:{sessionId,toolCall:{},options:[]}});
  assert.equal(fake.responses.find(r=>r.id===55).result.outcome.outcome,'cancelled');
  assert.ok(!chat.events.some(e=>e.data?.content?.text==='stale turn'||e.data?.content?.text==='history must not duplicate'));
  assert.equal(chat.state,'running');
});

test('a clean cancellation warms only after closure and binds the next selection and text attachment once',async t=>{
  const { b, request, submit, fake, chat, route, id } = await chatFixture(t, { prewarm: true });
  const attachment=text=>({name:'brief.txt',mimeType:'text/plain',data:Buffer.from(text).toString('base64')});
  const first={...body(),attachments:[attachment('old brief')],selection:{...selection,nodes:[{id:'old-title'}]}};
  await submit(first);
  assert.equal(startedRegistration(chat).prewarmHit,false);
  const oldAdapter=await nativeClient(t,fake,id);
  const {process:oldProcess,blocks:[oldBrief],id:sessionId}=fake.prompts[0];
  const oldPath=fileURLToPath(oldBrief.uri);
  const oldConfig=turnConfig(b,id,first.requestId);
  const savedConfig=JSON.parse(await fs.readFile(oldConfig,'utf8'));
  const close=oldProcess.close;
  let release;
  oldProcess.close=async()=>{
    await new Promise(resolve=>{release=resolve;});
    return close();
  };
  await request(route+'/cancel',{requestId:first.requestId});
  try{
    await until(()=>Boolean(release));
    assert.equal(warmRegistration(fake),undefined);
    await assert.rejects(fs.access(oldConfig),{code:'ENOENT'});
  }finally{release?.();}
  await until(()=>Boolean(warmRegistration(fake)));
  assert.equal(chat.state,'cancelled');
  assert.equal(oldProcess.closed,true);
  const warmed=warmRegistration(fake);
  assert.equal(warmed.sessionId,sessionId);
  assert.equal(warmed.process.options.readTextFile,true);
  const warmConfig=turnConfig(b,id,warmed.connectionId);
  await assert.rejects(fs.access(warmConfig),{code:'ENOENT'});
  const adapter=await nativeClient(t,fake,id);
  assert.equal(adapter.getInstructions(),canvasInstructions);
  const write=client=>canvasOperations(client, {description:'Write',operations:[{op:'remove',nodeId:'old-title'}]});
  assert.equal((await canvasContext(adapter)).isError,true);
  assert.equal((await write(adapter)).isError,true);
  const read=(process,id,path)=>process.emit('request',{method:'fs/read_text_file',id,params:{sessionId,path}});
  read(warmed.process,'idle-read',oldPath);
  warmed.process.emit('request',{method:'session/request_permission',id:'idle-permission',params:{sessionId,options:[]}});
  assert.ok(fake.responses.find(r=>r.id==='idle-read').error);
  assert.equal(fake.responses.find(r=>r.id==='idle-permission').result.outcome.outcome,'cancelled');
  assert.equal(fake.prompts.length,1);
  assert.equal(chat.events.some(e=>e.data?.content?.text==='history must not duplicate'),false);

  const next={...body(),effort:'high',attachments:[attachment('new brief')],selection:{...selection,pageId:'2:3',nodes:[{id:'next-title'}]}};
  const duplicate=await Promise.all([request(route+'/turn',next),request(route+'/turn',next)]);
  assert.deepEqual(duplicate.map(response=>response.status).sort(),[200,202]);
  await until(()=>fake.prompts.length===2);
  const started=startedRegistration(chat);
  assert.equal(started.transport,'native');
  assert.equal(started.prewarmHit,true);
  assert.equal(started.prewarmState,'ready');
  assert.ok(Number.isSafeInteger(started.durationMs));
  assert.ok(Number.isSafeInteger(started.waitMs));
  assert.equal(fake.prompts[1].process,warmed.process);
  assert.equal(fake.prompts[1].id,sessionId);
  assert.equal(fake.prompts[1].text,next.prompt);
  assert.equal(promptResources(fake.prompts[1]).length,1);
  assert.equal(fake.config.get(sessionId).effort,'high');
  assert.equal(JSON.parse(await fs.readFile(warmConfig,'utf8')).requestId,next.requestId);
  assert.deepEqual(toolValue(await canvasContext(adapter)).nodes.map(node=>node.id),['next-title']);
  assert.equal((await write(oldAdapter)).isError,true);
  assert.equal((await canvasContext(oldAdapter)).isError,true);
  assert.equal((await fetch(savedConfig.url,{method:'POST',headers:{Authorization:'Bearer '+savedConfig.token,'X-Vizzie-Request-Id':next.requestId}})).status,401);
  read(warmed.process,'old-read',oldPath);
  assert.ok(fake.responses.find(r=>r.id==='old-read').error);
  read(warmed.process,'new-read',fileURLToPath(fake.prompts[1].blocks[0].uri));
  await until(()=>fake.responses.some(r=>r.id==='new-read'));
  assert.deepEqual(fake.responses.find(r=>r.id==='new-read').result,{content:'new brief'});
  oldProcess.emit('notification',{method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'late old prompt'}}}});
  assert.ok(!chat.events.some(e=>e.data?.content?.text==='late old prompt'));
  assert.ok(!chat.events.some(e=>e.kind==='canvas_started'));

  await request(route+'/cancel',{requestId:next.requestId});
  await until(()=>chat.state==='cancelled');
  await assert.rejects(fs.access(warmConfig),{code:'ENOENT'});
  assert.equal((await canvasContext(adapter)).isError,true);
  assert.notEqual(warmRegistration(fake).connectionId,warmed.connectionId);
});

test('home prepares tools without history, credentials or user content until the first accepted turn', async t => {
  const f = await fixture(t, { prewarm: true });
  const { request, b, fake } = f;
  const panel = await canvasPeer(t, f);
  const home = {type:'chat_view', chatId:''};
  panel.send(home);
  panel.send(home);
  await panel.flush();
  await until(() => fake.registrations.some(r => r.chatId));
  const prepared = fake.registrations.filter(r => r.chatId);
  assert.equal(prepared.length, 1);
  const [slot] = prepared;
  assert.equal(b.store.chats.size, 0);
  assert.deepEqual(b.store.list(), []);
  assert.equal(fake.prompts.length, 0);
  await assert.rejects(fs.access(turnConfig(b, slot.chatId, slot.connectionId)), {code:'ENOENT'});
  const {id} = await createChat(request);
  const chat = b.store.get(id);
  assert.equal(id, slot.chatId);
  assert.equal(chat.sessionId, undefined);
  assert.deepEqual(b.store.list(), []);
  const input = {...body(), permissionMode:'ask_always'};
  assert.equal((await request('/chats/'+id+'/turn', input)).status, 202);
  await until(() => fake.prompts.length);
  const [sent] = fake.prompts;
  assert.equal(sent.process, slot.process);
  assert.equal(sent.text, input.prompt);
  assert.equal(sent.id, chat.sessionId);
  assert.equal(sent.id, slot.sessionId);
  assert.equal(startedRegistration(chat).prewarmHit, true);
  assert.equal(b.store.list().length, 1);
  assert.notEqual((await createChat(request)).id, id);
  assert.equal(fake.prompts.length, 1);
});

test('abandoned home tools release only their unused directory and never erase a user rule', async t => {
  const f=await fixture(t,{prewarm:true});
  const panel=await canvasPeer(t,f);
  const enter=async () => {
    panel.send({type:'chat_view',chatId:''});
    await panel.flush();
    const slot=f.fake.registrations.at(-1);
    assert.ok(slot.chatId);
    return slot;
  };
  const first=await enter();
  const other=f.b.store.create();
  panel.send({type:'chat_view',chatId:other.id});
  await panel.flush();
  await until(()=>first.process.closed);
  await assert.rejects(fs.access(first.cwd),{code:'ENOENT'});
  const second=await enter();
  const file=path.join(second.cwd,'AGENTS.md');
  await fs.writeFile(file,'Preserve this');
  await f.close();
  assert.equal(await fs.readFile(file,'utf8'),'Preserve this');
  assert.equal(f.fake.prompts.length,0);
});

async function finishAndPrewarm({fake, chat}, onRegister) {
  const index = fake.registrations.length;
  fake.onRegister = onRegister;
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
  await until(() => fake.registrations[index]);
  fake.onRegister = undefined;
  return fake.registrations[index];
}

test('a prewarmed session keeps an unchanged rule and yields to user edits before the next send', async t => {
  const bridge = await runningTurn(t, {prewarm: true});
  const { chat, submit, fake } = bridge;
  const file = path.join(chat.cwd, 'AGENTS.md');
  const rule = await fs.readFile(file, 'utf8');
  await fs.utimes(file, 1000, 1000);
  const warm = await finishAndPrewarm(bridge);
  await submit({...body(), prompt:'先说说，不改稿'});
  assert.equal(fake.prompts[1].process, warm.process);
  assert.equal((await fs.stat(file)).mtimeMs, 1000000);
  for (const letter of ['X', 'Y']) {
    const prepared = await finishAndPrewarm(bridge);
    const custom = letter.repeat(Buffer.byteLength(rule));
    await fs.writeFile(file, custom);
    const prompt = await submit();
    assert.notEqual(prompt.process, prepared.process);
    assert.equal(prompt.id, chat.sessionId);
    assert.equal(await fs.readFile(file, 'utf8'), custom);
  }
  assert.equal(fake.prompts.length, 4);
});

test('a shared workspace is never managed, even when the other chat uses an alias', async t => {
  const {b,chat,submit,fake} = await chatFixture(t);
  const other = b.store.create(), parent = path.join(b.store.root,'workspaces');
  const dir = chat.cwd = path.join(parent,chat.id);
  await fs.mkdir(dir,{recursive:true});
  other.sessionId = randomUUID();
  for (const alias of [dir, path.join(parent,other.id), path.join(b.store.root,'legacy')]) {
    if (alias !== dir) await fs.symlink(dir,alias,'junction');
    other.cwd = alias;
    b.store.save(other);
    await submit();
    await fake.finish(chat);
    await assert.rejects(fs.access(path.join(dir,'AGENTS.md')),{code:'ENOENT'});
  }
});

test('workspace instructions skip directory aliases and conflicting files without blocking a turn', async t => {
  for (const kind of ['workspace link','file link','hard link','directory']) await t.test(kind, async t => {
    const { b, id, submit, fake } = await chatFixture(t);
    const outside = await fs.mkdtemp(path.join(b.store.root, 'other-'));
    const workspace = path.join(b.store.root,'workspaces',id);
    const file = path.join(workspace,'AGENTS.md');
    if (kind === 'workspace link') {
      await fs.mkdir(path.dirname(workspace), {recursive:true});
      await fs.symlink(outside, workspace, 'junction');
    } else {
      await fs.mkdir(workspace, {recursive:true});
      if (kind === 'file link') await fs.symlink(outside, file, 'junction');
      else if (kind === 'hard link') {
        const source=path.join(b.store.root,'own.md');
        await fs.writeFile(source,'User instructions');
        await fs.link(source,file);
      } else await fs.mkdir(file);
    }
    const input = {...body(),prompt:'只给预览，不要放进画布'};
    await submit(input);
    assert.equal(fake.prompts[0].text, input.prompt);
    assert.deepEqual(await fs.readdir(outside), []);
    if (kind === 'file link') assert.ok((await fs.lstat(file)).isSymbolicLink());
    if (kind === 'directory') assert.ok((await fs.lstat(file)).isDirectory());
    if (kind === 'hard link') assert.equal((await fs.lstat(file)).nlink,2);
  });
});

test('a send during tool discovery claims the standby without opening a second connection', async t => {
  for (const ending of ['ready', 'cancel', 'failure']) await t.test(ending, async t => {
    const bridge = await runningTurn(t, { prewarm: true });
    const { request, fake, chat, route, id } = bridge;
    const discovery = Promise.withResolvers();
    const warming = await finishAndPrewarm(bridge, () => discovery.promise);
    const input = body();
    try {
      const concurrent = await Promise.all([request(route+'/turn', input), request(route+'/turn', input)]);
      assert.deepEqual(concurrent.map(response => response.status).sort(), [200, 202]);
      assert.equal((await request(route+'/turn', body())).status, 409);
      const adapter = await nativeClient(t, fake, id);
      assert.equal((await canvasContext(adapter)).isError, true);
      assert.equal(chat.state, 'connecting');
      assert.equal(fake.prompts.length, 1);
      assert.equal(fake.registrations.length, 3);
      if (ending === 'cancel') {
        await request(route+'/cancel', {requestId:input.requestId});
        await until(() => chat.state === 'cancelled');
        assert.equal(fake.prompts.length, 1);
        assert.equal(fake.registrations.length, 3);
        assert.equal(chat.events.some(e => e.kind==='started' && e.requestId===input.requestId), false);
      } else {
        const joined = ending === 'ready';
        if (joined) discovery.resolve();
        else discovery.reject(startupError());
        await until(() => fake.prompts.length === 2);
        const started = startedRegistration(chat);
        assert.equal(fake.registrations.length, joined ? 3 : 4);
        assert.equal(fake.prompts[1].process === warming.process, joined);
        assert.equal(started.prewarmHit, joined);
        assert.equal(started.prewarmState, joined ? 'joined' : 'cold');
        if (joined) assert.ok(started.waitMs > 0);
      }
      if (ending !== 'ready') assert.equal(warming.process.closed, true);
    } finally { discovery.reject(startupError()); }
  });
});

test('an idle standby failure leaves the completed turn intact and the next send cold', async t => {
  const bridge = await runningTurn(t, { prewarm: true });
  const { submit, chat } = bridge;
  const failed = await finishAndPrewarm(bridge, () => { throw startupError(); });
  await until(() => failed.process.closed);
  assert.equal(chat.state, 'done');
  assert.equal(chat.events.filter(e => e.kind === 'finished').length, 1);
  await submit();
  assert.equal(startedRegistration(chat).transport, 'native');
  assert.equal(startedRegistration(chat).prewarmHit, false);
  const recovered = await finishAndPrewarm(bridge);
  assert.equal(recovered.sessionId, chat.sessionId);
  assert.ok(!recovered.process.closed);
});

test('failed warm configuration and cold startup cannot dispatch another prompt', async t => {
  const bridge = await runningTurn(t, { prewarm: true });
  const { request, fake, chat, route } = bridge;
  const warmed = await finishAndPrewarm(bridge);
  let attempted;
  fake.onConfigure = ({ process }) => {
    attempted = process;
    throw Error('Warm configuration unavailable');
  };
  fake.onRegister=({mcpServers})=>{if(mcpServers.length)throw startupError();};
  await request(route+'/turn',body());
  await until(()=>chat.state==='failed');
  assert.equal(attempted, warmed.process);
  assert.equal(warmed.process.closed,true);
  assert.equal(fake.prompts.length,1);
  assert.equal(chat.events.at(-1).data.mcpRegistration.reason,'startup-failed');
  assert.equal(chat.events.filter(e=>e.kind==='started').length,1);
});

test('cancelling while configuring a claimed standby sends no prompt and does not retry',async t=>{
  const bridge = await runningTurn(t, { prewarm: true });
  const { request, fake, chat, route } = bridge;
  const warmed = await finishAndPrewarm(bridge);
  let configuring=false;
  fake.onConfigure=({process})=>{
    if(process!==warmed.process)return;
    configuring=true;
    return new Promise((_,reject)=>{
      const close=process.close;
      process.close=()=>{reject(Error('Connection closed'));return close();};
    });
  };
  const input=body();
  await request(route+'/turn',input);
  await until(()=>configuring);
  await request(route+'/cancel',{requestId:input.requestId});
  await until(()=>chat.state==='cancelled');
  assert.equal(fake.prompts.length,1);
  assert.equal(fake.registrations.length,3);
  assert.equal(chat.events.filter(e=>e.requestId===input.requestId&&e.kind==='started').length,0);
  assert.equal(warmed.process.closed,true);
});

test('an expired standby is closed and can never be claimed',async t=>{
  const ttl = 10_000;
  const bridge = await clockedTurn(t, { prewarm: true, prewarmTtlMs: ttl });
  const { submit, fake, chat } = bridge;
  const expired = await finishAndPrewarm(bridge);
  assert.ok(!expired.process.closed);
  t.mock.timers.tick(ttl * 2);
  t.mock.timers.reset();
  await until(() => expired.process.closed);
  await submit();
  assert.equal(startedRegistration(chat).prewarmHit,false);
  assert.notEqual(fake.prompts[1].process,expired.process);
});

test('navigation and discovery loss retire standby while a short panel disconnect preserves it',async t=>{
  const bridge = await chatFixture(t, { prewarm: true });
  const { b, request, submit, fake, chat, url } = bridge;
  const other = await createChat(request);
  const peer = await canvasPeer(t,bridge);
  const finishTurn=async()=>{
    await submit();
    assert.equal(startedRegistration(chat).prewarmHit,false);
    return finishAndPrewarm(bridge);
  };
  const first=await finishTurn();
  peer.send({type:'chat_view',chatId:other.id});
  await until(()=>first.process.closed);
  const second=await finishTurn();
  await peer.close();
  const fresh=await canvasPeer(t,bridge);
  assert.ok(!second.process.closed);
  await submit();
  assert.equal(fake.prompts[2].process,second.process);
  const third=await finishAndPrewarm(bridge);
  b.client.emit('disconnect',Error('Agent disconnected'));
  await until(()=>third.process.closed);
  await fresh.close();
  assert.equal((await(await fetch(url+'/health')).json()).connected,false);
  assert.equal(chat.state,'done');
});

test('native turns send only the user text and opted-in attachments, with frozen selection available by tool',async t=>{
  const { request, fake, chat, route } = await chatFixture(t);
  const acp = new DoubaoACP(), sent = [];
  acp.send = message => sent.push(message);
  fake.onPrompt = acp.prompt.bind(acp);
  const title='春'.repeat(12000);
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=';
  const brief='验收内容\r\n第二行\n';
  const input={...body(),prompt:'  哪三张\n\n  ',selection:{...selection,nodes:[
    {id:'long',name:'标题',type:'TEXT',text:title+' tail',previewDataUrl:'data:image/png;base64,'+png},
    {id:'short',name:'说明',type:'TEXT',text:'冻结片段'},
    {id:'image',name:'背景',type:'RECTANGLE'},
  ]},attachments:[
    {name:'brief.txt',mimeType:'text/plain',data:Buffer.from(brief).toString('base64')},
    {name:'copy.txt',mimeType:'text/plain',data:Buffer.from(brief).toString('base64')},
    {name:'explicit.png',mimeType:'image/png',data:png},
    {name:'shape.svg',mimeType:'image/svg+xml',data:Buffer.from('<svg/>').toString('base64')},
    {name:'long.txt',mimeType:'text/plain',data:Buffer.alloc(65537,65).toString('base64')},
  ]};
  await request(route+'/turn',input);
  await until(()=>sent.length>0);
  const {id:sessionId,process:client}=fake.prompts[0];
  assert.equal(sent[0].method,'session/prompt');
  assert.equal(sent[0].params.sessionId,chat.sessionId);
  const [message,...blocks]=sent[0].params.prompt;
  assert.deepEqual(message,{type:'text',text:input.prompt});
  assert.equal(client.options.readTextFile,true);
  assert.deepEqual(blocks.map(({uri,...block})=>block),
    input.attachments.map(({name,mimeType})=>({type:'resource_link',name,mimeType})));
  assert.equal(blocks[0].uri,blocks[1].uri);
  const user=chat.events.find(event=>event.kind==='user').data;
  assert.deepEqual(user.attachments.map(a=>a.name),input.attachments.map(a=>a.name));
  assert.ok(user.attachments.every(a=>a.unsaved && !a.data && !a.path));
  for(const [i,block] of blocks.entries()){
    const attachment=input.attachments[i];
    if(i<2)assert.match(block.uri,/^file:/);
    else assert.match(block.uri,/^attachment:assets\/[a-f0-9]{64}\.\w+$/);
    const file=i<2?fileURLToPath(block.uri):path.join(chat.cwd,block.uri.slice('attachment:'.length));
    assert.deepEqual(await fs.readFile(file),Buffer.from(attachment.data,'base64'));
  }
  const briefPath=fileURLToPath(blocks[0].uri);
  const read=(id,path)=>client.emit('request',{method:'fs/read_text_file',id,params:{sessionId,path}});
  read(21,briefPath);
  await until(()=>fake.responses.some(r=>r.id===21));
  assert.equal(fake.responses.find(r=>r.id===21).result.content,brief);
  read(22,path.join(path.dirname(briefPath),'other.txt'));
  assert.ok(fake.responses.find(r=>r.id===22).error);

  const mcp=await nativeClient(t,fake,chat.id);
  const compact = toolValue(await canvasContext(mcp));
  assert.deepEqual(Object.keys(compact).sort(),['fileKey','liveCanvas','nodes','pageId','pageName']);
  assert.deepEqual(compact.nodes.map(n=>n.id),['long','short','image']);
  assert.equal(compact.nodes[0].textPreview,title.slice(0,160));
  assert.equal(compact.nodes[0].textTruncated,true);
  assert.equal(compact.nodes[0].hasPreview,true);
  assert.equal(compact.nodes[1].textPreview,'冻结片段');
  assert.equal(compact.nodes[1].textTruncated,false);
  assert.ok(!JSON.stringify(compact).includes('assets'));
  const detail = toolValue(await canvasContext(mcp, {nodeId:'long'})).node;
  assert.equal(detail.text,title);
  assert.equal(detail.textTruncated,true);
  assert.deepEqual(await fs.readFile(detail.preview.path),Buffer.from(png,'base64'));
  assert.equal((await canvasContext(mcp, {nodeId:'different'})).isError,true);
  assert.ok(!JSON.stringify(chat.events).includes(title));

  await fs.writeFile(briefPath,'altered');
  read(23,briefPath);
  await until(()=>fake.responses.some(r=>r.id===23));
  assert.ok(fake.responses.find(r=>r.id===23).error);
  await request(route+'/cancel',{requestId:input.requestId});
  acp.consume(Buffer.from(JSON.stringify({id:sent[0].id,result:{stopReason:'cancelled'}})+'\n'));
  await until(()=>chat.state==='cancelled');
  assert.equal(sent.length,1);
  read(24,briefPath);
  assert.ok(fake.responses.find(r=>r.id===24).error);
});

test('restored chats sharing the legacy workspace isolate identical request IDs and retain attachments', async t => {
  const { b, fake, request } = await fixture(t);
  const [first, second] = [b.store.create(), b.store.create()];
  const legacyWorkspace = path.join(b.store.root, 'workspace');
  first.cwd = legacyWorkspace;
  const original = Buffer.from('workspace asset from the previous release');
  const attachment = await saveAsset(first, original, { name: 'legacy.txt', mimeType: 'text/plain', imageOnly: false });
  delete first.cwd;
  first.sessionId = 'legacy-a';
  second.sessionId = 'legacy-b';
  b.store.save(first);
  b.store.save(second);
  const restored = new DoubaoStore(path.dirname(b.store.root), '1234');
  assert.equal(restored.get(first.id).cwd, legacyWorkspace);
  const thumbnail = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=';

  const requestId = randomUUID();
  const submit = (chat, nodeId, pageId) => request(`/chats/${chat.id}/turn`, {
    ...body(), requestId, selection: { ...selection, pageId, nodes: [{ id: nodeId, name: nodeId, previewDataUrl: thumbnail }] },
  });
  const responses = await Promise.all([submit(first, 'first-node', 'first-page'), submit(second, 'second-node', 'second-page')]);
  assert.deepEqual(responses.map(r => r.status), [202, 202]);
  await until(() => fake.prompts.length === 2);
  assert.equal(first.cwd, legacyWorkspace);
  assert.equal(second.cwd, legacyWorkspace);
  await assert.rejects(fs.access(path.join(legacyWorkspace, 'AGENTS.md')), {code:'ENOENT'});
  assert.deepEqual(await fs.readdir(path.join(legacyWorkspace,'assets')), [path.basename(attachment.path)]);
  assert.deepEqual(fake.registrations.slice(1).map(r => r.sessionId).sort(), ['legacy-a', 'legacy-b']);
  assert.ok(fake.registrations.slice(1).every(r => r.method === 'load' && r.mcpServers.length === 1));

  const [clientA, clientB] = await Promise.all([nativeClient(t, fake, first.id), nativeClient(t, fake, second.id)]);
  const [resultA, resultB] = (await Promise.all([canvasContext(clientA), canvasContext(clientB)])).map(toolValue);
  assert.equal(resultA.nodes[0].id, 'first-node');
  assert.equal(resultB.nodes[0].id, 'second-node');
  assert.equal(resultA.pageId, 'first-page');
  assert.equal(resultB.pageId, 'second-page');
  const asset = await request(`/chats/${first.id}/assets/${attachment.id}`);
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), original);
  assert.equal((await request(`/chats/${second.id}/assets/${attachment.id}`)).status, 400);
  assert.equal(first.assets[attachment.id].path, attachment.path);

  const [fileA, fileB] = [turnConfig(b, first.id, requestId), turnConfig(b, second.id, requestId)];
  assert.notEqual(fileA, fileB);
  const [configA, configB] = await Promise.all([fs.readFile(fileA, 'utf8'), fs.readFile(fileB, 'utf8')]);
  await fs.writeFile(fileA, configB);
  assert.match((await canvasContext(clientA)).content[0].text, /不匹配/);
  await fs.writeFile(fileA, JSON.stringify({ ...JSON.parse(configA), requestId: randomUUID() }));
  assert.match((await canvasContext(clientA)).content[0].text, /不匹配/);
  await fs.writeFile(fileA, configA);

  await request(`/chats/${first.id}/cancel`, {requestId:first.requestId});
  await until(() => first.state === 'cancelled');
  await assert.rejects(fs.access(fileA), { code: 'ENOENT' });
  assert.equal(toolValue(await canvasContext(clientB)).pageId, 'second-page');
  assert.equal((await canvasContext(clientA)).isError, true);
  await fs.writeFile(fileA, configA, { mode: 0o600 });
  assert.match((await canvasContext(clientA)).content[0].text, /已过期/);
  await fake.finish(second);
  await assert.rejects(fs.access(fileB), { code: 'ENOENT' });
});

test('maintenance refuses active native work and atomically rejects new turns until released',async t=>{
  const { b, request, fake, chat } = await runningTurn(t);
  const root=path.resolve(b.store.root,'../..'),port=b.server.address().port;
  await assert.rejects(acquireMaintenance({data:root,port}),{issue:'active_tasks'});assert.equal(chat.state,'running');
  await fake.finish(chat);
  const release=await acquireMaintenance({data:root,port});assert.equal((await request(`/chats/${chat.id}/turn`,body())).status,503);await release();assert.equal((await request(`/chats/${chat.id}/turn`,body())).status,202);
});

test('an occupied but unhealthy port is not permission to stop a service',async t=>{
  const server=http.createServer((req,res)=>{res.end('not health json');});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  const data = await fs.mkdtemp(path.join(os.tmpdir(),'vd-occupied-'));
  t.after(()=>fs.rm(data,{recursive:true,force:true}));
  await assert.rejects(inspectInstallation(data,{port:server.address().port,data,
    label:'com.vizzie.deskmate.doubao',binary:process.execPath,release:data}),{issue:'repair'});
});

test('a maintenance lease cannot be stolen or released by another owner or bridge instance',async t=>{
  const {request}=await fixture(t);const owner=randomUUID(),other=randomUUID();const first=await(await request('/maintenance',{owner})).json();
  assert.equal((await request('/maintenance',{owner:other})).status,409);
  assert.equal((await request('/maintenance',{active:false,owner:other,instanceId:first.instanceId})).status,409);
  assert.equal((await request('/maintenance',{active:false,owner,instanceId:randomUUID()})).status,409);
  assert.equal((await request('/maintenance',{active:false,owner,instanceId:first.instanceId})).status,200);
  assert.equal((await request('/maintenance',{owner:other})).status,200);
});

test('native MCP canvas calls keep target and replay safeguards and revoke on completion',async t=>{
  const input={...body(),selection:{...selection,nodes:[{id:'frozen-node',name:'冻结标题',text:'frozen text'}]}};
  const { b, fake, chat, peer, client } = await canvasTurn(t, { canvasReconnectMs: 40, receiptLookup: null }, input);
  const config=JSON.parse(await fs.readFile(turnConfig(b,chat.id,input.requestId),'utf8'));
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=';
  const jpeg = Buffer.from([255,216,255,217]);
  const privateText='Inspect this draft only'.repeat(120);
  peer.socket.on('message', async bytes => {
    const m = JSON.parse(bytes.toString());
    if (m.type === 'revoke_request') peer.send({ type: 'request_revoked', revokeId: m.revokeId });
    if (m.type !== 'canvas_call') return;
    assert.deepEqual(m.binding.nodes,[{id:'frozen-node'}]);
    if (m.operations.some(op => op.op === 'create')) return peer.close();
    if (m.operations[0].op === 'replace_image_fill') assert.equal(m.operations[0]._imageBase64,png);
    assert.ok(m.expiresAt > Date.now() && m.expiresAt <= Date.now() + 45000);
    const nodeId = '1:3';
    const results = m.operations[0].op === 'export_image_fill'
      ? [{ nodeId, fillIndex:1, image:{base64:jpeg.toString('base64')} }]
      : [{ nodeId, ...(m.operations[0].op==='inspect' && { characters:privateText }) }];
    if (m.operations.some(op => op.op === 'export')) {
      const received=once(peer.socket,'message');
      peer.send({type:'canvas_export_chunk',key:m.operationKey+'/0/0',operationKey:m.operationKey,
        digest:m.digest,chatId:m.binding.chatId,requestId:m.binding.requestId,callId:m.callId,
        index:0,offset:0,total:Buffer.from(png,'base64').length,nodeId,format:'PNG',data:png});
      const [ack]=await received;
      assert.equal(JSON.parse(ack).error,undefined);
    }
    peer.reply(m, results);
  });
  assert.equal(toolValue(await canvasContext(client)).pageId, selection.pageId);
  const args={callId:randomUUID(),operations:[{op:'inspect',nodeId:'page'}],description:'test transport'};
  peer.send({type:'target',...selection,protocol:CANVAS_PROTOCOL-1});
  await peer.flush();
  const stale=await canvasOperations(client, {...args,operations:[
    {op:'set',nodeId:'1:3',props:{name:'Must remain untouched'}},
    {op:'export_image_fill',nodeId:'1:3'},
  ]});
  assert.equal(stale.isError,true);
  assert.match(stale.content[0].text,/协议不匹配/);
  assert.equal(peer.calls().length,0);
  await peer.target({...selection,pageId:'different-page'});
  const drift = await canvasOperations(client, args);
  assert.equal(drift.isError,true);
  assert.match(drift.content[0].text,/原页面/);
  assert.equal(peer.calls().length,0);
  await peer.target(selection);
  const saves=t.mock.method(b.store,'save');
  const first = await canvasOperations(client, args);
  assert.equal(first.isError,undefined);
  assert.equal(toolValue(first).results[0].characters,privateText);
  const retry = await canvasOperations(client, args);
  assert.equal(retry.content[0].text,first.content[0].text);
  assert.equal(peer.calls().length,1);
  assert.equal(saves.mock.callCount(),0,'an inspection must not rewrite the conversation');
  saves.mock.restore();
  assert.equal(chat.events.find(e=>e.kind==='canvas_started').data.writes,false);
  assert.ok(!JSON.stringify(b.store.snapshot(chat)).includes(privateText));
  const conflict = await canvasOperations(client, {...args,operations:[{op:'fonts'}]});
  assert.equal(conflict.isError,true);
  const exportArgs = { callId: randomUUID(), description: 'Retain check image', operations: [{ op: 'export', nodeId: '1:3' }] };
  const checkImage = await canvasOperations(client, exportArgs);
  assert.equal(checkImage.isError, undefined);
  await fs.writeFile(path.join(chat.cwd, 'final.png'), Buffer.from(png, 'base64'));
  const imageArgs = { name: 'publish_image', arguments: { path: 'final.png' } };
  const finalImage = await client.callTool(imageArgs);
  assert.equal(finalImage.isError, undefined);
  await client.callTool(imageArgs);
  const images = chat.events.filter(event => event.kind === 'image').map(event => event.data);
  assert.deepEqual(images.map(({ source, name, canvasCallId }) => [source, name, canvasCallId]), [
    ['canvas', 'Figma-1-3.png', exportArgs.callId], ['published', 'final.png', undefined],
  ]);
  assert.equal(images[0].id, images[1].id);

  const replaceArgs = { callId:randomUUID(), description:'Replace one registered image fill', operations:[{
    op:'replace_image_fill', nodeId:'1:3', assetId:'0'.repeat(64), fillIndex:1, _imageBase64:'injected',
  }] };
  const missingAsset = await canvasOperations(client, replaceArgs);
  assert.equal(missingAsset.isError,true);
  assert.match(missingAsset.content[0].text,/未找到图片/);
  assert.equal(peer.calls().length,2);
  replaceArgs.operations[0].assetId = images[1].id;
  const replaced = await canvasOperations(client, replaceArgs);
  assert.equal(replaced.isError,undefined);
  assert.equal(peer.calls().length,3);
  const replacement = chat.events.find(e=>e.kind==='canvas_started'&&e.data.callId===replaceArgs.callId);
  assert.equal(replacement.data.writes,true);

  const exportFillArgs = { callId:randomUUID(), description:'Read original image', operations:[{
    op:'export_image_fill', nodeId:'1:3', fillIndex:1,
  }] };
  const source = await canvasOperations(client, exportFillArgs);
  assert.equal(source.isError,undefined);
  const {asset}=JSON.parse(source.content[0].text).results[0];
  assert.equal(asset.name,'Figma-1:3-fill-1.jpeg');
  assert.equal(asset.mimeType,'image/jpeg');
  assert.deepEqual(await fs.readFile(asset.path),jpeg);
  const exported = chat.events.find(e=>e.kind==='canvas_started'&&e.data.callId===exportFillArgs.callId);
  assert.equal(exported.data.writes,false);
  assert.equal(peer.calls().length,4);

  const noEdit={callId:randomUUID(),description:'empty property update',operations:[{op:'set',nodeId:'1:3',props:{}}]};
  assert.equal((await canvasOperations(client, noEdit)).isError,undefined);
  assert.equal(chat.events.find(e=>e.kind==='canvas_started'&&e.data.callId===noEdit.callId).data.writes,false);
  const lost={callId:randomUUID(),description:'dropped write',operations:[{op:'create',type:'FRAME',deliverable:true}]};
  const interrupted=await canvasOperations(client, lost);
  assert.equal(interrupted.isError,true);
  const matching=chat.events.filter(e=>e.data.callId===lost.callId);
  assert.deepEqual(matching.map(e=>e.kind),['canvas_started','canvas_finished']);
  assert.equal(matching[0].data.writes,true);
  assert.equal(matching[1].data.state,'unknown');
  const lostRetry=await canvasOperations(client, lost);
  assert.equal(lostRetry.isError,true);
  assert.equal(peer.calls().length,6);
  await fake.finish(chat);
  const persisted=JSON.parse(await fs.readFile(b.store.file(chat.id),'utf8'));
  assert.ok(!JSON.stringify(persisted).includes(privateText));
  assert.equal(Object.values(persisted.toolReceipts).length,2,'only the edit and the lost write survive');
  const read=persisted.events.find(e=>e.kind==='canvas_finished'&&e.data.callId===args.callId);
  assert.deepEqual(read.data.result,{fileKey:selection.fileKey,pageId:selection.pageId});
  assert.equal(read.data.state,'done');
  assert.equal((await canvasContext(client)).isError,true);
  assert.equal((await fetch(config.url,{method:'POST',headers:{Authorization:'Bearer '+config.token,'X-Vizzie-Request-Id':input.requestId}})).status,401);
});

test('mixed canvas batches replay full reads only in the live turn and retain indexed write evidence',async t=>{
  const { chat, fake, b, client, peer, close } = await canvasTurn(t);
  const args={callId:randomUUID(),description:'Check and create a card',operations:[
    {op:'inspect',nodeId:'page',children:true},
    {op:'fonts'},
    {op:'create',type:'FRAME',props:{name:'Card',width:325},deliverable:true},
    {op:'export_image_fill',nodeId:'1:4',fillIndex:0},
  ]};
  const first = canvasOperations(client, args);
  await until(()=>peer.calls().length===1);
  const [{operationKey,digest,callId,binding}]=peer.calls();
  const {fileKey,pageId,requestId}=binding;
  const text='Private inspection'.repeat(300);
  const card={id:'1:3',name:'Card',width:320,height:100,x:10,y:20};
  const source={nodeId:'1:4',fillIndex:0}, jpeg=Buffer.from([255,216,255,217]);
  const result={fileKey,pageId,results:[
    {id:pageId,children:[{id:'1:4',characters:text}]},{fonts:[{family:'Example',style:'Regular'}]},
    card,{...source,image:{base64:jpeg.toString('base64')}}],
    deliverables:[{fileKey,nodeId:card.id,name:card.name}],verified:[card],requiresReadback:true,
    unverified:[{index:2,field:'width',reason:'mismatch'}]};
  peer.send({type:'canvas_result',operationKey,digest,callId,chatId:chat.id,requestId,result});
  const answer=await first;
  const {asset}=toolValue(answer).results[3];
  assert.deepEqual(await fs.readFile(asset.path),jpeg);
  assert.deepEqual(toolValue(answer),{...result,results:[...result.results.slice(0,3),{...source,asset}]});
  // Even after its dispatch deadline, a live retry returns the complete original reply.
  chat.toolReceipts[operationKey].expiresAt=1;
  assert.deepEqual(await canvasOperations(client, args), answer);
  assert.equal(peer.calls().length,1);
  const compact={...result,results:[{id:pageId},{},{id:card.id},{...source,asset:{id:asset.id}}],
    verified:[{id:card.id,x:card.x,y:card.y}]};
  assert.deepEqual(chat.events.find(e=>e.kind==='canvas_finished').data.result,compact);
  assert.ok(!JSON.stringify(b.store.snapshot(chat)).includes(text));
  assert.ok(!(await fs.readFile(b.store.file(chat.id),'utf8')).includes(text));
  await fake.finish(chat);
  await close();

  const store=new DoubaoStore(path.dirname(b.store.root),'1234');
  const restored=store.get(chat.id), receipt=restored.toolReceipts[operationKey];
  assert.equal(receipt.operationCount,4);
  assert.deepEqual(receipt.result,compact);
  assert.deepEqual(doubaoReplies(restored.events,restored.state),doubaoReplies(chat.events,chat.state));
  // Bypass the service's revoked route to exercise the broker's own replay check.
  const broker=createCanvasBroker({store,userId:'1234',turns:new Map([[chat.id,{requestId}]]),turnActive:()=>true,alias:()=>''});
  await assert.rejects(broker.execute(restored,binding,args,callId,{},()=>assert.fail('second write')),/已有写入回执/);
});

test('reconnection checks unresolved writes only on the original target, without replaying the tool',async t=>{
  const bridge = await canvasTurn(t, { receiptLookup: null });
  const { b, id, input, chat, fake, request, client, peer: original } = bridge;
  const writeArgs={callId:randomUUID(),description:'Lost write',operations:[
    {op:'create',type:'FRAME',deliverable:true},{op:'inspect',nodeId:'page'},
  ]};
  const readArgs={callId:randomUUID(),description:'Lost read',operations:[{op:'inspect',nodeId:'page'}]};
  const write = canvasOperations(client, writeArgs);
  const read = canvasOperations(client, readArgs);
  await until(()=>original.calls().length===2);
  const batch=original.calls().find(message=>message.callId===writeArgs.callId);
  const bystander=await canvasPeer(t,bridge,selection);
  assert.equal(bystander.lookups().length,0,'live writes must not be queried');
  await bystander.target({...selection,pageId:'9:0'});
  await original.close();
  assert.equal((await write).isError,true);
  assert.equal((await read).isError,true);
  assert.equal(chat.toolReceipts[batch.operationKey].state,'unknown');
  assert.equal(bystander.lookups().length,0);

  const otherChat=await createChat(request);
  const peer=await canvasPeer(t,bridge,{...selection,fileKey:'other-file'});
  peer.send({type:'chat_view',chatId:otherChat.id});
  await peer.target({...selection,pageId:'9:0'});
  await peer.target(selection,null); // An older panel can still register its write protocol.
  assert.equal(peer.lookups().length,0);
  await peer.target(selection);
  assert.equal(peer.lookups().length,1);
  const lookup=peer.lookups()[0];
  assert.deepEqual(lookup,{
    type:'canvas_receipt_lookup',lookupId:lookup.lookupId,tenantId:'1234',operationKey:batch.operationKey,
    chatId:id,requestId:input.requestId,callId:batch.callId,digest:batch.digest,fileKey:selection.fileKey,pageId:selection.pageId,
  });
  const result={...lookup,type:'canvas_receipt_result',state:'done',result:{
    fileKey:selection.fileKey,pageId:selection.pageId,completedOperations:2,
    deliverables:[
      {fileKey:selection.fileKey,nodeId:'1:23',name:'Card\n'+ 'x'.repeat(500),image:{base64:'not-a-deliverable'}},
      {fileKey:'other-file',nodeId:'1:29',name:'Foreign'},
      {fileKey:selection.fileKey,nodeId:'https://example.test',name:'Invalid'},
    ],
    results:[{characters:'unrelated inspection',image:{base64:'raw-image'}}],
  }};
  bystander.send(result);
  await bystander.flush();
  for(const [key,value] of Object.entries({
    tenantId:'foreign',chatId:otherChat.id,requestId:randomUUID(),callId:randomUUID(),operationKey:'different',digest:'f'.repeat(64),
    fileKey:'other-file',pageId:'9:0',lookupId:randomUUID(),
  }))peer.send({...result,[key]:value});
  await peer.target(selection); // Selection changes on the same page do not repeat the request.
  assert.equal(peer.lookups().length,1);
  assert.equal(chat.toolReceipts[batch.operationKey].state,'unknown');
  peer.send(result);
  await peer.flush();
  assert.equal(chat.toolReceipts[batch.operationKey].state,'done');
  assert.equal(chat.state,'running');
  assert.equal((await canvasOperations(client, writeArgs)).isError, true);
  assert.equal(chat.toolReceipts[batch.operationKey].state,'done');
  assert.equal(peer.calls().length,0);
  peer.send(result);
  await peer.target({...selection,pageId:'9:0'});
  await peer.target(selection);
  assert.equal(peer.lookups().length,1);
  assert.deepEqual(chat.events.filter(e=>e.kind==='canvas_finished'&&e.data.state==='done').map(e=>[e.requestId,e.data]),[[
    input.requestId,{callId:batch.callId,state:'done',reconciled:true,result:{
      fileKey:selection.fileKey,pageId:selection.pageId,deliverables:[{fileKey:selection.fileKey,nodeId:'1:23',name:'Card '+'x'.repeat(295)}],
    }},
  ]]);
  assert.equal(b.store.get(otherChat.id).events.length,0);
  await fake.finish(chat);
  assert.equal(fake.prompts.length,1);
  assert.equal(await fs.stat(turnConfig(b,id,input.requestId)).catch(error=>error.code),'ENOENT');
});

for(const inFlight of [false,true])test(`late canvas success requests one fresh receipt ${inFlight?'behind an in-flight lookup':'after unavailable'}`,async t=>{
  const bridge = await canvasTurn(t);
  const { b, id, input, chat, fake, client, peer: original } = bridge;
  const args={callId:randomUUID(),description:'Late write',operations:[{op:'create',type:'FRAME',deliverable:true}]};
  const write = canvasOperations(client, args);
  await until(()=>original.calls().length===1);
  const {operationKey,callId,digest}=original.calls()[0];
  const receipt=chat.toolReceipts[operationKey];
  const result={fileKey:selection.fileKey,pageId:selection.pageId,deliverables:[{fileKey:selection.fileKey,nodeId:'1:23',name:'From storage'}]};
  const late={type:'canvas_result',operationKey,callId,digest,chatId:id,requestId:input.requestId,result:{...result,deliverables:[]}};
  const peer=await canvasPeer(t,bridge,selection);
  peer.send(late);
  await peer.flush();
  assert.equal(receipt.state,'pending','another socket cannot finish a live call');
  assert.equal(peer.lookups().length,0);
  await peer.target({...selection,pageId:'9:0'});
  await original.close();
  assert.equal((await write).isError,true);
  peer.send(late);
  await peer.target(selection,null);
  peer.send(late);
  await peer.flush();
  assert.equal(peer.lookups().length,0,'wrong target and unsupported peer cannot look up a late result');
  await fake.finish(chat);

  await peer.target(selection);
  const [first]=peer.lookups();
  const answer=(lookup,done=false)=>({...lookup,type:'canvas_receipt_result',state:done?'done':'unavailable',
    ...(done?{result:{...result,completedOperations:1}}:{})});
  if(!inFlight)peer.send(answer(first));
  for(const [key,value] of Object.entries({chatId:randomUUID(),requestId:randomUUID(),callId:randomUUID(),
    operationKey:'other-key',digest:'f'.repeat(64),error:'sandbox failed',result:{...result,pageId:'9:0'}})){
    peer.send({...late,[key]:value});
  }
  await peer.flush();
  assert.equal(peer.lookups().length,1,'mismatched messages cannot start a lookup');
  peer.send(late);
  peer.send(late);
  await peer.flush();
  if(inFlight){
    assert.equal(peer.lookups().length,1,'serialize the follow-up behind the first lookup');
    peer.send(answer(first));
    await peer.flush();
  }
  assert.equal(peer.lookups().length,2);
  const [,fresh]=peer.lookups();
  assert.notEqual(fresh.lookupId,first.lookupId);
  assert.deepEqual({...fresh,lookupId:first.lookupId},first);
  peer.send(answer(first,true));
  await peer.flush();
  assert.equal(receipt.state,'unknown','neither the late success nor the stale proof can confirm the write');

  let proofPeer=peer,proofLookup=fresh;
  if(inFlight){
    peer.send(late);
    peer.send(answer(fresh));
    await peer.flush();
    assert.equal(peer.lookups().length,2,'duplicates cannot keep retrying an unavailable receipt');
    proofPeer=await canvasPeer(t,bridge,selection);
    [proofLookup]=proofPeer.lookups();
  }
  proofPeer.send(answer(proofLookup,true));
  proofPeer.send(answer(proofLookup,true));
  proofPeer.send(late);
  await proofPeer.flush();
  const saved=new DoubaoStore(path.dirname(b.store.root),'1234').get(id);
  assert.equal(saved.toolReceipts[operationKey].state,'done');
  assert.deepEqual(saved.events.filter(e=>e.kind==='canvas_finished'&&e.data.state==='done').map(e=>e.data),
    [{callId,state:'done',reconciled:true,result}]);
  assert.equal((await canvasOperations(client, args)).isError, true);
  assert.equal(chat.state,'done');
  assert.equal(await fs.stat(turnConfig(b,id,input.requestId)).catch(error=>error.code),'ENOENT');
  assert.deepEqual([original.calls().length,peer.calls().length,proofPeer.calls().length],[1,0,0]);
});

test('restart recovers only journaled pending writes and rejects incomplete or stale receipt proofs',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'vd-receipts-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=new DoubaoStore(path.join(root,'chats'),'1234');
  const older=randomUUID(),latest=randomUUID();
  const chat=store.create();
  const binding={...selection,chatId:chat.id,requestId:older};
  chat.state='running';chat.requestId=latest;
  chat.requests={[older]:{state:'done'},[latest]:{state:'running'}};
  chat.toolReceipts={};
  function persisted(state,{writes=true,started=true,tenantId='1234',operationCount}={}){
    const callId=randomUUID(),digest='a'.repeat(64),operationKey=`${tenantId}/${chat.id}/${older}/${callId}`;
    chat.toolReceipts[operationKey]={state,digest,requestId:older,expiresAt:1,operationCount};
    if(started)store.event(chat,'canvas_started',{callId,binding,writes},older);
    return callId;
  }
  const recover=persisted('pending',{operationCount:2});
  const unavailable=persisted('unknown'); // Existing history does not have an operation count.
  persisted('pending',{writes:false});
  persisted('pending',{started:false});
  persisted('pending',{tenantId:'other-tenant'});
  persisted('done');
  persisted('failed');
  store.save(chat);
  const other=await fixture(t,{root,identity:'other-tenant'});
  const otherPeer=await canvasPeer(t,other,selection);
  assert.equal(otherPeer.lookups().length,0);
  const restart=await fixture(t,{root});
  const saved=restart.b.store.get(chat.id);
  assert.equal(saved.state,'interrupted');
  const peer=await canvasPeer(t,restart,selection);
  let cursor = 0;
  async function answerVisit(answer){
    const seen=new Set();
    for(let count=0;count<2;count++){
      await until(() => peer.lookups().length > cursor);
      const lookup = peer.lookups()[cursor++];
      assert.notEqual(lookup.lookupId, answers.get(lookup.callId));
      seen.add(lookup.callId);
      answers.set(lookup.callId,lookup.lookupId);
      const result={fileKey:selection.fileKey,pageId:selection.pageId,completedOperations:2,deliverables:[]};
      peer.send({...lookup,type:'canvas_receipt_result',...answer(lookup,result)});
      await peer.flush();
    }
    assert.deepEqual(seen,new Set([recover,unavailable]));
  }
  const answers=new Map();
  await answerVisit((lookup,result)=>lookup.callId===unavailable?{state:'unavailable'}:{state:'done',result:{...result,completedOperations:1}});
  assert.equal(saved.events.filter(e=>e.kind==='canvas_finished').length,0);
  assert.equal(peer.lookups().length,2);
  await peer.target(selection);
  assert.equal(peer.lookups().length,2);
  await peer.target({...selection,pageId:'9:0'});
  await peer.target(selection);
  await answerVisit((lookup,result)=>lookup.callId===unavailable?{state:'done',result:{...result,pageId:'9:0'}}:{state:'done',result});
  assert.equal(peer.lookups().length,4);
  const events=await(await restart.request(`/chats/${chat.id}/events`)).json();
  const done=events.events.filter(e=>e.kind==='canvas_finished');
  assert.equal(done.length,1);
  assert.deepEqual([done[0].requestId,done[0].data.callId,done[0].data.state],[older,recover,'done']);
  assert.equal(saved.toolReceipts[`1234/${chat.id}/${older}/${unavailable}`].state,'unknown');
  assert.equal(events.state,'interrupted');
  assert.equal(saved.requestId,latest);
  assert.equal(restart.fake.prompts.length,0);
  assert.equal(peer.calls().length,0);

  await restart.close();
  const again=await fixture(t,{root});
  const reconnected=await canvasPeer(t,again,selection);
  assert.deepEqual(reconnected.lookups().map(message=>message.callId),[unavailable]);
  assert.equal(again.b.store.get(chat.id).events.filter(e=>e.kind==='canvas_finished').length,1);
});

async function postMcp(config,method,params){
  const response=await fetch(config.url,{
    method:'POST',
    headers:{
      Authorization:'Bearer '+config.token,'X-Vizzie-Request-Id':config.requestId,
      'Content-Type':'application/json',Accept:'application/json, text/event-stream',
    },
    body:JSON.stringify({jsonrpc:'2.0',id:10,method,params}),
  });
  assert.equal(response.status,200);
  return (await response.json()).result;
}

function canvasTimings(bridge) {
  return readFileSync(path.join(bridge.store.root,'canvas-timing.ndjson'),'utf8').trim().split('\n').map(JSON.parse);
}

test('HTTP and stdio share the canvas catalog, with distinct receipt ownership and panel-gated pagination', async t => {
  const bridge = await runningTurn(t);
  const { b, chat, input, fake } = bridge;
  const native = await nativeClient(t, fake, chat.id);
  const config=JSON.parse(await fs.readFile(turnConfig(b,chat.id,input.requestId),'utf8'));
  const http=await postMcp(config,'initialize',{
    protocolVersion:'2025-03-26',capabilities:{},clientInfo:{name:'vd-transport-test',version:'1'},
  });
  assert.equal(native.getInstructions(),http.instructions);
  const {tools}=await native.listTools();
  const direct=(await postMcp(config,'tools/list',{})).tools;
  assert.deepEqual(tools.map(t=>t.name),['figma_operations','figma_context','publish_image','publish_file','local_runtime']);
  assert.deepEqual(direct.slice(1),tools.slice(1));
  const [op]=tools;
  assert.equal(direct[0].name,op.name);
  assert.equal(direct[0].description,op.description);
  assert.deepEqual(op.inputSchema.required,['operations','description']);
  assert.deepEqual(direct[0].inputSchema.required,['operations','description','callId']);
  assert.equal(op.annotations.idempotentHint,false);
  const {operations}=op.inputSchema.properties;
  assert.deepEqual(direct[0].inputSchema.properties.operations,operations);
  const fields=operations.items.properties;
  for (const name of ['create','set','component_from_node','text_edit','text_ranges','export_image_fill','image','replace_image_fill']) {
    assert.ok(fields.op.enum.includes(name));
  }
  for (const name of ['type','name','width','height','fill','assetId','path','values','parentId','as','targetName','overwrite']) {
    assert.ok(fields[name],name);
  }
  assert.equal(new RegExp(fields.fill.pattern).test('#00ee00'),true);
  assert.deepEqual(fields.fillIndex,{type:'integer',minimum:0});
  assert.deepEqual(fields.fontName.required,['family','style']);
  assert.deepEqual(fields.deliverable.anyOf.map(option=>option.type),['boolean','string']);
  assert.equal(fields.offset.minimum, 0);
  assert.ok(fields.fields.items.enum.includes('counterAxisSizingMode'));

  // A tool can be advertised before the original panel supports paged reads.
  const peer = await canvasPeer(t, bridge, selection);
  const call = operations => canvasOperations(native, {description:'Check capability',operations});
  assert.equal(toolValue(await canvasContext(native)).pagedReads, false);
  for (const read of [{op:'find',offset:0}, {op:'inspect',fields:['primaryAxisSizingMode']}]) {
    const blocked = await call([{op:'create',type:'FRAME'}, read]);
    assert.match(blocked.content[0].text, /整批未发送/);
  }
  assert.equal(peer.calls().length, 0);
  await peer.target({...selection, pagedReads:1});
  assert.equal(toolValue(await canvasContext(native)).pagedReads, true);
  const read = call([{op:'find',offset:200}]);
  await until(() => peer.calls().length === 1);
  const [message] = peer.calls();
  assert.equal(message.operations[0].offset, 200);
  peer.reply(message, [{total:200,next:null,nodes:[]}]);
  assert.deepEqual(toolValue(await read).results, [{total:200,next:null,nodes:[]}]);
});

test('canvas batch identities distinguish STDIO delivery, separate tool calls, and compatibility clients',async t=>{
  const bridge = await runningTurn(t);
  const { b, fake, request, input, chat } = bridge;
  const config=JSON.parse(await fs.readFile(turnConfig(b,chat.id,input.requestId),'utf8'));
  const peer=await canvasPeer(t,bridge,selection,null);
  let release;
  peer.socket.on('message',data=>{
    const message=JSON.parse(data.toString());
    if(message.type==='revoke_request')peer.send({type:'request_revoked',revokeId:message.revokeId});
    if(message.type!=='canvas_call')return;
    const index=peer.calls().length-1;
    const finish=()=>peer.reply(message,[{nodeId:'result-'+index}]);
    if(message.operations[0].op==='create')return peer.close();
    if(message.operations[0].nodeId==='wait')release=finish;
    else finish();
  });

  const registration=fake.registrations.at(-1).mcpServers[0];
  const wire=await nativeWire(t,registration);
  const args={description:'Inspect page',operations:[{op:'inspect',nodeId:'page'}]};
  const injected=randomUUID();
  const initial=await wire.call(10,args,{[CANVAS_CALL_ID_META]:injected});
  assert.equal(initial.isError,undefined);
  assert.equal(peer.calls().length,1);
  const first=peer.calls()[0].callId;
  assert.match(first,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(first,injected);
  assert.ok(peer.calls()[0].operationKey.endsWith('/'+input.requestId+'/'+first));
  assert.deepEqual(await wire.call(10,args),initial);
  assert.equal(peer.calls().length,1);
  const conflict=await wire.call(10,{...args,operations:[{op:'fonts'}]});
  assert.equal(conflict.isError,true);
  assert.match(conflict.content[0].text,/已绑定其他操作/);
  assert.equal(peer.calls().length,1);

  const other=await nativeWire(t,registration);
  await Promise.all([wire.call('10',args),wire.call(11,args),other.call(10,args)]);
  assert.equal(peer.calls().length,4);
  assert.equal(new Set(peer.calls().map(batch=>batch.callId)).size,4);

  const waiting={...args,operations:[{op:'inspect',nodeId:'wait'}]};
  await wire.sendCall('pending',waiting);
  await until(()=>Boolean(release));
  await wire.sendCall('pending',waiting);
  const pending=(await wire.receive('pending')).result;
  assert.equal(pending.isError,true);
  assert.match(pending.content[0].text,/尚未确认/);
  assert.equal(peer.calls().length,5);
  release();
  const completed=(await wire.receive('pending')).result;
  assert.equal(completed.isError,undefined);
  assert.deepEqual(await wire.call('pending',waiting),completed);
  assert.equal(peer.calls().length,5);

  const direct=(args,meta)=>postMcp(config,'tools/call',{
    name:'figma_operations',arguments:args,...(meta?{_meta:meta}:{}),
  });
  const unbound=await Promise.all([direct(args),direct(args)]);
  assert.ok(unbound.every(result=>result.isError&&/缺少画布桥接调用标识/.test(result.content[0].text)));
  assert.equal(peer.calls().length,5);
  const legacy={...args,callId:randomUUID()};
  const legacyResult=await direct(legacy);
  assert.deepEqual(await direct(legacy),legacyResult);
  assert.equal(peer.calls().length,6);
  assert.equal(peer.calls().at(-1).callId,legacy.callId);
  const invalid=await direct(args,{[CANVAS_CALL_ID_META]:null});
  assert.equal(invalid.isError,true);
  const disagreement=await direct(legacy,{[CANVAS_CALL_ID_META]:randomUUID()});
  assert.match(disagreement.content[0].text,/ID 冲突/);
  assert.equal(peer.calls().length,6);

  const unknown={...args,operations:[{op:'create',type:'FRAME'}]};
  const finish=nativeOperation(fake.prompts[0],unknown);
  assert.equal((await wire.call('unknown',unknown)).isError,true);
  finish();
  const unknownId=peer.calls().at(-1).callId;
  assert.equal(chat.toolReceipts[peer.calls().at(-1).operationKey].state,'unknown');
  const replay=await wire.call('unknown',unknown);
  assert.match(replay.content[0].text,/尚未确认/);
  assert.equal(peer.calls().length,7);
  assert.ok(chat.events.some(event=>event.kind==='canvas_finished'&&event.data.callId===unknownId));

  await request(`/chats/${chat.id}/cancel`,{requestId:input.requestId});
  await until(()=>chat.state==='cancelled');
  assert.equal((await wire.call(10,args)).isError,true);
  assert.equal(peer.calls().length,7);
  assert.ok(!chat.events.some(event => event.kind==='mcp'));
  const observed = canvasTimings(b).filter(row=>row.stage==='mcp' && row.tool==='figma_operations');
  assert.ok(observed.length && observed.every(row=>!('arguments' in row) && !('_meta' in row)));
});

test('a long stream reconnects from a compact snapshot, finishes and continues the same session once', async t => {
  const { chat, fake, request, route, input, submit } = await runningTurn(t);
  const original = chat.sessionId;
  const emit = () => emitNative(fake.prompts[0].process, original, historyText('same', '绿色方块'));
  const start = chat.seq;
  for (let i = 0; i < 40001; i++) emit();
  const replay = await (await request(route + '/events?after=' + (start + 50))).json();
  assert.ok(replay.reset);
  assert.equal(replay.seq, start + 40001);
  assert.deepEqual(replyBodies(replay), [['绿色方块'.repeat(40001)]]);
  assert.equal((await request(route + '/turn', body())).status, 409);
  await fake.finish(chat);
  assert.equal((await request(route + '/turn', input)).status, 200);
  await submit();
  assert.equal(fake.prompts[1].id, original);
  assert.equal(fake.registrations.at(-1).method, 'load');
});

test('turn validation preserves the page, rejects incomplete selections and marks long text excerpts',()=>{
  assert.equal(validateTurn(body()).pageId,'1:2');
  assert.throws(()=>validateTurn({...body(),selection:{...selection,fileKey:''}}));
  assert.throws(()=>validateTurn({...body(),prompt:'x'.repeat(32001)}),/32,000/);
  assert.throws(()=>validateTurn({...body(),selection:{...selection,total:101,nodes:[]}}),/最多可选 100/);
  assert.throws(()=>validateTurn({...body(),selection:{...selection,total:1,nodes:[]}}),/未能读取完整选区/);
  assert.throws(()=>validateTurn({...body(),selection:{...selection,nodes:Array.from({length:101},(_,i)=>({id:String(i)}))}}),/最多可选 100/);
  const result=validateTurn({...body(),selection:{...selection,total:1,nodes:[{id:'4:1',text:'x'.repeat(12001)}]}});assert.equal(result.nodes[0].text.length,12000);assert.equal(result.nodes[0].textTruncated,true);
});

test('malformed and oversized unpaired websocket frames cannot stop the bridge or another chat',async t=>{
  const bridge = await runningTurn(t);
  const { b, request, chat, fake, url } = bridge;
  const { messages } = await canvasPeer(t,bridge);
  async function sendBadFrame(frame){await new Promise((resolve,reject)=>{
    const socket=net.connect({host:'127.0.0.1',port:b.server.address().port});let upgraded=false;const timer=setTimeout(()=>{socket.destroy();reject(Error('Bad peer was not closed'));},3000);
    socket.on('error',()=>{});socket.on('close',()=>{clearTimeout(timer);resolve();});
    socket.on('connect',()=>socket.write(`GET /events HTTP/1.1\r\nHost: 127.0.0.1:${b.server.address().port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\nOrigin: null\r\n\r\n`));
    socket.on('data',bytes=>{if(!upgraded){assert.match(bytes.toString(),/101 Switching Protocols/);upgraded=true;socket.write(frame);}});
  });}
  await sendBadFrame(Buffer.from([0x81,0x00]));
  const oversized=Buffer.alloc(14);oversized[0]=0x81;oversized[1]=0xff;oversized.writeBigUInt64BE(BigInt(13*1024*1024),2);await sendBadFrame(oversized);
  assert.equal((await(await fetch(url+'/health')).json()).connected,true);assert.equal(chat.state,'running');
  fake.emit('notification',{method:'session/update',params:{sessionId:chat.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'survived'}}}});await until(()=>messages.some(m=>m.event?.data?.content?.text==='survived'));
  await request(`/chats/${chat.id}/cancel`,{requestId:chat.requestId});await until(()=>chat.state==='cancelled');
});

test('native account verification rejects changed accounts and keeps probe diagnostics local', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-'));
  const accountFile = path.join(root, 'account');
  const checks = path.join(root, 'checks');
  const windows = process.platform === 'win32';
  const binary = path.join(root, windows ? 'doubao.cmd' : 'doubao');
  const launcher = windows ? path.join(root, 'node_modules', '@bytedance', 'doubao-cli', 'scripts', 'run.cjs') : binary;
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(launcher, `#!/usr/bin/env node
    if (process.argv[2] !== 'auth' || process.argv[3] !== 'status') process.exit(1);
    require('node:fs').appendFileSync(${JSON.stringify(checks)}, '.');
    const value = require('node:fs').readFileSync(${JSON.stringify(accountFile)}, 'utf8');
    if (/^\\d+$/.test(value)) process.stdout.write('User ID: ' + value);
    else {
      process.stderr.write(value);
      process.exitCode = 1;
    }
  `, { mode: 0o755 });
  await fs.writeFile(accountFile, '1234');
  const diagnostic = 'private-account-probe-fixture';
  const inspected = [], pending = Promise.withResolvers();
  let lookups = 0;
  const bridge = await fixture(t, { binary, identity: undefined, discoverSkills: async (user,_commands,_root,selection) => {
    inspected.push(user);
    if (inspected.length === 2) await pending.promise;
    if (selection && ++lookups === 2) await fs.writeFile(accountFile, diagnostic);
    return [{ name: 'previous-account-fixture', key: 'enterprise:e2', sourceType: 'enterprise', file:'/fixture/SKILL.md', available: true, verified: true }];
  } });
  const { request, fake } = bridge;
  assert.equal((await (await request('/capabilities')).json()).skills.length, 1);
  const paired = await canvasPeer(t, bridge);
  const late = request('/capabilities');
  await until(() => inspected.length===2);
  await fs.writeFile(accountFile, '5678');
  const {socket,messages} = await panelSocket(t, bridge);
  assert.deepEqual(messages[0],{type:'account_issue',issue:'account_changed'});
  await until(() => socket.readyState===WebSocket.CLOSED);
  assert.equal(paired.messages.at(-1).issue,'account_changed');
  pending.resolve();
  const outdated = await late;
  assert.equal(outdated.status,409);
  assert.equal((await outdated.json()).skills,undefined);
  for (const requestArgs of [['/capabilities'], ['/refresh', {}], ['/CHATS/' + bridge.b.store.create().id]]) {
    const changed = await request(...requestArgs);
    assert.equal(changed.status, 409);
    const result = await changed.json();
    assert.equal(result.issue, 'account_changed');
    assert.match(result.error, /账号已切换/);
    assert.equal(result.skills, undefined);
  }

  const safeMessage = '暂时无法确认豆包账号。';
  const assertRedacted = value => {
    assert.ok(!value.includes(diagnostic), 'native stderr must stay private');
    assert.ok(!value.includes('vd-account-'), 'native binary path must stay private');
  };
  await fs.writeFile(accountFile, diagnostic);
  for (const requestArgs of [['/capabilities', undefined], ['/refresh', {}]]) {
    const response = await request(...requestArgs);
    assert.equal(response.status,409);
    const result = await response.text();
    assertRedacted(result);
    assert.equal(JSON.parse(result).issue,'account_unavailable');
    assert.equal(JSON.parse(result).accountScope,undefined);
  }

  for (const body of [undefined,{}]) {
    const blocked = await request('/chats',body);
    assert.equal(blocked.status,409);
    const response = await blocked.text();
    assertRedacted(response);
    assert.equal(JSON.parse(response).issue,'account_unavailable');
  }
  assert.deepEqual(inspected, ['1234', '1234']);
  await fs.writeFile(accountFile, '1234');
  const recovered = await request('/refresh', {});
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).skills.length, 1);
  assert.deepEqual(inspected, ['1234', '1234', '1234']);

  // The account can also become unavailable between submission and dispatch.
  const peer = await canvasPeer(t, bridge);
  const {id} = await createChat(request);
  const route = '/chats/'+id;
  // Drop the panel after upload, while the account check still precedes acceptance.
  bridge.b.server.once('request', (req,res) => req.once('end', () => res.destroy()));
  await assert.rejects(request(route+'/turn',body()));
  assert.equal((await (await request(route)).json()).seq,0,'an abandoned send must not start later');
  await fs.writeFile(checks,'');
  const input = {...body(),skill:'previous-account-fixture',expectedSkillAccount:skillAccountScope('1234'),expectedSkillKey:'enterprise:e2'};
  assert.equal((await request(route+'/turn',input)).status,202);
  await until(() => peer.messages.some(message => message.type==='account_issue'));
  assert.equal(await fs.readFile(checks,'utf8'),'..','verify at admission and after registration, without a duplicate check');
  assertRedacted(JSON.stringify(peer.messages));
  assert.equal((await request(route+'/events')).status,409);
  await fs.writeFile(accountFile,'1234');
  assert.equal((await request('/capabilities')).status,200);
  const history = await (await request(route+'/events')).text();
  assertRedacted(history);
  assert.ok(history.includes(safeMessage));
  assert.equal(fake.prompts.length,0);
  assert.deepEqual(paired.messages.map(message => message.type), ['ready','account_issue'],
    'a socket bound before the account switch must not regain the event stream');
});

test('new conversations prefer always_allow with native fallback while existing modes remain local', async t => {
  const native = new FakeACP();
  let supported = ['ask_always', 'ask_risky', 'always_allow'];
  native.configOptions = () => [{
    id: '_permissions', currentValue: 'ask_always',
    options: supported.map(value => ({value})),
  }];
  const {b, request} = await fixture(t, {fake: native});
  const create = () => createChat(request);
  async function turn(chat, expected, selected) {
    const count = native.prompts.length;
    const route = '/chats/' + chat.id;
    const input = body();
    if (selected) input.permissionMode = selected;
    assert.equal((await request(route + '/turn', input)).status, 202);
    await until(() => native.prompts.length === count + 1);
    const saved = await (await request(route)).json();
    assert.equal(saved.permissionMode, expected);
    assert.equal(native.config.get(saved.sessionId)._permissions, expected);
    await native.finish(b.store.get(chat.id));
  }
  const first = await create();
  assert.equal(first.permissionMode, 'always_allow');
  assert.equal((await (await request('/chats/' + first.id)).json()).permissionMode, 'always_allow');
  await turn(first, 'always_allow');
  await turn(first, 'ask_always', 'ask_always');
  await turn(first, 'ask_always');
  await turn(first, 'ask_risky', 'ask_risky');
  await turn(first, 'ask_risky');
  assert.equal((await create()).permissionMode, 'always_allow');
  const legacy = b.store.create('ask_always');
  await turn(legacy, 'ask_always');
  await turn(b.store.create(), 'ask_always'); // Older local records can lack both mode and native ID.
  supported = ['ask_always', 'ask_risky'];
  await request('/refresh', {});
  const limited = await create();
  assert.equal(limited.permissionMode, 'ask_always');
  await turn(limited, 'ask_always');
  await turn(limited, 'ask_always', 'always_allow');
});

test('reply file downloads are authorized by completed native text and the chat workspace', async t => {
  const { b, request, url } = await fixture(t);
  const chat = b.store.get((await createChat(request)).id);
  const peer = b.store.get((await createChat(request)).id);
  chat.cwd = path.join(b.store.root, 'workspaces', chat.id);
  peer.cwd = path.join(b.store.root, 'workspaces', peer.id);
  await fs.mkdir(chat.cwd, { recursive: true });
  await fs.mkdir(peer.cwd, { recursive: true });

  const report = path.join(chat.cwd, '检查记录.md');
  const otherReport = path.join(peer.cwd, 'other.md');
  const credential = path.join(chat.cwd, 'credentials.json');
  const hiddenDir = path.join(chat.cwd, '.vizzie-mcp');
  const protectedFile = path.join(hiddenDir, 'session.json');
  const symlink = path.join(chat.cwd, 'linked.md');
  const symlinkDir = path.join(chat.cwd, 'linked-dir');
  const hardlink = path.join(chat.cwd, 'copied.md');
  const oversized = path.join(chat.cwd, 'oversized.md');
  const missing = path.join(chat.cwd, 'missing.md');
  const unreferenced = path.join(chat.cwd, 'just-a-name.md');

  await fs.mkdir(hiddenDir);
  await fs.writeFile(report, 'Canvas review and notes\n');
  await fs.writeFile(otherReport, 'Other conversation');
  await fs.writeFile(credential, 'Mock sensitive data');
  await fs.writeFile(protectedFile, 'Mock session data');
  await fs.writeFile(unreferenced, 'An existing file mentioned only by name');
  await fs.symlink(otherReport, symlink);
  await fs.symlink(peer.cwd, symlinkDir, 'dir');
  const outside = path.join(b.store.root, 'external.md');
  await fs.writeFile(outside, 'Outside the workspace');
  await fs.link(outside, hardlink);
  const handle = await fs.open(oversized, 'w');
  await handle.truncate(64 * 1024 * 1024 + 1);
  await handle.close();

  const add = (kind, data, requestId) => b.store.event(chat, kind, data, requestId);
  const reply = (requestId, messageId, text) => add('native', {
    sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, messageId,
  }, requestId);
  const declare = (requestId, file) => reply(requestId, randomUUID(), path.basename(file) + '\n\nPath: ' + file);
  const first = randomUUID();
  const second = randomUUID();
  const route = `/chats/${chat.id}/files`;

  add('user', { text: 'Report the result' }, first);
  for (const file of [report, otherReport, credential, protectedFile, symlink, path.join(symlinkDir, 'other.md'), oversized, missing]) declare(first, file);
  reply(first, randomUUID(), path.basename(unreferenced));
  assert.deepEqual(await (await request(route)).json(), {});
  add('finished', { state: 'done' }, first);

  add('user', { text: 'Path: ' + unreferenced }, second);
  declare(second, hardlink);
  reply(second, randomUUID(), 'different.md\n\nPath: ' + unreferenced);
  add('finished', { state: 'done' }, second);

  assert.equal((await fetch(url + route)).status, 401);
  const listing = await (await request(route)).json();
  assert.deepEqual(Object.keys(listing), [first]);
  const [entry] = listing[first];
  assert.deepEqual(Object.keys(entry).sort(), ['bytes', 'id', 'name', 'reference']);
  assert.equal(entry.name, path.basename(report));
  assert.equal(listing[first].length, 1);
  assert.ok(!JSON.stringify(listing).includes(chat.cwd));

  const download = await request(`${route}/${first}/${entry.id}`);
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-disposition'), 'attachment');
  assert.equal(await download.text(), 'Canvas review and notes\n');
  assert.equal((await request(`${route}/${second}/${entry.id}`)).status, 404);
  assert.equal((await request(`/chats/${peer.id}/files/${first}/${entry.id}`)).status, 404);
  assert.equal((await request(`${route}?path=${encodeURIComponent(otherReport)}`)).status, 200);
  assert.equal((await (await request(`${route}?path=${encodeURIComponent(otherReport)}`)).json())[first].length, 1);

  await fs.writeFile(report, 'A newer version is available but the prior id is stale');
  assert.equal((await request(`${route}/${first}/${entry.id}`)).status, 404);
  const refreshed = await (await request(route)).json();
  assert.notEqual(refreshed[first][0].id, entry.id);

  chat.cwd = path.join(b.store.root, 'workspace');
  await fs.mkdir(chat.cwd, { recursive: true });
  const legacyShared = path.join(chat.cwd, 'shared.md');
  await fs.writeFile(legacyShared, 'Shared legacy directory');
  const third = randomUUID();
  add('user', { text: 'Report from this turn' }, third);
  declare(third, legacyShared);
  add('finished', { state: 'done' }, third);
  assert.deepEqual(await (await request(route)).json(), {});
});

test('native downloads survive same-name edits, removal and a restart without crossing turns', async t => {
  const { chat, submit, fake, request, root, close } = await chatFixture(t);
  const route = `/chats/${chat.id}/files`;
  const readListing = async () => (await request(route)).json();

  async function deliver(content) {
    const input = body();
    await submit(input);
    assert.equal(chat.state, 'running');
    const file = path.join(chat.cwd, 'report.csv');
    await fs.writeFile(file, content);
    fake.emit('notification', { method: 'session/update', params: {
      sessionId: chat.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text: 'report.csv\n\nPath: ' + file },
      },
    } });
    await fake.finish(chat);
    return input.requestId;
  }

  const first = await deliver('First version');
  const [entry] = (await readListing())[first];
  assert.equal(await (await request(`${route}/${first}/${entry.id}`)).text(), 'First version');

  const second = await deliver('Second version');
  const after = await readListing();
  assert.deepEqual(after[first], [entry]);
  const peer = await createChat(request);
  assert.equal((await request(`/chats/${peer.id}/files/${first}/${entry.id}`)).status, 404);
  assert.equal((await request(`/chats/${chat.id}/assets/${chat.replyFiles[first][0].digest}`)).ok, false);
  assert.notEqual(after[second][0].id, entry.id);
  assert.equal(await (await request(`${route}/${first}/${entry.id}`)).text(), 'First version');
  assert.equal((await request(`${route}/${second}/${entry.id}`)).status, 404);
  assert.equal(await (await request(`${route}/${second}/${after[second][0].id}`)).text(), 'Second version');
  const raw = await (await request(`/chats/${chat.id}`)).json();
  assert.equal(raw.replyFiles, undefined);

  const third = await deliver('Second version');
  assert.equal(Object.keys(chat.assets).length, 2);
  const versions = await readListing();
  assert.equal(versions[third][0].name, 'report.csv');
  const saved = chat.replyFiles;
  // Histories predating file fingerprints can claim only the latest matching path.
  delete chat.replyFiles;
  const legacy = await readListing();
  assert.deepEqual(Object.keys(legacy), [third]);
  assert.equal((await request(`${route}/${first}/${entry.id}`)).status, 404);
  chat.replyFiles = saved;

  await fs.unlink(path.join(chat.cwd, 'report.csv'));
  await close();
  const restarted = await fixture(t,{root});
  assert.deepEqual(await (await restarted.request(route)).json(), versions);
  for (const [turn, [file]] of Object.entries(versions)) {
    const bytes = await restarted.request(`${route}/${turn}/${file.id}`);
    assert.equal(await bytes.text(), turn === first ? 'First version' : 'Second version');
  }
});

test('publish_file validates and lists the finished artifact without requiring a path in the reply', async t => {
  const { request, fake, chat, route, input } = await runningTurn(t);
  const {cwd}=chat;
  const file=path.join(cwd,'deliverable.bin');
  const bytes=Buffer.from([0,1,2,255]);
  await fs.writeFile(file,bytes);
  await fs.writeFile(path.join(cwd,'credentials.json'),'private fixture');
  const mcp=await nativeClient(t,fake,chat.id);
  const publish=path=>mcp.callTool({name:'publish_file',arguments:{path}});
  assert.equal((await publish('../outside.bin')).isError,true);
  assert.equal((await publish('credentials.json')).isError,true);
  const published = await publish(file);
  assert.equal(published.isError, undefined);
  assert.deepEqual(JSON.parse(published.content[0].text), { name: 'deliverable.bin', path: file });
  assert.equal((await publish('deliverable.bin')).isError,undefined);
  assert.equal(chat.events.filter(event => event.kind === 'file').length, 1);
  await fs.writeFile(file,Buffer.from([4,3,2,1]));
  assert.deepEqual(await(await request(route+'/files')).json(),{});
  await fake.finish(chat);
  const files=await(await request(route+'/files')).json();
  assert.deepEqual(files[input.requestId].map(({name,bytes})=>({name,bytes})),[{name:'deliverable.bin',bytes:4}]);
  const download=route+'/files/'+input.requestId+'/'+files[input.requestId][0].id;
  assert.deepEqual(Buffer.from(await(await request(download)).arrayBuffer()),bytes);
  await fs.unlink(file);
  assert.deepEqual(Buffer.from(await(await request(download)).arrayBuffer()),bytes);
});

test('bridge shutdown waits for a completed ACP turn to finish recording its result',async t=>{
  let completeTurnClose;
  const { chat: saved, fake, close } = await runningTurn(t);
  const client = fake.prompts[0].process;
  const closeTurn = client.close;
  client.close = () => new Promise(resolve => { completeTurnClose = () => resolve(closeTurn()); });
  fake.pending.get(saved.sessionId)({stopReason:'end_turn'});
  await until(()=>Boolean(completeTurnClose));
  assert.equal(saved.state,'finishing');
  let closed=false;
  const closing=close().then(()=>{closed=true;});
  try {
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(closed,false);
  } finally {
    completeTurnClose();
  }
  await closing;
  assert.equal(saved.state,'done');
  assert.equal(saved.events.at(-1).kind,'finished');
});

test('only a paired panel can read the update state and it cannot set versions or launch helpers',async t=>{
  const {request,url,b} = await fixture(t);
  assert.equal((await fetch(url+'/connector-update')).status,401);
  const status = await (await request('/connector-update')).json();
  assert.equal(status.updateProtocol,3);
  assert.equal(status.phase,'idle');
  assert.equal(status.required,false);
  assert.equal(typeof status.installed.version,'string');
  assert.equal((await request('/connector-update',{version:'1.2.3'})).status,405);
  for (const route of ['/connector-release','/connector-update/open','/connector-update/preference','/setup/panel/start']) {
    assert.equal((await request(route,{})).status,404);
  }
  assert.equal(b.store.list().length,0);
});

test('native export chunks deliver a large PDF through MCP and authenticated downloads without binary tool results', async t => {
  const { url, fake, request, chat, input, peer, client } = await canvasTurn(t);
  const result=canvasOperations(client, {description:'Export PDF',operations:[{op:'export',nodeId:'1:3',format:'PDF'}]});
  await until(()=>peer.calls().length===1);
  const call=peer.calls()[0];
  const data=Buffer.alloc(9*1024*1024+9,65);data.write('%PDF-1.7\n');
  const base={type:'canvas_export_chunk',operationKey:call.operationKey,digest:call.digest,chatId:chat.id,requestId:input.requestId,callId:call.callId,index:0,nodeId:'1:3',format:'PDF',total:data.length};
  peer.send({...base,key:call.operationKey+'/0/0',offset:0,chatId:randomUUID(),data:data.subarray(0,EXPORT_CHUNK_BYTES).toString('base64')});
  await until(()=>peer.messages.some(m=>m.type==='canvas_export_ack'));
  assert.match(peer.messages.find(m=>m.type==='canvas_export_ack').error,/绑定/);
  let asset;
  for(let offset=0;offset<data.length;offset+=EXPORT_CHUNK_BYTES){
    const key=call.operationKey+'/0/'+offset;
    const before=peer.messages.length;
    peer.send({...base,key,offset,data:data.subarray(offset,offset+EXPORT_CHUNK_BYTES).toString('base64')});
    await until(()=>peer.messages.slice(before).some(m=>m.type==='canvas_export_ack'&&m.key===key));
    const ack=peer.messages.slice(before).find(m=>m.type==='canvas_export_ack'&&m.key===key);
    assert.equal(ack.error,undefined);asset=ack.asset||asset;
  }
  peer.send({type:'canvas_result',operationKey:call.operationKey,digest:call.digest,chatId:chat.id,requestId:input.requestId,callId:call.callId,
    result:{fileKey:selection.fileKey,pageId:selection.pageId,results:[{nodeId:'1:3',asset:{path:'/untrusted/path'}}],deliverables:[]}});
  const output=await result;
  assert.equal(output.isError,undefined);
  assert.ok(output.content[0].text.length<1500);
  assert.deepEqual(JSON.parse(output.content[0].text).results[0].asset,asset);
  assert.equal(chat.events.filter(e=>e.kind==='export').length,1);
  assert.equal((await fetch(url+`/chats/${chat.id}/assets/${asset.id}`)).status,401);
  const download=await request(`/chats/${chat.id}/assets/${asset.id}`);
  assert.equal(download.headers.get('content-type'),'application/pdf');
  assert.equal(download.headers.get('content-disposition'),'attachment');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),data);
  assert.deepEqual(await fs.readFile(asset.path),data);

  // The harness can combine/rename outputs and publish a >8 MB local artifact through the existing tool.
  const combined=path.join(chat.cwd,'combined.pdf');await fs.copyFile(asset.path,combined);
  assert.equal((await client.callTool({name:'publish_file',arguments:{path:combined}})).isError,undefined);
  await fake.finish(chat);
  const files=await(await request(`/chats/${chat.id}/files`)).json();
  const file=files[input.requestId][0];assert.equal(file.bytes,data.length);
  assert.deepEqual(Buffer.from(await(await request(`/chats/${chat.id}/files/${input.requestId}/${file.id}`)).arrayBuffer()),data);
});

test('disconnect discards an incomplete export and a false success cannot claim a missing file',async t=>{
  const { chat, input, peer, client } = await canvasTurn(t);
  const args={name:'figma_operations',arguments:{description:'Export SVG',operations:[{op:'export',nodeId:'1:3',format:'SVG'}]}};
  const bad=client.callTool(args);await until(()=>peer.calls().length===1);
  const first=peer.calls()[0];
  const reply={type:'canvas_result',operationKey:first.operationKey,digest:first.digest,chatId:chat.id,requestId:input.requestId,
    callId:first.callId,result:{fileKey:selection.fileKey,pageId:selection.pageId,results:[{nodeId:'1:3',asset:{path:'/fake.svg'}}]}};
  for(const callId of [undefined,randomUUID()]){
    peer.send({...reply,callId});
    await peer.flush();
    assert.deepEqual(chat.events.filter(e=>e.data.callId===first.callId).map(e=>e.kind),['canvas_started']);
  }
  peer.send(reply);
  assert.match((await bad).content[0].text,/未收到完整导出文件/);
  const interrupted=client.callTool(args);await until(()=>peer.calls().length===2);
  const call=peer.calls()[1],data=Buffer.alloc(EXPORT_CHUNK_BYTES,32);data.write('<svg xmlns="http://www.w3.org/2000/svg">');
  peer.send({type:'canvas_export_chunk',key:call.operationKey+'/0/0',operationKey:call.operationKey,digest:call.digest,chatId:chat.id,
    requestId:input.requestId,callId:call.callId,index:0,offset:0,total:EXPORT_CHUNK_BYTES+1,nodeId:'1:3',format:'SVG',data:data.toString('base64')});
  await until(()=>peer.messages.some(m=>m.type==='canvas_export_ack'));
  await peer.close();assert.equal((await interrupted).isError,true);
  const folder=path.join(chat.cwd,'assets');
  for(let i=0;i<100&&(await fs.readdir(folder)).length;i++)await new Promise(r=>setTimeout(r,5));
  assert.deepEqual(await fs.readdir(folder),[]);
  assert.equal(chat.events.some(e=>e.kind==='export'),false);
});

test('skill-only and attachment-only turns work without effort options', async t => {
  const { b, fake, request } = await fixture(t, {
    models: [{ id: 'sol', name: 'Model', efforts: [] }],
    discoverSkills: async () => [
      { name: 'check', key: 'enterprise:e1', sourceType: 'enterprise', file: '/skills/check/SKILL.md', available: true, verified: true },
    ],
  });
  assert.throws(() => validateTurn({ ...body(), prompt: ' ', attachments: [] }), /请先输入/);
  for (const [input, title, state] of [
    [{ skill: 'check', expectedSkillAccount: skillAccountScope('1234'), expectedSkillKey: 'enterprise:e1' }, '/check', 'done'],
    [{ attachments: [{ name: 'brief.txt', data: 'YQ==', mimeType: 'text/plain' }] }, 'brief.txt', 'done'],
    [{ skill: 'pending', expectedSkillAccount: skillAccountScope('1234'), expectedSkillKey: 'enterprise:pending' }, '/pending', 'failed'],
  ]) {
    const { id } = await createChat(request);
    const route = '/chats/' + id + '/turn';
    const turn = { ...body(), prompt: '', effort: '', ...input };
    assert.equal((await request(route, turn)).status, 202);
    const chat = b.store.get(id);
    assert.equal(chat.title, title);
    if (state === 'done') {
      await until(() => fake.pending.has(chat.sessionId));
      assert.deepEqual(fake.config.get(chat.sessionId), { model: 'sol' });
      await fake.finish(chat);
    } else await until(() => chat.state === state);
  }
  assert.ok(fake.prompts[0].text.includes('/skills/check/SKILL.md'));
  assert.equal(fake.prompts[1].text, '');
  assert.deepEqual(promptResources(fake.prompts[0]),[]);
  assert.equal(fake.prompts[1].blocks[0].name, 'brief.txt');
});

test('renaming a chat persists its title without changing its event cursor', async t => {
  const { request, chat, fake } = await runningTurn(t);
  await fake.finish(chat);
  const { seq, updatedAt } = chat;
  const route = '/chats/' + chat.id + '/rename';
  assert.equal((await request(route, { title: '  ' })).status, 400);
  assert.equal((await request(route, { title: 'a'.repeat(41) })).status, 400);
  assert.equal((await request(route, { title: '  新的方案  ' })).status, 200);
  const row = (await (await request('/chats')).json()).find(item => item.id === chat.id);
  assert.equal(row.title, '新的方案');
  assert.equal(row.renamed, true);
  assert.equal(row.seq, seq);
  assert.equal(row.updatedAt, updatedAt);
});

test('installer approval survives a restart until the original 24 hour deadline and cannot be reissued',async t=>{
  const first = await fixture(t);
  const setup = createSetup();
  const challenge = createHash('sha256').update(setup.verifier).digest('hex');
  const grant = {challenge,expiresAt:setup.expiresAt};
  const approve = (bridge,data=grant,headers) => bridge.request('/setup/approve',data,headers);
  const claim = (bridge,verifier) => bridge.request('/setup/claim',{}, {Authorization:'Setup '+verifier});
  assert.equal((await approve(first,grant,{Authorization:''})).status,401);
  assert.equal((await approve(first,grant,{Origin:'null'})).status,403);
  assert.equal((await approve(first,{challenge})).status,400);
  assert.equal((await approve(first,{...grant,expiresAt:Date.now()+90000000})).status,400);
  assert.equal((await claim(first,setup.verifier)).status,202);
  assert.equal((await approve(first)).status,200);
  await first.close();
  let now = grant.expiresAt-3600000;
  t.mock.method(Date,'now',()=>now);
  const next = await fixture(t,{root:first.root});
  assert.equal((await approve(next)).status,200);
  assert.equal((await approve(next,{...grant,expiresAt:now+86400000})).status,400);
  assert.equal((await claim(next,challenge)).status,202);
  const responses = await Promise.all([claim(next,setup.verifier),claim(next,setup.verifier)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,202]);
  assert.deepEqual(await responses.find(r=>r.status===202).json(),{pending:false});
  const token = await fs.readFile(path.join(first.root,'pairing-token'),'utf8');
  assert.deepEqual(await responses.find(r=>r.status===200).json(),{token});
  await next.close();
  const last = await fixture(t,{root:first.root});
  assert.equal((await approve(last)).status,400);
  assert.equal(await claimSetup(last.url,setup),null);
  const other = createSetup();
  const otherGrant = {challenge:createHash('sha256').update(other.verifier).digest('hex'),expiresAt:other.expiresAt};
  assert.equal((await approve(last,otherGrant)).status,200);
  now = other.expiresAt;
  assert.equal((await claim(last,other.verifier)).status,202);
  assert.equal((await approve(last,otherGrant)).status,400);
  assert.equal((await last.request('/chats',undefined,{Authorization:'Bearer '+token})).status,200);
  const records = await fs.readFile(path.join(first.root,'setup-approvals.json'),'utf8');
  assert.ok(!records.includes(token) && !records.includes(other.verifier));
});

test('a selected skill is sent at the selected position without a hidden skill attachment', async t => {
  const { submit, fake, chat } = await chatFixture(t, {
    discoverSkills: async () => [
      { name: 'check', key: 'enterprise:e1', sourceType: 'enterprise', file: '/skills/check/SKILL.md', available: true, verified: true },
    ],
  });
  const input = { ...body(), prompt: 'Inspect the page', skillOffset: 8, skill: 'check', expectedSkillAccount: skillAccountScope('1234'), expectedSkillKey: 'enterprise:e1' };
  const prompt = await submit(input);
  assert.ok(prompt.text.startsWith('Inspect ') && prompt.text.includes('/skills/check/SKILL.md') && prompt.text.endsWith('the page'));
  assert.deepEqual(promptResources(prompt), []);
  await fake.finish(chat);
});

for (const failure of ['skill removed','ACP disconnected']) test('no dispatch during final lookup: '+failure, async t => {
  const skill={name:'check',key:'enterprise:e1',file:'/skills/check/SKILL.md',available:true,verified:true};
  let discoveries = 0;
  const {fake,request,route,chat} = await chatFixture(t, {discoverSkills:async () => {
    if (++discoveries === 2) {
      if (failure === 'skill removed') return [];
      fake.registrations.at(-1).process.emit('disconnect');
    }
    return [skill];
  }});
  const input = {...body(),skill:skill.name,expectedSkillAccount:skillAccountScope('1234'),expectedSkillKey:skill.key};
  assert.equal((await request(route+'/turn',input)).status,202);
  await until(() => chat.state==='failed' || fake.prompts.length);
  assert.equal(fake.prompts.length,0);
  assert.equal(chat.sessionId,undefined);
  assert.deepEqual(chat.events.map(e=>e.kind),['user','finished']);
  assert.match(chat.events.at(-1).data.error,/不可用|刷新|断开/);
});

test('ordinary maintenance waits for the last panel and a fresh 30 seconds after a follow-up',async t=>{
  let now = Date.now();
  t.mock.method(Date,'now',()=>now);
  const bridge = await fixture(t);
  const {request,b,fake} = bridge;
  const owner = randomUUID();
  const lease = () => request('/maintenance',{owner,update:true});
  const peer = await canvasPeer(t,bridge);
  now += 60000;
  assert.equal((await lease()).status,409);
  await peer.close();
  now += 29999;
  assert.equal((await lease()).status,409);
  const chat = b.store.create();
  await request('/chats/'+chat.id+'/turn',body());
  await until(()=>chat.state==='running');
  now += 60000;
  assert.equal((await lease()).status,409);
  await fake.finish(chat);
  now += 29999;
  assert.equal((await lease()).status,409);
  now++;
  const granted = await (await lease()).json();
  assert.equal(granted.idleChecked,true);
  assert.equal((await request('/chats/'+chat.id+'/turn',body())).status,503);
  await request('/maintenance',{owner,instanceId:granted.instanceId,active:false});
});

test('invalid input batches are rejected before accepting a turn or charging chat storage', async t => {
  const { b, fake, request } = await fixture(t);
  const chat = b.store.create();
  const route = '/chats/' + chat.id + '/turn';
  const input = body();
  const file = { name: 'one.txt', data: 'YQ==' };
  const large = { name: 'large.bin', data: Buffer.alloc(8 * 1024 * 1024).toString('base64') };
  for (const [attachments, reason] of [
    [[file, { data: '' }], /附件/],
    [[file, { data: 'Y===Z' }], /附件/],
    [[file, { data: 'YQ==', mimeType: 'image/png' }], /PNG/],
    [[{ ...large, data: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64') }], /8 MB/],
    [[large, large, file], /16 MB/],
  ]) {
    const response = await request(route, { ...input, attachments });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, reason);
  }
  chat.assets = { prior: { bytes: 256 * 1024 * 1024 - 1 } };
  const over = await request(route, { ...input, attachments: [file, { data: 'Yg==' }] });
  assert.equal(over.status, 400);
  assert.match((await over.json()).error, /256 MB/);
  assert.deepEqual(Object.keys(chat.assets), ['prior']);
  assert.equal(chat.state, 'idle');
  assert.equal(chat.events.length, 0);
  assert.deepEqual(chat.requests, {});
  assert.equal(fake.prompts.length, 0);
  const corrected = { ...input, attachments: [file, { ...file, name: 'two.txt' }] };
  assert.equal((await request(route, corrected)).status, 202);
  await until(() => fake.prompts.length === 1);
  assert.equal(Object.keys(chat.assets).length, 2);
  assert.deepEqual(promptResources(fake.prompts[0]).map(block => block.name), ['one.txt', 'two.txt']);
  assert.equal((await request(route, corrected)).status, 200);
});

test('16 MiB of attachments take priority over previews without losing layer metadata', async t => {
  const { b, fake, request } = await fixture(t);
  const chat = b.store.create();
  const nodes = [1, 2, 3].map(i => ({ id: '2:' + i, type: 'FRAME', name: 'Layer ' + i,
    previewDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=' }));
  const attachments = [1, 2].map(i => ({ name: i + '.bin', data: Buffer.alloc(8 * 1024 * 1024, i).toString('base64') }));
  const response = await request('/chats/' + chat.id + '/turn', { ...body(), selection: { ...selection, nodes }, attachments });
  assert.equal(response.status, 202);
  await until(() => fake.prompts.length === 1);
  assert.equal(promptResources(fake.prompts[0]).length, 2);
  assert.equal(Object.keys(chat.assets).length, 2);
  const mcp = await nativeClient(t, fake, chat.id);
  assert.deepEqual(toolValue(await canvasContext(mcp)).nodes, nodes.map(({ previewDataUrl, ...node }) => node));
});

async function completeCanvasCall(peer, pending) {
  await until(() => peer.calls().length === 1);
  peer.reply(peer.calls()[0]);
  const result = await pending;
  assert.equal(result.isError, undefined);
  return result;
}

const inspectPage=client=>canvasOperations(client, {
  description:'Inspect original page',operations:[{op:'inspect',nodeId:'page'}],
});
const liveState = async client => toolValue(await canvasContext(client)).liveCanvas;

test('parallel MCP turns use only the originating panel for off-page execution',async t=>{
  const bridge=await fixture(t,{canvasReconnectMs:40}), {b,request,fake}=bridge;
  const panelId='b'.repeat(32), second={...selection,pageId:'1:5'};
  const unrelated=await canvasPeer(t,bridge,{...second,panelId:'a'.repeat(32)});
  const original=await canvasPeer(t,bridge,{...selection,panelId});
  const clients=[];
  for(const page of [selection,second]) {
    await original.target({...page,panelId});
    const chat=b.store.create();
    await request('/chats/'+chat.id+'/turn',{...body(),selection:page,panelId});
    await until(()=>fake.prompts.length===clients.length+1);
    clients.push(await nativeClient(t,fake,chat.id));
  }
  assert.deepEqual(await Promise.all(clients.map(liveState)),['ready','ready']);
  const both=Promise.all(clients.map(inspectPage));
  await until(()=>original.calls().length===2);
  assert.equal(unrelated.calls().length,0);
  for(const call of original.calls().reverse()){
    assert.equal(call.pinned,true);
    original.reply(call);
  }
  assert.deepEqual((await both).map(r=>JSON.parse(r.content[0].text).pageId),[selection.pageId,second.pageId]);
  await original.close();
  assert.equal(await liveState(clients[0]),'wrong_page');
  assert.match((await inspectPage(clients[0])).content[0].text,/原页面.*未发送/);
  assert.equal(unrelated.calls().length,0);
  await unrelated.target({...selection,panelId,fileKey:'unrelated-file'});
  assert.equal(await liveState(clients[0]),'wrong_file');
  assert.match((await inspectPage(clients[0])).content[0].text,/其他文件/);
  assert.equal(unrelated.calls().length,0);
});

test('reconnect recovers an unsent read and cancelling a waiting write never dispatches it',async t=>{
  const bridge = await runningTurn(t);
  const { request, fake, chat, route } = bridge;
  const client=await nativeClient(t,fake,chat.id);
  const arrived=()=>canvasTimings(bridge.b).filter(row=>row.stage==='route').length;
  const read=inspectPage(client);
  await until(()=>arrived()===1);
  const peer=await canvasPeer(t,bridge,selection);
  await completeCanvasCall(peer, read);
  await peer.target({...selection,pageId:'1:5'});
  const write = canvasOperations(client, createFrame);
  await until(()=>arrived()===2);
  await request(route+'/cancel',{requestId:chat.requestId});
  assert.equal((await write).isError,true);
  await peer.target(selection);
  assert.equal(peer.calls().length,1);
  assert.equal(chat.events.filter(e=>e.kind==='canvas_started').length,1);
});

test('a completed outer call cannot start a late write, even with a new call of the same name',async t=>{
  const { b, fake, chat, prompt, peer, client } = await canvasTurn(t);
  const name='mcp__acp_123__figma_operations';
  toolEvent(prompt,'first','in_progress','正在使用'+name+'创建绿色矩形');
  toolEvent(prompt,'first','completed','已使用'+name+'创建绿色矩形');
  const last = doubaoReplies(chat.events, chat.state).at(-1);
  assert.equal(last.steps.at(-1).status,'unknown');
  assert.equal(last.steps.at(-1).text,'操作 Figma 画布');
  toolEvent(prompt,'second','in_progress',name);
  prompt.process.emit('request',{method:'session/request_permission',id:123,params:{sessionId:prompt.id,
    toolCall:{title:'vizzie-figma / figma_operations',rawInput:createFrame},options:[]}});
  assert.equal(fake.responses.at(-1).result.outcome.outcome,'cancelled');
  const result=await canvasOperations(client, createFrame);
  assert.match(result.content[0].text,/已失效/);
  assert.equal(peer.calls().length,0);
  assert.equal(chat.events.some(e=>e.kind==='permission'),false);
  assert.equal((await fs.readdir(path.join(b.store.root,'mcp'))).some(n=>n.startsWith('bash-')),false);
});
test('heartbeat clears a half-open panel without timing out a responding panel',async t=>{
  const bridge=await fixture(t,{heartbeatMs:50});
  const {socket:idle}=await panelSocket(t,bridge,{autoPong:false});
  const closed=once(idle,'close');
  const healthy=await canvasPeer(t,bridge,selection);
  await until(()=>idle.readyState===WebSocket.CLOSED);
  await closed;
  await healthy.flush();
});

test('messages on a different page are unmodified, and detached requests cannot write',async t=>{
  const { submit, fake, chat } = await runningTurn(t);
  await fake.finish(chat);
  const next={...body(),prompt:'继续，放在画布里面',selection:{...selection,fileName:'Design file',pageId:'1:4',detached:true}};
  await submit(next);
  assert.equal(fake.prompts[1].text,next.prompt);
  assert.deepEqual(promptResources(fake.prompts[1]),[]);
  const client=await nativeClient(t,fake,chat.id);
  const target = toolValue(await canvasContext(client));
  assert.equal(target.pageId,'1:4');
  assert.equal(target.fileName,'Design file');
  assert.equal(target.readOnly,true);
  const blocked=await canvasOperations(client, {description:'Add sample',operations:[{op:'create',type:'FRAME'}]});
  assert.equal(blocked.isError,true);
  assert.match(blocked.content[0].text,/不能修改/);
  assert.equal(chat.events.some(e=>e.kind==='permission'||e.kind==='canvas_started'),false);
});

test('empty and invalid drafts stay out of history until a first message is accepted',async t=>{
  const {request}=await fixture(t);
  const draft=await createChat(request);
  const get=async path=>(await request(path)).json();
  const list=async ()=>(await get('/chats')).map(row=>row.id);
  assert.deepEqual(await list(),[]);
  const journal='/chats/'+draft.id;
  const route=journal+'/turn';
  assert.ok((await request(route,{...body(),prompt:''})).status>=400);
  assert.deepEqual(await list(),[]);
  assert.equal((await get(journal)).requests,undefined);
  const input=body();
  assert.equal((await request(route,input)).status,202);
  const accepted=await get(journal+'?requestId='+input.requestId);
  assert.deepEqual(accepted.requests,{[input.requestId]:{state:accepted.state}});
  assert.equal((await get(journal)).requests,undefined);
  assert.deepEqual(await list(),[draft.id]);
});

test('a failed first snapshot frees the turn and a failed index cannot uncommit an accepted input',async t=>{
  const {b,chat,route,request,fake}=await chatFixture(t);
  const draft=body();
  const temp=path.join(b.store.dir,chat.id+'.json.tmp');
  await fs.mkdir(temp);
  const refused=await request(route+'/turn',draft);
  assert.equal(refused.status,507);
  assert.ok(!(await refused.text()).includes(b.store.root));
  assert.equal(chat.state,'idle');
  assert.deepEqual(chat.requests,{});
  assert.deepEqual(chat.events,[]);
  assert.deepEqual(await (await request('/chats')).json(),[]);
  assert.equal(fake.prompts.length,0);
  await fs.rmdir(temp);
  const unavailable=b.store.indexFile+'.tmp';
  await fs.mkdir(unavailable);
  assert.equal((await request(route+'/turn',draft)).status,202);
  await until(()=>fake.prompts.length===1);
  assert.equal((await request(route+'/turn',draft)).status,200);
  assert.equal(fake.prompts.length,1);
  assert.equal((await request(route+'/cancel',{requestId:draft.requestId})).status,202);
  await until(()=>chat.state==='cancelled');
  await fs.rmdir(unavailable);
  assert.equal(chat.events.filter(e=>e.kind==='user').length,1);
});

test('a lost first submission can be distinguished from a damaged or retired chat after restart',async t=>{
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'vd-lost-draft-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const first=await fixture(t,{root,prewarm:true});
  const panel=await canvasPeer(t, first);
  panel.send({type:'chat_view',chatId:''});
  await panel.flush();
  const {id}=await createChat(first.request);
  const {dir,root:accountRoot}=first.b.store;
  assert.ok((await fs.stat(path.join(accountRoot,'workspaces',id))).isDirectory());
  const damaged=randomUUID(),legacy=randomUUID(),retired=randomUUID(),workspace=randomUUID();
  await first.close();
  // Reproduce process loss after idle registration without a graceful close.
  const abandoned = prepareWorkspace(first.b.store);
  await fs.writeFile(path.join(dir,damaged+'.json'),'{');
  await fs.writeFile(path.join(accountRoot,legacy+'.json'),'{');
  await fs.writeFile(path.join(dir,retired+'.retired'),'');
  await fs.mkdir(path.join(accountRoot,'workspaces',workspace),{recursive:true});
  const second = await fixture(t,{root});
  assert.ok(second.b.store.missing(abandoned.id));
  await second.close();
  const custom = prepareWorkspace(second.b.store);
  const file = path.join(custom.cwd,'AGENTS.md');
  await fs.writeFile(file,'User notes');
  const {request,fake}=await fixture(t,{root});
  assert.equal(await fs.readFile(file,'utf8'),'User notes');
  for (const suffix of ['', '/events?after=0']) {
    const lost=await request('/chats/'+id+suffix);
    assert.equal(lost.status,404);
    assert.equal((await lost.json()).issue,'chat_missing');
    for(const prior of [damaged,legacy,retired,workspace]) {
      const res=await request('/chats/'+prior+suffix);
      assert.notEqual((await res.json()).issue,'chat_missing');
    }
  }
  assert.deepEqual(await (await request('/chats')).json(),[]);
  assert.equal(fake.prompts.length,0);
});

test('only a touched output is read before editing and a cancelled check cannot dispatch the write',async t=>{
  const bridge = await chatFixture(t);
  const {request,fake,chat,route,submit} = bridge;
  chat.delivery={fileKey:selection.fileKey,pageId:selection.pageId,startSeq:0,items:['one','two'].map((name,i)=>({
    key:name,name,nodeId:'1:'+(i+8),signature:'initial',type:'FRAME',state:'verified'
  }))};
  await submit({...body(),prompt:'继续'});
  const peer=await canvasPeer(t,bridge,selection),client=await nativeClient(t,fake,chat.id);
  const edit=(nodeId,callId)=>canvasOperations(client, {callId,description:'Edit the frame',
    operations:[{op:'set',nodeId,props:{name:'replacement'}}]});
  const respond=async(index,results,expectedCalls=index+1)=>{
    await until(()=>peer.calls().length===expectedCalls);
    peer.reply(peer.calls()[index],results);
  };
  const unrelated=edit('1:99');
  await respond(0,[{id:'1:99',ancestorIds:[]}]);
  assert.equal(peer.calls()[0].operations[0].op,'inspect');
  await respond(1,[{id:'1:99'}]);
  assert.equal(peer.calls()[1].operations[0].op,'set');
  assert.equal((await unrelated).isError,undefined);
  assert.deepEqual(Object.values(chat.canvasProofs).map(item => item.nodeId), ['1:8','1:9']);
  const guarded=edit('1:8');
  await until(()=>peer.calls().length===3);
  assert.equal((await edit('1:8')).isError,true);
  assert.deepEqual(peer.calls()[2].operations,[{op:'check_delivery',nodeId:'1:8'}]);
  await respond(2,[{id:'1:8',type:'FRAME',name:'one',native:true,signature:'initial'}]);
  await respond(3,[{id:'1:8'}]);
  assert.equal(peer.calls()[3].operations[0].op,'set');
  assert.equal((await guarded).isError,undefined);
  // A concurrent read can reserve the same call ID while the write is checking its target.
  const callId=randomUUID();
  let completed;
  const delayed=edit('1:8',callId).then(result=>completed=result);
  await until(()=>peer.calls().length===5);
  const inspect=canvasOperations(client, {callId,description:'Read the frame',
    operations:[{op:'inspect',nodeId:'1:8'}]});
  await respond(5,[{id:'1:8'}]);
  assert.equal((await inspect).isError,undefined);
  await respond(4,[{id:'1:8',type:'FRAME',name:'one',native:true,signature:'initial'}],6);
  await until(()=>completed || peer.calls().length>6);
  assert.equal(peer.calls().length,6,'must not dispatch a colliding write');
  assert.match((await delayed).content[0].text,/已绑定其他操作/);

  const stopped=edit('1:9').catch(()=>null);
  await until(()=>peer.calls().length===7);
  assert.deepEqual(peer.calls()[6].operations,[{op:'check_delivery',nodeId:'1:9'}]);
  await request(route+'/cancel',{requestId:chat.requestId});
  await respond(6,[{id:'1:9',type:'FRAME',name:'two',native:true,signature:'initial'}]);
  await until(()=>peer.messages.some(m=>m.type==='revoke_request'));
  const {revokeId}=peer.messages.find(m=>m.type==='revoke_request');
  peer.send({type:'request_revoked',revokeId,chatId:chat.id,requestId:chat.requestId});
  await stopped;
  await until(()=>chat.state==='cancelled');
  assert.equal(peer.calls().length,7);
});

test('a nested edit respects one decision per change of the enclosing frame',async t=>{
  const bridge = await chatFixture(t);
  const {request,fake,chat,route,submit} = bridge;
  chat.delivery={fileKey:selection.fileKey,pageId:selection.pageId,startSeq:0,items:[
    {key:'one',name:'One',nodeId:'4:21',signature:'v3:original',type:'FRAME',state:'verified'},
  ]};
  const peer=await canvasPeer(t,bridge,selection);
  let cursor=0;
  const respond=async(op,result)=>{
    await until(()=>peer.calls().length===cursor+1);
    const call=peer.calls()[cursor++];
    assert.equal(call.operations[0].op,op);
    // Simulate an older panel that returns ancestry without owner proofs.
    if (op==='inspect') assert.deepEqual(call.operations[0].checkOwners,['4:21']);
    peer.reply(call,[result]);
  };
  for(const allowed of [false,true]){
    await submit({...body(),prompt:'更新标题'});
    const client=await nativeClient(t,fake,chat.id);
    const edit=()=>canvasOperations(client, {description:'Edit a nested title',
      operations:[{op:'set',nodeId:'4:22',props:{characters:'replacement'}}]});
    const ancestry=()=>respond('inspect',{id:'4:22',ancestorIds:['4:31','4:21']});
    const first=edit();
    await ancestry();
    await respond('check_delivery',{id:'4:21',type:'FRAME',native:true,name:'Edited',signature:'manual'});
    await until(()=>chat.state==='waiting_permission');
    const question=chat.events.at(-1).data;
    assert.match(question.tool.title,/Edited.*已有改动/);
    assert.equal(peer.calls().some(call=>call.operations[0].op==='set'),false);
    await request(route+'/permission',{id:question.id,optionId:allowed?'allow_once':'reject_once'});
    if(allowed)await respond('set',{id:'4:22'});
    assert.equal((await first).isError,allowed?undefined:true);
    const second=edit();
    await ancestry();
    await respond('check_delivery',{id:'4:21',type:'FRAME',native:true,name:'Edited',signature:'manual'});
    if(allowed)await respond('set',{id:'4:22'});
    assert.equal((await second).isError,allowed?undefined:true);
    assert.equal(chat.events.filter(e=>e.requestId===chat.requestId && e.kind==='permission').length,1);
    if (allowed) {
      const third = edit();
      await ancestry();
      await respond('check_delivery',{id:'4:21',type:'FRAME',native:true,name:'Edited again',signature:'manual2'});
      await until(()=>chat.state==='waiting_permission' || peer.calls().length > cursor);
      assert.equal(peer.calls().length,cursor,'prior approval cannot cover another change');
      const changed = chat.events.at(-1).data;
      assert.match(changed.tool.title,/Edited again.*已有改动/);
      assert.notEqual(changed.id,question.id);
      await request(route+'/permission',{id:changed.id,optionId:'reject_once'});
      assert.equal((await third).isError,true);
    }
    await fake.finish(chat);
  }
});

test('a missing canvas handoff cancels only that turn before a late permission or write can arrive', async t => {
  const bridge = await clockedTurn(t);
  const { fake, chat, request, submit, prompt } = bridge;
  const requestId = chat.requestId;
  const { token } = JSON.parse(await fs.readFile(turnConfig(bridge.b,chat.id,requestId),'utf8'));
  const cancelled = [];
  const cancel = prompt.process.cancel;
  prompt.process.cancel = id => { cancelled.push(id); cancel(id); };
  toolEvent(prompt,'remote','in_progress','正在使用mcp__acp_abc__figma_operations创建矩形');
  t.mock.timers.tick(7999);
  assert.equal(chat.state,'running');
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  assert.deepEqual(cancelled,[prompt.id]);
  await until(() => chat.events.some(e => e.kind === 'finished'));
  assert.equal(doubaoReplies(chat.events,chat.state).at(-1).status,'timeout');
  assert.equal(fake.prompts.length,1);
  const args = {description:'Add',operations:[{op:'create',type:'FRAME'}]};
  toolEvent(prompt, 'local', 'pending', localOperations, args);
  askPermission(prompt, { toolCallId: 'local', title: localOperations, rawInput: args });
  assert.equal(fake.responses.at(-1).result.outcome.outcome,'cancelled');
  assert.ok(!chat.events.some(e => e.kind==='permission'));
  await submit();
  assert.equal(fake.prompts[1].id,prompt.id);
  assert.notEqual(fake.prompts[1].process,prompt.process);
  const late = await request('/mcp',{method:'tools/call',params:{name:'figma_operations',arguments:args}},
    {Authorization:'Bearer '+token,'X-Vizzie-Request-Id':requestId});
  assert.equal(late.status,401);
  assert.ok(!chat.events.some(e => e.kind==='canvas_started'));
  await fake.finish(chat);
});

test('silent tool handoff is bounded without cutting off real work or permission waits', async t => {
  const bridge = await clockedTurn(t);
  const { fake, chat, prompt, decide } = bridge;
  const outer = 'mcp__acp_1__figma_context';
  const wait = () => { t.mock.timers.tick(90_000); assert.equal(fake.pending.size,1); };
  toolEvent(prompt,'long','in_progress','Render a video');
  wait();
  toolEvent(prompt,'long','completed');
  toolEvent(prompt,'one','in_progress',outer);
  const id = pendingCanvasPermission(bridge, 'two', undefined, localContext);
  wait();
  assert.equal(chat.state, 'waiting_permission');
  assert.equal((await decide(id)).status, 200);
  toolEvent(prompt,'two','in_progress');
  wait();
  toolEvent(prompt,'two','completed');
  wait();
  toolEvent(prompt,'one','completed');
  toolEvent(prompt,'three','in_progress',localContext);
  toolEvent(prompt,'four','in_progress',outer);
  toolEvent(prompt,'three','completed');
  wait();
  toolEvent(prompt,'four','completed');
  toolEvent(prompt,'five','in_progress',outer);
  t.mock.timers.tick(8_000);
  t.mock.timers.reset();
  assert.equal(fake.pending.size,0);
  await until(() => chat.events.some(e => e.kind === 'finished' && e.data.timedOut));
});

test('late or partial canvas announcements do not interrupt an existing local invocation', async t => {
  const { chat, prompt, decide } = await clockedTurn(t);
  const outer = 'mcp__acp_2__figma_context', local = 'vizzie-figma / figma_context';
  toolEvent(prompt,'local','in_progress',local);
  toolEvent(prompt,'local','completed');
  toolEvent(prompt,'late','in_progress',outer);
  t.mock.timers.tick(90_000);
  assert.equal(chat.state,'running');
  toolEvent(prompt,'late','completed');
  toolEvent(prompt,'partial','pending',outer);
  askPermission(prompt, { toolCallId:'accepted', title:local });
  const {id} = chat.events.at(-1).data;
  toolEvent(prompt,'partial','in_progress',outer);
  assert.equal((await decide(id)).status,200);
  t.mock.timers.tick(90_000);
  assert.equal(chat.state,'running');
  toolEvent(prompt,'partial','completed');
  prompt.process.emit('notification',{method:'session/update',params:{sessionId:prompt.id,update:{
    sessionUpdate:'tool_call',toolCallId:'file',kind:'read',title:'读取文件内容',status:'in_progress',
  }}});
  t.mock.timers.tick(90_000);
  assert.equal(chat.state,'running');
  t.mock.timers.reset();
});

test('a missing handoff with a split title cannot report success or accept another prompt during cancellation', async t => {
  const {fake,chat,request,route,prompt} = await clockedTurn(t);
  prompt.process.cancel = () => {};
  toolEvent(prompt,'read','pending','figma_context');
  toolEvent(prompt,'read','in_progress');
  t.mock.timers.tick(8_000);
  assert.equal(chat.state,'cancelling');
  assert.equal((await request(route+'/turn',body())).status,409);
  t.mock.timers.tick(8_000);
  t.mock.timers.reset();
  await until(() => chat.state === 'interrupted');
  assert.equal(doubaoReplies(chat.events,chat.state).at(-1).status,'timeout');
  assert.equal(fake.prompts.length,1);
});

test('a late natural end cannot change a delivery timeout to success', async t => {
  const {fake,chat,prompt} = await clockedTurn(t);
  prompt.process.cancel = id => fake.pending.get(id)({stopReason:'end_turn'});
  toolEvent(prompt,'remote','in_progress','mcp__acp__figma_context');
  t.mock.timers.tick(8_000);
  t.mock.timers.reset();
  await until(() => chat.events.some(e => e.kind === 'finished'));
  assert.notEqual(chat.state,'done');
  assert.equal(doubaoReplies(chat.events,chat.state).at(-1).status,'timeout');
});

test('a running tool has bounded extra silence without extending ordinary inactivity', async t=>{
  const idle = 1_000;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { chat, submit } = await chatFixture(t, { promptIdleTimeoutMs: idle, toolIdleTimeoutMs: 5 * idle });
  for (const complete of [true, false]) {
    const prompt = await submit();
    toolEvent(prompt, 'test', 'in_progress');
    t.mock.timers.tick(2 * idle);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(chat.state,'running');
    if (complete) toolEvent(prompt, 'test', 'completed');
    t.mock.timers.tick(complete ? 2 * idle : 5 * idle);
    await until(()=>chat.state==='failed');
    assert.equal(doubaoReplies(chat.events,chat.state).at(-1).status,'timeout');
  }
});

test('timings distinguish upstream silence from MCP dispatch without recording user data',async t=>{
  const input={...body(),prompt:'private example phrase'};
  const bridge = await runningTurn(t, {}, input), { b, fake, chat, prompt } = bridge;
  for (const status of ['in_progress','completed']) {
    toolEvent(prompt, 'private-handle', status, 'mcp__private__figma_operations ' + input.prompt);
  }
  const client=await nativeClient(t,fake,chat.id),peer=await canvasPeer(t,bridge,selection);
  await completeCanvasCall(peer, inspectPage(client));
  const rows=canvasTimings(b);
  const raw=JSON.stringify(rows);
  assert.deepEqual(rows.map(r=>r.stage),['turn','agent_call','agent_return','target','mcp','route','dispatch','receipt']);
  assert.equal(rows[4].transport,'native');
  assert.equal(rows[6].batch,rows[7].batch);
  assert.equal(rows[0].page,rows[3].page);
  for(const secret of [chat.id,input.requestId,input.prompt,selection.fileKey,selection.pageName,'private-handle'])assert.ok(!raw.includes(secret));
});

test('unrelated reads never unlock an unresolved creation but allow independent work',async t=>{
  const bridge = await canvasTurn(t, { receiptLookup: null });
  const { peer, client } = bridge;
  const create=()=>canvasOperations(client, {description:'New card',operations:[{op:'create',type:'FRAME'}]});
  const write=create();
  await until(()=>peer.calls().length===1);
  await peer.close();
  assert.equal((await write).isError,true);
  const reopened=await canvasPeer(t,bridge,selection,null);
  await liveState(client);
  assert.equal((await create()).isError,true);
  assert.equal(reopened.calls().length,0);
  await completeCanvasCall(reopened, inspectPage(client));
  assert.equal((await create()).isError,true);
  assert.equal(reopened.calls().length,1);
  const repair=canvasOperations(client, {
    description:'An independent design',operations:[{op:'create',type:'FRAME',props:{name:'Another card'}}],
  });
  await until(()=>reopened.calls().length===2);
  reopened.reply(reopened.calls()[1], [{id:'1:3'}]);
  assert.equal((await repair).isError,undefined);
});

test('one simulated hour of current-turn progress keeps the task running',async t=>{
  const { chat, submit, fake } = await chatFixture(t);
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const start=Date.now();
  const { process, id } = await submit();
  for(let i=0;i<60;i++){
    t.mock.timers.tick(60_000);
    emitNative(process, id, historyText('progress', '.'));
    assert.equal(chat.state,'running');
  }
  assert.equal(Date.now()-start,3600000);
  t.mock.timers.reset();
  await fake.finish(chat);
});

const localContext = 'vizzie-figma / figma_context';
const localOperations = 'vizzie-figma / figma_operations';
const createFrame = { description: 'Create', operations: [{ op: 'create', type: 'FRAME' }] };

function askPermission(prompt, toolCall) {
  prompt.process.emit('request', { method: 'session/request_permission', id: 'ask-' + toolCall.toolCallId,
    params: { sessionId: prompt.id, toolCall, options: [{ optionId: 'allow_once' }, { optionId: 'reject_once' }] } });
}

function pendingCanvasPermission({ prompt, chat }, toolCallId, rawInput, title = localOperations) {
  toolEvent(prompt, toolCallId, 'pending', title, rawInput);
  askPermission(prompt, { toolCallId, title, rawInput });
  const permission = chat.events.at(-1);
  assert.equal(permission.kind, 'permission');
  return permission.data.id;
}

for (const title of [localContext, localOperations]) {
  test('cancelling ' + title + ' withdraws its grant and resumes the prompt deadline', async t => {
    const bridge = await clockedTurn(t, { promptIdleTimeoutMs: 1000 });
    const { fake, chat, prompt, decide } = bridge;
    const id = pendingCanvasPermission(bridge, 'A', title === localContext ? undefined : createFrame, title);
    toolEvent(prompt, 'A', 'cancelled');
    assert.equal((await decide(id)).status, 409);
    assert.equal(chat.state, 'running');
    assert.deepEqual(fake.responses.map(r => [r.id,r.result.outcome]), [['ask-A', { outcome:'cancelled' }]]);
    assert.deepEqual(chat.events.filter(e => e.kind === 'permission_resolved').map(e => e.data), [{id,outcome:'cancelled'}]);
    t.mock.timers.tick(1000);
    t.mock.timers.reset();
    await until(() => chat.state === 'failed');
    assert.equal(chat.events.at(-1).data.timedOut, true);
  });
}

test('a second local call cannot claim a late write from a cancelled pending permission',async t=>{
  const bridge = await canvasTurn(t);
  const { peer, client, prompt, decide } = bridge;
  const id = pendingCanvasPermission(bridge, 'A', createFrame);
  toolEvent(prompt, 'A', 'cancelled');
  assert.equal((await decide(id)).status, 409);
  // The transport carries the operations but not the ACP invocation ID.
  let result;
  const late=canvasOperations(client, createFrame).then(r=>{result=r;});
  await until(()=>result || peer.calls().length);
  if(peer.calls().length)peer.reply(peer.calls()[0]);
  await late;
  assert.equal(peer.calls().length,0);
  assert.equal(result.isError,true);
  await completeCanvasCall(peer, inspectPage(client));
});

test('an expired pending write preserves unrelated grants and a retry after a normal rejection',async t=>{
  const bridge=await runningTurn(t);
  const { fake, chat, prompt, decide } = bridge;
  const peer=await canvasPeer(t,bridge,selection);
  const wire=await nativeWire(t,fake.registrations.at(-1).mcpServers[0]);
  const other={...createFrame,operations:[{op:'create',type:'RECTANGLE'}]};
  const first=pendingCanvasPermission(bridge,'first',createFrame);
  const second=pendingCanvasPermission(bridge,'second',other);
  const read=pendingCanvasPermission(bridge,'read',{description:'Inspect',operations:[{op:'inspect',nodeId:'page'}]});
  toolEvent(prompt,'unrelated','pending',localOperations,createFrame);
  toolEvent(prompt,'unrelated','cancelled');
  assert.equal(fake.responses.length,0);
  toolEvent(prompt,'first','failed');
  assert.equal(chat.state,'waiting_permission');
  assert.equal((await decide(first)).status,409);
  assert.equal((await decide(read)).status,200);
  toolEvent(prompt,'read','completed');
  assert.equal((await decide(second,'reject_once')).status,200);
  toolEvent(prompt,'second','cancelled');
  const retry=pendingCanvasPermission(bridge,'retry',other);
  assert.equal((await decide(retry)).status,200);
  toolEvent(prompt,'retry','in_progress');
  await completeCanvasCall(peer, wire.call(1, other));
  toolEvent(prompt,'retry','completed');
  assert.equal(chat.state,'running');
  assert.deepEqual(fake.responses.map(r=>r.result.outcome.optionId),[undefined,'allow_once','reject_once','allow_once']);
});

test('a completed pending write without input withdraws its grant and fails closed',async t=>{
  const bridge=await runningTurn(t);
  const { fake, chat, prompt, decide } = bridge;
  const id = pendingCanvasPermission(bridge, 'missing');
  toolEvent(prompt, 'missing', 'completed');
  assert.equal((await decide(id)).status, 409);
  assert.equal(chat.events.at(-1).data.status, 'unknown');
  const client = await nativeClient(t, fake, chat.id);
  const blocked = await canvasOperations(client, createFrame);
  assert.match(blocked.content[0].text,/已失效/);
});

test('a completed tool revokes an outstanding grant before the turn finishes',async t=>{
  const { prompt, fake, chat, decide } = await runningTurn(t);
  toolEvent(prompt,'outer','in_progress','mcp__acp_1__figma_operations');
  askPermission(prompt, { title:localOperations, rawInput:createFrame });
  const pending=chat.events.findLast(e=>e.kind==='permission').data;
  toolEvent(prompt,'outer','completed');
  assert.equal(fake.responses.at(-1).result.outcome.outcome,'cancelled');
  assert.equal(chat.state,'running');
  assert.equal((await decide(pending.id)).status,409);
  assert.equal(chat.events.filter(e=>e.kind==='permission_resolved').length,1);
});

for (const operation of [
  {op:'create',type:'FRAME'}, {op:'set',nodeId:'4:21',fill:'#FFFFFF'}, {op:'set',nodeId:'4:21',name:'New name'},
]) test('an expired grant cannot dispatch ' + (operation.fill ? 'fill' : operation.name ? 'name' : 'create') + ' after reconnection',async t=>{
  const bridge = await runningTurn(t);
  const { fake, chat } = bridge;
  const client=await nativeClient(t,fake,chat.id), prompt=fake.prompts[0];
  toolEvent(prompt,'outer','in_progress','mcp__acp_1__figma_operations');
  const first=canvasOperations(client, {description:'Add',operations:[operation]});
  await until(()=>canvasTimings(bridge.b).some(row=>row.stage==='route'));
  toolEvent(prompt,'outer','failed');
  const peer=await canvasPeer(t,bridge,selection);
  assert.equal((await first).isError,true);
  assert.equal(peer.calls().length,0);
  await completeCanvasCall(peer, inspectPage(client));
});

test('native writes match a single local call and tolerate only floating point serialization noise',async t=>{
  const bridge = await runningTurn(t);
  const { fake } = bridge;
  const prompt=fake.prompts[0],peer=await canvasPeer(t,bridge,selection);
  const wire=await nativeWire(t,fake.registrations.at(-1).mcpServers[0]);
  const args=(g,nodeId='1:3')=>({description:'Tint',operations:[{op:'set',nodeId,props:{fills:[{type:'SOLID',color:{r:0,g,b:0}}]}}]});
  assert.equal((await wire.call(1,args(0.47))).isError,true);
  const finish=nativeOperation(prompt,args(0.47843137254901963));
  assert.equal((await wire.call(2,args(0.478431))).isError,true);
  assert.equal((await wire.call(3,args(0.4784313725490196,'1:4'))).isError,true);
  assert.equal(peer.calls().length,0);
  const result = await completeCanvasCall(peer, wire.call(4, args(0.4784313725490196)));
  finish();
  assert.deepEqual(await wire.call(4,args(0.4784313725490196)),result);
  assert.equal((await wire.call(5,args(0.4784313725490196))).isError,true);
  nativeOperation(prompt,args(0.5));
  nativeOperation(prompt,args(0.5));
  assert.equal((await wire.call(6,args(0.5))).isError,true);
  assert.equal(peer.calls().length,1);
});

test('pasted commands retain every character', async t => {
  const { b, fake, request } = await fixture(t);
  const submit = async text => {
    const chat = b.store.create();
    await request('/chats/' + chat.id + '/turn', { ...body(), prompt: text });
    await until(() => ['failed', 'running'].includes(chat.state));
    return chat;
  };
  const text = '  /card   保留空格\n再换行\n';
  assert.equal((await submit(text)).state, 'running');
  assert.equal(fake.prompts[0].text, text);
  assert.deepEqual(fake.prompts[0].blocks, []);
  assert.equal((await submit('/other 示例')).state, 'running');
  assert.equal(fake.prompts[1].text, '/other 示例');
});

const historyText = (messageId, text, sessionUpdate = 'agent_message_chunk') =>
  ({ sessionUpdate, messageId, content: { type: 'text', text } });
const replayTool = (toolCallId, status = 'completed') =>
  ({ sessionUpdate: 'tool_call', toolCallId, title: 'Design task', kind: 'other', status });
const failedTool = toolCallId => ({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
const emitNative = (process, sessionId, update) =>
  process.emit('notification', { method: 'session/update', params: { sessionId, update } });

const firstQuestion = 'Give me a name and a tagline.';
const draft = historyText('notice', 'Draft in progress');
const firstResult = 'Bright Day\nMorning starts here';
const firstAnswer = historyText('answer-a', firstResult);
const secondAnswer = historyText('answer-b', '13');
const question = historyText('user-a', firstQuestion, 'user_message_chunk');
const activeHistory = [question, replayTool('work', 'in_progress'), draft];
const draftHistory = [question, replayTool('work'), draft];
const pendingDelivery = [...draftHistory, replayTool('delivery', 'in_progress'), firstAnswer];
const completeHistory = [...draftHistory, replayTool('delivery'), firstAnswer];
const replyBodies = ({events, state}) => doubaoReplies(events, state).map(turn => turn.body.map(row => row.text));

async function delayedAnswer(t, prewarm = false) {
  const bridge = await runningTurn(t, { prewarm, historyDelays: [0, 0] }, { ...body(), prompt: firstQuestion });
  const { fake, chat } = bridge;
  // Hold each read-only load until the test supplies the native transcript.
  const reads = [];
  fake.onRegister = async ({ method, process, sessionId, mcpServers }) => {
    if (method !== 'load' || mcpServers.length) return;
    const { promise, resolve } = Promise.withResolvers();
    reads.push({ process, resolve });
    for (const update of await promise) emitNative(process, sessionId, update);
  };
  const nextRead = async () => {
    await until(() => reads.length);
    return reads.shift();
  };
  for (const update of [replayTool('work', 'in_progress'), historyText('notice', 'Dra'),
    historyText('notice', 'ft in progress'), failedTool('work')])
    emitNative(fake.prompts[0].process, chat.sessionId, update);
  await fake.finish(chat);
  return { ...bridge, reads, nextRead, replies: () => doubaoReplies(chat.events, chat.state) };
}

test('native history recovers a delayed answer without tools, private text or other sessions', async t => {
  const { chat, fake, replies, nextRead } = await delayedAnswer(t);
  (await nextRead()).resolve(activeHistory);
  const { process, resolve } = await nextRead();
  assert.equal(replies()[0].backgroundRunning,true);
  assert.equal(process.options.readTextFile, false);
  assert.equal(process.options.formElicitation, false);
  const requests = ['session/request_permission', 'fs/read_text_file', 'elicitation/create'];
  for (const method of requests) process.emit('request', { method, id: method, params: { sessionId: chat.sessionId } });
  assert.deepEqual(fake.responses.filter(r => r.error && !r.result).map(r => r.id).sort(), requests.sort());
  assert.equal(fake.responses.length, requests.length);
  for (const update of completeHistory) emitNative(process, chat.sessionId, update);
  emitNative(process, 'another-session', historyText('unknown', 'outside'));
  emitNative(process, chat.sessionId, historyText('private', 'reasoning', 'agent_thought_chunk'));
  resolve([]);
  await until(() => !replies()[0].checkingReplyUntil);
  assert.equal(replies()[0].backgroundRunning,false);
  assert.deepEqual(replyBodies(chat), [['Draft in progress', firstResult]]);
  assert.doesNotMatch(JSON.stringify(chat.events), /outside|reasoning|history must not duplicate/);
  assert.deepEqual(fake.prompts.map(item => item.text), [firstQuestion]);
});

const interleaved = (...answers) => [replayTool('work', 'in_progress'), replayTool('delivery', 'in_progress'),
  ...answers, failedTool('work'), failedTool('delivery')];

for (const { name, prompt = '9 + 4?', stream = interleaved(firstAnswer, secondAnswer), prewarm = true, reopen } of [
  { name: 'prewarmed connection and restart', reopen: true },
  { name: 'reverse order', stream: interleaved(secondAnswer, firstAnswer) },
  { name: 'cold connection', prewarm: false, stream: [historyText('child-a', 'Morning starts here'),
    replayTool('child-work'), replayTool('child-wait'), historyText('child-result', firstResult),
    historyText('child-b', 'Bright Day'), secondAnswer] },
  { name: 'repeated prompt', prompt: firstQuestion },
  { name: 'attachment only', prompt: '' },
]) {
  test('native history owns the delayed answer across ' + name, async t => {
    const { request, route, submit, fake, chat, root, close, replies, reads, nextRead } = await delayedAnswer(t, prewarm);
    const first = await nextRead();
    assert.deepEqual(replyBodies(chat), [['Draft in progress']]);
    const attachments = prompt ? [] : [{ name: 'example.txt', mimeType: 'text/plain', data: 'YQ==' }];
    // A stalled previous reader cannot hold up the newly accepted prompt.
    await submit({ ...body(), prompt, attachments });
    first.resolve(activeHistory);
    assert.equal(startedRegistration(chat).prewarmHit, prewarm);
    const prior = ['Draft in progress'];
    assert.deepEqual(replyBodies(chat), [prior, []]);
    for (const update of stream) {
      emitNative(fake.prompts[1].process, chat.sessionId, update);
      const second = replies()[1];
      assert.deepEqual(second.body, []);
      assert.deepEqual(second.steps, []);
    }
    assert.equal(reads.length, 0);
    fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
    (await nextRead()).resolve(pendingDelivery);
    const check = await nextRead();
    assert.deepEqual(replyBodies(chat), [prior, []]);
    assert.equal(replies()[1].status, null);
    const user = prompt || '[example.txt](<' + fake.prompts[1].blocks[0].uri + '>)';
    check.resolve([...completeHistory, historyText('user-b', user, 'user_message_chunk'), secondAnswer]);
    await until(() => !replies()[1].checkingReplyUntil);
    const owners = kind => chat.events.filter(e => e.kind === kind).map(e => e.requestId).sort();
    assert.deepEqual(owners('native_history'), owners('user'));
    const expected = [['Draft in progress', firstResult], ['13']];
    assert.deepEqual(replyBodies(chat), expected);
    assert.deepEqual(replies().map(turn => turn.status), ['done', 'done']);
    assert.doesNotMatch(JSON.stringify(chat.events), /history must not duplicate/);
    if (reopen) {
      assert.deepEqual(replyBodies(await (await request(route + '/events?after=0')).json()), expected);
      await close();
      const reopened = await fixture(t, { root, fake, historyDelays: [0] });
      assert.deepEqual(replyBodies(await (await reopened.request(route)).json()), expected);
      await delay(0);
    }
    assert.equal(reads.length, 0);
    assert.deepEqual(fake.prompts.map(item => item.text), [firstQuestion, prompt]);
  });
}

test('a single completed live follow-up stays visible when background replay is unavailable', async t => {
  const { submit, fake, chat, nextRead } = await delayedAnswer(t);
  const previous = await nextRead();
  await submit({ ...body(), prompt: '9 + 4?' });
  previous.resolve([]);
  for (const digit of ['1', '3']) emitNative(fake.prompts[1].process, chat.sessionId, historyText('answer-b', digit));
  await fake.finish(chat);
  assert.deepEqual(replyBodies(chat), [['Draft in progress'], ['13']]);
  for (let i = 0; i < 2; i++) (await nextRead()).resolve([]);
  await until(() => chat.events.some(e => e.kind === 'history_checked'));
  assert.deepEqual(replyBodies(chat), [['Draft in progress'], ['13']]);
  assert.equal(fake.prompts.length, 2);
});

test('a restart after dispatch preserves the request key and recovers only the original answer without resubmission', async t => {
  const prior = await runningTurn(t, {}, { ...body(), prompt: firstQuestion });
  const saved = structuredClone(prior.chat);
  assert.deepEqual(saved.events.map(e => e.kind), ['user', 'started']);
  await prior.close();
  prior.b.store.save(saved);
  const { b, request, fake } = await fixture(t, { root: prior.root, historyDelays: [0] });
  const chat = b.store.get(saved.id);
  fake.onRegister = ({ process, method, sessionId, mcpServers }) => {
    assert.equal(method, 'load');
    assert.equal(sessionId, saved.sessionId);
    assert.deepEqual(mcpServers, []);
    for (const update of [question, firstAnswer]) emitNative(process, sessionId, update);
  };
  const route = prior.route + '/turn';
  const repeated = await request(route, prior.input);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).state, 'interrupted');
  assert.equal((await request(route, { ...prior.input, prompt: 'different' })).status, 409);
  assert.equal((await request(prior.route)).status, 200);
  await until(() => chat.events.some(e => e.kind === 'native_history'));
  assert.deepEqual(replyBodies(chat), [[firstResult]]);
  assert.equal(chat.state, 'interrupted');
  assert.deepEqual(fake.registrations.filter(r => r.cwd === saved.cwd).map(r => r.method), ['load']);
  assert.equal(fake.prompts.length, 0);
});

test('ordinary complete streams never schedule a history read', async t => {
  const { request, fake, chat, route } = await runningTurn(t, { historyDelays: [0] });
  const emit = update => emitNative(fake.prompts[0].process, chat.sessionId, update);
  emit(replayTool('read'));
  emit(historyText('answer', 'Hello'));
  assert.equal(doubaoReplies(chat.events, chat.state)[0].body[0].text, 'Hello');
  await fake.finish(chat);
  await request(route + '/events?after=0');
  await delay(0);
  assert.equal(fake.registrations.filter(r => r.method === 'load').length, 0);
});

test('an interrupted stream without tools does not quarantine a new reply', async t => {
  const { submit, fake, chat } = await runningTurn(t, { historyDelays: [1] });
  fake.prompts[0].process.emit('disconnect', Error('disconnected'));
  await until(() => chat.state === 'interrupted');
  await submit();
  emitNative(fake.prompts[1].process, chat.sessionId, historyText('answer', 'Hello'));
  assert.equal(doubaoReplies(chat.events, chat.state)[1].body[0].text, 'Hello');
  await fake.finish(chat);
});

test('a stopped follow-up frees a foreground slot without cancelling the previous reply', async t => {
  const { b, request, submit, route, chat, fake, nextRead } = await delayedAnswer(t);
  const pending = await nextRead();
  const followUp = body();
  await submit(followUp);
  pending.resolve([]);
  for (let i = 0; i < 4; i++) {
    const other = b.store.create();
    assert.equal((await request('/chats/' + other.id + '/turn', body())).status, i === 3 ? 429 : 202);
  }
  assert.equal((await request(route + '/cancel', { requestId: followUp.requestId })).status, 202);
  await until(() => chat.state === 'cancelled');
  (await nextRead()).resolve(completeHistory);
  await until(() => chat.events.some(e => e.kind === 'native_history'));
  const turns = doubaoReplies(chat.events, chat.state);
  assert.equal(turns[0].body.at(-1).text, firstResult);
  assert.equal(turns[1].status, 'cancelled');
  assert.equal(fake.prompts.filter(prompt => prompt.id === chat.sessionId).length, 2);
});

test('an incomplete or conflicting replay expires without guessing a successful answer', async t => {
  const { chat, fake, replies, nextRead } = await delayedAnswer(t);
  (await nextRead()).resolve(draftHistory);
  (await nextRead()).resolve([...draftHistory, historyText('other', firstQuestion, 'user_message_chunk'),
    replayTool('work'), historyText('foreign', 'Wrong')]);
  await until(() => chat.events.some(e => e.kind === 'history_checked'));
  const [turn] = replies();
  assert.deepEqual(turn.body.map(row=>row.text), ['Draft in progress']);
  assert.ok(!chat.events.some(e=>e.kind==='native_history'));
  assert.equal(fake.prompts.length, 1);
});

test('all explicit inputs arrive once, with one text budget and owned links for binary and overflow',async t=>{
  const {b,fake,request}=await fixture(t);
  const chat=b.store.create();
  const file=(name,bytes,mimeType='text/plain')=>({name,data:Buffer.from(bytes).toString('base64'),mimeType});
  const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=','base64');
  const attachments=[
    file('same.png',image,'image/png'), file('same.png',Buffer.concat([image,Buffer.from('2')]),'image/png'),
    file('a.txt',Buffer.alloc(65533,65)),file('b.txt','鸟'),
    file('../fake](file:///outside)\u202e\n.txt','!'),file('zero.txt','x\0'),file('invalid.txt',[255]),
  ];
  fake.onPrompt=()=>({stopReason:'end_turn'});
  for(const batch of [attachments.slice(0,1),attachments.slice(-2),attachments]){
    await request('/chats/'+chat.id+'/turn',{...body(),prompt:'',attachments:batch});
    await until(()=>chat.state==='done');
    const prompt=fake.prompts.at(-1);
    assert.equal(prompt.text,'');
    const blocks=promptResources(prompt);
    assert.equal(blocks.length,batch.length);
    for(const [i,input] of batch.entries()){
      const bytes=Buffer.from(input.data,'base64');
      const id=createHash('sha256').update(bytes).digest('hex');
      const block=blocks[i];
      assert.doesNotMatch(block.name,/[:/()[\]\n\u202e]|\.\./);
      if([2,3].includes(i))assert.match(block.uri,/^file:/);
      else assert.equal(block.uri,'attachment:assets/'+id+path.extname(input.name));
      assert.deepEqual(await fs.readFile(chat.assets[id].path),bytes);
    }
  }
});

test('an unreadable or non-owned attachment stops the entire turn before prompt',async t=>{
  for(const mode of ['legacy','symlink','missing'])await t.test(mode,async t=>{
    const {b,fake,request}=await fixture(t);
    const chat=b.store.create();
    const workspace=path.join(b.store.root,'workspaces',chat.id);
    const shared=path.join(b.store.root,'workspace');
    if(mode==='legacy')chat.sessionId=randomUUID();
    if(mode==='symlink'){
      await fs.mkdir(workspace,{recursive:true});
      await fs.symlink(shared,path.join(workspace,'assets'),'junction');
    }
    if(mode==='missing')fake.onConfigure=async()=>fs.rm(path.join(workspace,'assets'),{recursive:true,force:true});
    await request('/chats/'+chat.id+'/turn',{...body(),attachments:[{name:'input.bin',data:'YQ=='}]});
    await until(()=>chat.state==='failed');
    assert.equal(fake.prompts.length,0);
    assert.ok(!chat.events.some(e=>e.kind==='started'));
    assert.ok(!(await fs.readdir(shared)).some(name=>name==='assets'||name.endsWith('.bin')));
  });
});

test('an older or mismatched write error remains ambiguous regardless of its text',async t=>{
  const { chat, peer, client } = await canvasTurn(t, { receiptLookup: null });
  const draw=name=>canvasOperations(client, {description:name,operations:[
    {op:'create',type:'FRAME',props:{name}},
  ]});
  for(const [index,proof] of [undefined,{fileKey:selection.fileKey,pageId:'9:0'}].entries()){
    const name='Card '+index;
    const pending=draw(name);
    await until(()=>peer.calls().length===index+1);
    const {operationKey,callId,digest,binding}=peer.calls()[index];
    peer.send({type:'canvas_result',operationKey,callId,digest,chatId:chat.id,requestId:binding.requestId,
      error:'交付节点标记无效。',notApplied:proof});
    assert.equal((await pending).isError,true);
    assert.equal(chat.toolReceipts[operationKey].state,'unknown');
    assert.equal((await draw(name)).isError,true);
    assert.equal(peer.calls().length,index+1);
  }
});

test('a rejected input never permits replacing a missing session, including after restart',async t=>{
  for(const confirmed of [true,false])await t.test(confirmed?'confirmed missing':'generic resource error',async t=>{
    const first=await fixture(t);
    const chat=first.b.store.create();
    const route='/chats/'+chat.id+'/turn';
    const initial=body();
    first.fake.onPrompt=()=>{throw Object.assign(Error('Invalid params'),{code:-32602})};
    await first.request(route,initial);
    await until(()=>chat.state==='failed');
    assert.equal(chat.events.at(-1).data.rejected,true);
    await first.close();
    const next=await fixture(t,{root:first.root});
    const loaded=next.b.store.get(chat.id);
    next.fake.onRegister=({method})=>{
      if(method==='load')throw Object.assign(Error('Resource not found'),{code:-32002});
    };
    next.fake.confirmsMissing=(sessionId,cwd)=>sessionId===chat.sessionId && cwd===chat.cwd && confirmed;
    assert.equal((await next.request(route,initial)).status,200);
    assert.equal((await next.request(route,body())).status,202);
    await until(()=>loaded.state==='failed');
    assert.equal(Boolean(loaded.historyOnly),confirmed);
    assert.equal(loaded.sessionId,chat.sessionId);
    assert.equal(next.fake.prompts.length,0);
    assert.deepEqual(next.fake.registrations.filter(r=>r.mcpServers.length).map(r=>r.method),['load']);
    next.fake.onRegister=undefined;
    assert.equal((await next.request(route,body())).status,confirmed?409:202);
    if(!confirmed){
      await until(()=>next.fake.prompts.length===1);
      assert.equal(next.fake.prompts[0].id,chat.sessionId);
    }
    await next.close();
  });
});

test('native busy rejection keeps the input recoverable and never triggers a retry',async t=>{
  const {request,route,chat,fake}=await chatFixture(t);
  fake.onPrompt=()=>{throw Object.assign(Error('The session is busy.'),{code:-32901})};
  const input=body();
  await request(route+'/turn',input);
  await until(()=>chat.state==='failed');
  assert.equal(chat.events.at(-1).data.rejected,true);
  assert.ok(!chat.historyOnly);
  assert.equal((await request(route+'/turn',input)).status,200);
  assert.equal(fake.prompts.length,1);
});

test('history-only sessions keep their messages and reject new inputs across restarts',async t=>{
  for(const mode of ['structured','legacy','similar'])await t.test(mode,async t=>{
    const {b,request,fake,root,close}=await fixture(t);
    const chat=b.store.create();
    const route='/chats/'+chat.id;
    const input=body();
    fake.onPrompt=()=>{throw Object.assign(Error('Internal error'),{code:-32603,data:{reason:'stop_unconfirmed'}});};
    await request(route+'/turn',input);
    await until(()=>chat.state==='failed');
    const finished=chat.events.at(-1).data;
    assert.equal(finished.historyOnly,true);
    assert.equal(finished.rejected,true);
    if(mode!=='structured'){
      delete chat.historyOnly;
      delete finished.historyOnly;
      delete finished.rejected;
      finished.error='Internal error: Execution could not be confirmed stopped. This session is history-only.'+(mode==='similar'?' extra':'');
      b.store.save(chat);
    }
    await close();
    const next=await fixture(t,{root});
    const stored=await (await next.request(route)).json();
    assert.equal(!!stored.historyOnly,mode!=='similar');
    assert.equal(stored.events[0].data.text,input.prompt);
    assert.equal((await next.request(route+'/turn',input)).status,200);
    const response=await next.request(route+'/turn',body());
    if(mode==='similar'){
      assert.equal(response.status,202);
      await until(()=>next.fake.prompts.length===1);
      await next.fake.finish(next.b.store.get(chat.id));
    }
    else {
      assert.equal(response.status,409);
      assert.equal((await response.json()).historyOnly,true);
      assert.equal(next.fake.prompts.length,0);
    }
  });
});

test('discovery loss reaches paired panels without closing the canvas or prompting', async t => {
  const bridge = await fixture(t);
  const peer = await canvasPeer(t, bridge);
  bridge.b.client.emit('disconnect', Error('private diagnostic'));
  await until(() => peer.messages.length > 1);
  assert.deepEqual(peer.messages[1], { type: 'doubao_disconnected' });
  assert.equal((await (await bridge.request('/capabilities')).json()).connected, true);
  assert.equal(bridge.fake.prompts.length, 0);
});

test('login can lag behind OS startup without losing pairing, accepting work or blocking maintenance', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-cold-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const token = randomBytes(32).toString('hex');
  await fs.writeFile(path.join(root,'pairing-token'), token);
  const windows = process.platform === 'win32';
  const binary = path.join(root, windows ? 'doubao.cmd' : 'doubao');
  const launcher = windows ? path.join(root,'node_modules','@bytedance','doubao-cli','scripts','run.cjs') : binary;
  await fs.mkdir(path.dirname(launcher),{recursive:true});
  const flag = path.join(root,'attempted');
  await fs.writeFile(launcher, `#!/usr/bin/env node
    const fs = require('node:fs');
    if (!fs.existsSync(${JSON.stringify(flag)})) {
      fs.writeFileSync(${JSON.stringify(flag)}, 'yes');
      process.stderr.write('not logged in');
      process.exit(1);
    }
    console.log('User ID: 1234');
  `, {mode:0o755});
  const probe = net.createServer();
  probe.listen(0,'127.0.0.1');
  await once(probe,'listening');
  const {port} = probe.address();
  await new Promise(resolve => probe.close(resolve));
  const pending = fixture(t, {root, port, binary, identity:undefined, retryStartup:true});
  for (let i=0;i<100;i++) {
    if (await fs.stat(flag).catch(()=>null)) break;
    await delay(10);
  }
  const url = 'http://127.0.0.1:'+port;
  const health = await (await fetch(url+'/health')).json();
  assert.equal(health.connected,false);
  assert.equal(health.localReady,true);
  assert.ok(health.instanceId);
  assert.equal((await fetch(url+'/capabilities')).status,401);
  const headers = {Authorization:'Bearer '+token};
  const status = await fetch(url+'/capabilities',{headers});
  assert.equal(status.status,409);
  assert.ok(['login_required','doubao_starting'].includes((await status.json()).issue));
  assert.equal((await fetch(url+'/connector-update')).status,401);
  const receipt = await (await fetch(url+'/connector-update',{headers})).json();
  assert.equal(receipt.updateProtocol,3);
  assert.equal(typeof receipt.installed.version,'string');
  const setup = createSetup();
  const challenge = createHash('sha256').update(setup.verifier).digest('hex');
  const approval = await fetch(url+'/setup/approve',{headers,method:'POST',body:JSON.stringify({challenge,expiresAt:setup.expiresAt})});
  assert.equal(approval.status,200);
  assert.equal(await claimSetup(url,setup),token);
  assert.equal((await fetch(url+'/chats',{headers,method:'POST',body:'{}'})).status,409);
  const release = await acquireMaintenance({data:root,port});
  await release();
  const {request,fake} = await pending;
  assert.equal((await (await request('/capabilities')).json()).connected, true);
  assert.deepEqual(await (await request('/chats')).json(),[]);
  assert.equal(await fs.readFile(path.join(root,'pairing-token'),'utf8'),token);
  assert.equal(fake.prompts.length,0);
});

test('shutdown drains the service even with a stalled panel HTTP request', async t => {
  const {b,close} = await fixture(t);
  const client = net.connect(b.server.address().port, '127.0.0.1');
  client.on('error', () => {});
  t.after(() => client.destroy());
  await once(client,'connect');
  client.write('GET /health HTTP/1.1\r\nHost: localhost');
  await delay(20);
  let timedOut = false;
  const guard = setTimeout(() => { timedOut = true; client.destroy(); }, 3500);
  try {
    await close();
    assert.equal(b.server.listening,false);
    assert.equal(timedOut,false);
  } finally { clearTimeout(guard); }
});

test('a chosen skill uses only the verified source even when two commands share a name', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-same-name-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'agent_mode/1234/workspace');
  const state = path.join(root, 'sandbox_envs_dir/.state');
  await fs.mkdir(state, { recursive: true });
  const skills = [{ name: 'shared', id: 'e1', skill_source_type: 'ENTERPRISE', status: 'READY' }];
  await fs.writeFile(path.join(state, 'Preferences'), JSON.stringify({
    saman: { user_agent_workspace: { remote_skill_install_info_v2: { [workspace]: { skills } } } },
  }));
  for (const source of ['.skills', '.user_skills']) {
    const folder = path.join(workspace, source, 'shared');
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, 'SKILL.md'), '---\\nname: shared\\n---\\n');
  }
  const { request, fake, b } = await fixture(t, {
    discoverSkills: (user, commands, _, selection) => discoverAccountSkills(user, commands, root, selection),
  });
  const caps = await (await request('/capabilities')).json();
  assert.equal(caps.accountSkillProtocol, 2);
  assert.deepEqual(caps.skills.map(s => s.key).sort(), ['enterprise:e1', 'personal:shared']);
  assert.ok(caps.skills.every(s => !s.file));
  const selection = { skill: 'shared', expectedSkillAccount: caps.accountScope };
  for (const [key, folder] of [['enterprise:e1', '.skills'], ['personal:shared', '.user_skills']]) {
    const chat = await createChat(request);
    const res = await request(`/chats/${chat.id}/turn`, { ...body(), ...selection, expectedSkillKey: key });
    assert.equal(res.status, 202);
    await until(() => fake.pending.has(b.store.get(chat.id).sessionId));
    const prompt = fake.prompts.at(-1);
    const file = await fs.realpath(path.join(workspace, folder, 'shared/SKILL.md'));
    assert.ok(prompt.text.includes(JSON.stringify(file)));
    assert.equal(prompt.text.split('SKILL.md').length, 2);
    await fake.finish(b.store.get(chat.id));
  }
  for (const stale of [{}, { expectedSkillKey: 'enterprise:e2' },
    { expectedSkillKey: 'personal:shared', expectedSkillAccount: 'other' }]) {
    const chat = await createChat(request);
    const res = await request(`/chats/${chat.id}/turn`, { ...body(), ...selection, ...stale });
    assert.equal(res.status, 202);
    await until(() => b.store.get(chat.id).state === 'failed');
  }
  assert.equal(fake.prompts.length, 2);
});

test('panel polling cannot reopen ACP while a mandatory update waits for the CLI', async t => {
  let draining = false, release;
  const bridge = await fixture(t, {createUpdater(options) {
    release = options.releaseIdle;
    return {...connectorUpdater(options), draining: () => draining};
  }});
  const {request,b,fake} = bridge;
  await canvasPeer(t,bridge);
  const original = b.client;
  draining = true;
  await release();
  assert.equal(original.closed,true);
  const probe = async () => (await (await request('/capabilities')).json()).connected;
  assert.deepEqual(await Promise.all([probe(),probe()]),[false,false]);
  assert.equal((await (await request('/refresh',{})).json()).connected,false);
  assert.equal(fake.registrations.length,1);
  draining = false;
  assert.equal(await probe(),true);
  assert.notEqual(b.client,original);
  assert.equal(fake.registrations.length,2);
});

test('the last panel can close during approval without starting the idle ACP timer',async t=>{
  const idle = 10_000;
  const bridge = await clockedTurn(t, { acpIdleMs: idle });
  const { b, fake, chat, request, prompt, decide, url } = bridge;
  const discovery = b.client;
  const peer = await canvasPeer(t,bridge);
  askPermission(prompt, { title:'Read' });
  const permission = chat.events.findLast(e => e.kind === 'permission').data;
  await peer.close();
  t.mock.timers.tick(idle * 2);
  assert.equal(chat.state,'waiting_permission');
  assert.ok(!discovery.closed);
  assert.equal((await decide(permission.id)).status, 200);
  await fake.finish(chat);
  t.mock.timers.tick(idle * 2);
  t.mock.timers.reset();
  await until(()=>discovery.closed);
  const health = await (await fetch(url+'/health')).json();
  assert.equal(health.localReady,true);
  assert.equal(health.connected,false);
  assert.equal((await (await request('/capabilities')).json()).connected,true);
  assert.notEqual(discovery,b.client);
  assert.equal(fake.prompts.length,1);
});
