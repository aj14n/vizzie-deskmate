import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import ts from 'typescript';
import {randomUUID} from 'node:crypto';
import {executeOperations, withTimeout} from '../src/doubao-operations.ts';
import * as contract from '../bridge/doubao-operation-contract.js';

const code=ts.transpileModule(fs.readFileSync(new URL('../src/doubao-code.ts',import.meta.url),'utf8'),{
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS},
}).outputText;

export const binding={chatId:'chat',requestId:'request',fileKey:'file-a',pageId:'4:2',nodes:[]};

export function runtime(limits){
  const sent=[],storage=new Map();let page={id:'4:2',type:'PAGE',name:'test',children:[],selection:[],appendChild(n){if(n.parent?.children)n.parent.children=n.parent.children.filter(c=>c!==n);n.parent=this;this.children.push(n);}};
  const other={id:'9:0',type:'PAGE',children:[]};const foreign={id:'9:1',type:'RECTANGLE',name:'untouched',parent:other};
  const nodes = new Map();
  page.findAll = function(matches) {
    return this.children.flatMap(node => [...(matches(node) ? [node] : []), ...node.findAll(matches)]);
  };
  let creations=0,undoSteps=0,fontWait=async()=>{},storageRead=async key=>storage.get(key);
  function create(type){
    if(limits?.readOnly)throw Error('Document is read-only');
    const n={
      id:'4:'+(20 + ++creations),type,name:type,x:0,y:0,width:100,height:100,children:[],fills:[],
      fontName:{family:'Inter',style:'Regular'},fontSize:12,characters:'',resize(w,h){this.width=w;this.height=h;},
      appendChild:page.appendChild, findAll:page.findAll,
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
    for(const key of ['name','x','y','width','height','characters','fontName','fontSize','fills','opacity','rotation','visible'])n[key]=source[key];
    for(const child of source.children)n.appendChild(copy(child));
    return n;
  }
  const viewport = { center: { x: -100, y: 350 }, bounds: { x: -500, y: 50, width: 800, height: 600 }, zoom: 2 };
  const host={viewport,commitUndo(){undoSteps++;},fileKey:limits?.fileKey??'file-a',root:{id:'0:0',children:[page,other]},get currentPage(){return page;},mixed:Symbol('mixed'),showUI(){},on(){},ui:{postMessage:m=>{
    sent.push(m);
    if (m.type === 'canvas_export_chunk' && limits?.receive) {
      limits.receive(m).catch(error => ({error:error.message})).then(result =>
        host.ui.onmessage({type:'canvas_export_ack',key:m.key,digest:m.digest,...result}));
    }
  }},
    base64Encode:bytes=>Buffer.from(bytes).toString('base64'),
    base64Decode:text=>Buffer.from(text,'base64'),
    clientStorage:{keysAsync:async()=>[...storage.keys()],getAsync:async k=>storageRead(k),setAsync:async(k,v)=>storage.set(k,v),deleteAsync:async k=>storage.delete(k)},getNodeById:()=>foreign,getNodeByIdAsync:async id=>id==='other'?foreign:nodes.get(id),
    createFrame:()=>create('FRAME'),createRectangle:()=>create('RECTANGLE'),createText:()=>create('TEXT'),
    createImage:bytes=>({hash:Buffer.from(bytes).toString('hex'),getSizeAsync:async()=>({width:100,height:100})}),
    getImageByHash:hash=>({getBytesAsync:async()=>Buffer.from(hash)}),
    createComponentFromNode(source){const component=copy(source,'COMPONENT');source.remove();return component;},
    loadFontAsync:f=>fontWait(f),listAvailableFontsAsync:async()=>[{fontName:{family:'Inter',style:'Regular'}}]};
  const calls = [];
  let position = { x: 40, y: 120 };
  host.openExternal = url => calls.push(['external', url]);
  host.setCurrentPageAsync = async target => { page = target; calls.push(['page', target]); };
  Object.defineProperty(viewport,'scrollAndZoomIntoView',{value:nodes => calls.push(['zoom', ...nodes])});
  Object.assign(host.ui, {
    resize: (width, height) => calls.push(['resize', width, height]),
    getPosition: () => ({ windowSpace: position, canvasSpace: {
      x: viewport.bounds.x + position.x / viewport.zoom, y: viewport.bounds.y + position.y / viewport.zoom,
    } }),
    reposition(x, y) {
      calls.push(['reposition', x, y]);
      position = { x: (x - viewport.bounds.x) * viewport.zoom, y: (y - viewport.bounds.y) * viewport.zoom };
    },
  });
  Object.freeze(host);
  vm.runInNewContext(code,{figma:host,Date,Uint8Array,__html__:'',exports:{},require(name) {
    if (name === '../bridge/doubao-operation-contract.js') return contract;
    assert.equal(name,'./doubao-operations');
    return {withTimeout, executeOperations:(host,binding,ops,revoked,deadline,save) =>
      executeOperations(host,binding,ops,revoked,{...limits,...deadline},save)};
  },setTimeout,clearTimeout});
  const message=operations=>{const callId=randomUUID();return{type:'canvas_call',callId,expiresAt:Date.now()+45000,operationKey:'user/chat/request/'+callId,digest:callId,binding:{...binding},operations};};
  const run = (operations,options) => executeOperations(host,binding,operations,()=>false,options);
  async function send(message) {
    const count=sent.length;
    await host.ui.onmessage(message);
    assert.ok(sent.length>count,'expected a new host response');
    return structuredClone(sent.at(-1));
  }
  return{host,sent,calls,message,run,send,foreign,create,storage,setStorageRead:f=>storageRead=f,setPage:p=>page=p,setFontWait:f=>fontWait=f,creations:()=>creations,undoSteps:()=>undoSteps};
}
