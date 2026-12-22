import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import ts from 'typescript';
import {randomUUID} from 'node:crypto';
import {executeOperations} from '../src/doubao-operations.ts';
import {validateTurn} from '../bridge/doubao-server.js';
import {canvasTools,figmaContext} from '../bridge/doubao-mcp.js';
import * as contract from '../bridge/doubao-operation-contract.js';

function runtime(limits){
  const sent=[],storage=new Map();let page={id:'4:2',type:'PAGE',name:'test',children:[],selection:[],appendChild(n){if(n.parent?.children)n.parent.children=n.parent.children.filter(c=>c!==n);n.parent=this;this.children.push(n);}};
  const other={id:'9:0',type:'PAGE',children:[]};const foreign={id:'9:1',type:'RECTANGLE',name:'untouched',parent:other};
  const nodes = new Map();
  let creations=0,fontWait=async()=>{},storageRead=async key=>storage.get(key);
  function create(type){
    if(limits?.readOnly)throw Error('Document is read-only');
    const n={
      id:'4:'+(20 + ++creations),type,name:type,x:0,y:0,width:100,height:100,children:[],fills:[],
      fontName:{family:'Inter',style:'Regular'},fontSize:12,characters:'',resize(w,h){this.width=w;this.height=h;},
      appendChild:page.appendChild,
      clone(){return copy(this);},
      createInstance(){
        const instance=copy(this,'INSTANCE');
        instance.getMainComponentAsync=async()=>this;
        return instance;
      },
      remove(){this.parent.children=this.parent.children.filter(child=>child!==this);this.parent=null;this.removed=true;},
    };
    nodes.set(n.id,n);
    page.appendChild(n);
    return n;
  }
  function copy(source,type=source.type){
    const n=create(type);
    for(const key of ['name','x','y','width','height','characters','fontName','fontSize'])n[key]=source[key];
    for(const child of source.children)n.appendChild(copy(child));
    return n;
  }
  const viewport = { center: { x: -100, y: 350 }, bounds: { x: -500, y: 50, width: 800, height: 600 }, zoom: 2 };
  const host={viewport,fileKey:'file-a',root:{id:'0:0',children:[page,other]},get currentPage(){return page;},mixed:Symbol('mixed'),showUI(){},on(){},ui:{postMessage:m=>{
    sent.push(m);
    if(m.type==='canvas_export_chunk'&&limits?.ackExports!==false)queueMicrotask(()=>host.ui.onmessage({type:'canvas_export_ack',key:m.key,digest:m.digest,
      ...(m.offset+Buffer.from(m.data,'base64').length===m.total?{asset:{id:'a'.repeat(64),path:'/fixture/export.png',bytes:m.total,mimeType:contract.EXPORT_FORMATS[m.format][0]}}:{})}));
  }},
    base64Encode:bytes=>Buffer.from(bytes).toString('base64'),
    base64Decode:text=>Buffer.from(text,'base64'),
    clientStorage:{getAsync:async k=>storageRead(k),setAsync:async(k,v)=>storage.set(k,v),deleteAsync:async k=>storage.delete(k)},getNodeById:()=>foreign,getNodeByIdAsync:async id=>id==='other'?foreign:nodes.get(id),
    createFrame:()=>create('FRAME'),createRectangle:()=>create('RECTANGLE'),createText:()=>create('TEXT'),
    createImage:bytes=>({hash:Buffer.from(bytes).toString('hex'),getSizeAsync:async()=>({width:100,height:100})}),
    getImageByHash:hash=>({getBytesAsync:async()=>Buffer.from(hash)}),
    createComponentFromNode(source){const component=copy(source,'COMPONENT');source.remove();return component;},
    loadFontAsync:f=>fontWait(f),listAvailableFontsAsync:async()=>[{fontName:{family:'Inter',style:'Regular'}}]};
  Object.freeze(host);
  const code=ts.transpileModule(fs.readFileSync(new URL('../src/doubao-code.ts',import.meta.url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS}}).outputText;
  vm.runInNewContext(code,{figma:host,__html__:'',exports:{},require:name=>{if(name==='../bridge/doubao-operation-contract.js')return contract;assert.equal(name,'./doubao-operations');return{executeOperations:(host,binding,ops,revoked,deadline,save)=>executeOperations(host,binding,ops,revoked,{...limits,...deadline},save)};},setTimeout,clearTimeout});
  const message=operations=>{const callId=randomUUID();return{type:'canvas_call',callId,expiresAt:Date.now()+45000,operationKey:'user/chat/request/'+callId,digest:callId,binding:{requestId:'request',chatId:'chat',fileKey:'file-a',pageId:'4:2',nodes:[]},operations};};
  return{host,sent,message,foreign,create,storage,setStorageRead:f=>storageRead=f,setPage:p=>page=p,setFontWait:f=>fontWait=f,creations:()=>creations};
}
const binding={chatId:'chat',requestId:'request',fileKey:'file-a',pageId:'4:2',nodes:[]};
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

test('structured operations return plain data and deduplicate one acknowledged batch',async()=>{
  const r=runtime();const m=r.message([{op:'create',type:'FRAME',as:'card',width:320,height:180,props:{name:'Test card'}},{op:'inspect',nodeId:'@card'}]);
  await r.host.ui.onmessage(m);assert.equal(r.sent.at(-1).error,undefined);assert.equal(r.sent.at(-1).result.results[1].name,'Test card');assert.equal(r.sent.at(-1).result.results[1].width,320);await r.host.ui.onmessage(m);assert.equal(r.creations(),1);
});

test('executor streams a high-resolution export in bounded acknowledged chunks and returns only the saved artifact',async()=>{
  const r=runtime(),frame=r.create('FRAME');frame.width=3000;frame.height=2000;
  const bytes=Buffer.alloc(7*1024*1024+1,65);
  let settings;
  frame.exportAsync=async value=>{settings=value;return bytes;};
  await r.host.ui.onmessage(r.message([{op:'export',nodeId:frame.id,format:'JPG',constraint:{type:'WIDTH',value:6000},colorProfile:'SRGB'}]));
  const chunks=r.sent.filter(m=>m.type==='canvas_export_chunk'),result=r.sent.at(-1);
  assert.deepEqual(settings,{format:'JPG',constraint:{type:'WIDTH',value:6000},colorProfile:'SRGB'});
  assert.ok(chunks.length>1);
  assert.ok(chunks.every(m=>Buffer.from(m.data,'base64').length<=contract.EXPORT_CHUNK_BYTES));
  assert.deepEqual(Buffer.concat(chunks.map(m=>Buffer.from(m.data,'base64'))),bytes);
  assert.equal(result.error,undefined);assert.equal(result.result.results[0].asset.bytes,bytes.length);
  assert.ok(JSON.stringify(result).length<1500);
});

test('revocation unblocks a waiting export and prevents remaining chunks and mutations',async()=>{
  const r=runtime({ackExports:false}),frame=r.create('FRAME');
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
  const r=runtime();
  const source=r.create('RECTANGLE');
  source.exportAsync=async()=>Uint8Array.of(1,2,3,4);
  const {call,query,key}=receiptMessages(r,[
    {op:'create',type:'FRAME',props:{name:'Saved card'},deliverable:true},
    {op:'export',nodeId:source.id},
    {op:'inspect',nodeId:source.id},
  ]);
  await r.host.ui.onmessage({type:'init',requestId:randomUUID()});
  assert.equal(r.sent.at(-1).receiptLookup,1);
  await r.host.ui.onmessage(call);
  const result=r.sent.at(-1).result;
  assert.equal(result.results[1].asset.path,'/fixture/export.png');
  assert.equal(r.sent.find(m=>m.type==='canvas_export_chunk').data,'AQIDBA==');
  assert.equal(r.storage.get(key).state,'done');
  await r.host.ui.onmessage({type:'revoke_request',chatId:query.chatId,requestId:query.requestId,revokeId:'revoked'});
  let reads=[];
  r.setStorageRead(async key=>{reads.push(key);return r.storage.get(key);});
  const stored=JSON.stringify([...r.storage]);
  const creations=r.creations();
  // Extra fields must never execute operations, even if included in a lookup.
  await r.host.ui.onmessage({...query,expiresAt:1,operations:[{op:'create',type:'FRAME'}]});
  assert.deepEqual(JSON.parse(JSON.stringify(r.sent.at(-1))),{
    ...query,type:'canvas_receipt_result',state:'done',result:{
      fileKey:query.fileKey,pageId:query.pageId,completedOperations:3,
      deliverables:[{fileKey:query.fileKey,nodeId:result.results[0].id,name:'Saved card'}],
    },
  });
  assert.equal(r.creations(),creations);
  assert.equal(JSON.stringify([...r.storage]),stored);
  assert.deepEqual(reads,[key]);
});

test('missing, started, partial, evicted and mismatched receipts never produce completion',async()=>{
  const r=runtime();
  const {call,query,key}=receiptMessages(r,[{op:'create',type:'FRAME'},{op:'inspect',nodeId:'missing'}]);
  const unavailable=async(value=query)=>{
    await r.host.ui.onmessage(value);
    assert.equal(r.sent.at(-1).type,'canvas_receipt_result');
    assert.equal(r.sent.at(-1).state,'unavailable');
    assert.equal(r.sent.at(-1).result,undefined);
  };
  await unavailable();
  await r.host.ui.onmessage(call);
  assert.match(r.sent.at(-1).error,/已完成 1 项/);
  assert.equal(r.storage.get(key).state,'started');
  await unavailable();
  const completed={fileKey:query.fileKey,pageId:query.pageId,results:[{}],deliverables:[]};
  r.storage.set(key,{state:'partial',digest:query.digest,result:completed});
  await unavailable();
  r.storage.set(key,{state:'done',digest:'b'.repeat(64),result:completed});
  await unavailable();
  r.storage.set(key,{state:'done',digest:query.digest,result:{...completed,pageId:'9:0'}});
  await unavailable();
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
  const result=await executeOperations(r.host,binding,ops,()=>false);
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
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:n.id,start:0,end:3,text:'新字牌',fontName:missing,deliverable:true},
  ],()=>false),/字体不可用（Fixture Local CJK \/ Unavailable weight）/);
  assert.equal(n.characters,'原字牌');
  const before=r.creations();
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'create',type:'TEXT',props:{fontName:missing,characters:'新建文字'}},
  ],()=>false),/Unavailable weight/);
  assert.equal(r.creations(),before);
  const created=await executeOperations(r.host,binding,[
    {op:'create',type:'TEXT',as:'local',props:{fontName:regular.fontName,characters:'新建文字'}},
    {op:'inspect',nodeId:'@local',fields:['fontName','characters']},
  ],()=>false);
  assert.deepEqual(created.results[1].fontName,regular.fontName);
  assert.equal(created.results[1].characters,'新建文字');
  const edited=await executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:n.id,start:0,end:3,text:'星光主播',fontName:boldLink.fontName},
    {op:'text_ranges',nodeId:n.id},
  ],()=>false);
  assert.equal(edited.results[1].characters,'星光主播');
  assert.deepEqual(edited.results[1].segments[0].fontName,boldLink.fontName);
  r.setFontWait(async font=>{throw Error(font.family);});
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:n.id,text:'。'},
  ],()=>false),/Fixture Local CJK \/ Heavy/);
  assert.equal(n.characters,'星光主播');
});

test('replacements inherit the replaced style and a native font failure rolls back the insertion',async()=>{
  const r=runtime();
  const n=styledText(r,[['甲 ',regular],['报名',boldLink],[' 乙',regular]]);
  const result=await executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:n.id,start:2,end:4,text:'开放报名'},
    {op:'text_ranges',nodeId:n.id,start:2,end:6},
  ],()=>false);
  assert.equal(n.characters,'甲 开放报名 乙');
  assert.equal(result.results[1].segments[0].fontWeight,850);
  assert.deepEqual(result.results[1].segments[0].hyperlink,boldLink.hyperlink);
  n.setRangeFontName=()=>{throw Error('Native style assignment failed');};
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:n.id,start:2,end:6,text:'预约',fontName:regular.fontName},
  ],()=>false),/Native style assignment failed/);
  assert.equal(n.characters,'甲 开放报名 乙');
  assert.deepEqual(n.getStyledTextSegments(['hyperlink'],2,6)[0].hyperlink,boldLink.hyperlink);
});

test('a same-node user edit during font loading prevents a stale range write',async()=>{
  const r=runtime();
  const n=styledText(r,[['旧值',regular]]);
  const fontStarted=Promise.withResolvers();
  const release=Promise.withResolvers();
  r.setFontWait(()=>{fontStarted.resolve();return release.promise;});
  const pending=executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:n.id,start:0,end:2,text:'助手修改'},
  ],()=>false);
  await fontStarted.promise;
  n.characters='用户修改';
  release.resolve();
  await assert.rejects(pending,/目标文字已改变/);
  assert.equal(n.characters,'用户修改');
});

test('text ranges use safe UTF-16 boundaries and paginate long content',async()=>{
  const r=runtime();
  const text='字'.repeat(11999)+'👍全文';
  const n=styledText(r,[[text,regular]]);
  const first=(await executeOperations(r.host,binding,[{op:'text_ranges',nodeId:n.id}],()=>false)).results[0];
  assert.equal(first.end,11999);
  assert.equal(first.length,text.length);
  const second=(await executeOperations(r.host,binding,[{op:'text_ranges',nodeId:n.id,start:first.end}],()=>false)).results[0];
  assert.equal(second.characters,'👍全文');
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:n.id,start:12000,text:'字'},
  ],()=>false),/UTF-16/);
  assert.equal(n.characters,text);
});

test('a native linked instance is the only declared output after cloning its source',async()=>{
  const r=runtime();
  const source=r.host.createFrame();
  source.name='原稿';
  const originalLabel=styledText(r,[['原字牌',regular]]);
  source.appendChild(originalLabel);
  const first=await executeOperations(r.host,binding,[
    {op:'clone',nodeId:source.id,as:'copy'},
    {op:'component_from_node',nodeId:'@copy',as:'master'},
    {op:'instance',nodeId:'@master',as:'output',props:{name:'简化一阶'},deliverable:true},
    {op:'set',nodeId:'@output',props:{name:'成品一阶'},deliverable:true},
    {op:'main_component',nodeId:'@output'},
  ],()=>false);
  const instanceId=first.results[2].id;
  assert.deepEqual(first.deliverables,[{fileKey:'file-a',nodeId:instanceId,name:'成品一阶'}]);
  assert.deepEqual(first.results.at(-1),{nodeId:instanceId,mainComponentId:first.results[1].id});
  assert.equal(source.type,'FRAME');
  assert.equal(originalLabel.characters,'原字牌');
  const output=await r.host.getNodeByIdAsync(instanceId);
  const master=await r.host.getNodeByIdAsync(first.results[1].id);
  const override=addNativeRanges(output.children[0],r.host.mixed,[['原字牌',regular]]);
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:override.id,start:0,end:3,text:'星光主播',deliverable:source.id},
  ],()=>false),/祖先图层/);
  assert.equal(override.characters,'原字牌');
  const followup=await executeOperations(r.host,binding,[
    {op:'text_edit',nodeId:override.id,start:0,end:3,text:'星光主播',deliverable:instanceId},
    {op:'main_component',nodeId:instanceId},
  ],()=>false);
  assert.equal(override.characters,'星光主播');
  assert.equal(originalLabel.characters,'原字牌');
  assert.equal(master.children[0].characters,'原字牌');
  assert.deepEqual(followup.deliverables,first.deliverables);
  assert.deepEqual(followup.results.at(-1),first.results.at(-1));
  const removed=await executeOperations(r.host,binding,[
    {op:'set',nodeId:instanceId,props:{name:'临时件'},deliverable:true},
    {op:'remove',nodeId:instanceId},
  ],()=>false);
  assert.deepEqual(removed.deliverables,[]);
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'inspect',nodeId:source.id,deliverable:true},
  ],()=>false),/成功写入/);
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
  const result=await executeOperations(r.host,binding,[
    {op:'set',nodeId:n.id,width:220},
    {op:'inspect',nodeId:n.id,fields:['width','height','textAutoResize']},
    {op:'set',nodeId:n.id,width:320},
    {op:'inspect',nodeId:n.id,fields:['width','height','textAutoResize']},
  ],()=>false);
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
  const source=await executeOperations(r.host,binding,[read],()=>false);
  assert.deepEqual(source.results,[{nodeId:bitmap.id,fillIndex:1,image:{base64:Buffer.from('original').toString('base64')}}]);
  assert.deepEqual(source.deliverables,[]);
  assert.strictEqual(bitmap.fills,originalFills);
  const edit={op:'replace_image_fill',nodeId:bitmap.id,assetId:'registered',_imageBase64:'AQI=',deliverable:design.id};
  for (const [fillIndex,error] of [[undefined,/多个图片填充/],[0,/没有图片填充/],[-1,/没有图片填充/],[1.5,/没有图片填充/]]) {
    await assert.rejects(executeOperations(r.host,binding,[{...edit,fillIndex}],()=>false),error);
    assert.strictEqual(bitmap.fills,originalFills);
  }
  await assert.rejects(executeOperations(r.host,binding,[{...edit,fillIndex:1,deliverable:title.id}],()=>false),/祖先图层/);
  assert.strictEqual(bitmap.fills,originalFills);

  const { deliverables, results:[updated] }=await executeOperations(r.host,binding,[{...edit,fillIndex:1}],()=>false);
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
  await executeOperations(r.host,binding,[edit],()=>false);
  assert.deepEqual(bitmap.fills,[solid,{...crop,imageHash:'0102'}]);
});

test('canvas MCP advertises native operations without a caller-supplied receipt ID',()=>{
  const tool=canvasTools.find(tool=>tool.name==='figma_operations');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(),['description','operations']);
  assert.deepEqual(tool.inputSchema.required,['operations','description']);
  assert.equal(tool.annotations.idempotentHint,false);
  const props=tool.inputSchema.properties.operations.items.properties;
  for(const op of ['component_from_node','text_edit','text_ranges','export_image_fill','replace_image_fill'])assert.ok(props.op.enum.includes(op));
  assert.equal(props.as.type,'string');
  assert.equal(props.as.pattern,'^[A-Za-z0-9_-]{1,80}$');
  assert.match(props.as.description,/unique within this batch/);
  assert.match(props.as.description,/"@alias"/);
  assert.deepEqual(props.fillIndex,{type:'integer',minimum:0});
  assert.equal(props.start.type,'integer');
  assert.deepEqual(props.fontName.required,['family','style']);
  assert.deepEqual(props.deliverable.anyOf.map(option=>option.type),['boolean','string']);
});
test('foreign pages, native-object access and script input cannot cross structured boundary',async()=>{
  const r=runtime();await assert.rejects(executeOperations(r.host,binding,[{op:'set',nodeId:'other',props:{name:'changed'}}],()=>false),/不属于/);
  await assert.rejects(executeOperations(r.host,binding,[{op:'inspect',nodeId:'page',fields:['parent']}],()=>false),/允许范围/);
  await assert.rejects(executeOperations(r.host,binding,[{op:'run_figma_code',code:"globalThis.figma.getNodeById('other').name='changed'"}],()=>false),/不支持/);
  assert.equal(r.foreign.name,'untouched');
  r.setPage({id:'9:0',type:'PAGE'});await r.host.ui.onmessage(r.message([{op:'create',type:'FRAME'}]));assert.match(r.sent.at(-1).error,/页面已改变/);assert.equal(r.creations(),0);
});
test('a read-only canvas explains how to recover and requires a new write after access changes',async()=>{
  const limits={readOnly:true},r=runtime(limits);
  const write=r.message([{op:'create',type:'FRAME'}]);
  await r.host.ui.onmessage(write);
  assert.match(r.sent.at(-1).error,/编辑权限.*已完成 0 项/);
  limits.readOnly=false;
  await r.host.ui.onmessage(write);
  assert.equal(r.creations(),0);
  await r.host.ui.onmessage(r.message(write.operations));
  assert.equal(r.creations(),1);
});
test('revocation stops queued operations and mutations after awaited font loading',async()=>{
  const r=runtime();let release; r.setFontWait(()=>new Promise(resolve=>release=resolve));
  const first=r.host.ui.onmessage(r.message([{op:'create',type:'TEXT',props:{fontName:{family:'Inter',style:'Regular'},characters:'must not be set'}}]));
  for(let i=0;i<20&&!release;i++)await new Promise(res=>setTimeout(res,1));assert.ok(release);
  const queued=r.host.ui.onmessage(r.message([{op:'create',type:'FRAME'}]));
  await r.host.ui.onmessage({type:'revoke_request',chatId:'chat',requestId:'request',revokeId:'revocation'});
  const countAtAcknowledgement=r.creations();assert.equal(r.sent.at(-1).type,'request_revoked');release();await Promise.all([first,queued]);
  assert.equal(r.creations(),countAtAcknowledgement);assert.equal(r.host.currentPage.children.length,0);assert.equal(r.sent.filter(m=>m.type==='canvas_result'&&m.error).length,2);
});


test('a hung font releases the canvas queue and a late load cannot mutate the partial result',async()=>{
  const r=runtime({waitMs:15,totalMs:100});let release;r.setFontWait(()=>new Promise(resolve=>release=resolve));
  const first=r.host.ui.onmessage(r.message([{op:'create',type:'FRAME'},{op:'create',type:'TEXT',props:{fontName:{family:'Inter',style:'Regular'},characters:'late write forbidden'}}]));
  const read=r.host.ui.onmessage(r.message([{op:'inspect',nodeId:'page',children:true}]));await Promise.all([first,read]);
  const receipts=r.sent.filter(m=>m.type==='canvas_result');assert.match(receipts[0].error,/字体加载.*超时/);assert.equal(receipts[1].result.results[0].children.length,1);assert.equal(r.creations(),1);
  release();await new Promise(resolve=>setTimeout(resolve,0));assert.equal(r.creations(),1);assert.equal(r.host.currentPage.children[0].type,'FRAME');
});


test('a call that expires in the queue never starts a later canvas mutation',async()=>{
  const r=runtime({waitMs:25,totalMs:100});r.setFontWait(()=>new Promise(()=>{}));
  const first=r.host.ui.onmessage(r.message([{op:'create',type:'TEXT',props:{fontName:{family:'Inter',style:'Regular'},characters:'blocked'}}]));
  const queued=r.message([{op:'create',type:'FRAME'}]);queued.expiresAt=Date.now()+10;
  await Promise.all([first,r.host.ui.onmessage(queued)]);
  assert.equal(r.creations(),0);assert.match(r.sent.at(-1).error,/已过期/);
});


test('snapshot refuses a selection larger than its supported context instead of truncating it',async()=>{
  const r=runtime();r.host.currentPage.selection=Array.from({length:13},(_,i)=>({id:'n'+i}));
  await r.host.ui.onmessage({type:'snapshot',requestId:'capture'});
  const {type,requestId,error}=r.sent.at(-1);
  assert.equal(type,'error');
  assert.equal(requestId,'capture');
  assert.match(error,/消息未发送：最多可附带 12 个图层/);
});

test('a preview export failure reports that the message was not sent', async () => {
  const {host,sent,create}=runtime();
  const selected=create('FRAME');
  selected.exportAsync=async()=>{throw Error('Native export failure');};
  host.currentPage.selection=[selected];
  await host.ui.onmessage({type:'snapshot',requestId:'capture'});
  const {type,requestId,error}=sent.at(-1);
  assert.equal(type,'error');
  assert.equal(requestId,'capture');
  assert.equal(error,'无法预览所选图层，消息未发送。请调整选区后重试。');
});

test('send-time viewport reaches MCP with or without selected layers and rejects malformed bounds', async () => {
  const r = runtime();
  const viewport = r.host.viewport;
  await r.host.ui.onmessage({ type: 'snapshot', requestId: 'capture' });
  const body = { requestId: randomUUID(), prompt: 'design', selection: r.sent.at(-1).selection };
  const selection = validateTurn(body);
  assert.deepEqual(figmaContext(selection).viewport, viewport);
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

test('a selected page deep link produces an empty layer snapshot bound to that page', async () => {
  const r = runtime();
  const page = r.host.currentPage;
  page.selection = [page];
  let exports = 0;
  page.exportAsync = async () => { exports++; throw Error('Page preview needs scene node bounds'); };
  await r.host.ui.onmessage({ type: 'snapshot', requestId: 'capture' });
  const snapshot = r.sent.at(-1);
  assert.equal(snapshot.type, 'snapshot');
  assert.equal(snapshot.selection.fileKey, 'file-a');
  assert.equal(snapshot.selection.pageId, page.id);
  assert.equal(snapshot.selection.pageName, page.name);
  assert.equal(snapshot.selection.total, 0);
  assert.equal(snapshot.selection.nodes.length, 0);
  assert.equal(exports, 0);
});

test('snapshot keeps selected scene node metadata when bounds cannot produce a finite preview', async () => {
  const r = runtime();
  const unbounded = r.create('FRAME'), finite = r.create('TEXT');
  Object.assign(unbounded, { width: NaN, height: Infinity, x: NaN, y: 10 });
  let invalidExports = 0;
  unbounded.exportAsync = async () => { invalidExports++; throw Error('Invalid preview size'); };
  Object.assign(finite, { width: 1536, height: 512, characters: 'selected text' });
  let scale;
  finite.exportAsync = async options => { scale = options.constraint.value; return Uint8Array.of(1, 2); };
  r.host.currentPage.selection = [unbounded, finite];
  await r.host.ui.onmessage({ type: 'snapshot', requestId: 'capture' });
  const { type, selection } = r.sent.at(-1);
  const [first, second] = selection.nodes;
  assert.equal(type, 'snapshot');
  assert.equal(selection.total, 2);
  assert.equal(first.id, unbounded.id);
  assert.equal(first.width, undefined);
  assert.equal(first.height, undefined);
  assert.equal(first.x, undefined);
  assert.equal(first.y, 10);
  assert.equal(first.previewDataUrl, undefined);
  assert.equal(invalidExports, 0);
  assert.equal(second.text, 'selected text');
  assert.equal(second.previewDataUrl, 'data:image/png;base64,AQI=');
  assert.equal(scale, 0.5);
});

test('snapshot skips exports at zero budget and allocates remaining bytes in selection order', async () => {
  const { host, sent, create } = runtime();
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
  await host.ui.onmessage({ type: 'snapshot', requestId: 'full', previewBudget: 0 });
  assert.equal(exports, 0);
  const full = sent.at(-1).selection;
  assert.equal(full.total, 4);
  assert.equal(full.nodes[0].text, '标题');
  assert.deepEqual(structuredClone(full.viewport), host.viewport);
  assert.ok(full.nodes.every(node => !node.previewDataUrl));
  await host.ui.onmessage({ type: 'snapshot', requestId: 'partial', previewBudget: 4 });
  assert.equal(exports, 3);
  const partial = sent.at(-1).selection;
  assert.deepEqual(Array.from(partial.nodes, node => !!node.previewDataUrl), [true, false, true, false]);
});

test('send snapshots pin parallel turns to their own pages without changing focus', async () => {
  const r=runtime(), home=r.host.currentPage;
  let loads=0;
  home.loadAsync=async()=>{loads++;};
  const visible={...home,id:'9:0',children:[],selection:[]};
  const snapshot=async()=>{
    const chatId=randomUUID(),requestId=randomUUID();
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
  const first=await snapshot();
  r.setPage(visible);
  const second=await snapshot();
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
  const create=()=>executeOperations(r.host,binding,[{op:'create',type:'FRAME'}],()=>false,{boundPage:original});
  original.appendChild=()=>{throw Error('read-only');};
  await assert.rejects(create(),/只读/);
  assert.equal(visible.children.length,0);
  original.removed=true;
  await assert.rejects(create(),/页面已改变/);
  assert.equal(r.creations(),1);
});

test('parallel production verifies three editable posters and 174 keyed instances across a checkpoint',async()=>{
  const {trackDelivery,invalidateDelivery}=await import('../bridge/doubao-delivery.js');
  const r=runtime(),frames=r.host.currentPage;
  frames.loadAsync=async()=>{};
  const posters={...frames,id:'9:0',children:[]};
  const visible={...frames,id:'9:9',children:[]};
  const masters=['light','full'].map(name=>{
    const master=r.create('COMPONENT');
    master.name=name;
    master.appendChild(Object.assign(r.create('TEXT'),{characters:'sample'}));
    return master;
  });
  r.setPage(visible);
  const task=page=>{
    let chat={events:[]};
    const scope={...binding,pageId:page.id,chatId:randomUUID(),requestId:randomUUID()};
    const execute=ops=>executeOperations(r.host,scope,ops,()=>false,{boundPage:page});
    const delivery=args=>trackDelivery(chat,scope,args,{read:execute,active(){},save:plan=>chat.delivery=plan});
    const write=async ops=>{
      const callId=randomUUID(),requestId=scope.requestId;
      if(chat.delivery)invalidateDelivery(chat.delivery,ops);
      chat.events.push({kind:'canvas_started',requestId,data:{binding:{...scope},callId,writes:true}});
      const result=await execute(ops);
      chat.events.push({kind:'canvas_finished',requestId,data:{callId,state:'done',result}});
      return result;
    };
    return {delivery,write,restart:()=>{chat=JSON.parse(JSON.stringify(chat));scope.requestId=randomUUID();}};
  };
  const daily=task(posters),variants=task(frames);
  async function makePosters(){
    const items=['day1','day2','day3'].map(key=>({key,name:key,type:'FRAME',text:key}));
    await daily.delivery({action:'plan',items});
    const links=[];
    for(const item of items){
      const result=await daily.write([
        {op:'create',type:'FRAME',as:'poster',props:{name:item.key},deliverable:true},
        {op:'create',type:'TEXT',parentId:'@poster',props:{characters:item.key}},
      ]);
      links.push({key:item.key,nodeId:result.deliverables[0].nodeId});
    }
    assert.equal((await daily.delivery({action:'verify',links})).summary.verified,3);
    await daily.write([{op:'set',nodeId:posters.children[0].children[0].id,props:{characters:'user edit'}}]);
    assert.equal((await daily.delivery({action:'status'})).summary.review,3);
    posters.children[1].children[0].visible=false;
    posters.children[2].remove();
    const changed=await daily.delivery({action:'verify'});
    assert.deepEqual(changed.items.map(i=>i.state),['changed','changed','missing']);
  }
  async function makeVariants(){
    const items=Array.from({length:87},(_,i)=>masters.map(m=>({key:i+'-'+m.name,name:String(i),type:'INSTANCE'}))).flat();
    await variants.delivery({action:'plan',items});
    let count=0;
    while(count<items.length){
      const batch=items.slice(count,count+(count===0?4:34));
      const result=await variants.write(batch.map((item,i)=>({op:'instance',nodeId:masters[i%2].id,
        props:{name:item.name},deliverable:true})));
      const links=batch.map((item,i)=>({key:item.key,nodeId:result.deliverables[i].nodeId,mainComponentId:masters[i%2].id}));
      count+=batch.length;
      const check=await variants.delivery({action:'verify',links});
      assert.equal(check.summary.verified,count);
      if(count===4){
        variants.restart();
        const resumed=await variants.delivery({action:'verify'});
        assert.equal(resumed.summary.remaining,170);
        await assert.rejects(variants.delivery({action:'verify',links:[{...links[0],key:items[4].key}]}),/重复计入/);
        await assert.rejects(variants.delivery({action:'verify',links:[{...links[0],mainComponentId:masters[1].id}]}),/关联/);
      }
    }
    const final=await variants.delivery({action:'verify'});
    assert.deepEqual(final.summary,{total:174,verified:174,remaining:0,review:0});
    assert.equal(new Set(final.items.map(i=>i.nodeId)).size,174);
    assert.equal(frames.children.filter(n=>n.type==='INSTANCE').length,174);
  }
  await Promise.all([makePosters(),makeVariants()]);
  assert.equal(r.host.currentPage,visible);
  assert.equal(visible.children.length,0);
});

test('bitmap wrappers, hidden text, incorrect masters and incorrect layer names cannot verify',async()=>{
  const {trackDelivery}=await import('../bridge/doubao-delivery.js');
  const r=runtime(),chat={events:[]},frame=r.create('FRAME');
  frame.appendChild(Object.assign(r.create('RECTANGLE'),{fills:[{type:'IMAGE'}]}));
  const master=r.create('COMPONENT');
  master.appendChild(Object.assign(r.create('TEXT'),{characters:'real'}));
  const instance=master.createInstance();
  const call=args=>trackDelivery(chat,binding,args,{
    read:ops=>executeOperations(r.host,binding,ops,()=>false),active(){},save:plan=>chat.delivery=plan,
  });
  const items=[{key:'poster',name:frame.name,type:'FRAME'},{key:'sample',name:instance.name,type:'INSTANCE'}];
  await call({action:'plan',items});
  const links=[{key:'poster',nodeId:frame.id,existing:true},{key:'sample',nodeId:instance.id,existing:true,mainComponentId:master.id}];
  instance.getMainComponentAsync=async()=>null;
  assert.equal((await call({action:'verify',links})).summary.verified,0);
  instance.getMainComponentAsync=async()=>master;
  instance.name='different';
  assert.equal((await call({action:'verify'})).summary.verified,0);
  instance.name=items[1].name;
  assert.equal((await call({action:'verify'})).summary.verified,1);
});

test('invalid structured properties and queries are checked before any new node exists', async () => {
  for (const [bad, reason] of [
    [{op:'create', type:'TEXT', props:{character:'wrong key'}}, /characters/],
    [{op:'inspect', fields:['unsupported']}, /读取字段/],
    [{op:'inspect', children:true, offset:-1}, /offset/],
  ]) {
    const r=runtime();
    await assert.rejects(executeOperations(r.host,binding,[{op:'create',type:'FRAME'},bad],()=>false),reason);
    assert.equal(r.creations(),0);
  }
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
  const run=operations=>executeOperations(r.host,binding,operations,()=>false,{boundPage:page});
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

test('independent batches on one page retain results and can be revisited without activation', async()=>{
  const {trackDelivery,selectDelivery}=await import('../bridge/doubao-delivery.js');
  const page={fileKey:'test',pageId:'1:1'};
  let chat={events:[],seq:10};
  const tracked=(args,target=page)=>trackDelivery(chat,target,args,{
    active(){},
    save(plan){selectDelivery(chat,plan);chat.seq++;},
    read:async operations=>({...page,results:operations.map(op=>({
      id:op.nodeId,type:'FRAME',name:'First',signature:'sig',native:true,editableText:true,
    }))}),
  });
  const firstRequest={action:'plan',items:[{key:'a',type:'FRAME',name:'First'},{key:'b',type:'FRAME',name:'Next'}]};
  const first=await tracked(firstRequest);
  await tracked({action:'verify',links:[{key:'a',nodeId:'1:2',existing:true}]});
  const second=await tracked({action:'plan',items:[{key:'a',type:'FRAME',name:'Second'}]});
  assert.notEqual(first.batchId,second.batchId);
  chat=JSON.parse(JSON.stringify(chat));
  const before=structuredClone(chat);
  const saved=await tracked({action:'status',batchId:first.batchId},{fileKey:'other',pageId:'1:1'});
  assert.equal(saved.items[0].nodeId,'1:2');
  assert.deepEqual(saved.summary,{total:2,verified:1,review:0,remaining:1});
  assert.equal(saved.batches.length,2);
  assert.equal((await tracked(firstRequest)).batchId,first.batchId);
  await assert.rejects(tracked({action:'verify',batchId:first.batchId},{...page,pageId:'2:2'}),/原页面/);
  assert.deepEqual(chat,before);
  await tracked({action:'verify',batchId:first.batchId});
  assert.equal(chat.delivery.startSeq,first.batchId);
  assert.deepEqual((await tracked({action:'status',batchId:second.batchId})).items,second.items);
});

test('internal ownership lookup inspects only the requested layer ancestry on its bound page',async()=>{
  const r=runtime();
  const design=r.create('FRAME'),group=r.create('FRAME'),title=r.create('TEXT');
  design.appendChild(group);
  group.appendChild(title);
  const result=await executeOperations(r.host,binding,[
    {op:'inspect',nodeId:title.id,fields:['id'],ancestors:true},
    {op:'inspect',nodeId:title.id,fields:['id']},
  ],()=>false);
  assert.deepEqual(result.results[0].ancestorIds,[group.id,design.id]);
  assert.equal(result.results[1].ancestorIds,undefined);
  assert.equal(result.results[0].characters,undefined);
  await assert.rejects(executeOperations(r.host,binding,[
    {op:'inspect',nodeId:'other',fields:['id'],ancestors:true},
  ],()=>false),/不属于/);
});

test('listing work in a new chat returns an empty collection without changing the canvas',async()=>{
  const {trackDelivery}=await import('../bridge/doubao-delivery.js');
  const chat={events:[]};
  const call=args=>trackDelivery(chat,{fileKey:'sample',pageId:'0:1'},args,{read:assert.fail,save:assert.fail});
  assert.deepEqual(await call({action:'status'}),{batches:[],items:[],unlinked:[]});
  await assert.rejects(call({action:'status',batchId:3}),/尚未登记/);
  await assert.rejects(call({action:'verify'}),/尚未登记/);
  assert.deepEqual(chat,{events:[]});
});
