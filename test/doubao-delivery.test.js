import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { runtime } from './doubao-canvas-fixture.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';
import { selection, body, fixture, createChat, nativeClient, until, canvasPeer, toolValue } from './doubao-server-fixture.js';

async function hostedCanvas(t, previous) {
  if (previous) await previous.bridge.close();
  const canvas=previous?.canvas??runtime(),{host}=canvas;
  const bridge=await fixture(t,{root:previous?.bridge.root}),{b,fake,request}=bridge;
  const chat=previous?b.store.get(previous.chat.id):b.store.create();
  const page={...selection,fileKey:host.fileKey,pageId:host.currentPage.id,viewport:host.viewport};
  const panelId='b'.repeat(32);
  const peer=await canvasPeer(t,bridge,{...page,panelId},1,host);
  const focus=async target=>{
    canvas.setPage(target);
    page.pageId=target.id;
    await peer.target({...page,panelId});
  };
  const submit=async(prompt,{current=chat,openMcp=true}={})=>{
    const selected = host.currentPage.selection.map(({ id, name, type }) => ({ id, name, type }));
    const input={...body(),selection:{ ...page, nodes:selected },prompt,panelId};
    await host.ui.onmessage({type:'snapshot',chatId:current.id,requestId:input.requestId});
    assert.equal((await request('/chats/'+current.id+'/turn',input)).status,202);
    await until(()=>current.state==='running');
    if(openMcp) return nativeClient(t,fake,current.id);
  };
  const stop=async()=>{
    assert.equal((await request('/chats/'+chat.id+'/cancel',{requestId:chat.requestId})).status,202);
    await until(()=>chat.state==='cancelled');
  };
  return {host,chat,peer,submit,stop,setFontWait:canvas.setFontWait,bridge,page,canvas,finish:()=>fake.finish(chat),focus};
}

function beforeNextWrite({ui}, op, change) {
  const receive = ui.onmessage;
  ui.onmessage = message => {
    if (message.type === 'canvas_call' && message.operations[0].op === op) {
      ui.onmessage = receive;
      change(message);
    }
    return receive(message);
  };
}

function loseCanvasResult(host, peer) {
  host.ui.postMessage = message => {
    if (message.type === 'canvas_result') void peer.close();
    else peer.send(message);
  };
}

test('invalid batch parameters never reserve the output and a new call can correct them',async t=>{
  const {host,peer,submit,chat,stop}=await hostedCanvas(t);
  const client=await submit('Create two cards');
  const draw=(client,name,valid)=>invokeCanvas(client,
    {op:'create',type:'FRAME',as:'card',props:{name},...(valid?{deliverable:true}:{})},
    {op:'create',type:'TEXT',parentId:'@card',props:{characters:name},...(valid?{}:{deliverable:'@card'})},
  );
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

for (const lost of [false,true]) test('a rejected write needs a new invocation after ' +
  (lost ? 'recovering the original journal' : 'a live preflight refusal'),async t=>{
  const {bridge,page,host,chat,peer,submit,stop,setFontWait}=await hostedCanvas(t);
  let client=await submit('Create a title');
  const run=callId=>client.callTool({name:'figma_operations',arguments:{callId,description:'Create title',operations:[
    {op:'inspect',nodeId:'page'},
    {op:'create',type:'TEXT',props:{characters:'Title',fontName:{family:'Fixture',style:'Book'}},deliverable:true},
  ]}});
  const original=randomUUID();
  setFontWait(async()=>{throw Error('Font missing');});
  if (lost) loseCanvasResult(host, peer);
  assert.equal((await run(original)).isError,true);
  const receipt=chat.toolReceipts[peer.calls()[0].operationKey];
  assert.equal(host.currentPage.children.length,0);
  setFontWait(async()=>{});
  if (lost) {
    assert.equal(receipt.state,'unknown');
    await stop();
    client=await submit('Continue');
    const other=await canvasPeer(t,bridge,page);
    const [lookup]=other.lookups();
    const rejection={...lookup,type:'canvas_receipt_result',state:'rejected',notApplied:{fileKey:page.fileKey,pageId:page.pageId}};
    other.send({...rejection,requestId:chat.requestId});
    other.send({...rejection,notApplied:{...rejection.notApplied,pageId:'9:0'}});
    await other.flush();
    assert.equal(receipt.state,'unknown');
    assert.equal((await run(randomUUID())).isError,true);
    assert.equal(other.calls().length,0);
    await other.close();
    const recovered=await canvasPeer(t,bridge,page,1,host);
    await until(()=>receipt.state==='failed');
    assert.equal(recovered.calls().length,0);
    assert.equal(doubaoReplies(chat.events,chat.state)[0].canvas,null);
  } else {
    assert.equal(receipt.state,'failed');
    assert.equal((await run(original)).isError,true);
    assert.equal(peer.calls().length,1);
  }
  toolValue(await run(randomUUID()));
  assert.equal(host.currentPage.children.length,1);
  await stop();
  const reply=doubaoReplies(chat.events,chat.state).at(-1);
  assert.deepEqual(reply.canvas.map(item=>item.nodeId), [host.currentPage.children[0].id]);
  assert.ok(!chat.events.findLast(e=>e.kind==='canvas_finished').data.result.requiresReadback);
});

test('a full disk before dispatch never writes, and after dispatch recovers only the original artwork', async t => {
  const original = await hostedCanvas(t);
  const { chat, bridge, host, canvas } = original;
  const client = await original.submit('Make a card');
  const {store} = bridge.b;
  const save = store.save.bind(store);
  let blocked = 'canvas_started';
  store.save = current => {
    if (current.events.at(-1)?.kind === blocked) throw Error('No space');
    save(current);
  };
  const draw = client => invokeCanvas(client, {op:'create',type:'FRAME',name:'Card',deliverable:true});
  assert.equal((await draw(client)).isError, true);
  assert.equal(canvas.creations(), 0);
  assert.deepEqual(chat.toolReceipts, {});
  blocked = 'canvas_finished';
  assert.equal((await draw(client)).isError, true);
  const id = host.currentPage.children[0].id;
  assert.equal(canvas.creations(), 1);
  assert.ok(!chat.events.some(e => e.kind === 'canvas_finished' && e.data.state === 'done'));
  blocked = '';
  await original.stop();
  const resumed = await hostedCanvas(t, original);
  await until(()=>resumed.chat.events.some(e=>e.kind==='canvas_finished' && e.data.reconciled));
  assert.equal(doubaoReplies(resumed.chat.events,resumed.chat.state)[0].canvas[0].nodeId, id);
  assert.equal((await draw(await resumed.submit('Continue'))).isError, true);
  await resumed.finish();
  assert.equal(canvas.creations(), 1);
});

// The legacy connector hashed JSON in the original field order.
function legacyCreation(binding, operations) {
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const [card] = operations;
  return {
    digest:digest({ binding, operations }),
    write:{
      page:JSON.stringify([binding.fileKey, binding.pageId]), batch:digest(operations), batchId:7,
      targets:[digest(['output', card.parentId || binding.pageId, card.props.name])], creates:true,
    },
  };
}

for (const failure of ['lost legacy receipt', 'lost receipt', 'failed readback', 'failed automatic readback']) {
  test('stop and continue after ' + failure + ' preserves the exact two original nodes', async t => {
    const original = await hostedCanvas(t);
    const { host, peer, chat, canvas, bridge } = original;
    const client = await original.submit('Make two cards');
    // A crash can expose any committed JSON, not just the last one. A receipt
    // must never appear there without the event needed to restore its UI.
    const {store} = bridge.b;
    const save = store.save.bind(store), torn = [];
    store.save = current => {
      save(current);
      for (const [key, receipt] of Object.entries(current.toolReceipts ?? {})) {
        const callId = key.split('/').at(-1);
        const latest = current.events.findLast(e => e.data.callId === callId);
        const state = latest?.kind === 'canvas_started' ? 'pending' : latest?.data.state;
        if (receipt.state !== state) torn.push([receipt.state, state]);
      }
    };
    const draw = (client, name, inspect = false) => invokeCanvas(client,
      { op: 'create', type: 'FRAME', props: { name }, deliverable: true },
      ...(inspect ? [{ op: 'inspect', nodeId: '4:999' }] : []),
    );
    // Interrupt either the first card (one still missing) or the last one.
    const missing = failure === 'lost receipt' || failure === 'failed automatic readback';
    const interrupted = missing ? 'First' : 'Second';
    const expected = missing ? [] : [toolValue(await draw(client, 'First')).deliverables[0].nodeId];
    const legacy = failure === 'lost legacy receipt', lost = failure.startsWith('lost');
    let legacyReceipt;
    if (legacy) {
      await peer.target({ ...original.page, panelId:'b'.repeat(32), canvasChecks:0 });
      beforeNextWrite(host, 'create', message => {
        const { binding, operations } = message;
        const [card] = operations;
        operations[0] = { type:card.type, op:card.op, props:card.props, deliverable:true };
        legacyReceipt = legacyCreation(binding, operations);
        message.digest = legacyReceipt.digest;
      });
    }
    if (lost) loseCanvasResult(host, peer);
    if (failure === 'failed automatic readback') {
      // Simulate an unavailable layer only on the automatic read, after
      // the real executor created it. The next request sees the original.
      beforeNextWrite(host, 'create', ({operations}) => {
        const read = operations.at(-1);
        assert.equal(read.op, 'inspect');
        assert.equal(read.nodeId, '@' + operations[0].as);
        read.nodeId = '4:999';
      });
    }
    const manual = failure === 'failed readback';
    assert.equal((await draw(client, interrupted, manual)).isError, true);
    const saved = host.currentPage.children.at(-1).id;
    expected.push(saved);
    assert.deepEqual(torn, []);
    const { operationKey } = peer.calls().at(-1);
    const prior = chat.toolReceipts[operationKey];
    assert.equal(prior.operationCount, legacy ? 1 : manual ? 3 : 2);
    assert.equal(prior.inputCount, legacy ? undefined : manual ? 2 : 1);
    if (lost) {
      assert.equal(prior.state, 'unknown');
      if (legacy) Object.assign(prior, legacyReceipt);
    } else {
      assert.equal(prior.state, 'partial');
      assert.equal(prior.result.completedOperations, 1);
      assert.deepEqual(prior.result.created, [saved]);
    }
    await original.stop();
    const sessionId = chat.sessionId;
    const resumed = await hostedCanvas(t, original);
    const receipt = resumed.chat.toolReceipts[operationKey];
    await until(() => receipt.state === (lost ? 'done' : 'partial'));
    assert.equal(resumed.peer.calls().length, 0);
    const reply = doubaoReplies(resumed.chat.events, resumed.chat.state)[0];
    assert.deepEqual(reply.canvas.map(item => item.nodeId), expected);
    if (!legacy) assert.ok(receipt.state === 'partial' || receipt.result.requiresReadback);
    const next = await resumed.submit('Continue');
    assert.equal(resumed.chat.sessionId, sessionId);
    const read = toolValue(await invokeCanvas(next, { op: 'inspect', nodeId: 'page', children: true }));
    assert.deepEqual(read.results[0].children.map(node => node.id), expected);
    assert.equal((await draw(next, interrupted)).isError, true);
    for (const parentId of ['page', host.currentPage.id]) {
      const retry = await invokeCanvas(next, {type:'FRAME',op:'create',parentId,name:interrupted,as:'renamed'});
      assert.equal(retry.isError, true);
    }
    assert.equal(resumed.peer.calls().length, 1, 'only the explicit inspection reached the executor');
    if (missing) {
      expected.push(toolValue(await draw(next, 'Second')).deliverables[0].nodeId);
      toolValue(await invokeCanvas(next, {op:'set', nodeId:saved, width:240, deliverable:true}));
      assert.equal(host.currentPage.children[0].width, 240);
    }
    await resumed.finish();
    assert.equal(canvas.creations(), 2, 'a retry must not call the creation API again');
    assert.deepEqual(host.currentPage.children.map(n => [n.id,n.name]), [[expected[0],'First'],[expected[1],'Second']]);
  });
}

for (const outcome of ['partial','stopped','lost']) test(outcome + ' creations match individual retries under the real parent',async t=>{
  const original = await hostedCanvas(t);
  const {host,peer,canvas}=original;
  const client=await original.submit('Create a card');
  const create={op:'create',type:'FRAME',name:'Card',as:'card',width:100,height:100,props:{x:0},deliverable:true};
  const child={op:'create',type:'TEXT',name:'Title',parentId:'@card',props:{characters:'Spring'}};
  if (outcome==='lost') loseCanvasResult(host,peer);
  const copy={op:'clone',nodeId:'@card',props:{name:'Sibling',x:480}};
  const batch=[create,child,copy];
  if (outcome==='partial') batch.push({op:'set',nodeId:'4:999',props:{name:'Missing'}});
  const result=await invokeCanvas(client,...batch);
  assert.equal(!!result.isError,outcome!=='stopped');
  if (outcome==='partial') assert.equal((await invokeCanvas(client,...batch)).isError,true);
  assert.equal(peer.calls().length,1);
  const [card]=host.currentPage.children, [title]=card.children;
  await original.stop();
  const session=outcome==='lost'?await hostedCanvas(t,original):original;
  const {chat}=session;
  if(outcome==='lost') await until(()=>chat.toolReceipts[peer.calls()[0].operationKey].reconciled);
  const reply=doubaoReplies(chat.events,chat.state).at(-1);
  if(outcome==='partial') assert.equal(chat.toolReceipts[peer.calls()[0].operationKey].state,'partial');
  assert.equal(reply.canvas[0].nodeId,card.id);
  const next=await session.submit('Continue');
  const before=session.peer.calls().length;
  const wider={...create,as:'wide',width:180,props:{x:200}};
  for (const retry of [[{...child,parentId:card.id}],[{...copy,nodeId:card.id}],[{...create,parentId:'page'}],
    [{...create,parentId:host.currentPage.id}],[create,wider]])
    assert.equal((await invokeCanvas(next,...retry)).isError,true);
  assert.equal(session.peer.calls().length,before);
  assert.equal(canvas.creations(),4);
  assert.deepEqual(card.children.map(item=>item.id),[title.id]);
  toolValue(await invokeCanvas(next,{...child,name:'Subtitle',parentId:card.id}));
  assert.deepEqual(card.children.map(item=>item.name),['Title','Subtitle']);
  await contextOf(next);
  toolValue(await invokeCanvas(next,wider,{...child,parentId:'@wide'}));
  const wide = host.currentPage.children[2];
  assert.equal(wide.children[0].name,'Title');
  toolValue(await invokeCanvas(next,{...copy,nodeId:wide.id}));
  assert.equal(host.currentPage.children[3].width,180);
  await session.finish();
});

for (const outcome of ['partial','lost partial','lost complete']) test(outcome + ' preserves manual changes before continuing',async t=>{
  const original = await hostedCanvas(t);
  const { host, peer } = original;
  const first = await original.submit('Create a card');
  const batch = [{op:'create',type:'FRAME',name:'Card',deliverable:true}];
  if (outcome.endsWith('partial')) batch.push({op:'inspect',nodeId:'4:999'});
  if (outcome.startsWith('lost')) loseCanvasResult(host,peer);
  assert.equal((await invokeCanvas(first,...batch)).isError,true);
  const [card] = host.currentPage.children;
  await original.stop();
  card.name='User label';
  const resumed = await hostedCanvas(t,original);
  const receipt=resumed.chat.toolReceipts[peer.calls()[0].operationKey];
  await until(()=>receipt.state===(outcome.endsWith('partial')?'partial':'done'));
  const next=await resumed.submit('Revise the card');
  const result=toolValue(await invokeCanvas(next,{op:'set',nodeId:card.id,props:{name:'Revised'},deliverable:true}));
  assert.equal(card.name,'User label');
  const copy=host.currentPage.children[1];
  assert.deepEqual(result.protectedCopies,[copy.id]);
  assert.equal(copy.name,'Revised');
  await resumed.finish();
});

test('a creation requiring readback cannot be repeated under a new call ID in the same turn',async t=>{
  const {host,submit,finish,canvas}=await hostedCanvas(t);
  const client=await submit('Create a heading');
  const title={op:'create',type:'TEXT',props:{name:'Headline',characters:'A'.repeat(180)},deliverable:true};
  const first=toolValue(await invokeCanvas(client,title));
  assert.equal(first.requiresReadback,true);
  for (const retry of [title,{...title,as:'copy',deliverable:false}])
    assert.equal((await invokeCanvas(client,retry)).isError,true);
  assert.equal(canvas.creations(),1);
  assert.equal(host.currentPage.children[0].id,first.deliverables[0].nodeId);
  await finish();
});

for (const legacy of [false,true]) test('a later edit of a completed partial prefix checks the original after ' +
    (legacy ? 'a legacy single edit' : 'a multi-step batch'),async t=>{
  const original=await hostedCanvas(t);
  const title=original.canvas.create('TEXT');
  title.characters='Draft';
  original.host.currentPage.selection=[title];
  const edit=characters=>({op:'set',nodeId:title.id,props:{characters},deliverable:true});
  const batch=[edit('First'),{op:'inspect',nodeId:'4:999'}];
  const first=await original.submit('Update the title');
  if (legacy) {
    // A previous connector stored one batch digest for the set and counted
    // the automatic read separately. Simulate a failure of that read.
    beforeNextWrite(original.host, 'set', ({operations}) => {
      operations.at(-1).nodeId='4:999';
    });
    assert.equal((await invokeCanvas(first,batch[0])).isError,true);
    const receipt=original.chat.toolReceipts[original.peer.calls()[0].operationKey];
    assert.equal(receipt.inputCount,1);
    delete receipt.editDigests;
  } else assert.equal((await invokeCanvas(first,...batch)).isError,true);
  assert.equal(title.characters,'First');
  assert.equal((await invokeCanvas(first,edit('Again'))).isError,true,'same turn');
  await original.finish();
  const resumed=await hostedCanvas(t,original);
  const next=await resumed.submit('Use a different title');
  const read=toolValue(await invokeCanvas(next,{op:'inspect',nodeId:title.id,fields:['characters']}));
  assert.equal(read.results[0].characters,'First');
  for(const retry of [batch,batch.slice(0,1)])assert.equal((await invokeCanvas(next,...retry)).isError,true);
  assert.equal(resumed.peer.calls().length,1);
  const cosmetic={...edit('First'),deliverable:false,fields:['id']};
  assert.equal((await invokeCanvas(next,cosmetic)).isError,true,'a new label is not a new edit');
  assert.ok(!resumed.peer.calls().some(call=>call.operations.some(op=>op.op==='set')));
  const result=toolValue(await invokeCanvas(next,edit('Second')));
  assert.equal(result.deliverables[0].nodeId,title.id);
  assert.equal(title.characters,'Second');
  assert.equal(resumed.host.currentPage.children.length,1);
  const checked=resumed.peer.calls().at(-1).guard.originals;
  assert.ok(checked.some(item=>item.id===title.id && item.signature));
  await resumed.finish();
});

test('a partial edit cannot unlock its failing target or overwrite a change after inspection',async t=>{
  const original=await hostedCanvas(t);
  const {canvas,host,submit,finish,peer,chat}=original;
  const first=canvas.create('TEXT'),second=canvas.create('TEXT'),suffix=canvas.create('TEXT');
  const set=(node,characters)=>({op:'set',nodeId:node.id,props:{characters}});
  const old=await submit('Edit titles');
  const failed={op:'text_edit',nodeId:second.id,start:900,end:901,characters:'Invalid'};
  const partial=await invokeCanvas(old,set(first,'Alpha'),set(second,'Beta'),failed,set(suffix,'Later'));
  assert.equal(partial.isError,true);
  assert.notEqual(suffix.characters,'Later');
  assert.equal(first.characters,'Alpha');
  assert.equal(second.characters,'Beta');
  await finish();
  const next=await submit('Continue');
  const blocked=await invokeCanvas(next,set(second,'Changed'));
  assert.match(blocked.content[0].text,/部分修改/);
  assert.equal(peer.calls().length,1);
  beforeNextWrite(host, 'set', () => { first.characters='Manual'; });
  const changed=await invokeCanvas(next,set(first,'New'));
  assert.equal(changed.isError,true);
  assert.equal(first.characters,'Manual');
  assert.equal(second.characters,'Beta');
  const partialReceipt=chat.toolReceipts[peer.calls()[0].operationKey];
  assert.equal(partialReceipt.write.targets.length,3,'keep the failing target, not the untouched suffix');
  delete partialReceipt.editDigests;
  await finish();
  const reopened=await hostedCanvas(t,original);
  const again=await reopened.submit('Finish the untouched title');
  assert.equal((await invokeCanvas(again,set(second,'Unsafe'))).isError,true);
  assert.equal((await invokeCanvas(again,set(suffix,'Later'))).isError,undefined);
  assert.equal(suffix.characters,'Later');
  await reopened.finish();
});

test('a partial edit through an alias protects the real node without blocking a different edit',async t=>{
  const original=await hostedCanvas(t);
  const client=await original.submit('Create two titles');
  const set=(nodeId,characters)=>({op:'set',nodeId,props:{characters}});
  const result=await invokeCanvas(client,
    {op:'create',type:'TEXT',as:'title',name:'Title'},
    set('@title','First'),
    {op:'create',type:'TEXT',as:'other',name:'Other'},
    {op:'text_edit',nodeId:'@other',start:900,end:901,text:'Invalid'});
  assert.equal(result.isError,true);
  const [title,other]=original.host.currentPage.children;
  assert.equal(title.characters,'First');
  await original.finish();
  const resumed=await hostedCanvas(t,original);
  const next=await resumed.submit('Replace the first title');
  for (const op of [set(title.id,'First'),set(other.id,'Unsafe')])
    assert.match((await invokeCanvas(next,op)).content[0].text,/部分修改/);
  assert.equal(resumed.peer.calls().length,0);
  assert.equal((await invokeCanvas(next,set(title.id,'New'))).isError,undefined);
  assert.equal(title.characters,'New');
  assert.equal(resumed.peer.calls().at(-1).guard.originals[0].id,title.id);
  await resumed.finish();
});

for (const legacy of [false,true]) test('a later edit is applied again and a distinct same-name design can be created after stop' +
    (legacy ? ' with a legacy receipt' : ''),async t=>{
  const {host,submit,stop,peer,page,chat,finish}=await hostedCanvas(t);
  const create=width=>({op:'create',type:'FRAME',props:{name:'Card'},width,height:100});
  const client=await submit('Make a card');
  if (legacy) await peer.target({...page,panelId:'b'.repeat(32),canvasChecks:0});
  const created = await invokeCanvas(client,create(100));
  assert.equal(created.isError,undefined);
  if (legacy) {
    const {binding,operationKey,operations}=peer.calls().at(-1);
    // Old receipts kept the full write result, including dimensions used for matching.
    Object.assign(chat.toolReceipts[operationKey],legacyCreation(binding,operations),{result:toolValue(created)});
    await peer.target({...page,panelId:'b'.repeat(32)});
  }
  const card=host.currentPage.children[0];
  const edit={op:'set',nodeId:card.id,props:{x:40}};
  assert.equal((await invokeCanvas(client,edit)).isError,undefined);
  await stop();
  card.x=20;
  const next=await submit('Restore the position and add a wider card');
  assert.equal((await invokeCanvas(next,edit)).isError,undefined);
  assert.equal(card.x,40);
  const retry=await invokeCanvas(next,{...create(100),parentId:'page',as:'again'});
  assert.match(retry.content[0].text,/已有相同的创建记录/);
  // The automatic center applies only to an empty page. Specify a free
  // position for the new card once the first is present.
  assert.equal((await invokeCanvas(next,create(120))).isError,true);
  const context=await contextOf(next);
  const original = context.live[0].children[0];
  assert.equal(original.id,card.id);
  const second = create(120);
  second.props.x = original.x + original.width + 40;
  assert.equal((await invokeCanvas(next,second)).isError,undefined);
  const third=create(100);
  third.props.x=340;
  toolValue(await invokeCanvas(next,third));
  assert.deepEqual(host.currentPage.children.map(n=>[n.width,n.x]),[[100,40],[120,180],[100,340]]);
  await finish();
});

test('a new message on another page of the same file targets that page without a confirmation', async t => {
  const { host, submit, finish, focus, chat } = await hostedCanvas(t);
  const home = host.currentPage;
  const other = { ...home, id:'8:0', children:[], selection:[] };
  for (const page of [home,other]) {
    await focus(page);
    const client = await submit('Draw here');
    const response = await invokeCanvas(client, {op:'create',type:'FRAME',props:{name:page.id},deliverable:true});
    assert.equal(toolValue(response).pageId,page.id);
    await finish();
  }
  assert.equal(chat.events.some(e => e.kind === 'permission'), false);
  assert.deepEqual([home.children[0].name,other.children[0].name], [home.id, other.id]);
});

test('cross-file consent starts at the first write, survives a long wait and expires with the grant', async t => {
  const home = await hostedCanvas(t);
  const create = {op:'create',type:'FRAME',name:'Cover',deliverable:true};
  toolValue(await invokeCanvas(await home.submit('Draw a cover'), create));
  await home.finish();

  const away = await hostedCanvas(t, {...home,canvas:runtime({fileKey:'file-b'})});
  away.page.fileName = 'Second file';
  await contextOf(await away.submit('Look at the other file'));
  await away.finish();
  assert.ok(!away.chat.events.some(e => e.kind === 'permission'));

  async function firstWrite({ submit, chat, bridge }) {
    const client = await submit('Draw here');
    const pending = invokeCanvas(client, create);
    await until(() => chat.state === 'waiting_permission');
    const {id,tool} = chat.events.at(-1).data;
    const decide = (key = id, optionId = 'allow_once') =>
      bridge.request('/chats/' + chat.id + '/permission', {id:key,optionId});
    return { client, pending, decide, id, tool };
  }
  const rejected = await firstWrite(away);
  assert.match(rejected.tool.title, /Second file.*验收页/);
  assert.equal((await rejected.decide(rejected.id, 'reject_once')).status, 200);
  assert.equal((await rejected.pending).isError, true);
  assert.equal((await invokeCanvas(rejected.client, {...create,name:'Retry'})).isError, true);
  await away.finish();

  const allowed = await firstWrite(away);
  assert.match(allowed.tool.title, /Second file.*验收页/);
  assert.equal(away.canvas.creations(), 0);
  assert.equal(away.peer.calls().filter(call => call.guard).length, 0);
  const realClock = Date.now;
  const wait = t.mock.method(Date, 'now', () => realClock() + 50_000);
  assert.equal((await allowed.decide()).status, 200);
  assert.equal(toolValue(await allowed.pending).fileKey, 'file-b');
  assert.ok(away.peer.calls().at(-1).expiresAt > Date.now());
  wait.mock.restore();
  toolValue(await invokeCanvas(allowed.client, {...create,name:'Second'}));
  await away.finish();
  assert.deepEqual(away.peer.calls().filter(call => call.guard).map(({binding}) => [binding.fileKey,binding.pageId]),
    [['file-b',away.page.pageId],['file-b',away.page.pageId]]);
  assert.deepEqual(away.host.currentPage.children.map(node => node.name), ['Cover','Second']);
  assert.equal(away.canvas.creations(), 2);
  assert.equal(away.chat.events.filter(e => e.kind === 'permission').length, 2);

  const back = await hostedCanvas(t, {...away,canvas:home.canvas});
  const stopped = await firstWrite(back);
  assert.equal((await stopped.decide(allowed.id)).status, 409);
  await back.stop();
  await stopped.pending.catch(() => {});
  assert.equal((await stopped.decide()).status, 409);
  const interrupted = await firstWrite(back);
  await back.peer.close();
  assert.equal((await interrupted.pending).isError, true);
  assert.equal((await interrupted.decide()).status, 409);
  assert.equal(back.chat.state, 'running');
  assert.equal(back.peer.calls().length, 0);
  assert.equal(home.canvas.creations(), 1);
});

async function contextOf(client) {
  return toolValue(await client.callTool({name:'figma_context',arguments:{}}));
}

function invokeCanvas(client, ...operations) {
  return client.callTool({name:'figma_operations',arguments:{description:'Edit the design',operations}});
}

for (const marked of [false,true]) test('a manual move of ' +
  (marked ? 'a marked title' : 'a child of the selected card') + ' protects its whole card across restart', async t => {
  const original=await hostedCanvas(t);
  const {host,canvas}=original;
  const first=await original.submit('Make two covers');
  toolValue(await invokeCanvas(first,
    {op:'create',type:'FRAME',as:'cover',width:400,height:200,name:'Cover',deliverable:true},
    {op:'create',type:'TEXT',parentId:'@cover',props:{characters:'Title'},deliverable:marked},
    {op:'create',type:'FRAME',width:400,height:200,props:{name:'Another',x:500},deliverable:true},
  ));
  const [cover,other]=host.currentPage.children, [title]=cover.children;
  await original.finish();
  const position=marked ? {x:0,y:42} : {x:83,y:0};
  Object.assign(title,position);
  other.name='Unrelated change';
  const resumed=await hostedCanvas(t,original);
  host.currentPage.selection=[marked ? title : cover];
  const next=await resumed.submit('Continue editing the title');
  const props=marked ? {fontSize:36} : {characters:'Updated'};
  const edit=nodeId=>invokeCanvas(next,{op:'set',nodeId,props,deliverable:marked});
  const inspect=async node=>toolValue(await invokeCanvas(next,{op:'inspect',nodeId:node.id,children:true})).results[0].children[0];
  const seen=await inspect(cover);
  assert.deepEqual({x:seen.x,y:seen.y},position);
  assert.equal(canvas.creations(),3,'read-only references never clone');
  const start=resumed.peer.calls().length;
  const response=toolValue(await edit(title.id));
  if (!marked) assert.equal(resumed.peer.calls().length-start,2,'check the owner during the ancestry read, then write');
  const copy=host.currentPage.children[2];
  assert.equal(response.requiresReadback,true);
  assert.deepEqual(response.protectedCopies,[copy.id]);
  assert.equal(copy.y,cover.y);
  assert.ok(copy.x>=other.x+other.width+40,'the preserved copy must not cover its neighbor');
  assert.equal(response.verified[0].x,copy.x);
  assert.equal(response.unverified,undefined);
  assert.equal((await edit(title.id)).isError,true);
  const nextId=(await inspect(copy)).id;
  assert.notEqual(nextId,title.id);
  toolValue(await edit(nextId));
  if (marked) {
    await resumed.finish();
    host.currentPage.selection=[copy];
  }
  const rename=marked ? await resumed.submit('Rename this version') : next;
  toolValue(await invokeCanvas(rename,{op:'set',nodeId:copy.id,name:'Final',deliverable:true}));
  await resumed.finish();
  const detail=({characters,fontSize,x,y})=>({characters,fontSize,x,y});
  const before={characters:'Title',fontSize:12,...position};
  assert.deepEqual(detail(title),before);
  assert.deepEqual(detail(copy.children[0]),{...before,...props});
  assert.deepEqual([cover.name,copy.name,other.name],['Cover','Final','Unrelated change']);
  assert.equal(canvas.creations(),5);
  assert.equal(resumed.chat.events.some(e=>e.kind==='permission'),false);
});

test('moving a whole frame is safe, a changed style is copied and a quoted overwrite only edits the original', async t => {
  const { submit, finish, host, canvas } = await hostedCanvas(t);
  const first = await submit('Make a card');
  toolValue(await invokeCanvas(first, {op:'create',type:'FRAME',props:{name:'Card'},deliverable:true}));
  await finish();
  const [card] = host.currentPage.children;
  card.x = 300;
  const edit = (client,name,extra) => invokeCanvas(client,{op:'set',nodeId:card.id,props:{name},deliverable:true,...extra});
  const move = await submit('Rename it');
  toolValue(await edit(move,'Renamed'));
  await finish();
  assert.equal(canvas.creations(),1);
  assert.equal(card.x,300);
  card.fills = [{type:'SOLID',color:{r:0,g:1,b:0}}];
  const change = await submit('不要覆盖原稿，另做一版');
  for (const overwrite of ['Replace the original','覆盖原稿','原稿']) {
    assert.equal((await edit(change,'Wrong',{overwrite})).isError, true);
    assert.equal(card.name, 'Renamed');
  }
  const result = toolValue(await edit(change,'New version'));
  assert.equal(result.protectedCopies[0],host.currentPage.children[1].id);
  assert.equal(result.unverified,undefined);
  assert.equal(result.requiresReadback,undefined);
  assert.equal(result.verified.at(-1).name,'New version');
  assert.equal(canvas.undoSteps(),3);
  assert.equal(card.name,'Renamed');
  assert.deepEqual(host.currentPage.children[1].fills,card.fills);
  await finish();
  const final = await submit('Replace the original');
  toolValue(await edit(final,'Final',{overwrite:'Replace the original'}));
  await finish();
  assert.equal(card.name,'Final');
  assert.equal(canvas.creations(),2);
});

test('reading the current selection never allows a stale target, even inside a mixed batch', async t => {
  const { submit, finish, host, canvas } = await hostedCanvas(t);
  const old = canvas.create('FRAME'), current = canvas.create('FRAME');
  old.name = 'Original';
  current.name = 'Current';
  host.currentPage.selection = [old];
  const previous = await submit('Look at this');
  await contextOf(previous);
  await finish();
  host.currentPage.selection = [current];
  const next = await submit('Update this');
  host.currentPage.selection = [old];
  const rename = nodeId => ({op:'set',nodeId,props:{name:'Edited'},deliverable:true});
  assert.equal((await invokeCanvas(next,rename(old.id))).isError,true);
  const target = await contextOf(next);
  assert.deepEqual(target.nodes.map(node => node.id),[current.id]);
  assert.equal((await invokeCanvas(next,rename(current.id),rename(old.id))).isError,true);
  assert.equal(current.name,'Current');
  assert.equal(old.name,'Original');
  toolValue(await invokeCanvas(next,rename(current.id)));
  assert.equal(current.name,'Edited');
  const cloned = toolValue(await invokeCanvas(next,{op:'clone',nodeId:old.id,deliverable:true}));
  assert.notEqual(cloned.deliverables[0].nodeId,old.id);
  await finish();
  host.currentPage.selection = [current];
  const explicit = await submit('Rename Original');
  toolValue(await invokeCanvas(explicit,{...rename(old.id),targetName:'Original'}));
  await finish();
  assert.equal(old.name,'Edited');
});

test('one read batch can inspect and export the sent layer without looking up its ID', async t => {
  const {host,canvas,submit,finish,peer} = await hostedCanvas(t);
  const frame = canvas.create('FRAME'), other = canvas.create('FRAME');
  host.currentPage.selection = [frame];
  const client = await submit('Check size and export JPG');
  host.currentPage.selection = [other];
  frame.exportAsync = async () => Buffer.from([255,216,255,217]);
  const {results} = toolValue(await invokeCanvas(client,
    {op:'inspect',nodeId:'selected',fields:['width','height']},
    {op:'export',nodeId:'selected',format:'JPG'}));
  assert.equal(peer.calls().length,1);
  assert.equal(results[0].id,frame.id);
  assert.equal(results[0].width,frame.width);
  assert.equal(results[1].nodeId,frame.id);
  assert.ok(results[1].asset.id);
  assert.equal(canvas.undoSteps(),0);
  await finish();
});

test('selection inspection is flat, ordered and cannot expand ambiguous reads or writes', async t => {
  const {host,canvas,submit,finish,peer} = await hostedCanvas(t);
  const layers = Array.from({length:6}, () => canvas.create('FRAME')).reverse();
  const inspect = {op:'inspect',nodeId:'selection',fields:['width','height']};
  host.currentPage.selection = layers;
  const client = await submit('Compare dimensions');
  host.currentPage.selection = [];
  for (const batch of [
    [{...inspect,nodeId:'selected'}], [{...inspect,children:true}],
    [{op:'set',nodeId:'selection',name:'Changed'}],
    [{op:'create',type:'FRAME'},inspect],
    [{op:'create',type:'FRAME'},{...inspect,nodeId:'selected'}],
  ]) assert.equal((await invokeCanvas(client,...batch)).isError,true);
  assert.equal(peer.calls().length,0);
  const {results} = toolValue(await invokeCanvas(client,inspect));
  assert.deepEqual(results.map(item=>item.id),layers.map(layer=>layer.id));
  assert.equal(results[0].characters,undefined);
  await finish();
  const empty = await submit('Check again');
  assert.equal((await invokeCanvas(empty,inspect)).isError,true);
  assert.equal(peer.calls().length,1);
  assert.equal(canvas.undoSteps(),0);
  await finish();
});

test('one context call reads the sent title and a write verifies it without a second model request', async t => {
  const {host,canvas,submit,finish,chat,peer} = await hostedCanvas(t);
  const frame = canvas.create('FRAME'), title = canvas.create('TEXT');
  frame.appendChild(title);
  title.characters = 'Headline';
  host.currentPage.selection = [frame];
  const client = await submit('Enlarge the headline');
  host.currentPage.selection = [];
  assert.equal((await invokeCanvas(client,{op:'inspect',nodeId:title.id,ancestors:true,checkOwners:[frame.id]})).isError,true);
  const internal = await invokeCanvas(client, {op:'check_delivery',nodeId:frame.id});
  assert.equal(internal.isError,true);
  assert.equal(peer.calls().length,0,'the internal proof API is not a model-facing read');
  const context = await contextOf(client);
  assert.equal(context.livePartial,false);
  assert.equal(context.live[0].id,frame.id);
  assert.equal(context.live[0].children[0].characters,'Headline');
  assert.equal(context.nodes[0].name,frame.name);
  assert.ok(!('name' in context.live[0]));
  frame.name='Manual rename';
  assert.equal((await contextOf(client)).live[0].name,'Manual rename');
  const result = toolValue(await invokeCanvas(client, {op:'set',nodeId:title.id,props:{fontSize:32},deliverable:true}));
  assert.equal(result.verified[0].id,title.id);
  assert.equal(result.verified[0].fontSize,32);
  assert.equal(result.results.length,1);
  const receipt = chat.toolReceipts[peer.calls().at(-1).operationKey];
  assert.equal(receipt.result.results.length,2);
  assert.equal(receipt.operationCount,2);
  assert.equal(receipt.inputCount,1);
  assert.equal(title.fontSize,32);
  title.exportAsync=async()=>Buffer.from([255,216,255,217]);
  const preview=toolValue(await invokeCanvas(client,{op:'export',nodeId:title.id,format:'JPG'}));
  await finish();
  const [reply]=doubaoReplies(chat.events,chat.state);
  assert.deepEqual(reply.images.map(image=>image.id),[preview.results[0].asset.id]);
});

test('a stopped shortcut creation cannot be repeated by spelling out native properties', async t => {
  const {submit,host,stop,finish,canvas} = await hostedCanvas(t);
  const client = await submit('Create a green banner');
  toolValue(await invokeCanvas(client, {op:'create',type:'RECTANGLE',fill:'#00FF00',name:'Green',as:'banner',
    props:{x:20,width:320,height:180},deliverable:true},{op:'inspect',nodeId:'@banner'}));
  await stop();
  const next = await submit('Continue');
  const response = await invokeCanvas(next, {op:'create',type:'RECTANGLE',width:320,height:180,
    props:{name:'Green',x:20,fills:[{type:'SOLID',color:{r:0,g:1,b:0}}]}});
  assert.equal(response.isError,true);
  assert.equal(canvas.creations(),1);
  assert.equal(host.currentPage.children[0].name,'Green');
  await finish();
});

const greenShape = {op:'create',type:'RECTANGLE',width:320,height:180,name:'Banner',fill:'#00FF00',deliverable:true};
const recolor = nodeId => ({op:'set',nodeId,fill:'#0000FF',deliverable:true});
for (const rename of [false,true]) test('a centered creation and ' +
  (rename ? 'a rename with recolor' : 'a recolor after discussion') + ' each need one batch', async t => {
  const {submit,finish,host,peer,canvas}=await hostedCanvas(t);
  const first=await submit('Make a green rectangle');
  const created=toolValue(await invokeCanvas(first,greenShape));
  const [shape]=host.currentPage.children;
  assert.deepEqual([shape.x,shape.y,shape.width,shape.height],[-260,260,320,180]);
  assert.equal(created.verified[0].id,shape.id);
  assert.equal(created.verified[0].fills[0].color.g,1);
  await finish();
  if (!rename) {
    await submit('Discuss only',{openMcp:false});
    await finish();
  }
  const follow=await submit('Make it blue');
  const result=toolValue(await invokeCanvas(follow,{...recolor('last'),...(rename&&{name:'Blue rectangle'})}));
  const name=rename ? 'Blue rectangle':'Banner';
  assert.equal(result.verified[0].id,shape.id);
  assert.equal(result.verified[0].fills[0].color.b,1);
  assert.equal(result.verified[0].name,name);
  assert.deepEqual(result.deliverables,[{fileKey:host.fileKey,nodeId:shape.id,name}]);
  assert.deepEqual(peer.calls().map(call=>call.operations.length),[2,2]);
  assert.equal(canvas.undoSteps(),2);
  await finish();
  const late=await submit('Change again');
  if (rename) shape.name='Account banner';
  else shape.x++;
  const stale={...recolor('last'),fill:'#FF0000',...(rename&&{name:'Red rectangle'})};
  assert.equal((await invokeCanvas(late,stale)).isError,true);
  assert.equal((await invokeCanvas(late,greenShape)).isError,true);
  assert.equal(shape.name,rename ? 'Account banner':name);
  assert.equal(shape.fills[0].color.b,1);
  assert.equal(canvas.creations(),1);
  assert.equal(canvas.undoSteps(),2);
  await finish();
});

test('an unmarked set keeps the last verified artwork link unless the caller opts out', async t => {
  const {submit,finish,host,canvas,chat} = await hostedCanvas(t);
  toolValue(await invokeCanvas(await submit('Draw a rectangle'),greenShape));
  const [shape] = host.currentPage.children;
  await finish();

  const follow = await submit('Make it blue');
  await contextOf(follow);
  const edit = {op:'set',nodeId:shape.id,fill:'#3B82F6'};
  const result = toolValue(await invokeCanvas(follow,edit));
  assert.deepEqual(result.deliverables.map(x=>x.nodeId),[shape.id]);
  assert.equal(result.verified[0].id,shape.id);
  assert.equal(result.requiresReadback,undefined);
  assert.equal(canvas.undoSteps(),2);
  await finish();
  assert.equal(chat.events.findLast(e=>e.kind==='canvas_finished').data.result.deliverables[0].nodeId,shape.id);

  const next = await submit('Intermediate edit');
  const hidden = toolValue(await invokeCanvas(next,{...edit,fill:'#123456',deliverable:false}));
  assert.deepEqual(hidden.deliverables,[]);
  await finish();
  assert.deepEqual(Object.values(chat.toolReceipts).map(r=>r.requestId),[chat.requestId]);
  assert.deepEqual(doubaoReplies(chat.events,chat.state).map(row=>row.canvas.map(d=>d.nodeId)),
    [[shape.id],[shape.id],[]]);
});

test('one selected set resizes and names only an unchanged sent shape, never last', async t => {
  const {submit,finish,host,canvas,peer} = await hostedCanvas(t);
  const shape = canvas.create('RECTANGLE'), other = canvas.create('FRAME');
  shape.fills = [{type:'SOLID',color:{r:1,g:0,b:0}}];
  host.currentPage.selection = [shape];
  const edit = {op:'set',nodeId:'selected',width:240,height:120,name:'Badge',deliverable:true};
  const first = await submit('Resize and name the badge');
  host.currentPage.selection = [];
  assert.equal((await invokeCanvas(first,{...edit,props:{x:10}})).isError,true);
  const {results,verified} = toolValue(await invokeCanvas(first,edit));
  assert.equal(peer.calls().length,1);
  assert.equal(results[0].id,shape.id);
  assert.equal(results[0].width,undefined);
  assert.deepEqual([verified[0].name,verified[0].width,verified[0].height],['Badge',240,120]);
  await finish();
  const next = await submit('Resize again');
  assert.equal((await invokeCanvas(next,{...edit,nodeId:'last',width:300})).isError,true);
  assert.equal(peer.calls().length,1);
  await finish();
  host.currentPage.selection = [shape];
  const final = await submit('Resize this badge');
  host.currentPage.selection = [other];
  shape.width = 260;
  assert.equal((await invokeCanvas(final,{...edit,width:300})).isError,true);
  assert.equal(shape.width,260);
  assert.equal(other.width,100);
  assert.equal(canvas.undoSteps(),1);
  await finish();
});

test('selected uses the send-time shape, rejects a changed layer and never falls back to the previous one', async t => {
  const {submit,finish,host,canvas} = await hostedCanvas(t);
  const a = canvas.create('RECTANGLE'), b = canvas.create('RECTANGLE');
  const red=[{type:'SOLID',color:{r:1,g:0,b:0}}];
  for (const item of [a,b]) Object.assign(item,{strokeWeight:1,fills:structuredClone(red)});
  host.currentPage.selection = [a];
  const first = await submit('Recolor the selection');
  host.currentPage.selection = [b];
  const edited = toolValue(await invokeCanvas(first,recolor('selected')));
  assert.equal(edited.verified[0].id,a.id);
  assert.equal(b.fills[0].color.r,1);
  await finish();
  const next = await submit('Change the new selection');
  assert.equal((await invokeCanvas(next,recolor('last'))).isError,true);
  for (const field of ['width','strokeWeight']) {
    b[field]++;
    const stale=await invokeCanvas(next,recolor('selected'));
    assert.equal(stale.isError,true);
    assert.match(stale.content[0].text,/图层已变化/);
    assert.deepEqual(b.fills,red);
    b[field]--;
  }
  assert.equal(canvas.undoSteps(),1);
  toolValue(await invokeCanvas(next,recolor('selected')));
  assert.equal(b.fills[0].color.b,1);
  await finish();
});

const tinyImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=', 'base64');
test('delivery checks the final image, text and instance values after the entire batch', async t => {
  for (const changed of [false, true]) {
    const {submit,finish,chat,canvas} = await hostedCanvas(t);
    const title = canvas.create('TEXT'), button = canvas.create('INSTANCE');
    title.characters = 'Spring';
    title.getRangeAllFontNames = () => [title.fontName];
    title.insertCharacters = (start, text) => { title.characters += text; };
    button.getMainComponentAsync = async () => null;
    button.setProperties = ({label}) => { button.componentProperties = {label:{type:'TEXT',value:label}}; };
    const client = await submit('Add photo, update title and button');
    await fs.writeFile(path.join(chat.cwd,'hero.png'),tinyImage);
    const batch = [
      {op:'image',as:'hero',path:'hero.png',deliverable:true},
      {op:'text_edit',nodeId:title.id,text:' 2027',deliverable:true},
      {op:'instance_properties',nodeId:button.id,values:{label:'OK'},deliverable:true},
    ];
    if (changed) batch.push(
      {op:'set',nodeId:'@hero',props:{fills:[]}},
      {op:'set',nodeId:title.id,props:{characters:'Wrong'}},
      {op:'instance_properties',nodeId:button.id,values:{label:'Cancel'}});
    const result = toolValue(await invokeCanvas(client,...batch));
    assert.ok(result.results[0].assetId);
    assert.equal(result.results[1].id,title.id);
    assert.equal(result.results[1].characters,changed ? 'Spring 2027' : undefined);
    assert.equal(result.verified[1].characters,changed ? 'Wrong' : 'Spring 2027');
    assert.deepEqual(result.unverified?.map(g => g.field),changed ? ['fills','characters','componentProperties'] : undefined);
    await finish();
    assert.equal(!!chat.events.findLast(e=>e.kind==='canvas_finished').data.result.requiresReadback, changed);
  }
});

test('inline image paths stay inside this chat and a failed placement retains one usable preview', async t => {
  const {host,chat,submit,finish}=await hostedCanvas(t);
  const client=await submit('Add this photo');
  const file=path.join(chat.cwd,'photo.png');
  await fs.writeFile(file,tinyImage);
  await fs.symlink(file,path.join(chat.cwd,'alias.png'));
  const put=options=>invokeCanvas(client,{op:'image',deliverable:true,...options});
  for (const input of [{path:file},{path:'C:/photo.png'},{path:'file:///photo.png'},{path:'assets/../photo.png'},
    {path:'alias.png'},{path:'photo.png',assetId:'0'.repeat(64)},{path:'missing.png'}]) {
    const failure=await put(input);
    assert.equal(failure.isError,true);
    assert.equal(failure.content[0].text.includes(chat.cwd),false);
  }
  const linked=path.join(chat.cwd,'linked.png');
  await fs.link(file,linked);
  assert.equal((await put({path:'linked.png'})).isError,true);
  await fs.unlink(linked);
  assert.equal((await put({path:'photo.png',parentId:'4:404'})).isError,true);
  await fs.unlink(file);
  await finish();
  assert.equal(host.currentPage.children.length,0);
  const {images}=doubaoReplies(chat.events,chat.state)[0];
  assert.equal(images.length,1);
  assert.equal(images[0].name,'photo.png');
  assert.ok(!images[0].pendingPlacement);
  assert.deepEqual(await fs.readFile(chat.assets[images[0].id].path),tinyImage);
});

for(const mode of ['live','lost','partial']) {
  test('a ' + mode + ' image receipt locates the composition without offering a duplicate insert', async t => {
    const original=await hostedCanvas(t);
    const {chat,peer,host,submit,canvas}=original;
    const client=await submit('Create the cover');
    await fs.writeFile(path.join(chat.cwd,'hero.png'),tinyImage);
    const assetId=createHash('sha256').update(tinyImage).digest('hex');
    if(mode==='live') {
      await client.callTool({name:'publish_image',arguments:{path:'hero.png'}});
      await client.callTool({name:'publish_file',arguments:{path:'hero.png'}});
    }
    if(mode==='lost') loseCanvasResult(host, peer);
    const ops=[
      {op:'create',type:'FRAME',as:'cover',name:'Cover',deliverable:true},
      {op:'image',parentId:'@cover',name:'Hero',...(mode==='live'?{assetId}:{path:'hero.png'})},
    ];
    const result=await invokeCanvas(client,...ops,...(mode==='partial'?[{op:'inspect',nodeId:'4:404'}]:[]));
    assert.equal(!!result.isError,mode!=='live',result.content[0].text);
    const root=host.currentPage.children[0];
    assert.equal(root.children[0].fills[0].type,'IMAGE');
    const {operationKey}=peer.calls().at(-1);
    let current=original;
    if(mode==='lost') {
      await original.stop();
      const [preview]=doubaoReplies(chat.events,chat.state)[0].images;
      assert.equal(preview.pendingPlacement,true);
      current=await hostedCanvas(t,original);
      await until(()=>current.chat.toolReceipts[operationKey].state==='done');
    } else await original.finish();
    const files=await(await current.bridge.request('/chats/'+chat.id+'/files')).json();
    const reply=doubaoReplies(current.chat.events,current.chat.state,files)[0];
    assert.equal(reply.images.length,0);
    assert.deepEqual(reply.canvas.map(item=>item.nodeId),[root.id]);
    if(mode==='live')assert.equal(reply.files.length,1);
    assert.equal(await host.clientStorage.getAsync('vizzie-image/'+host.fileKey+'/'+chat.id+'/'+assetId),root.id);
    assert.equal(canvas.creations(),2);
  });
}

for(const kind of ['lost receipt','failed readback']) {
  test('a user-started blank chat checks the original canvas after ' + kind + ' without automatic resubmission',async t=>{
    const first=await hostedCanvas(t);
    const {host,canvas,peer}=first;
    const request='Create two cards';
    const client=await first.submit(request);
    const create=name=>({op:'create',type:'FRAME',name,deliverable:true});
    if(kind==='lost receipt') loseCanvasResult(host, peer);
    const result=await invokeCanvas(client,create('First'),...(kind==='failed readback'?[{op:'inspect',nodeId:'4:999'}]:[]));
    assert.equal(result.isError,true);
    const original=host.currentPage.children[0].id;
    await first.stop();
    const next=await hostedCanvas(t,first);
    const {b,fake,request:post}=next.bridge;
    const old=next.chat;
    fake.onRegister=({method})=>{if(method==='load')throw Object.assign(Error('Resource not found'),{code:-32002})};
    fake.confirmsMissing=id=>id===old.sessionId;
    const input={...body(),prompt:'Continue',selection:next.page};
    assert.equal((await post('/chats/'+old.id+'/turn',input)).status,202);
    await until(()=>old.state==='failed');
    assert.ok(old.historyOnly);
    assert.equal(fake.prompts.length,0);
    assert.equal(next.peer.calls().length,0);
    assert.equal((await post('/chats/'+old.id+'/turn',body())).status,409);
    fake.onRegister=undefined;
    const fresh=b.store.get((await createChat(post)).id);
    assert.equal(fresh.events.length,0);
    assert.equal(fake.prompts.length,0);
    const manual=await next.submit(request,{current:fresh});
    assert.notEqual(fresh.sessionId,old.sessionId);
    assert.equal(fake.prompts[0].text,request);
    const context=await contextOf(manual);
    assert.deepEqual(context.live[0].children.map(n=>n.id),[original]);
    toolValue(await invokeCanvas(manual,{...create('Second'),props:{x:180}}));
    await fake.finish(fresh);
    assert.deepEqual(host.currentPage.children.map(n=>n.name),['First','Second']);
    assert.equal(host.currentPage.children[0].id,original);
    assert.equal(canvas.creations(),2);
    assert.equal(fake.prompts.length,1);
  });
}

test('approval for a shared main component never authorizes replacing another changed card', async t => {
  const {submit,finish,host,chat,bridge}=await hostedCanvas(t);
  const first=await submit('Create the card and a component');
  toolValue(await invokeCanvas(first,
    {op:'create',type:'FRAME',name:'Card',deliverable:true},
    {op:'create',type:'FRAME',name:'Template',as:'source'},
    {op:'component_from_node',nodeId:'@source',deliverable:true},
  ));
  await finish();
  const [card,main]=host.currentPage.children;
  card.name='Hand edit';
  main.name='Shared';
  const next=await submit('Revise both');
  const change={op:'set',nodeId:main.id,name:'Revised master',deliverable:true};
  const result=toolValue(await invokeCanvas(next,{op:'set',nodeId:card.id,name:'Card 2',deliverable:true},change));
  assert.ok(result.pendingEdits);
  assert.deepEqual([card.name,main.name],['Hand edit','Shared']);
  assert.equal(chat.events.some(e=>e.kind==='permission'),false);
  const pending=invokeCanvas(next,change);
  await until(()=>chat.state==='waiting_permission');
  const ask=chat.events.findLast(e=>e.kind==='permission').data;
  assert.match(ask.tool.title,/Shared/);
  assert.equal((await bridge.request('/chats/'+chat.id+'/permission',{id:ask.id,optionId:'allow_once'})).status,200);
  toolValue(await pending);
  assert.deepEqual([card.name,main.name],['Hand edit','Revised master']);
  await finish();
});

for (const changed of ['text','parent']) test('a changed '+changed+' during font preparation aborts before the first write',async t=>{
  const {host,submit,canvas,setFontWait,finish}=await hostedCanvas(t);
  const selected=canvas.create('FRAME'),other=canvas.create('FRAME'),title=canvas.create('TEXT');
  selected.appendChild(title);
  title.characters='旧值';
  host.currentPage.selection=[selected];
  const client=await submit('Edit the heading');
  setFontWait(async()=>{
    await Promise.resolve();
    if (changed==='parent') other.appendChild(title);
    else title.characters='用户修改';
  });
  const edit=changed==='parent' ? {op:'set',props:{fontSize:60}} : {op:'text_edit',start:0,end:2,text:'助手修改'};
  const result=await invokeCanvas(client,{...edit,nodeId:title.id});
  assert.equal(result.isError,true);
  assert.match(result.content[0].text,changed==='parent' ? /选区/ : /目标文字已改变/);
  assert.equal(title.characters,changed==='parent' ? '旧值' : '用户修改');
  assert.equal(title.fontSize,12);
  assert.equal(canvas.undoSteps(),0);
  await finish();
});

for (const interrupt of ['manual edit','cancel']) test('nested continuation survives '+interrupt+' and retry',async t=>{
  const {host,canvas,peer,submit,finish,stop}=await hostedCanvas(t);
  const first=await submit('Create a card');
  toolValue(await invokeCanvas(first,
    {op:'create',type:'FRAME',as:'card',name:'Card',deliverable:true},
    {op:'create',type:'TEXT',parentId:'@card',props:{characters:'Draft'}}));
  await finish();
  const [card]=host.currentPage.children, [title]=card.children;
  const other=canvas.create('FRAME');
  host.currentPage.selection=[card];
  const second=await submit('Revise the title');
  let delayed;
  const callId=randomUUID();
  const edit=(client,id=callId)=>client.callTool({name:'figma_operations',arguments:{
    callId:id,description:'Edit title',operations:[{op:'set',nodeId:title.id,props:{characters:'Revised'}}],
  }});
  if (interrupt==='manual edit') {
    beforeNextWrite(host,'set',()=>{title.characters='Manual';});
    const rejected=await edit(second);
    assert.equal(rejected.isError,true);
    assert.match(rejected.content[0].text,/再次变化/);
    assert.equal((await edit(second)).isError,true);
    await finish();
  } else {
    // Deliver the old proof only after cancellation and a new submission.
    const send=host.ui.postMessage;
    host.ui.postMessage=message=>{
      if (message.type==='canvas_result' && !delayed) delayed=message;
      else send(message);
    };
    let settled=false;
    const pending=edit(second).catch(()=>null).finally(()=>{settled=true;});
    await until(()=>delayed);
    assert.equal(delayed.result.results[0].ownerChecks[0].id,card.id);
    await stop();
    await until(()=>settled);
    const stale=await pending;
    assert.ok(!stale || stale.isError);
    host.ui.postMessage=send;
  }
  assert.equal(canvas.undoSteps(),1);
  const retry=await submit('Retry title');
  host.currentPage.selection=[other];
  if (delayed) {
    peer.send(delayed);
    await peer.flush();
    assert.equal(peer.calls().length,2);
    assert.equal(title.characters,'Draft');
  }
  const id=randomUUID();
  const result=toolValue(await edit(retry,id));
  const calls=peer.calls().length;
  assert.deepEqual(toolValue(await edit(retry,id)),result);
  assert.equal(peer.calls().length,calls);
  assert.equal(canvas.undoSteps(),2);
  if (interrupt==='manual edit') {
    const copy=host.currentPage.children[2];
    assert.deepEqual(result.protectedCopies,[copy.id]);
    assert.equal(result.requiresReadback,true);
    assert.equal(copy.children[0].characters,'Manual');
    assert.equal(title.characters,'Manual');
  } else {
    assert.equal(title.characters,'Revised');
  }
  assert.equal(other.children.length,0);
  await finish();
});
