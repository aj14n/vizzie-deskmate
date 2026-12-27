import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { createDoubaoBridge } from '../bridge/doubao-server.js';
import { CANVAS_PROTOCOL } from '../bridge/doubao-operation-contract.js';

export const models=[{id:'sol',name:'Example Model',efforts:['medium','high'],default_effort:'high'}];
export const selection={fileKey:'fileA',pageId:'1:2',pageName:'验收页',nodes:[]};
export const body=()=>({requestId:randomUUID(),prompt:'创建示例徽章 https://example.test/doc',selection,model:'sol',effort:'medium'});
export class FakeACP {
  prompts=[];pending=new Map();config=new Map();registrations=[];responses=[];clients=new Map();
  async finish(chat) {
    this.pending.get(chat.sessionId)({stopReason:'end_turn'});
    await until(() => chat.state === 'done');
  }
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
      confirmsMissingSession:async (sessionId,cwd)=>this.confirmsMissing?.(sessionId,cwd),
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
export async function fixture(t,{root:existingRoot,fake=new FakeACP(),...options}={}){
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
export async function createChat(request) {
  const response = await request('/chats', {});
  assert.equal(response.status, 201);
  return response.json();
}
export function toolEvent(prompt,toolCallId,status,title,rawInput) {
  const sessionUpdate=['pending','in_progress'].includes(status)?'tool_call':'tool_call_update';
  prompt.process.emit('notification',{method:'session/update',params:{sessionId:prompt.id,
    update:{sessionUpdate,toolCallId,status,title,rawInput}}});
}
export function nativeOperation(prompt, args) {
  const id=randomUUID();
  toolEvent(prompt,id,'pending','vizzie-figma / figma_operations',args);
  toolEvent(prompt,id,'in_progress');
  return ()=>toolEvent(prompt,id,'completed');
}
export async function nativeClient(t, fake, chatId) {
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
// Fixture polling stays independent of the bridge's mocked deadlines.
export async function until(check) {
  for (let i=0;i<200;i++) {
    if (check()) return;
    await delay(5);
  }
  throw Error('Condition not reached');
}

export async function panelSocket(t,{url,root,codexScope},options){
  const peer=new WebSocket(url.replace('http:','ws:')+'/events',options);
  const messages=[];
  peer.on('message',bytes=>messages.push(JSON.parse(bytes.toString())));
  t.after(()=>peer.close());
  await once(peer,'open');
  const send=message=>peer.send(JSON.stringify(message));
  const reply=once(peer,'message');
  send({type:'hello',codexScope,token:await fs.readFile(path.join(root,'pairing-token'),'utf8')});
  await reply;
  return {socket:peer,messages,send};
}

export async function canvasPeer(t,bridge,initialTarget,receiptLookup=1,host){
  const {socket:peer,messages,send}=await panelSocket(t,bridge);
  assert.equal(messages[0].type,'ready');
  const flush=async()=>{const pong=once(peer,'pong');peer.ping();await pong;};
  const target=async(value,feature=receiptLookup)=>{
    send({type:'target',...(host && {canvasChecks:1}),...value,protocol:CANVAS_PROTOCOL,receiptLookup:feature});
    await flush();
  };
  if(host){
    host.ui.postMessage=send;
    peer.on('message',bytes=>{
      const message=JSON.parse(bytes.toString());
      if(['canvas_call','canvas_receipt_lookup','canvas_export_ack','revoke_request'].includes(message.type))void host.ui.onmessage(message);
    });
  }
  if(initialTarget)await target(initialTarget);
  const close=async()=>{const closed=once(peer,'close');peer.close();await closed;};
  function reply({operationKey,callId,digest,binding}, results = [{id:binding.pageId,type:'PAGE'}]) {
    const {chatId,requestId,fileKey,pageId} = binding;
    send({type:'canvas_result',operationKey,callId,digest,chatId,requestId,result:{fileKey,pageId,results}});
  }
  return {socket:peer,messages,send,flush,target,close,reply,
    calls:()=>messages.filter(message=>message.type==='canvas_call'),
    lookups:()=>messages.filter(message=>message.type==='canvas_receipt_lookup')};
}

export function toolValue({isError,content}) {
  if(isError)throw Error(content[0].text);
  return JSON.parse(content[0].text);
}
