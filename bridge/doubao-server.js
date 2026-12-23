import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { DoubaoACP, discoverModels, defaultModel } from './doubao-acp.js';
import { historyRecovery } from './doubao-history.js';
import { DoubaoStore, validId, historyOnlyError, onlyRejectedPrompts } from './doubao-store.js';
import { deliverySummary, invalidateDelivery, deliveryWrite, selectDelivery, trackDelivery } from './doubao-delivery.js';
import { previewDirectory, syncNativeConfig } from './doubao-native-release.js';
import { account, discoverAccountSkills, discoverTeamPackage, nativeSessionForWorkspace } from './doubao-discovery.js';
import { figmaContext, handleMcp } from './doubao-mcp.js';
import { mcpConfigFile } from './doubao-mcp-connection.js';
import { VERSION } from './doubao-version.js';
import { openUpdateDesktop } from './doubao-update-desktop.js';
import { teamPackageManager, discoverManagedTeam, bindTeamWorkspace } from './doubao-team-package.js';
import { syncTeamSkills } from './doubao-team-sync.js';
import { loadTeamProvider } from './doubao-team-provider.js';
import { applySkillMinimum } from '../src/doubao-team-config.js';
import { updateIdleDelay } from '../scripts/doubao-service.js';
import { isVersion } from '../src/doubao-updates.js';
import { connectorUpdater, validRecovery } from './doubao-connector-update.js';
import { publicUpdateFailure } from './doubao-update-issues.js';
import { fetchConnectorCatalog } from './doubao-update-proof.js';
import { installedPython } from "./doubao-python.js";
import { AXIS_SIZING_FIELDS, CANVAS_PROTOCOL, DELIVERABLE_OPERATIONS, MAX_TEXT_LENGTH, MAX_ASSET_BYTES, validateOperations, validNodeId, receiptDeliverables } from './doubao-operation-contract.js';
import { saveAsset, publishImage, assetBytes, prepareInputs, saveInputs, imageType, attachmentBlocks } from './doubao-assets.js';
import { listReplyFiles, readReplyFile, recordReplyFiles, verifyReplyFile } from './doubao-reply-files.js';
import { CanvasExports } from './doubao-canvas-exports.js';

import { readElicitation, validateElicitationAnswer } from './doubao-elicitation.js';

const turnStates = new Set(['running', 'waiting_permission', 'waiting_input']);
const activeStates = new Set(['connecting', 'cancelling', 'finishing', ...turnStates]);
const promptActivity = new Set(['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan']);
const origins = new Set(['null', 'https://www.figma.com', 'https://figma.com']);
const skillPackageHeader = 'X-Vizzie-Skill-Package';
const skillPackagePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const equal = (a,b) => { const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonDigest = value => sha256(JSON.stringify(value));
const short = (s,n) => typeof s === 'string' ? s.slice(0,n) : '';
const receiptLookupLimit = 128; // The executor retains at most this many journal entries.
const receiptLookupTimeoutMs = 5000;
const canvasTargetKey = ({fileKey,pageId}) => JSON.stringify([fileKey,pageId]);
const mcpStdio = fileURLToPath(new URL('./doubao-mcp-stdio.js', import.meta.url));
// Recognize only exact copies of earlier managed files.
const previousWorkspaceInstructionDigests = new Map([
  [2875, '04f6cca57722156af5d747f86470920de2bfbb22ec0dd5a726926873ee8aa19c'],
  [3220, '9e5830039026200b37db182ee7d508d73880e373ca6b6c4e71b16c4c3b79fff2'],
  [3248, '782ae57ad9756f71567c386b3f46bf1dffb606da09a60884fdafdeb0d5d23d5c'],
  [2060, '05d23be42d1fbe8efcf11001c7af5454b63c1af362e311d417b43d44f601b918'],
  [378, '9c413d37d97b1bb4727247136428cd068fb05910064f1d3b6d02ac75f9d69a7e'],
  [1091, '5ae95467314da37c2b92c65df84efc4e2bf49f00ebdaa9eb1e17d88e94fc011b'],
  [1455, 'bfa67279c6d4541d230b29328c89f635137e8e5538e8be59b3a8e11a0ed62959'],
]);

function removeManagedInstructions(root, workspace) {
  const expected=path.join(fs.realpathSync(root),path.relative(root,workspace));
  if(fs.realpathSync(workspace)!==expected)return;
  const file=path.join(workspace,'AGENTS.md');
  const info=fs.lstatSync(file,{throwIfNoEntry:false});
  const digest=info?.isFile()&&previousWorkspaceInstructionDigests.get(info.size);
  if(!digest||sha256(fs.readFileSync(file))!==digest)return;
  fs.unlinkSync(file);
}

const localOperations = 'vizzie-figma / figma_operations';
const outerOperations = title => /mcp__[^\s]+__figma_operations/.test(title || '');
function modifiesCanvas(op) {
  if(!op || typeof op.op!=='string')return true;
  if(op.op==='set')return op.width!==undefined||op.height!==undefined||Object.keys(op.props??{}).length>0;
  return op.op==='remove'||DELIVERABLE_OPERATIONS.includes(op.op);
}

// Only persist identities, not a second copy of the operation payload. Names
// identify outputs within a parent; a destination node identifies an edit.
// Child aliases belong to the creation that owns them in this same batch.
function canvasWriteIdentity(binding,operations) {
  const targets=operations.map(op=>{
    if(!modifiesCanvas(op))return null;
    if(['create','clone','instance','image'].includes(op.op)){
      if(op.parentId?.startsWith?.('@'))return null;
      const name=op.props?.name || (op.as && operations.find(edit=>edit.op==='set' && edit.nodeId==='@'+op.as)?.props?.name);
      return jsonDigest(['output',op.parentId || binding.pageId,name || [op.op,op.type,op.nodeId,op.assetId]]);
    }
    return op.nodeId?.startsWith?.('@') ? null : jsonDigest(['node',op.nodeId]);
  });
  const creates=operations.every(op=>['create','clone','instance','image'].includes(op.op));
  return {page:canvasTargetKey(binding),batch:jsonDigest(operations),targets,creates};
}

function priorCanvasWrite(chat,identity,selectedBatch) {
  const targets=new Set(identity.targets.filter(Boolean));
  let recovered;
  for(const receipt of Object.values(chat.toolReceipts??{})){
    const previous=receipt.write;
    if(!previous || previous.page!==identity.page || receipt.state==='failed')continue;
    const sameBatch=previous.batch===identity.batch;
    if(receipt.state==='done'){
      // A fresh edit of an existing layer always needs a fresh dispatch. Only
      // recover outputs of the selected, still-unlinked creation batch.
      if(!identity.creates || !sameBatch || (selectedBatch!==undefined && previous.batchId!==selectedBatch))continue;
      if(!receipt.reconciled && !receipt.stopped && !['cancelled','interrupted','failed'].includes(chat.requests[receipt.requestId]?.state))continue;
      const outputs=receipt.result?.deliverables;
      if(selectedBatch!==undefined && chat.delivery?.startSeq===selectedBatch && outputs?.length &&
        outputs.every(output=>chat.delivery.items.some(item=>!item.nodeId && item.name===output.name))){
        recovered={...receipt.result,recovered:true};
      }else if(previous.batchId===undefined){
        throw Error('已有相同的创建记录，未再次创建。请先查看已有图层。');
      }
      continue;
    }
    // Pending calls with a different call ID still own this batch or target.
    if(!sameBatch && !previous.targets.some(target=>target && targets.has(target)))continue;
    if(receipt.state==='partial'){
      const created=receipt.result.created;
      throw Error('部分修改已保留，未重复执行。'+(created.length?'已创建 '+created.join('、')+'。':''));
    }
    throw Error('上次修改仍在等待画布回执，未重复发送。');
  }
  return recovered;
}

// The caller checks operation identity first. A plain error, an empty partial
// or a response carrying contradictory evidence cannot release an earlier write.
function rejectedBeforeWrite(msg,binding){
  const proof=msg.notApplied;
  return msg.result===undefined && msg.partial===undefined && proof?.fileKey===binding.fileKey &&
    proof.pageId===binding.pageId && Object.keys(proof).length===2;
}

function matchesCanvasCall(call,peer,msg){
  return call?.peer===peer && msg.requestId===call.binding.requestId && msg.chatId===call.chat.id &&
    msg.callId===call.callId && msg.digest===call.digest;
}

// Only relay the completed prefix and its actual node references, never private
// inspector output, export data or arbitrary fields from the executor.
function partialResult(value,binding,count){
  if(!value || value.fileKey!==binding.fileKey || value.pageId!==binding.pageId ||
    !Number.isSafeInteger(value.completedOperations) || value.completedOperations<0 ||
    !Number.isSafeInteger(count) || value.completedOperations>=count ||
    !Array.isArray(value.created) || value.created.length>value.completedOperations+1 ||
    !Array.isArray(value.deliverables) || value.deliverables.length>value.completedOperations)return;
  if(!value.created.every(validNodeId))return;
  const deliverables=receiptDeliverables(value.deliverables,binding.fileKey);
  return {fileKey:binding.fileKey,pageId:binding.pageId,completedOperations:value.completedOperations,
    created:value.created,deliverables};
}

// The CLI serializes ACP and MCP separately. The same RGB component can arrive
// as 0.47843137254901963 and 0.4784313725490196. Keep identifiers and integers exact.
function sameInput(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return !Number.isInteger(a) && !Number.isInteger(b) &&
      Math.abs(a - b) <= Number.EPSILON * Math.max(Math.abs(a), Math.abs(b));
  }
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && sameInput(a[k], b[k]));
}

// ACP announces an outer call and a local call with unrelated IDs. Some requests
// have only the local event. A write must match exactly one live local invocation.
async function withNativeOperation(turn, args, execute) {
  const calls = [...turn.runningTools.values()];
  const outer = calls.filter(call => call.outer && !call.returned);
  const matching = calls.filter(call => call.local && call.input?.description === args.description &&
    sameInput(call.input?.operations, args.operations));
  const available = matching.filter(call => !call.claimed);
  const [call] = available;
  if (outer.length > 1 || available.length > 1) turn.writesClosed = true;
  const check = () => {
    if (turn.writesClosed || !call?.started || turn.runningTools.get(call.id) !== call) {
      throw Error('本次操作已失效，未向画布发送修改。');
    }
  };
  const claim = () => {
    check();
    // A repeat during preflight must not invalidate the original owner's grant.
    if (matching.length !== available.length) throw Error('本次修改已提交，未重复发送。');
    call.claimed = true;
    return check;
  };
  try {
    return await execute(claim);
  } finally {
    if (call && outer.length === 1) outer[0].returned = true;
    if (call) call.returned = true;
  }
}

function acpRegistrationFailure(error) {
  if (error.code === -32603 && error.message === 'Internal error: MCP server startup failed.') return 'startup-failed';
  if (error.code === 'ACP_TIMEOUT' ||
      (error.code === -32603 && error.message === 'Internal error: MCP servers did not become ready in time.')) return 'timeout';
  if (error.code === -32602) return 'invalid-params';
  return 'acp-error';
}
export function validateTurn(body) {
  if (!validId(body.requestId)) throw Error('这条消息格式有误，请重新打开插件。');
  if (body.skill && (typeof body.skill !== 'string' || !body.skill.trim())) throw Error('所选技能无效。');
  if (body.skill && body.skillOffset !== undefined &&
    (!Number.isSafeInteger(body.skillOffset) || body.skillOffset < 0 || body.skillOffset > body.prompt?.length)) throw Error('技能位置无效。');
  if (body.skill && body.minimumSkillVersion !== undefined && !isVersion(body.minimumSkillVersion)) throw Error('最低技能包版本无效。');
  if (typeof body.prompt !== 'string' || (!body.prompt.trim() && !body.skill && !body.attachments?.length)) throw Error('请先输入消息。');
  if (body.prompt.length > 32000) throw Error('消息太长，请缩短到 32,000 字符以内。');
  if (!body.selection || !body.selection.fileKey || !body.selection.pageId || !Array.isArray(body.selection.nodes)) throw Error('未能读取当前 Figma 页面，请在设计文件中重新打开插件。');
  if(body.selection.nodes.length>12||body.selection.total>12)throw Error('最多可选 12 个图层。请减少选中的图层再发送。');
  if(body.selection.total!==undefined&&(!Number.isSafeInteger(body.selection.total)||body.selection.total!==body.selection.nodes.length))throw Error('未能读取完整选区，请重新选择图层再发送。');
  const selection={fileKey:short(body.selection.fileKey,160),
    ...(body.selection.fileName ? {fileName:short(body.selection.fileName,300)} : {}),
    ...(body.selection.detached===true ? {detached:true} : {}),pageId:short(body.selection.pageId,120),pageName:short(body.selection.pageName,200),
    nodes:body.selection.nodes.map(n=>({id:short(n.id,120),name:short(n.name,300),type:short(n.type,60),width:n.width,height:n.height,x:n.x,y:n.y,...(typeof n.text==='string'?{text:n.text.slice(0,MAX_TEXT_LENGTH),textTruncated:n.textTruncated===true||n.text.length>MAX_TEXT_LENGTH}:{})}))};
  if (body.selection.viewport !== undefined) {
    const { center, bounds, zoom } = body.selection.viewport ?? {};
    if (![center?.x, center?.y, bounds?.x, bounds?.y, bounds?.width, bounds?.height, zoom].every(Number.isFinite)
      || bounds.width <= 0 || bounds.height <= 0 || zoom <= 0) throw Error('未能读取当前 Figma 视口，请重新发送。');
    selection.viewport = { center: { x: center.x, y: center.y },
      bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, zoom };
  }
  if(selection.nodes.some(n=>!n.id))throw Error('未能读取选中的图层，请重新选择再发送。');
  if(body.attachments&&(!Array.isArray(body.attachments)||body.attachments.length>8))throw Error('每轮最多 8 个附件。');
  return selection;
}
// The skill token is part of the user's draft. Only serialize what the editor shows.
function userText({prompt, skill, skillOffset = 0}) {
  if (!skill) return prompt;
  const before = prompt.slice(0, skillOffset), after = prompt.slice(skillOffset);
  return before + (/\S$/.test(before) ? ' ' : '') + '/' + skill + (/^\S/.test(after) ? ' ' : '') + after;
}

export async function createDoubaoBridge(options) {
  const server = http.createServer();
  try {
    return await initializeBridge(server, options);
  } catch (error) {
    server.close();
    throw error;
  }
}

async function initializeBridge(server, { root, retryStartup = false, binary='doubao', port=4322, acpFactory=options=>new DoubaoACP(options), models, identity, discoverTeam=discoverTeamPackage, discoverSkills=discoverAccountSkills, teamPackageOptions, eventLimit=40000, prewarm=true, prewarmTtlMs=60000, historyDelays,
  promptIdleTimeoutMs = 5 * 60_000, toolIdleTimeoutMs = 15 * 60_000, cancelGraceMs = 8_000, canvasReconnectMs = 8_000, heartbeatMs = 20_000 }={}) {
  for (const timeout of [promptIdleTimeoutMs, toolIdleTimeoutMs, cancelGraceMs, canvasReconnectMs, heartbeatMs]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2 ** 31 - 1) throw Error('豆包任务的等待时间配置无效。');
  }
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const tokenFile=path.join(root,'pairing-token');
  let token;
  try { token=fs.readFileSync(tokenFile,'utf8').trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw Error('无法读取本机连接授权，请检查数据目录权限。');
    token=randomBytes(32).toString('hex');
    fs.writeFileSync(tokenFile,token,{mode:0o600,flag:'wx'});
  }
  if(!/^[a-f0-9]{64}$/.test(token))throw Error('本地配对数据损坏。');
  let healthy=false,closing=false,maintenanceUntil=0,maintenanceOwner=null;
  let recentChatId, prewarmEpoch=0, standby;
  const instanceId=randomUUID();
  let starting = true, startupIssue;
  const canAutoUpdate = () => port !== 4332 && (healthy || startupIssue === 'doubao_upgrade');
  const updater = connectorUpdater({root,ready:()=>healthy,canAutoUpdate});
  server.on('request', handleRequest);
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });

  // Login and the network may come up long after the OS starts the service.
  // Keep the authenticated status endpoint alive without serving account data.
  async function prepareCLI(run) {
    let wait = 2000;
    for (;;) {
      try { return await run(); }
      catch (error) {
        if (!retryStartup || error.accountIssue === 'account_changed') throw error;
        startupIssue = error.issue === 'doubao_upgrade' ? error.issue : undefined;
        await delay(wait);
        wait = Math.min(wait * 2, 30000);
      }
    }
  }
  const {userId, catalog, preferred} = await prepareCLI(async () => {
    const userId = identity || await account(binary,true);
    const catalog = models || await discoverModels(binary);
    return {userId, catalog, preferred: defaultModel(catalog)};
  });
  const store=new DoubaoStore(path.join(root,'chats'),userId,{eventLimit});
  const hasActiveChats = () => [...store.chats.values()].some(chat => activeStates.has(chat.state));
  // Timing records contain only local, session-scoped aliases and fixed labels.
  const timingFile=path.join(store.root,'canvas-timing.ndjson');
  const salt=randomBytes(16);
  const alias=id=>id?createHash('sha256').update(salt).update(String(id)).digest('hex').slice(0,12):undefined;
  function trace(stage,requestId,details={}) {
    try {
      if(fs.statSync(timingFile,{throwIfNoEntry:false})?.size>=1024*1024)fs.renameSync(timingFile,timingFile+'.1');
      fs.appendFileSync(timingFile,JSON.stringify({at:Date.now(),stage,turn:alias(requestId),...details})+'\n',{mode:0o600});
    } catch { /* Diagnostics must not prevent a canvas operation. */ }
  }
  const cwd=path.join(store.root,'workspace');fs.mkdirSync(cwd,{recursive:true,mode:0o700});
  let discoveryClient;
  const mcpRoot=path.resolve(store.root,'mcp');
  const turns=new Map(),commands=new Map(),peers=new Set(),mcpScopes=new Map(),canvasCalls=new Map(),revocations=new Map();
  const unresolvedCanvasWrites=new Map();
  const waitingForCanvas = new Set();
  const operationKey=(binding,callId)=>`${userId}/${binding.chatId}/${binding.requestId}/${callId}`;
  const previewRoot = previewDirectory(root, port);
  const nativeFile = path.join(root, 'native-skills.json');
  let teamSync, retrySyncPackage;
  let enterpriseConfigured = !!previewRoot;
  const nativeOnly = () => enterpriseConfigured ||= fs.existsSync(nativeFile);
  const provider = nativeOnly() ? null : teamPackageOptions ?? await loadTeamProvider(root);
  const knowledge = provider ? teamPackageManager({root, ...provider,
    busy:()=>hasActiveChats() || maintenanceUntil>Date.now(),
    reload:async installed=>{ await checkAccount(); await invalidatePrewarm(); return reloadDiscovery(installed); },
  }) : null;
  const isManaged = name => !!knowledge && !nativeOnly() && name === knowledge.paths.name;
  function broadcast(chat,event) {
    if (!event || !peers.size) return event;
    // An open panel can see a background chat's terminal event without having its earlier events.
    const changesStatus = ['user','started','permission','question','state','finished','delivery','native_history','history_checked'].includes(event.kind) || (event.kind === 'canvas_finished' && event.data.reconciled === true);
    const packet = JSON.stringify({type:'event',chatId:chat.id,event,...(changesStatus ? {summary:store.summary(chat)} : {})});
    for (const peer of peers) if (peer.authenticated && peer.readyState===1) peer.send(packet);
    return event;
  }
  const quotaError='这段对话已达保存上限，请在新对话中继续。';
  function stopForQuota(chat){
    if(chat.eventLimitReached)return;
    chat.eventLimitReached=true;chat.cancelRequested=true;chat.limitError=quotaError;
    const active=activeStates.has(chat.state);if(active)chat.state='cancelling';
    broadcast(chat,store.event(chat,'state',{state:chat.state,error:quotaError},chat.requestId,true));store.save(chat);
    if(active)cancelNative(turns.get(chat.id));
  }
  const publish=(chat,kind,data,requestId=chat.requestId)=>{
    const terminal=['finished','session'].includes(kind);
    if(chat.eventLimitReached&&!terminal)return null;
    if(chat.eventLimitReached&&kind==='finished')data={...data,error:chat.limitError};
    const event=store.event(chat,kind,data,requestId,terminal);
    if(!event){stopForQuota(chat);return null;}return broadcast(chat,event);
  };
  const history = historyRecovery({
    delays: historyDelays,
    idle: chat => !closing && healthy && maintenanceUntil <= Date.now() &&
      (turns.get(chat.id)?.waitingHistory || !turns.has(chat.id) && !activeStates.has(chat.state)) &&
      store.chats.get(chat.id) === chat && !!chat.sessionId &&
      chat.cwd === path.join(store.root, 'workspaces', chat.id) && store.hasCapacity(chat),
    sameAccount: async signal => !!identity || await account(binary, false, signal) === userId,
    createClient: chat => acpFactory({ binary, cwd: chat.cwd, model: chat.model, effort: chat.effort,
      readTextFile: false, formElicitation: false, sessionSetupTimeoutMs: 12000 }),
    append: (chat, { requestId, data, checked }) => publish(chat, checked ? 'history_checked' : 'native_history', data || {}, requestId),
  });
  function askPermission(turn,tool,options,write,respond) {
    const id=randomUUID();
    turn.permissions.set(id,{options,write,respond});
    turn.chat.state='waiting_permission';
    refreshPromptTimeout(turn);
    publish(turn.chat,'permission',{id,tool,options},turn.requestId);
    return id;
  }
  function clearPermissions({chat,requestId,permissions},writesOnly=false) {
    for(const [id,p] of permissions) {
      if(writesOnly && !p.write)continue;
      permissions.delete(id);
      try { p.respond({outcome:'cancelled'}); } catch { /* disconnected */ }
      publish(chat,'permission_resolved',{id,outcome:'cancelled'},requestId);
    }
  }
  function resumeTurn(turn) {
    const {chat,questions,permissions}=turn;
    chat.state = questions.size ? 'waiting_input' : permissions.size ? 'waiting_permission' : 'running';
    refreshPromptTimeout(turn);
    publish(chat, 'state', { state: chat.state });
  }
  function revoke(turn) {
    const {chat,requestId,questions}=turn;
    for (const wait of waitingForCanvas) if (wait.turn === turn) wait.cancel();
    if(turn.mcpConfig){
      mcpScopes.delete(turn.mcpHash);
      try { fs.rmSync(turn.mcpConfig,{force:true}); } catch { /* The capability is already revoked. */ }
    }
    clearPermissions(turn);
    for (const [id, question] of questions) {
      questions.delete(id);
      try { question.client.respond(question.rpcId, { action: 'cancel' }); } catch { /* disconnected */ }
      publish(chat, 'question_resolved', { id, action: 'cancel' }, requestId);
    }
    for(const call of canvasCalls.values())if(call.chat===chat&&call.binding.requestId===requestId)void call.exports.close();
    if(turn.revoked)return turn.revoked;
    const targets=[...turn.canvasPeers].filter(peer=>Object.values(chat.toolReceipts||{}).some(r=>
      r.requestId===requestId&&r.peerConnectionId===peer.connectionId&&['pending','unknown'].includes(r.state)));
    turn.revoked=Promise.all(targets.map(peer=>new Promise(resolve=>{
      if(peer.readyState!==1){resolve(false);return;}
      const id=randomUUID();const timer=setTimeout(()=>{revocations.delete(id);resolve(false);},5000);
      revocations.set(id,{peer,resolve,timer});peer.send(JSON.stringify({type:'revoke_request',revokeId:id,chatId:chat.id,requestId}));
    }))).then(results=>results.every(Boolean));
    return turn.revoked;
  }
  // Pause the inactivity deadline during permission and question prompts.
  function refreshPromptTimeout(turn) {
    if (!turn) return;
    clearTimeout(turn.idleTimer);
    if (!turn.prompted || turn.chat.cancelRequested || turn.chat.state !== 'running') return;
    const toolRunning=turn.runningTools.size>0;
    turn.idleTimer = setTimeout(() => {
      trace(toolRunning?'tool_idle':'agent_idle',turn.requestId);
      turn.rejectPrompt(Error(toolRunning ? '工具长时间未返回进度，本轮已停止。' : '豆包长时间未返回进度，本轮已停止。'));
    }, toolRunning ? Math.max(promptIdleTimeoutMs,toolIdleTimeoutMs) : promptIdleTimeoutMs);
  }
  function cancelNative(turn) {
    if(!turn)return;
    void revoke(turn);
    turn.stopWaiting?.();
    if (turn.prompted) {
      clearTimeout(turn.idleTimer);
      if (turn.cancelTimer) return;
      turn.cancelTimer = setTimeout(() => {
        turn.disconnected = Error('豆包未确认停止。');
        turn.rejectPrompt(turn.disconnected);
      }, cancelGraceMs);
      try { turn.connection.client.cancel(turn.sessionId); } catch { /* The deadline still closes this connection. */ }
    }
    else if(turn.warmSlot)void retireStandby(turn.warmSlot);
    else void closeConnection(turn.connection);
  }
  function turnActive(chat, requestId) {
    return chat.requestId===requestId&&!chat.cancelRequested&&turnStates.has(chat.state);
  }
  function closeConnection(connection) {
    if(!connection)return;
    connection.closing??=Promise.resolve().then(()=>connection.client.close()).catch(()=>false);
    return connection.closing;
  }
  function createConnection(chatWorkspace, id, readTextFile) {
    const client=acpFactory({binary,cwd:chatWorkspace,...preferred,readTextFile,formElicitation:true});
    const connection={client,id};
    const isCurrent=turn=>turn&&turns.get(turn.chat.id)===turn&&turn.connection===connection;
    const activeRequest=(turn,message)=>!connection.disconnected&&!connection.closing&&isCurrent(turn)&&turn.prompted&&turn.sessionId===message.params?.sessionId&&turnActive(turn.chat,turn.requestId);
    client.on('notification',message=>{
      if(connection.closing||message.method!=='session/update')return;
      // Ignore session/load history and configuration updates before session/prompt.
      const turn=connection.turn;
      if(!activeRequest(turn,message))return;
      const { update } = message.params;
      if (!update || update.sessionUpdate === 'available_commands_update') return;
      turn.executionSeen=true;
      if ((update.sessionUpdate==='tool_call'||update.sessionUpdate==='tool_call_update') && update.toolCallId) {
        const id=update.toolCallId;
        let running=turn.runningTools.get(id);
        if(update.status==='pending'||update.status==='in_progress'){
          if(!running){
            const tool=update.title===localOperations ? undefined : String(update.title??'').match(/figma_(?:context|operations|delivery)/)?.[0];
            running={id,at:Date.now(),tool};
            turn.runningTools.set(id,running);
            if(tool)trace('agent_call',turn.requestId,{tool,attempt:alias(id)});
          }
          if(update.title===localOperations)running.local=true;
          if(running.local && update.rawInput)running.input=update.rawInput;
          if(outerOperations(update.title))running.outer=true;
          if(update.status==='in_progress')running.started=true;
        }
        if(['completed','failed','cancelled'].includes(update.status)){
          // A timed-out call can say "completed" before it even asks permission.
          // A later, identically named call must not revive it.
          const endedOperation = running?.outer || outerOperations(update.title);
          const endedWrite = running?.local && running.started && Array.isArray(running.input?.operations) &&
            running.input.operations.some(modifiesCanvas);
          if (!running?.returned && (endedOperation || endedWrite)) {
            turn.writesClosed=true;
            clearPermissions(turn,true);
            if(turn.chat.state==='waiting_permission')resumeTurn(turn);
          }
          if(running?.tool)trace('agent_return',turn.requestId,{tool:running.tool,attempt:alias(id),ms:Date.now()-running.at,status:update.status});
          turn.runningTools.delete(id);
        }
      }
      if (promptActivity.has(update.sessionUpdate)) refreshPromptTimeout(turn);
      if (update.sessionUpdate === 'agent_thought_chunk') return;
      const unverified = turn.verifyHistory && ['agent_message_chunk', 'tool_call', 'tool_call_update'].includes(update.sessionUpdate);
      publish(turn.chat, unverified ? 'native_pending' : 'native', update, turn.requestId);
    });
    client.on('request',message=>{
      const turn=connection.turn;
      const reply=(error,result)=>{
        try{
          if(error)client.reject(message.id,error);
          else client.respond(message.id,result);
        }catch{/* The turn process may have closed since emitting this request. */}
      };
      if(message.method==='fs/read_text_file'){
        if(!activeRequest(turn,message))return reply('文件不属于本轮附件。');
        refreshPromptTimeout(turn);
        const assetId=turn.resources.get(message.params.path);
        if(!assetId)return reply('文件不属于本轮附件。');
        void assetBytes(turn.chat,assetId).then(({bytes})=>{
          if(!activeRequest(turn,message))throw Error('本轮文件访问已结束。');
          const content=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
          reply(null,{content});
        }).catch(error=>reply(error.message));
        return;
      }
      const active=activeRequest(turn,message);
      if(active)turn.executionSeen=true;
      if (message.method === 'elicitation/create') {
        if (!active) return reply(null, { action: 'cancel' });
        const { mode, message: prompt, requestedSchema } = message.params;
        const form = mode === 'form' && readElicitation(prompt, requestedSchema);
        if (!form) return reply(null, { action: 'decline' });
        const { chat, requestId } = turn;
        if (!store.hasCapacity(chat, 3)) {
          stopForQuota(chat);
          return reply(null, { action: 'cancel' });
        }
        const id = randomUUID();
        turn.questions.set(id, { client, rpcId: message.id, form });
        chat.state = 'waiting_input';
        refreshPromptTimeout(turn);
        publish(chat, 'question', { id, ...form }, requestId);
        return;
      }
      if(message.method!=='session/request_permission')return reply('此 ACP 方法不可用。');
      if(!active)return reply(null,{outcome:{outcome:'cancelled'}});
      const chat=turn.chat;
      if(!store.hasCapacity(chat,3)){
        stopForQuota(chat);
        return reply(null,{outcome:{outcome:'cancelled'}});
      }
      const toolCall=message.params.toolCall;
      const write=toolCall?.title===localOperations && (!Array.isArray(toolCall.rawInput?.operations) ||
        toolCall.rawInput.operations.some(modifiesCanvas));
      if(write && turn.writesClosed)return reply(null,{outcome:{outcome:'cancelled'}});
      askPermission(turn,toolCall,message.params.options,write,outcome=>client.respond(message.id,{outcome}));
    });
    client.on('disconnect',(error = Error('豆包连接已中断。'))=>{
      connection.disconnected=error;
      if(standby?.connection===connection)void retireStandby(standby);
      const turn=connection.turn;
      if(turn?.warmSlot?.connection===connection)void retireStandby(turn.warmSlot);
      if(isCurrent(turn)&&turn.prompted){
        turn.disconnected=error;
        turn.rejectPrompt(error);
        void revoke(turn);
      }
    });
    return connection;
  }
  function attachConnection(turn, connection) {
    connection.turn=turn;
    turn.connection=connection;
  }
  function attachDiscovery(client) {
    let disconnected = false;
    client.on('notification', message => {
      if (!disconnected && message.method === 'session/update' && message.params?.update?.sessionUpdate === 'available_commands_update') {
        commands.set(message.params.sessionId, message.params.update.availableCommands || []);
      }
    });
    client.on('request', message => {
      if (message.method === 'session/request_permission') return client.respond(message.id, { outcome: { outcome: 'cancelled' } });
      client.reject(message.id, '此 ACP 方法不可用。');
    });
    client.once('disconnect', () => {
      disconnected = true;
      if (client === discoveryClient) {
        healthy = false;
        if (!starting && !closing) {
          for (const peer of peers) if (peer.authenticated && peer.readyState === 1) {
            peer.send(JSON.stringify({type:'doubao_disconnected'}));
          }
        }
        void invalidatePrewarm();
      }
    });
    return () => disconnected;
  }
  // A dedicated unprompted session refreshes the installed-skill catalog without importing task history.
  try{if(knowledge && !nativeOnly())await bindTeamWorkspace(cwd,await knowledge.installed(),knowledge.paths);}catch{/* Surface a broken knowledge install in capabilities without stopping the connector. */}
  let discovery = await prepareCLI(async () => {
    if (discoveryClient) await checkAccount();
    discoveryClient=acpFactory({binary,cwd,...preferred,sessionSetupTimeoutMs:60_000});
    const disconnected=attachDiscovery(discoveryClient);
    try {
      await discoveryClient.start();
      const session=await discoveryClient.create(cwd);
      if (disconnected()) throw Error('豆包在初始化期间断开连接，请重试。');
      return session;
    } catch (error) {
      await discoveryClient.close();
      commands.clear();
      throw error;
    }
  });
  healthy=true;
  let discoveryRefresh=Promise.resolve();
  const pendingDiscoveries=new Set();
  function reloadDiscovery(expected){
    const operation=discoveryRefresh.catch(()=>{}).then(async()=>{
      if(closing)return false;
      const installed=nativeOnly()?null:await knowledge?.installed();
      if(expected!==undefined && (expected?.version||null)!==(installed?.version||null))return false;
      if(knowledge && !nativeOnly())await bindTeamWorkspace(cwd,installed,knowledge.paths);
      if (closing) return false;
      const candidate=acpFactory({binary,cwd,...preferred,sessionSetupTimeoutMs:60_000});
      pendingDiscoveries.add(candidate);
      const disconnected = attachDiscovery(candidate);
      let session;
      try{
        await candidate.start();session=await candidate.create(cwd);
        const deadline=Date.now()+15000;
        const loaded = () => !installed || installed.skills.every(name => commands.get(session.sessionId)?.some(c => c.name === name));
        while (!closing && !disconnected() && !loaded() && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        if (closing || disconnected() || !loaded()) return false;
        const oldClient=discoveryClient,old=discovery;
        discoveryClient=candidate;discovery=session;healthy=true;
        await oldClient.close();commands.delete(old.sessionId);
        return !closing && !disconnected();
      }finally{pendingDiscoveries.delete(candidate);if(candidate!==discoveryClient){await candidate.close();if(session)commands.delete(session.sessionId);}}
    });
    discoveryRefresh=operation;return operation;
  }
  function nativePermissionOption(){return discovery.configOptions?.find(option=>option.id==='_permissions');}
  const nativeCatalog = () => fs.promises.readFile(nativeFile, 'utf8')
    .then(JSON.parse).catch(error => { if (error.code !== 'ENOENT') throw error; });
  async function teamCatalog(skillPackage) {
    const native = await nativeCatalog();
    const currentCommands = commands.get(discovery.sessionId) || [];
    const useNative = native?.name === skillPackage;
    if (useNative) enterpriseConfigured = true;
    if (!useNative && (previewRoot || native?.configRevision || (!native && nativeOnly()))) return { managed: false, team: { status: 'missing', packages: [] } };
    const managed = !useNative && isManaged(skillPackage);
    const installed = managed ? await discoverManagedTeam(knowledge.paths, currentCommands) : null;
    const team = installed ?? await discoverTeam(userId, currentCommands, undefined, skillPackage, native, previewRoot);
    const minimum = useNative ? native.minimumSkillVersion : managed ? provider.minimumSkillVersion : undefined;
    const result = applySkillMinimum(team, minimum);
    return { team: useNative && native.updates ? { ...result, nativeUpdates: true } : result, managed };
  }
  async function capabilities(skillPackage, refresh = false) {
    let team = { status: 'unconfigured', packages: [], message: '' };
    let managed = false;
    let skills = [];
    let accountReady = true;
    try {
      if (!healthy) await recoverDiscovery(refresh);
      else if (refresh) await refreshDiscovery();
      await checkAccount();
      if (skillPackage) {
        ({ team, managed } = await teamCatalog(skillPackage));
      }
    } catch (error) {
      if (error.accountIssue !== 'account_unavailable') throw error;
      accountReady = false;
      if (skillPackage) {
        team = { status: 'unavailable', packages: [], issue: 'account_unavailable', message: error.message };
      }
    }
    if (healthy && accountReady) {
      const native = await nativeCatalog().catch(() => null);
      const excludedNames = new Set([
        ...Object.keys(native?.skills ?? {}),
        ...(team.packages || []).flatMap(pkg => (pkg?.skills || []).map(skill => skill.name)),
      ]);
      skills = await discoverSkills(userId, commands.get(discovery.sessionId) || [], undefined, excludedNames).catch(() => []);
    }
    const permissionOptions = nativePermissionOption()?.options || [];
    return { version: VERSION, accountScope:createHash('sha256').update(token).update(userId).digest('hex').slice(0,24), detachedSelection:true, connected: healthy, models: catalog, preferred, permissionOptions, releaseManifestProtocol: 1, teamSkillProtocol: 1, teamConfigProtocol: 1, accountSkillProtocol: 1, skills, team,
      ...(team.nativeUpdates && !previewRoot ? { teamSyncProtocol: 1, passiveTeamSync:true } : {}),
      ...(managed && !team.issue ? { teamUpdateProtocol: 1, teamUpdate: knowledge.status() } : {}),
      canvas: { protocol: CANVAS_PROTOCOL, backgroundWrites: false, message: '关闭 Figma 插件后画布工具尚不可用。' } };
  }
  async function refreshDiscovery() {
    await checkAccount();
    await invalidatePrewarm();
    if(closing || knowledge?.switching())return;
    if((!knowledge || nativeOnly()) && healthy){
      const client = discoveryClient;
      const next = await client.create(cwd);
      if (!healthy || client !== discoveryClient) { commands.delete(next.sessionId); return; }
      const old=discovery; discovery=next;
      if(old.sessionId!==discovery.sessionId)commands.delete(old.sessionId);
      return;
    }
    if(!await reloadDiscovery())throw Error(knowledge ? '知识包尚未被豆包加载，请重试刷新。' : '豆包尚未就绪，请稍后刷新。');
  }
  // Only authenticated panel requests and new tasks may restart discovery.
  // Coalesce simultaneous reconnects and keep /health strictly observational.
  let recoveringDiscovery, retryDiscoveryAt = 0;
  async function recoverDiscovery(force = false) {
    if (recoveringDiscovery) return recoveringDiscovery;
    if (closing || maintenanceUntil > Date.now() || (!force && Date.now() < retryDiscoveryAt)) return;
    recoveringDiscovery = refreshDiscovery().catch(error => {
      if (error.accountIssue) throw error;
      throw Object.assign(Error('豆包尚未就绪，请确认已登录后刷新。'), {issue:'doubao_unavailable'});
    }).finally(() => {
      retryDiscoveryAt = healthy ? 0 : Date.now() + 5_000;
      recoveringDiscovery = undefined;
    });
    return recoveringDiscovery;
  }
  function showImage(chat,asset,requestId,source,canvasCallId){
    const sent=chat.events.findLast(({kind,requestId:id,data})=>kind==='image' && id===requestId &&
      data.source===source && data.canvasCallId===canvasCallId && data.id===asset.id);
    if(!sent && !publish(chat,'image',{...asset,source,...(canvasCallId?{canvasCallId}:{})},requestId))throw Error(chat.limitError);
    return asset;
  }
  async function retainCanvasImages(chat,result,requestId,callId){
    for(const item of result?.results||[])if(item.image?.base64){
      const bytes=Buffer.from(item.image.base64,'base64');
      const name=item.fillIndex===undefined ? `Figma-${item.nodeId}.png`
        : `Figma-${item.nodeId}-fill-${item.fillIndex}.${imageType(bytes).split('/')[1]}`;
      const asset=await saveAsset(chat,bytes,{name});
      delete item.image;
      item.asset=showImage(chat,{...asset,name},requestId,'canvas',callId);
    }
    return result;
  }
  function rememberCanvasWrite(chat,binding,callId,at) {
    const {chatId,requestId,fileKey,pageId}=binding||{};
    if(chatId!==chat.id||!validId(requestId)||!chat.requests||!Object.hasOwn(chat.requests,requestId)||!validId(callId)||
      !fileKey||fileKey!==short(fileKey,160)||!pageId||pageId!==short(pageId,120))return;
    const key=operationKey(binding,callId);
    const receipt=chat.toolReceipts?.[key];
    if(!receipt||!['pending','unknown'].includes(receipt.state)||receipt.requestId!==requestId||
      typeof receipt.digest!=='string'||!/^[a-f0-9]{64}$/.test(receipt.digest))return;
    const identity={operationKey:key,tenantId:userId,chatId,requestId,callId,digest:receipt.digest,fileKey,pageId};
    const target=canvasTargetKey(identity);
    const candidates=unresolvedCanvasWrites.get(target)||new Map();
    const candidate={chat,receipt,identity,target,at,binding};
    candidates.set(key,candidate);
    unresolvedCanvasWrites.set(target,candidates);
    return candidate;
  }
  // Only pending calls found on disk at startup are orphaned. A new pending call is still live.
  for(const chat of store.chats.values()) {
    if(!Object.values(chat.toolReceipts||{}).some(r=>['pending','unknown'].includes(r?.state)))continue;
    for(const {kind,data,requestId,at} of chat.events) {
      if(kind==='canvas_started'&&data?.writes===true&&data.binding?.requestId===requestId) {
        rememberCanvasWrite(chat,data.binding,data.callId,at);
      }
    }
  }
  const canLookUp=(peer,candidate)=>!closing&&peer.authenticated&&peer.readyState===1&&
    peer.target?.receiptLookup===1&&peer.target.key===candidate.target;
  const stillUnresolved=({chat,receipt,identity})=>!canvasCalls.has(identity.operationKey)&&
    store.chats.get(chat.id)===chat&&chat.toolReceipts?.[identity.operationKey]===receipt&&
    ['pending','unknown'].includes(receipt.state)&&store.hasCapacity(chat);
  function clearReceiptLookup(peer) {
    if(peer.receiptLookup)clearTimeout(peer.receiptLookup.timer);
    peer.receiptLookup=null;
  }
  function nextReceiptLookup(peer) {
    if(peer.receiptLookup)return;
    while(peer.receiptBudget>0&&peer.receiptQueue.length) {
      const candidate=peer.receiptQueue.shift();
      if(!canLookUp(peer,candidate)||!stillUnresolved(candidate))continue;
      const lookupId=randomUUID();
      peer.receiptBudget--;
      const timer=setTimeout(()=>{
        clearReceiptLookup(peer);
        nextReceiptLookup(peer);
      },receiptLookupTimeoutMs);
      peer.receiptLookup={lookupId,candidate,timer};
      peer.send(JSON.stringify({type:'canvas_receipt_lookup',lookupId,...candidate.identity}));
      return;
    }
  }
  function queueReceiptLookup(peer,candidate) {
    if(peer.receiptQueue.includes(candidate))return;
    peer.receiptQueue.unshift(candidate);
    if(peer.receiptQueue.length>peer.receiptBudget)peer.receiptQueue.pop();
    nextReceiptLookup(peer);
  }
  function hintCanvasReceipt(peer,msg) {
    const candidate=unresolvedCanvasWrites.get(peer.target?.key)?.get(msg.operationKey);
    if(!candidate||!canLookUp(peer,candidate)||!stillUnresolved(candidate)||peer.receiptBudget<=0)return;
    const {operationKey,chatId,requestId,callId,digest,fileKey,pageId}=candidate.identity;
    const evidence=msg.error===undefined ? msg.result : rejectedBeforeWrite(msg,candidate.identity)
      ? msg.notApplied : partialResult(msg.partial,candidate.identity,candidate.receipt.operationCount);
    if(msg.chatId!==chatId||msg.requestId!==requestId||msg.callId!==callId||msg.digest!==digest||
      evidence?.fileKey!==fileKey||evidence.pageId!==pageId||
      peer.receiptHints.has(operationKey)||peer.receiptHints.size>=receiptLookupLimit)return;
    peer.receiptHints.add(operationKey);
    // An in-flight lookup may have read "started"; a queued lookup has not read yet.
    queueReceiptLookup(peer,candidate);
  }
  function registerCanvasTarget(peer,msg) {
    const target={fileKey:short(msg.fileKey,160),pageId:short(msg.pageId,120),protocol:msg.protocol};
    target.panelId=panelId(msg.panelId);
    target.pagedReads=msg.pagedReads===1;
    target.key=canvasTargetKey(target);
    target.receiptLookup=msg.receiptLookup===1&&target.fileKey===msg.fileKey&&target.pageId===msg.pageId?1:0;
    const changed=target.key!==peer.target?.key||target.receiptLookup!==peer.target?.receiptLookup;
    peer.target=target;
    if(changed)trace('target',undefined,{connection:alias(peer.connectionId),page:alias(target.key)});
    for (const wait of waitingForCanvas) wait.check();
    if(!changed)return;
    clearReceiptLookup(peer);
    peer.receiptBudget=receiptLookupLimit;
    peer.receiptQueue=target.receiptLookup!==1?[]:[...(unresolvedCanvasWrites.get(target.key)?.values()||[])]
      .filter(stillUnresolved).sort((a,b)=>b.at-a.at).slice(0,receiptLookupLimit);
    nextReceiptLookup(peer);
  }
  function recordPartial(receipt,result){
    receipt.state='partial';
    receipt.result=result;
    // The failing operation may have applied part of its own changes. Nothing
    // after it ran, so unrelated work in the remaining suffix stays available.
    if(receipt.write)receipt.write={...receipt.write,targets:receipt.write.targets.slice(0,result.completedOperations+1)};
  }
  function receiveCanvasReceipt(peer,msg) {
    const lookup=peer.receiptLookup;
    if(!lookup||msg.lookupId!==lookup.lookupId)return;
    const {candidate}=lookup;
    const {chat,receipt,identity,target}=candidate;
    if(!canLookUp(peer,candidate)||!Object.entries(identity).every(([key,value])=>msg[key]===value))return;
    clearReceiptLookup(peer);
    const result=msg.result;
    const partial=msg.state==='partial' && partialResult(result,identity,receipt.operationCount);
    const notApplied=msg.state==='rejected'&&rejectedBeforeWrite(msg,identity);
    if(stillUnresolved(candidate)&&!msg.error&&(notApplied || partial || msg.state==='done'&&result?.fileKey===identity.fileKey&&result.pageId===identity.pageId&&
      Number.isSafeInteger(result.completedOperations)&&result.completedOperations>=1&&result.completedOperations<=100&&
      (receipt.operationCount===undefined||result.completedOperations===receipt.operationCount)&&Array.isArray(result.deliverables))) {
      const {fileKey,pageId}=identity;
      const evidence=notApplied ? {notApplied:true} : {
        result:partial || {fileKey,pageId,deliverables:receiptDeliverables(result.deliverables,fileKey)},
      };
      const {seq,updatedAt}=chat;
      const prior={...receipt};
      receipt.state=notApplied?'failed':partial?'partial':'done';
      receipt.reconciled=true;
      if(partial)recordPartial(receipt,partial);
      let event;
      try {
        event=store.event(chat,'canvas_finished',{
          callId:identity.callId,state:receipt.state,reconciled:true,
          ...evidence,
        },identity.requestId);
      } catch(error) {
        if(chat.seq!==seq)chat.events.pop();
        chat.seq=seq;chat.updatedAt=updatedAt;
        delete receipt.reconciled;delete receipt.result;Object.assign(receipt,prior);
        throw error;
      }
      const candidates=unresolvedCanvasWrites.get(target);
      candidates.delete(identity.operationKey);
      if(!candidates.size)unresolvedCanvasWrites.delete(target);
      broadcast(chat,event);
    }
    nextReceiptLookup(peer);
  }
  function panelId(value) {
    return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
  }
  function canvasRouteFor(binding) {
    const turn=turns.get(binding.chatId);
    const panel=turn?.requestId===binding.requestId && turn.panelId;
    const online=[...peers].filter(p=>p.authenticated && p.readyState===1);
    const file=online.filter(p=>p.target?.fileKey===binding.fileKey);
    // Off-page access is limited to the very panel that took the snapshot.
    // A reopened or older panel can only serve its exact visible page.
    const owner=panel && file.find(p=>p.target.panelId===panel && p.target.protocol===CANVAS_PROTOCOL);
    if(owner)return {peer:owner,pinned:true,state:'ready'};
    const page=file.filter(p=>p.target.pageId===binding.pageId);
    const peer=page.find(p=>p.target.protocol===CANVAS_PROTOCOL);
    if(peer)return {peer,state:'ready'};
    if(page.length)return {state:'incompatible',error:'Figma 插件执行协议不匹配。请更新后关闭并重新打开插件。'};
    if(file.length)return {state:'wrong_page',error:'插件在线，但当前面板未绑定本轮原页面。请切回发送时的原页面。'};
    if(online.some(p=>p.target?.fileKey))return {state:'wrong_file',error:'其他文件的插件在线。请在原文件的原页面打开设计同桌。'};
    return {state:'offline',error:'目标文件的 Figma 插件尚未连接。请在原页面打开设计同桌。'};
  }
  function waitForCanvas(turn,binding,res,expiresAt) {
    return new Promise((resolve,reject)=>{
      function finish(error) {
        waitingForCanvas.delete(wait);
        clearTimeout(timer);
        res.off('close',wait.cancel);
        if(error)reject(error);else resolve();
      }
      const wait={
        turn,
        cancel:()=>finish(Error('本轮画布等待已取消，未发送操作。')),
        check:()=>{const route=canvasRouteFor(binding);if(route.peer||route.state==='incompatible')finish();},
      };
      const timer=setTimeout(finish,Math.min(canvasReconnectMs,expiresAt-Date.now()));
      waitingForCanvas.add(wait);
      res.once('close',wait.cancel);
    });
  }
  // Ask only at a real change of write target. A read-only follow-up in
  // another file must neither change the last write target nor start a new batch.
  async function confirmWriteTarget(turn,res,peer,changed) {
    const {chat,requestId,selection,outputDecisions}=turn;
    if(turn.targetDecision===false || changed.some(item=>outputDecisions.get(item.nodeId)===false))return false;
    const move=turn.priorTarget && !turn.targetDecision && canvasTargetKey(turn.priorTarget)!==canvasTargetKey(selection);
    const edits=changed.filter(item=>!outputDecisions.has(item.nodeId));
    if(!move && !edits.length)return true;
    if(!store.hasCapacity(chat,3))throw Error(quotaError);
    const options=[{optionId:'reject_once',kind:'reject_once',name:edits.length?'保留现稿':'取消'},
      {optionId:'allow_once',kind:'allow_once',name:edits.length?'继续修改':'在这里修改'}];
    const target=[selection.fileName,selection.pageName].filter(Boolean).join(' / ')||'当前页';
    const names=edits.slice(0,3).map(item=>'「'+item.name+'」').join('、')+(edits.length>3?'等作品':'');
    const title=edits.length?names+'已有改动。'+(move?'在「'+target+'」':'')+'基于现稿继续修改？':'改到「'+target+'」制作？';
    const decision=await new Promise(resolve=>{
      const detach=()=>{
        res.off('close',expire);
        peer.off('close',expire);
      };
      const expire=()=>{
        detach();
        if(!turn.permissions.delete(id))return;
        resolve(false);
        if(turnActive(chat,requestId)){
          publish(chat,'permission_resolved',{id,outcome:'cancelled'},requestId);
          resumeTurn(turn);
        }
      };
      res.once('close',expire);
      peer.once('close',expire);
      const id=askPermission(turn,{title},options,true,outcome=>{
        detach();
        resolve(outcome.optionId==='allow_once');
      });
    });
    if(move)turn.targetDecision=decision;
    for(const item of edits)outputDecisions.set(item.nodeId,decision);
    return decision;
  }
  async function executeCanvas(chat,binding,args,callId,res,claimWrite){
    if(!turnActive(chat,binding.requestId))throw Error('本轮任务已结束或终止。');
    if(!args||!validId(callId)||typeof args.description!=='string'||args.description.length>300)throw Error('画布调用参数无效。');
    validateOperations(args.operations);
    const detail={batch:alias(callId),page:alias(canvasTargetKey(binding))};
    const key=operationKey(binding,callId);
    const digest=jsonDigest({binding,operations:args.operations});
    chat.toolReceipts ||= {};
    function replay(previous){if(previous.digest!==digest||previous.requestId!==binding.requestId)throw Error('画布调用 ID 已绑定其他操作。');if(previous.reconciled&&previous.state==='done')throw Error('此操作已核对完成，但原工具输出未保留。请勿重复写入。');if(previous.state==='done')return previous.result;throw Error('此操作结果尚未确认或已失败；请先用新的只读调用回读目标，不要重复写入。');}
    if(chat.toolReceipts[key])return replay(chat.toolReceipts[key]);
    const writes=args.operations.some(modifiesCanvas);
    const turn=turns.get(chat.id);
    if(writes && turn.selection.detached)throw Error('这条消息没有附带画布，不能修改图层。');
    const checkWrite=writes && claimWrite();
    let expiresAt=Date.now()+45000;
    const operations=[];
    for (const operation of args.operations) {
      if (operation.op === 'image' || operation.op === 'replace_image_fill') {
        const { bytes } = await assetBytes(chat, operation.assetId);
        if(bytes.length>MAX_ASSET_BYTES)throw Error('放入画布的图片不能超过 8 MB，请先用本地工具缩小图片。');
        imageType(bytes);
        operations.push({ ...operation, _imageBase64: bytes.toString('base64') });
      } else operations.push(operation);
    }
    if(!turnActive(chat,binding.requestId))throw Error('本轮任务已结束或终止。');
    if(chat.toolReceipts[key])return replay(chat.toolReceipts[key]);
    if(Date.now()>=expiresAt)throw Error('画布请求准备超时，未发送操作。');
    let route=canvasRouteFor(binding);
    trace('route',binding.requestId,{...detail,status:route.state});
    if(!route.peer && route.state!=='incompatible' && !res.destroyed){
      await waitForCanvas(turn,binding,res,expiresAt);
      route=canvasRouteFor(binding);
      trace('reconnect',binding.requestId,{...detail,status:route.state});
    }
    if(res.destroyed||!turnActive(chat,binding.requestId)||Date.now()>=expiresAt)throw Error('画布请求已失效，未发送操作。');
    if(chat.toolReceipts[key])return replay(chat.toolReceipts[key]);
    const {peer,pinned}=route;
    if(!peer)throw Error(route.error+' 本批未发送。恢复后先用 figma_operations 只读检查。');
    if (!peer.target.pagedReads && operations.some(op=>op.offset!==undefined ||
        Array.isArray(op.fields) && op.fields.some(field=>AXIS_SIZING_FIELDS.includes(field)))) {
      throw Error('当前面板不支持分页或布局轴读取，整批未发送。请更新面板，或缩小检索范围并仅使用基础字段。');
    }
    if(writes && turn.checkingDelivery)throw Error('正在读取原稿，未重复写入。');
    const identity=writes && canvasWriteIdentity(binding,args.operations);
    if(identity){
      // Before target fingerprints were stored we can still match an exact
      // retry by hashing it against the original binding, even after restart.
      for(const old of unresolvedCanvasWrites.get(identity.page)?.values()??[]){
        if(old.chat!==chat || old.receipt.write || !stillUnresolved(old))continue;
        const digest=jsonDigest({binding:old.binding,operations:args.operations});
        if(digest===old.receipt.digest)throw Error('上次修改仍在等待画布回执，未重复发送。');
      }
      const prior=priorCanvasWrite(chat,identity,turn.batchId);
      if(prior)return prior;
    }
    let write;
    if(writes && (chat.delivery || chat.savedDeliveries ||
      turn.priorTarget && canvasTargetKey(turn.priorTarget)!==canvasTargetKey(binding))){
      turn.checkingDelivery=true;
      const active=()=>{
        checkWrite();
        if(res.destroyed || !turnActive(chat,binding.requestId) || Date.now()>=expiresAt || canvasRouteFor(binding).peer!==peer)
          throw Error('页面已断开或操作已停止，未修改原稿。');
      };
      try {
        write=await deliveryWrite(chat,binding,operations,turn.batchId,turn.checkedOutputs,{
          active,read:operations=>executeCanvas(chat,binding,{operations,description:'查看原稿'},randomUUID(),res),
        });
        active();
        // Waiting for the user is not canvas execution time. A cancelled or
        // disconnected request still cannot dispatch after the decision.
        const waitingSince=Date.now();
        if(!await confirmWriteTarget(turn,res,peer,write.changed))throw Error('未获准修改，已保留现稿。');
        expiresAt+=Date.now()-waitingSince;
        active();
        const prior=priorCanvasWrite(chat,identity,turn.batchId);
        if(prior)return prior;
      } finally {
        turn.checkingDelivery=false;
        store.save(chat);
      }
    }
    if(writes)checkWrite();
    for(const plan of write?.plans??[])if(invalidateDelivery(plan,write.targets)){
      if(!publish(chat,'delivery',deliverySummary(plan),binding.requestId))throw Error(chat.limitError);
    }
    chat.toolReceipts[key]={requestId:binding.requestId,digest,state:'pending',peerConnectionId:peer.connectionId,
      expiresAt,operationCount:operations.length,...(identity && {write:{...identity,batchId:write?.plan?.startSeq}})};
    store.save(chat);
    turn.canvasPeers.add(peer);
    if(!publish(chat,'canvas_started',{callId,description:args.description,binding,expiresAt,writes,batchId:write?.plan?.startSeq??null},binding.requestId)){chat.toolReceipts[key].state='failed';store.save(chat);throw Error(chat.limitError);}
    return new Promise((resolve,reject)=>{
      // Include reconnect time and leave room to return the result within the MCP client's 60 s deadline.
      const timer=setTimeout(()=>loseCanvasCall(key,'画布回执超时，结果不确定。请先回读。'),expiresAt-Date.now()+12000);
      const exports=new CanvasExports(chat,operations,()=>canvasCalls.has(key)&&turnActive(chat,binding.requestId)&&Date.now()<expiresAt);
      canvasCalls.set(key,{peer,chat,binding,callId,digest,writes,resolve,reject,timer,exports,startedAt:Date.now()});
      trace('dispatch',binding.requestId,{...detail,connection:alias(peer.connectionId),writes});
      peer.send(JSON.stringify({type:'canvas_call',operationKey:key,callId,digest,operations,binding,expiresAt,pinned}));
    });
  }
  function loseCanvasCall(key,message){
    const call=canvasCalls.get(key);
    if(!call)return;
    trace('receipt_unknown',call.binding.requestId,{batch:alias(call.callId),ms:Date.now()-call.startedAt});
    clearTimeout(call.timer);canvasCalls.delete(key);
    void call.exports.close();
    markCanvasUnknown(call,key,message);
  }
  function markCanvasUnknown(call,key,message){
    call.chat.toolReceipts[key].state='unknown';store.save(call.chat);
    publish(call.chat,'canvas_finished',{callId:call.callId,state:'unknown',error:message},call.binding.requestId);
    call.reject(Error(message));
    if(!call.writes)return;
    const candidate=rememberCanvasWrite(call.chat,call.binding,call.callId,Date.now());
    if(candidate)for(const peer of peers)if(canLookUp(peer,candidate)&&peer.receiptBudget>0)queueReceiptLookup(peer,candidate);
  }
  const registration=(startedAt,transport)=>({transport,durationMs:Math.round(performance.now()-startedAt)});
  const registrationFailure=(startedAt,error,reason)=>Object.assign(error,{mcpRegistration:{...registration(startedAt,null),reason}});
  const unknownRegistration=startedAt=>registrationFailure(startedAt,Error('无法确认豆包原生 MCP 工具目录已就绪，本轮未发送。'),'readiness-unknown');
  const openSession=(client,sessionId,workspace,mcpServers)=>sessionId
    ? client.load(sessionId,workspace,mcpServers) : client.create(workspace,mcpServers);
  async function registerNative(connection,chat,workspace,sessionId,startedAt,checkCurrent){
    const configDir=path.join(mcpRoot,chat.id);
    fs.mkdirSync(configDir,{recursive:true,mode:0o700});
    const readyFile=path.join(configDir,'.ready-'+randomUUID());
    fs.writeFileSync(readyFile,'',{mode:0o600,flag:'wx'});
    const marker=()=>{try{return fs.readFileSync(readyFile,'utf8');}catch{return null;}};
    const {client}=connection;
    try{
      await client.start();
      checkCurrent();
      try{
        const info=await openSession(client,sessionId,workspace,[{name:'vizzie-figma',command:process.execPath,args:[mcpStdio,chat.id,mcpRoot,readyFile,connection.id],env:[]}]);
        return {info,mcp:marker()==='ready'?registration(startedAt,'native'):null};
      }catch(error){
        checkCurrent();
        throw registrationFailure(startedAt,error,acpRegistrationFailure(error));
      }
    }finally{
      try{fs.rmSync(readyFile,{force:true});}catch{/* This marker carries no credentials. */}
    }
  }
  function retireStandby(slot=standby) {
    if(!slot)return;
    if(!slot.retired){
      clearTimeout(slot.timer);
      slot.accountCheck?.abort();
      slot.retired=closeConnection(slot.connection).finally(()=>{if(standby===slot)standby=null;});
      slot.stop();
    }
    return slot.retired;
  }
  function invalidatePrewarm() {
    prewarmEpoch++;
    return retireStandby();
  }
  function focusChat(chatId) {
    history.schedule(store.get(chatId));
    if(recentChatId===chatId)return;
    recentChatId=chatId;
    void invalidatePrewarm();
  }
  function primeConnection(turn) {
    const {chat,sessionId}=turn;
    if(!prewarm||standby||!healthy||closing||maintenanceUntil>Date.now()||turn.prewarmEpoch!==prewarmEpoch||
      chat.id!==recentChatId||store.chats.get(chat.id)!==chat||!store.hasCapacity(chat,8))return;
    const workspace=chat.cwd;
    const startedAt=performance.now();
    let connection;
    try{connection=createConnection(workspace,'warm-'+randomUUID(),true);}catch{return;}
    const slot={chat,sessionId,workspace,connection,expiresAt:startedAt+prewarmTtlMs};
    slot.stopped=new Promise(resolve=>{slot.stop=resolve;});
    standby=slot;
    slot.timer=setTimeout(()=>void retireStandby(slot),prewarmTtlMs);
    slot.timer.unref();
    const checkStandby=()=>{
      if(slot.retired||connection.disconnected)throw Error('预热连接已关闭。');
    };
    slot.preparing=(async()=>{
      if(!identity){
        slot.accountCheck=new AbortController();
        const currentUser=await account(binary,false,slot.accountCheck.signal);
        slot.accountCheck=null;
        if(currentUser!==userId)throw Error('豆包账号已切换。');
      }
      checkStandby();
      const {info,mcp}=await registerNative(connection,chat,workspace,sessionId,startedAt,checkStandby);
      checkStandby();
      if(!info||!mcp||info.sessionId&&info.sessionId!==sessionId)throw unknownRegistration(startedAt);
      return slot.ready={info,mcp};
    })().catch(()=>{void retireStandby(slot);});
  }
  async function claimStandby(turn, workspace) {
    const slot=standby;
    if(!slot)return;
    if(store.chats.get(slot.chat.id)!==slot.chat){await retireStandby(slot);return;}
    if(slot.chat!==turn.chat)return;
    if(slot.retired||slot.expiresAt<=performance.now()||slot.workspace!==workspace||
      slot.sessionId!==turn.chat.sessionId||turn.prewarmEpoch!==prewarmEpoch){
      await retireStandby(slot);
      return;
    }
    standby=null;
    attachConnection(turn,slot.connection);
    turn.sessionId=slot.sessionId;
    turn.warmSlot=slot;
    const prewarmState=slot.ready?'ready':'joined';
    try{
      const prepared=slot.ready??await Promise.race([slot.preparing,slot.stopped]);
      if(slot.retired||!prepared||slot.expiresAt<=performance.now()){
        await retireStandby(slot);
        return;
      }
      return {...prepared,prewarmState};
    }finally{
      clearTimeout(slot.timer);
      turn.warmSlot=null;
    }
  }
  async function ensure(turn,readTextFile,checkCancelled){
    const {chat,requestId}=turn;
    const startedAt=performance.now();
    const register=sessionId=>{
      const native=createConnection(chat.cwd,requestId,readTextFile);
      attachConnection(turn,native);
      return registerNative(native,chat,chat.cwd,sessionId,startedAt,checkCancelled);
    };
    let previous=chat.sessionId, prepared;
    try { prepared=await register(previous); }
    catch(error){
      if(error.code!==-32002 || error.message!=='Resource not found' || !error.mcpRegistration ||
          historyOnlyError(error) || !onlyRejectedPrompts(chat))throw error;
      await closeConnection(turn.connection);
      checkCancelled();
      previous=undefined;
      prepared=await register();
    }
    const {info,mcp}=prepared;
    const sessionId=previous||info?.sessionId;
    if(!info||typeof sessionId!=='string'||!sessionId||info.sessionId&&info.sessionId!==sessionId)throw unknownRegistration(startedAt);
    if([...store.chats.values()].some(other=>other!==chat&&other.sessionId===sessionId))throw Error('此豆包会话已绑定到设计同桌的其他对话。');
    // Save a known native ID even when the catalog could not be verified.
    chat.sessionId=sessionId;
    store.save(chat);
    if(!mcp)throw unknownRegistration(startedAt);
    turn.sessionId=sessionId;
    return {info,mcp};
  }
  async function configureTurn(turn,info,modelId,effort,mode,checkCancelled){
    const {client}=turn.connection;
    let config=await client.configure(turn.sessionId,'model',modelId);
    checkCancelled();
    if(effort){
      config=await client.configure(turn.sessionId,'effort',effort);
      checkCancelled();
    }
    if(config.configOptions.find(o=>o.id==='model')?.currentValue!==modelId||(effort && config.configOptions.find(o=>o.id==='effort')?.currentValue!==effort))throw Error('未能应用所选模型或思考深度，消息未发送。');
    const permissionOption=info.configOptions?.find(o=>o.id==='_permissions');
    if(permissionOption){
      if(!permissionOption.options.some(o=>o.value===mode))throw Error('豆包不支持所选权限，请在运行设置中重新选择。');
      const result=await client.configure(turn.sessionId,'_permissions',mode);
      if(result.configOptions.find(o=>o.id==='_permissions')?.currentValue!==mode)throw Error('未能应用所选权限，消息未发送。');
    }else if(mode!=='ask_always')throw Error('当前豆包版本不支持所选权限。请更新豆包工作，或选择「每次询问」。');
    checkCancelled();
    if(turn.connection.disconnected)throw turn.connection.disconnected;
    if(permissionOption)turn.chat.permissionMode=mode;
    turn.chat.model=modelId;turn.chat.effort=effort;
  }
  async function checkAccount(signal) {
    if (identity) return;
    const currentUser = await account(binary, false, signal).catch(() => {
      void invalidatePrewarm();
      throw Object.assign(Error('无法确认豆包当前登录身份。请在豆包工作中确认已登录后重试。'), { accountIssue: 'account_unavailable' });
    });
    if(currentUser!==userId){
      void invalidatePrewarm();
      throw Object.assign(Error('豆包账号已切换。请重启本机连接器，再重新打开插件。'), { accountIssue: 'account_changed' });
    }
  }
  async function resolveTurnSkill(skillPackage, body) {
    const { team: discovered, managed } = await teamCatalog(skillPackage);
    const team = applySkillMinimum(discovered, body.minimumSkillVersion);
    if (team.status === 'outdated') throw Error(team.message);
    const pkg = team.packages[0], selected = pkg?.skills.find(item => item.name === body.skill);
    if (!['ready', 'partial'].includes(team.status) || !selected?.available || !selected.verified) {
      throw Error(selected?.reason || team.message || '所选技能暂不可用，请刷新后重新选择。');
    }
    if ((body.expectedSkillSource && body.expectedSkillSource !== pkg.source) ||
        (body.expectedTeamVersion && body.expectedTeamVersion !== pkg.version) ||
        (body.expectedSkillHash && body.expectedSkillHash !== selected.packageHash)) {
      throw Error('所选技能已更新，请刷新后重新发送。');
    }
    return { managed, pkg, selected };
  }
  const foreground = () => [...turns.values()].filter(turn => !turn.waitingHistory);
  async function run(turn,body,files){
    let result,error,rejected=false,canPrewarm=false;
    const {chat,requestId,skillPackage,selection}=turn;
    const checkCancelled=()=>{if(chat.cancelRequested||chat.requestId!==requestId)throw Object.assign(Error('会话准备期间已终止，本轮没有发送给豆包。'),{cancelledBeforePrompt:true});};
    try{
      const cancelled = new Promise(resolve => { turn.stopWaiting = resolve; });
      await history.waitForPrevious(turn, cancelled);
      checkCancelled();
      while (turn.waitingHistory && foreground().length >= 4) {
        await Promise.race([cancelled, ...foreground().map(item => item.done)]);
        checkCancelled();
      }
      turn.waitingHistory = false;
      if (!healthy) {
        await Promise.race([recoverDiscovery(), cancelled]);
        checkCancelled();
        if (!healthy) throw Error('豆包尚未就绪，请确认已登录后刷新。');
      }
      if(!identity)await checkAccount();
      checkCancelled();
      const ownedWorkspace=path.join(store.root,'workspaces',chat.id);
      const chatWorkspace=chat.cwd||(chat.sessionId?cwd:ownedWorkspace);
      // Older sessions share a workspace. Keep optional layer metadata without
      // depositing any new previews or uploaded files in that shared directory.
      if(chatWorkspace===cwd)files=files.filter(file=>file.nodeId===undefined);
      const filesPresent=files.length>0;
      const checkInputWorkspace=()=>{
        if(filesPresent && (chatWorkspace!==ownedWorkspace ||
            fs.realpathSync(chatWorkspace)!==path.join(fs.realpathSync(store.root),'workspaces',chat.id))){
          throw Error('请在新对话中添加附件。');
        }
      };
      fs.mkdirSync(chatWorkspace,{recursive:true,mode:0o700});
      checkInputWorkspace();
      if(chatWorkspace===ownedWorkspace||chatWorkspace===cwd)removeManagedInstructions(store.root,chatWorkspace);
      chat.cwd=chatWorkspace;
      const inputs=await saveInputs(chat,files);
      files = null;
      turn.resources=new Map();
      const python=await installedPython(root);
      checkCancelled();
      const modelId=body.model||chat.model||preferred.model;const model=catalog.find(m=>m.id===modelId);
      if(!model)throw Error('所选模型已不可用，请重新选择。');
      const efforts=Array.isArray(model.efforts)?model.efforts:[];
      const effort=efforts.length
        ? body.effort||(chat.model===modelId && chat.effort)||(efforts.includes('medium')?'medium':model.default_effort||efforts[0])
        : undefined;
      if(efforts.length && !efforts.includes(effort))throw Error('这个模型不支持所选思考深度，请在运行设置中重新选择。');
      const mode=body.permissionMode||chat.permissionMode||'ask_always';
      // Pasting a known enterprise command must go through the same checks as
      // picking it. The pasted text itself is forwarded unchanged.
      const typed = !body.skill && /^\s*\/([\w.-]+)(?=\s|$)/.exec(body.prompt)?.[1];
      const catalogEntry = typed && await nativeCatalog();
      const pasted = typed && Object.hasOwn(catalogEntry?.skills ?? {}, typed);
      const requested = pasted ? { ...body, skill:typed } : body;
      const teamName = pasted ? catalogEntry.name : skillPackage;
      let selectionSource, generalSelection;
      if (requested.skill) {
        const native = await nativeCatalog();
        const explicitTeam = pasted || requested.expectedSkillScope === 'plugin' || Boolean(requested.expectedTeamVersion || requested.expectedSkillHash);
        const explicitGeneral = requested.expectedSkillScope === 'other';
        const isNativeSkill = Boolean(native?.skills && Object.hasOwn(native.skills, requested.skill));
        let handledAsTeam = false;
        const excludedNames = new Set(Object.keys(native?.skills ?? {}));
        if (explicitTeam || isNativeSkill) {
          const { managed, pkg, selected } = await resolveTurnSkill(teamName, requested);
          selectionSource={source:pkg.source,snapshot:pkg.snapshot,version:pkg.version,hash:selected.packageHash};
          if (managed) await bindTeamWorkspace(chatWorkspace, await knowledge.installed(), knowledge.paths);
          handledAsTeam = true;
        } else if (skillPackage) {
          const { team, managed } = await teamCatalog(skillPackage);
          for (const pkg of team.packages || []) {
            for (const item of pkg?.skills || []) excludedNames.add(item.name);
          }
          const inTeam = excludedNames.has(requested.skill);
          if (inTeam && explicitGeneral) throw Error('所选团队技能暂不可用，请刷新后重试。');
          if (inTeam || !explicitGeneral) {
            if (inTeam) {
              const { managed: teamManaged, pkg, selected } = await resolveTurnSkill(skillPackage, requested);
              selectionSource={source:pkg.source,snapshot:pkg.snapshot,version:pkg.version,hash:selected.packageHash};
              if (teamManaged || managed) await bindTeamWorkspace(chatWorkspace, await knowledge.installed(), knowledge.paths);
              handledAsTeam = true;
            }
          }
        }
        if (!handledAsTeam) {
          if (excludedNames.has(requested.skill)) throw Error('所选团队技能暂不可用，请刷新后重试。');
          const generalSkills = await discoverSkills(userId, commands.get(discovery.sessionId) || [], undefined, excludedNames);
          const match = generalSkills.find(item => item.name === requested.skill && item.available && item.verified);
          if (!match || (requested.expectedSkillKey && match.key !== requested.expectedSkillKey)) {
            throw Error('所选技能已变化或已停用，请刷新后重新选择。');
          }
          generalSelection = { key: match.key, excludedNames };
        }
      }
      checkCancelled();
      const waitingSince=performance.now();
      let prepared=await claimStandby(turn,chatWorkspace);
      let waitMs=Math.round(performance.now()-waitingSince);
      if(prepared){
        try{
          checkCancelled();
          await configureTurn(turn,prepared.info,modelId,effort,mode,checkCancelled);
        }catch{
          await closeConnection(turn.connection);
          prepared=null;
        }
      }
      if(!prepared){
        checkCancelled();
        if(turn.connection&&!identity)await checkAccount();
        checkCancelled();
        prepared=await ensure(turn,inputs.attachments.length>0,checkCancelled);
        waitMs=Math.round(performance.now()-waitingSince);
        checkCancelled();
        await configureTurn(turn,prepared.info,modelId,effort,mode,checkCancelled);
      }
      // Opening a session can refresh or remove embedded skills.
      if (selectionSource) {
        const { pkg, selected } = await resolveTurnSkill(teamName, requested);
        if (pkg.source !== selectionSource.source || pkg.snapshot !== selectionSource.snapshot ||
            pkg.version !== selectionSource.version || selected.packageHash !== selectionSource.hash) {
          throw Error('所选技能已更新，请刷新后重新发送。');
        }
        checkCancelled();
      } else if (generalSelection) {
        const generalSkills = await discoverSkills(userId, commands.get(discovery.sessionId) || [], undefined, generalSelection.excludedNames);
        const match = generalSkills.find(item => item.name === requested.skill && item.available && item.verified);
        if (!match || match.key !== generalSelection.key) {
          throw Error('所选技能已变化或已停用，请刷新后重新选择。');
        }
        checkCancelled();
      }
      checkInputWorkspace();
      const blocks=await attachmentBlocks(chat,inputs.attachments,turn.resources);
      checkCancelled();
      const {fileKey,pageId,nodes}=selection;
      const binding={chatId:chat.id,requestId,sessionId:turn.sessionId,fileKey,pageId,nodes:nodes.map(({id})=>({id}))};
      chat.binding=binding;
      const capability=randomBytes(32).toString('hex');
      const connectionId=turn.connection.id;
      turn.mcpConfig=mcpConfigFile(mcpRoot,chat.id,connectionId);
      turn.mcpHash=sha256(capability);
      mcpScopes.set(turn.mcpHash,{chat,turn,binding,selection,selectionImages:inputs.selectionImages,python});
      fs.writeFileSync(turn.mcpConfig,JSON.stringify({
        url:`http://127.0.0.1:${server.address().port}/mcp`,token:capability,requestId,chatId:chat.id,connectionId,
      }),{mode:0o600,flag:'wx'});
      chat.state='running';
      const attachments=inputs.attachments.map(({id,name,mimeType,bytes})=>({id,name,mimeType,bytes}));
      const text = userText(body);
      publish(chat,'started',{attachments,sessionId:turn.sessionId,
        ...(turn.verifyHistory ? { verifyHistory: true } : {}), ...(body.skill ? { sentText: text } : {}),
        model:modelId,modelName:model.name,effort,permissionMode:chat.permissionMode,binding,mcpRegistration:{...prepared.mcp,prewarmHit:!!prepared.prewarmState,prewarmState:prepared.prewarmState||'cold',waitMs}});
      checkCancelled();
      const interruption = new Promise((_, reject) => { turn.rejectPrompt = reject; });
      turn.prompted=true;
      refreshPromptTimeout(turn);
      result=await Promise.race([interruption, turn.connection.client.prompt(turn.sessionId,text,blocks)]);
    }catch(cause){
      error=cause;
      if(historyOnlyError(cause))chat.historyOnly=true;
      rejected=turn.prompted && !turn.executionSeen && !turn.disconnected && !chat.cancelRequested &&
        (cause.code===-32602 || chat.historyOnly===true);
      if(!turn.prompted)try{checkCancelled();}catch(cancelled){error=cancelled;}
    }finally{
      clearTimeout(turn.idleTimer);
      clearTimeout(turn.cancelTimer);
    }
    try{
      chat.state='finishing';
      turn.prompted=false;
      const revoked=revoke(turn);
      const closed=await closeConnection(turn.connection);
      const canvasStopped=await revoked;
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : undefined;
      let terminalState;
      if (turn.disconnected) terminalState = 'interrupted';
      else if (error?.cancelledBeforePrompt || stopReason === 'cancelled') terminalState = 'cancelled';
      else if (!error && stopReason === 'end_turn') terminalState = 'done';
      else {
        terminalState = 'failed';
        if (!error) error = Error(stopReason === 'refusal' ? '豆包拒绝了本轮请求。'
          : ['max_tokens', 'max_turn_requests'].includes(stopReason) ? '豆包已达到本轮处理上限。'
          : '豆包未返回可确认的结束状态。');
      }
      chat.replyFiles ||= {};
      chat.replyFiles[requestId]=await recordReplyFiles(store.root,chat,requestId,terminalState).catch(()=>[]);
      chat.state=terminalState;
      chat.requests[requestId].state=chat.state;
      const checkingReply = store.hasCapacity(chat, 3) && history.pendingReply(chat, requestId, terminalState, stopReason);
      publish(chat,'finished',{state:chat.state,stopReason,...checkingReply,
        ...(rejected?{rejected:true}:{}),...(chat.historyOnly?{historyOnly:true}:{}),
        error:turn.disconnected?.message||error?.message,mcpRegistration:error?.mcpRegistration,...(!canvasStopped?{canvasOutcome:'unknown',warning:'画布撤销没有得到回执，请先回读结果。'}:{})},requestId);
      canPrewarm=closed===true&&canvasStopped&&!!result&&['done','cancelled'].includes(terminalState);
    }finally{
      if(turns.get(chat.id)===turn)turns.delete(chat.id);
    }
    if(canPrewarm)primeConnection(turn);
    history.schedule(chat);
    if(!identity&&chat.cwd)void nativeSessionForWorkspace(binary,chat.cwd).then(nativeId=>{if(nativeId){chat.nativeSessionId=nativeId;publish(chat,'session',{nativeSessionId:nativeId},requestId);}}).catch(()=>{});
  }
  // The installer approves only a digest. The verifier stays in the initiating plugin.
  let setupApproval;
  async function handleRequest(req,res){
    const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    if (closing || !server.listening) {
      res.setHeader('Connection','close');
      return send(503,{error:'本机连接器正在重启。'});
    }
    const host=req.headers.host;const origin=req.headers.origin;
    if(!['127.0.0.1:'+server.address().port,'localhost:'+server.address().port].includes(host)||origin&&!origins.has(origin))return send(403,{error:'来源不匹配。'});
    if(origin)res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
    if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Headers',`Authorization, Content-Type, ${skillPackageHeader}`);res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');res.setHeader('Access-Control-Allow-Private-Network','true');return send(200,{});}
    if(req.url==='/health'&&req.method==='GET')return send(200,{product:'vizzie-deskmate',version:VERSION,connected:healthy,maintenance:maintenanceUntil>Date.now(),...(starting ? {starting:true,issue:startupIssue} : {})});
    // These routes use the installation and pairing token only. Account data
    // stays unavailable until the CLI has verified the current user.
    if (starting && !['/connector-update','/connector-release','/maintenance'].includes(req.url)) {
      if (!equal(req.headers.authorization,'Bearer '+token)) return send(401,{error:'请确认本机连接授权。'});
      if (startupIssue) return send(503,{issue:startupIssue,error:'正在等待豆包更新。'});
      return send(503,{issue:'doubao_starting',error:'连接器正在等待豆包工作就绪，请检查网络和登录状态。'});
    }
    if (req.url === '/setup/claim' && req.method === 'POST') {
      const verifier = /^Setup ([0-9a-f]{64})$/.exec(req.headers.authorization || '')?.[1];
      if (!verifier) return send(401, { error: '无效的连接请求。' });
      if (!setupApproval || Date.now() >= setupApproval.expiresAt ||
          !equal(setupApproval.challenge, sha256(verifier))) {
        return send(202, { pending: true });
      }
      setupApproval = undefined;
      return send(200, { token });
    }
    if(req.url==='/mcp'){
      const supplied=String(req.headers.authorization||'').replace(/^Bearer /,'');
      const hash=sha256(supplied);
      const scope=mcpScopes.get(hash);
      const active=()=>scope&&mcpScopes.get(hash)===scope&&scope.turn.prompted&&turnActive(scope.chat,scope.binding.requestId);
      if(!active()||req.headers['x-vizzie-request-id']!==scope.binding.requestId)return send(401,{error:'本轮 MCP 连接已过期。'});
      if(req.method!=='POST')return send(405,{error:'Only POST is supported.'});
      try{
        let size=0;
        const chunks=[];
        for await(const chunk of req){
          size+=chunk.length;
          if(size>256*1024)throw Error('MCP request too large.');
          chunks.push(chunk);
        }
        if(!active())return send(401,{error:'本轮 MCP 连接已过期。'});
        const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if(body.method==='tools/call')scope.turn.executionSeen=true;
        const {chat,binding,selection,selectionImages,python,turn}=scope;
        const {requestId}=binding;
        refreshPromptTimeout(turn);
        const checkActive=()=>{if(!active())throw Error('本轮 MCP 连接已过期。');};
        await handleMcp(req,res,body,{
          context:nodeId=>{
            const {peer,state}=canvasRouteFor(binding);
            return {...figmaContext(selection,selectionImages,nodeId),liveCanvas:state,
              ...(peer?{pagedReads:peer.target.pagedReads}:{})};
          },
          delivery:async args=>{
            if(turn.selection.detached && args.action!=='status')throw Error('未附带画布时只能查看已有作品。');
            if(turn.checkingDelivery || [...canvasCalls.values()].some(call=>call.chat===chat && call.writes))
              throw Error('请等待本批画布操作返回后再核验。');
            turn.checkingDelivery=true;
            try {
              const result=await trackDelivery(chat,binding,args,{
                active:checkActive,
                read:operations=>executeCanvas(chat,binding,{operations,description:'核验画布成品'},randomUUID(),res),
                save:plan=>{
                  checkActive();
                  selectDelivery(chat,plan);
                  if(!publish(chat,'delivery',deliverySummary(plan),requestId))throw Error(chat.limitError);
                },
              });
              if(args.action!=='status')turn.batchId=result.batchId;
              return result;
            } finally {turn.checkingDelivery=false;}
          },
          runtime:{workspace:chat.cwd,...(python?{python}:{})},
          checkActive,
          execute:(args,callId)=>withNativeOperation(turn,args,
            claim=>executeCanvas(chat,binding,args,callId,res,claim)),
          observe:data=>{
            if(data.name && ['figma_context','figma_operations','figma_delivery'].includes(data.name))
              trace('mcp',requestId,{tool:data.name,transport:'native'});
            publish(chat,'mcp',data,requestId);
          },
          publish:async file=>{
            const asset=await publishImage(chat,file);
            checkActive();
            return showImage(chat,asset,requestId,'published');
          },
          deliver:async file=>{
            const reference=await verifyReplyFile(store.root,chat,requestId,file);
            checkActive();
            const prior=chat.events.findLast(e=>e.kind==='file'&&e.requestId===requestId&&e.data.path===reference.path);
            if(prior?.data.version?.digest!==reference.version.digest){
              if(!publish(chat,'file',reference,requestId))throw Error(chat.limitError);
            }
            return {name:reference.name,path:reference.path};
          },
        });
        if(active())refreshPromptTimeout(turn);
      }catch(error){if(!res.headersSent)send(400,{error:error.message});else res.end();}
      return;
    }
    if(!equal(req.headers.authorization,'Bearer '+token))return send(401,{error:'连接授权失效，请重新准备。'});
    const skillPackage = req.headers[skillPackageHeader.toLowerCase()];
    if (skillPackage !== undefined && (typeof skillPackage !== 'string' || !skillPackagePattern.test(skillPackage))) {
      return send(400, { error: '团队技能包标识无效。' });
    }
    try{
      const url=new URL(req.url,'http://localhost');
      if(url.pathname==='/connector-release'){
        if(req.method!=='GET')return send(405,{error:'此操作不可用。'});
        if(url.search)return send(400,{error:'发行查询请求无效。'});
        try{return send(200,await fetchConnectorCatalog());}
        catch{return send(503,{error:'无法读取正式版本。'});}
      }
      let body={};
      if(req.method==='POST'){let size=0,chunks=[];for await(const c of req){size+=c.length;if(size>24*1024*1024)throw Error('消息内容过大，请减少附件或选中的图层再发送。');chunks.push(c);}body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}
      if (req.url === '/setup/approve' && req.method === 'POST') {
        if (origin) return send(403, { error: '仅支持本机安装助手。' });
        if (typeof body?.challenge !== 'string' || !/^[0-9a-f]{64}$/.test(body.challenge)) {
          return send(400, { error: '无效的连接请求。' });
        }
        setupApproval = { challenge: body.challenge, expiresAt: Date.now() + 10 * 60_000 };
        return send(200, { approved: true });
      }
      if (url.pathname === '/team-plugin/config') {
        if (req.method !== 'POST' || !skillPackage) return send(400, { error: '缺少团队插件配置。' });
        try { syncNativeConfig(nativeFile, skillPackage, body); }
        catch { return send(409, { error: '团队配置同步失败，请联系管理员检查组织插件版本。' }); }
        enterpriseConfigured = true;
        return send(200, await capabilities(skillPackage));
      }
      if (url.pathname === '/team-plugin/sync') {
        if (req.method !== 'POST' || !skillPackage || !body || Object.getPrototypeOf(body) !== Object.prototype ||
            Object.keys(body).some(key=>key!=='allowGreeting' || body[key]!==true)) {
          return send(400, {error:'技能同步请求无效。'});
        }
        if (teamSync || closing || maintenanceUntil > Date.now() || knowledge?.switching() || updater.status().phase === 'installing') {
          return send(409, {error:'连接器正在同步或更新，请稍后重试。'});
        }
        const controller = teamSync = new AbortController();
        const abort = () => controller.abort();
        res.once('close', abort);
        const timeout = setTimeout(abort, 75_000);
        try {
          const initial = await capabilities(skillPackage);
          if (initial.team.issue === 'account_unavailable') return send(200, initial);
          if (!initial.teamSyncProtocol) return send(404, {error:'当前团队不支持自动同步。'});
          if (initial.team.status !== 'missing' && !(initial.team.status === 'unavailable' &&
              (!initial.team.issue || ['disabled','syncing'].includes(initial.team.issue)))) return send(200, initial);
          controller.signal.throwIfAborted();
          const allowGreeting=body.allowGreeting===true && retrySyncPackage===skillPackage;
          retrySyncPackage=undefined;
          const result=await syncTeamSkills({
            allowGreeting,
            client: acpFactory({binary, cwd, ...preferred, sessionSetupTimeoutMs:30_000}), cwd,
            readTeam: async () => (await teamCatalog(skillPackage)).team,
            checkAccount: () => checkAccount(controller.signal), signal: controller.signal,
          });
          controller.signal.throwIfAborted();
          const next=await capabilities(skillPackage);
          if (result?.canRetryTeamSync && next.team.status==='missing' && !next.team.issue) {
            retrySyncPackage=skillPackage;
            next.canRetryTeamSync=true;
          }
          return send(200,next);
        } catch (error) {
          if (res.destroyed) return;
          if (error.accountIssue) throw error;
          return send(503, {error:'未能完成技能同步，请稍后重试。'});
        } finally {
          res.off('close', abort);
          clearTimeout(timeout);
          teamSync = undefined;
        }
      }
      if(url.pathname==='/team-plugin/check' || url.pathname==='/team-plugin/update'){
        if(!isManaged(skillPackage))return send(404,{error:'此团队尚未配置知识服务。'});
        await checkAccount();
        if(url.pathname==='/team-plugin/check'){
          if(req.method!=='POST' || !body || Object.keys(body).some(k=>k!=='login') || body.login!==undefined&&typeof body.login!=='boolean')return send(400,{error:'知识包检查请求无效。'});
          return send(200,await knowledge.check(body.login===true));
        }
        if(req.method==='GET')return send(200,knowledge.status());
        if(req.method!=='POST' || !body || typeof body.version!=='string' || Object.keys(body).some(k=>!['version','login'].includes(k)) || body.login!==undefined&&typeof body.login!=='boolean')return send(400,{error:'知识包更新请求无效。'});
        return send(202,knowledge.start(body.version,{login:body.login===true}));
      }
      if(url.pathname==='/connector-update/open'){
        if(req.method!=='POST')return send(405,{error:'此操作不可用。'});
        if(!body || Object.keys(body).length!==1 || !['doubaoWork','storage'].includes(body.destination))return send(400,{error:'未知的更新操作。'});
        try {await openUpdateDesktop(body.destination);return send(200,{opened:true});}
        catch {return send(503,{error:body.destination==='storage'?'请从系统设置打开存储空间。':'请从电脑上打开豆包工作。'});}
      }
      if(url.pathname==='/connector-update'){
        try {
          const receipt = status => ({ ...status, updateProtocol: 2, backgroundUpdate: canAutoUpdate(),
            ...(starting && { installed: { version: VERSION, releaseManifestProtocol: 1 }, startupIssue }) });
          if(req.method==='GET')return send(200,receipt(updater.status()));
          if(req.method!=='POST')return send(405,{error:'此操作不可用。'});
          if(!body || typeof body.version!=='string' || Object.keys(body).some(k=>k!=='version'&&k!=='recovery'&&k!=='automatic') ||
             (Object.hasOwn(body,'automatic')&&(body.automatic!==true||port===4332||body.recovery)) ||
             (Object.hasOwn(body,'recovery')&&!validRecovery(body.recovery))) return send(400,{error:'更新请求无效。'});
          const busy = closing || maintenanceUntil > Date.now() ||
            (!starting && (!!teamSync || hasActiveChats() || knowledge?.switching()));
          return send(202, receipt(updater.start(body.version, busy, body.recovery, body.automatic)));
        } catch(error) {
          const {issue,userMessage,missingBytes}=publicUpdateFailure(error);
          return send(409,{phase:'failed',issue,error:userMessage,...(missingBytes?{missingBytes}:{}),updateProtocol:2});
        }
      }
      if(req.method==='GET'&&url.pathname==='/capabilities')return send(200,await capabilities(skillPackage));
      if(req.method==='POST'&&url.pathname==='/maintenance'){
        if(body.active===false){if(body.owner!==maintenanceOwner||body.instanceId!==instanceId)return send(409,{error:'维护许可不属于本实例或本次操作。'});maintenanceUntil=0;maintenanceOwner=null;return send(200,{maintenance:false});}
        if(!starting && teamSync)return send(409,{code:'active_tasks',error:'团队技能正在同步，请稍后重试。'});
        if(!starting && knowledge?.switching())return send(409,{code:'active_tasks',error:'知识包正在切换，请稍后重试。'});
        if(!validId(body.owner))return send(400,{error:'维护操作标识无效。'});
        if(maintenanceUntil>Date.now()&&maintenanceOwner!==body.owner)return send(409,{error:'另一个维护操作正在进行，请稍后重试。'});
        if(!starting && hasActiveChats())return send(409,{code:'active_tasks',error:'仍有豆包任务运行，请完成任务，或在设计同桌插件中将其终止，再重试。'});
        // Check in the same turn as taking the lease so a follow-up always wins
        // during the grace period, even if it came from a different panel.
        if (!starting && body.update === true && updateIdleDelay(store.chats.values())) {
          return send(409, { code: 'active_tasks', error: '等待对话空闲后更新。' });
        }
        maintenanceOwner=body.owner;maintenanceUntil=Date.now()+60000;void invalidatePrewarm();
        return send(200,{maintenance:true,expiresAt:maintenanceUntil,instanceId, idleChecked:body.update === true});
      }
      if(req.method==='POST'&&url.pathname==='/refresh')return send(200,await capabilities(skillPackage,true));
      if(req.method==='GET'&&url.pathname==='/chats')return send(200,store.list());
      if(req.method==='POST'&&url.pathname==='/chats'){
        const options = nativePermissionOption()?.options || [];
        const defaultMode = ['ask_always','ask_risky'].find(mode=>options.some(option=>option.value===mode));
        const chat=store.create(defaultMode);
        focusChat(chat.id);
        return send(201,chat);
      }
      const assetMatch=url.pathname.match(/^\/chats\/([a-f0-9-]{36})\/assets\/([a-f0-9]{64})$/i);
      if(req.method==='GET'&&assetMatch){const {asset,bytes}=await assetBytes(store.get(assetMatch[1]),assetMatch[2]);res.writeHead(200,{'Content-Type':asset.mimeType,'Content-Length':bytes.length,'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',...(asset.exported?{'Content-Disposition':'attachment'}:{})});res.end(bytes);return;}
      const fileMatch=url.pathname.match(/^\/chats\/([a-f0-9-]{36})\/files(?:\/([a-f0-9-]{36})\/([a-f0-9]{64}))?$/i);
      if(req.method==='GET'&&fileMatch){
        const chat=store.get(fileMatch[1]);
        if(!fileMatch[2])return send(200,await listReplyFiles(store.root,chat));
        const bytes=await readReplyFile(store.root,chat,fileMatch[2],fileMatch[3]);
        if(!bytes)return send(404,{error:'本轮交付文件已变化或无法读取。'});
        res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':bytes.length,'Content-Disposition':'attachment','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'});
        res.end(bytes);return;
      }
      const match=url.pathname.match(/^\/chats\/([a-f0-9-]{36})(?:\/(events|turn|cancel|permission|answer|rename))?$/i);
      if(!match)return send(404,{error:'入口不存在。'});
      const chat=store.get(match[1]);
      if (req.method === 'GET' && (!match[2] || match[2] === 'events' && !Number(url.searchParams.get('after')))) history.schedule(chat);
      if(req.method==='GET'&&match[2]==='events')return send(200,{events:store.since(chat.id,Number(url.searchParams.get('after'))||0),state:chat.state,seq:chat.seq});
      if(req.method==='GET'&&!match[2]){
        const { replyFiles, ...visibleChat }=chat;
        return send(200,visibleChat);
      }
      if(req.method==='POST'&&match[2]==='rename'){
        const title=typeof body.title==='string'?body.title.trim():'';
        if(!title||title.length>40||/[\x00-\x1f]/.test(title))return send(400,{error:'请输入 1 至 40 个字符的对话名称。'});
        if(!chat.seq && !chat.renamed)store.checkHistoryCapacity();
        const prior={title:chat.title,renamed:chat.renamed};
        Object.assign(chat,{title,renamed:true});
        try { store.save(chat); }
        catch(error) { Object.assign(chat,prior); throw error; }
        return send(200,{title});
      }
      if(req.method==='POST'&&match[2]==='turn'){
        if(closing||maintenanceUntil>Date.now()||updater.status().phase==='installing'||knowledge?.switching())return send(503,{error:'连接程序正在维护，请稍后重试。'});
        const selection=validateTurn(body);
        const fingerprint=jsonDigest({
          prompt:body.prompt,selection,previews:body.selection.nodes.map(n=>n.previewDataUrl||''),attachments:body.attachments||[],
          model:body.model||'',effort:body.effort||'',permissionMode:body.permissionMode||'',skill:body.skill||'',
          ...(body.skill && body.skillOffset ? {skillOffset:body.skillOffset}:{}),
          ...(body.retryOf ? {retryOf:body.retryOf}:{}),
          ...(body.expectedSkillSource?{expectedSkillSource:body.expectedSkillSource}:{}),
          ...(body.expectedSkillScope?{expectedSkillScope:body.expectedSkillScope}:{}),
          ...(body.expectedSkillKey?{expectedSkillKey:body.expectedSkillKey}:{}),
          expectedTeamVersion:body.expectedTeamVersion||'',...(body.expectedSkillHash?{expectedSkillHash:body.expectedSkillHash}:{}),
          ...(body.skill && body.minimumSkillVersion ? { minimumSkillVersion: body.minimumSkillVersion } : {}),
          ...(body.skill&&skillPackage?{skillPackage}:{}),
        });
        if(chat.requests[body.requestId])return chat.requests[body.requestId].fingerprint===fingerprint?send(200,{chatId:chat.id,requestId:body.requestId,state:chat.requestId===body.requestId?chat.state:chat.requests[body.requestId].state}):send(409,{error:'这条消息与之前发送的内容冲突，请先查看对话记录。'});
        if(chat.historyOnly)return send(409,{historyOnly:true,error:'请在新对话中继续。'});
        if(body.retryOf !== undefined && (!validId(body.retryOf) || chat.requests[body.retryOf]?.state !== 'failed')) {
          return send(400,{error:'找不到要重新发送的原稿。'});
        }
        if(body.skill && !skillPackage && (body.expectedSkillScope === 'plugin' || body.expectedTeamVersion || body.expectedSkillHash))return send(400,{error:'当前面板未配置团队技能。'});
        if(activeStates.has(chat.state))return send(409,{error:'上一条任务还在进行，结束后即可发送。'});
        if(!store.hasCapacity(chat,8))return send(409,{error:quotaError});
        if(foreground().length>=4)return send(429,{error:'已有 4 个任务在运行，等一个结束后再发送。'});
        const files = prepareInputs(chat, body);
        if(!chat.events.length&&!chat.renamed){
          store.checkHistoryCapacity();
          const title=body.prompt.trim()||(body.skill && '/'+body.skill)||short(body.attachments?.[0]?.name,36).trim()||'附件';
          chat.title=title.slice(0,36);
        }
        chat.requestId=body.requestId;chat.cancelRequested=false;chat.state='connecting';chat.requests[body.requestId]={state:'connecting',fingerprint};
        focusChat(chat.id);
        const priorTarget=chat.events.findLast(e=>e.kind==='canvas_started' && e.data.writes)?.data.binding ?? chat.delivery;
        const turn={chat,requestId:body.requestId,prewarmEpoch,skillPackage,selection,panelId:panelId(body.panelId),priorTarget,
          permissions:new Map(),questions:new Map(),runningTools:new Map(),canvasPeers:new Set(),
          checkedOutputs:new WeakSet(),outputDecisions:new Map()};
        trace('turn',body.requestId,{page:alias(canvasTargetKey(selection))});
        turns.set(chat.id,turn);
        const {nodes,...target}=selection;
        const headerSelection={...target,nodes:nodes.map(({id,name,type})=>({id,name,type}))};
        const attachments=files.filter(file=>file.nodeId===undefined).map(({id,name,mimeType,bytes})=>({id,name,mimeType,bytes:bytes.length,unsaved:true}));
        publish(chat,'user',{text:body.prompt,selection:headerSelection,skill:body.skill||null,
          ...(body.skill && body.skillOffset !== undefined ? {skillOffset:body.skillOffset}:{}),
          ...(body.retryOf ? {retryOf:body.retryOf}:{}),...(attachments.length?{attachments}:{})});
        send(202,{chatId:chat.id,requestId:body.requestId,state:chat.state});
        const { attachments: rawAttachments, selection: snapshot, ...options } = body;
        turn.done=run(turn,options,files);
        return;
      }
      if(req.method==='POST'&&match[2]==='cancel'){
        if(!validId(body?.requestId))return send(409,{error:'无法确认要停止的消息。请重新打开最新版插件再试。'});
        if(body.requestId!==chat.requestId || !activeStates.has(chat.state))return send(409,{error:'这条消息的处理已结束。'});
        if(chat.state==='cancelling'||chat.state==='finishing')return send(202,{state:chat.state});
        if(standby?.chat===chat)void retireStandby();
        chat.cancelRequested=true;cancelNative(turns.get(chat.id));chat.state='cancelling';publish(chat,'state',{state:'cancelling'});return send(202,{state:'cancelling'});
      }
      const turn = turns.get(chat.id);
      if (req.method === 'POST' && match[2] === 'answer') {
        const question = turn?.questions.get(body.id);
        if (!question || !turnActive(chat, turn.requestId) || turn.connection.client !== question.client) {
          return send(409, { error: '这个提问已失效。' });
        }
        const { action } = body;
        if (!['accept', 'decline', 'cancel'].includes(action)) return send(400, { error: '无效的回答操作。' });
        const answer = action === 'accept' ? validateElicitationAnswer(question.form, body.content) : null;
        if (!store.hasCapacity(chat, 2)) { stopForQuota(chat); return send(409, { error: chat.limitError }); }
        question.client.respond(question.rpcId, answer ? { action, content: answer.content } : { action });
        turn.questions.delete(body.id);
        publish(chat, 'question_resolved', { id:body.id, action, answers:answer?.answers, answerPairs:answer?.answerPairs, ...(action==='cancel'?{closedByUser:true}:{}) }, turn.requestId);
        resumeTurn(turn);
        return send(200, { ok: true });
      }
      if(req.method==='POST'&&match[2]==='permission'){
        const permission=turn?.permissions.get(body.id);
        if(!permission||!turnActive(chat,turn.requestId)||!permission.options.some(o=>o.optionId===body.optionId))return send(409,{error:'这次授权请求已失效。'});
        if(!store.hasCapacity(chat,2)){stopForQuota(chat);return send(409,{error:chat.limitError});}
        const outcome={outcome:'selected',optionId:body.optionId};
        permission.respond(outcome);
        turn.permissions.delete(body.id);
        publish(chat,'permission_resolved',{id:body.id,...outcome},turn.requestId);
        resumeTurn(turn);
        return send(200,{ok:true});
      }
      send(404,{error:'入口不存在。'});
    } catch (error) {
      if (error.code === 'history_full') return send(409, { code: error.code, error: error.message });
      const issue = error.accountIssue || (error.issue === 'doubao_unavailable' ? error.issue : undefined);
      send(400, { error: error.message, issue });
    }
  }
  const wss=new WebSocketServer({noServer:true,maxPayload:12*1024*1024});
  server.on('upgrade',(req,socket,head)=>{
    if(closing || !server.listening || req.url!=='/events'||!['localhost:'+server.address().port,'127.0.0.1:'+server.address().port].includes(req.headers.host)||req.headers.origin&&!origins.has(req.headers.origin)){socket.destroy();return;}
    wss.handleUpgrade(req,socket,head,peer=>wss.emit('connection',peer));
  });
  wss.on('connection',peer=>{
    peer.on('error',()=>peer.terminate());
    peer.missedPongs=0;
    peer.on('pong',()=>{peer.missedPongs=0;});
    peer.on('message',()=>{peer.missedPongs=0;});
    peer.connectionId=randomUUID();
    peer.receiptHints=new Set();
    const timeout=setTimeout(()=>peer.close(),5000);peers.add(peer);
    peer.on('close',()=>{clearTimeout(timeout);clearReceiptLookup(peer);peers.delete(peer);if(peer.authenticated)void invalidatePrewarm();for(const[id,call]of canvasCalls)if(call.peer===peer)loseCanvasCall(id,'Figma 连接中断，画布结果不确定，请先回读。');for(const[id,r]of revocations)if(r.peer===peer){clearTimeout(r.timer);revocations.delete(id);r.resolve(false);}});
    peer.on('message',async bytes=>{try{const msg=JSON.parse(bytes.toString());if(!peer.authenticated){if(msg.type!=='hello'||!equal(msg.token,token))return peer.close();peer.authenticated=true;clearTimeout(timeout);peer.send(JSON.stringify({type:'ready'}));}
      else if(msg.type==='target')registerCanvasTarget(peer,msg);
      else if(msg.type==='canvas_receipt_result')receiveCanvasReceipt(peer,msg);
      else if(msg.type==='chat_view'&&validId(msg.chatId)&&store.chats.has(msg.chatId))focusChat(msg.chatId);
      else if(msg.type==='request_revoked'){const r=revocations.get(msg.revokeId);if(r?.peer===peer){clearTimeout(r.timer);revocations.delete(msg.revokeId);r.resolve(true);}}
      else if(msg.type==='canvas_export_chunk'){
        const call=canvasCalls.get(msg.operationKey);
        const ack={type:'canvas_export_ack',key:msg.key,digest:msg.digest};
        try{
          if(!matchesCanvasCall(call,peer,msg)||
            msg.key!==msg.operationKey+'/'+msg.index+'/'+msg.offset)throw Error('导出请求绑定无效或已结束。');
          const result=await call.exports.receive(msg);
          if(result.asset){
            const asset=result.asset;
            store.save(call.chat);
            if(['image/png','image/jpeg'].includes(asset.mimeType)&&asset.bytes<=4*1024*1024)showImage(call.chat,asset,call.binding.requestId,'canvas',call.callId);
            else if(!publish(call.chat,'export',asset,call.binding.requestId))throw Error(call.chat.limitError);
          }
          if(peer.readyState===1)peer.send(JSON.stringify({...ack,...result}));
        }catch(error){if(peer.readyState===1)peer.send(JSON.stringify({...ack,error:error.message}));}
      }
      else if(msg.type==='canvas_result'){
        const call=canvasCalls.get(msg.operationKey);
        if(!call)return hintCanvasReceipt(peer,msg);
        if(!matchesCanvasCall(call,peer,msg))return;
        trace('receipt',call.binding.requestId,{batch:alias(call.callId),ms:Date.now()-call.startedAt,status:msg.error?'failed':'received'});
        const receipt=call.chat.toolReceipts[msg.operationKey];
        const partial=msg.error && call.writes && partialResult(msg.partial,call.binding,receipt.operationCount);
        const notApplied=call.writes && typeof msg.error==='string' && !!msg.error && rejectedBeforeWrite(msg,call.binding);
        if(call.writes && msg.error && !partial && !notApplied)return loseCanvasCall(msg.operationKey,msg.error);
        if(call.writes && !msg.error && (msg.result?.fileKey!==call.binding.fileKey || msg.result?.pageId!==call.binding.pageId ||
          !Array.isArray(msg.result?.results) || msg.result.results.length!==receipt.operationCount))
          return loseCanvasCall(msg.operationKey,'未收到本次修改的完整画布结果。');
        clearTimeout(call.timer);canvasCalls.delete(msg.operationKey);
        await call.exports.close();
        try{
          if(!msg.error){
            for(const [index,op] of call.exports.operations.entries())if(op.op==='export'){
              const asset=call.exports.files.get(index);
              if(!asset||!msg.result?.results?.[index])throw Error('未收到完整导出文件。');
              msg.result.results[index]={nodeId:msg.result.results[index].nodeId,asset};
            }
            msg.result=await retainCanvasImages(call.chat,msg.result,call.binding.requestId,call.callId);
          }
        }catch(error){
          if(call.writes)return markCanvasUnknown(call,msg.operationKey,error.message);
          msg.error=error.message;
        }
        if(partial)recordPartial(receipt,partial);
        else if(!msg.error){
          receipt.state='done';
          receipt.result=msg.result;
          if(call.writes && !turnActive(call.chat,call.binding.requestId))receipt.stopped=true;
        }else receipt.state='failed';
        store.save(call.chat);
        publish(call.chat,'canvas_finished',{callId:call.callId,state:receipt.state,result:receipt.result,error:msg.error,...(notApplied&&{notApplied:true})},call.binding.requestId);
        msg.error?call.reject(Error(msg.error)):call.resolve(msg.result);
      }else if(msg.type==='received'&&validId(msg.chatId)&&Number.isSafeInteger(msg.seq)){const chat=store.get(msg.chatId);if(msg.seq>0&&msg.seq<=chat.seq)fs.appendFileSync(path.join(store.root,'delivery.ndjson'),JSON.stringify({at:Date.now(),connectionId:peer.connectionId,chatId:chat.id,seq:msg.seq})+'\n',{mode:0o600});}}catch{peer.close();}});
  });
  starting = false;
  // Native WebSocket control frames work with older panels and do not count
  // as agent progress. Allow a missed ping during system sleep.
  const heartbeat=setInterval(()=>{
    for(const peer of peers)if(peer.authenticated && peer.readyState===1) {
      if(peer.missedPongs>=2)peer.terminate();
      else { peer.missedPongs++; peer.ping(); }
    }
  },heartbeatMs);
  heartbeat.unref();
  return {server,store,get client(){return discoveryClient;},capabilities,close:async()=>{
    clearInterval(heartbeat);
    knowledge?.stop();
    closing=true;
    teamSync?.abort();
    const historyClosed=history.close();
    const standbyClosed=invalidatePrewarm();
    const activeTurns=[...turns.values()];
    for(const turn of activeTurns){
      if(turn.chat.state==='finishing')continue;
      turn.chat.cancelRequested=true;
      if(turn.prompted){
        turn.disconnected=Error('本地连接已结束。');
        turn.rejectPrompt(turn.disconnected);
      }
      cancelNative(turn);
    }
    for(const p of peers)p.close();
    wss.close();
    await Promise.all([historyClosed,standbyClosed,discoveryClient.close(),...[...pendingDiscoveries].map(client=>client.close()),...activeTurns.map(turn=>closeConnection(turn.connection))]);
    await Promise.all(activeTurns.map(turn=>turn.done));
    await knowledge?.wait();
    // A panel may race shutdown with a poll on a reused HTTP connection.
    // Turns and knowledge writes have drained. Bound the remaining socket wait.
    await new Promise(resolve => {
      const deadline = setTimeout(() => {
        for (const peer of peers) peer.terminate();
        server.closeAllConnections();
      }, 1000);
      server.close(() => { clearTimeout(deadline); resolve(); });
    });
  }};
}

// Node resolves the entry module through symlinks, including macOS /var.
if(process.argv[1] && import.meta.url===pathToFileURL(await fs.promises.realpath(process.argv[1]).catch(()=>path.resolve(process.argv[1]))).href){
  const root=process.env.VIZZIE_DOUBAO_DATA||path.join(os.homedir(),'.vizzie-deskmate');
  createDoubaoBridge({root,retryStartup:true,port:Number(process.env.VIZZIE_DOUBAO_PORT)||4322,binary:process.env.VIZZIE_DOUBAO_BIN||'doubao'})
    .then(bridge=>{console.log('Vizzie Deskmate 本地连接已启动（127.0.0.1）。');for(const signal of ['SIGTERM','SIGINT'])process.on(signal,()=>void bridge.close().then(()=>process.exit()));})
    .catch(error=>{console.error(error.message);process.exitCode=1;});
}
