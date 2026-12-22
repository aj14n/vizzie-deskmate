import type { SaveExport } from './doubao-export.js';
import { executeOperations } from './doubao-operations';
import { CANVAS_PROTOCOL, MAX_TEXT_LENGTH, MAX_INPUT_BYTES, EXPORT_CHUNK_BYTES } from '../bridge/doubao-operation-contract.js';
const DOUBAO_STORAGE = 'vizzie_doubao_connection_v1';
const RECENT = figma.fileKey && DOUBAO_STORAGE + '/recent/' + figma.fileKey;
const FAVORITES = 'vizzie_doubao_favorites_v1';
const PANEL_SIZE = { width: 400, height: 680 };
const STATUS_SIZE = { width: 200, height: 38 };
let minimized = false;
let expandedPosition: Vector | undefined;
figma.showUI(__html__, { themeColors: true, ...PANEL_SIZE });

function setPanelMinimized(next: boolean) {
  if (next === minimized) return;
  const { windowSpace, canvasSpace } = figma.ui.getPosition();
  const { bounds, zoom } = figma.viewport;
  if (next) {
    expandedPosition = windowSpace;
    figma.ui.resize(STATUS_SIZE.width, STATUS_SIZE.height);
    minimized = true;
    const inset = 12 / zoom;
    figma.ui.reposition(bounds.x + Math.max(inset, bounds.width - STATUS_SIZE.width / zoom - inset), bounds.y + inset);
  } else {
    figma.ui.resize(PANEL_SIZE.width, PANEL_SIZE.height);
    minimized = false;
    if (expandedPosition) {
      figma.ui.reposition(
        canvasSpace.x + (expandedPosition.x - windowSpace.x) / zoom,
        canvasSpace.y + (expandedPosition.y - windowSpace.y) / zoom,
      );
      expandedPosition = undefined;
    }
  }
}

async function selection(includePreview = false, previewBudget = MAX_INPUT_BYTES, detached = false) {
  const page = figma.currentPage;
  // A page deep link can expose a PageNode in selection at runtime.
  const selected = detached ? [] : (page.selection as readonly BaseNode[]).filter((node): node is SceneNode =>
    node.type !== 'PAGE' && node.type !== 'DOCUMENT');
  if (includePreview && selected.length > 12) {
    throw Error('消息未发送：最多可附带 12 个图层。请缩小选区后重试。');
  }
  const nodes = selected.slice(0, 12);
  return { fileName: figma.root?.name || '', fileKey: figma.fileKey || '', pageId: page.id, pageName: page.name,
    ...(includePreview && figma.viewport?.center && { viewport: {
      center: figma.viewport.center, bounds: figma.viewport.bounds, zoom: figma.viewport.zoom,
    } }),
    ...(detached && { detached: true }),
    total: selected.length,
    nodes: (await Promise.all(nodes.map(async (node, index) => {
      let preview: Uint8Array | undefined;
      const { width, height, x, y } = node;
      const finiteWidth = Number.isFinite(width), finiteHeight = Number.isFinite(height);
      const text = includePreview && (node.type === 'TEXT' || node.type === 'TEXT_PATH') ? node.characters : undefined;
      const snapshot = { id: node.id, name: node.name.slice(0, 300), type: node.type,
        width: finiteWidth ? width : undefined, height: finiteHeight ? height : undefined,
        x: Number.isFinite(x) ? x : undefined, y: Number.isFinite(y) ? y : undefined,
        ...(text !== undefined ? { text: text.slice(0, MAX_TEXT_LENGTH), textTruncated: text.length > MAX_TEXT_LENGTH } : {}) };
      if (includePreview && previewBudget > 0 && index < 3 && finiteWidth && finiteHeight && 'exportAsync' in node) {
        try {
          const bytes = await node.exportAsync({ format: 'PNG', constraint: { type: 'SCALE', value: Math.min(1, 768 / Math.max(width, height, 1)) } });
          if (bytes.length <= 4 * 1024 * 1024) preview = bytes;
        } catch {
          throw Error('无法预览所选图层，消息未发送。请调整选区后重试。');
        }
      }
      return { snapshot, preview };
    }))).map(({ snapshot, preview }) => {
      // Charge in selection order, regardless of which export finished first.
      if (!preview || preview.length > previewBudget) return snapshot;
      previewBudget -= preview.length;
      return { ...snapshot, previewDataUrl: 'data:image/png;base64,' + figma.base64Encode(preview) };
    }) };
}
async function changed() { figma.ui.postMessage({ type: 'selection', selection: await selection() }); }
figma.on('selectionchange', () => void changed());
figma.on('currentpagechange', () => void changed());
let canvasQueue: Promise<void> = Promise.resolve();
const revoked = new Set<string>();
// Only a send snapshot grants access after a page switch. Preview snapshots
// and other panels must never expand the scope of an existing turn.
const sentPages = new Map<string, { requestId: string; page: PageNode }>();
const canvasReceiptPrefix = 'vizzie-doubao-tool-v2/';
const isCallId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);

async function locateNode(node: BaseNode) {
  if (node.removed || node.type === 'DOCUMENT') throw Error('找不到这个图层或页面，可能已删除或无法访问。');
  let page: BaseNode | null = node;
  while (page && page.type !== 'PAGE') page = page.parent;
  if (!page || page.type !== 'PAGE') throw Error('找不到结果所在的页面。');
  await figma.setCurrentPageAsync(page).catch(() => { throw Error('无法打开结果所在的页面，请重试。'); });
  if (node.type !== 'PAGE') {
    if (node.removed) throw Error('这个图层已删除。');
    page.selection = [node as SceneNode];
    figma.viewport.scrollAndZoomIntoView([node as SceneNode]);
  }
}

// The paired bridge returns content hashes, so renamed assets still locate the same node.
// Keep a session index even if the host does not expose file keys or storage is full.
const placedImages = new Map<string, string>();
async function placeImage(message: any) {
  const { requestId, fileKey, chatId, assetId, action, bytes, name } = message;
  const reply = { type: 'placement-result', requestId };
  try {
    if (!isCallId(requestId) || !isCallId(chatId) || !/^[a-f0-9]{64}$/i.test(assetId)
        || fileKey !== (figma.fileKey || '')) throw Error('无法确认图片来源或目标文件，请重新打开插件。');
    const key = 'vizzie-image/' + fileKey + '/' + chatId + '/' + assetId;
    const previous = placedImages.get(key) || (fileKey ? await figma.clientStorage.getAsync(key) : null);
    const node = previous && await figma.getNodeByIdAsync(previous);
    const existing = !!node && !node.removed;
    if (action === 'lookup') {
      figma.ui.postMessage({ ...reply, existing });
      return;
    }
    if (action !== 'locate' && action !== 'place') throw Error('未知的图片操作。');
    if (existing) {
      await locateNode(node);
    } else if (action === 'locate') {
      figma.ui.postMessage({ ...reply, missing: true });
      return;
    } else {
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 8 * 1024 * 1024) {
        throw Error('无法读取图片，请重新下载后重试。');
      }
      const page = figma.currentPage;
      const image = figma.createImage(bytes);
      const size = await image.getSizeAsync();
      if (page !== figma.currentPage) throw Error('当前页面已切换，请重试。');
      const center = figma.viewport.center;
      const rectangle = figma.createRectangle();
      try {
        rectangle.name = String(name || '图片').slice(0, 160);
        rectangle.resize(size.width, size.height);
        rectangle.x = Math.round(center.x - size.width / 2);
        rectangle.y = Math.round(center.y - size.height / 2);
        rectangle.fills = [{ type: 'IMAGE', scaleMode: 'FIT', imageHash: image.hash }];
      } catch (error) {
        rectangle.remove();
        throw error;
      }
      // Index before navigation. A retry after a lost acknowledgement must not create another layer.
      placedImages.set(key, rectangle.id);
      if (fileKey) await figma.clientStorage.setAsync(key, rectangle.id).catch(() => {});
      await locateNode(rectangle);
    }
    figma.ui.postMessage({ ...reply, existing });
  } catch (error) {
    const detail = error instanceof Error ? error.message : '';
    figma.ui.postMessage({ ...reply, error: '无法放置或定位图片，请检查画布权限后重试。' + detail });
  }
}

async function lookupCanvasReceipt(message: any) {
  const {lookupId,operationKey,tenantId,chatId,requestId,callId,digest,fileKey,pageId}=message;
  if(![lookupId,chatId,requestId,callId].every(isCallId)||
    typeof tenantId!=='string'||!/^[a-z0-9_-]{1,160}$/i.test(tenantId)||
    operationKey!==`${tenantId}/${chatId}/${requestId}/${callId}`||
    typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest)||
    typeof fileKey!=='string'||!fileKey||fileKey.length>160||typeof pageId!=='string'||!pageId||pageId.length>120)return;
  const matchesTarget=()=>figma.fileKey===fileKey&&figma.currentPage.id===pageId;
  const response={type:'canvas_receipt_result',lookupId,operationKey,tenantId,chatId,requestId,callId,digest,fileKey,pageId};
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if(matchesTarget()) {
      const prior=await Promise.race([
        figma.clientStorage.getAsync(canvasReceiptPrefix+operationKey),
        new Promise<undefined>(resolve=>{timer=setTimeout(resolve,3000);}),
      ]);
      const stored=prior?.result;
      if(matchesTarget()&&prior?.state==='rejected'&&prior.digest===digest&&
        stored?.fileKey===fileKey&&stored.pageId===pageId&&Object.keys(stored).length===2){
        figma.ui.postMessage({...response,state:'rejected',notApplied:{fileKey,pageId}});
        return;
      }
      // Partial evidence may identify individual outputs, never the entire batch.
      if(matchesTarget()&&prior?.state==='partial'&&prior.digest===digest&&stored?.fileKey===fileKey&&stored.pageId===pageId&&
        Number.isSafeInteger(stored.completedOperations)&&stored.completedOperations>=0&&stored.completedOperations<100&&
        Array.isArray(stored.created)&&stored.created.length<=100&&Array.isArray(stored.deliverables)){
        const created=stored.created.filter((id:unknown)=>typeof id==='string' && /^\d+:\d+$/.test(id));
        const deliverables=stored.deliverables.slice(0,100).flatMap((item:any)=>
          item?.fileKey===fileKey&&typeof item.nodeId==='string'&&typeof item.name==='string'
            ? [{fileKey,nodeId:item.nodeId,name:item.name.slice(0,300)}] : []);
        figma.ui.postMessage({...response,state:'partial',result:{fileKey,pageId,
          completedOperations:stored.completedOperations,created,deliverables}});
        return;
      }
      if(matchesTarget()&&prior?.state==='done'&&prior.digest===digest&&stored?.fileKey===fileKey&&stored.pageId===pageId&&
        Array.isArray(stored.results)&&stored.results.length>=1&&stored.results.length<=100&&
        stored.results.every((item:unknown)=>item&&typeof item==='object'&&!Array.isArray(item))&&Array.isArray(stored.deliverables)) {
        const deliverables=stored.deliverables.slice(0,100).flatMap((item:{fileKey?:unknown;nodeId?:unknown;name?:unknown}|null)=>{
          if(item?.fileKey!==fileKey||typeof item.nodeId!=='string'||item.nodeId.length>160||
            !/^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(item.nodeId)||typeof item.name!=='string')return [];
          return [{fileKey,nodeId:item.nodeId,name:item.name.slice(0,300).replace(/[\x00-\x1f\x7f]/g,' ')}];
        });
        figma.ui.postMessage({...response,state:'done',result:{fileKey,pageId,completedOperations:stored.results.length,deliverables}});
        return;
      }
    }
  } catch { /* An unreadable receipt does not establish an outcome. */ }
  finally { clearTimeout(timer); }
  figma.ui.postMessage({...response,state:'unavailable'});
}

const exportAcks = new Map<string, { scope: string; digest: string; finish: (ack: any) => void }>();

// Only the executor can issue this proof. Arbitrary host errors and a previous
// attempt with the same key cannot assert that nothing was written.
class RejectedCanvasWrite extends Error {}

async function runCanvas(message: any) {
  const binding=message.binding;
  if(!binding||typeof message.operationKey!=='string'||!message.operationKey.endsWith('/'+binding.chatId+'/'+binding.requestId+'/'+message.callId))throw Error('画布调用绑定无效。');
  const scope=binding.chatId+'/'+binding.requestId;
  const sent = sentPages.get(binding.chatId);
  const boundPage = message.pinned && sent?.requestId === binding.requestId ? sent?.page : undefined;
  const checkPage=()=>{
    if(message.pinned&&(!boundPage||boundPage.removed||boundPage.id!==binding.pageId||figma.fileKey!==binding.fileKey)){
      throw Error('原页面绑定已失效，未执行本批操作。请在原页面重新发送。');
    }
  };
  const expiresAt=message.expiresAt;
  if(!Number.isSafeInteger(expiresAt)||expiresAt>Date.now()+60000)throw Error('画布截止时间无效，请更新连接程序和插件。');
  const active=()=>{if(revoked.has(scope))throw Error('本轮画布调用已撤销。');if(Date.now()>=expiresAt)throw Error('画布调用已过期，未执行剩余操作。请先回读目标。');};
  async function storage<T>(promise:Promise<T>,finalizing=false):Promise<T>{
    let timer:ReturnType<typeof setTimeout>;
    try{
      const wait=finalizing ? 3000 : Math.max(1,Math.min(10000,expiresAt-Date.now()));
      return await Promise.race([promise,new Promise<never>((_,reject)=>{
        timer=setTimeout(()=>reject(Error('画布回执存储超时，请先回读目标。')),wait);
      })]);
    }finally{clearTimeout(timer!);}
  }
  // Journal the outcome even when the task expired or was revoked in the queue.
  // Only a fresh key with an unambiguous prior lookup can record a refusal.
  const key=canvasReceiptPrefix+message.operationKey;
  const prior=await storage(figma.clientStorage.getAsync(key));
  if(prior){
    active();
    checkPage();
    if(prior.digest!==message.digest)throw Error('画布调用标识冲突。');
    if(prior.state==='done')return prior.result;
    throw Error('此操作已经开始过，请先回读目标，不能重复执行。');
  }
  await storage(figma.clientStorage.setAsync(key,{state:'started',digest:message.digest}));
  const journal=await storage(figma.clientStorage.getAsync('vizzie-doubao-tool-journal'))||[];
  journal.push(key);
  while(journal.length>128){const old=journal.shift();if(old!==key)await storage(figma.clientStorage.deleteAsync(old));}
  await storage(figma.clientStorage.setAsync('vizzie-doubao-tool-journal',journal));
  // Cancellation stops execution. It cannot undo a completed write or suppress
  // its evidence. A storage failure still permits the live result to be sent.
  async function record(state:'done'|'partial'|'rejected',result:unknown){
    try { await storage(figma.clientStorage.setAsync(key,{state,digest:message.digest,result}),true); }
    catch { /* The started entry still prevents a second execution. */ }
  }
  const sendExport:SaveExport=async(file,index)=>{
    let asset: Record<string, unknown> | undefined;
    for(let offset=0;offset<file.bytes.length;offset+=EXPORT_CHUNK_BYTES){
      active();
      const key=message.operationKey+'/'+index+'/'+offset;
      const data=figma.base64Encode(file.bytes.subarray(offset,offset+EXPORT_CHUNK_BYTES));
      const ack:any=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>finish({error:'导出文件传输超时，请重新导出。'}),Math.max(1,Math.min(10000,expiresAt-Date.now())));
        const finish=(value:any)=>{clearTimeout(timer);exportAcks.delete(key);value.error?reject(Error(value.error)):resolve(value);};
        exportAcks.set(key,{scope,digest:message.digest,finish});
        figma.ui.postMessage({type:'canvas_export_chunk',key,operationKey:message.operationKey,digest:message.digest,
          chatId:binding.chatId,requestId:binding.requestId,callId:message.callId,index,offset,total:file.bytes.length,
          nodeId:file.nodeId,format:file.format,data});
      });
      active();
      if(ack.asset)asset=ack.asset;
    }
    if(!asset)throw Error('未收到导出文件回执。');
    return asset;
  };
  let attemptedWrite=false, result;
  try{
    active();
    checkPage();
    result=await executeOperations(figma,binding,message.operations,()=>revoked.has(scope),{
      expiresAt,boundPage,beforeWrite:()=>{attemptedWrite=true;},
    },sendExport);
  }catch(error){
    if(!attemptedWrite){
      await record('rejected',{fileKey:binding.fileKey,pageId:binding.pageId});
      throw new RejectedCanvasWrite(error instanceof Error?error.message:String(error));
    }
    if(error&&typeof error==='object'&&'partial' in error)await record('partial',error.partial);
    throw error;
  }
  const json=JSON.stringify(result);
  const receipt=json.length<8192?result:{fileKey:result.fileKey,pageId:result.pageId,deliverables:result.deliverables,requiresReadback:true,results:result.results.map(item=>({id:item.id,nodeId:item.nodeId,type:item.type,name:item.name}))};
  await record('done',receipt);
  if(json.length>6*1024*1024)throw Error('结果超过大小限制，请回读精简结果。');
  return result;
}
figma.ui.onmessage = async (message: any) => {
  try {
    if (message.type === 'canvas_export_ack') {
      const pending=exportAcks.get(message.key);
      if(pending&&pending.digest===message.digest)pending.finish(message);
    } else if (message.type === 'release-page' || message.type === 'revoke_request') {
      if (sentPages.get(message.chatId)?.requestId === message.requestId) sentPages.delete(message.chatId);
      if (message.type === 'release-page') return;
      revoked.add(message.chatId+'/'+message.requestId);
      for(const pending of exportAcks.values())if(pending.scope===message.chatId+'/'+message.requestId)pending.finish({error:'导出请求已撤销。'});
      figma.ui.postMessage({type:'request_revoked',revokeId:message.revokeId,chatId:message.chatId,requestId:message.requestId});
    } else if (message.type === 'canvas_receipt_lookup') {
      await lookupCanvasReceipt(message);
    } else if (message.type === 'init') {
      const config = await figma.clientStorage.getAsync(DOUBAO_STORAGE);
      if (config?.token && RECENT) {
        // The connector validates that the id belongs to the current account.
        config.chatId = await figma.clientStorage.getAsync(RECENT).catch(() => '') || '';
      }
      figma.ui.postMessage({ type: 'init', requestId: message.requestId, protocol:CANVAS_PROTOCOL,pagedReads:1,receiptLookup:1,config: config || {}, favorites: await figma.clientStorage.getAsync(FAVORITES).catch(() => []) || [], selection: await selection() });
    } else if (message.type === 'save-favorites') {
      if (!Array.isArray(message.names) || !message.names.every((name: unknown) => typeof name === 'string')) return;
      await figma.clientStorage.setAsync(FAVORITES, message.names);
    } else if (message.type === 'save-config') {
      const token = String(message.token || '').trim();
      if (token && !/^[a-f0-9]{64}$/.test(token)) throw Error('本机连接授权无效。');
      const setup = message.setup;
      if (setup && (token || !/^[a-f0-9]{64}$/.test(setup.verifier) || !Number.isSafeInteger(setup.expiresAt))) {
        throw Error('准备请求无效。');
      }
      const chatId = String(message.chatId || '');
      await figma.clientStorage.setAsync(DOUBAO_STORAGE, { token, ...(RECENT ? {} : { chatId }), ...(setup ? { setup } : {}) });
      if (RECENT && token && chatId) await figma.clientStorage.setAsync(RECENT, chatId).catch(() => {});
      figma.ui.postMessage({ type: 'config-saved' });
    } else if (message.type === 'close-plugin') {
      figma.closePlugin();
      return;
    } else if (message.type === 'snapshot') {
      const page = figma.currentPage;
      const captured = await selection(true, message.previewBudget, message.detached === true);
      if (isCallId(message.chatId) && isCallId(message.requestId)) {
        sentPages.set(message.chatId, { requestId: message.requestId, page });
      }
      figma.ui.postMessage({ type: 'snapshot', requestId: message.requestId, selection: captured });
    } else if (message.type === 'set-panel-minimized' && typeof message.minimized === 'boolean') {
      try {
        setPanelMinimized(message.minimized);
        figma.ui.postMessage({ type: 'panel-state', minimized });
      } catch {
        figma.ui.postMessage({ type: 'panel-state', minimized, error: '无法调整插件窗口，请重试。' });
      }
    } else if (message.type === 'open-node') {
      if (message.fileKey !== figma.fileKey) {
        if (typeof message.fileKey !== 'string' || !/^[\w-]{1,160}$/.test(message.fileKey)
          || typeof message.nodeId !== 'string' || !/^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(message.nodeId)) throw Error('找不到原文件中的图层。');
        figma.openExternal('https://www.figma.com/design/' + message.fileKey + '?node-id=' + encodeURIComponent(message.nodeId));
        return;
      }
      const node = await figma.getNodeByIdAsync(String(message.nodeId || '')).catch(() => null);
      if (!node || node.removed || node.type === 'DOCUMENT') throw Error('找不到这个图层或页面，可能已删除或无法访问。');
      await locateNode(node);
    } else if (message.type === 'place-image') {
      if (message.action === 'lookup') await placeImage(message);
      else {
        canvasQueue = canvasQueue.then(() => placeImage(message));
        await canvasQueue;
      }
    } else if (message.type === 'canvas_call') {
      canvasQueue = canvasQueue.then(async () => {
        try { const result = await runCanvas(message); figma.ui.postMessage({ type: 'canvas_result', operationKey:message.operationKey,digest:message.digest,chatId:message.binding.chatId,callId: message.callId, requestId: message.binding.requestId, result }); }
        catch (error) { figma.ui.postMessage({ type: 'canvas_result',operationKey:message.operationKey,digest:message.digest,chatId:message.binding?.chatId, callId: message.callId, requestId: message.binding?.requestId,
          ...(error && typeof error==='object' && 'partial' in error ? {partial:error.partial} : {}),
          ...(error instanceof RejectedCanvasWrite ? {notApplied:{fileKey:message.binding.fileKey,pageId:message.binding.pageId}} : {}),
          error: error instanceof Error ? error.message : String(error) }); }
      });
      await canvasQueue;
    }
  } catch (error) {
    figma.ui.postMessage({ type: 'error', requestId: message.requestId, error: error instanceof Error ? error.message : String(error) });
  }
};

export {};
