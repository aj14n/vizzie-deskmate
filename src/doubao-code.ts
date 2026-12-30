import type { SaveExport } from './doubao-export.js';
import { executeOperations, withTimeout, type CanvasTarget } from './doubao-operations';
import {
  CANVAS_PROTOCOL, MAX_SELECTION, solidShapeState, selectionTextLimit, MAX_INPUT_BYTES, MAX_ASSET_BYTES, EXPORT_CHUNK_BYTES,
  validNodeId, modifiesCanvas, receiptEvidence, receiptPlacements, receiptProofs,
} from '../bridge/doubao-operation-contract.js';
const NEW_CHAT_MODEL = 'vizzie_new_chat_model';
const RECENT_CHAT = 'vizzie_recent_chat';
const DOUBAO_STORAGE = 'vizzie_doubao_connection_v1';
const FAVORITES = 'vizzie_doubao_favorites_v1';
const INHERITED_FAVORITES = FAVORITES + '/inherited';
const FAVORITE_ENTRY = FAVORITES + '/choice/';

// Two files can have different snapshots of the same user preferences. Only
// write identities changed by this panel. Keep the old list as a read-only
// baseline and retain explicit removals across delayed legacy migrations.
let panelFavorites = new Set<string>();
let favoriteWrites = Promise.resolve();

async function inheritedFavorites() {
  const legacy = await figma.clientStorage.getAsync(INHERITED_FAVORITES) ?? await figma.clientStorage.getAsync(FAVORITES);
  return new Set<string>(Array.isArray(legacy) ? legacy.filter(name => typeof name === 'string') : []);
}

async function readFavorites() {
  await favoriteWrites;
  const [names, keys] = await Promise.all([inheritedFavorites(), figma.clientStorage.keysAsync()]);
  const entries = keys.filter(key => key.startsWith(FAVORITE_ENTRY));
  const values = await Promise.all(entries.map(key => figma.clientStorage.getAsync(key)));
  entries.forEach((key, index) => {
    const name = key.slice(FAVORITE_ENTRY.length);
    if (values[index] === true) names.add(name);
    if (values[index] === false) names.delete(name);
  });
  panelFavorites = names;
  return [...names];
}

function saveFavorites(names: string[], migrating: boolean) {
  const next = new Set(names);
  const write = favoriteWrites.then(async () => {
    const added = names.filter(name => !panelFavorites.has(name));
    const removed = [...panelFavorites].filter(name => !next.has(name));
    if (migrating) {
      // An automatic transfer can finish after another window has explicitly
      // removed the same skill. Never touch a user's choice during migration.
      const inherited = await inheritedFavorites();
      if (removed.length && removed.every(name => inherited.has(name))) {
        for (const name of removed) inherited.delete(name);
        for (const name of added) inherited.add(name);
        await figma.clientStorage.setAsync(INHERITED_FAVORITES, [...inherited]);
      }
    } else {
      await Promise.all([...added, ...removed].map(name =>
        figma.clientStorage.setAsync(FAVORITE_ENTRY + name, next.has(name))));
    }
    panelFavorites = next;
  });
  favoriteWrites = write.catch(() => {});
  return write;
}

async function readPairing() {
  const current = await figma.clientStorage.getAsync(DOUBAO_STORAGE);
  return {
    token: current?.token || '',
    wasConnected: !!(current?.wasConnected || current?.token || current?.chatId),
    ...(current?.setup && {setup:current.setup}),
    // A legacy chat ID is evidence for old favorites only.
    ...(current?.chatId && {chatId:current.chatId}),
  };
}

async function savePairing(message:any) {
  const previous = await readPairing();
  const setup = message.setup;
  const token = String(message.token || previous.token || '').trim();
  if (token && !/^[a-f0-9]{64}$/.test(token)) throw Error('本机连接授权无效。');
  const mode = setup?.mode ?? 'setup';
  if (setup && (!/^[a-f0-9]{64}$/.test(setup.verifier) || !Number.isSafeInteger(setup.expiresAt) ||
      !['setup','authorize','repair'].includes(mode))) throw Error('准备请求无效。');
  const next = { token, wasConnected:!!(previous.wasConnected || message.wasConnected || token),
    ...(setup && { setup: {
      verifier:setup.verifier, expiresAt:setup.expiresAt, mode, copied:setup.copied === true,
      ...(setup.commandOnly === true && { commandOnly:true }),
      ...(mode === 'setup' && setup.upgrade === true && { upgrade:true }),
    } }) };
  await figma.clientStorage.setAsync(DOUBAO_STORAGE,next);
}
const PANEL_SIZE = { width: 400, height: 680 };
const STATUS_SIZE = { width: 200, height: 38 };
let expandedPosition: Vector | undefined;
figma.showUI(__html__, { themeColors: true, ...PANEL_SIZE });

function setPanelMinimized(next: boolean) {
  if (next === !!expandedPosition) return;
  const { windowSpace, canvasSpace } = figma.ui.getPosition();
  const { bounds, zoom } = figma.viewport;
  const {width,height} = next ? STATUS_SIZE : PANEL_SIZE;
  figma.ui.resize(width,height);
  const restore = expandedPosition;
  expandedPosition = next ? windowSpace : undefined;
  if (restore) {
    figma.ui.reposition(
      canvasSpace.x + (restore.x - windowSpace.x) / zoom,
      canvasSpace.y + (restore.y - windowSpace.y) / zoom,
    );
  } else {
    const inset = 12 / zoom;
    figma.ui.reposition(bounds.x + Math.max(inset, bounds.width - width / zoom - inset), bounds.y + inset);
  }
}

async function selection(turn?: SentPage, previewBudget = MAX_INPUT_BYTES, detached = false) {
  const page = figma.currentPage;
  // A page deep link can expose a PageNode in selection at runtime.
  const selected = detached ? [] : (page.selection as readonly BaseNode[]).filter((node): node is SceneNode =>
    node.type !== 'PAGE' && node.type !== 'DOCUMENT');
  if (turn && selected.length > MAX_SELECTION) {
    throw Error('消息未发送：最多可附带 ' + MAX_SELECTION + ' 个图层。请缩小选区后重试。');
  }
  const nodes = turn ? selected : selected.slice(0, MAX_SELECTION);
  const shape = turn && nodes.length === 1 ? solidShapeState(nodes[0]) : undefined;
  const textLimit = selectionTextLimit(nodes.length);
  const captured = { fileName: figma.root?.name || '', fileKey: figma.fileKey || '', pageId: page.id, pageName: page.name,
    ...(turn && figma.viewport?.center && { viewport: {
      center: figma.viewport.center, bounds: figma.viewport.bounds, zoom: figma.viewport.zoom,
    } }),
    ...(detached && { detached: true }),
    total: selected.length,
    nodes: (await Promise.all(nodes.map(async (node, index) => {
      let preview: Uint8Array | undefined;
      const { width, height, x, y } = node;
      const finiteWidth = Number.isFinite(width), finiteHeight = Number.isFinite(height);
      const text = turn && (node.type === 'TEXT' || node.type === 'TEXT_PATH') ? node.characters : undefined;
      const snapshot = { id: node.id, name: node.name.slice(0, 300), type: node.type,
        width: finiteWidth ? width : undefined, height: finiteHeight ? height : undefined,
        x: Number.isFinite(x) ? x : undefined, y: Number.isFinite(y) ? y : undefined,
        ...(text !== undefined ? { text: text.slice(0, textLimit), textTruncated: text.length > textLimit } : {}) };
      if (turn && previewBudget > 0 && index < 3 && finiteWidth && finiteHeight && 'exportAsync' in node) {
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
  if (turn) turn.target = {page, shape, nodes:new Map(captured.nodes.map(({id},i) => [id,nodes[i]]))};
  return captured;
}
// Figma always emits selectionchange on a page change.
figma.on('selectionchange', async () => figma.ui.postMessage({ type:'selection', selection:await selection() }));
let canvasQueue: Promise<void> = Promise.resolve();
const revoked = new Set<string>();
// Only a send snapshot grants access after a page switch. Preview snapshots
// and other panels must never expand the scope of an existing turn.
type SentPage = { requestId: string; target?: CanvasTarget };
const sentPages = new Map<string, SentPage>();
// Different drafts can finish preview export and chat lookup in either order.
const pageSlot = (chatId: string, requestId: string) => chatId === '' ? 'draft/' + requestId : chatId;
const canvasReceiptPrefix = 'vizzie-doubao-tool-v2/';
const isCallId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);

async function locateNode(node: BaseNode | null) {
  if (!node || node.removed || node.type === 'DOCUMENT') throw Error('找不到这个图层或页面，可能已删除或无法访问。');
  let page: BaseNode | null = node;
  while (page && page.type !== 'PAGE') page = page.parent;
  if (!page || page.type !== 'PAGE') throw Error('找不到结果所在的页面。');
  await figma.setCurrentPageAsync(page).catch(() => { throw Error('无法打开结果所在的页面，请重试。'); });
  if (node.type !== 'PAGE') {
    if (node.removed) throw Error('这个图层已删除。');
    page.selection = [node];
    figma.viewport.scrollAndZoomIntoView([node]);
  }
}

// The paired bridge returns content hashes, so renamed assets still locate the same node.
// Keep a session index even if the host does not expose file keys or storage is full.
const placedImages = new Map<string, string>();
const placementKey = (fileKey:string, chatId:string, assetId:string) =>
  'vizzie-image/' + fileKey + '/' + chatId + '/' + assetId;
async function rememberPlacement(fileKey:string, chatId:string, assetId:string, nodeId:string) {
  const key = placementKey(fileKey, chatId, assetId);
  placedImages.set(key, nodeId);
  if (fileKey) await figma.clientStorage.setAsync(key, nodeId).catch(() => {});
}
async function placeImage(message: any) {
  const { requestId, fileKey, chatId, assetId, action, bytes, name } = message;
  const reply = { type: 'placement-result', requestId };
  try {
    if (!isCallId(requestId) || !isCallId(chatId) || !/^[a-f0-9]{64}$/i.test(assetId)
        || fileKey !== (figma.fileKey || '')) throw Error('无法确认图片来源或目标文件，请重新打开插件。');
    const key = placementKey(fileKey,chatId,assetId);
    const previous = placedImages.get(key) || (fileKey ? await figma.clientStorage.getAsync(key) : null);
    const node = previous && await figma.getNodeByIdAsync(previous);
    const existing = !!node && !node.removed;
    if (action === 'lookup') return figma.ui.postMessage({ ...reply, existing });
    if (action !== 'locate' && action !== 'place') throw Error('未知的图片操作。');
    if (existing) {
      await locateNode(node);
    } else if (action === 'locate') {
      return figma.ui.postMessage({ ...reply, missing: true });
    } else {
      if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_ASSET_BYTES) {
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
      figma.commitUndo?.();
      // Index before navigation. A retry after a lost acknowledgement must not create another layer.
      await rememberPlacement(fileKey,chatId,assetId,rectangle.id);
      await locateNode(rectangle);
    }
    figma.ui.postMessage({ ...reply, existing });
  } catch (error) {
    const detail = error instanceof Error ? error.message : '';
    figma.ui.postMessage({ ...reply, error: '无法放置或定位图片，请检查画布权限后重试。' + detail });
  }
}

const storage = <T>(work:Promise<T>, ms = 3000) => withTimeout(work,ms,'画布回执存储超时，请先回读目标。');

async function lookupCanvasReceipt(message: any) {
  const {lookupId,operationKey,tenantId,chatId,requestId,callId,digest,fileKey,pageId}=message;
  if(![lookupId,chatId,requestId,callId].every(isCallId)||
    typeof tenantId!=='string'||!/^[a-z0-9_-]{1,160}$/i.test(tenantId)||
    operationKey!==`${tenantId}/${chatId}/${requestId}/${callId}`||
    typeof digest!=='string'||!/^[a-f0-9]{64}$/.test(digest)||
    typeof fileKey!=='string'||!fileKey||fileKey.length>160||typeof pageId!=='string'||!pageId||pageId.length>120)return;
  const matchesTarget=()=>figma.fileKey===fileKey&&figma.currentPage.id===pageId;
  const response={type:'canvas_receipt_result',lookupId,operationKey,tenantId,chatId,requestId,callId,digest,fileKey,pageId};
  async function lookup() {
    if (!matchesTarget()) return;
    const prior = await storage(figma.clientStorage.getAsync(canvasReceiptPrefix + operationKey));
    const stored = prior?.result;
    if (!matchesTarget() || prior?.digest !== digest || stored?.fileKey !== fileKey || stored.pageId !== pageId) return;
    const {state} = prior;
    if (state === 'rejected' && Object.keys(stored).length === 2) return {state,notApplied:{fileKey,pageId}};
    const items = stored.results;
    if (state === 'done' && (!Array.isArray(items) ||
        items.some(item => !item || typeof item !== 'object' || Array.isArray(item)))) return;
    const result = state === 'done'
      ? receiptEvidence({ ...stored, completedOperations:items.length }, response, state)
      : receiptEvidence(stored, response, state, 100);
    if (!result) return;
    if (state === 'done' && message.lookupIds === true) {
      Object.assign(result, {nodeIds:items.map(({id}:any) => validNodeId(id) ? id : null)});
    }
    return {state,result};
  }
  // An unreadable receipt does not establish an outcome.
  const receipt = await lookup().catch(() => undefined);
  figma.ui.postMessage({ ...response, ...(receipt ?? {state:'unavailable'}) });
}

const exportAcks = new Map<string, { scope: string; digest: string; finish: (ack: any) => void }>();

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

async function runCanvas(message: any) {
  const binding=message.binding;
  if(!binding||typeof message.operationKey!=='string'||!message.operationKey.endsWith('/'+binding.chatId+'/'+binding.requestId+'/'+message.callId))throw Error('画布调用绑定无效。');
  const scope=binding.chatId+'/'+binding.requestId;
  const sent = sentPages.get(binding.chatId);
  const target = message.pinned && sent?.requestId === binding.requestId ? sent?.target : undefined;
  const checkPage=()=>{
    if (message.pinned && (!target || target.page.removed || target.page.id !== binding.pageId ||
        figma.fileKey !== binding.fileKey || target.nodes.size !== binding.nodes?.length ||
        [...target.nodes.keys()].some((id, i) => binding.nodes[i].id !== id))) {
      throw Error('原页面绑定已失效，未执行本批操作。请在原页面重新发送。');
    }
  };
  const expiresAt=message.expiresAt;
  if(!Number.isSafeInteger(expiresAt)||expiresAt>Date.now()+60000)throw Error('画布截止时间无效，请更新连接程序和插件。');
  const active=()=>{if(revoked.has(scope))throw Error('本轮画布调用已撤销。');if(Date.now()>=expiresAt)throw Error('画布调用已过期，未执行剩余操作。请先回读目标。');};
  const remaining = () => Math.min(10000,expiresAt-Date.now());
  // The bridge reuses reads in the live turn. Only mutations need durable
  // evidence. An inspection must never evict an unresolved write.
  const writes = message.operations.some(modifiesCanvas);
  const key = canvasReceiptPrefix + message.operationKey;
  if (writes) {
    const reserve = <T>(work:Promise<T>) => storage(work,remaining());
    const prior = await reserve(figma.clientStorage.getAsync(key));
    if (prior) {
      active();
      checkPage();
      if (prior.digest !== message.digest) throw Error('画布调用标识冲突。');
      if (prior.state === 'done') return {result:prior.result};
      throw Error('此操作已经开始过，请先回读目标，不能重复执行。');
    }
    await reserve(figma.clientStorage.setAsync(key, { state:'started', digest:message.digest }));
    const journal = await reserve(figma.clientStorage.getAsync('vizzie-doubao-tool-journal')) || [];
    journal.push(key);
    while (journal.length > 128) {
      const old = journal.shift();
      if (old !== key) await reserve(figma.clientStorage.deleteAsync(old));
    }
    await reserve(figma.clientStorage.setAsync('vizzie-doubao-tool-journal', journal));
  }
  // Cancellation stops execution. It cannot undo a completed write or suppress
  // its evidence. A storage failure still permits the live result to be sent.
  async function record(state:'done'|'partial'|'rejected',result:unknown){
    const {placements = []} = receiptPlacements(result,message.operations.length);
    const indices = placements.map(({assetId, nodeId, outputId}) =>
      rememberPlacement(binding.fileKey,binding.chatId,assetId,outputId || nodeId));
    try {
      await storage(Promise.all([figma.clientStorage.setAsync(key,{state,digest:message.digest,result}), ...indices]));
    }
    catch { /* The started entry still prevents a second execution. */ }
  }
  const sendExport:SaveExport=async(file,index)=>{
    let asset: Record<string, unknown> | undefined;
    for(let offset=0;offset<file.bytes.length;offset+=EXPORT_CHUNK_BYTES){
      active();
      const key=message.operationKey+'/'+index+'/'+offset;
      const data=figma.base64Encode(file.bytes.subarray(offset,offset+EXPORT_CHUNK_BYTES));
      const ack:any=await new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>finish({error:'导出文件传输超时，请重新导出。'}),Math.max(1,remaining()));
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
    const retired = () => revoked.has(scope) || (message.pinned && sentPages.get(binding.chatId) !== sent);
    result=await executeOperations(figma,binding,message.operations,retired,{
      expiresAt,target,guard:message.guard,beforeWrite() {
        if (!writes) throw Error('只读调用不能修改图层。');
        attemptedWrite = true;
      },
    },sendExport);
  }catch(error){
    // Only an executor rejection before the first setter can prove no write.
    // A storage error or an earlier attempt cannot issue this proof.
    if (writes && !attemptedWrite) {
      const notApplied = {fileKey:binding.fileKey,pageId:binding.pageId};
      await record('rejected',notApplied);
      return {error:errorText(error),notApplied};
    }
    const partial = error && typeof error === 'object' && 'partial' in error && error.partial;
    if (writes && partial) await record('partial',partial);
    return {error:errorText(error), ...(partial ? {partial} : {})};
  }
  const json=JSON.stringify(result);
  if (writes) await record('done', json.length < 8192 ? result : {
    fileKey:result.fileKey, pageId:result.pageId, deliverables:result.deliverables,
    ...receiptPlacements(result,result.results.length), ...receiptProofs(result,result.deliverables),
    requiresReadback:true,
    results:result.results.map(({id,nodeId,type,name}) => ({id,nodeId,type,name})),
  });
  if(json.length>6*1024*1024)throw Error('结果超过大小限制，请回读精简结果。');
  return {result};
}
figma.ui.onmessage = async (message: any) => {
  try {
    if (message.type === 'canvas_export_ack') {
      const pending=exportAcks.get(message.key);
      if(pending&&pending.digest===message.digest)pending.finish(message);
    } else if (message.type === 'bind-page') {
      const slot = pageSlot('',message.snapshotId);
      const captured = sentPages.get(slot);
      if (captured?.target && isCallId(message.requestId) && isCallId(message.chatId)) {
        sentPages.set(message.chatId, {...captured, requestId:message.requestId});
        sentPages.delete(slot);
      }
    } else if (message.type === 'release-page' || message.type === 'revoke_request') {
      const slot = pageSlot(message.chatId,message.requestId);
      if (sentPages.get(slot)?.requestId === message.requestId) sentPages.delete(slot);
      if (message.type === 'release-page') return;
      revoked.add(message.chatId+'/'+message.requestId);
      for(const pending of exportAcks.values())if(pending.scope===message.chatId+'/'+message.requestId)pending.finish({error:'导出请求已撤销。'});
      figma.ui.postMessage({type:'request_revoked',revokeId:message.revokeId,chatId:message.chatId,requestId:message.requestId});
    } else if (message.type === 'canvas_receipt_lookup') {
      await lookupCanvasReceipt(message);
    } else if (message.type === 'init') {
      const [config, favorites, context, model, recent] = await Promise.all([
        readPairing(), readFavorites().catch(() => []), selection(),
        figma.clientStorage.getAsync(NEW_CHAT_MODEL).catch(() => undefined), figma.clientStorage.getAsync(RECENT_CHAT).catch(() => ''),
      ]);
      if (!favorites.some(name => !name.includes(':'))) delete config.chatId;
      figma.ui.postMessage({ type: 'init', requestId: message.requestId, protocol:CANVAS_PROTOCOL,pagedReads:1,canvasChecks:1,receiptLookup:1,config, favorites, model, recent, selection:context });
    } else if (message.type === 'read-pairing') {
      const {token,wasConnected,setup} = await readPairing();
      figma.ui.postMessage({type:'pairing',requestId:message.requestId,token,wasConnected,setup});
    } else if (message.type === 'save-favorites') {
      if (!Array.isArray(message.names) || !message.names.every((name: unknown) => typeof name === 'string')) return;
      await saveFavorites(message.names, message.migrating === true);
    } else if (message.type === 'save-model') {
      await figma.clientStorage.setAsync(NEW_CHAT_MODEL, { agent:message.agent, model:message.model });
    } else if (message.type === 'save-recent') {
      await figma.clientStorage.setAsync(RECENT_CHAT, message.chatId);
    } else if (message.type === 'save-config') {
      await savePairing(message);
    } else if (message.type === 'snapshot') {
      if (message.linksOnly) {
        const captured = await selection(undefined, 0, message.detached === true);
        figma.ui.postMessage({ type:'snapshot', requestId:message.requestId, selection:captured });
        return;
      }
      // Reserve the turn before exporting. A late preview can only fill its own
      // entry, never replace a newer turn or restore one that was released.
      const turn: SentPage = { requestId: message.requestId };
      // An empty chat ID stages a send. A preview has no chat ID.
      const slot = pageSlot(message.chatId,message.requestId);
      if ((message.chatId === '' || isCallId(message.chatId)) && isCallId(message.requestId))
        sentPages.set(slot, turn);
      try {
        const captured = await selection(turn, message.previewBudget, message.detached === true);
        figma.ui.postMessage({ type: 'snapshot', requestId: message.requestId, selection: captured });
      } catch (error) {
        if (sentPages.get(slot) === turn) sentPages.delete(slot);
        throw error;
      }
    } else if (message.type === 'set-panel-minimized' && typeof message.minimized === 'boolean') {
      try {
        setPanelMinimized(message.minimized);
        figma.ui.postMessage({ type: 'panel-state', minimized:!!expandedPosition });
      } catch {
        figma.ui.postMessage({ type: 'panel-state', minimized:!!expandedPosition, error: '无法调整插件窗口，请重试。' });
      }
    } else if (message.type === 'open-node') {
      if (message.fileKey !== figma.fileKey) {
        if (typeof message.fileKey !== 'string' || !/^[\w-]{1,160}$/.test(message.fileKey)
          || typeof message.nodeId !== 'string' || !/^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(message.nodeId)) throw Error('找不到原文件中的图层。');
        figma.openExternal('https://www.figma.com/design/' + message.fileKey + '?node-id=' + encodeURIComponent(message.nodeId));
        return;
      }
      await locateNode(await figma.getNodeByIdAsync(String(message.nodeId || '')).catch(() => null));
    } else if (message.type === 'place-image') {
      if (message.action === 'lookup') await placeImage(message);
      else {
        canvasQueue = canvasQueue.then(() => placeImage(message));
        await canvasQueue;
      }
    } else if (message.type === 'canvas_call') {
      canvasQueue = canvasQueue.then(async () => {
        const {operationKey,digest,binding,callId} = message;
        const reply = { type:'canvas_result', operationKey, digest, callId,
          chatId:binding?.chatId, requestId:binding?.requestId };
        try { figma.ui.postMessage({ ...reply, ...await runCanvas(message) }); }
        catch (error) { figma.ui.postMessage({ ...reply, error:errorText(error) }); }
      });
      await canvasQueue;
    }
  } catch (error) {
    const type = message.type === 'snapshot' ? 'snapshot' : 'error';
    figma.ui.postMessage({ type, requestId: message.requestId, error:errorText(error) });
  }
};

export {};
