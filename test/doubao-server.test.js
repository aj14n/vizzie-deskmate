import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash, randomBytes } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import http from 'node:http';
import net from 'node:net';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createDoubaoBridge, validateTurn } from '../bridge/doubao-server.js';
import { discoverTeamPackage } from '../bridge/doubao-discovery.js';
import { canvasInstructions } from '../bridge/doubao-mcp.js';
import { CANVAS_PROTOCOL, EXPORT_CHUNK_BYTES } from '../bridge/doubao-operation-contract.js';
import { CANVAS_CALL_ID_META, mcpConfigFile } from '../bridge/doubao-mcp-connection.js';
import { saveAsset } from '../bridge/doubao-assets.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';
import { DoubaoStore } from '../bridge/doubao-store.js';
import { DoubaoACP } from '../bridge/doubao-acp.js';
import { acquireMaintenance } from '../scripts/doubao-service.js';
import { releaseFeed } from '../src/doubao-updates.js';
import { claimSetup, createSetup } from '../src/doubao-onboarding.js';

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

const models=[{id:'sol',name:'Example Model',efforts:['medium','high'],default_effort:'high'}];
const selection={fileKey:'fileA',pageId:'1:2',pageName:'验收页',nodes:[]};
const body=()=>({requestId:randomUUID(),prompt:'创建示例徽章 https://example.test/doc',selection,model:'sol',effort:'medium'});
const exec = promisify(execFile);
const startupError = () => Object.assign(Error('Internal error: MCP server startup failed.'), { code: -32603 });
const skillPackageHeader = 'X-Vizzie-Skill-Package';
const teamHeader = name => ({ [skillPackageHeader]: name });
class FakeACP {
  prompts=[];pending=new Map();config=new Map();registrations=[];responses=[];clients=new Map();
  createClient(options) {
    const process=new EventEmitter();
    const active=new Map();
    const register=async (method, sessionId, cwd, mcpServers)=>{
      const [,chatId,,readyFile,connectionId]=mcpServers[0]?.args || [];
      const registration={method,sessionId,cwd,mcpServers,process,chatId,connectionId};
      this.registrations.push(registration);
      if(await this.onRegister?.(registration)!==false&&mcpServers.length){
        await fs.writeFile(readyFile,'ready',{flag:'r+'});
      }
    };
    return Object.assign(process,{
      options,
      async start(){},
      create:async (cwd,mcpServers=[])=>{
        const sessionId=randomUUID();
        await register('new',sessionId,cwd,mcpServers);
        return {sessionId,configOptions:this.configOptions?.()||[]};
      },
      load:async (sessionId,cwd,mcpServers=[])=>{
        await register('load',sessionId,cwd,mcpServers);
        process.emit('notification',{method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'history must not duplicate'}}}});
        return {configOptions:this.configOptions?.()||[]};
      },
      configure:async (sessionId,key,value)=>{
        await this.onConfigure?.({process,sessionId,key,value});
        const c=this.config.get(sessionId)||{};
        c[key]=value;
        this.config.set(sessionId,c);
        return {configOptions:Object.entries(c).map(([id,currentValue])=>({id,currentValue}))};
      },
      prompt:(id,text,blocks)=>{
        this.clients.set(id,process);
        this.prompts.push({id,text,blocks,process});
        if(this.onPrompt)return this.onPrompt(id,text,blocks);
        return new Promise(resolve=>{
          const finish=result=>{
            active.delete(id);
            this.pending.delete(id);
            resolve(result);
          };
          active.set(id,finish);
          this.pending.set(id,finish);
        });
      },
      cancel:id=>active.get(id)?.({stopReason:'cancelled'}),
      respond:(id,result)=>this.responses.push({id,result,process}),
      reject:(id,error)=>this.responses.push({id,error,process}),
      close:()=>{
        for(const done of active.values())done({stopReason:'cancelled'});
        process.closed=true;
        return true;
      },
    });
  }
  emit(name,message) { this.clients.get(message.params?.sessionId)?.emit(name,message); }
}
async function fixture(t,{root:existingRoot,fake=new FakeACP(),...options}={}){
  const root=existingRoot||await fs.mkdtemp(path.join(os.tmpdir(),'vd-doubao-'));
  const b=await createDoubaoBridge({root,port:0,models,identity:'1234',prewarm:false,acpFactory:options=>fake.createClient(options),...options});
  let closed=false;
  const close=async()=>{if(!closed){closed=true;await b.close();}};
  t.after(async()=>{await close();if(!existingRoot)await fs.rm(root,{recursive:true,force:true});});
  const token=await fs.readFile(path.join(root,'pairing-token'),'utf8');
  const url=`http://127.0.0.1:${b.server.address().port}`;
  const request=(route,value,headers={})=>fetch(url+route,{method:value===undefined?'GET':'POST',headers:{Authorization:'Bearer '+token,...(value!==undefined?{'Content-Type':'application/json'}:{}),...headers},...(value===undefined?{}:{body:JSON.stringify(value)})});
  return{b,fake,request,url,root,close};
}
async function createChat(request) {
  const response = await request('/chats', {});
  assert.equal(response.status, 201);
  return response.json();
}

async function chatFixture(t, options) {
  const bridge = await fixture(t, options);
  const { id } = await createChat(bridge.request);
  return { ...bridge, id, route: '/chats/' + id, chat: bridge.b.store.get(id) };
}

async function runningTurn(t, options, input = body()) {
  const bridge = await chatFixture(t, options);
  assert.equal((await bridge.request(bridge.route + '/turn', input)).status, 202);
  await until(() => bridge.fake.prompts.length === 1);
  return { ...bridge, input };
}

function promptResources(prompt) {
  assert.ok(prompt.blocks.every(block => block.type === 'resource_link'));
  return prompt.blocks;
}
function turnConfig(bridge,chatId,requestId){return mcpConfigFile(path.join(bridge.store.root,'mcp'),chatId,requestId);}
const warmRegistration = fake => fake.registrations.findLast(r=>r.method==='load' && r.connectionId);
const startedRegistration = chat => chat.events.findLast(e=>e.kind==='started').data.mcpRegistration;
function toolEvent(prompt,toolCallId,status,title,rawInput) {
  const sessionUpdate=['pending','in_progress'].includes(status)?'tool_call':'tool_call_update';
  prompt.process.emit('notification',{method:'session/update',params:{sessionId:prompt.id,
    update:{sessionUpdate,toolCallId,status,title,rawInput}}});
}
function nativeOperation(prompt, args) {
  const id=randomUUID();
  toolEvent(prompt,id,'pending','vizzie-figma / figma_operations',args);
  toolEvent(prompt,id,'in_progress');
  return ()=>toolEvent(prompt,id,'completed');
}
async function nativeClient(t, fake, chatId) {
  const { mcpServers: [server], process } = fake.registrations.findLast(r => r.chatId === chatId);
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: server.command, args: server.args, stderr: 'pipe' }));
  const call=client.callTool.bind(client);
  client.callTool=async (request,...rest)=>{
    const prompt=fake.prompts.findLast(p=>p.process===process);
    const done=prompt && request.name==='figma_operations' && nativeOperation(prompt,request.arguments);
    try{return await call(request,...rest);}
    finally{if(done)done();}
  };
  return client;
}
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
async function until(check){for(let i=0;i<200;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error('Condition not reached');}

async function canvasPeer(t,{url,root},initialTarget,receiptLookup=1,host){
  const peer=new WebSocket(url.replace('http:','ws:')+'/events');
  const messages=[];
  peer.on('message',bytes=>messages.push(JSON.parse(bytes.toString())));
  t.after(()=>peer.close());
  await once(peer,'open');
  const send=message=>peer.send(JSON.stringify(message));
  const ready=once(peer,'message');
  send({type:'hello',token:await fs.readFile(path.join(root,'pairing-token'),'utf8')});
  await ready;
  assert.equal(messages[0].type,'ready');
  const flush=async()=>{const pong=once(peer,'pong');peer.ping();await pong;};
  const target=async(value,feature=receiptLookup)=>{
    send({type:'target',...value,protocol:CANVAS_PROTOCOL,receiptLookup:feature});
    await flush();
  };
  if(host){
    host.ui.postMessage=send;
    peer.on('message',bytes=>{
      const message=JSON.parse(bytes.toString());
      if(['canvas_call','canvas_receipt_lookup','revoke_request'].includes(message.type))void host.ui.onmessage(message);
    });
  }
  if(initialTarget)await target(initialTarget);
  const close=async()=>{const closed=once(peer,'close');peer.close();await closed;};
  return {messages,send,flush,target,close,
    calls:()=>messages.filter(message=>message.type==='canvas_call'),
    lookups:()=>messages.filter(message=>message.type==='canvas_receipt_lookup')};
}

test('bridge authenticates and rejects untrusted origins and host headers',async t=>{const {request,url}=await fixture(t);assert.equal((await fetch(url+'/chats')).status,401);assert.equal((await request('/chats',undefined,{Origin:'https://untrusted.test'})).status,403);const hostStatus=await new Promise((resolve,reject)=>{http.get(url+'/chats',{headers:{Host:'untrusted.test'}},res=>{res.resume();resolve(res.statusCode);}).on('error',reject);});assert.equal(hostStatus,403);assert.equal((await request('/chats')).status,200);});

test('two chats submit independently; duplicate requests do not replay; cancel is scoped',async t=>{
  const {b,fake,request}=await fixture(t);const a=await createChat(request),c=await createChat(request);const input=body();
  assert.equal((await request(`/chats/${a.id}/turn`,input)).status,202);assert.equal((await request(`/chats/${a.id}/turn`,input)).status,200);
  assert.equal((await request(`/chats/${a.id}/turn`,{...input,prompt:'changed'})).status,409);
  assert.equal((await request(`/chats/${c.id}/turn`,body())).status,202);await until(()=>fake.prompts.length===2);
  const sa=b.store.get(a.id).sessionId,sc=b.store.get(c.id).sessionId;assert.notEqual(sa,sc);assert.notEqual(b.store.get(a.id).cwd,b.store.get(c.id).cwd);
  await request(`/chats/${a.id}/cancel`,{requestId:input.requestId});await until(()=>b.store.get(a.id).state==='cancelled');assert.equal(b.store.get(c.id).state,'running');fake.pending.get(sc)({stopReason:'end_turn'});await until(()=>b.store.get(c.id).state==='done');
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
  f.fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
  await until(()=>chat.state==='done');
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
  const { request, fake, chat, input, route } = await runningTurn(t, { promptIdleTimeoutMs: 250 });
  const { process, id: sessionId } = fake.prompts[0];
  const progress = (sessionId, sessionUpdate) => process.emit('notification', {
    method: 'session/update', params: { sessionId, update: { sessionUpdate } },
  });
  for (let i = 0; i < 4; i++) {
    await delay(90);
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
  await delay(310);
  assert.equal(chat.state, 'waiting_input');
  assert.equal((await request(route + '/answer', { id: question.data.id, action: 'decline' })).status, 200);
  await delay(310);
  assert.equal(chat.state, 'waiting_permission');
  assert.equal((await request(route + '/permission', { id: permission.data.id, optionId: 'allow_once' })).status, 200);
  assert.equal(chat.events.find(e => e.kind === 'permission_resolved').data.optionId, 'allow_once');
  const noise = setInterval(() => {
    progress('different-session', 'agent_message_chunk');
    progress(sessionId, 'available_commands_update');
  }, 40);
  t.after(() => clearInterval(noise));
  await until(() => chat.state === 'failed');
  assert.match(chat.events.at(-1).data.error, /长时间未返回进度/);
  assert.ok(process.closed);
  assert.equal((await request(route + '/turn', input)).status, 200);
  assert.equal(fake.prompts.length, 1);
});

test('repeated unacknowledged cancellations stop the task once without blocking its next turn', async t => {
  const { request, fake, chat, route } = await runningTurn(t, { cancelGraceMs: 150 });
  let cancels = 0;
  const first = fake.prompts[0].process;
  first.cancel = () => { cancels++; };
  for (let i = 0; i < 2; i++) assert.equal((await request(route + '/cancel', {requestId:chat.requestId})).status, 202);
  await until(() => chat.state === 'interrupted');
  assert.equal(cancels, 1);
  assert.match(chat.events.at(-1).data.error, /未确认停止/);
  assert.ok(first.closed);
  assert.equal((await request(route + '/turn', body())).status, 202);
  await until(() => fake.prompts.length === 2);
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

test('an interrupted request retains its idempotency key and reports interruption after restart', async t => {
  const first = await fixture(t);
  const chat = first.b.store.create(), input = body(), route = '/chats/' + chat.id + '/turn';
  await first.request(route, input);
  await until(() => first.fake.prompts.length === 1);
  const paused = structuredClone(chat);
  await first.close();
  first.b.store.save(paused);
  const restarted = await fixture(t, { root: first.root });
  const repeated = await restarted.request(route, input);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).state, 'interrupted');
  assert.equal(restarted.fake.prompts.length, 0);
  assert.equal((await restarted.request(route, { ...input, prompt: 'different' })).status, 409);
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
  assert.equal(b.client, previous);
  assert.ok(fake.registrations.at(-1).process.closed);
  fake.onRegister = undefined;
  assert.equal((await (await request('/refresh', {})).json()).connected, true);
  assert.notEqual(b.client, previous);
});

test('unselected design requests get the current-page delivery contract through session instructions', async t => {
  const input = { ...body(), prompt: '做一张工作室开放日的入场证，上面写 OPEN STUDIO 和 14:00，留出姓名栏。' };
  const { chat, fake, id } = await runningTurn(t, {}, input);
  const client = await nativeClient(t, fake, id);
  const instructions = client.getInstructions();
  assert.match(instructions, /默认在当前 Figma 页交付.*原生可编辑部分。.*有无选区均按此默认/);
  assert.match(instructions, /无选区时.*检查 page 和子层.*空白空间与周围元素/);
  assert.match(instructions, /创作技能只返回图片或短链.*候选或素材.*继续完成.*可编辑成品/);
  await assert.rejects(fs.access(path.join(chat.cwd, 'AGENTS.md')), {code:'ENOENT'});
  const result = await client.callTool({ name:'figma_context', arguments:{} });
  assert.deepEqual(JSON.parse(result.content[0].text), {...selection,liveCanvas:'offline'});
  assert.equal(fake.prompts[0].text, input.prompt);
  assert.deepEqual(promptResources(fake.prompts[0]), []);
});

test('resuming a chat removes managed instructions and preserves user edits and prompt text', async t => {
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
  const managed = undefined;
  const custom = firstDeskmate.replace('Python', 'python');
  for (const [version, previous, expected] of [
    ['original managed file', original, managed],
    ['hand-test managed file', handTest, managed],
    ['first Deskmate managed file', firstDeskmate, managed],
    ['same-size user edit', custom, custom],
  ]) await t.test(version, async t => {
    const { b, fake, request, chat, id } = await chatFixture(t);
    const workspace = path.join(b.store.root, 'workspaces', id);
    const file = path.join(workspace, 'AGENTS.md');
    await fs.mkdir(workspace, { recursive: true });
    await fs.writeFile(file, previous);
    chat.cwd = workspace;
    const sessionId = chat.sessionId = randomUUID();
    fake.onRegister = async registration => {
      assert.equal(registration.method, 'load');
      assert.equal(registration.sessionId, sessionId);
      if(expected===undefined)await assert.rejects(fs.access(file),{code:'ENOENT'});
      else assert.equal(await fs.readFile(file, 'utf8'), expected);
    };
    const input = { ...body(), prompt: ' 把图里的天空调亮一些\n', selection: {
      ...selection, nodes: [{ id: '4:21', name: '活动页', type: 'FRAME' }],
    } };
    await request('/chats/' + id + '/turn', input);
    await until(() => fake.prompts.length === 1);
    assert.equal(fake.prompts[0].text, input.prompt);
    assert.deepEqual(promptResources(fake.prompts[0]), []);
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

test('a new ACP session ID survives unconfirmed registration and is the only ID used on retry', async t => {
  const first = await fixture(t);
  first.fake.onRegister = () => false;
  const chat = first.b.store.create();
  await first.request(`/chats/${chat.id}/turn`, body());
  await until(() => chat.state === 'failed');
  const [newSession] = first.fake.registrations.slice(1);
  assert.equal(newSession.method, 'new');
  assert.equal(chat.sessionId, newSession.sessionId);
  assert.equal(chat.cwd, newSession.cwd);
  assert.equal(chat.events.at(-1).data.mcpRegistration.reason, 'readiness-unknown');
  assert.equal(first.fake.prompts.length, 0);
  await first.close();

  const restarted = await fixture(t, { root: first.root });
  const saved = restarted.b.store.get(chat.id);
  restarted.fake.onRegister = () => false;
  await restarted.request(`/chats/${saved.id}/turn`, body());
  await until(() => saved.state === 'failed');
  assert.equal(saved.sessionId, chat.sessionId);
  assert.equal(saved.cwd, chat.cwd);
  assert.equal(restarted.fake.prompts.length, 0);
  restarted.fake.onRegister = undefined;
  await restarted.request(`/chats/${saved.id}/turn`, body());
  await until(() => restarted.fake.prompts.length === 1);
  assert.deepEqual(restarted.fake.registrations.slice(1).map(r => [r.method, r.sessionId, r.cwd, r.mcpServers.length]), [
    ['load', chat.sessionId, chat.cwd, 1], ['load', chat.sessionId, chat.cwd, 1],
  ]);
  assert.equal(restarted.fake.prompts[0].id, chat.sessionId);
  restarted.fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
  await until(() => saved.state === 'done');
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
  const { b, fake, request } = await fixture(t);
  const a = await createChat(request);
  const c = await createChat(request);
  const first = b.store.get(a.id), second = b.store.get(c.id);
  await request('/chats/' + a.id + '/turn', body());
  await request('/chats/' + c.id + '/turn', body());
  await until(() => fake.prompts.length === 2);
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
  fake.pending.get(second.sessionId)({ stopReason: 'end_turn' });
  await until(() => first.state === 'cancelled' && second.state === 'done');
  assert.equal(fake.prompts.length, 2);
});

test('native scope, permissions and replay stay bound to their original process across turns',async t=>{
  const { b, request, fake, chat, route } = await chatFixture(t);
  const first={...body(),prompt:'你好',selection:{...selection,nodes:[{id:'old-title',name:'旧标题',text:'old text'}]}};
  await request(route+'/turn',first);
  await until(()=>fake.prompts.length===1);
  const firstClient=await nativeClient(t,fake,chat.id);
  const instructions=path.join(chat.cwd,'AGENTS.md');
  await assert.rejects(fs.access(instructions),{code:'ENOENT'});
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
  await request(route+'/turn',next);
  await until(()=>fake.prompts.length===2);
  const nextClient=await nativeClient(t,fake,chat.id);
  assert.equal(fake.prompts[1].text,next.prompt);
  assert.equal(fake.prompts[1].id,sessionId);
  assert.notEqual(fake.prompts[1].process,firstProcess);
  assert.equal(firstProcess.closed,true);
  assert.equal(await fs.readFile(instructions,'utf8'),'User-owned workspace instructions');
  assert.equal(fake.registrations.at(-1).method,'load');
  const nextContext=await nextClient.callTool({name:'figma_context',arguments:{}});
  assert.deepEqual(JSON.parse(nextContext.content[0].text).nodes.map(n=>n.id),['next-title']);
  assert.equal((await firstClient.callTool({name:'figma_context',arguments:{requestId:next.requestId}})).isError,true);
  await assert.rejects(fs.readFile(configFile),{code:'ENOENT'});
  assert.equal((await fetch(config.url,{method:'POST',headers:{Authorization:'Bearer '+config.token,'X-Vizzie-Request-Id':first.requestId}})).status,401);
  firstProcess.emit('notification',{method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'stale turn'}}}});
  firstProcess.emit('request',{id:55,method:'session/request_permission',params:{sessionId,toolCall:{},options:[]}});
  assert.equal(fake.responses.find(r=>r.id===55).result.outcome.outcome,'cancelled');
  assert.ok(!chat.events.some(e=>e.data?.content?.text==='stale turn'||e.data?.content?.text==='history must not duplicate'));
  assert.equal(chat.state,'running');
});

test('a clean cancellation warms only after closure and binds the next selection and text attachment once',async t=>{
  const { b, request, fake, chat, route, id } = await chatFixture(t, { prewarm: true });
  const attachment=text=>({name:'brief.txt',mimeType:'text/plain',data:Buffer.from(text).toString('base64')});
  const first={...body(),attachments:[attachment('old brief')],selection:{...selection,nodes:[{id:'old-title'}]}};
  await request(route+'/turn',first);
  await until(()=>fake.prompts.length===1);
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
  const context=client=>client.callTool({name:'figma_context',arguments:{}});
  const write=client=>client.callTool({name:'figma_operations',arguments:{description:'Write',operations:[{op:'remove',nodeId:'old-title'}]}});
  assert.equal((await context(adapter)).isError,true);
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
  assert.deepEqual(JSON.parse((await context(adapter)).content[0].text).nodes.map(node=>node.id),['next-title']);
  assert.equal((await write(oldAdapter)).isError,true);
  assert.equal((await context(oldAdapter)).isError,true);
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
  assert.equal((await context(adapter)).isError,true);
  assert.notEqual(warmRegistration(fake).connectionId,warmed.connectionId);
});

async function finishAndPrewarm({fake, chat}, onRegister) {
  const index = fake.registrations.length;
  fake.onRegister = onRegister;
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
  await until(() => fake.registrations[index]);
  fake.onRegister = undefined;
  return fake.registrations[index];
}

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
      assert.equal((await adapter.callTool({name:'figma_context', arguments:{}})).isError, true);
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
  const { request, fake, chat, route } = bridge;
  const failed = await finishAndPrewarm(bridge, () => { throw startupError(); });
  await until(() => failed.process.closed);
  assert.equal(chat.state, 'done');
  assert.equal(chat.events.filter(e => e.kind === 'finished').length, 1);
  await request(route+'/turn', body());
  await until(() => fake.prompts.length === 2);
  assert.equal(startedRegistration(chat).transport, 'native');
  assert.equal(startedRegistration(chat).prewarmHit, false);
  const recovered = await finishAndPrewarm(bridge);
  assert.equal(recovered.sessionId, chat.sessionId);
  assert.ok(!recovered.process.closed);
});

test('failed warm configuration and cold startup cannot dispatch another prompt', async t => {
  const bridge = await runningTurn(t, { prewarm: true });
  const { request, fake, chat, route, id } = bridge;
  const warmed = await finishAndPrewarm(bridge);
  await nativeClient(t,fake,id);
  fake.onConfigure=({process})=>{if(process===warmed.process)throw Error('Warm configuration unavailable');};
  fake.onRegister=({mcpServers})=>{if(mcpServers.length)throw startupError();};
  await request(route+'/turn',body());
  await until(()=>chat.state==='failed');
  assert.equal(warmed.process.closed,true);
  assert.equal(fake.prompts.length,1);
  assert.equal(chat.events.at(-1).data.mcpRegistration.reason,'startup-failed');
  assert.equal(chat.events.filter(e=>e.kind==='started').length,1);
});

test('cancelling while configuring a claimed standby sends no prompt and does not retry',async t=>{
  const bridge = await runningTurn(t, { prewarm: true });
  const { request, fake, chat, route, id } = bridge;
  const warmed = await finishAndPrewarm(bridge);
  await nativeClient(t,fake,id);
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
  const bridge = await runningTurn(t, { prewarm: true, prewarmTtlMs: 60 });
  const { request, fake, chat, route } = bridge;
  const expired = await finishAndPrewarm(bridge);
  await until(() => expired.process.closed);
  await request(route+'/turn',body());
  await until(()=>fake.prompts.length===2);
  assert.equal(startedRegistration(chat).prewarmHit,false);
  assert.notEqual(fake.prompts[1].process,expired.process);
});

test('chat navigation, panel disconnect and unhealthy discovery retire the idle native connection',async t=>{
  const bridge = await chatFixture(t, { prewarm: true });
  const { b, request, fake, chat, route, url } = bridge;
  const other = await createChat(request);
  const peer = await canvasPeer(t,bridge);
  const finishTurn=async count=>{
    await request(route+'/turn',body());
    await until(()=>fake.prompts.length===count);
    assert.equal(startedRegistration(chat).prewarmHit,false);
    return finishAndPrewarm(bridge);
  };
  const first=await finishTurn(1);
  peer.send({type:'chat_view',chatId:other.id});
  await until(()=>first.process.closed);
  const second=await finishTurn(2);
  await peer.close();
  await until(()=>second.process.closed);
  const third=await finishTurn(3);
  b.client.emit('disconnect',Error('Agent disconnected'));
  await until(()=>third.process.closed);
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
  const context=async args=>JSON.parse((await mcp.callTool({name:'figma_context',arguments:args})).content[0].text);
  const compact=await context({});
  assert.deepEqual(Object.keys(compact).sort(),['fileKey','liveCanvas','nodes','pageId','pageName']);
  assert.deepEqual(compact.nodes.map(n=>n.id),['long','short','image']);
  assert.equal(compact.nodes[0].textPreview,title.slice(0,160));
  assert.equal(compact.nodes[0].textTruncated,true);
  assert.equal(compact.nodes[0].hasPreview,true);
  assert.equal(compact.nodes[1].textPreview,'冻结片段');
  assert.equal(compact.nodes[1].textTruncated,false);
  assert.ok(!JSON.stringify(compact).includes('assets'));
  const detail=(await context({nodeId:'long'})).node;
  assert.equal(detail.text,title);
  assert.equal(detail.textTruncated,true);
  assert.deepEqual(await fs.readFile(detail.preview.path),Buffer.from(png,'base64'));
  assert.equal((await mcp.callTool({name:'figma_context',arguments:{nodeId:'different'}})).isError,true);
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
  assert.deepEqual(await fs.readdir(path.join(legacyWorkspace,'assets')), [path.basename(attachment.path)]);
  assert.deepEqual(fake.registrations.slice(1).map(r => r.sessionId).sort(), ['legacy-a', 'legacy-b']);
  assert.ok(fake.registrations.slice(1).every(r => r.method === 'load' && r.mcpServers.length === 1));

  const [clientA, clientB] = await Promise.all([nativeClient(t, fake, first.id), nativeClient(t, fake, second.id)]);
  const context = client => client.callTool({ name: 'figma_context', arguments: {} });
  const [resultA, resultB] = await Promise.all([context(clientA), context(clientB)]);
  assert.equal(JSON.parse(resultA.content[0].text).nodes[0].id, 'first-node');
  assert.equal(JSON.parse(resultB.content[0].text).nodes[0].id, 'second-node');
  assert.equal(JSON.parse(resultA.content[0].text).pageId, 'first-page');
  assert.equal(JSON.parse(resultB.content[0].text).pageId, 'second-page');
  const asset = await request(`/chats/${first.id}/assets/${attachment.id}`);
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()), original);
  assert.equal((await request(`/chats/${second.id}/assets/${attachment.id}`)).status, 400);
  assert.equal(first.assets[attachment.id].path, attachment.path);

  const [fileA, fileB] = [turnConfig(b, first.id, requestId), turnConfig(b, second.id, requestId)];
  assert.notEqual(fileA, fileB);
  const [configA, configB] = await Promise.all([fs.readFile(fileA, 'utf8'), fs.readFile(fileB, 'utf8')]);
  await fs.writeFile(fileA, configB);
  assert.match((await context(clientA)).content[0].text, /不匹配/);
  await fs.writeFile(fileA, JSON.stringify({ ...JSON.parse(configA), requestId: randomUUID() }));
  assert.match((await context(clientA)).content[0].text, /不匹配/);
  await fs.writeFile(fileA, configA);

  await request(`/chats/${first.id}/cancel`, {requestId:first.requestId});
  await until(() => first.state === 'cancelled');
  await assert.rejects(fs.access(fileA), { code: 'ENOENT' });
  assert.equal(JSON.parse((await context(clientB)).content[0].text).pageId, 'second-page');
  assert.equal((await context(clientA)).isError, true);
  await fs.writeFile(fileA, configA, { mode: 0o600 });
  assert.match((await context(clientA)).content[0].text, /已过期/);
  fake.pending.get(second.sessionId)({ stopReason: 'end_turn' });
  await until(() => second.state === 'done');
  await assert.rejects(fs.access(fileB), { code: 'ENOENT' });
});

test('durable store isolates identities and marks interrupted tasks without resubmission',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'vd-store-'));try{const a=new DoubaoStore(root,'a');const c=a.create();c.state='running';a.event(c,'user',{text:'persist'});const reload=new DoubaoStore(root,'a');assert.equal(reload.get(c.id).state,'interrupted');assert.equal(reload.since(c.id,0).length,1);assert.equal(reload.since(c.id,1).length,0);assert.equal(new DoubaoStore(root,'b').list().length,0);}finally{await fs.rm(root,{recursive:true,force:true});}
});

test('turn validation preserves explicit target and read-only intent',()=>{
  const b=body();
  assert.equal(validateTurn(b).pageId,'1:2');
  const detached=validateTurn({...b,selection:{...selection,fileName:'Design file',detached:true}});
  assert.equal(detached.fileName,'Design file');
  assert.equal(detached.detached,true);
  assert.throws(()=>validateTurn({...b,selection:{...selection,fileKey:''}}));
});

test('maintenance refuses active native work and atomically rejects new turns until released',async t=>{
  const { b, request, fake, chat } = await runningTurn(t);
  const root=path.resolve(b.store.root,'../..'),port=b.server.address().port;
  await assert.rejects(acquireMaintenance(root,port),/仍有豆包任务/);assert.equal(chat.state,'running');
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});await until(()=>chat.state==='done');
  const release=await acquireMaintenance(root,port);assert.equal((await request(`/chats/${chat.id}/turn`,body())).status,503);await release();assert.equal((await request(`/chats/${chat.id}/turn`,body())).status,202);
});

test('an occupied but unhealthy port is not permission to stop a service',async t=>{
  const server=http.createServer((req,res)=>{res.end('not health json');});await new Promise(r=>server.listen(0,'127.0.0.1',r));t.after(()=>new Promise(r=>server.close(r)));
  await assert.rejects(acquireMaintenance('/unused',server.address().port),/健康检查失败/);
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
  const { b, fake, chat, url } = await runningTurn(t, { canvasReconnectMs: 40 }, input);
  const config=JSON.parse(await fs.readFile(turnConfig(b,chat.id,input.requestId),'utf8'));
  const pairing=await fs.readFile(path.resolve(b.store.root,'../../pairing-token'),'utf8');
  const peer=new WebSocket(url.replace('http:','ws:')+'/events');t.after(()=>peer.close());let calls=0;
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=';
  const jpeg = Buffer.from([255,216,255,217]);
  peer.on('message', async bytes => {
    const m = JSON.parse(bytes.toString());
    if (m.type === 'revoke_request') peer.send(JSON.stringify({ type: 'request_revoked', revokeId: m.revokeId }));
    if (m.type === 'ready') peer.send(JSON.stringify({ type: 'target', ...selection, protocol: CANVAS_PROTOCOL }));
    if (m.type !== 'canvas_call') return;
    calls++;
    assert.deepEqual(m.binding.nodes,[{id:'frozen-node'}]);
    if (m.operations.some(op => op.op === 'create')) { peer.close(); return; }
    if (m.operations[0].op === 'replace_image_fill') assert.equal(m.operations[0]._imageBase64,png);
    assert.ok(m.expiresAt > Date.now() && m.expiresAt <= Date.now() + 45000);
    const nodeId = '1:3';
    const results = m.operations[0].op === 'export_image_fill'
      ? [{ nodeId, fillIndex:1, image:{base64:jpeg.toString('base64')} }] : [{ nodeId }];
    if (m.operations.some(op => op.op === 'export')) {
      const received=once(peer,'message');
      peer.send(JSON.stringify({type:'canvas_export_chunk',key:m.operationKey+'/0/0',operationKey:m.operationKey,
        digest:m.digest,chatId:m.binding.chatId,requestId:m.binding.requestId,callId:m.callId,
        index:0,offset:0,total:Buffer.from(png,'base64').length,nodeId,format:'PNG',data:png}));
      const [ack]=await received;
      assert.equal(JSON.parse(ack).error,undefined);
    }
    peer.send(JSON.stringify({
      type: 'canvas_result', operationKey: m.operationKey, digest: m.digest,
      chatId: m.binding.chatId, callId: m.callId, requestId: m.binding.requestId,
      result: { fileKey: m.binding.fileKey, pageId: m.binding.pageId, results },
    }));
  });
  await new Promise(resolve=>peer.once('open',resolve));peer.send(JSON.stringify({type:'hello',token:pairing}));
  const client=await nativeClient(t,fake,chat.id);
  const syncPeer=()=>new Promise(resolve=>{peer.once('pong',resolve);peer.ping();});
  assert.ok((await client.listTools()).tools.some(t=>t.name==='figma_operations'));
  const context=await client.callTool({name:'figma_context',arguments:{}});assert.equal(JSON.parse(context.content[0].text).pageId,selection.pageId);
  const args={callId:randomUUID(),operations:[{op:'inspect',nodeId:'page'}],description:'test transport'};
  peer.send(JSON.stringify({type:'target',...selection,protocol:CANVAS_PROTOCOL-1}));await syncPeer();
  const stale=await client.callTool({name:'figma_operations',arguments:{...args,operations:[
    {op:'set',nodeId:'1:3',props:{name:'Must remain untouched'}},
    {op:'export_image_fill',nodeId:'1:3'},
  ]}});
  assert.equal(stale.isError,true);assert.match(stale.content[0].text,/协议不匹配/);assert.equal(calls,0);
  peer.send(JSON.stringify({type:'target',...selection,pageId:'different-page',protocol:CANVAS_PROTOCOL}));await syncPeer();
  const drift=await client.callTool({name:'figma_operations',arguments:args});assert.equal(drift.isError,true);assert.match(drift.content[0].text,/原页面/);assert.equal(calls,0);
  peer.send(JSON.stringify({type:'target',...selection,protocol:CANVAS_PROTOCOL}));await syncPeer();
  const first=await client.callTool({name:'figma_operations',arguments:args});assert.equal(first.isError,undefined);
  const retry=await client.callTool({name:'figma_operations',arguments:args});assert.equal(retry.content[0].text,first.content[0].text);assert.equal(calls,1);
  assert.equal(chat.events.find(e=>e.kind==='canvas_started').data.writes,false);
  const conflict=await client.callTool({name:'figma_operations',arguments:{...args,operations:[{op:'fonts'}]}});assert.equal(conflict.isError,true);
  const exportArgs = { callId: randomUUID(), description: 'Retain check image', operations: [{ op: 'export', nodeId: '1:3' }] };
  const checkImage = await client.callTool({ name: 'figma_operations', arguments: exportArgs });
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
  const missingAsset = await client.callTool({ name:'figma_operations', arguments:replaceArgs });
  assert.equal(missingAsset.isError,true);
  assert.match(missingAsset.content[0].text,/未找到图片/);
  assert.equal(calls,2);
  replaceArgs.operations[0].assetId = images[1].id;
  const replaced = await client.callTool({ name:'figma_operations', arguments:replaceArgs });
  assert.equal(replaced.isError,undefined);
  assert.equal(calls,3);
  const replacement = chat.events.find(e=>e.kind==='canvas_started'&&e.data.callId===replaceArgs.callId);
  assert.equal(replacement.data.writes,true);

  const exportFillArgs = { callId:randomUUID(), description:'Read original image', operations:[{
    op:'export_image_fill', nodeId:'1:3', fillIndex:1,
  }] };
  const source = await client.callTool({ name:'figma_operations', arguments:exportFillArgs });
  assert.equal(source.isError,undefined);
  const {asset}=JSON.parse(source.content[0].text).results[0];
  assert.equal(asset.name,'Figma-1:3-fill-1.jpeg');
  assert.equal(asset.mimeType,'image/jpeg');
  assert.deepEqual(await fs.readFile(asset.path),jpeg);
  const exported = chat.events.find(e=>e.kind==='canvas_started'&&e.data.callId===exportFillArgs.callId);
  assert.equal(exported.data.writes,false);
  assert.equal(calls,4);

  const noEdit={callId:randomUUID(),description:'empty property update',operations:[{op:'set',nodeId:'1:3',props:{}}]};
  assert.equal((await client.callTool({name:'figma_operations',arguments:noEdit})).isError,undefined);
  assert.equal(chat.events.find(e=>e.kind==='canvas_started'&&e.data.callId===noEdit.callId).data.writes,false);
  const lost={callId:randomUUID(),description:'dropped write',operations:[{op:'create',type:'FRAME',deliverable:true}]};
  const interrupted=await client.callTool({name:'figma_operations',arguments:lost});
  assert.equal(interrupted.isError,true);
  const matching=chat.events.filter(e=>e.data.callId===lost.callId);
  assert.deepEqual(matching.map(e=>e.kind),['canvas_started','canvas_finished']);
  assert.equal(matching[0].data.writes,true);
  assert.equal(matching[1].data.state,'unknown');
  const lostRetry=await client.callTool({name:'figma_operations',arguments:lost});
  assert.equal(lostRetry.isError,true);assert.equal(calls,6);
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});await until(()=>chat.state==='done');
  assert.equal((await client.callTool({name:'figma_context',arguments:{}})).isError,true);
  assert.equal((await fetch(config.url,{method:'POST',headers:{Authorization:'Bearer '+config.token,'X-Vizzie-Request-Id':input.requestId}})).status,401);
});

test('reconnection checks unresolved writes only on the original target, without replaying the tool',async t=>{
  const bridge = await runningTurn(t);
  const { b, id, input, chat, fake, request } = bridge;
  const client=await nativeClient(t,fake,id);
  const original=await canvasPeer(t,bridge,selection,null);
  const writeArgs={callId:randomUUID(),description:'Lost write',operations:[
    {op:'create',type:'FRAME',deliverable:true},{op:'inspect',nodeId:'page'},
  ]};
  const readArgs={callId:randomUUID(),description:'Lost read',operations:[{op:'inspect',nodeId:'page'}]};
  const call=arguments_=>client.callTool({name:'figma_operations',arguments:arguments_});
  const write=call(writeArgs);
  const read=call(readArgs);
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
  assert.match((await call(writeArgs)).content[0].text,/原工具输出未保留/);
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
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
  await until(()=>chat.state==='done');
  assert.equal(fake.prompts.length,1);
  assert.equal(await fs.stat(turnConfig(b,id,input.requestId)).catch(error=>error.code),'ENOENT');
});

for(const inFlight of [false,true])test(`late canvas success requests one fresh receipt ${inFlight?'behind an in-flight lookup':'after unavailable'}`,async t=>{
  const bridge = await runningTurn(t);
  const { b, id, input, chat, fake } = bridge;
  const client=await nativeClient(t,fake,id);
  const original=await canvasPeer(t,bridge,selection);
  const args={callId:randomUUID(),description:'Late write',operations:[{op:'create',type:'FRAME',deliverable:true}]};
  const call=()=>client.callTool({name:'figma_operations',arguments:args});
  const write=call();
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
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
  await until(()=>chat.state==='done');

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
  const saved=JSON.parse(await fs.readFile(path.join(b.store.root,id+'.json'),'utf8'));
  assert.equal(saved.toolReceipts[operationKey].state,'done');
  assert.deepEqual(saved.events.filter(e=>e.kind==='canvas_finished'&&e.data.state==='done').map(e=>e.data),
    [{callId,state:'done',reconciled:true,result}]);
  assert.equal((await call()).isError,true);
  assert.equal(chat.state,'done');
  assert.equal(await fs.stat(turnConfig(b,id,input.requestId)).catch(error=>error.code),'ENOENT');
  assert.deepEqual([original.calls().length,peer.calls().length,proofPeer.calls().length],[1,0,0]);
});

test('restart recovers only journaled pending writes and rejects incomplete or stale receipt proofs',async t=>{
  const first=await fixture(t);
  const older=randomUUID(),latest=randomUUID();
  const chat=first.b.store.create();
  const binding={...selection,chatId:chat.id,requestId:older};
  chat.state='running';chat.requestId=latest;
  chat.requests={[older]:{state:'done'},[latest]:{state:'running'}};
  chat.toolReceipts={};
  function persisted(state,{writes=true,started=true,tenantId='1234',operationCount}={}){
    const callId=randomUUID(),digest='a'.repeat(64),operationKey=`${tenantId}/${chat.id}/${older}/${callId}`;
    chat.toolReceipts[operationKey]={state,digest,requestId:older,expiresAt:1,operationCount};
    if(started)first.b.store.event(chat,'canvas_started',{callId,binding,writes},older);
    return callId;
  }
  const recover=persisted('pending',{operationCount:2});
  const unavailable=persisted('unknown'); // Existing history does not have an operation count.
  persisted('pending',{writes:false});
  persisted('pending',{started:false});
  persisted('pending',{tenantId:'other-tenant'});
  persisted('done');
  persisted('failed');
  first.b.store.save(chat);
  await first.close();
  const other=await fixture(t,{root:first.root,identity:'other-tenant'});
  const otherPeer=await canvasPeer(t,other,selection);
  assert.equal(otherPeer.lookups().length,0);
  const restart=await fixture(t,{root:first.root});
  const saved=restart.b.store.get(chat.id);
  assert.equal(saved.state,'interrupted');
  const peer=await canvasPeer(t,restart,selection);
  async function answerVisit(answer){
    const seen=new Set();
    for(let count=0;count<2;count++){
      await until(()=>peer.lookups().some(lookup=>!seen.has(lookup.callId)&&lookup.lookupId!==answers.get(lookup.callId)));
      const lookup=peer.lookups().find(lookup=>!seen.has(lookup.callId)&&lookup.lookupId!==answers.get(lookup.callId));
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
  const again=await fixture(t,{root:first.root});
  const reconnected=await canvasPeer(t,again,selection);
  assert.deepEqual(reconnected.lookups().map(message=>message.callId),[unavailable]);
  assert.equal(again.b.store.get(chat.id).events.filter(e=>e.kind==='canvas_finished').length,1);
});


test('canvas batch identities distinguish STDIO delivery, separate tool calls, and compatibility clients',async t=>{
  const { b, fake, request, url, root, input, chat } = await runningTurn(t);
  const config=JSON.parse(await fs.readFile(turnConfig(b,chat.id,input.requestId),'utf8'));
  const token=await fs.readFile(path.join(root,'pairing-token'),'utf8');
  const peer=new WebSocket(url.replace('http:','ws:')+'/events');
  t.after(()=>peer.close());
  const batches=[];
  let release;
  peer.on('message',data=>{
    const message=JSON.parse(data.toString());
    if(message.type==='ready')peer.send(JSON.stringify({type:'target',...selection,protocol:CANVAS_PROTOCOL}));
    if(message.type==='revoke_request')peer.send(JSON.stringify({type:'request_revoked',revokeId:message.revokeId}));
    if(message.type!=='canvas_call')return;
    batches.push(message);
    const {operationKey,digest,callId,binding,operations}=message;
    const finish=()=>peer.send(JSON.stringify({
      type:'canvas_result',operationKey,digest,chatId:binding.chatId,requestId:binding.requestId,callId,
      result:{fileKey:binding.fileKey,pageId:binding.pageId,results:[{nodeId:'result-'+batches.indexOf(message)}]},
    }));
    if(operations[0].op==='create'){peer.close();return;}
    if(operations[0].nodeId==='wait')release=finish;
    else finish();
  });
  await once(peer,'open');
  peer.send(JSON.stringify({type:'hello',token}));
  await once(peer,'message');
  const pong=once(peer,'pong');peer.ping();await pong;

  const registration=fake.registrations.at(-1).mcpServers[0];
  const wire=await nativeWire(t,registration);
  const args={description:'Inspect page',operations:[{op:'inspect',nodeId:'page'}]};
  const injected=randomUUID();
  const initial=await wire.call(10,args,{[CANVAS_CALL_ID_META]:injected});
  assert.equal(initial.isError,undefined);
  assert.equal(batches.length,1);
  const first=batches[0].callId;
  assert.match(first,/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.notEqual(first,injected);
  assert.ok(batches[0].operationKey.endsWith('/'+input.requestId+'/'+first));
  assert.deepEqual(await wire.call(10,args),initial);
  assert.equal(batches.length,1);
  const conflict=await wire.call(10,{...args,operations:[{op:'fonts'}]});
  assert.equal(conflict.isError,true);
  assert.match(conflict.content[0].text,/已绑定其他操作/);
  assert.equal(batches.length,1);

  const other=await nativeWire(t,registration);
  await Promise.all([wire.call('10',args),wire.call(11,args),other.call(10,args)]);
  assert.equal(batches.length,4);
  assert.equal(new Set(batches.map(batch=>batch.callId)).size,4);

  const waiting={...args,operations:[{op:'inspect',nodeId:'wait'}]};
  await wire.sendCall('pending',waiting);
  await until(()=>Boolean(release));
  await wire.sendCall('pending',waiting);
  const pending=(await wire.receive('pending')).result;
  assert.equal(pending.isError,true);
  assert.match(pending.content[0].text,/尚未确认/);
  assert.equal(batches.length,5);
  release();
  const completed=(await wire.receive('pending')).result;
  assert.equal(completed.isError,undefined);
  assert.deepEqual(await wire.call('pending',waiting),completed);
  assert.equal(batches.length,5);

  const post=async(method,params)=>{
    const response=await fetch(config.url,{
      method:'POST',
      headers:{
        Authorization:'Bearer '+config.token,'X-Vizzie-Request-Id':input.requestId,
        'Content-Type':'application/json',Accept:'application/json, text/event-stream',
      },
      body:JSON.stringify({jsonrpc:'2.0',id:10,method,params}),
    });
    assert.equal(response.status,200);
    return (await response.json()).result;
  };
  const direct=(args,meta)=>post('tools/call',{
    name:'figma_operations',arguments:args,...(meta?{_meta:meta}:{}),
  });
  const privateList=await post('tools/list',{});
  assert.deepEqual(privateList.tools.find(tool=>tool.name==='figma_operations').inputSchema.required,
    ['operations','description','callId']);
  const unbound=await Promise.all([direct(args),direct(args)]);
  assert.ok(unbound.every(result=>result.isError&&/缺少画布桥接调用标识/.test(result.content[0].text)));
  assert.equal(batches.length,5);
  const legacy={...args,callId:randomUUID()};
  const legacyResult=await direct(legacy);
  assert.deepEqual(await direct(legacy),legacyResult);
  assert.equal(batches.length,6);
  assert.equal(batches.at(-1).callId,legacy.callId);
  const invalid=await direct(args,{[CANVAS_CALL_ID_META]:null});
  assert.equal(invalid.isError,true);
  const disagreement=await direct(legacy,{[CANVAS_CALL_ID_META]:randomUUID()});
  assert.match(disagreement.content[0].text,/ID 冲突/);
  assert.equal(batches.length,6);

  const unknown={...args,operations:[{op:'create',type:'FRAME'}]};
  const finish=nativeOperation(fake.prompts[0],unknown);
  assert.equal((await wire.call('unknown',unknown)).isError,true);
  finish();
  const unknownId=batches.at(-1).callId;
  assert.equal(chat.toolReceipts[batches.at(-1).operationKey].state,'unknown');
  const replay=await wire.call('unknown',unknown);
  assert.match(replay.content[0].text,/尚未确认/);
  assert.equal(batches.length,7);
  assert.ok(chat.events.some(event=>event.kind==='canvas_finished'&&event.data.callId===unknownId));

  await request(`/chats/${chat.id}/cancel`,{requestId:input.requestId});
  await until(()=>chat.state==='cancelled');
  assert.equal((await wire.call(10,args)).isError,true);
  assert.equal(batches.length,7);
  assert.ok(chat.events.filter(event=>event.kind==='mcp'&&event.data.name==='figma_operations')
    .some(event=>JSON.stringify(event.data.arguments)===JSON.stringify(args)&&!Object.hasOwn(event.data,'_meta')));
});

test('a full chat cancels only its native task, records a terminal error, and leaves others usable',async t=>{
  const {b,fake,request}=await fixture(t,{eventLimit:24});const a=await createChat(request),other=await createChat(request);
  await request(`/chats/${a.id}/turn`,body());await request(`/chats/${other.id}/turn`,body());await until(()=>fake.prompts.length===2);
  const emit=id=>fake.emit('notification',{method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'increment'}}}});
  assert.doesNotThrow(()=>{for(let i=0;i<30;i++)emit(b.store.get(a.id).sessionId);});await until(()=>b.store.get(a.id).state==='cancelled');
  const full=b.store.get(a.id);assert.ok(full.events.length<=24);assert.match(full.events.find(e=>e.kind==='finished').data.error,/上限/);assert.equal(b.store.get(other.id).state,'running');
  emit(b.store.get(other.id).sessionId);assert.equal(b.store.get(other.id).events.at(-1).data.content.text,'increment');
  const count=fake.prompts.length;assert.equal((await request(`/chats/${a.id}/turn`,body())).status,409);assert.equal(full.state,'cancelled');assert.equal(fake.prompts.length,count);
  const next=await createChat(request);assert.equal((await request(`/chats/${next.id}/turn`,body())).status,202);await until(()=>fake.prompts.length===3);
  await request(`/chats/${other.id}/cancel`,{requestId:b.store.get(other.id).requestId});await request(`/chats/${next.id}/cancel`,{requestId:b.store.get(next.id).requestId});await until(()=>b.store.get(other.id).state==='cancelled'&&b.store.get(next.id).state==='cancelled');
});

test('incomplete selection is rejected and long text is explicitly marked as an excerpt',()=>{
  assert.throws(()=>validateTurn({...body(),prompt:'x'.repeat(32001)}),/32,000/);
  assert.throws(()=>validateTurn({...body(),selection:{...selection,total:13,nodes:[]}}),/最多可选 12/);
  assert.throws(()=>validateTurn({...body(),selection:{...selection,total:1,nodes:[]}}),/未能读取完整选区/);
  assert.throws(()=>validateTurn({...body(),selection:{...selection,nodes:Array.from({length:13},(_,i)=>({id:String(i)}))}}),/最多可选 12/);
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

test('pairing scopes the installed skill catalog to each panel and the current user', async t => {
  const fake = new FakeACP();
  let availableCommands = [];
  fake.onRegister = ({ process, sessionId }) => {
    process.emit('notification', { method: 'session/update', params: { sessionId,
      update: { sessionUpdate: 'available_commands_update', availableCommands },
    } });
  };
  const inspected = [];
  const { request, root, url } = await fixture(t, { fake, discoverTeam: (user, commands, _, name) => {
    inspected.push({ user, name });
    return discoverTeamPackage(user, commands, path.join(root, 'doubao'), name);
  } });
  const teamA = 'example-team-a', teamB = 'example-team-b';
  const capabilities = async name => (await request('/capabilities', undefined, name ? teamHeader(name) : {})).json();
  const refresh = async name => (await request('/refresh', {}, name ? teamHeader(name) : {})).json();
  async function install(user, name, skill) {
    const workspace = path.join(root, 'doubao', 'agent_mode', user, 'workspace');
    const plugin = path.join(workspace, 'plugins', name);
    const cached = path.join(plugin, 'skills', skill);
    const runtime = path.join(workspace, '.user_skills', skill);
    await fs.mkdir(cached, { recursive: true });
    await fs.writeFile(path.join(plugin, 'plugin.json'), JSON.stringify({ name, version: '0.2.4' }));
    await fs.writeFile(path.join(cached, 'SKILL.md'), '# Example skill\n');
    await fs.cp(cached, runtime, { recursive: true });
  }

  const preflight = await fetch(url + '/capabilities', { method: 'OPTIONS', headers: {
    Origin: 'null', 'Access-Control-Request-Method': 'GET',
    'Access-Control-Request-Headers': `authorization, ${skillPackageHeader.toLowerCase()}`,
  } });
  assert.equal(preflight.status, 200);
  assert.equal(preflight.headers.get('Access-Control-Allow-Origin'), 'null');
  assert.ok(preflight.headers.get('Access-Control-Allow-Headers').includes(skillPackageHeader));
  assert.equal((await fetch(url + '/capabilities', { headers: teamHeader(teamA) })).status, 401);
  assert.equal((await request('/capabilities', undefined, { ...teamHeader(teamA), Origin: 'https://example.test' })).status, 403);
  for (const invalid of ['', 'a,b', '../example-team-a', 'https://example.test/', 'a'.repeat(129)]) {
    assert.equal((await request('/capabilities', undefined, teamHeader(invalid))).status, 400);
  }
  const health = await (await fetch(url + '/health', { headers: teamHeader(teamA) })).json();
  assert.equal(health.team, undefined);
  const generic = await capabilities();
  assert.equal(generic.teamSkillProtocol, 1);
  assert.equal(generic.team.status, 'unconfigured');
  assert.deepEqual(inspected, []);

  assert.equal((await capabilities(teamA)).team.status, 'missing');
  await Promise.all([install('1234', teamA, 'check'), install('5678', teamB, 'inspect')]);
  assert.equal((await capabilities(teamA)).team.status, 'unavailable');
  availableCommands = [{ name: 'check' }, { name: 'inspect' }];
  const [first, second, plain] = await Promise.all([refresh(teamA), refresh(teamB), refresh()]);
  assert.equal(first.team.status, 'ready');
  assert.equal(first.team.packages[0].name, teamA);
  assert.deepEqual(first.team.packages[0].skills.map(skill => skill.name), ['check']);
  assert.equal(second.team.status, 'missing');
  assert.deepEqual(plain.team, generic.team);

  await install('1234', teamB, 'inspect');
  const reconnected = await capabilities(teamB);
  assert.equal(reconnected.team.status, 'ready');
  assert.deepEqual(reconnected.team.packages[0].skills.map(skill => skill.name), ['inspect']);
  assert.deepEqual((await capabilities(teamA)).team, first.team);
  assert.deepEqual((await capabilities()).team, generic.team);
  assert.ok(inspected.every(call => call.user === '1234' && [teamA, teamB].includes(call.name)));
  assert.doesNotMatch(JSON.stringify(first.team),/SKILL\.md|entryFile/);
  const {id}=await createChat(request);
  const input={...body(),skill:'check',prompt:'原文',attachments:[{name:'brief.txt',mimeType:'text/plain',data:'eA=='}]};
  assert.equal((await request('/chats/'+id+'/turn',input,teamHeader(teamA))).status,202);
  await until(()=>fake.prompts.length===1);
  const prompt=fake.prompts[0];
  assert.equal(prompt.text,'/check 原文');
  assert.deepEqual(promptResources(prompt).map(r=>r.name),['brief.txt']);
  const file=path.join(root,'doubao','agent_mode','1234','workspace','plugins',teamA,'skills','check','SKILL.md');
  prompt.process.emit('request',{method:'fs/read_text_file',id:101,params:{sessionId:prompt.id,path:file}});
  await until(()=>fake.responses.some(r=>r.id===101));
  assert.ok(fake.responses.find(r=>r.id===101).error);
});

test('native account verification rejects changed accounts and keeps probe diagnostics local', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-account-'));
  const accountFile = path.join(root, 'account');
  const windows = process.platform === 'win32';
  const binary = path.join(root, windows ? 'doubao.cmd' : 'doubao');
  const launcher = windows ? path.join(root, 'node_modules', '@bytedance', 'doubao-cli', 'scripts', 'run.cjs') : binary;
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  await fs.writeFile(launcher, `#!/usr/bin/env node
    if (process.argv[2] !== 'auth' || process.argv[3] !== 'status') process.exit(1);
    const value = require('node:fs').readFileSync(${JSON.stringify(accountFile)}, 'utf8');
    if (/^\\d+$/.test(value)) process.stdout.write('User ID: ' + value);
    else {
      process.stderr.write(value);
      process.exitCode = 1;
    }
  `, { mode: 0o755 });
  await fs.writeFile(accountFile, '1234');
  const inspected = [];
  const bridge = await fixture(t, { binary, identity: undefined, discoverTeam: async user => {
    inspected.push(user);
    return { status: 'ready', packages: [{ skills: [{ name: 'previous-account-fixture' }] }] };
  } });
  const { request, fake } = bridge;
  const header = teamHeader('example-team');
  assert.equal((await (await request('/capabilities', undefined, header)).json()).team.status, 'ready');
  await fs.writeFile(accountFile, '5678');
  for (const requestArgs of [['/capabilities', undefined], ['/refresh', {}]]) {
    const changed = await request(...requestArgs, header);
    assert.equal(changed.status, 400);
    const result = await changed.json();
    assert.equal(result.issue, 'account_changed');
    assert.match(result.error, /账号已切换/);
    assert.equal(result.team, undefined);
  }

  const diagnostic = 'private-account-probe-fixture';
  const safeMessage = '无法确认豆包当前登录身份。请在豆包工作中确认已登录后重试。';
  const assertRedacted = value => {
    assert.ok(!value.includes(diagnostic), 'native stderr must stay private');
    assert.ok(!value.includes('vd-account-'), 'native binary path must stay private');
  };
  await fs.writeFile(accountFile, diagnostic);
  for (const requestArgs of [['/capabilities', undefined], ['/refresh', {}]]) {
    const response = await request(...requestArgs, header);
    assert.equal(response.status, 200, 'a transient account probe must preserve the connector connection');
    const result = await response.text();
    assertRedacted(result);
    const { connected, team, teamSkillProtocol } = JSON.parse(result);
    assert.equal(connected, true);
    assert.equal(teamSkillProtocol, 1);
    assert.deepEqual(team, { status: 'unavailable', packages: [], issue: 'account_unavailable', message: safeMessage });
  }

  const peer = await canvasPeer(t, bridge);
  const { id } = await createChat(request);
  const route = `/chats/${id}`;
  const input = { ...body(), skill: 'check' };
  assert.equal((await request(route + '/turn', input, header)).status, 202);
  await until(() => peer.messages.some(message => message.event?.kind === 'finished'));
  const finished = peer.messages.find(message => message.event?.kind === 'finished').event;
  assertRedacted(JSON.stringify(finished));
  assert.equal(finished.data.state, 'failed');
  assert.equal(finished.data.error, safeMessage);
  const history = await (await request(route + '/events')).text();
  assertRedacted(history);
  assert.ok(history.includes(safeMessage));
  assert.equal(fake.prompts.length, 0);
  assert.deepEqual(inspected, ['1234']);
  await fs.writeFile(accountFile, '1234');
  const recovered = await request('/refresh', {}, header);
  assert.equal(recovered.status, 200);
  assert.equal((await recovered.json()).team.status, 'ready');
  assert.deepEqual(inspected, ['1234', '1234']);
});

test('retries bind the selected skill to its package without disclosing the package in shared events', async t => {
  const teamA = 'example-team-a', teamB = 'example-team-b';
  const { b, fake, request, root, url } = await fixture(t, { discoverTeam: async (_user, _commands, _root, name) => ({
    status: 'ready', packages: [{ source:'native', name, version: '0.2.4', skills: [{ name: 'check', available: true, verified: true, packageHash: 'example-hash' }] }],
  }) });
  const peer = await canvasPeer(t, { url, root });
  assert.deepEqual(peer.messages[0], { type: 'ready' });
  const unpaired = new WebSocket(url.replace('http:', 'ws:') + '/events', { headers: teamHeader(teamA), origin: 'null' });
  t.after(() => unpaired.close());
  await once(unpaired, 'open');
  const rejected = once(unpaired, 'close');
  unpaired.send(JSON.stringify({ type: 'hello', token: 'wrong' }));
  await rejected;

  const { id } = await createChat(request);
  const route = `/chats/${id}`;
  const input = { ...body(), skill: 'check', expectedTeamVersion: '0.2.4', expectedSkillHash: 'example-hash' };
  assert.equal((await request(route + '/turn', input)).status, 400);
  assert.equal((await request(route + '/turn', input, teamHeader(teamA))).status, 202);
  await until(() => fake.prompts.length === 1);
  assert.equal(fake.prompts[0].text, '/check '+input.prompt);
  assert.deepEqual(promptResources(fake.prompts[0]), []);
  assert.equal((await request(route + '/turn', input, teamHeader(teamA))).status, 200);
  assert.equal((await request(route + '/turn', input, teamHeader(teamB))).status, 409);
  assert.equal((await request(route + '/turn', input)).status, 409);
  const chat = b.store.get(id);
  fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
  await until(() => peer.messages.some(message => message.event?.kind === 'finished'));
  const history = await (await request(route + '/events')).json();
  assert.doesNotMatch(JSON.stringify([peer.messages, history, chat]), /example-team-[ab]|cachedTeamVersion|"kind":"team"/);

  const plain = body();
  assert.equal((await request(route + '/turn', plain)).status, 202);
  assert.equal((await request(route + '/turn', plain, teamHeader(teamB))).status, 200);
  await until(() => fake.prompts.length === 2);
  assert.equal(fake.prompts[1].text, plain.prompt);
  fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
  await until(() => chat.state === 'done');
});

test('a partial team package validates the selected skill again before each native prompt',async t=>{
  const a={name:'A',available:true,verified:true,packageHash:'a'};
  const bSkill={name:'B',available:true,verified:false,packageHash:'b',reason:'待同步'};
  const pkg={source:'native',version:'0.2.4',skills:[a,bSkill]};
  const {b,fake,request}=await fixture(t,{discoverTeam:async()=>({status:bSkill.verified?'ready':'partial',packages:[pkg]})});
  const chat=await createChat(request);
  async function submit(skill,hash,version,expectedError){
    const previous=fake.prompts.length;
    await request(`/chats/${chat.id}/turn`,{...body(),skill,expectedTeamVersion:version,expectedSkillHash:hash},teamHeader('example-team'));
    if(expectedError){
      await until(()=>b.store.get(chat.id).state==='failed');
      assert.match(b.store.get(chat.id).events.filter(e=>e.kind==='finished').at(-1).data.error,expectedError);
      assert.equal(fake.prompts.length,previous);
    }else{
      await until(()=>fake.prompts.length===previous+1);
      assert.equal(fake.prompts.at(-1).text,'/'+skill+' '+body().prompt);
      assert.deepEqual(promptResources(fake.prompts.at(-1)),[]);
      fake.pending.get(b.store.get(chat.id).sessionId)({stopReason:'end_turn'});
      await until(()=>b.store.get(chat.id).state==='done');
    }
  }
  await submit('A','a',pkg.version);
  await submit('B','b',pkg.version,/待同步/);
  bSkill.verified=true;
  await submit('B','b',pkg.version);
  await submit('A','old',pkg.version,/刷新/);
  await submit('A','a','old',/刷新/);
});

test('skill turns enforce the minimum skill version independently of the selected digest and retry ID', async t => {
  const pkg = { source:'native', version: '0.3.9', skills: [{ name: 'check', available: true, verified: true, packageHash: 'hash' }] };
  const { b, fake, request } = await fixture(t, {
    discoverTeam: async () => ({ status: 'partial', packages: [pkg] }),
  });
  const { id } = await createChat(request);
  const send = input => request('/chats/' + id + '/turn', input, teamHeader('demo'));
  const skill = { skill: 'check', expectedSkillHash: 'hash', minimumSkillVersion: '0.3.10' };
  const input = { ...body(), ...skill, expectedTeamVersion: pkg.version };
  assert.equal((await send(input)).status, 202);
  const chat = b.store.get(id);
  await until(() => chat.state === 'failed' || fake.prompts.length);
  assert.equal(fake.prompts.length, 0);
  assert.match(chat.events.findLast(e => e.kind === 'finished').data.error, /0\.3\.10/);
  assert.equal((await send(input)).status, 200);
  assert.equal((await send({ ...input, minimumSkillVersion: '0.3.9' })).status, 409);
  assert.equal((await send({ ...body(), ...skill, minimumSkillVersion: 'invalid' })).status, 400);
  for (const version of [undefined, '0.3.10', '0.4.0']) {
    if (version) pkg.version = version;
    assert.equal((await send({ ...body(), ...(version ? skill : {}) })).status, 202);
    await until(() => fake.pending.has(chat.sessionId));
    fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
    await until(() => chat.state === 'done');
  }
  assert.deepEqual(fake.prompts.map(p=>p.text.startsWith('/check ')), [false, true, true]);
});

test('fresh VD chats start without permission escalation and preserve subsequent user choices and legacy history', async t => {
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
    native.pending.get(saved.sessionId)({stopReason:'end_turn'});
    await until(() => b.store.get(chat.id).state === 'done');
  }
  const first = await create();
  assert.equal(first.permissionMode, 'ask_always');
  assert.equal((await (await request('/chats/' + first.id)).json()).permissionMode, 'ask_always');
  await turn(first, 'ask_always');
  await turn(first, 'always_allow', 'always_allow');
  await turn(first, 'always_allow');
  await turn(first, 'ask_risky', 'ask_risky');
  await turn(first, 'ask_risky');
  assert.equal((await create()).permissionMode, 'ask_always');

  const legacy = b.store.create();
  await turn(legacy, 'ask_always');
  supported = ['ask_always', 'ask_risky'];
  await request('/refresh', {});
  const limited = await create();
  assert.equal(limited.permissionMode, 'ask_always');
  await turn(limited, 'ask_always');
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
  const { b, fake, request, root, close } = await fixture(t);
  const chat = b.store.get((await createChat(request)).id);
  const route = `/chats/${chat.id}/files`;
  const readListing = async () => (await request(route)).json();

  async function deliver(content) {
    const input = body();
    assert.equal((await request(`/chats/${chat.id}/turn`, input)).status, 202);
    await until(() => fake.pending.has(chat.sessionId) && chat.state === 'running');
    const file = path.join(chat.cwd, 'report.csv');
    await fs.writeFile(file, content);
    fake.emit('notification', { method: 'session/update', params: {
      sessionId: chat.sessionId, update: {
        sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text: 'report.csv\n\nPath: ' + file },
      },
    } });
    const finish = fake.pending.get(chat.sessionId);
    fake.pending.delete(chat.sessionId);
    finish({ stopReason: 'end_turn' });
    await until(() => chat.state === 'done');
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
  const {cwd,sessionId}=chat;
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
  fake.pending.get(sessionId)({stopReason:'end_turn'});
  await until(()=>chat.state==='done');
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

test('connector maintenance has a paired version-only endpoint independent from chats and canvas', async t => {
  const {request,url,b,root}=await fixture(t);
  assert.equal((await fetch(url+'/connector-update')).status,401);
  assert.deepEqual(await (await request('/connector-update')).json(),{phase:'idle',updateProtocol:2,backgroundUpdate:true});
  assert.equal((await fetch(url+'/connector-update/open',{method:'POST',body:JSON.stringify({destination:'storage'})})).status,401);
  assert.equal((await request('/connector-update/open')).status,405);
  assert.equal((await request('/connector-update/open',{destination:'https://example.com/'})).status,400);
  assert.equal((await request('/connector-update/open',{destination:'storage',url:'https://example.com/'})).status,400);
  assert.equal((await request('/connector-update',{version:'0.2.18',path:'/arbitrary'})).status,400);
  const invalid=await request('/connector-update',{version:'not a version'});
  assert.equal(invalid.status,409);
  assert.equal((await invalid.json()).issue,'release_changed');
  assert.equal((await request('/connector-update',{version:'1.2.3',recovery:{issue:'doubao_login',attemptId:'invalid'}})).status,400);
  const id=randomUUID(),version='1.2.3';
  await fs.writeFile(path.join(root,'connector-update.json'),JSON.stringify({id,version,phase:'failed',issue:'access_denied',
    error:'private-token-must-stay-local',previousFailure:{issue:'access_denied',count:1}}));
  const failed=await(await request('/connector-update')).json();
  assert.equal(failed.updateProtocol,2);
  assert.equal(failed.attemptId,id);
  assert.equal(failed.failureCount,2);
  assert.equal(failed.issue,'access_denied');
  assert.doesNotMatch(JSON.stringify(failed),/private-token/);
  const stale=await request('/connector-update',{version,recovery:{issue:'doubao_login',attemptId:id}});
  assert.deepEqual(await stale.json(),failed);
  const unrelated=await request('/connector-update',{version,recovery:{issue:'access_denied',attemptId:randomUUID()}});
  assert.deepEqual(await unrelated.json(),failed);
  await fs.writeFile(path.join(root,'connector-update.json'),'{private-token-malformed-record');
  const damaged=await request('/connector-update');
  assert.equal(damaged.status,409);
  const safe=await damaged.json();assert.equal(safe.issue,'local_problem');
  assert.equal(safe.updateProtocol,2);
  assert.doesNotMatch(JSON.stringify(safe),/private-token/);
  assert.equal(b.store.list().length,0);
});

test('paired release lookup is independent from design tasks and reads only the fixed catalog', async t => {
  const {request,url,b}=await fixture(t);
  const version='1.2.3',commit='a'.repeat(40),sha256='b'.repeat(64),size=55;
  const name='vizzie-deskmate-doubao-'+version+'.zip';
  const assetUrl='https://github.com/aj14n/vizzie-deskmate/releases/download/v'+version+'/'+name;
  const fetchLocal=globalThis.fetch;
  let calls=0;
  const tagged=assetUrl.replace(name,'vizzie-release.json');
  let upstream=()=>Response.redirect(tagged);
  t.mock.method(globalThis,'fetch',async (target,options)=>{
    if(target.startsWith(url+'/'))return fetchLocal(target,options);
    calls++;
    if(target===tagged)return Response.json({version,commit,sha256,size});
    if(target===assetUrl){
      assert.equal(options.method,'HEAD');
      return new Response(null,{headers:{'content-length':String(size)}});
    }
    assert.equal(target,releaseFeed);
    assert.equal(options.credentials,'omit');
    assert.equal(options.headers,undefined);
    return upstream();
  });
  assert.equal((await (await request('/capabilities')).json()).releaseManifestProtocol,1);
  assert.equal((await fetch(url+'/connector-release')).status,401);
  assert.equal((await request('/connector-release',{})).status,405);
  assert.equal((await request('/connector-release?url=https://example.test/')).status,400);
  assert.equal(calls,0);
  assert.deepEqual(await(await request('/connector-release')).json(),{connector:{version,url:assetUrl,commit,sha256,size}});
  upstream=()=>new Response(null,{status:404});
  assert.deepEqual(await(await request('/connector-release')).json(),{});
  upstream=()=>{throw Error('provider diagnostic must stay local');};
  const failed=await request('/connector-release');
  assert.equal(failed.status,503);
  assert.doesNotMatch(await failed.text(),/provider diagnostic/);
  assert.equal(calls,5);
  assert.equal(b.store.list().length,0);
});

test('native export chunks deliver a large PDF through MCP and authenticated downloads without binary tool results', async t => {
  const bridge = await runningTurn(t);
  const { fake, request, chat, input } = bridge;
  const peer=await canvasPeer(t,bridge,selection);
  const client=await nativeClient(t,fake,chat.id);
  const result=client.callTool({name:'figma_operations',arguments:{description:'Export PDF',operations:[{op:'export',nodeId:'1:3',format:'PDF'}]}});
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
  assert.equal((await fetch(bridge.url+`/chats/${chat.id}/assets/${asset.id}`)).status,401);
  const download=await request(`/chats/${chat.id}/assets/${asset.id}`);
  assert.equal(download.headers.get('content-type'),'application/pdf');
  assert.equal(download.headers.get('content-disposition'),'attachment');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()),data);
  assert.deepEqual(await fs.readFile(asset.path),data);

  // The harness can combine/rename outputs and publish a >8 MB local artifact through the existing tool.
  const combined=path.join(chat.cwd,'combined.pdf');await fs.copyFile(asset.path,combined);
  assert.equal((await client.callTool({name:'publish_file',arguments:{path:combined}})).isError,undefined);
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
  await until(()=>chat.state==='done');
  const files=await(await request(`/chats/${chat.id}/files`)).json();
  const file=files[input.requestId][0];assert.equal(file.bytes,data.length);
  assert.deepEqual(Buffer.from(await(await request(`/chats/${chat.id}/files/${input.requestId}/${file.id}`)).arrayBuffer()),data);
});

test('disconnect discards an incomplete export and a false success cannot claim a missing file',async t=>{
  const bridge = await runningTurn(t);
  const { fake, chat, input } = bridge;
  const peer=await canvasPeer(t,bridge,selection),client=await nativeClient(t,fake,chat.id);
  const args={name:'figma_operations',arguments:{description:'Export SVG',operations:[{op:'export',nodeId:'1:3',format:'SVG'}]}};
  const bad=client.callTool(args);await until(()=>peer.calls().length===1);
  const first=peer.calls()[0];
  const reply={type:'canvas_result',operationKey:first.operationKey,digest:first.digest,chatId:chat.id,requestId:input.requestId,
    callId:first.callId,result:{fileKey:selection.fileKey,pageId:selection.pageId,results:[{nodeId:'1:3',asset:{path:'/fake.svg'}}]}};
  for(const callId of [undefined,randomUUID()]){
    peer.send({...reply,callId});
    await peer.flush();
    assert.equal(chat.toolReceipts[first.operationKey].state,'pending');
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

test('first knowledge install restarts process-cached discovery without creating a design task',async t=>{
  const {default:JSZip}=await import('jszip');
  const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'vd-team-cold-')));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const zip=new JSZip();zip.file('plugin.json',JSON.stringify({name:'example-team',version:'0.3.0'}));
  zip.file('skills/sample-badge/SKILL.md','---\nname: sample-badge\ndescription: Check\n---\nRead rules.');
  const names=['sample-badge',...Array.from({length:13},(_,i)=>`example-skill-${i+1}`)];
  for(const name of names.slice(1))zip.file(`skills/${name}/SKILL.md`,`---\nname: ${name}\ndescription: Check\n---\nTest.`);
  const bytes=await zip.generateAsync({type:'nodebuffer'}),fake=new FakeACP(),clients=[];
  const {b,request}=await fixture(t,{root,fake,
    discoverTeam: (user, commands, _, name, catalog) => discoverTeamPackage(user, commands, path.join(root, 'doubao'), name, catalog),
    acpFactory:options=>{
    const client=fake.createClient(options);clients.push(client);let cached=[];
    client.start=async()=>{if(await fs.access(path.join(options.cwd,'.agents/skills/example-team/skills/sample-badge/SKILL.md')).then(()=>true,()=>false))cached=names.map(name=>({name,description:'Check'}));};
    const create=client.create;
    client.create=async(...args)=>{const session=await create(...args);client.emit('notification',{method:'session/update',params:{sessionId:session.sessionId,update:{sessionUpdate:'available_commands_update',availableCommands:[]}}});setTimeout(()=>client.emit('notification',{method:'session/update',params:{sessionId:session.sessionId,update:{sessionUpdate:'available_commands_update',availableCommands:cached}}}),20);return session;};
    return client;
  },teamPackageOptions:{name:'example-team',home:path.join(root,'home'),release:async()=>({version:'0.3.0'}),download:async()=>bytes}});
  const scoped = (route, value, headers = {}) => request(route, value, {...teamHeader('example-team'), ...headers});
  assert.equal((await scoped('/team-plugin/update',{version:'0.3.0',url:'https://other.test'})).status,400);
  assert.equal((await scoped('/team-plugin/update',{version:'0.3.0'},{Authorization:'Bearer wrong'})).status,401);
  assert.equal((await scoped('/team-plugin/update',{version:'0.3.0'})).status,202);
  let result;
  for(let i=0;i<100;i++){
    result=await(await scoped('/team-plugin/update')).json();
    if(result.phase==='done'||result.phase==='failed')break;
    await new Promise(r=>setTimeout(r,10));
  }
  assert.equal((await request('/team-plugin/update')).status,404);
  assert.equal((await request('/team-plugin/update',undefined,teamHeader('other-team'))).status,404);
  assert.equal((await b.capabilities()).teamUpdate,undefined);
  assert.equal(result.phase,'done');assert.equal(clients.length,2);assert.equal(clients[0].closed,true);
  const caps=await b.capabilities('example-team');assert.equal(caps.team.status,'ready');assert.equal(caps.team.packages[0].skills.length,14);assert.equal(caps.team.packages[0].version,'0.3.0');
  assert.equal(b.store.list().length,0);assert.equal(fake.prompts.length,0);

  // A newly installed native catalog must also supersede an existing managed package.
  await fs.writeFile(path.join(root, 'native-skills.json'), JSON.stringify({
    name: 'example-team', version: '0.3.2', skills: { 'sample-badge': 'a'.repeat(64) },
  }));
  const switched = await b.capabilities('example-team');
  assert.equal(switched.team.status, 'missing');
  assert.equal(switched.teamUpdateProtocol, undefined);
  assert.equal((await scoped('/team-plugin/check',{})).status,404);
  assert.equal((await scoped('/team-plugin/update',{version:'0.3.0'})).status,404);
});

test('skill-only and attachment-only turns work without effort options and still enforce team verification', async t => {
  const header = teamHeader('demo');
  const { b, fake, request } = await fixture(t, {
    models: [{ id: 'sol', name: 'Model', efforts: [] }],
    discoverTeam: async () => ({ status: 'partial', packages: [{ source:'native', version: '0.3.2', skills: [
      { name: 'check', available: true, verified: true },
      { name: 'pending', available: true, verified: false },
    ] }] }),
  });
  assert.throws(() => validateTurn({ ...body(), prompt: ' ', attachments: [] }), /请先输入/);
  for (const [input, title, state] of [
    [{ skill: 'check' }, '/check', 'done'],
    [{ attachments: [{ name: 'brief.txt', data: 'YQ==', mimeType: 'text/plain' }] }, 'brief.txt', 'done'],
    [{ skill: 'pending' }, '/pending', 'failed'],
  ]) {
    const { id } = await createChat(request);
    const route = '/chats/' + id + '/turn';
    const turn = { ...body(), prompt: '', effort: '', ...input };
    assert.equal((await request(route, turn, header)).status, 202);
    const chat = b.store.get(id);
    assert.equal(chat.title, title);
    if (state === 'done') {
      await until(() => fake.pending.has(chat.sessionId));
      assert.deepEqual(fake.config.get(chat.sessionId), { model: 'sol' });
      fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
    }
    await until(() => chat.state === state);
  }
  assert.deepEqual(fake.prompts.map(p => p.text), ['/check', '']);
  assert.deepEqual(promptResources(fake.prompts[0]),[]);
  assert.equal(fake.prompts[1].blocks[0].name, 'brief.txt');
});

test('renaming a chat persists its title without changing its event cursor', async t => {
  const { request } = await fixture(t);
  const chat = await createChat(request);
  const route = '/chats/' + chat.id + '/rename';
  assert.equal((await request(route, { title: '  ' })).status, 400);
  assert.equal((await request(route, { title: 'a'.repeat(41) })).status, 400);
  assert.equal((await request(route, { title: '  新的方案  ' })).status, 200);
  const row = (await (await request('/chats')).json()).find(item => item.id === chat.id);
  assert.equal(row.title, '新的方案');
  assert.equal(row.renamed, true);
  assert.equal(row.seq, chat.seq);
});

test('a delayed QR retry can authorize the original panel again after a missed grant', async t => {
  const { request, url } = await fixture(t);
  const setup = createSetup();
  const challenge = createHash('sha256').update(setup.verifier).digest('hex');
  let now = Date.now() + 45 * 60_000;
  t.mock.method(Date, 'now', () => now);
  const approve = () => request('/setup/approve', { challenge });
  assert.equal((await approve()).status, 200);
  now += 10 * 60_000;
  assert.equal(await claimSetup(url, setup), undefined);
  assert.equal((await approve()).status, 200);
  const token = await claimSetup(url, setup);
  assert.ok(token);
  assert.equal((await request('/chats', undefined, { Authorization: 'Bearer ' + token })).status, 200);
  assert.equal(await claimSetup(url, setup), undefined);
});

test('Agent setup requires installer approval and the original plugin verifier, expires and is single-use', async t => {
  const { request, root } = await fixture(t);
  const verifier = randomBytes(32).toString('hex');
  const challenge = createHash('sha256').update(verifier).digest('hex');
  const approve = () => request('/setup/approve', { challenge });
  const claim = secret => request('/setup/claim', {}, { Authorization: 'Setup ' + secret });
  assert.equal((await request('/setup/approve', { challenge }, { Authorization: '' })).status, 401);
  assert.equal((await request('/setup/approve', { challenge }, { Origin: 'null' })).status, 403);
  assert.equal((await request('/setup/approve', { challenge: 'bad' })).status, 400);
  assert.equal((await claim(verifier)).status, 202);
  assert.deepEqual(await (await approve()).json(), { approved: true });
  assert.equal((await claim(challenge)).status, 202);
  const replies = await Promise.all([claim(verifier), claim(verifier)]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 202]);
  const token = await fs.readFile(path.join(root, 'pairing-token'), 'utf8');
  assert.deepEqual(await replies.find(r => r.status === 200).json(), { token });
  await approve();
  const later = Date.now() + 601000;
  t.mock.method(Date, 'now', () => later);
  assert.equal((await claim(verifier)).status, 202);
});


test('a verified skill is sent at the selected position without a hidden skill attachment', async t => {
  const { b, fake, request } = await fixture(t, {
    discoverTeam: async () => ({ status: 'ready', packages: [{ source:'native', version:'0.3.4',
      skills:[{ name:'check', available:true, verified:true, packageHash:'abc' }] }] }),
  });
  const { id } = await createChat(request);
  const input = { ...body(), prompt: 'Inspect the page', skillOffset:8, skill: 'check', expectedSkillHash:'abc' };
  assert.equal((await request('/chats/' + id + '/turn', input, teamHeader('demo'))).status, 202);
  await until(() => fake.prompts.length === 1);
  const prompt = fake.prompts[0];
  assert.equal(prompt.text,'Inspect /check the page');
  assert.deepEqual(promptResources(prompt),[]);
  fake.pending.get(b.store.get(id).sessionId)({ stopReason:'end_turn' });
  await until(() => b.store.get(id).state === 'done');
});

test('a native skill removed during session startup never reaches the agent', async t => {
  let discoveries = 0;
  const { b, fake, request } = await fixture(t, {
    discoverTeam: async () => ++discoveries === 1
      ? { status:'ready', packages:[{ source:'native', version:'0.3.4',
          skills:[{ name:'check', available:true, verified:true, packageHash:'abc' }] }] }
      : { status:'missing', packages:[], message:'Skill removed' },
  });
  const { id } = await createChat(request);
  const input = { ...body(), skill:'check' };
  assert.equal((await request('/chats/' + id + '/turn', input, teamHeader('demo'))).status, 202);
  await until(() => b.store.get(id).state === 'failed' || fake.prompts.length);
  assert.equal(fake.prompts.length, 0);
  assert.equal(b.store.get(id).events.findLast(e => e.kind === 'finished').data.error, 'Skill removed');
});

test('the installed minimum skill version applies even if a client omits or lowers its minimum', async t => {
  const { root, b, fake, request } = await fixture(t, {
    discoverTeam: async (user, commands, directory, name, catalog) => ({ status: 'ready', packages: [{
      name, version: catalog.version, source: 'native', skills: [{ name: 'check', verified: true, available: true }],
    }] }),
  });
  const catalog = { name: 'demo', version: '0.3.9', minimumSkillVersion: '0.3.10', skills: { check: 'a'.repeat(64) } };
  await fs.writeFile(path.join(root, 'native-skills.json'), JSON.stringify(catalog));
  assert.equal((await b.capabilities('demo')).team.status, 'outdated');
  assert.equal((await b.capabilities('other')).team.status, 'ready');
  for (const minimumSkillVersion of [undefined, '0.3.1', '0.3.11']) {
    const { id } = await createChat(request);
    const input = { ...body(), skill: 'check', minimumSkillVersion };
    assert.equal((await request('/chats/' + id + '/turn', input, teamHeader('demo'))).status, 202);
    const chat = b.store.get(id);
    await until(() => chat.state === 'failed' || fake.prompts.length);
    assert.equal(fake.prompts.length, 0);
    const error = chat.events.findLast(e => e.kind === 'finished').data.error;
    assert.ok(error.includes(minimumSkillVersion === '0.3.11' ? '0.3.11' : '0.3.10'));
  }
});

test('only the paired panel can install a scoped enterprise policy, older panels cannot revert it', async t => {
  const { request, url, root } = await fixture(t, {
    discoverTeam: async (_, commands, source, name, native) => {
      assert.equal(name, native.name);
      return { status: 'missing', packages: [] };
    },
  });
  const route = '/team-plugin/config', file = path.join(root, 'native-skills.json');
  const headers = { 'X-Vizzie-Skill-Package': 'demo' };
  const native = { name: 'demo', version: '1.0.0', skills: { card: 'a'.repeat(64) },
    updates: { anchor: 'card', ids: { card: '123' }, publicKey: 'b'.repeat(64) } };
  const config = { enterpriseOnly: true, skillPackage: 'demo', configRevision: 1, native };
  assert.equal((await fetch(url + route, { method: 'POST', body: JSON.stringify(config), headers })).status, 401);
  assert.equal((await request(route, config)).status, 400);
  assert.equal((await request(route, config, { 'X-Vizzie-Skill-Package': 'other' })).status, 409);
  assert.equal((await request(route, { ...config, native: { ...native, updates: null } }, headers)).status, 409);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
  const result = await (await request(route, config, headers)).json();
  assert.equal(result.team.nativeUpdates, true);
  assert.equal(result.teamConfigProtocol, 1);
  const other = await request('/capabilities', undefined, { 'X-Vizzie-Skill-Package': 'other' });
  assert.equal((await other.json()).team.status, 'missing');
  assert.ok(!JSON.stringify(result).includes(native.updates.publicKey));
  const stat = await fs.stat(file);
  assert.equal((await request(route, config, headers)).status, 200);
  assert.equal((await fs.stat(file)).ino, stat.ino);
  const revised = { ...config, minimumSkillVersion: '1.0.1' };
  assert.equal((await request(route, revised, headers)).status, 409);
  assert.equal((await request(route, { ...revised, configRevision: 2 }, headers)).status, 200);
  assert.equal((await request(route, config, headers)).status, 200);
  assert.equal(JSON.parse(await fs.readFile(file)).minimumSkillVersion, '1.0.1');
});

test('automatic updates cannot be disabled via old preferences', async t => {
  const { request, url } = await fixture(t);
  const route = '/connector-update/preference';
  assert.equal((await fetch(url + route, { method: 'POST' })).status, 401);
  assert.equal((await request(route, { autoUpdate: false })).status, 404);
  assert.equal((await (await request('/connector-update')).json()).backgroundUpdate, true);
});

test('update maintenance respects every chat and resets the full grace period on a follow-up', async t => {
  const { b, request } = await fixture(t);
  const chat = b.store.create(), other = b.store.create();
  const owner = randomUUID();
  const lease = () => request('/maintenance', { owner, update: true });
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const state of ['connecting', 'running', 'waiting_permission', 'waiting_input', 'cancelling', 'finishing']) {
    other.state = state;
    other.updatedAt = now - 60_000;
    assert.equal((await (await lease()).json()).code, 'active_tasks');
  }
  other.state = 'done';
  other.updatedAt = now - 29_999;
  assert.equal((await lease()).status, 409);
  other.updatedAt--;
  chat.state = 'cancelled';
  chat.updatedAt = now;
  assert.equal((await lease()).status, 409);
  chat.updatedAt -= 30_000;
  b.store.create();
  const granted = await (await lease()).json();
  assert.equal(granted.idleChecked, true);
  assert.equal((await request('/chats/' + chat.id + '/turn', body())).status, 503);
  await request('/maintenance', {owner, instanceId: granted.instanceId, active:false});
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
  const context = await mcp.callTool({ name: 'figma_context', arguments: {} });
  assert.deepEqual(JSON.parse(context.content[0].text).nodes, nodes.map(({ previewDataUrl, ...node }) => node));
});

async function enterpriseSyncFixture(t, discoverTeam) {
  const f = await fixture(t, { discoverTeam });
  const native = { name: 'demo', version: '0.3.4', skills: { card: 'a'.repeat(64) },
    updates: { anchor: 'card', ids: { card: '123' }, publicKey: 'b'.repeat(64) } };
  const header = teamHeader('demo');
  const policy = { enterpriseOnly: true, skillPackage: 'demo', configRevision: 1, native };
  const caps = await (await f.request('/team-plugin/config', policy, header)).json();
  return { ...f, caps, header, sync: () => f.request('/team-plugin/sync', {}, header) };
}

test('explicit team sync is scoped and uses a separate empty session before considering a greeting', async t => {
  let ready = false;
  const { request, caps, header, sync, fake, b } = await enterpriseSyncFixture(t, async () =>
    ready ? {status:'ready', packages:[{source:'native',version:'0.3.4',skills:[{name:'card',verified:true,available:true}]}]}
      : {status:'missing',packages:[]});
  assert.equal(caps.teamSyncProtocol, 1);
  assert.equal(caps.passiveTeamSync,true);
  assert.equal((await b.capabilities()).teamSyncProtocol, undefined);
  assert.equal((await request('/team-plugin/sync', {}, {...header, Authorization:'Bearer wrong'})).status, 401);
  assert.equal((await request('/team-plugin/sync', {}, teamHeader('other'))).status, 404);
  assert.equal((await request('/team-plugin/sync', {prompt:'custom'}, header)).status, 400);
  await request('/refresh', {}, header);
  assert.equal(fake.prompts.length, 0);
  const chat = b.store.create(), before = b.store.list();
  fake.onRegister = ({process, mcpServers}) => {
    assert.notEqual(process, b.client);
    assert.deepEqual(mcpServers, []);
    ready = true;
  };
  const result = await (await sync()).json();
  assert.equal(result.team.status, 'ready');
  assert.equal(fake.prompts.length, 0);
  assert.equal(fake.registrations.at(-1).process.closed, true);
  assert.equal(b.client.closed, undefined);
  assert.deepEqual(b.store.list(), before);
  assert.equal(chat.events.length, 0);
});

test('team sync never prompts for blocked, disabled or conflicting installations', async t => {
  let issue = 'permission';
  const { sync, fake } = await enterpriseSyncFixture(t, async () => ({status:'unavailable', issue, packages:[]}));
  for (issue of ['permission','source_conflict','disabled','local_access']) {
    const result = await (await sync()).json();
    assert.equal(result.team.issue, issue);
  }
  assert.equal(fake.prompts.length, 0);
});

test('a team sync in progress rejects duplicates and stops when the panel disconnects', async t => {
  const { sync, fake, url, root, header } = await enterpriseSyncFixture(t, async () => ({status:'missing',packages:[]}));
  const controller = new AbortController();
  const token = await fs.readFile(path.join(root,'pairing-token'),'utf8');
  const pending = fetch(url+'/team-plugin/sync', {method:'POST',body:'{}',signal:controller.signal,
    headers:{...header,Authorization:'Bearer '+token}}).catch(e => e.name);
  await until(() => fake.registrations.length === 2);
  assert.equal((await sync()).status,409);
  controller.abort();
  assert.equal(await pending,'AbortError');
  await until(() => fake.registrations[1].process.closed);
  assert.equal(fake.prompts.length,0);
});

test('the greeting triggers discovery but only verified enterprise files complete team sync', async t => {
  const { syncTeamSkills } = await import('../bridge/doubao-team-sync.js');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-sync-'));
  t.after(() => fs.rm(root, {recursive:true, force:true}));
  const cwd = path.join(root, 'agent_mode/1234/workspace');
  const text = '---\nname: card\ndescription: Example\n---\n';
  const hash = createHash('sha256').update('SKILL.md\0').update(createHash('sha256').update(text).digest()).digest('hex');
  const catalog = { name:'demo', version:'0.3.4', skills:{card:hash},
    updates:{ anchor:'card', ids:{card:'123'}, publicKey:'b'.repeat(64) } };
  const readTeam = async () => ({...await discoverTeamPackage('1234', [], root, 'demo', catalog), nativeUpdates:true});
  const fake = new FakeACP(), client = fake.createClient({});
  let elapsed = 0;
  const wait = async ms => {
    elapsed += ms;
    if (!fake.prompts.length) return;
    if (elapsed === 7000) {
      const folder = path.join(cwd,'.skills/card');
      await fs.mkdir(folder,{recursive:true});
      await fs.writeFile(path.join(folder,'SKILL.md'),text);
      assert.equal((await readTeam()).status, 'unavailable');
      client.emit('request', {id:1, method:'session/request_permission'});
    } else if (elapsed === 9000) {
      const state = path.join(root,'sandbox_envs_dir/.state');
      await fs.mkdir(state,{recursive:true});
      const skills = [{ id:'123', name:'card', status:'READY', skill_source_type:'ENTERPRISE' }];
      await fs.writeFile(path.join(state,'Preferences'),JSON.stringify({saman:{user_agent_workspace:{
        remote_skill_install_info_v2:{[cwd]:{skills}},
      }}}));
    }
  };
  await syncTeamSkills({allowGreeting:true,client,cwd,readTeam,wait,checkAccount:async()=>assert.equal(elapsed,5000),
    signal:new AbortController().signal});
  assert.equal((await readTeam()).status,'ready');
  assert.equal(elapsed,9000);
  assert.equal(fake.registrations.length,1);
  assert.deepEqual(fake.registrations[0].mcpServers,[]);
  assert.equal(fake.prompts.length,1);
  assert.equal(fake.prompts[0].id,fake.registrations[0].sessionId);
  assert.equal(fake.prompts[0].text,'你好');
  assert.equal(fake.prompts[0].blocks,undefined);
  assert.equal(fake.responses[0].result.outcome.outcome,'cancelled');
  assert.equal(fake.pending.size,0);
  assert.equal(client.closed,true);
});

test('team sync rechecks the account, respects ongoing downloads and never retries a greeting', async () => {
  const { syncTeamSkills } = await import('../bridge/doubao-team-sync.js');
  for (const mode of ['passive','account_changed','syncing','transient_sync','timeout','failed','late_ready']) {
    const fake = new FakeACP(), client = fake.createClient({});
    let elapsed = 0;
    if (mode === 'failed') fake.onPrompt = async () => { throw Error('private detail'); };
    const run = syncTeamSkills({allowGreeting:mode!=='passive',client, cwd:'test', signal:new AbortController().signal,
      wait: async ms => { elapsed += ms; },
      checkAccount: async () => { if (mode === 'account_changed') throw Error('account_changed'); },
      readTeam: async () => {
        const syncing = mode === 'syncing' || (mode === 'transient_sync' && elapsed === 3000);
        return { nativeUpdates:true, packages:[],
          status: syncing ? 'unavailable' : mode === 'late_ready' && elapsed >= 5000 ? 'ready' : 'missing',
          issue: syncing ? 'syncing' : undefined };
      },
    });
    if (mode === 'passive') {assert.deepEqual(await run,{canRetryTeamSync:true});assert.equal(elapsed,5000);}
    else if (mode === 'account_changed') await assert.rejects(run,/account_changed/);
    else if (mode === 'failed') await assert.rejects(run,/同步会话/);
    else await run;
    assert.equal(fake.prompts.length, ['failed','timeout'].includes(mode) ? 1 : 0);
    if (mode === 'late_ready') assert.equal(elapsed,5000);
    if (['timeout','syncing','transient_sync'].includes(mode)) assert.equal(elapsed,40000);
    assert.equal(client.closed,true);
  }
});

function finishInspect(peer,m) {
  const {operationKey,callId,digest,binding:{chatId,requestId,fileKey,pageId}}=m;
  peer.send({type:'canvas_result',operationKey,callId,digest,chatId,requestId,
    result:{fileKey,pageId,results:[{id:pageId,type:'PAGE'}]}});
}
const inspectPage=client=>client.callTool({name:'figma_operations',arguments:{
  description:'Inspect original page',operations:[{op:'inspect',nodeId:'page'}],
}});
const liveState=async client=>JSON.parse((await client.callTool({name:'figma_context',arguments:{}})).content[0].text).liveCanvas;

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
    finishInspect(original,call);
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
  const arrived=()=>chat.events.filter(e=>e.kind==='mcp' && e.data.name==='figma_operations').length;
  const read=inspectPage(client);
  await until(()=>arrived()===1);
  const peer=await canvasPeer(t,bridge,selection);
  await until(()=>peer.calls().length===1);
  finishInspect(peer,peer.calls()[0]);
  assert.equal((await read).isError,undefined);
  await peer.target({...selection,pageId:'1:5'});
  const write=client.callTool({name:'figma_operations',arguments:{description:'Create',operations:[{op:'create',type:'FRAME'}]}});
  await until(()=>arrived()===2);
  await request(route+'/cancel',{requestId:chat.requestId});
  assert.equal((await write).isError,true);
  await peer.target(selection);
  assert.equal(peer.calls().length,1);
  assert.equal(chat.events.filter(e=>e.kind==='canvas_started').length,1);
});

test('a completed outer call cannot start a late write, even with a new call of the same name',async t=>{
  const bridge = await runningTurn(t);
  const { b, fake, chat } = bridge;
  const prompt=fake.prompts[0], peer=await canvasPeer(t,bridge,selection);
  const native=await nativeClient(t,fake,chat.id);
  const name='mcp__acp_123__figma_operations',create={description:'Create',operations:[{op:'create',type:'FRAME'}]};
  toolEvent(prompt,'first','in_progress',name);
  toolEvent(prompt,'first','completed');
  toolEvent(prompt,'second','in_progress',name);
  prompt.process.emit('request',{method:'session/request_permission',id:123,params:{sessionId:prompt.id,
    toolCall:{title:'vizzie-figma / figma_operations',rawInput:create},options:[]}});
  assert.equal(fake.responses.at(-1).result.outcome.outcome,'cancelled');
  const result=await native.callTool({name:'figma_operations',arguments:create});
  assert.match(result.content[0].text,/已失效/);
  assert.equal(peer.calls().length,0);
  assert.equal(chat.events.some(e=>e.kind==='permission'),false);
  assert.equal((await fs.readdir(path.join(b.store.root,'mcp'))).some(n=>n.startsWith('bash-')),false);
});
test('heartbeat clears a half-open panel without timing out a responding panel',async t=>{
  const bridge=await fixture(t,{heartbeatMs:50});
  const idle=new WebSocket(bridge.url.replace('http:','ws:')+'/events',{autoPong:false});
  t.after(()=>idle.terminate());
  await once(idle,'open');
  const ready=once(idle,'message'),closed=once(idle,'close');
  idle.send(JSON.stringify({type:'hello',token:await fs.readFile(path.join(bridge.root,'pairing-token'),'utf8')}));
  await ready;
  const healthy=await canvasPeer(t,bridge,selection);
  await until(()=>idle.readyState===WebSocket.CLOSED);
  await closed;
  await healthy.flush();
});

test('messages on a different page are unmodified, and detached requests cannot write',async t=>{
  const { request, fake, chat, route } = await runningTurn(t);
  fake.pending.get(fake.prompts[0].id)({stopReason:'end_turn'});
  await until(()=>chat.state==='done');
  const next={...body(),prompt:'继续，放在画布里面',selection:{...selection,pageId:'1:4',detached:true}};
  assert.equal((await request(route+'/turn',next)).status,202);
  await until(()=>fake.prompts.length===2);
  assert.equal(chat.binding.pageId,'1:4');
  assert.equal(fake.prompts[1].text,next.prompt);
  assert.deepEqual(promptResources(fake.prompts[1]),[]);
  const client=await nativeClient(t,fake,chat.id);
  const blocked=await client.callTool({name:'figma_operations',arguments:{description:'Add sample',operations:[{op:'create',type:'FRAME'}]}});
  assert.equal(blocked.isError,true);
  assert.match(blocked.content[0].text,/不能修改/);
  assert.equal(chat.events.some(e=>e.kind==='permission'||e.kind==='canvas_started'),false);
});

test('a question, refusal or change of page cannot switch or reset a saved batch',async t=>{
  const {b,request,fake}=await fixture(t);
  const chat=b.store.create(),route='/chats/'+chat.id+'/turn';
  const batch={fileKey:selection.fileKey,pageId:selection.pageId,startSeq:1,
    items:[{key:'one',type:'FRAME',name:'One',state:'verified',nodeId:'2:1',signature:'saved'}]};
  chat.delivery=structuredClone(batch);
  chat.savedDeliveries={old:{...structuredClone(batch),startSeq:0,pageId:'1:4'}};
  const saved=structuredClone(chat.savedDeliveries);
  for(const [i,[prompt,page]] of [
    ['刚才哪张',selection],['别继续了',{...selection,fileKey:'other'}],
    ['Which three?',{...selection,pageId:'1:4'}],['继续',selection],
  ].entries()){
    await request(route,{...body(),prompt,selection:page});
    await until(()=>fake.prompts.length===i+1);
    assert.equal(fake.prompts[i].text,prompt);
    assert.deepEqual(promptResources(fake.prompts[i]),[]);
    const client=await nativeClient(t,fake,chat.id);
    const context=await client.callTool({name:'figma_context',arguments:{}});
    assert.equal(JSON.parse(context.content[0].text).delivery,undefined);
    const status=await delivery(client,{action:'status'});
    assert.equal(status.batchId,batch.startSeq);
    assert.equal(status.items[0].name,'One');
    assert.equal((await delivery(client,{action:'status',batchId:0})).pageId,'1:4');
    fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
    await until(()=>chat.state==='done');
    assert.deepEqual(chat.delivery,batch);
    assert.deepEqual(chat.savedDeliveries,saved);
  }
  assert.equal(chat.events.some(e=>['permission','canvas_started','delivery'].includes(e.kind)),false);
});

test('the history limit applies to the first real action on a persisted draft',async t=>{
  const {b,request,fake}=await fixture(t);
  const draft=b.store.create();
  for(let i=0;i<500;i++)b.store.chats.set(String(i),{seq:1,state:'done'});
  for(const [route,input] of [['/chats',{}],['/chats/'+draft.id+'/turn',body()],['/chats/'+draft.id+'/rename',{title:'Name'}]]){
    const result=await request(route,input);
    assert.equal(result.status,409);
    assert.equal((await result.json()).code,'history_full');
  }
  assert.equal(fake.prompts.length,0);
  assert.equal(draft.events.length,0);
});

test('only the approved page can receive writes, with one decision for a turn and cancellation on the next change',async t=>{
  const bridge=await fixture(t),{b,request,fake}=bridge;
  const chat=b.store.create(),route='/chats/'+chat.id;
  const other={...selection,fileKey:'fileB',fileName:'Book',pageId:'3:4',pageName:'Autumn'};
  const peer=await canvasPeer(t,bridge,other);
  b.store.event(chat,'canvas_started',{binding:selection,writes:true,callId:randomUUID()},randomUUID());
  await request(route+'/turn',{...body(),selection:other});
  await until(()=>fake.prompts.length===1);
  const client=await nativeClient(t,fake,chat.id);
  const write=(client,name)=>client.callTool({name:'figma_operations',arguments:{
    description:'Place a frame',operations:[{op:'create',type:'FRAME',props:{name}}]
  }});
  const answerWrite=async index=>{
    await until(()=>peer.calls().length===index+1);
    const {operationKey,binding,callId,digest}=peer.calls()[index];
    assert.equal(binding.fileKey,other.fileKey);
    assert.equal(binding.pageId,other.pageId);
    peer.send({type:'canvas_result',operationKey,chatId:chat.id,requestId:binding.requestId,callId,digest,
      result:{fileKey:binding.fileKey,pageId:binding.pageId,results:[{id:'3:'+(5+index)}]}});
  };
  const first=write(client,'one');
  await until(()=>chat.state==='waiting_permission');
  const permission=chat.events.at(-1).data;
  assert.match(permission.tool.title,/Book.*Autumn/);
  assert.equal(peer.calls().length,0);
  const allow=id=>request(route+'/permission',{id,optionId:'allow_once'});
  const realClock=Date.now;
  const waiting=t.mock.method(Date,'now',()=>realClock()+50_000);
  assert.equal((await allow(permission.id)).status,200);
  await answerWrite(0);
  assert.ok(peer.calls()[0].expiresAt>Date.now());
  assert.equal((await first).isError,undefined);
  waiting.mock.restore();
  const second=write(client,'two');
  await answerWrite(1);
  assert.equal((await second).isError,undefined);
  assert.equal(chat.events.filter(e=>e.kind==='permission').length,1);
  fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
  await until(()=>chat.state==='done');
  await peer.target(selection);
  await request(route+'/turn',body());
  await until(()=>fake.prompts.length===2);
  const old=await nativeClient(t,fake,chat.id);
  const cancelled=write(old,'three').catch(()=>null);
  await until(()=>chat.state==='waiting_permission');
  const pending=chat.events.at(-1).data;
  assert.equal((await allow(permission.id)).status,409);
  assert.equal((await request(route+'/cancel',{requestId:chat.requestId})).status,202);
  await cancelled;
  await until(()=>chat.state==='cancelled');
  assert.equal((await allow(pending.id)).status,409);
  await request(route+'/turn',body());
  await until(()=>fake.prompts.length===3);
  const reopened=await nativeClient(t,fake,chat.id);
  const interrupted=write(reopened,'four');
  await until(()=>chat.state==='waiting_permission');
  const expiring=chat.events.at(-1).data;
  await peer.close();
  assert.equal((await interrupted).isError,true);
  assert.equal((await allow(expiring.id)).status,409);
  assert.equal(chat.state,'running');
  assert.equal(peer.calls().length,2);
});

function toolValue({isError,content}) {
  if(isError)throw Error(content[0].text);
  return JSON.parse(content[0].text);
}

async function delivery(client,args) {
  return toolValue(await client.callTool({name:'figma_delivery',arguments:args}));
}

function createPosters(client,items) {
  return client.callTool({name:'figma_operations',arguments:{description:'Create posters',operations:items.flatMap(item=>[
    {op:'create',type:'FRAME',as:item.key,props:{name:item.name},deliverable:true},
    {op:'create',type:'TEXT',parentId:'@'+item.key,props:{characters:item.text}},
  ])}});
}

function outputLinks(result,items) {
  return toolValue(result).deliverables.map(({nodeId},i)=>({key:items[i].key,nodeId}));
}

test('reopening a delivery keeps real write receipts and protects the original page and edits',async t=>{
  const first=await hostedCanvas(t);
  const client=await first.submit('Make three posters');
  const items=['one','two','three'].map(key=>({key,name:key,type:'FRAME',text:'Title '+key}));
  const plan={action:'plan',items};
  const {batchId}=await delivery(client,plan);
  await assert.rejects(delivery(client,{action:'verify',links:[{key:'one',nodeId:'1:9'}]}),/写入回执/);
  const links=outputLinks(await createPosters(client,items.slice(0,1)),items);
  const [original]=first.host.currentPage.children;
  assert.deepEqual((await delivery(client,{action:'status'})).unlinked,[{nodeId:original.id,name:'one'}]);
  assert.deepEqual((await delivery(client,{action:'verify',links})).summary,{total:3,verified:1,remaining:2,review:0});

  // The last two writes landed, but the agent never linked their receipts.
  const more=items.slice(1);
  const rest=outputLinks(await createPosters(client,more),more);
  // Older connectors saved the write without a batch ID.
  delete first.chat.events.findLast(e=>e.kind==='canvas_started'&&e.data.writes).data.batchId;
  await first.finish();
  assert.equal(first.bridge.b.store.list()[0].latestOutcome.delivery.verified,1);

  // A different project reuses a key and a display name from two different posters.
  const next=await first.submit('Start a separate design');
  const independent=await delivery(next,{action:'plan',items:[{...items[0],key:items[1].key}]});
  assert.notEqual(independent.batchId,batchId);
  await first.finish();
  await first.bridge.close();

  await t.test('the new bridge rejects duplicate and unapproved changes',async t=>{
    const {bridge,host,chat,peer,submit,finish,focus}=await hostedCanvas(t,first);
    const home=host.currentPage, other={...home,id:'2:4',children:[]};
    const reject=async()=>{
      await until(()=>chat.state==='waiting_permission');
      const {id,tool}=chat.events.findLast(e=>e.kind==='permission').data;
      assert.equal((await bridge.request('/chats/'+chat.id+'/permission',{id,optionId:'reject_once'})).status,200);
      return tool.title;
    };
    await focus(other);
    const question=await submit('哪三张');
    assert.equal(bridge.fake.prompts[0].text,'哪三张');
    assert.deepEqual(promptResources(bridge.fake.prompts[0]),[]);
    assert.equal((await delivery(question,{action:'status',batchId})).summary.verified,1);
    assert.equal((await delivery(question,{action:'status'})).batchId,independent.batchId);
    await assert.rejects(delivery(question,{action:'verify',batchId}),/原页面/);
    assert.equal((await delivery(question,{action:'status'})).batchId,independent.batchId);
    assert.equal(chat.events.some(e=>e.kind==='permission'),false);
    const unauthorized=createPosters(question,items.slice(0,1));
    await reject();
    assert.equal((await unauthorized).isError,true);
    assert.deepEqual(peer.calls(),[]);
    assert.equal(other.children.length,0);
    await finish();

    await focus(home);
    const resumed=await submit('继续');
    const saved=await delivery(resumed,{action:'status',batchId});
    assert.deepEqual(saved.unlinked,home.children.slice(1).map(({id,name})=>({nodeId:id,name})));
    assert.equal(saved.items[0].nodeId,original.id);
    assert.deepEqual(saved.summary,{total:3,verified:1,remaining:2,review:0});
    const retry=await createPosters(resumed,more);
    assert.deepEqual(home.children.map(n=>n.name),['one','two','three']);
    assert.match(retry.content[0].text,/two.*写入记录/);
    assert.ok(retry.content[0].text.includes(rest[0].nodeId));
    const unnamed={name:'figma_operations',arguments:{description:'Add sample',operations:[{op:'create',type:'FRAME',deliverable:true}]}};
    assert.match((await resumed.callTool(unnamed)).content[0].text,/写入记录/);
    assert.equal(peer.calls().length,0);
    await delivery(resumed,{action:'verify',batchId});
    assert.equal((await delivery(resumed,{action:'verify',links:rest})).summary.verified,3);

    const title=original.children[0];
    title.characters='Manual edit';
    const edit={name:'figma_operations',arguments:{description:'Change a previous poster',
      operations:[{op:'set',nodeId:title.id,props:{characters:'Replacement'}}]}};
    const guarded=resumed.callTool(edit);
    assert.match(await reject(),/one.*已有改动/);
    const refused=await guarded;
    assert.equal(title.characters,'Manual edit');
    assert.match(refused.content[0].text,/保留现稿/);
    assert.equal((await delivery(resumed,{action:'status'})).items[0].state,'changed');
    await assert.rejects(delivery(resumed,{action:'verify',links:[{key:'one',nodeId:'2:1',existing:true}]}),/已有节点/);
    original.remove();
    assert.equal((await delivery(resumed,{action:'verify'})).items[0].state,'missing');

    await delivery(resumed,{action:'verify',batchId:independent.batchId});
    toolValue(await createPosters(resumed,independent.items));
    assert.deepEqual(home.children.map(n=>n.name),['two','three','one']);
    const archived=await resumed.callTool({name:'figma_operations',arguments:{description:'Edit a removed poster',
      operations:[{op:'set',nodeId:original.id,props:{name:'replacement'}}]}});
    assert.match(archived.content[0].text,/one.*找不到/);
    const previous=await delivery(resumed,{action:'status',batchId});
    assert.equal(previous.items[0].nodeId,original.id);
    assert.deepEqual(previous.summary,{total:3,verified:2,remaining:1,review:0});
    assert.equal(previous.batches.length,2);
    assert.equal((await delivery(resumed,plan)).batchId,batchId);
    assert.equal((await delivery(resumed,{action:'status'})).batchId,independent.batchId);
    await delivery(resumed,{action:'verify',batchId});
    assert.equal((await delivery(resumed,{action:'status'})).batchId,batchId);
    assert.deepEqual((await delivery(resumed,{action:'status',batchId:independent.batchId})).items,independent.items);
    await finish();
  });
});

test('two parallel pages keep three editable posters and 174 keyed instances through continuation',async t=>{
  const {host,canvas:{create},bridge,submit,stop,focus}=await hostedCanvas(t);
  const frames=host.currentPage;
  frames.loadAsync=async()=>{};
  const posters={...frames,id:'9:0',children:[]},visible={...frames,id:'9:9',children:[]};
  const masters=['light','full'].map(name=>{
    const master=Object.assign(create('COMPONENT'),{name});
    master.appendChild(Object.assign(create('TEXT'),{characters:'sample'}));
    return master;
  });
  const start=await submit('Make component variants');
  const items=Array.from({length:87},(_,i)=>masters.map(m=>({key:i+'-'+m.name,name:String(i),type:'INSTANCE'}))).flat();
  const add=async(client,batch)=>{
    const operations=batch.map((item,i)=>({op:'instance',nodeId:masters[i%2].id,props:{name:item.name},deliverable:true}));
    const result=await client.callTool({name:'figma_operations',arguments:{description:'Create instances',operations}});
    const links=outputLinks(result,batch).map((link,i)=>({...link,mainComponentId:masters[i%2].id}));
    return delivery(client,{action:'verify',links});
  };
  await delivery(start,{action:'plan',items});
  const checkpoint=await add(start,items.slice(0,4));
  assert.equal(checkpoint.summary.verified,4);
  await stop();
  const continued=await submit('Continue');
  await focus(posters);
  const daily=await submit('Make daily posters',bridge.b.store.create());
  await focus(visible);
  async function makePosters(){
    const list=['day1','day2','day3'].map(key=>({key,name:key,type:'FRAME',text:key}));
    await delivery(daily,{action:'plan',items:list});
    const links=outputLinks(await createPosters(daily,list),list);
    assert.equal((await delivery(daily,{action:'verify',links})).summary.verified,3);
    const operations=[{op:'set',nodeId:posters.children[0].children[0].id,props:{characters:'revised'}}];
    toolValue(await daily.callTool({name:'figma_operations',arguments:{description:'Revise title',operations}}));
    assert.equal((await delivery(daily,{action:'status'})).summary.review,3);
    posters.children[1].children[0].visible=false;
    posters.children[2].remove();
    const changed=await delivery(daily,{action:'verify'});
    assert.deepEqual(changed.items.map(i=>i.state),['changed','changed','missing']);
  }
  async function makeVariants(){
    const resumed=await delivery(continued,{action:'verify'});
    assert.equal(resumed.summary.remaining,170);
    const {key,nodeId,mainComponentId}=checkpoint.items[0];
    const verify=link=>delivery(continued,{action:'verify',links:[link]});
    await assert.rejects(verify({key:items[4].key,nodeId,mainComponentId}),/重复计入/);
    await assert.rejects(verify({key,nodeId,mainComponentId:masters[1].id}),/关联/);
    for(let i=4;i<items.length;i+=34){
      const checked=await add(continued,items.slice(i,i+34));
      assert.equal(checked.summary.verified,i+34);
    }
    const final=await delivery(continued,{action:'verify'});
    assert.deepEqual(final.summary,{total:174,verified:174,remaining:0,review:0});
    assert.equal(new Set(final.items.map(i=>i.nodeId)).size,174);
    const instances=frames.children.filter(n=>n.type==='INSTANCE');
    assert.equal(instances.length,174);
    assert.deepEqual(final.items.map(i=>[i.key,i.nodeId,i.mainComponentId]),
      instances.map((node,i)=>[items[i].key,node.id,masters[i%2].id]));
  }
  await Promise.all([makePosters(),makeVariants()]);
  assert.equal(host.currentPage,visible);
  assert.equal(visible.children.length,0);
});

test('only a touched output is read before editing and a cancelled check cannot dispatch the write',async t=>{
  const bridge=await fixture(t),{b,request,fake}=bridge;
  const chat=b.store.create(),route='/chats/'+chat.id;
  chat.delivery={fileKey:selection.fileKey,pageId:selection.pageId,startSeq:0,items:['one','two'].map((name,i)=>({
    key:name,name,nodeId:'1:'+(i+8),signature:'initial',type:'FRAME',state:'verified'
  }))};
  await request(route+'/turn',{...body(),prompt:'继续'});
  await until(()=>fake.prompts.length===1);
  const peer=await canvasPeer(t,bridge,selection),client=await nativeClient(t,fake,chat.id);
  const edit=nodeId=>client.callTool({name:'figma_operations',arguments:{description:'Edit the frame',
    operations:[{op:'set',nodeId,props:{name:'replacement'}}]}});
  const respond=async(index,results)=>{
    await until(()=>peer.calls().length===index+1);
    const {operationKey,binding,callId,digest}=peer.calls()[index];
    peer.send({type:'canvas_result',operationKey,chatId:chat.id,requestId:binding.requestId,callId,digest,
      result:{fileKey:binding.fileKey,pageId:binding.pageId,results}});
  };
  const unrelated=edit('1:99');
  await respond(0,[{id:'1:99',ancestorIds:[]}]);
  assert.equal(peer.calls()[0].operations[0].op,'inspect');
  await respond(1,[{id:'1:99'}]);
  assert.equal(peer.calls()[1].operations[0].op,'set');
  assert.equal((await unrelated).isError,undefined);
  assert.equal(chat.delivery.items.every(i=>i.state==='verified'),true);
  const guarded=edit('1:8');
  await until(()=>peer.calls().length===3);
  assert.equal((await edit('1:8')).isError,true);
  assert.deepEqual(peer.calls()[2].operations,[{op:'check_delivery',nodeId:'1:8'}]);
  await respond(2,[{id:'1:8',type:'FRAME',name:'one',native:true,signature:'initial'}]);
  await respond(3,[{id:'1:8'}]);
  assert.equal(peer.calls()[3].operations[0].op,'set');
  assert.equal((await guarded).isError,undefined);
  const stopped=edit('1:9').catch(()=>null);
  await until(()=>peer.calls().length===5);
  assert.deepEqual(peer.calls()[4].operations,[{op:'check_delivery',nodeId:'1:9'}]);
  await request(route+'/cancel',{requestId:chat.requestId});
  await respond(4,[{id:'1:9',type:'FRAME',name:'two',native:true,signature:'initial'}]);
  await until(()=>peer.messages.some(m=>m.type==='revoke_request'));
  const {revokeId}=peer.messages.find(m=>m.type==='revoke_request');
  peer.send({type:'request_revoked',revokeId,chatId:chat.id,requestId:chat.requestId});
  await stopped;
  await until(()=>chat.state==='cancelled');
  assert.equal(peer.calls().length,5);
});

test('a nested edit respects one decision on the changed parent on current and legacy panels',async t=>{
  const bridge=await fixture(t),{b,request,fake}=bridge;
  const chat=b.store.create(),route='/chats/'+chat.id;
  chat.delivery={fileKey:selection.fileKey,pageId:selection.pageId,startSeq:0,items:[
    {key:'one',name:'One',nodeId:'4:21',signature:'original',type:'FRAME',state:'verified'},
  ]};
  const peer=await canvasPeer(t,bridge,selection);
  let cursor=0;
  const respond=async(op,result)=>{
    await until(()=>peer.calls().length===cursor+1);
    const {operations,operationKey,binding,callId,digest}=peer.calls()[cursor++];
    assert.equal(operations[0].op,op);
    peer.send({type:'canvas_result',operationKey,chatId:chat.id,requestId:binding.requestId,callId,digest,
      result:{fileKey:binding.fileKey,pageId:binding.pageId,results:[result]}});
  };
  for(const allowed of [false,true]){
    await request(route+'/turn',{...body(),prompt:'更新标题'});
    await until(()=>fake.pending.has(chat.sessionId));
    const client=await nativeClient(t,fake,chat.id);
    const edit=()=>client.callTool({name:'figma_operations',arguments:{description:'Edit a nested title',
      operations:[{op:'set',nodeId:'4:22',props:{characters:'replacement'}}]}});
    const ancestry=async()=>{
      if(allowed){
        await respond('inspect',{id:'4:22',parentId:'4:31'});
        await respond('inspect',{id:'4:31',parentId:'4:21'});
      }else await respond('inspect',{id:'4:22',ancestorIds:['4:31','4:21']});
    };
    const first=edit();
    await ancestry();
    await respond('check_delivery',{id:'4:21',type:'FRAME',native:true,name:'Edited',signature:'manual'});
    await until(()=>chat.state==='waiting_permission');
    const question=chat.events.at(-1).data;
    assert.match(question.tool.title,/One.*已有改动/);
    assert.equal(peer.calls().some(call=>call.operations[0].op==='set'),false);
    await request(route+'/permission',{id:question.id,optionId:allowed?'allow_once':'reject_once'});
    if(allowed)await respond('set',{id:'4:22'});
    assert.equal((await first).isError,allowed?undefined:true);
    const second=edit();
    await ancestry();
    if(allowed)await respond('set',{id:'4:22'});
    assert.equal((await second).isError,allowed?undefined:true);
    assert.equal(chat.events.filter(e=>e.requestId===chat.requestId && e.kind==='permission').length,1);
    fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
    await until(()=>chat.state==='done');
  }
});

test('a running tool has bounded extra silence without extending ordinary inactivity', async t=>{
  const {b,fake,request}=await fixture(t,{promptIdleTimeoutMs:120,toolIdleTimeoutMs:550});
  const chat=b.store.create(),route='/chats/'+chat.id+'/turn';
  for(const complete of [true,false]) {
    await request(route,body());
    await until(()=>chat.state==='running');
    const {process,id:sessionId}=fake.prompts.at(-1);
    const notify=status=>process.emit('notification',{method:'session/update',params:{sessionId,update:{
      sessionUpdate:status==='in_progress'?'tool_call':'tool_call_update',toolCallId:'test',status,
    }}});
    notify('in_progress');
    await delay(240);
    assert.equal(chat.state,'running');
    if(complete)notify('completed');
    await until(()=>chat.state==='failed');
    assert.match(chat.events.findLast(e=>e.kind==='finished').data.error,complete?/豆包长时间/:/工具长时间/);
  }
});

test('timings distinguish upstream silence from MCP dispatch without recording user data',async t=>{
  const bridge=await fixture(t),{b,fake,request}=bridge,chat=b.store.create();
  const input={...body(),prompt:'private example phrase'};
  await request('/chats/'+chat.id+'/turn',input);
  await until(()=>fake.prompts.length===1);
  const {process,id:sessionId}=fake.prompts[0];
  for(const status of ['in_progress','completed'])process.emit('notification',{method:'session/update',params:{sessionId,update:{
    sessionUpdate:status==='in_progress'?'tool_call':'tool_call_update',toolCallId:'private-handle',
    title:'mcp__private__figma_operations '+input.prompt,status,
  }}});
  const client=await nativeClient(t,fake,chat.id),peer=await canvasPeer(t,bridge,selection);
  const read=inspectPage(client);
  await until(()=>peer.calls().length===1);
  finishInspect(peer,peer.calls()[0]);
  await read;
  const raw=await fs.readFile(path.join(b.store.root,'canvas-timing.ndjson'),'utf8');
  const rows=raw.trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r=>r.stage),['turn','agent_call','agent_return','target','mcp','route','dispatch','receipt']);
  assert.equal(rows[4].transport,'native');
  assert.equal(rows[6].batch,rows[7].batch);
  assert.equal(rows[0].page,rows[3].page);
  for(const secret of [chat.id,input.requestId,input.prompt,selection.fileKey,selection.pageName,'private-handle'])assert.ok(!raw.includes(secret));
});

test('unrelated reads never unlock an unresolved creation but allow independent work',async t=>{
  const bridge = await runningTurn(t);
  const { fake, chat } = bridge;
  const peer=await canvasPeer(t,bridge,selection,null);
  const client=await nativeClient(t,fake,chat.id);
  const create=()=>client.callTool({name:'figma_operations',arguments:{description:'New card',operations:[{op:'create',type:'FRAME'}]}});
  const write=create();
  await until(()=>peer.calls().length===1);
  await peer.close();
  assert.equal((await write).isError,true);
  const reopened=await canvasPeer(t,bridge,selection,null);
  await liveState(client);
  assert.equal((await create()).isError,true);
  assert.equal(reopened.calls().length,0);
  const read=inspectPage(client);
  await until(()=>reopened.calls().length===1);
  finishInspect(reopened,reopened.calls()[0]);
  assert.equal((await read).isError,undefined);
  assert.equal((await create()).isError,true);
  assert.equal(reopened.calls().length,1);
  const repair=client.callTool({name:'figma_operations',arguments:{
    description:'An independent design',operations:[{op:'create',type:'FRAME',props:{name:'Another card'}}],
  }});
  await until(()=>reopened.calls().length===2);
  const {operationKey,binding,callId,digest}=reopened.calls()[1];
  reopened.send({type:'canvas_result',operationKey,digest,callId,requestId:binding.requestId,chatId:chat.id,
    result:{fileKey:binding.fileKey,pageId:binding.pageId,results:[{id:'1:3'}]}});
  assert.equal((await repair).isError,undefined);
});

test('one simulated hour of current-turn progress keeps the task running',async t=>{
  const {b,fake,request}=await fixture(t),chat=b.store.create();
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
  const start=Date.now();
  await request('/chats/'+chat.id+'/turn',body());
  while(!fake.prompts.length)await new Promise(resolve=>setImmediate(resolve));
  const {process,id:sessionId}=fake.prompts[0];
  for(let i=0;i<60;i++){
    t.mock.timers.tick(60_000);
    process.emit('notification',{method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',
      messageId:'progress',content:{type:'text',text:'.'}}}});
    assert.equal(chat.state,'running');
  }
  assert.equal(Date.now()-start,3600000);
  fake.pending.get(sessionId)({stopReason:'end_turn'});
  t.mock.timers.reset();
  await until(()=>chat.state==='done');
});

test('MCP checks pagination support on the dispatching panel before a mixed batch starts',async t=>{
  const bridge = await runningTurn(t);
  const { fake, chat } = bridge;
  const client=await nativeClient(t,fake,chat.id);
  const peer=await canvasPeer(t,bridge,selection);
  const {tools}=await client.listTools();
  assert.ok(tools.some(tool=>tool.name==='figma_delivery'));
  assert.ok(!tools.some(tool=>tool.name==='figma_execute'));
  const schema=tools.find(tool=>tool.name==='figma_operations').inputSchema.properties.operations.items.properties;
  assert.equal(schema.offset.minimum,0);
  assert.ok(schema.fields.items.enum.includes('counterAxisSizingMode'));
  const context=async()=>JSON.parse((await client.callTool({name:'figma_context',arguments:{}})).content[0].text);
  const call=operations=>client.callTool({name:'figma_operations',arguments:{description:'Check capability',operations}});
  assert.equal((await context()).pagedReads,false);
  for(const op of [{op:'find',offset:0},{op:'inspect',fields:['primaryAxisSizingMode']}]){
    const blocked=await call([{op:'create',type:'FRAME'},op]);
    assert.match(blocked.content[0].text,/整批未发送/);
  }
  assert.equal(peer.calls().length,0);
  await peer.target({...selection,pagedReads:1});
  assert.equal((await context()).pagedReads,true);
  const read=call([{op:'find',offset:200}]);
  await until(()=>peer.calls().length===1);
  const [message]=peer.calls();
  assert.equal(message.operations[0].offset,200);
  const {operationKey,digest,callId,binding}=message;
  peer.send({type:'canvas_result',operationKey,digest,callId,chatId:chat.id,requestId:binding.requestId,
    result:{fileKey:selection.fileKey,pageId:selection.pageId,results:[{total:200,next:null,nodes:[]}]}});
  assert.deepEqual(JSON.parse((await read).content[0].text).results,[{total:200,next:null,nodes:[]}]);
});

test('a completed tool revokes an outstanding grant before the turn finishes',async t=>{
  const { request, fake, chat, route } = await runningTurn(t);
  const prompt=fake.prompts[0],args={description:'Create',operations:[{op:'create',type:'FRAME'}]};
  toolEvent(prompt,'outer','in_progress','mcp__acp_1__figma_operations');
  prompt.process.emit('request',{method:'session/request_permission',id:24,params:{sessionId:prompt.id,
    toolCall:{title:'vizzie-figma / figma_operations',rawInput:args},options:[{optionId:'allow_once'}]}});
  const pending=chat.events.findLast(e=>e.kind==='permission').data;
  toolEvent(prompt,'outer','completed');
  assert.equal(fake.responses.at(-1).result.outcome.outcome,'cancelled');
  assert.equal(chat.state,'running');
  assert.equal((await request(route+'/permission',{id:pending.id,optionId:'allow_once'})).status,409);
  assert.equal(chat.events.filter(e=>e.kind==='permission_resolved').length,1);
});

test('an operation that expires waiting for Figma cannot write after reconnection',async t=>{
  const bridge = await runningTurn(t);
  const { fake, chat } = bridge;
  const client=await nativeClient(t,fake,chat.id), prompt=fake.prompts[0];
  toolEvent(prompt,'outer','in_progress','mcp__acp_1__figma_operations');
  const first=client.callTool({name:'figma_operations',arguments:{description:'Add',operations:[{op:'create',type:'FRAME'}]}});
  await until(()=>chat.events.some(e=>e.kind==='mcp'&&e.data.name==='figma_operations'));
  toolEvent(prompt,'outer','failed');
  const peer=await canvasPeer(t,bridge,selection);
  assert.equal((await first).isError,true);
  assert.equal(peer.calls().length,0);
  const read=inspectPage(client);
  await until(()=>peer.calls().length===1);
  finishInspect(peer,peer.calls()[0]);
  assert.equal((await read).isError,undefined);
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
  const write=wire.call(4,args(0.4784313725490196));
  await until(()=>peer.calls().length===1);
  finishInspect(peer,peer.calls()[0]);
  const result=await write;
  assert.equal(result.isError,undefined);
  finish();
  assert.deepEqual(await wire.call(4,args(0.4784313725490196)),result);
  assert.equal((await wire.call(5,args(0.4784313725490196))).isError,true);
  nativeOperation(prompt,args(0.5));
  nativeOperation(prompt,args(0.5));
  assert.equal((await wire.call(6,args(0.5))).isError,true);
  assert.equal(peer.calls().length,1);
});

test('pasted team commands retain every character and cannot bypass enterprise verification',async t=>{
  let verified=false, discoveries=0;
  const {b,root,fake,request}=await fixture(t,{discoverTeam:async()=>{
    discoveries++;
    return {status:verified?'ready':'partial',packages:[{source:'native',version:'0.3.4',
      skills:[{name:'card',available:true,verified,packageHash:'abc'}]}]};
  }});
  await fs.writeFile(path.join(root,'native-skills.json'),JSON.stringify({name:'demo',skills:{card:'abc'}}));
  const submit=async text=>{
    const chat=b.store.create();
    await request('/chats/'+chat.id+'/turn',{...body(),prompt:text});
    await until(()=>['failed','running'].includes(chat.state));
    return chat;
  };
  const text='  /card   保留空格\n再换行\n';
  assert.equal((await submit(text)).state,'failed');
  assert.equal(fake.prompts.length,0);
  verified=true;
  const start=discoveries;
  assert.equal((await submit(text)).state,'running');
  assert.equal(discoveries,start+2);
  assert.equal(fake.prompts[0].text,text);
  assert.deepEqual(fake.prompts[0].blocks,[]);
  assert.equal((await submit('/other 示例')).state,'running');
  assert.equal(fake.prompts[1].text,'/other 示例');
  assert.equal(discoveries,start+2);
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
  fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
  await until(() => chat.state === 'done');
  return { ...bridge, reads, nextRead, replies: () => doubaoReplies(chat.events, chat.state) };
}

test('native history recovers a delayed answer without tools, private text or other sessions', async t => {
  const { chat, fake, replies, nextRead } = await delayedAnswer(t);
  (await nextRead()).resolve(activeHistory);
  const { process, resolve } = await nextRead();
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
  await until(() => replies()[0].outcome.reply === 'done');
  assert.deepEqual(replyBodies(chat), [[firstResult]]);
  assert.doesNotMatch(JSON.stringify(chat.events), /outside|reasoning|history must not duplicate/);
  assert.deepEqual(fake.prompts.map(item => item.text), [firstQuestion]);
});

const interleaved = (...answers) => [replayTool('work', 'in_progress'), replayTool('delivery', 'in_progress'),
  ...answers, failedTool('work'), failedTool('delivery')];

for (const { name, prompt = '9 + 4?', stream = interleaved(firstAnswer, secondAnswer), prewarm = true, early, reopen } of [
  { name: 'prewarmed connection and restart', reopen: true },
  { name: 'reverse order', stream: interleaved(secondAnswer, firstAnswer) },
  { name: 'cold connection', prewarm: false, stream: [historyText('child-a', 'Morning starts here'),
    replayTool('child-work'), replayTool('child-wait'), historyText('child-result', firstResult),
    historyText('child-b', 'Bright Day'), secondAnswer] },
  { name: 'repeated prompt', prompt: firstQuestion },
  { name: 'attachment only', prompt: '' },
  { name: 'completion while the follow-up waits', early: true },
]) {
  test('native history owns the delayed answer across ' + name, async t => {
    const { request, route, fake, chat, root, close, replies, reads, nextRead } = await delayedAnswer(t, prewarm);
    const first = await nextRead();
    assert.equal(replies()[0].outcome.reply, null);
    const attachments = prompt ? [] : [{ name: 'example.txt', mimeType: 'text/plain', data: 'YQ==' }];
    assert.equal((await request(route + '/turn', { ...body(), prompt, attachments })).status, 202);
    first.resolve(activeHistory);
    const retry = await nextRead();
    assert.equal(chat.state, 'connecting');
    assert.equal(fake.prompts.length, 1);
    assert.equal(replies()[0].checkingReply, true);
    assert.deepEqual(replies()[0].body, []);
    retry.resolve(early ? completeHistory : draftHistory);
    await until(() => fake.prompts.length === 2);
    assert.equal(startedRegistration(chat).prewarmHit, prewarm);
    const prior = early ? [firstResult] : [];
    assert.deepEqual(replyBodies(chat), [prior, []]);
    for (const update of stream) {
      emitNative(fake.prompts[1].process, chat.sessionId, update);
      const second = replies()[1];
      assert.deepEqual(second.body, []);
      assert.deepEqual(second.steps, []);
    }
    assert.equal(reads.length, 0);
    fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
    (await nextRead()).resolve(early ? completeHistory : pendingDelivery);
    const check = await nextRead();
    assert.deepEqual(replyBodies(chat), [prior, []]);
    assert.equal(replies()[1].outcome.reply, null);
    const user = prompt || '[example.txt](<' + fake.prompts[1].blocks[0].uri + '>)';
    check.resolve([...completeHistory, historyText('user-b', user, 'user_message_chunk'), secondAnswer]);
    await until(() => !replies()[1].checkingReply);
    const owners = kind => chat.events.filter(e => e.kind === kind).map(e => e.requestId).sort();
    assert.deepEqual(owners('native_history'), owners('user'));
    const expected = [[firstResult], ['13']];
    assert.deepEqual(replyBodies(chat), expected);
    assert.deepEqual(replies().map(turn => turn.outcome.reply), ['done', 'done']);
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

test('ordinary complete streams never schedule a history read', async t => {
  const { request, fake, chat, route } = await runningTurn(t, { historyDelays: [0] });
  const emit = update => emitNative(fake.prompts[0].process, chat.sessionId, update);
  emit(replayTool('read'));
  emit(historyText('answer', 'Hello'));
  assert.equal(doubaoReplies(chat.events, chat.state)[0].body[0].text, 'Hello');
  fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
  await until(() => chat.state === 'done');
  await request(route + '/events?after=0');
  await delay(0);
  assert.equal(fake.registrations.filter(r => r.method === 'load').length, 0);
});

test('an interrupted stream without tools does not quarantine a new reply', async t => {
  const { request, fake, chat, route } = await runningTurn(t, { historyDelays: [1] });
  fake.prompts[0].process.emit('disconnect', Error('disconnected'));
  await until(() => chat.state === 'interrupted');
  await request(route + '/turn', body());
  await until(() => fake.prompts.length === 2);
  emitNative(fake.prompts[1].process, chat.sessionId, historyText('answer', 'Hello'));
  assert.equal(doubaoReplies(chat.events, chat.state)[1].body[0].text, 'Hello');
  fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
  await until(() => chat.state === 'done');
});

test('a queued follow-up can be cancelled without taking a foreground slot or cancelling the earlier answer', async t => {
  const { b, request, route, chat, fake, nextRead } = await delayedAnswer(t);
  const pending = await nextRead();
  const followUp = body();
  assert.equal((await request(route + '/turn', followUp)).status, 202);
  for (let i = 0; i < 4; i++) {
    const other = b.store.create();
    assert.equal((await request('/chats/' + other.id + '/turn', body())).status, 202);
  }
  assert.equal(chat.state, 'connecting');
  assert.equal((await request(route + '/cancel', { requestId: followUp.requestId })).status, 202);
  await until(() => chat.state === 'cancelled');
  pending.resolve([]);
  (await nextRead()).resolve(completeHistory);
  await until(() => chat.events.some(e => e.kind === 'native_history'));
  const turns = doubaoReplies(chat.events, chat.state);
  assert.equal(turns[0].body[0].text, firstResult);
  assert.equal(turns[1].outcome.reply, 'cancelled');
  assert.equal(fake.prompts.filter(prompt => prompt.id === chat.sessionId).length, 1);
});

test('an incomplete or conflicting replay expires without guessing a successful answer', async t => {
  const { chat, fake, replies, nextRead } = await delayedAnswer(t);
  (await nextRead()).resolve(draftHistory);
  (await nextRead()).resolve([...draftHistory, historyText('other', firstQuestion, 'user_message_chunk'),
    replayTool('work'), historyText('foreign', 'Wrong')]);
  await until(() => chat.events.some(e => e.kind === 'history_checked'));
  const [turn] = replies();
  assert.equal(turn.outcome.reply, 'missing_reply');
  assert.deepEqual(turn.body, []);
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

async function hostedCanvas(t, previous) {
  const {runtime}=await import('./doubao-canvas-fixture.js');
  const canvas=previous?.canvas??runtime(),{host}=canvas;
  const bridge=await fixture(t,{root:previous?.bridge.root}),{b,fake,request}=bridge;
  const chat=previous?b.store.get(previous.chat.id):b.store.create();
  const page={...selection,fileKey:host.fileKey,pageId:host.currentPage.id};
  const panelId='b'.repeat(32);
  const peer=await canvasPeer(t,bridge,{...page,panelId},1,host);
  const focus=async target=>{
    canvas.setPage(target);
    page.pageId=target.id;
    await peer.target({...page,panelId});
  };
  const submit=async(prompt,current=chat)=>{
    const input={...body(),selection:page,prompt,panelId};
    await host.ui.onmessage({type:'snapshot',chatId:current.id,requestId:input.requestId});
    assert.equal((await request('/chats/'+current.id+'/turn',input)).status,202);
    await until(()=>current.state==='running');
    return nativeClient(t,fake,current.id);
  };
  const stop=async()=>{
    assert.equal((await request('/chats/'+chat.id+'/cancel',{requestId:chat.requestId})).status,202);
    await until(()=>chat.state==='cancelled');
  };
  const finish=async()=>{
    fake.pending.get(chat.sessionId)({stopReason:'end_turn'});
    await until(()=>chat.state==='done');
  };
  return {host,chat,peer,submit,stop,setFontWait:canvas.setFontWait,bridge,page,canvas,finish,focus};
}

test('invalid batch parameters never reserve the output and a new call can correct them',async t=>{
  const {host,peer,submit,chat,stop}=await hostedCanvas(t);
  const client=await submit('Create two cards');
  const draw=(client,name,valid)=>client.callTool({name:'figma_operations',arguments:{description:'Make card',operations:[
    {op:'create',type:'FRAME',as:'card',props:{name},...(valid?{deliverable:true}:{})},
    {op:'create',type:'TEXT',parentId:'@card',props:{characters:name},...(valid?{}:{deliverable:'@card'})},
  ]}});
  for(const name of ['First','Second']){
    const response=await draw(client,name,false);
    assert.equal(response.isError,true);
    assert.match(response.content[0].text,/交付节点标记无效/);
  }
  assert.equal(peer.calls().length,0);
  assert.equal(chat.events.some(e=>e.kind==='canvas_started'),false);
  assert.equal(Object.keys(chat.toolReceipts??{}).length,0);
  assert.equal((await draw(client,'First',true)).isError,undefined);
  await stop();
  const next=await submit('Continue');
  assert.equal((await draw(next,'Second',true)).isError,undefined);
  assert.deepEqual(host.currentPage.children.map(n=>n.name),['First','Second']);
  assert.equal(peer.calls().length,2);
});

test('a failed precondition permits a new invocation but never replays the rejected call',async t=>{
  const {host,peer,submit,chat,stop,setFontWait}=await hostedCanvas(t);
  const client=await submit('Add title');
  const run=callId=>client.callTool({name:'figma_operations',arguments:{callId,description:'Create title',operations:[
    {op:'inspect',nodeId:'page'},
    {op:'create',type:'TEXT',props:{characters:'Title',fontName:{family:'Fixture',style:'Book'}},deliverable:true},
  ]}});
  const original=randomUUID();
  setFontWait(async()=>{throw Error('Font missing');});
  const response=await run(original);
  assert.equal(response.isError,true);
  assert.equal(host.currentPage.children.length,0);
  assert.equal(chat.toolReceipts[peer.calls()[0].operationKey].state,'failed');
  setFontWait(async()=>{});
  assert.equal((await run(original)).isError,true);
  assert.equal(peer.calls().length,1);
  assert.equal((await run(randomUUID())).isError,undefined);
  assert.equal(host.currentPage.children.length,1);
  await stop();
  const reply=doubaoReplies(chat.events,chat.state).at(-1);
  assert.equal(reply.outcome.canvas,'verified');
  assert.equal(reply.canvas.needsReadback,false);
  assert.equal(reply.uncertainWork,'');
});

test('a lost pre-mutation refusal requires the original journal before allowing a new write',async t=>{
  const {bridge,page,host,chat,peer,submit,stop,setFontWait}=await hostedCanvas(t);
  const client=await submit('Create a title');
  const draw=client=>client.callTool({name:'figma_operations',arguments:{description:'Add title',operations:[
    {op:'create',type:'TEXT',props:{name:'Title',fontName:{family:'Fixture',style:'Book'}},deliverable:true},
  ]}});
  setFontWait(async()=>{throw Error('Font missing');});
  host.ui.postMessage=message=>{
    if(message.type==='canvas_result')void peer.close();
    else peer.send(message);
  };
  assert.equal((await draw(client)).isError,true);
  const receipt=chat.toolReceipts[peer.calls()[0].operationKey];
  assert.equal(receipt.state,'unknown');
  assert.equal(host.currentPage.children.length,0);
  await stop();
  const next=await submit('Continue');
  const other=await canvasPeer(t,bridge,page);
  const [lookup]=other.lookups();
  const rejection={...lookup,type:'canvas_receipt_result',state:'rejected',notApplied:{fileKey:page.fileKey,pageId:page.pageId}};
  other.send({...rejection,requestId:chat.requestId});
  other.send({...rejection,notApplied:{...rejection.notApplied,pageId:'9:0'}});
  await other.flush();
  assert.equal(receipt.state,'unknown');
  assert.equal((await draw(next)).isError,true);
  assert.equal(other.calls().length,0);
  await other.close();

  const recovered=await canvasPeer(t,bridge,page,1,host);
  await until(()=>receipt.state==='failed');
  assert.equal(recovered.calls().length,0);
  assert.equal(doubaoReplies(chat.events,chat.state)[0].outcome.canvas,null);
  setFontWait(async()=>{});
  assert.equal((await draw(next)).isError,undefined);
  assert.equal(host.currentPage.children.length,1);
});

test('an older or mismatched write error remains ambiguous regardless of its text',async t=>{
  const bridge = await runningTurn(t);
  const { fake, chat } = bridge;
  const peer=await canvasPeer(t,bridge,selection,null);
  const client=await nativeClient(t,fake,chat.id);
  const draw=name=>client.callTool({name:'figma_operations',arguments:{description:name,operations:[
    {op:'create',type:'FRAME',props:{name}},
  ]}});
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

test('a stopped canvas batch keeps exactly eight editable outputs across continuation',async t=>{
  const {host,peer,submit,stop}=await hostedCanvas(t);
  const client=await submit('Make eight posters');
  const items=Array.from({length:8},(_,i)=>({key:'p'+i,name:'Poster '+i,type:'FRAME',text:'Title '+i}));
  assert.equal((await delivery(client,{action:'plan',items})).summary.total,8);
  const first=await createPosters(client,items.slice(0,6));
  assert.equal((await delivery(client,{action:'verify',links:outputLinks(first,items)})).summary.verified,6);
  const gate=Promise.withResolvers(),save=host.clientStorage.setAsync;
  host.clientStorage.setAsync=async(key,value)=>{
    if(value.state==='done')await gate.promise;
    return save(key,value);
  };
  const actual=()=>host.currentPage.children.map(n=>[n.id,n.name,n.children[0]?.characters]);
  const last=createPosters(client,items.slice(6));
  await until(()=>actual().at(7)?.[2]===items[7].text);
  const before=actual();
  try{
    assert.deepEqual(before.map(([,name,title])=>[name,title]),items.map(i=>[i.name,i.text]));
    await stop();
    await until(()=>peer.messages.some(m=>m.type==='revoke_request'));
  }finally{gate.resolve();}
  await last;
  const next=await submit('Continue');
  assert.equal((await delivery(next,{action:'verify'})).summary.verified,6);
  const recovered=await createPosters(next,items.slice(6));
  assert.equal((await delivery(next,{action:'verify',links:outputLinks(recovered,items.slice(6))})).summary.verified,8);
  assert.deepEqual(actual(),before);
  assert.equal(peer.calls().filter(c=>c.operations.some(o=>o.op==='create')).length,2);
});

test('a partial canvas result links the completed output and prevents a second copy',async t=>{
  const {host,peer,submit,chat,stop}=await hostedCanvas(t);
  const client=await submit('Create a card');
  const run=()=>client.callTool({name:'figma_operations',arguments:{description:'Create and edit',operations:[
    {op:'create',type:'FRAME',props:{name:'Card'},deliverable:true},
    {op:'set',nodeId:'4:999',props:{name:'Missing'}},
  ]}});
  assert.equal((await run()).isError,true);
  assert.equal((await run()).isError,true);
  assert.equal(peer.calls().length,1);
  assert.equal(host.currentPage.children.length,1);
  await stop();
  const reply=doubaoReplies(chat.events,chat.state).at(-1);
  assert.equal(reply.outcome.canvas,'uncertain');
  assert.equal(reply.canvas.primary[0].nodeId,host.currentPage.children[0].id);
});

test('a later edit is applied again and a distinct same-name design can be created after stop',async t=>{
  const {host,submit,stop}=await hostedCanvas(t);
  const run=(client,op)=>client.callTool({name:'figma_operations',arguments:{description:'Design',operations:[op]}});
  const create=width=>({op:'create',type:'FRAME',props:{name:'Card'},width,height:100});
  const client=await submit('Make a card');
  assert.equal((await run(client,create(100))).isError,undefined);
  const card=host.currentPage.children[0];
  const edit={op:'set',nodeId:card.id,props:{x:40}};
  assert.equal((await run(client,edit)).isError,undefined);
  await stop();
  card.x=20;
  const next=await submit('Restore the position and add a wider card');
  assert.equal((await run(next,edit)).isError,undefined);
  assert.equal(card.x,40);
  assert.equal((await run(next,create(120))).isError,undefined);
  assert.deepEqual(host.currentPage.children.map(n=>n.width),[100,120]);
});

test('only a confirmed refusal of the first input allows replacing a missing session on a later manual send',async t=>{
  for(const mode of ['rejected','legacy','legacyMixed','previous','activity','disconnect','unrelated'])await t.test(mode,async t=>{
    const {b,fake,request,root,close}=await fixture(t);
    const chat=b.store.create();
    const route='/chats/'+chat.id+'/turn';
    const first={...body(),attachments:[{name:'brief.txt',data:'YQ=='}]};
    if(mode==='previous'){
      fake.onPrompt=()=>({stopReason:'end_turn'});
      await request(route,body());
      await until(()=>chat.state==='done');
    }
    fake.onPrompt=()=>{
      const {process,id}=fake.prompts.at(-1);
      if(mode==='activity')process.emit('notification',{method:'session/update',params:{sessionId:id,update:{sessionUpdate:'agent_thought_chunk'}}});
      if(mode==='disconnect'){
        queueMicrotask(()=>process.emit('disconnect',Error('Disconnected')));
        return new Promise(()=>{});
      }
      throw Object.assign(Error('Invalid params'),{code:mode==='unrelated'?-32603:-32602});
    };
    await request(route,first);
    await until(()=>['failed','interrupted'].includes(chat.state));
    const finished=chat.events.at(-1);
    assert.equal(finished.kind,'finished');
    assert.equal(!!finished.data.rejected,!['activity','disconnect','unrelated'].includes(mode));
    if(mode.startsWith('legacy')){
      delete finished.data.rejected;
      finished.data.error=mode==='legacyMixed'?'文件不属于本轮附件。':'Invalid params: File references on this host require client fs/read_text_file support.';
      b.store.save(chat);
      if(mode==='legacy'){
        const id=randomUUID();
        chat.requests[id]={state:'failed'};
        b.store.event(chat,'user',{text:'second attempt'},id);
        b.store.event(chat,'finished',{state:'failed',error:'Resource not found'},id);
      }
    }
    await close();
    const next=await fixture(t,{root});
    const loaded=next.b.store.get(chat.id);
    const oldId=loaded.sessionId;
    next.fake.onRegister=({method})=>{
      if(method==='load')throw Object.assign(Error('Resource not found'),{code:-32002});
    };
    next.fake.onPrompt=()=>({stopReason:'end_turn'});
    assert.equal((await next.request(route,first)).status,200);
    assert.equal(next.fake.prompts.length,0);
    await next.request(route,{...body(),prompt:'manual'});
    await until(()=>['failed','done'].includes(loaded.state));
    const canRecover=['rejected','legacy','legacyMixed'].includes(mode);
    assert.equal(loaded.state,canRecover?'done':'failed');
    assert.equal(loaded.sessionId!==oldId,canRecover);
    assert.deepEqual(next.fake.prompts.map(p=>p.text),canRecover?['manual']:[]);
    assert.equal(loaded.events.filter(e=>e.kind==='user'&&e.requestId===first.requestId).length,1);
  });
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
      next.fake.pending.get(next.fake.prompts[0].id)({stopReason:'end_turn'});
      await until(()=>next.b.store.get(chat.id).state==='done');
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
  assert.equal((await (await fetch(url+'/health')).json()).connected,false);
  assert.equal((await fetch(url+'/capabilities')).status,401);
  const headers = {Authorization:'Bearer '+token};
  const status = await fetch(url+'/capabilities',{headers});
  assert.equal(status.status,503);
  assert.equal((await status.json()).issue,'doubao_starting');
  assert.equal((await fetch(url+'/connector-update')).status,401);
  const update = await fetch(url+'/connector-update',{headers});
  assert.equal(update.status,200);
  const receipt = await update.json();
  assert.equal(receipt.backgroundUpdate,false);
  assert.equal(receipt.installed.releaseManifestProtocol,1);
  assert.equal(typeof receipt.installed.version,'string');
  const invalid = await fetch(url+'/connector-update',{headers,method:'POST',body:'{}'});
  assert.equal(invalid.status,400);
  const attempt = await fetch(url+'/connector-update',{headers,method:'POST',body:JSON.stringify({version:receipt.installed.version})});
  assert.equal((await attempt.json()).issue,'release_changed');
  assert.equal((await fetch(url+'/chats',{headers,method:'POST',body:'{}'})).status,503);
  const release = await acquireMaintenance(root,port);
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

test('bridge exposes general account skills, runs them without a team package, and blocks team impersonation', async t => {
  let general = [
    { name: 'gen-helper', key: 'system:s1', sourceType: 'system', sourceId: 's1', displayName: 'Gen Helper', scope: 'other', available: true, verified: true },
  ];
  const { request, fake, b } = await fixture(t, {
    discoverSkills: async (_userId, _commands, _root, excluded) => general.filter(item => !excluded.has(item.name)),
    discoverTeam: async () => ({ status: 'missing', packages: [], message: 'missing' }),
  });
  const caps = await (await request('/capabilities')).json();
  assert.equal(caps.accountSkillProtocol, 1);
  assert.deepEqual(caps.skills.map(s => s.key), ['system:s1']);

  // General skill works even without a team package header.
  const chat = await createChat(request);
  const res = await request(`/chats/${chat.id}/turn`, { ...body(), skill: 'gen-helper', prompt: 'run it', expectedSkillScope: 'other', expectedSkillKey: 'system:s1' });
  assert.equal(res.status, 202);
  await until(() => fake.prompts.length === 1);
  assert.equal(fake.prompts[0].text, '/gen-helper run it');
  fake.pending.get(fake.prompts[0].id)({ stopReason: 'end_turn' });
  await until(() => b.store.get(chat.id).state === 'done');

  // Changed key is rejected without sending to ACP.
  const stale = await request(`/chats/${chat.id}/turn`, { ...body(), skill: 'gen-helper', prompt: 'stale', expectedSkillScope: 'other', expectedSkillKey: 'personal:gen-helper' });
  assert.equal(stale.status, 202);
  await until(() => b.store.get(chat.id).state === 'failed');
  assert.equal(fake.prompts.length, 1);

  // Team skill name in native config can never fall back to a same-name general skill.
  await fs.writeFile(path.join(path.dirname(b.store.root), '..', 'native-skills.json'), JSON.stringify({
    name: 'team-pkg', version: '0.3.4', skills: { 'team-only': 'a'.repeat(64) },
  }));
  general = [...general, { name: 'team-only', key: 'personal:team-only', sourceType: 'personal', sourceId: 'team-only', displayName: 'Fake', scope: 'other', available: true, verified: true }];
  const capsWithNative = await (await request('/capabilities', undefined, { 'X-Vizzie-Skill-Package': 'team-pkg' })).json();
  assert.equal(capsWithNative.skills.some(s => s.name === 'team-only'), false);
});
