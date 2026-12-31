import test from 'node:test';
import assert from 'node:assert/strict';
import {runtime, binding} from './doubao-canvas-fixture.js';
import {randomUUID} from 'node:crypto';
import {executeOperations} from '../src/doubao-operations.ts';
import {checkOriginals, protectOriginals, rememberCanvasProofs} from '../bridge/doubao-canvas-guard.js';
import {validateTurn} from '../bridge/doubao-turn-input.js';
import {figmaContext} from '../bridge/doubao-mcp.js';
import * as contract from '../bridge/doubao-operation-contract.js';

const regular = {
  fontName:{family:'Fixture Local CJK',style:'Book'},
  fontWeight:380, fontSize:18, hyperlink:null,
  fills:[{type:'SOLID',color:{r:0.2,g:0.2,b:0.2}}],
};
const boldLink = {
  ...regular, fontName:{family:'Fixture Local CJK',style:'Heavy'}, fontWeight:850,
  hyperlink:{type:'URL',value:'https://example.com/apply'},
  fills:[{type:'SOLID',color:{r:0.1,g:0.3,b:0.9}}],
};

function addNativeRanges(n,mixed,runs){
  n.characters=runs.map(([text])=>text).join('');
  n.hasMissingFont=false;
  let styles=runs.flatMap(([text,style])=>Array(text.length).fill(style));
  n.getStyledTextSegments=(fields,start=0,end=n.characters.length)=>{
    const segments=[];
    let index=start;
    while(index<end){
      const style=styles[index];
      let next=index+1;
      while(next<end&&styles[next]===style)next++;
      const props=Object.fromEntries(fields.map(key=>[key,style[key]]));
      segments.push({characters:n.characters.slice(index,next),start:index,end:next,...props});
      index=next;
    }
    return segments;
  };
  n.getRangeAllFontNames=(start,end)=>[...new Set(styles.slice(start,end).map(style=>style.fontName))];
  Object.defineProperty(n,'fontName',{get(){
    const fonts=n.getRangeAllFontNames(0,n.characters.length);
    return fonts.length<=1?fonts[0]??regular.fontName:mixed;
  }});
  n.insertCharacters=(start,text,styleSide)=>{
    const side=styleSide==='AFTER'?start:start-1;
    const inherited=styles[side]??styles[start]??styles[start-1]??regular;
    n.characters=n.characters.slice(0,start)+text+n.characters.slice(start);
    styles.splice(start,0,...Array(text.length).fill(inherited));
  };
  n.deleteCharacters=(start,end)=>{
    n.characters=n.characters.slice(0,start)+n.characters.slice(end);
    styles.splice(start,end-start);
  };
  n.setRangeFontName=(start,end,fontName)=>{
    const style={...styles[start],fontName};
    styles.splice(start,end-start,...Array(end-start).fill(style));
  };
  return n;
}

function styledText(r,runs,type='TEXT'){
  return addNativeRanges(r.create(type),r.host.mixed,runs);
}

test('revocation unblocks a waiting export and prevents remaining chunks and mutations',async()=>{
  const r=runtime(),frame=r.create('FRAME');
  frame.exportAsync=async()=>Buffer.alloc(contract.EXPORT_CHUNK_BYTES+1,65);
  const call=r.message([{op:'export',nodeId:frame.id},{op:'set',nodeId:frame.id,props:{name:'must not run'}}]);
  const pending=r.host.ui.onmessage(call);
  for(let i=0;i<100&&!r.sent.some(m=>m.type==='canvas_export_chunk');i++)await new Promise(resolve=>setTimeout(resolve,1));
  assert.equal(r.sent.filter(m=>m.type==='canvas_export_chunk').length,1);
  await r.host.ui.onmessage({type:'revoke_request',chatId:call.binding.chatId,requestId:call.binding.requestId,revokeId:'cancel'});
  await pending;
  assert.match(r.sent.at(-1).error,/撤销/);assert.equal(frame.name,'FRAME');
  assert.equal(r.sent.filter(m=>m.type==='canvas_export_chunk').length,1);
});

function receiptMessages(r,operations){
  const call=r.message(operations);
  const tenantId='1234',chatId=randomUUID(),requestId=randomUUID();
  Object.assign(call.binding,{chatId,requestId});
  call.operationKey=`${tenantId}/${chatId}/${requestId}/${call.callId}`;
  call.digest='a'.repeat(64);
  const {operationKey,callId,digest,binding:{fileKey,pageId}}=call;
  const query={type:'canvas_receipt_lookup',lookupId:randomUUID(),operationKey,tenantId,chatId,requestId,callId,digest,fileKey,pageId};
  return {call,query,key:'vizzie-doubao-tool-v2/'+operationKey};
}

test('exact receipt lookup is read-only even after revocation and does not relay mixed-batch image or inspection data',async()=>{
  const r=runtime({receive:async () => ({asset:{path:'/fixture/export.png'}})});
  const source=r.create('RECTANGLE');
  source.exportAsync=async()=>Uint8Array.of(1,2,3,4);
  const {call,query,key}=receiptMessages(r,[
    {op:'create',type:'FRAME',props:{name:'Saved card'},deliverable:true},
    {op:'export',nodeId:source.id},
    {op:'inspect',nodeId:source.id},
  ]);
  assert.equal((await r.send({type:'init',requestId:randomUUID()})).receiptLookup,1);
  const {result}=await r.send(call);
  assert.equal(result.results[1].asset.path,'/fixture/export.png');
  assert.equal(r.sent.find(m=>m.type==='canvas_export_chunk').data,'AQIDBA==');
  assert.equal(r.storage.get(key).state,'done');
  await r.host.ui.onmessage({type:'revoke_request',chatId:query.chatId,requestId:query.requestId,revokeId:'revoked'});
  let reads=[];
  r.setStorageRead(async key=>{reads.push(key);return r.storage.get(key);});
  const stored=JSON.stringify([...r.storage]);
  const creations=r.creations();
  // Extra fields must never execute operations, even if included in a lookup.
  const reply=await r.send({...query,expiresAt:1,operations:[{op:'create',type:'FRAME'}]});
  assert.deepEqual(reply,{
    ...query,type:'canvas_receipt_result',state:'done',result:{
      fileKey:query.fileKey,pageId:query.pageId,completedOperations:3,
      deliverables:[{fileKey:query.fileKey,nodeId:result.results[0].id,name:'Saved card'}],
      proofs:[{id:result.results[0].id,signature:result.proofs[0].signature}],
    },
  });
  assert.equal(r.creations(),creations);
  assert.equal(JSON.stringify([...r.storage]),stored);
  assert.deepEqual(reads,[key]);
});

test('stopping after the canvas changed cannot erase a completed receipt',async()=>{
  const r=runtime();
  const {call,query,key}=receiptMessages(r,[{op:'create',type:'FRAME',props:{name:'Poster'},deliverable:true}]);
  const gate=Promise.withResolvers(),writing=Promise.withResolvers(),save=r.host.clientStorage.setAsync;
  r.host.clientStorage.setAsync=async(k,v)=>{
    if(k===key && v.state==='done'){writing.resolve();await gate.promise;}
    return save(k,v);
  };
  const pending=r.host.ui.onmessage(call);
  await writing.promise;
  assert.equal(r.creations(),1);
  await r.host.ui.onmessage({type:'revoke_request',chatId:query.chatId,requestId:query.requestId,revokeId:'cancel'});
  gate.resolve();
  await pending;
  assert.equal(r.storage.get(key).state,'done');
  assert.equal(r.sent.at(-1).result.deliverables[0].name,'Poster');
  const receipt=await r.send(query);
  assert.equal(receipt.state,'done');
  assert.equal(receipt.result.deliverables[0].nodeId,'4:21');
  assert.equal(r.creations(),1);
});

test('a completed partial delivery protects a manual rename on live and recovered receipts',async()=>{
  const r=runtime(), chat={};
  const {call,query,key}=receiptMessages(r,[
    {op:'create',type:'FRAME',as:'card',name:'Card',deliverable:true},
    {op:'set',nodeId:'@card',name:'Ready'},
    {op:'inspect',nodeId:'4:999'},
  ]);
  const {partial}=await r.send(call);
  const [card]=r.host.currentPage.children;
  const read=r.run;
  const edit=[{op:'set',nodeId:card.id,props:{name:'Revised'},deliverable:true}];
  const check=()=>checkOriginals(chat,binding,edit,{read,active() {}});
  const {results:[{signature}]}=await read([{op:'check_delivery',nodeId:card.id,version:3}]);
  assert.equal(partial.completedOperations,2);
  assert.deepEqual(partial.proofs,[{id:card.id,signature}]);
  rememberCanvasProofs(chat,binding,partial.proofs);
  assert.deepEqual((await check()).changes,[]);
  for (const current of [{id:card.id,type:'FRAME',signature},{id:card.id,type:'FRAME',name:'Card'}]) {
    await assert.rejects(checkOriginals(chat,binding,edit,{
      read:async()=>({...binding,results:[current]}),active() {},
    }),/图层核验/);
  }
  card.name='User label';
  const stored=r.storage.get(key).result;
  stored.proofs=[{id:card.id,signature,characters:'private'}, {id:'4:999',signature}];
  const recovered=await r.send(query);
  assert.equal(recovered.state,'partial');
  assert.deepEqual(recovered.result.proofs,[{id:card.id,signature}]);
  assert.doesNotMatch(JSON.stringify(recovered),/private|User label|4:999/);
  const {changes}=await check();
  assert.equal(changes.length,1);
  const [copy]=protectOriginals(changes,[{op:'set',nodeId:card.id,props:{opacity:0.7}}]).operations;
  assert.equal(copy.op,'clone');
  assert.equal(copy.props.name,'User label 副本');
  assert.equal(card.name,'User label');
});

test('a newer partial write advances a full proof but a late receipt cannot roll it back',async()=>{
  const {card,save,chat,run,check}=artwork();
  await save();
  const old=Object.values(chat.canvasProofs)[0].signature;
  const ops=[{op:'set',nodeId:card.id,name:'Revised',deliverable:true},{op:'inspect',nodeId:'4:999'}];
  await assert.rejects(run(ops,{originals:(await check(ops)).originals}),({partial})=>{
    rememberCanvasProofs(chat,binding,partial.proofs,partial.deliverables);
    return partial.completedOperations===1;
  });
  rememberCanvasProofs(chat,binding,[{id:card.id,signature:old}]);
  const [proof]=Object.values(chat.canvasProofs);
  assert.equal(proof.type,'FRAME');
  assert.equal(proof.name,'Revised');
  assert.deepEqual((await check(ops)).changes,[]);
});

test('missing, started, partial, evicted and mismatched receipts never produce completion',async()=>{
  const r=runtime();
  const {call,query,key}=receiptMessages(r,[{op:'create',type:'FRAME'},{op:'inspect',nodeId:'missing'}]);
  const unavailable=async(value=query)=>{
    assert.deepEqual(await r.send(value),{...value,type:'canvas_receipt_result',state:'unavailable'});
  };
  await unavailable();
  const failure=await r.send(call);
  assert.match(failure.error,/已完成 1 项/);
  assert.equal(r.storage.get(key).state,'partial');
  assert.deepEqual(failure.partial.created,['4:21']);
  assert.deepEqual(await r.send(query),{
    ...query,type:'canvas_receipt_result',state:'partial',
    result:{fileKey:query.fileKey,pageId:query.pageId,completedOperations:1,created:['4:21'],deliverables:[]},
  });
  const completed={fileKey:query.fileKey,pageId:query.pageId,results:[{}],deliverables:[]};
  for(const prior of [{state:'started'},{state:'partial',result:completed},
    {state:'done',digest:'b'.repeat(64),result:completed},{state:'done',result:{...completed,pageId:'9:0'}}]) {
    r.storage.set(key,{digest:query.digest,...prior});
    await unavailable();
  }
  r.storage.set(key,{state:'done',digest:query.digest,result:completed});
  await unavailable({...query,tenantId:'4321',operationKey:query.operationKey.replace('1234/','4321/')});
  const count=r.sent.length;
  await r.host.ui.onmessage({...query,tenantId:'4321'});
  await r.host.ui.onmessage({...query,callId:randomUUID()});
  assert.equal(r.sent.length,count);
  let reads=0;
  r.setStorageRead(async key=>{reads++;return r.storage.get(key);});
  await unavailable({...query,fileKey:'other-file'});
  await unavailable({...query,pageId:'9:0'});
  assert.equal(reads,0);
  const gate=Promise.withResolvers();
  r.setStorageRead(()=>gate.promise);
  const pending=unavailable();
  const home=r.host.currentPage;
  r.setPage({id:'9:0',type:'PAGE'});
  gate.resolve(r.storage.get(key));
  await pending;
  r.setPage(home);
  r.setStorageRead(async key=>r.storage.get(key));
  r.storage.delete(key);
  await unavailable();
  assert.equal(r.creations(),1);
});

test('only a fresh pre-mutation refusal is journaled and can be read from the exact target',async()=>{
  const r=runtime();
  const {call,query,key}=receiptMessages(r,[{op:'set',nodeId:'4:999',props:{x:8}}]);
  const proof={fileKey:query.fileKey,pageId:query.pageId};
  assert.deepEqual((await r.send(call)).notApplied,proof);
  assert.equal(r.storage.get(key).state,'rejected');
  assert.deepEqual(await r.send(query),{...query,type:'canvas_receipt_result',state:'rejected',notApplied:proof});
  for(const invalid of [{...query,digest:'b'.repeat(64)},{...query,pageId:'9:0'}]){
    assert.deepEqual(await r.send(invalid),{...invalid,type:'canvas_receipt_result',state:'unavailable'});
  }
  for(const digest of [call.digest,'b'.repeat(64)]){
    const prior={state:'started',digest};
    r.storage.set(key,prior);
    const retry=await r.send(call);
    assert.ok(retry.error);
    assert.equal(retry.notApplied,undefined);
    assert.equal(r.storage.get(key),prior);
  }
});

test('the first setter can throw after changing a node even when no operation returned',async()=>{
  const r=runtime(),n=r.create('FRAME');
  const {call,query,key}=receiptMessages(r,[{op:'set',nodeId:n.id,props:{x:8}}]);
  let writes=0,x=0;
  Object.defineProperty(n,'x',{get:()=>x,set:value=>{x=value;writes++;throw Error('Setter failed');}});
  const failed=await r.send(call);
  assert.equal(x,8);
  assert.ok(failed.error);
  assert.equal(failed.notApplied,undefined);
  assert.equal(r.storage.get(key).state,'started');
  assert.equal((await r.send(query)).state,'unavailable');
  await r.host.ui.onmessage(call);
  assert.equal(writes,1);

  // A later failed setter must not replace an earlier committed output.
  const baseline=[{op:'set',nodeId:n.id,name:'Committed',deliverable:true}];
  const {proofs:[{signature}]}=await r.run(baseline);
  await assert.rejects(r.run([...baseline,{op:'set',nodeId:n.id,props:{name:'Unconfirmed',x:9},deliverable:true}]),
    ({partial})=>{
      assert.equal(n.name,'Unconfirmed');
      assert.equal(partial.completedOperations,1);
      assert.equal(partial.deliverables[0].name,'Committed');
      assert.deepEqual(partial.proofs,[{id:n.id,signature}]);
      return true;
    });
});

test('existing mixed native text keeps fonts, weight, hyperlink and fills through local range edits',async()=>{
  const r=runtime();
  const prefix='周四 👍 报名。\n';
  const n=styledText(r,[[prefix,regular],['Apply',boldLink],[' 余量有限。',regular]]);
  const loaded=[];
  r.setFontWait(async font=>loaded.push(font));
  const ops=[
    {op:'text_edit',nodeId:n.id,start:prefix.length+2,text:'下'},
    {op:'text_edit',nodeId:n.id,start:0,end:2,text:'本周四'},
    {op:'text_edit',nodeId:n.id,start:0,text:'通知：'},
    {op:'text_edit',nodeId:n.id,start:n.characters.length+2,end:n.characters.length+4,text:'公开'},
    {op:'text_edit',nodeId:n.id,text:'周五开始报名。'},
    {op:'text_ranges',nodeId:n.id},
  ];
  const result=await r.run(ops);
  const body='通知：本周四 👍 报名。\nAp下ply 余量公开。周五开始报名。';
  assert.equal(n.characters,body);
  assert.deepEqual(loaded,[regular.fontName,boldLink.fontName]);
  const read=result.results.at(-1);
  assert.equal(read.characters,body);
  assert.equal(read.segments[0].fontWeight,380);
  const link=read.segments[1];
  assert.deepEqual([link.start,link.end,link.characters],[body.indexOf('Ap'),body.indexOf('Ap')+6,'Ap下ply']);
  assert.equal(link.fontWeight,850);
  assert.deepEqual(link.hyperlink,boldLink.hyperlink);
  assert.deepEqual(link.fills,boldLink.fills);
  assert.deepEqual(read.segments[2].fontName,regular.fontName);
  assert.equal(result.deliverables.length,0);
});

test('exact local font failures preserve original native text and create no fallback node',async()=>{
  const r=runtime();
  const n=styledText(r,[['原字牌',regular]],'TEXT_PATH');
  const missing={family:regular.fontName.family,style:'Unavailable weight'};
  r.setFontWait(async font=>{if(font.style===missing.style)throw Error('native font error');});
  await assert.rejects(r.run([
    {op:'text_edit',nodeId:n.id,start:0,end:3,text:'新字牌',fontName:missing,deliverable:true},
  ]),/字体不可用（Fixture Local CJK \/ Unavailable weight）/);
  assert.equal(n.characters,'原字牌');
  const before=r.creations();
  await assert.rejects(r.run([
    {op:'create',type:'TEXT',props:{fontName:missing,characters:'新建文字'}},
  ]),/Unavailable weight/);
  assert.equal(r.creations(),before);
  const created=await r.run([
    {op:'create',type:'TEXT',as:'local',props:{fontName:regular.fontName,characters:'新建文字'}},
    {op:'inspect',nodeId:'@local',fields:['fontName','characters']},
  ]);
  assert.deepEqual(created.results[1].fontName,regular.fontName);
  assert.equal(created.results[1].characters,'新建文字');
  const edited=await r.run([
    {op:'text_edit',nodeId:n.id,start:0,end:3,text:'星光主播',fontName:boldLink.fontName},
    {op:'text_ranges',nodeId:n.id},
  ]);
  assert.equal(edited.results[1].characters,'星光主播');
  assert.deepEqual(edited.results[1].segments[0].fontName,boldLink.fontName);
  r.setFontWait(async font=>{throw Error(font.family);});
  await assert.rejects(r.run([
    {op:'text_edit',nodeId:n.id,text:'。'},
  ]),/Fixture Local CJK \/ Heavy/);
  assert.equal(n.characters,'星光主播');
});

test('replacements inherit the replaced style and a native font failure rolls back the insertion',async()=>{
  const r=runtime();
  const n=styledText(r,[['甲 ',regular],['报名',boldLink],[' 乙',regular]]);
  const result=await r.run([
    {op:'text_edit',nodeId:n.id,start:2,end:4,text:'开放报名'},
    {op:'text_ranges',nodeId:n.id,start:2,end:6},
  ]);
  assert.equal(n.characters,'甲 开放报名 乙');
  assert.equal(result.results[1].segments[0].fontWeight,850);
  assert.deepEqual(result.results[1].segments[0].hyperlink,boldLink.hyperlink);
  n.setRangeFontName=()=>{throw Error('Native style assignment failed');};
  await assert.rejects(r.run([
    {op:'text_edit',nodeId:n.id,start:2,end:6,text:'预约',fontName:regular.fontName},
  ]),/Native style assignment failed/);
  assert.equal(n.characters,'甲 开放报名 乙');
  assert.deepEqual(n.getStyledTextSegments(['hyperlink'],2,6)[0].hyperlink,boldLink.hyperlink);
});

test('text ranges use safe UTF-16 boundaries and paginate long content',async()=>{
  const r=runtime();
  const text='字'.repeat(11999)+'👍全文';
  const n=styledText(r,[[text,regular]]);
  const first=(await r.run([{op:'text_ranges',nodeId:n.id}])).results[0];
  assert.equal(first.end,11999);
  assert.equal(first.length,text.length);
  const second=(await r.run([{op:'text_ranges',nodeId:n.id,start:first.end}])).results[0];
  assert.equal(second.characters,'👍全文');
  await assert.rejects(r.run([
    {op:'text_edit',nodeId:n.id,start:12000,text:'字'},
  ]),/UTF-16/);
  assert.equal(n.characters,text);
});

function artwork() {
  const r = runtime(), card = r.host.createFrame();
  Object.assign(card, {name:'Card', x:24, y:12, itemSpacing:4, visible:true});
  const chat = {};
  const run = (ops, guard) => r.run(ops,{guard});
  const save = async () => {
    const result = await run([{op:'set',nodeId:card.id,name:card.name,deliverable:true}]);
    rememberCanvasProofs(chat, binding, result.proofs);
  };
  const check = (ops, options) => checkOriginals(chat, binding, ops, {read:run,active() {},...options});
  return {r, card, chat, run, save, check};
}

for (const [type, field, original, manual] of [
  ['RECTANGLE','strokeWeight',1,4],
  ['FRAME','itemSpacing',8,24],
  ['FRAME','primaryAxisAlignItems','MIN','CENTER'],
  ['TEXT','textAlignHorizontal','LEFT','RIGHT'],
]) test(`a manual ${field} change survives a stale write to the original`, async () => {
  const {r, card, run, save, check} = artwork();
  const child = r.create(type);
  card.appendChild(child);
  child[field] = original;
  await save();
  const edit = [{op:'set',nodeId:child.id,props:{[field]:original}}];
  const {originals} = await check(edit);
  child[field] = manual;
  await assert.rejects(run(edit, {originals}), /现稿再次变化/);
  assert.equal(child[field], manual);
  const {changes} = await check(edit);
  assert.equal(changes.length, 1);
  assert.equal(protectOriginals(changes,edit).pending, true);
  assert.equal(r.creations(), 2, 'checking a change must not create a copy');
});

for (const action of ['move outside selection', 'move outside delivery', 'edit another artwork', 'edit the same artwork', 'edit a new delivery', 'no change']) {
  test('a batch rechecks its targets after export: ' + action, async () => {
    const {host, create} = runtime(), card = create('FRAME'), other = create('FRAME'), title = create('TEXT');
    const outside = action.startsWith('move');
    const root = action === 'edit another artwork' ? other : card;
    root.appendChild(title);
    title.characters = 'Original';
    const nodes = (action === 'move outside delivery' ? [] : root === other ? [card, other] : [card]).map(({id}) => ({id}));
    const originals = outside || action === 'edit a new delivery' ? [] : (await executeOperations(host, binding,
      nodes.map(({id}) => ({op:'check_delivery',nodeId:id,version:3})), () => false)).results;
    card.exportAsync = async () => {
      if (outside) other.appendChild(title);
      else if (action !== 'no change') title.characters = 'Manual';
      return Uint8Array.of(1);
    };
    const result = executeOperations(host, {...binding,nodes}, [
      {op:'set',nodeId:card.id,name:'Renamed',deliverable:action !== 'move outside selection'},
      {op:'export',nodeId:card.id,format:'PNG'},
      {op:'set',nodeId:title.id,props:{characters:'Revised'}},
    ], () => false, {guard:{originals}}, async () => ({}));
    if (action === 'no change') {
      assert.equal((await result).results.length, 3);
      assert.equal(title.characters, 'Revised');
    } else {
      await assert.rejects(result, error => {
        assert.match(error.message, outside ? /超出发送时的选区/ : /现稿再次变化/);
        assert.equal(error.partial.completedOperations, 2);
        if (action !== 'move outside selection') assert.equal(error.partial.deliverables[0].nodeId, card.id);
        return true;
      });
      assert.equal(title.characters, outside ? 'Original' : 'Manual');
    }
    assert.equal(card.name, 'Renamed');
  });
}

test('a deliberate reparent advances both artwork guards and permits later edits', async () => {
  const {host, create} = runtime(), card = create('FRAME'), other = create('FRAME'), title = create('TEXT');
  card.appendChild(title);
  const nodes = [card,other].map(({id}) => ({id}));
  const read = async () => (await executeOperations(host, binding,
    nodes.map(({id}) => ({op:'check_delivery',nodeId:id,version:3})), () => false)).results;
  const {proofs} = await executeOperations(host, {...binding,nodes}, [
    {op:'set',nodeId:title.id,name:'Heading',width:120,deliverable:true},
    {op:'reparent',nodeId:title.id,parentId:other.id},
    {op:'set',nodeId:title.id,props:{characters:'Moved'}},
  ], () => false, {guard:{originals:await read()}});
  assert.equal(title.parent,other);
  assert.equal(title.characters,'Moved');
  assert.deepEqual(proofs.map(item=>item.signature), (await read()).map(item=>item.signature));
});

test('a trailing export cannot sign a user edit as the delivered state', async () => {
  const {card, r, save, check} = artwork();
  await save();
  const ops = [{op:'set',nodeId:card.id,name:'Sent',deliverable:true},{op:'export',nodeId:card.id,format:'PNG'}];
  const {originals} = await check(ops);
  card.exportAsync = async () => { card.itemSpacing = 30; card.name = 'Manual'; return Uint8Array.of(1); };
  const {proofs} = await executeOperations(r.host, binding, ops, () => false, {guard:{originals}}, async () => ({}));
  assert.notEqual(proofs[0].signature, (await check(ops)).originals[0].signature);
  assert.equal(proofs[0].name, 'Sent');
  assert.equal(card.itemSpacing, 30);
  card.name = 'Sent';
  const latest = (await check(ops)).originals;
  card.exportAsync = async () => { card.name = 'Private'; throw Error('export failed'); };
  await assert.rejects(executeOperations(r.host, binding, ops, () => false, {guard:{originals:latest}}, async () => ({})),
    ({partial}) => {
      assert.equal(partial.completedOperations, 1);
      assert.deepEqual(partial.proofs, latest);
      assert.equal(partial.deliverables[0].name, 'Sent');
      return !JSON.stringify(partial).includes('Private');
    });
});

test('a style change redirects edits to a safe copy even after the artwork moved', async () => {
  const {r, card, run, save, check} = artwork();
  // An unavailable getter must not hide other changes.
  Object.defineProperty(card, 'description', {get() { throw Error('Unavailable'); }});
  await save();
  const rename = [{op:'set',nodeId:card.id,name:'Updated'}];
  Object.assign(card, {x:0,y:0});
  assert.deepEqual((await check(rename)).changes, []);
  card.itemSpacing = 16;
  const {changes, originals} = await check(rename);
  const {operations, targets} = protectOriginals(changes,rename);
  const edit = () => run(operations, {originals,copyTargets:targets});
  Object.assign(r.host.createFrame(), {x:600});
  Object.assign(r.host.createFrame(), {x:250,y:160});
  // A rotated neighbor extends into the first slot despite its local y.
  Object.assign(r.host.createFrame(), {x:260,y:110,absoluteBoundingBox:{x:150,y:20,width:110,height:120}});
  card.locked = true;
  await assert.rejects(edit(),/无法安全复制/);
  assert.equal(r.creations(),4);
  delete card.locked;
  const result = await edit();
  assert.deepEqual([card.name,card.itemSpacing], ['Card',16]);
  const copy = r.host.currentPage.children.at(-1);
  assert.deepEqual([copy.name,copy.x], ['Updated',300]);
  assert.deepEqual(result.proofs.map(p => p.id), [copy.id]);
  assert.equal((await edit()).results[0].x,440);
  const explicit = await run([{op:'clone',nodeId:card.id,props:{x:-20}}]);
  assert.equal(explicit.results[0].x,-20);
});

test('mixed stroke and font values protect the actual side and styled range', async () => {
  const {r, card, save, check} = artwork();
  const text = styledText(r, [['Title',regular],['!',boldLink]]);
  card.appendChild(text);
  Object.assign(card, {strokeWeight:r.host.mixed, strokeTopWeight:2});
  const rename = [{op:'set',nodeId:card.id,name:'New'}];
  await save();
  card.strokeTopWeight++;
  assert.equal((await check(rename)).changes.length, 1);
  card.strokeTopWeight--;
  assert.equal((await check(rename)).changes.length, 0);
  text.setRangeFontName(0,1,boldLink.fontName);
  assert.equal(text.fontName, r.host.mixed);
  assert.equal((await check(rename)).changes.length, 1);
});

test('legacy artwork proofs compare in their original format and protect newly observed properties', async () => {
  // Captured from the two previous host algorithms for this exact frame.
  for (const signature of ['3b71b94a','v2:8c3783c9']) {
    const {card, chat, run, check} = artwork();
    rememberCanvasProofs(chat, binding, [{id:card.id,name:card.name,type:card.type,signature}]);
    const edit = [{op:'set',nodeId:card.id,props:{itemSpacing:8}}];
    card.name = 'Hand edit';
    const first = await check(edit);
    card.itemSpacing++;
    const retry = await check(edit);
    assert.notEqual(first.changes[0].current.signature, retry.changes[0].current.signature,
      'an earlier approval must not authorize another manual change');
    Object.assign(card,{name:'Card',itemSpacing:4});
    const {changes, originals} = await check(edit);
    assert.deepEqual(changes, []);
    card.itemSpacing = 12;
    await assert.rejects(run(edit,{originals}), /现稿再次变化/);
    assert.equal(Object.values(chat.canvasProofs)[0].signature, signature);
    card.itemSpacing = 4;
    const result = await run(edit,{originals});
    assert.match(result.proofs[0].signature, /^v3:/);
    rememberCanvasProofs(chat, binding, result.proofs);
    assert.deepEqual((await check(edit)).changes, []);
  }
});

test('an earlier host cannot confirm a newer artwork proof by dropping its version', async () => {
  const {card, check, save} = artwork();
  await save();
  const rename = [{op:'set',nodeId:card.id,name:'Updated'}];
  const {changes, originals} = await check(rename, {
    async read([op]) {
      assert.equal(op.version, 3);
      // The old executor understood v2 and otherwise returned unversioned proofs.
      return {...binding,results:[{id:card.id,name:card.name,type:card.type,signature:'3b71b94a',canCopy:false}]};
    },
  });
  assert.deepEqual(originals, [{id:card.id,signature:'3b71b94a'}]);
  assert.equal(protectOriginals(changes,rename).ask.length, 1);
});

test('a partial write with no saved artwork is rechecked and locked without inventing an edit', async () => {
  const {card, chat, run, check} = artwork();
  const edit = [{op:'set',nodeId:card.id,name:'Next'}];
  const recheck = new Set([card.id]);
  const verify = read => check(edit,{read,recheck});
  const {changes, originals} = await verify(run);
  assert.deepEqual(changes, []);
  assert.equal(originals.length, 1);
  assert.equal(chat.canvasProofs, undefined);
  card.itemSpacing++;
  await assert.rejects(run(edit,{originals}), /现稿再次变化/);
  assert.equal(card.name, 'Card');
  const item = {id:card.id,signature:'previous-host'};
  const report = {...binding,results:[item]};
  for (const bad of [{pageId:'9:0'}, {fileKey:'other'}, {results:[]},
    ...[{id:'4:9'},{missing:true},{signature:''},{signature:1},{guardSignature:''}]
      .map(change => ({results:[{...item,...change}]}))]) {
    await assert.rejects(verify(async () => ({...report,...bad})), /核对|回读|找不到|核验/);
  }
});

test('partial targets share bounded proof reads with saved artwork and never bypass its protection', async () => {
  const {card, check, save} = artwork();
  await save();
  const recheck = new Set([card.id,...Array.from({length:50},(_,i) => '5:'+i)]);
  const batches = [];
  const result = await check([{op:'set',nodeId:card.id,name:'New'}],{
    recheck,
    async read(ops) {
      batches.push(ops.length);
      return {...binding,results:ops.map(({nodeId:id}) => ({id,signature:'previous-host'}))};
    },
  });
  assert.deepEqual(batches,[50,1]);
  assert.deepEqual(result.changes.map(item => item.nodeId),[card.id]);
  assert.deepEqual(result.originals.map(item => item.id),[...recheck]);
});

test('a native linked instance is the only declared output after cloning its source',async()=>{
  const r=runtime();
  const source=r.host.createFrame();
  source.name='原稿';
  const originalLabel=styledText(r,[['原字牌',regular]]);
  source.appendChild(originalLabel);
  const first=await r.run([
    {op:'clone',nodeId:source.id,as:'copy'},
    {op:'component_from_node',nodeId:'@copy',as:'master'},
    {op:'instance',nodeId:'@master',as:'output',props:{name:'简化一阶'},deliverable:true},
    {op:'set',nodeId:'@output',props:{name:'成品一阶'},deliverable:true},
    {op:'main_component',nodeId:'@output'},
  ]);
  const instanceId=first.results[2].id;
  assert.deepEqual(first.deliverables,[{fileKey:'file-a',nodeId:instanceId,name:'成品一阶'}]);
  assert.deepEqual(first.results.at(-1),{nodeId:instanceId,mainComponentId:first.results[1].id});
  assert.equal(source.type,'FRAME');
  assert.equal(originalLabel.characters,'原字牌');
  const output=await r.host.getNodeByIdAsync(instanceId);
  const master=await r.host.getNodeByIdAsync(first.results[1].id);
  const override=addNativeRanges(output.children[0],r.host.mixed,[['原字牌',regular]]);
  await assert.rejects(r.run([
    {op:'text_edit',nodeId:override.id,start:0,end:3,text:'星光主播',deliverable:source.id},
  ]),/祖先图层/);
  assert.equal(override.characters,'原字牌');
  const followup=await r.run([
    {op:'text_edit',nodeId:override.id,start:0,end:3,text:'星光主播',deliverable:instanceId},
    {op:'main_component',nodeId:instanceId},
  ]);
  assert.equal(override.characters,'星光主播');
  assert.equal(originalLabel.characters,'原字牌');
  assert.equal(master.children[0].characters,'原字牌');
  assert.deepEqual(followup.deliverables,first.deliverables);
  assert.deepEqual(followup.results.at(-1),first.results.at(-1));
  const removed=await r.run([
    {op:'set',nodeId:instanceId,props:{name:'临时件'},deliverable:true},
    {op:'remove',nodeId:instanceId},
  ]);
  assert.deepEqual(removed.deliverables,[]);
  await assert.rejects(r.run([
    {op:'inspect',nodeId:source.id,deliverable:true},
  ]),/成功写入/);
});

test('a width-only set retains HEIGHT mode and the host can read the resulting height',async()=>{
  const r=runtime();
  const n=styledText(r,[['正文',regular]]);
  n.width=320;
  n.height=48;
  let mode='HEIGHT';
  Object.defineProperty(n,'textAutoResize',{
    get:()=>mode,
    set(value){
      mode=value;
      if(value==='HEIGHT')n.height=n.width<300?72:48;
    },
  });
  n.resize=(width,height)=>{
    n.width=width;
    n.height=height;
    n.textAutoResize='NONE';
  };
  const result=await r.run([
    {op:'set',nodeId:n.id,width:220},
    {op:'inspect',nodeId:n.id,fields:['width','height','textAutoResize']},
    {op:'set',nodeId:n.id,width:320},
    {op:'inspect',nodeId:n.id,fields:['width','height','textAutoResize']},
  ]);
  assert.deepEqual(result.results.slice(1).filter(result=>result.textAutoResize).map(result=>[
    result.width,result.height,result.textAutoResize,
  ]),[[220,72,'HEIGHT'],[320,48,'HEIGHT']]);
});

test('replacing an image fill keeps the editable design and its original fill transform',async()=>{
  const r=runtime();
  const design=r.create('FRAME');
  const bitmap=r.create('RECTANGLE');
  const title=r.create('TEXT');
  design.appendChild(bitmap);
  design.appendChild(title);
  const crop={type:'IMAGE',imageHash:'original',scaleMode:'CROP',imageTransform:[[0.7,0,0.15],[0,0.8,0.1]],opacity:0.8};
  const solid={type:'SOLID',color:{r:0.3,g:0.3,b:0.3}};
  const otherImage={type:'IMAGE',imageHash:'overlay',scaleMode:'FIT',rotation:90};
  Object.assign(bitmap,{ x:15,y:24,rotation:30,isMask:true,width:210,height:160,fills:[solid,crop,otherImage] });
  title.characters='原生正文';
  const { fills:originalFills, ...originalLayer }=bitmap;
  const read={op:'export_image_fill',nodeId:bitmap.id,fillIndex:1};
  const source=await r.run([read]);
  assert.deepEqual(source.results,[{nodeId:bitmap.id,fillIndex:1,image:{base64:Buffer.from('original').toString('base64')}}]);
  assert.deepEqual(source.deliverables,[]);
  assert.strictEqual(bitmap.fills,originalFills);
  const edit={op:'replace_image_fill',nodeId:bitmap.id,assetId:'registered',_imageBase64:'AQI=',deliverable:design.id};
  for (const [fillIndex,error] of [[undefined,/多个图片填充/],[0,/没有图片填充/],[-1,/没有图片填充/],[1.5,/没有图片填充/]]) {
    await assert.rejects(r.run([{...edit,fillIndex}]),error);
    assert.strictEqual(bitmap.fills,originalFills);
  }
  await assert.rejects(r.run([{...edit,fillIndex:1,deliverable:title.id}]),/祖先图层/);
  assert.strictEqual(bitmap.fills,originalFills);

  const { deliverables, results:[updated] }=await r.run([{...edit,fillIndex:1}]);
  const { fills, ...layer }=bitmap;
  assert.deepEqual(layer,originalLayer);
  assert.deepEqual(design.children.map(node=>node.id),[bitmap.id,title.id]);
  assert.equal(title.characters,'原生正文');
  assert.deepEqual(fills,[solid,{...crop,imageHash:'0102'},otherImage]);
  assert.equal(updated.id,bitmap.id);
  assert.equal(updated.fillIndex,1);
  assert.deepEqual(updated.fills,fills);
  assert.deepEqual(deliverables,[{fileKey:binding.fileKey,nodeId:design.id,name:design.name}]);

  bitmap.fills=[solid,crop];
  await r.run([edit]);
  assert.deepEqual(bitmap.fills,[solid,{...crop,imageHash:'0102'}]);
});

test('a read-only canvas explains how to recover and requires a new write after access changes',async()=>{
  const limits={readOnly:true},r=runtime(limits);
  const write=r.message([{op:'create',type:'FRAME'}]);
  assert.match((await r.send(write)).error,/编辑权限.*已完成 0 项/);
  limits.readOnly=false;
  await r.host.ui.onmessage(write);
  assert.equal(r.creations(),0);
  await r.host.ui.onmessage(r.message(write.operations));
  assert.equal(r.creations(),1);
});
test('revocation stops queued operations and a pending font load before any mutation', async () => {
  const r = runtime();
  const loading = Promise.withResolvers(), font = Promise.withResolvers();
  r.setFontWait(() => { loading.resolve(); return font.promise; });
  const first = r.host.ui.onmessage(r.message([{op:'create',type:'TEXT',props:{characters:'Blocked'}}]));
  await loading.promise;
  const queued = r.host.ui.onmessage(r.message([{op:'create',type:'FRAME'}]));
  const revoked=await r.send({type:'revoke_request',chatId:'chat',requestId:'request',revokeId:'revocation'});
  assert.equal(revoked.type,'request_revoked');
  font.resolve();
  await Promise.all([first,queued]);
  assert.equal(r.creations(),0);
  assert.equal(r.host.currentPage.children.length,0);
  assert.equal(r.sent.filter(m=>m.type==='canvas_result'&&m.error).length,2);
});

test('a stalled font times out before writing, skips expired work and releases queued reads', async () => {
  const r = runtime({waitMs:25,totalMs:100});
  const font = Promise.withResolvers();
  r.setFontWait(() => font.promise);
  const first = r.message([{op:'create',type:'FRAME'},{op:'create',type:'TEXT',props:{characters:'Blocked'}}]);
  const queued = r.message([{op:'create',type:'FRAME'}]);
  const read = r.message([{op:'inspect',nodeId:'page',children:true}]);
  queued.expiresAt = Date.now()+10;
  await Promise.all([first,queued,read].map(message => r.host.ui.onmessage(message)));
  const [timeout,expired,inspected] = r.sent.filter(m => m.type==='canvas_result');
  assert.match(timeout.error,/字体加载.*超时/);
  assert.match(expired.error,/已过期/);
  assert.deepEqual({...expired.notApplied},{fileKey:binding.fileKey,pageId:binding.pageId});
  assert.equal(inspected.result.results[0].children.length,0);
  font.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(r.creations(),0);
});

test('send snapshots retain all IDs, bound previews and stop before truncating an oversized selection', async () => {
  const { host, send, create } = runtime();
  let exports = 0;
  const nodes = Array.from({ length: contract.MAX_SELECTION + 1 }, () => {
    const node = create('TEXT');
    node.characters = 'x'.repeat(12000);
    node.exportAsync = async () => { exports++; return Uint8Array.of(1); };
    return node;
  });
  for (const count of [13, 24, contract.MAX_SELECTION]) {
    exports = 0;
    host.currentPage.selection = nodes.slice(0, count);
    const {selection}=await send({type:'snapshot',requestId:'capture'});
    const captured = validateTurn({ requestId: randomUUID(), prompt: 'Update the dates', selection });
    assert.deepEqual(Array.from(captured.nodes, n => n.id), nodes.slice(0,count).map(n => n.id));
    assert.ok(captured.nodes.every(n => n.textTruncated));
    assert.ok(captured.nodes.reduce((sum,n) => sum + n.text.length,0) <= 48000);
    assert.equal(exports, 3);
  }
  host.currentPage.selection = nodes;
  assert.match((await send({type:'snapshot',requestId:'overflow'})).error, /消息未发送：最多可附带 100 个图层/);
  const {selection}=await send({type:'snapshot',requestId:'only',detached:true});
  assert.equal(selection.detached, true);
  assert.equal(selection.nodes.length, 0);
  assert.equal(exports, 3);
  assert.equal(host.currentPage.selection.length, nodes.length);
});

test('a page link sends an empty selection with its viewport and rejects invalid bounds', async () => {
  const {host,send} = runtime();
  const {currentPage:page,viewport} = host;
  page.selection = [page];
  let exports = 0;
  page.exportAsync = async () => { exports++; };
  const {type,selection} = await send({type:'snapshot',requestId:'capture'});
  assert.equal(type,'snapshot');
  assert.equal(exports,0);
  assert.deepEqual([selection.fileKey,selection.pageId,selection.pageName],['file-a',page.id,page.name]);
  assert.equal(selection.total,0);
  assert.equal(selection.nodes.length,0);
  const body = {requestId:randomUUID(),prompt:'design',selection};
  assert.deepEqual(figmaContext(validateTurn(body)).viewport, viewport);
  body.selection.nodes = [{ id: '1:2', type: 'TEXT', name: 'Button' }];
  body.selection.total = 1;
  assert.deepEqual(figmaContext(validateTurn(body), [], '1:2').viewport, viewport);
  for (const invalid of [null, {}, { ...viewport, zoom: 0 }, { ...viewport, bounds: { ...viewport.bounds, width: -1 } },
    { ...viewport, center: { x: Infinity, y: 0 } }]) {
    body.selection.viewport = invalid;
    assert.throws(() => validateTurn(body), /视口/);
  }
  delete body.selection.viewport;
  assert.ok(!('viewport' in figmaContext(validateTurn(body))));
});

test('snapshot keeps selected scene node metadata when bounds cannot produce a finite preview', async () => {
  const r = runtime();
  const unbounded = Object.assign(r.create('FRAME'), { width:NaN, height:Infinity, x:NaN, y:10 });
  let invalidExports = 0;
  unbounded.exportAsync = async () => { invalidExports++; throw Error('Invalid preview size'); };
  const finite = Object.assign(r.create('TEXT'), { width:1536, height:512, characters:'selected text' });
  let scale;
  finite.exportAsync = async options => { scale = options.constraint.value; return Uint8Array.of(1, 2); };
  r.host.currentPage.selection = [unbounded, finite];
  const {type,selection} = await r.send({type:'snapshot',requestId:'capture'});
  assert.equal(type, 'snapshot');
  assert.equal(selection.total, 2);
  assert.equal(invalidExports, 0);
  assert.deepEqual(selection.nodes,[
    {id:unbounded.id,type:'FRAME',name:'FRAME',width:undefined,height:undefined,x:undefined,y:10},
    {id:finite.id,type:'TEXT',name:'TEXT',width:1536,height:512,x:0,y:0,text:'selected text',textTruncated:false,
      previewDataUrl:'data:image/png;base64,AQI='},
  ]);
  assert.equal(scale, 0.5);
  finite.exportAsync = async () => { throw Error('Native export failure'); };
  assert.deepEqual(await r.send({type:'snapshot',requestId:'retry'}), {
    type:'snapshot',requestId:'retry',error:'无法预览所选图层，消息未发送。请调整选区后重试。',
  });
});

test('snapshot skips exports at zero budget and allocates remaining bytes in selection order', async () => {
  const { host, send, create } = runtime();
  let exports = 0;
  const nodes = [3, 2, 1, 1].map(size => {
    const node = create('TEXT');
    node.characters = '标题';
    node.exportAsync = async () => {
      exports++;
      if (size === 3) await new Promise(resolve => setImmediate(resolve));
      return new Uint8Array(size);
    };
    return node;
  });
  host.currentPage.selection = nodes;
  const {selection:full} = await send({type:'snapshot',requestId:'full',previewBudget:0});
  assert.equal(exports, 0);
  assert.equal(full.total, 4);
  assert.equal(full.nodes[0].text, '标题');
  assert.deepEqual(full.viewport, host.viewport);
  assert.ok(full.nodes.every(node => !node.previewDataUrl));
  const {selection:partial} = await send({type:'snapshot',requestId:'partial',previewBudget:4});
  assert.equal(exports, 3);
  assert.deepEqual(Array.from(partial.nodes, node => !!node.previewDataUrl), [true, false, true, false]);
});

test('send snapshots pin parallel turns to their own pages without changing focus', async () => {
  const r=runtime(), home=r.host.currentPage;
  let loads=0;
  home.loadAsync=async()=>{loads++;};
  const visible={...home,id:'9:0',children:[],selection:[]};
  const snapshot=async(chatId=randomUUID())=>{
    const requestId=randomUUID();
    await r.host.ui.onmessage({type:'snapshot',chatId,requestId});
    return {chatId,requestId,pageId:r.host.currentPage.id};
  };
  const run=async (turn,operations,pinned=true)=>{
    const msg=r.message(operations);
    Object.assign(msg.binding,turn);
    msg.pinned=pinned;
    msg.operationKey=['user',turn.chatId,turn.requestId,msg.callId].join('/');
    await r.host.ui.onmessage(msg);
    return r.sent.find(result=>result.callId===msg.callId);
  };
  const component=r.create('COMPONENT');
  const first=await snapshot('');
  first.chatId=randomUUID();
  const slow=Promise.withResolvers();
  component.exportAsync=()=>slow.promise;
  home.selection=[component];
  const stale={chatId:randomUUID(),requestId:randomUUID(),pageId:home.id,nodes:[{id:component.id}]};
  const released={...stale,chatId:randomUUID(),requestId:randomUUID()};
  const pending=[stale,released].map(turn=>r.host.ui.onmessage({type:'snapshot',...turn}));
  await r.host.ui.onmessage({type:'release-page',...released});
  r.setPage(visible);
  const second=await snapshot('');
  second.chatId=stale.chatId;
  const bind = async turn => r.host.ui.onmessage({type:'bind-page',...turn,snapshotId:turn.requestId});
  await bind(second);
  await bind({...first,requestId:randomUUID()});
  await bind(first);
  slow.resolve(Uint8Array.of(0));
  await Promise.all(pending);
  const [a,b]=await Promise.all([
    run(first,[{op:'instance',nodeId:component.id,props:{name:'A'}},{op:'inspect',nodeId:'page',children:true}]),
    run(second,[{op:'create',type:'FRAME',props:{name:'B'}}]),
  ]);
  assert.equal(a.result.pageId,home.id);
  assert.equal(a.result.results[1].children.length,2);
  assert.equal(b.result.pageId,visible.id);
  assert.equal(loads,1);
  assert.equal(r.host.currentPage,visible);
  assert.deepEqual(visible.children.map(n=>n.name),['B']);
  assert.deepEqual(home.children.map(n=>n.name),['COMPONENT','A']);
  const create=[{op:'create',type:'FRAME'}];
  const count=r.creations();
  assert.match((await run(stale,create)).error,/绑定已失效/);
  assert.match((await run(released,create)).error,/绑定已失效/);
  assert.match((await run(first,[{...create[0],parentId:visible.children[0].id}])).error,/不属于/);
  assert.match((await run(first,create,false)).error,/页面已改变/);
  assert.match((await run({...first,pageId:visible.id},create)).error,/绑定已失效/);
  assert.match((await run({...first,requestId:randomUUID()},create)).error,/绑定已失效/);
  await r.host.ui.onmessage({type:'release-page',...first});
  assert.match((await run(first,create)).error,/绑定已失效/);
  assert.equal(r.creations(),count);
});

test('a removed original page and failed insertion never leave new nodes on the visible page',async()=>{
  const r=runtime(), original=r.host.currentPage;
  original.loadAsync=async()=>{};
  const visible={...original,id:'9:0',children:[]};
  r.setPage(visible);
  const create=()=>r.run([{op:'create',type:'FRAME'}],{target:{page:original,nodes:new Map()}});
  original.appendChild=()=>{throw Error('read-only');};
  await assert.rejects(create(),/只读/);
  assert.equal(visible.children.length,0);
  original.removed=true;
  await assert.rejects(create(),/页面已改变/);
  assert.equal(r.creations(),1);
});

test('paged reads keep the original page and include matching results beyond the first 200',async()=>{
  const r=runtime(),page=r.host.currentPage;
  const list=Object.assign(r.create('FRAME'),{primaryAxisSizingMode:'FIXED',counterAxisSizingMode:'AUTO'});
  const expected=[];
  for(let i=0;i<240;i++){
    const row=Object.assign(r.create('TEXT'),{name:'Row',characters:i===223?'needle':'regular'});
    list.appendChild(row);
    expected.push(row.id);
    if(i%3===0)list.appendChild(r.create('RECTANGLE'));
  }
  page.loadAsync=async()=>{};
  const visible={...page,id:'9:0',children:[]};
  r.setPage(visible);
  const run=operations=>r.run(operations,{target:{page,nodes:new Map()}});
  const query={op:'inspect',nodeId:list.id,children:true,fields:['primaryAxisSizingMode','counterAxisSizingMode']};
  const match={op:'find',nodeId:list.id,name:'Row'};
  const {results:[first,last,all,rest,empty,filtered]}=await run([
    query,{...query,offset:200},{...match,offset:0},{...match,offset:200},
    {...match,offset:240},{...match,textContains:'needle',offset:0},
  ]);
  assert.equal(first.primaryAxisSizingMode,'FIXED');
  assert.equal(first.counterAxisSizingMode,'AUTO');
  for(const [a,b,key,ids] of [[first,last,'children',list.children.map(n=>n.id)],[all,rest,'nodes',expected]]){
    assert.equal(a.next,200);
    assert.equal(b.next,null);
    assert.equal(a.total,ids.length);
    assert.equal(b.total,ids.length);
    assert.deepEqual([...a[key],...b[key]].map(n=>n.id),ids);
  }
  assert.deepEqual(empty,{nodes:[],total:240,next:null});
  assert.equal(filtered.total,1);
  assert.equal(filtered.nodes[0].id,expected[223]);
  for(const offset of [-1,1.5,'10',null])await assert.rejects(run([{...match,offset}]),/offset/);
  assert.equal(r.host.currentPage,visible);
  assert.equal(visible.children.length,0);
});

test('internal ownership checks and writes cannot cross the bound page',async()=>{
  const r=runtime();
  const design=r.create('FRAME'),group=r.create('FRAME'),title=r.create('TEXT');
  design.appendChild(group);
  group.appendChild(title);
  const result=await r.run([
    {op:'inspect',nodeId:title.id,fields:['id'],ancestors:true},
    {op:'inspect',nodeId:title.id,fields:['id']},
  ]);
  assert.deepEqual(result.results[0].ancestorIds,[group.id,design.id]);
  assert.equal(result.results[1].ancestorIds,undefined);
  assert.equal(result.results[0].characters,undefined);
  await assert.rejects(r.run([
    {op:'inspect',nodeId:'other',fields:['id'],ancestors:true},
  ]),/不属于/);
  await assert.rejects(r.run([
    {op:'set',nodeId:'other',name:'changed'},
  ]),/不属于/);
  assert.equal(r.foreign.name,'untouched');
  r.setPage({id:'9:0',type:'PAGE'});
  assert.match((await r.send(r.message([{op:'create',type:'FRAME'}]))).error,/页面已改变/);
  assert.equal(r.creations(),3);
});

test('native undo groups mutations but never a read, a replay or a rejected operation', async () => {
  const r = runtime();
  const {send} = r;
  const create = r.message([
    {op:'create',type:'FRAME',as:'card',width:320,height:180,props:{name:'Test card'}},
    {op:'create',type:'TEXT',parentId:'@card'},
    {op:'inspect',nodeId:'@card'},
  ]);
  const card = (await send(create)).result.results[2];
  assert.deepEqual([card.name,card.width],['Test card',320]);
  await send(create);
  assert.equal(r.creations(),2);
  const journal = JSON.stringify([...r.storage]);
  await send(r.message([{ op:'inspect', nodeId:'page' }]));
  assert.equal(JSON.stringify([...r.storage]), journal, 'inspection must not displace mutation receipts');
  await send(r.message([{ op:'set', nodeId:'4:999', props:{ name:'missing' } }]));
  const unsupported=await send(r.message([{op:'set',nodeId:card.id,props:{itemSpacing:1}}]));
  assert.match(unsupported.error,/不支持修改属性/);
  assert.equal(r.undoSteps(),1);
  const {partial}=await send(r.message([{op:'set',nodeId:card.id,name:'Edited'},{op:'inspect',nodeId:'4:999'}]));
  assert.equal(partial.completedOperations,1);
  assert.equal(r.undoSteps(),2);
});

test('short forms share a write boundary with native properties and preflight invalid suffixes', async () => {
  const r = runtime();
  const create = {op:'create',type:'RECTANGLE',name:'Banner',props:{width:320,height:180},fill:'#00FF00'};
  const missing = {family:'Unavailable',style:'Book'};
  r.setFontWait(async font => {if (font.family === missing.family) throw Error('Missing');});
  const stop = {position:0,color:{r:1,g:1,b:1,a:1}};
  const gradient = {type:'GRADIENT_LINEAR',gradientStops:[stop,{...stop,position:1}]};
  for (const [invalid, reason] of [
    [{...create,width:120}, /尺寸冲突/],
    [{...create,props:{height:0}}, /宽高/],
    [{...create,props:{name:'Other'}}, /名称冲突/],
    [{...create,props:{fills:[]}}, /纯色/],
    [{...create,fill:'green'}, /纯色/],
    [{op:'create',type:'RECTANGLE',props:{fills:[{...gradient,gradientHandlePositions:[]}]}}, /渐变/],
    [{op:'create',type:'TEXT',props:{characters:'Must not appear',fontName:missing}}, /字体不可用/],
    [{op:'create',type:'TEXT',props:{character:'wrong key'}}, /characters/],
    [{op:'inspect',fields:['parent']}, /读取字段/],
    [{op:'inspect',children:true,offset:-1}, /offset/],
    [{op:'run_figma_code',code:"globalThis.figma.getNodeById('other').name='changed'"}, /不支持/],
  ]) {
    const failure=await r.send(r.message([create,invalid]));
    assert.match(failure.error, reason);
    assert.ok(failure.notApplied);
    assert.equal(r.creations(),0);
    assert.equal(r.undoSteps(),0);
  }
  assert.equal(r.foreign.name,'untouched');
  const rename = {op:'set',nodeId:'4:21',name:'Banner 2'};
  const paint = {op:'set',nodeId:'4:21',fill:'#0000FF'};
  for (const mutation of [rename,paint]) assert.equal(contract.modifiesCanvas(mutation),true);
  assert.equal(contract.modifiesCanvas({op:'find',name:'Banner'}),false);
  const valid = { ...gradient,gradientTransform:[[1,0,0],[0,1,0]] };
  const reply=await r.send(r.message([create,rename,paint,{op:'create',type:'RECTANGLE',props:{fills:[valid]}}]));
  assert.equal(reply.error,undefined);
  const [banner,second] = r.host.currentPage.children;
  assert.deepEqual([banner.width,banner.height,banner.name],[320,180,'Banner 2']);
  assert.deepEqual(banner.fills,[{type:'SOLID',color:{r:0,g:0,b:1}}]);
  assert.deepEqual(second.fills,[valid]);
  assert.equal(create.props.width,320);
});

test('automatic readback preserves actual values and reports mismatches, limits and truncation', async () => {
  const {appendReadback,acceptReadback} = await import('../bridge/doubao-canvas-tools.js');
  const ops = [{op:'create',type:'TEXT',props:{characters:'s'.repeat(200),fontSize:32},deliverable:true}];
  const plan = appendReadback(ops);
  const result = {results:[{id:'1:1'},{id:'1:1',x:0,y:0,name:'Headline',width:50,height:20,fontSize:28,characters:'s'.repeat(200)}]};
  acceptReadback(result,plan);
  assert.equal(result.requiresReadback,true);
  assert.equal(result.verified[0].fontSize,28);
  assert.equal(result.verified[0].textTruncated,true);
  assert.deepEqual(result.unverified.map(item => item.reason),['mismatch','truncated']);
  const other = {results:[result.results[0], {...result.results[1], id:'1:2'}]};
  acceptReadback(other,plan);
  assert.deepEqual(other.verified,[]);
  assert.deepEqual(other.unverified,[{index:0,reason:'unconfirmed'}]);
  assert.equal(other.requiresReadback,true);
  const batch = Array.from({length:100},() => ({op:'create',type:'RECTANGLE',deliverable:true}));
  const full = appendReadback(batch);
  assert.equal(full.gaps.length,100);
  assert.equal(batch.length,100);
  const guarded = [batch[0],{op:'remove',nodeId:'@vdCheck0'}];
  appendReadback(guarded);
  const canvas = runtime();
  await assert.rejects(canvas.run(guarded), /目标节点不存在/);
  assert.equal(canvas.host.currentPage.children.length, 1);
});
