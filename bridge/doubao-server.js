import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes, timingSafeEqual, randomUUID, createHash } from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { localPairing } from './doubao-pairing.js';
import { macCodexBinary, windowsCodexBinary } from './codex-binary.js';
import { codexConnection } from './codex.js';
import { panelLogin } from './doubao-login.js';
import { DoubaoACP, discoverModels, defaultModel } from './doubao-acp.js';
import { historyRecovery } from './doubao-history.js';
import { inProgress, toolUpdate } from './doubao-reply.js';
import { DoubaoStore, validId, historyOnlyError } from './doubao-store.js';
import { liveContext } from './doubao-canvas-tools.js';
import { discardPreparation, ownsWorkspace, prepareWorkspace, workspaceRule } from './doubao-workspace.js';
import { account } from './doubao-command.js';
import { clearAccountSkillCache, discoverAccountSkills, resolveAccountSkill, skillAccountScope, skillPrompt } from './doubao-discovery.js';
import { figmaContext, handleMcp } from './doubao-mcp.js';
import { mcpConfigFile } from './doubao-mcp-connection.js';
import { VERSION } from './doubao-version.js';
import { publicUpdateFailure } from './doubao-update-issues.js';
import { connectorUpdater } from './doubao-connector-update.js';
import { watchWindowsLauncher } from '../scripts/doubao-service.js';
import { CANVAS_PROTOCOL, modifiesCanvas, MAX_SELECTION, selectionTextLimit, initialPermission } from './doubao-operation-contract.js';
import { publishImage, assetBytes, prepareInputs, saveInputs, attachmentBlocks } from './doubao-assets.js';
import { listReplyFiles, readReplyFile, recordReplyFiles, verifyReplyFile } from './doubao-reply-files.js';
import { createCanvasBroker, canvasTargetKey, panelId } from './doubao-canvas-broker.js';

import { readElicitation, validateElicitationAnswer } from './doubao-elicitation.js';

const turnStates = new Set(['running', 'waiting_permission', 'waiting_input']);
const origins = new Set(['null', 'https://www.figma.com', 'https://figma.com']);
function localRequest({headers:{host, origin}, socket}) {
  return (host === '127.0.0.1:' + socket.localPort || host === 'localhost:' + socket.localPort) &&
    (!origin || origins.has(origin));
}

async function readBody(req, limit, message) {
  const chunks = [];
  for await (const chunk of req) {
    limit -= chunk.length;
    if (limit < 0) throw Error(message);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
const equal = (a,b) => { const x=Buffer.from(a||''),y=Buffer.from(b||'');return x.length===y.length&&timingSafeEqual(x,y); };
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonDigest = value => sha256(JSON.stringify(value));
const short = (s,n) => typeof s === 'string' ? s.slice(0,n) : '';
const mcpStdio = fileURLToPath(new URL('./doubao-mcp-stdio.js', import.meta.url));
const localOperations = 'vizzie-figma / figma_operations';
const outerOperations = title => /mcp__[^\s]+__figma_operations/.test(title || '');
const localCanvasTool = title => /^vizzie-figma \/ (figma_context|figma_operations)$/.exec(title)?.[1];
const announcedCanvasTool = title => /(?:mcp__acp(?:_\w+)?__|^)(figma_context|figma_operations)(?!\w)/.exec(title)?.[1];
// A remote announcement is not an invocation. The local event can also arrive
// first, or on its own. Only use this signal for timing, never to grant a write.
function receivedTool(turn, name) {
  if (name === 'figma_context' || name === 'figma_operations') turn.received.add(name);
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

const sameOperation = (input, args) => input?.description === args?.description &&
  sameInput(input?.operations, args?.operations);
const writeExpired = (turn, args) => turn.writesClosed || turn.expiredWrites?.some(input => sameOperation(input, args));

// ACP announces an outer call and a local call with unrelated IDs. Some requests
// have only the local event. A write must match exactly one live local invocation.
async function withNativeOperation(turn, args, execute) {
  const calls = [...turn.runningTools.values()];
  const outer = calls.filter(call => call.outer && !call.returned);
  const matching = calls.filter(call => call.local && sameOperation(call.input, args));
  const available = matching.filter(call => !call.claimed);
  const [call] = available;
  if (outer.length > 1 || available.length > 1) turn.writesClosed = true;
  const check = () => {
    if (writeExpired(turn, args) || !call?.started || turn.runningTools.get(call.id) !== call) {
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
  if (typeof body.prompt !== 'string' || (!body.prompt.trim() && !body.skill && !body.attachments?.length)) throw Error('请先输入消息。');
  if (body.prompt.length > 32000) throw Error('消息太长，请缩短到 32,000 字符以内。');
  if (!body.selection || !body.selection.fileKey || !body.selection.pageId || !Array.isArray(body.selection.nodes)) throw Error('未能读取当前 Figma 页面，请在设计文件中重新打开插件。');
  if (body.selection.nodes.length > MAX_SELECTION || body.selection.total > MAX_SELECTION) {
    throw Error('最多可选 ' + MAX_SELECTION + ' 个图层。请减少选中的图层再发送。');
  }
  const textLimit = selectionTextLimit(body.selection.nodes.length);
  if (body.selection.nodes.some(node => !node?.id || node.id !== short(node.id,160)) ||
      body.selection.fileKey !== short(body.selection.fileKey,160) || body.selection.pageId !== short(body.selection.pageId,120)) {
    throw Error('未能读取完整选区，请重新选择图层再发送。');
  }
  if(body.selection.total!==undefined&&(!Number.isSafeInteger(body.selection.total)||body.selection.total!==body.selection.nodes.length))throw Error('未能读取完整选区，请重新选择图层再发送。');
  const selection={fileKey:short(body.selection.fileKey,160),
    ...(body.selection.fileName ? {fileName:short(body.selection.fileName,300)} : {}),
    ...(body.selection.detached===true ? {detached:true} : {}),pageId:short(body.selection.pageId,120),pageName:short(body.selection.pageName,200),
    nodes:body.selection.nodes.map(n=>({id:n.id,name:short(n.name,300),type:short(n.type,60),width:n.width,height:n.height,x:n.x,y:n.y,...(typeof n.text==='string'?{text:n.text.slice(0,textLimit),textTruncated:n.textTruncated===true||n.text.length>textLimit}:{})}))};
  if (body.selection.viewport !== undefined) {
    const { center, bounds, zoom } = body.selection.viewport ?? {};
    if (![center?.x, center?.y, bounds?.x, bounds?.y, bounds?.width, bounds?.height, zoom].every(Number.isFinite)
      || bounds.width <= 0 || bounds.height <= 0 || zoom <= 0) throw Error('未能读取当前 Figma 视口，请重新发送。');
    selection.viewport = { center: { x: center.x, y: center.y },
      bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, zoom };
  }
  if(body.attachments&&(!Array.isArray(body.attachments)||body.attachments.length>8))throw Error('每轮最多 8 个附件。');
  return selection;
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

async function initializeBridge(server, { root, codexBinary, retryStartup = false, binary='doubao', port=4322, acpFactory=options=>new DoubaoACP(options), models, identity, discoverSkills=discoverAccountSkills, prewarm=true, prewarmTtlMs=60000, historyDelays,
  createUpdater = connectorUpdater, acpIdleMs = 60000, promptIdleTimeoutMs = 5 * 60_000, toolIdleTimeoutMs = 15 * 60_000, cancelGraceMs = 8_000, canvasReconnectMs = 8_000, heartbeatMs = 20_000 }={}) {
  for (const timeout of [acpIdleMs, promptIdleTimeoutMs, toolIdleTimeoutMs, cancelGraceMs, canvasReconnectMs, heartbeatMs]) {
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2 ** 31 - 1) throw Error('豆包任务的等待时间配置无效。');
  }
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  const pairing = localPairing(root);
  const {token} = pairing;
  let closing = false, lease;
  // Restored chats are either idle or interrupted. Only this process can
  // own a running turn, from acceptance until all its resources have drained.
  const turns = new Map();
  const peers = new Set();
  const codex = codexBinary && codexConnection({
    root, binary:codexBinary, turns, publish, ask, activity:taskActivity, promptIdleTimeoutMs, toolIdleTimeoutMs, cancelGraceMs,
    disconnected:() => { for (const peer of peers) if (peer.codexScope) peer.close(); },
  });
  const hasActiveChats = () => turns.size > 0;
  // Permission choices survive idle release. A new ACP connection is only
  // ready after it has supplied a native discovery session.
  let discovery, permissionOptions;
  const connected = () => !!discovery?.sessionId;
  let recentChatId, prewarmEpoch=0, standby;
  const instanceId=randomUUID();
  let starting = true, startupIssue;
  const needsCliUpdate = error => error.issue === 'doubao_upgrade' || error.code === 'ENOENT' && error.path === binary;
  let wakeStartup, idleTimer;
  let loginRevision = 0;
  function accountVerified() {
    // Account verification finishes before model discovery and ACP startup.
    // Do not keep reporting the last failed login throughout that work.
    if (['login_required', 'account_unavailable'].includes(startupIssue)) startupIssue = undefined;
  }
  const login = panelLogin(binary, {
    ready() {
      loginRevision++;
      accountVerified();
      wakeStartup?.();
    },
    verify: identity ? async () => identity : account,
  });
  const updater = createUpdater({
    root,port,canAutoUpdate:()=>port !== 4332 && !closing,
    hasActiveChats,
    releaseIdle:()=>!starting && releaseIdle(),
    cliRequired:()=>startupIssue === 'doubao_upgrade' && !codex?.connected,
  });
  const maintaining = () => lease?.expiresAt > Date.now();
  const available = () => !closing && !maintaining();
  const acceptingTurns = () => available() && !updater.status().required;
  // A panel or startup retry must not reacquire the CLI while an installer
  // waits for the lock, even before it has taken the maintenance lease.
  const canDiscover = () => available() && !updater.draining();
  server.once('close',() => {login.cancel();updater.close();});
  // Check for active work and take the lease in one event-loop turn.
  function maintain(body, send) {
    if (body.active === false) {
      if (!lease || body.owner !== lease.owner || body.instanceId !== instanceId)
        return send(409, { error: '维护许可不属于本次操作。' });
      lease = undefined;
      return send(200, { maintenance: false });
    }
    if (!validId(body.owner)) return send(400, { error: '维护操作标识无效。' });
    if (closing || (maintaining() && lease.owner !== body.owner))
      return send(409, { error: '其他维护正在进行。' });
    if (hasActiveChats() || (body.update && !updater.eligible()))
      return send(409, { code: 'active_tasks', error: '等待连接器空闲。' });
    const idleChecked = body.update === true;
    if (body.probe) return send(200, { eligible: true, idleChecked });
    lease = { owner: body.owner, expiresAt: Date.now() + 60000 };
    void invalidatePrewarm();
    return send(200, { maintenance: true, expiresAt: lease.expiresAt, instanceId, idleChecked });
  }
  server.on('request', handleRequest);
  await new Promise((resolve,reject)=>{
    server.once('error',reject);
    server.listen(port,'127.0.0.1',()=>{server.off('error',reject);resolve();});
  });

  // Login and the network may come up long after the OS starts the service.
  // Keep the authenticated status endpoint alive without serving account data.
  async function prepareCLI(run) {
    for (let attempt = 0; !closing; attempt++) {
      const revision = loginRevision;
      try {
        const ready = canDiscover() && await run(attempt);
        if (ready) return ready;
        // A pause is not a failed probe. Keep the last confirmed CLI issue.
        if (!retryStartup) throw Error('连接程序正在维护，请稍后重试。');
      } catch (error) {
        if (!retryStartup || error.accountIssue === 'account_changed') throw error;
        // A failed probe started before the QR confirmation. Retry immediately
        // instead of overwriting the confirmation and sleeping through it.
        if (revision !== loginRevision && error.accountIssue) continue;
        const issue = needsCliUpdate(error) ? 'doubao_upgrade' : error.accountIssue;
        if (issue === 'doubao_upgrade' && startupIssue !== issue) void updater.check().catch(()=>{});
        startupIssue = issue;
      }
      if (closing) return;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, Math.min(2000 * 2 ** attempt, 30000));
        wakeStartup = () => { clearTimeout(timer); resolve(); };
      });
      wakeStartup = undefined;
    }
  }
  let userId, catalog, preferred, store, cwd, mcpRoot, timingFile, canvas;
  async function startDoubao() {
    const ready = await prepareCLI(async () => {
      const userId = identity || await account(binary,true);
      accountVerified();
      if (!canDiscover()) return;
      const catalog = models || await discoverModels(binary);
      return {userId, catalog, preferred: defaultModel(catalog)};
    });
    if (!ready || closing) return;
    ({userId, catalog, preferred} = ready);
    store = new DoubaoStore(path.join(root,'chats'),userId);
    discardPreparation(store);
    timingFile=path.join(store.root,'canvas-timing.ndjson');
    cwd=path.join(store.root,'workspace');fs.mkdirSync(cwd,{recursive:true,mode:0o700});
    mcpRoot=path.resolve(store.root,'mcp');
    canvas = createCanvasBroker({
      store, userId, peers, turns, turnActive, publish, ask,
      trace, alias, canvasReconnectMs, isClosing: () => closing,
    });
    await prepareCLI(refreshDiscovery);
    starting = false;
    scheduleIdle();
    // A Codex-only panel can now discover the default Doubao connection.
    for (const peer of peers) if (peer.authenticated) peer.close();
  }
  // Timing records contain only local, session-scoped aliases and fixed labels.
  const salt=randomBytes(16);
  const alias=id=>id?createHash('sha256').update(salt).update(String(id)).digest('hex').slice(0,12):undefined;
  function trace(stage,requestId,details={}) {
    try {
      if(fs.statSync(timingFile,{throwIfNoEntry:false})?.size>=1024*1024)fs.renameSync(timingFile,timingFile+'.1');
      fs.appendFileSync(timingFile,JSON.stringify({at:Date.now(),stage,turn:alias(requestId),...details})+'\n',{mode:0o600});
    } catch { /* Diagnostics must not prevent a canvas operation. */ }
  }
  let accountIssue, accountCheck, accountRevision=0;
  const owner = chat => chat.agent === 'codex' ? codex : store;
  function broadcast(chat,event) {
    if (!event || !peers.size || (chat.agent !== 'codex' && accountIssue)) return event;
    // An open panel can see a background chat's terminal event without having its earlier events.
    const changesStatus = ['user','started','permission','question','permission_resolved','question_resolved','state','finished','native_history','history_checked'].includes(event.kind) || (event.kind === 'canvas_finished' && event.data.reconciled === true);
    const packet = JSON.stringify({type:'event',chatId:chat.id,event,...(changesStatus ? {summary:owner(chat).summary(chat)} : {})});
    for (const peer of peers) if (peer.authenticated && peer.readyState===1 &&
      (chat.agent !== 'codex' || peer.codexScope && peer.codexScope === codex.scope)) peer.send(packet);
    return event;
  }
  function publish(chat, kind, data, requestId) {
    return broadcast(chat, owner(chat).event(chat, kind, data, requestId));
  }
  const history = historyRecovery({
    delays: historyDelays,
    idle: chat => connected() && canDiscover() &&
      !turns.has(chat.id) &&
      store.chats.get(chat.id) === chat,
    canReplay: chat => !!chat.sessionId && ownsWorkspace(store,chat),
    sameAccount: async signal => !!identity || await account(binary, false, signal) === userId,
    createClient: chat => acpFactory({ binary, cwd: chat.cwd, model: chat.model, effort: chat.effort,
      readTextFile: false, formElicitation: false }),
    append: (chat, { requestId, data, checked, progress }) => progress !== undefined
      ? publish(chat, 'history_progress', {running:progress}, requestId)
      : publish(chat, checked ? 'history_checked' : 'native_history', data || {}, requestId),
  });
  function releaseCached(current, keep) {
    store?.releaseCached(chat => chat === current || turns.has(chat.id) ||
      standby?.chat === chat || history.reading(chat), keep);
  }
  function ask(turn, kind, data, respond, write = false) {
    const { chat, pending, requestId } = turn;
    const id = randomUUID();
    function resolve(response, record = response) {
      if (!pending.has(id)) return;
      if (response) respond(response);
      else {
        record = kind === 'question' ? { action: 'cancel' } : { outcome: 'cancelled' };
        try { respond(record); } catch { /* disconnected */ }
      }
      pending.delete(id);
      if (!turn.disconnected && turnActive(chat, requestId)) {
        chat.state = !pending.size ? 'running' :
          [...pending.values()].some(p => p.kind === 'question') ? 'waiting_input' : 'waiting_permission';
        refreshPromptTimeout(turn);
      }
      publish(chat, kind + '_resolved', { id, ...record }, requestId);
    }
    pending.set(id, { kind, data, write, resolve });
    chat.state = kind === 'question' ? 'waiting_input' : 'waiting_permission';
    refreshPromptTimeout(turn);
    publish(chat, kind, { id, ...data }, requestId);
    return () => resolve();
  }
  function revoke(turn) {
    if(turn.mcpConfig){
      delete turn.mcpHash;
      try { fs.rmSync(turn.mcpConfig,{force:true}); } catch { /* The capability is already revoked. */ }
    }
    for (const prompt of turn.pending.values()) prompt.resolve();
    return canvas.revoke(turn);
  }
  // Pause the inactivity deadline during permission and question prompts.
  function refreshPromptTimeout(turn) {
    if (!turn) return;
    if (turn.chat.agent === 'codex') return codex.watch(turn);
    clearTimeout(turn.idleTimer);
    if (!turn.prompted || turn.chat.state !== 'running') return;
    const toolRunning=turn.runningTools.size>0;
    const waiting = toolRunning && [...turn.runningTools.values()].every(call =>
      call.started && call.announced && !turn.received.has(call.announced));
    const idle = toolRunning ? Math.max(promptIdleTimeoutMs,toolIdleTimeoutMs) : promptIdleTimeoutMs;
    turn.idleTimer = setTimeout(() => {
      turn.timedOut = true;
      if (waiting) {
        trace('tool_delivery_timeout',turn.requestId);
        // Revoke the capability before asking the CLI to stop. A missed
        // delivery can surface long after cancellation, even on another turn.
        stopTurn(turn);
        return;
      }
      trace(toolRunning?'tool_idle':'agent_idle',turn.requestId);
      turn.rejectPrompt(Error('连接超时'));
    }, waiting ? Math.min(idle,8_000) : idle);
  }
  function stopTurn(turn) {
    if (turn.chat.agent === 'codex') return codex.stop(turn);
    const { chat } = turn;
    if (chat.state === 'cancelling' || chat.state === 'finishing') return;
    chat.state = 'cancelling';
    if (standby?.chat === chat) void closeConnection(standby);
    void revoke(turn);
    publish(chat, 'state', { state: chat.state });
    if (!turn.prompted) {
      turn.stopWaiting?.();
      return void closeConnection(turn.connection);
    }
    clearTimeout(turn.idleTimer);
    turn.cancelTimer = setTimeout(() => {
      turn.timedOut = true;
      turn.disconnected = Error('豆包未确认停止。');
      turn.rejectPrompt(turn.disconnected);
    }, cancelGraceMs);
    try { turn.connection.client.cancel(turn.sessionId); } catch { /* The deadline still closes this connection. */ }
  }
  function turnActive(chat, requestId) {
    return chat.requestId === requestId && turnStates.has(chat.state);
  }
  function closeConnection(connection) {
    if (!connection || connection.closing) return connection?.closing;
    const { client, preparation, chat } = connection;
    clearTimeout(connection.timer);
    preparation?.abort();
    connection.closing = Promise.resolve().then(() => client.close()).catch(() => false).finally(() => {
      if (standby === connection) standby = null;
      if (preparation && !connection.sessionId) discardPreparation(store, chat.id);
    });
    return connection.closing;
  }
  function createConnection(chat, id, readTextFile) {
    const {cwd, sessionId} = chat;
    const client=acpFactory({binary,cwd,...preferred,readTextFile,formElicitation:true});
    const connection={client,id,chat,cwd,sessionId,startedAt:performance.now()};
    const isCurrent=turn=>turn&&turns.get(turn.chat.id)===turn&&turn.connection===connection;
    const activeRequest=(turn,message)=>!connection.disconnected&&!connection.closing&&isCurrent(turn)&&turn.prompted&&turn.sessionId===message.params?.sessionId&&turnActive(turn.chat,turn.requestId);
    client.on('notification',message=>{
      if(connection.closing||message.method!=='session/update')return;
      // Ignore session/load history and configuration updates before session/prompt.
      const turn=connection.turn;
      if(!activeRequest(turn,message))return;
      let { update } = message.params;
      if (!update || update.sessionUpdate === 'available_commands_update') return;
      turn.executionSeen=true;
      const isTool = toolUpdate(update);
      if (isTool && update.toolCallId) {
        const id=update.toolCallId;
        let running=turn.runningTools.get(id);
        if (inProgress(update)) {
          if(!running){
            const tool=update.title===localOperations ? undefined : String(update.title??'').match(/figma_(?:context|operations)/)?.[0];
            running={id,at:Date.now(),tool};
            turn.runningTools.set(id,running);
            if(tool)trace('agent_call',turn.requestId,{tool,attempt:alias(id)});
          }
          if(update.title===localOperations)running.local=true;
          if(running.local && update.rawInput)running.input=update.rawInput;
          if(outerOperations(update.title))running.outer=true;
          running.announced ??= announcedCanvasTool(update.title);
          receivedTool(turn,localCanvasTool(update.title));
          if(update.status==='in_progress')running.started=true;
        }
        if(['completed','failed','cancelled'].includes(update.status)){
          // A timed-out call can say "completed" before it even asks permission.
          // A later, identically named call must not revive it.
          const endedOperation = running?.outer || outerOperations(update.title);
          const endedWrite = running?.local && running.started && Array.isArray(running.input?.operations) &&
            running.input.operations.some(modifiesCanvas);
          const expired = !running?.returned && (endedOperation || endedWrite);
          const matches = p => p.data.tool?.toolCallId === id;
          const pending = [...turn.pending.values()].find(matches);
          if (expired || pending?.write) {
            if (update.status === 'completed') update = { ...update, status:'unknown' };
            // MCP carries no ACP invocation ID. After an unanswered local grant
            // expires, identical payloads cannot be attributed to a new call.
            const input = pending?.data.tool.rawInput ?? running?.input;
            if (expired || typeof input?.description !== 'string' || !Array.isArray(input.operations) ||
                (running?.input && !sameOperation(input, running.input))) turn.writesClosed=true;
            else (turn.expiredWrites ??= []).push(input);
          }
          if (expired || pending) {
            for (const prompt of turn.pending.values()) {
              if (matches(prompt) || (expired && prompt.write)) prompt.resolve();
            }
          }
          if(running?.tool)trace('agent_return',turn.requestId,{tool:running.tool,attempt:alias(id),ms:Date.now()-running.at,status:update.status});
          turn.runningTools.delete(id);
          if (running?.announced && ![...turn.runningTools.values()].some(call => call.announced === running.announced)) {
            turn.received.delete(running.announced);
          }
        }
      }
      const output = isTool || update.sessionUpdate === 'agent_message_chunk';
      const plan = update.sessionUpdate === 'plan';
      if (output || plan || update.sessionUpdate === 'agent_thought_chunk') refreshPromptTimeout(turn);
      // Keep the user message ID for history matching. CLI metadata and
      // reasoning belong to the native session, not the panel journal.
      if (!output && !plan && update.sessionUpdate !== 'user_message_chunk') return;
      publish(turn.chat, turn.verifyHistory && output ? 'native_pending' : 'native', update, turn.requestId);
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
        return ask(turn, 'question', form, answer => client.respond(message.id, answer));
      }
      if(message.method!=='session/request_permission')return reply('此 ACP 方法不可用。');
      if(!active)return reply(null,{outcome:{outcome:'cancelled'}});
      const toolCall=message.params.toolCall;
      receivedTool(turn,localCanvasTool(toolCall?.title) || turn.runningTools.get(toolCall?.toolCallId)?.announced);
      const write=toolCall?.title===localOperations && (!Array.isArray(toolCall.rawInput?.operations) ||
        toolCall.rawInput.operations.some(modifiesCanvas));
      if(write && writeExpired(turn,toolCall.rawInput))return reply(null,{outcome:{outcome:'cancelled'}});
      ask(turn, 'permission', { tool: toolCall, options: message.params.options },
        outcome => client.respond(message.id, { outcome }), write);
    });
    client.on('disconnect',(error = Error('豆包连接已中断。'))=>{
      connection.disconnected=error;
      if (connection.preparation) void closeConnection(connection);
      const turn=connection.turn;
      if(isCurrent(turn)&&turn.prompted){
        turn.disconnected=error;
        turn.rejectPrompt(error);
        void revoke(turn);
      }
    });
    return connection;
  }
  // The same idle predicate protects both automatic updates and ACP release.
  // A prompt waiting for approval or input is still a live turn.
  const openPanels = () => [...peers].filter(peer => peer.authenticated).length;
  function scheduleIdle() {
    clearTimeout(idleTimer);
    if (closing || openPanels() || hasActiveChats()) return;
    idleTimer = setTimeout(() => {
      if (!openPanels()) void releaseIdle();
    },acpIdleMs);
    idleTimer.unref();
  }
  function panelActivity() {
    updater.panels(openPanels());
    scheduleIdle();
  }
  function taskActivity() {
    updater.activity();
    scheduleIdle();
  }
  async function releaseIdle() {
    if (hasActiveChats() || closing) return;
    clearTimeout(idleTimer);
    codex?.releaseIdle();
    if (starting) return;
    await Promise.allSettled([history.close(), invalidatePrewarm(), closeDiscovery()]);
    if (!openPanels() && !hasActiveChats()) releaseCached(null, 0);
  }

  function closeDiscovery() {
    const previous = discovery;
    discovery = undefined;
    return previous?.client.close();
  }

  // Discovery never handles a prompt. Commands can arrive before session/new
  // resolves, so keep them local to the ACP process that reported them.
  function discoveryConnection() {
    const client = acpFactory({ binary, cwd, ...preferred });
    const connection = { client, commands:new Map() };
    client.on('notification', ({ method, params }) => {
      if (method === 'session/update' && params?.update?.sessionUpdate === 'available_commands_update') {
        connection.commands.set(params.sessionId, params.update.availableCommands || []);
      }
    });
    client.on('request', ({ method, id }) => {
      if (method === 'session/request_permission') client.respond(id, { outcome:{ outcome:'cancelled' } });
      else client.reject(id, '此 ACP 方法不可用。');
    });
    client.once('disconnect', () => {
      if (connection !== discovery) return;
      void closeDiscovery();
      if (!connection.sessionId || closing || starting) return;
      for (const peer of peers) if (peer.authenticated && peer.readyState === 1) {
        peer.send(JSON.stringify({ type:'doubao_disconnected' }));
      }
      void invalidatePrewarm();
    });
    return connection;
  }
  async function refreshDiscovery(retry) {
    if (!starting || retry) await checkAccount();
    if (!starting) {
      clearAccountSkillCache();
      await invalidatePrewarm();
    }
    if (!canDiscover()) return;
    const next = discovery ??= discoveryConnection();
    const current = () => {
      if (!canDiscover()) return false;
      if (discovery !== next) throw Error('豆包在初始化期间断开连接，请重试。');
      return true;
    };
    try {
      if (!next.sessionId) await next.client.start();
      if (!current()) return;
      const session = await next.client.create(cwd);
      if (!current()) return;
      if (!session?.sessionId) throw Error('未能创建豆包会话，请重试。');
      if (!next.sessionId) scheduleIdle();
      next.sessionId = session.sessionId;
      permissionOptions = session.configOptions?.find(option=>option.id==='_permissions')?.options || [];
      for (const id of next.commands.keys()) if (id !== session.sessionId) next.commands.delete(id);
      startupIssue = undefined;
      return true;
    } finally {
      if (discovery === next && !next.sessionId) await closeDiscovery();
    }
  }
  async function capabilities(refresh = false) {
    const native = canDiscover() && codex ? codex.capabilities(refresh).catch(() => null) : null;
    let doubao, error;
    try {
      if (!starting) doubao = await doubaoCapabilities(refresh);
    } catch (e) { error = e; }
    const other = await native;
    if (doubao?.connected && other) return { ...doubao, codex:other };
    if (other) return { ...other, version:VERSION, canvas:{ protocol:CANVAS_PROTOCOL } };
    if (error) throw error;
    if (starting) throw accountError(startupIssue || 'doubao_starting');
    return doubao;
  }
  async function doubaoCapabilities(refresh) {
    if (!connected() || refresh) await recoverDiscovery(refresh);
    await checkAccount();
    const revision = accountRevision;
    const skills = connected() ? await discoverSkills(userId, discovery.commands.get(discovery.sessionId) || []).catch(() => []) : [];
    if (revision !== accountRevision || accountIssue) {
      clearAccountSkillCache();
      throw accountError(accountIssue ?? 'account_unavailable');
    }
    return {
      version: VERSION,
      accountScope: skillAccountScope(userId),
      previousAccountScope: createHash('sha256').update(token).update(userId).digest('hex').slice(0, 24),
      detachedSelection: true,
      connected: connected(),
      models: catalog,
      preferred,
      permissionOptions,
      accountSkillProtocol: 2,
      skills,
      canvas: { protocol: CANVAS_PROTOCOL },
    };
  }
  // Only authenticated panel requests and new tasks may restart discovery.
  // Coalesce simultaneous reconnects and keep /health strictly observational.
  let recoveringDiscovery, retryDiscoveryAt = 0;
  async function recoverDiscovery(force = false) {
    if (recoveringDiscovery) return recoveringDiscovery;
    if (!canDiscover() || (!force && Date.now() < retryDiscoveryAt)) return;
    recoveringDiscovery = refreshDiscovery().catch(error => {
      if (error.accountIssue) throw error;
      if (needsCliUpdate(error)) {
        startupIssue = 'doubao_upgrade';
        void updater.check().catch(()=>{});
      }
      if (startupIssue) throw Object.assign(Error('正在等待豆包更新。'), {issue:startupIssue});
      throw Object.assign(Error('豆包尚未就绪，请确认已登录后刷新。'), {issue:'doubao_unavailable'});
    }).finally(() => {
      retryDiscoveryAt = connected() ? 0 : Date.now() + 5_000;
      recoveringDiscovery = undefined;
    });
    return recoveringDiscovery;
  }
  const registration=(startedAt,transport)=>({transport,durationMs:Math.round(performance.now()-startedAt)});
  const registrationFailure=(startedAt,error,reason)=>Object.assign(error,{mcpRegistration:{...registration(startedAt,null),reason}});
  const unknownRegistration=startedAt=>registrationFailure(startedAt,Error('无法确认豆包原生 MCP 工具目录已就绪，本轮未发送。'),'readiness-unknown');
  async function registerNative(connection, checkCurrent) {
    const {client, chat, cwd, sessionId, startedAt} = connection;
    const configDir=path.join(mcpRoot,chat.id);
    fs.mkdirSync(configDir,{recursive:true,mode:0o700});
    const readyFile=path.join(configDir,'.ready-'+randomUUID());
    fs.writeFileSync(readyFile,'',{mode:0o600,flag:'wx'});
    const marker=()=>{try{return fs.readFileSync(readyFile,'utf8');}catch{return null;}};
    try{
      await client.start();
      checkCurrent();
      const servers=[{name:'vizzie-figma',command:process.execPath,args:[mcpStdio,chat.id,mcpRoot,readyFile,connection.id],env:[]}];
      let info;
      try {
        info=sessionId ? await client.load(sessionId,cwd,servers) : await client.create(cwd,servers);
      } catch(error) {
        checkCurrent();
        // Only the foreground connection can confirm a bound chat is gone.
        // A standby failure simply leaves the next send cold.
        if (!connection.preparation && sessionId && error.code === -32002 && error.message === 'Resource not found' &&
            await client.confirmsMissingSession?.(sessionId,cwd)) {
          await checkAccount();
          checkCurrent();
          chat.historyOnly=true;
        }
        throw registrationFailure(startedAt,error,acpRegistrationFailure(error));
      }
      checkCurrent();
      const id=sessionId || info?.sessionId;
      if (!info || !id || typeof id !== 'string' || info.sessionId && info.sessionId !== id || marker() !== 'ready')
        throw unknownRegistration(startedAt);
      return {info,sessionId:id,mcp:registration(startedAt,'native')};
    }finally{
      try{fs.rmSync(readyFile,{force:true});}catch{/* This marker carries no credentials. */}
    }
  }
  function invalidatePrewarm() {
    prewarmEpoch++;
    return closeConnection(standby);
  }
  function focusChat(chatId) {
    if(recentChatId===chatId)return;
    recentChatId=chatId;
    void invalidatePrewarm();
  }
  function primeConnection(turn) {
    if(!prewarm||standby||!connected()||!canDiscover())return;
    if (turn) {
      if (turn.prewarmEpoch!==prewarmEpoch || turn.chat.id!==recentChatId ||
          store.chats.get(turn.chat.id)!==turn.chat) return;
    } else if (hasActiveChats()) return;
    // At home, prepare only the unbound native tool directory. No VD chat,
    // selection, request or MCP capability exists before the user sends.
    const chat=turn ? turn.chat : prepareWorkspace(store);
    if(!chat)return;
    const rule = turn ? workspaceRule(store,chat) : chat.rule;
    let slot;
    try { if (rule) slot=createConnection(chat,'warm-'+randomUUID(),true); } catch {}
    if (!slot) {
      if (!turn) discardPreparation(store,chat.id);
      return;
    }
    standby=slot;
    slot.rule=rule;
    slot.timer=setTimeout(()=>void closeConnection(slot),prewarmTtlMs);
    slot.timer.unref();
    slot.preparation=new AbortController();
    const {signal}=slot.preparation;
    slot.preparing=(async()=>{
      if (!identity && await account(binary,false,signal)!==userId) throw Error('豆包账号已切换。');
      signal.throwIfAborted();
      slot.ready=await registerNative(slot,()=>signal.throwIfAborted());
      return slot.ready;
    })().catch(()=>{void closeConnection(slot);});
  }

  async function prepareTurn(turn, readTextFile, modelId, effort, mode, checkCancelled) {
    const {chat, requestId}=turn;
    const waitingSince=performance.now();
    const rule=workspaceRule(store,chat,true);
    let slot=standby;
    if (slot && store.chats.get(slot.chat.id)!==slot.chat) await closeConnection(slot);
    if (slot?.chat!==chat) slot=null;
    if (slot && (slot.closing || performance.now()-slot.startedAt>=prewarmTtlMs || slot.cwd!==chat.cwd ||
        slot.rule!==rule || slot.sessionId!==chat.sessionId || turn.prewarmEpoch!==prewarmEpoch)) {
      await closeConnection(slot);
      slot=null;
    }
    // Claiming a standby removes its idle deadline. Failure can fall back
    // only before session/prompt, never after the user input has been sent.
    if (slot) {
      standby=null;
      clearTimeout(slot.timer);
    }
    for (;;) {
      checkCancelled();
      const connection=slot || createConnection(chat,requestId,readTextFile);
      turn.connection=connection;
      connection.turn=turn;
      const prewarmState=slot ? slot.ready ? 'ready' : 'joined' : 'cold';
      const prepared=slot
        ? slot.ready ?? await Promise.race([slot.preparing,once(slot.preparation.signal,'abort')])
        : await registerNative(connection,checkCancelled);
      checkCancelled();
      // Joining an in-flight registration is the only warm path that yielded since the rule check.
      if (!slot || (!slot.closing && prepared && (prewarmState === 'ready' || slot.rule === workspaceRule(store,chat)))) {
        const {sessionId,info,mcp}=prepared;
        if (store.sessionInUse(sessionId,chat) || [...turns.values()].some(t=>t!==turn && t.sessionId===sessionId))
          throw Error('此豆包会话已绑定到设计同桌的其他对话。');
        turn.sessionId=sessionId;
        const waitMs=Math.round(performance.now()-waitingSince);
        try {
          await configureTurn(turn,info,modelId,effort,mode,checkCancelled);
          return {...mcp,prewarmHit:!!slot,prewarmState,waitMs};
        } catch (error) {
          if (!slot || !chat.sessionId) throw error;
        }
      }
      await closeConnection(slot);
      slot=null;
      checkCancelled();
      await checkAccount();
    }
  }
  async function configureTurn(turn,info,modelId,effort,mode,checkCancelled){
    const {client}=turn.connection;
    let config=info;
    const current=id=>config.configOptions?.find(option=>option.id===id)?.currentValue;
    // Changing models can reset effort. Use the latest ACP snapshot for each choice.
    for(const [key,value] of [['model',modelId],['effort',effort]]){
      if(!value || current(key)===value)continue;
      config=await client.configure(turn.sessionId,key,value);
      checkCancelled();
    }
    const permissionOption=info.configOptions?.find(o=>o.id==='_permissions');
    if(mode==='always_allow')mode=initialPermission(permissionOption?.options,mode) || 'ask_always';
    if(permissionOption){
      if(!permissionOption.options.some(o=>o.value===mode))throw Error('豆包不支持所选权限，请在运行设置中重新选择。');
      config=await client.configure(turn.sessionId,'_permissions',mode);
      if(current('_permissions')!==mode)throw Error('未能应用所选权限，消息未发送。');
    }else if(mode!=='ask_always')throw Error('当前豆包版本不支持所选权限。请更新豆包工作，或选择「每次询问」。');
    if(current('model')!==modelId || (effort && current('effort')!==effort))throw Error('未能应用所选模型或思考深度，消息未发送。');
    checkCancelled();
    if(turn.connection.disconnected)throw turn.connection.disconnected;
    turn.chat.permissionMode=mode;
    turn.chat.model=modelId;turn.chat.effort=effort;
  }
  function checkAccount() {
    if (identity) return;
    return accountCheck ??= verifyAccount().finally(() => { accountCheck = undefined; });
  }
  async function verifyAccount() {
    let issue;
    try {
      const current = await account(binary);
      if (current === userId) {
        accountIssue = undefined;
        return;
      }
      issue = 'account_changed';
    } catch (error) {
      issue = error.accountIssue || 'account_unavailable';
      if (needsCliUpdate(error)) {
        startupIssue = 'doubao_upgrade';
        void updater.check().catch(()=>{});
      }
    }
    if (accountIssue !== issue) {
      accountIssue = issue;
      accountRevision++;
      void invalidatePrewarm();
      const notice = JSON.stringify({type:'account_issue',issue});
      for (const peer of peers) {
        if (!peer.authenticated || peer.readyState !== 1) continue;
        if (peer.codexScope) peer.close();
        else {
          peer.send(notice);
          if (issue === 'account_changed') peer.close();
        }
      }
      if (issue === 'account_changed') {
        clearAccountSkillCache();
        for (const turn of turns.values()) if (turn.chat.agent !== 'codex') stopTurn(turn);
      }
    }
    throw accountError(issue);
  }
  async function listChats(codexScope = codex?.scope) {
    const includeCodex = codexScope && codexScope === codex.scope;
    if (includeCodex) await codex.check();
    if (!starting) {
      try { await checkAccount(); }
      catch (e) { if (!includeCodex) throw e; }
    } else if (!includeCodex) throw accountError(startupIssue || 'doubao_starting');
    const rows = !starting && !accountIssue ? store.list() : [];
    if (includeCodex && codex.scope === codexScope) rows.push(...codex.list());
    return rows;
  }
  function accountError(issue) {
    const message = issue === 'doubao_starting' ? '正在连接豆包工作。'
      : issue === 'account_changed' ? '豆包账号已切换。请切回原账号。'
      : issue === 'login_required' ? '请登录豆包工作。' : '暂时无法确认豆包账号。';
    return Object.assign(Error(message),{accountIssue:issue});
  }
  // No await between checking the request ID, saving acceptance and claiming
  // the live turn. Losing the HTTP acknowledgement cannot cancel a durable send.
  function acceptTurn(chat, body, send) {
    if (!acceptingTurns()) return send(503, { error:'连接程序正在维护，请稍后重试。' });
    const isCodex = chat.agent === 'codex';
    if ((body.agent || 'doubao') !== (chat.agent || 'doubao'))
      return send(409, { error:'当前模型不属于这段对话。' });
    const selection = validateTurn(body);
    const { requestId, prompt, retryOf, skill, skillOffset, expectedSkillAccount, expectedSkillKey } = body;
    // Keep field order stable for messages accepted before an upgrade.
    const fingerprint = jsonDigest({
      prompt, selection, previews:body.selection.nodes.map(n => n.previewDataUrl || ''),
      attachments:body.attachments || [], model:body.model || '', effort:body.effort || '',
      permissionMode:body.permissionMode || '', skill:skill || '',
      ...(skill && skillOffset ? { skillOffset } : {}),
      ...(retryOf ? { retryOf } : {}),
      ...(expectedSkillAccount ? { expectedSkillAccount } : {}),
      ...(expectedSkillKey ? { expectedSkillKey } : {}),
    });
    const prior = chat.requests[requestId];
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        return send(409, { error:'这条消息与之前发送的内容冲突，请先查看对话记录。' });
      const state = chat.requestId === requestId ? chat.state : prior.state;
      return send(200, { chatId:chat.id, requestId, state });
    }
    if (chat.historyOnly) return send(409, { historyOnly:true, error:'请在新对话中继续。' });
    if (retryOf !== undefined && (!validId(retryOf) || chat.requests[retryOf]?.state !== 'failed'))
      return send(400, { error:'找不到要重新发送的原稿。' });
    if (turns.has(chat.id)) return send(409, { error:'上一条任务还在进行，结束后即可发送。' });
    if (turns.size >= 4) return send(429, { error:'已有 4 个任务在运行，等一个结束后再发送。' });

    const files = prepareInputs(chat, isCodex ? { ...body, selection:{ nodes:[] } } : body);
    const { nodes, ...target } = selection;
    const attachments = files.filter(file => file.nodeId === undefined)
      .map(({ id, name, mimeType, bytes }) => ({ id, name, mimeType, bytes:bytes.length, unsaved:true }));
    const header = {
      text:prompt, selection:{ ...target, nodes:nodes.map(({ id, name, type }) => ({ id, name, type })) },
      skill:skill || null,
      ...(skill && expectedSkillKey ? { skillKey:expectedSkillKey } : {}),
      ...(skill && skillOffset !== undefined ? { skillOffset } : {}),
      ...(retryOf ? { retryOf } : {}),
      ...(attachments.length ? { attachments } : {}),
    };
    const title = prompt.trim() || (skill && '/' + skill) || short(body.attachments?.[0]?.name, 36).trim() || '附件';
    let accepted;
    try {
      accepted = owner(chat).accept(chat, requestId, fingerprint, header, title.slice(0, 36));
    } catch {
      return send(507, { error:'消息未发送，无法保存对话。请检查本机存储空间和权限。' });
    }
    if (!isCodex) {
      if (standby?.chat === chat && !chat.sessionId) discardPreparation(store, chat.id);
      focusChat(chat.id);
    }
    const turn = {
      chat, requestId, prewarmEpoch, selection, prompt, panelId:panelId(body.panelId),
      pending:new Map(), runningTools:new Map(), received:new Set(),
    };
    if (!isCodex) trace('turn', requestId, { page:alias(canvasTargetKey(selection)) });
    turns.set(chat.id, turn);
    taskActivity();
    broadcast(chat, accepted);
    send(202, { chatId:chat.id, requestId, state:chat.state });
    const { attachments: rawAttachments, selection: snapshot, ...options } = body;
    turn.done = isCodex ? codex.run(turn, options, files) : run(turn, options, files);
  }

  async function run(turn, body, files) {
    let result, error, rejected = false, canPrewarm = false;
    const { chat, requestId, selection } = turn;
    function checkCancelled() {
      if (chat.state === 'cancelling' || chat.requestId !== requestId)
        throw Object.assign(Error('会话准备期间已终止，本轮没有发送给豆包。'), { cancelledBeforePrompt:true });
    }
    try {
      history.begin(turn);
      checkCancelled();
      if (!connected()) {
        const cancelled = new Promise(resolve => { turn.stopWaiting = resolve; });
        await Promise.race([recoverDiscovery(), cancelled]);
        checkCancelled();
        if (!connected()) throw Error('豆包尚未就绪，请确认已登录后刷新。');
        // A healthy turn arrives directly from the authenticated route. Only
        // recovery yields before workspace setup. Verify again before prompt.
        await checkAccount();
        checkCancelled();
      }
      const ownedWorkspace=path.join(store.root,'workspaces',chat.id);
      const chatWorkspace=chat.cwd||(chat.sessionId?cwd:ownedWorkspace);
      // Older sessions share a workspace. Keep optional layer metadata without
      // depositing any new previews or uploaded files in that shared directory.
      if(chatWorkspace===cwd)files=files.filter(file=>file.nodeId===undefined);
      const filesPresent=files.length>0;
      const checkInputWorkspace=()=>{
        if(filesPresent && !ownsWorkspace(store,chat)){
          throw Error('请在新对话中添加附件。');
        }
      };
      fs.mkdirSync(chatWorkspace,{recursive:true,mode:0o700});
      chat.cwd=chatWorkspace;
      checkInputWorkspace();
      const inputs=await saveInputs(chat,files);
      files = null;
      turn.resources=new Map();
      checkCancelled();
      const modelId=body.model||chat.model||preferred.model;const model=catalog.find(m=>m.id===modelId);
      if(!model)throw Error('所选模型已不可用，请重新选择。');
      const efforts=Array.isArray(model.efforts)?model.efforts:[];
      const effort=efforts.length
        ? body.effort||(chat.model===modelId && chat.effort)||(efforts.includes('medium')?'medium':model.default_effort||efforts[0])
        : undefined;
      if(efforts.length && !efforts.includes(effort))throw Error('这个模型不支持所选思考深度，请在运行设置中重新选择。');
      const mode=body.permissionMode||chat.permissionMode||'ask_always';
      const selectedFile = body.skill ? await resolveAccountSkill(userId, body, discoverSkills) : undefined;
      checkCancelled();
      const mcpRegistration=await prepareTurn(turn,inputs.attachments.length>0,modelId,effort,mode,checkCancelled);
      checkInputWorkspace();
      const blocks=await attachmentBlocks(chat,inputs.attachments,turn.resources);
      // Account and connection checks must follow the last asynchronous lookup.
      checkCancelled();
      if (selectedFile && await resolveAccountSkill(userId, body, discoverSkills) !== selectedFile)
        throw Error('所选技能已变化，请刷新后重新选择。');
      await checkAccount();
      checkCancelled();
      if (turn.connection.disconnected || turn.connection.closing)
        throw Error('豆包连接已断开，消息未发送。');
      const {fileKey,pageId,nodes}=selection;
      turn.binding = { chatId: chat.id, requestId, sessionId: turn.sessionId, fileKey, pageId, nodes: nodes.map(({id}) => ({id})) };
      const capability=randomBytes(32).toString('hex');
      const connectionId=turn.connection.id;
      turn.mcpConfig=mcpConfigFile(mcpRoot,chat.id,connectionId);
      turn.mcpHash=sha256(capability);
      turn.selectionImages=inputs.selectionImages;
      fs.writeFileSync(turn.mcpConfig,JSON.stringify({
        url:`http://127.0.0.1:${server.address().port}/mcp`,token:capability,requestId,chatId:chat.id,connectionId,
      }),{mode:0o600,flag:'wx'});
      chat.state='running';
      const attachments=inputs.attachments.map(({id,name,mimeType,bytes})=>({id,name,mimeType,bytes}));
      const text = skillPrompt(body, selectedFile);
      // An unprompted native session may disappear on close. Bind a first ID
      // only in the durable dispatch record, never on registration alone.
      const previous = chat.sessionId;
      chat.sessionId=turn.sessionId;
      let started;
      try {
        started=store.event(chat,'started',{attachments,sessionId:turn.sessionId,
          ...(turn.verifyHistory ? { verifyHistory: true } : {}), ...(body.skill ? { sentText: text } : {}),
          model:modelId,modelName:model.name,effort,permissionMode:chat.permissionMode,
          mcpRegistration});
      } catch(error) {
        chat.sessionId = previous;
        throw error;
      }
      broadcast(chat,started);
      checkCancelled();
      const interruption = new Promise((_, reject) => { turn.rejectPrompt = reject; });
      turn.prompted=true;
      refreshPromptTimeout(turn);
      result=await Promise.race([interruption, turn.connection.client.prompt(turn.sessionId,text,blocks)]);
    }catch(cause){
      error=cause;
      if(historyOnlyError(cause))chat.historyOnly=true;
      rejected=turn.prompted && !turn.executionSeen && !turn.disconnected && chat.state !== 'cancelling' &&
        (cause.code===-32602 || cause.code===-32901 || chat.historyOnly===true);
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
      else if (turn.timedOut) terminalState = 'failed';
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
      const checkingReply = history.pendingReply(chat, requestId, terminalState, stopReason);
      publish(chat,'finished',{state:chat.state,stopReason,...checkingReply,...(turn.timedOut && {timedOut:true}),
        ...(rejected?{rejected:true}:{}),...(chat.historyOnly?{historyOnly:true}:{}),
        error:turn.disconnected?.message||error?.message,mcpRegistration:error?.mcpRegistration,...(!canvasStopped?{canvasOutcome:'unknown',warning:'画布撤销没有得到回执，请先回读结果。'}:{})},requestId);
      canPrewarm=closed===true&&canvasStopped&&!!result&&['done','cancelled'].includes(terminalState);
    }finally{
      if(turns.get(chat.id)===turn)turns.delete(chat.id);
      taskActivity();
    }
    if(canPrewarm)primeConnection(turn);
    history.schedule(chat);
  }
  async function handleRequest(req,res){
    const send=(status,value)=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});res.end(JSON.stringify(value));};
    if (closing || !server.listening) {
      res.setHeader('Connection','close');
      return send(503,{error:'本机连接器正在重启。'});
    }
    const {origin}=req.headers;
    if (!localRequest(req)) return send(403,{error:'来源不匹配。'});
    if(origin)res.setHeader('Access-Control-Allow-Origin',origin);res.setHeader('Vary','Origin');
    if(req.method==='OPTIONS'){res.setHeader('Access-Control-Allow-Headers',`Authorization, Content-Type`);res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');res.setHeader('Access-Control-Allow-Private-Network','true');return send(200,{});}
    if (req.url === '/health' && req.method === 'GET') {
      return send(200,{product:'vizzie-deskmate',version:VERSION,instanceId,localReady:true,
        connected:connected() || !!codex?.connected,maintenance:maintaining(),starting:starting && !codex?.connected,
        acceptingTurns:(!starting && connected() || !!codex?.connected) && acceptingTurns()});
    }
    if (req.url === '/setup/claim' && req.method === 'POST') {
      const verifier = /^Setup ([0-9a-f]{64})$/.exec(req.headers.authorization || '')?.[1];
      if (!verifier) return send(401,{error:'无效的连接请求。'});
      try {
        const result = pairing.claim(verifier);
        return send(result.token ? 200 : 202, result);
      } catch { return send(503,{error:'无法保存本机授权，请稍后重试。'}); }
    }
    if(req.url==='/mcp'){
      if (starting || accountIssue) return send(401,{error:'本轮 MCP 连接不可用。'});
      const supplied=String(req.headers.authorization||'').replace(/^Bearer /,'');
      const hash=sha256(supplied);
      const turn=[...turns.values()].find(t=>t.mcpHash===hash);
      const active=()=>turn?.prompted&&turn.mcpHash===hash&&turnActive(turn.chat,turn.requestId);
      if(!active()||req.headers['x-vizzie-request-id']!==turn.requestId)return send(401,{error:'本轮 MCP 连接已过期。'});
      if(req.method!=='POST')return send(405,{error:'Only POST is supported.'});
      try{
        const raw = await readBody(req, 256 * 1024, 'MCP request too large.');
        if(!active())return send(401,{error:'本轮 MCP 连接已过期。'});
        const body=JSON.parse(raw);
        const {chat,requestId,selection,selectionImages,binding}=turn;
        if(body.method==='tools/call'){
          turn.executionSeen=true;
          const tool=body.params?.name;
          receivedTool(turn,tool);
          if (tool==='figma_context'||tool==='figma_operations') trace('mcp',requestId,{tool,transport:'native'});
        }
        refreshPromptTimeout(turn);
        const checkActive=()=>{if(!active())throw Error('本轮 MCP 连接已过期。');};
        await handleMcp(req,res,body,{
          context:async nodeId=>{
            const {peer,state}=canvas.route(binding);
            const target = {...figmaContext(selection,selectionImages,nodeId),liveCanvas:state,
              ...(peer?{pagedReads:peer.target.pagedReads}:{})};
            if (!peer?.target.canvasChecks || selection.detached) return target;
            return liveContext(target, operations =>
              canvas.execute(chat,binding,{operations,description:'读取画布结构'},randomUUID(),res));
          },
          runtime:{workspace:chat.cwd},
          checkActive,
          execute:(args,callId)=>withNativeOperation(turn,args,
            claim=>canvas.execute(chat,binding,args,callId,res,claim)),
          publish:async file=>{
            if (!ownsWorkspace(store,chat)) throw Error('无法确认图片所在的会话目录。');
            const asset=await publishImage(chat,file);
            checkActive();
            return canvas.showImage(chat,asset,requestId,'published');
          },
          deliver:async file=>{
            const reference=await verifyReplyFile(store.root,chat,requestId,file);
            checkActive();
            const prior=chat.events.findLast(e=>e.kind==='file'&&e.requestId===requestId&&e.data.path===reference.path);
            if(prior?.data.version?.digest!==reference.version.digest){
              publish(chat,'file',reference,requestId);
            }
            return {name:reference.name,path:reference.path};
          },
        });
        if(active())refreshPromptTimeout(turn);
      }catch(error){if(!res.headersSent)send(400,{error:error.message});else res.end();}
      return;
    }
    if(!equal(req.headers.authorization,'Bearer '+token))return send(401,{error:'连接授权失效，请重新准备。'});
    try{
      const url=new URL(req.url,'http://localhost');
      const body = req.method === 'POST'
        ? JSON.parse(await readBody(req, 24 * 1024 * 1024, '消息内容过大，请减少附件或选中的图层再发送。')) : {};
      if (req.url === '/setup/approve' && req.method === 'POST') {
        if (origin) return send(403, { error: '仅支持本机安装助手。' });
        if (!pairing.approve(body)) return send(400,{error:'本次授权已失效，请重新复制授权指令。'});
        return send(200,{approved:true});
      }
      if (url.pathname === '/maintenance' && req.method === 'POST') {
        if (origin) return send(403, { error: '仅支持本机维护。' });
        return maintain(body, send);
      }
      const retry = url.pathname === '/connector-update/retry';
      if (retry || url.pathname === '/connector-update') {
        if (req.method !== (retry ? 'POST' : 'GET')) return send(405, { error: '此操作不可用。' });
        let failure;
        if (retry) {
          try { await updater.retry(available); }
          catch (error) { failure = { phase: 'failed', issue: publicUpdateFailure(error).issue }; }
        }
        const trial = !origin && process.env.VIZZIE_TRIAL;
        send(200, {
          ...updater.status(),
          ...failure,
          updateProtocol: 3,
          installed: { version: VERSION },
          startupIssue,
          ...(trial && { trial: sha256(trial) }),
        });
        if (!retry && !starting && startupIssue === 'doubao_upgrade' && !connected())
          void recoverDiscovery().catch(()=>{});
        return;
      }
      if (url.pathname.startsWith('/login/')) {
        if (maintaining()) return send(503,{error:'连接程序正在维护，请稍后重试。'});
        return login.handle(req,url,body,send);
      }
      // All previous routes operate without a session, model or verified CLI.
      if(req.method==='GET'&&url.pathname==='/capabilities')return send(200,await capabilities());
      if(req.method==='POST'&&url.pathname==='/refresh')return send(200,await capabilities(true));
      const route = url.pathname.match(/^\/chats(?:\/([a-f0-9-]{36})(?:\/(.+))?)?$/i);
      if (!route) return send(404,{error:'入口不存在。'});
      const [, id, resource] = route;
      if (req.method === 'GET' && !id) return send(200, await listChats());
      const native = codex?.get(id);
      if (native || !id && body.agent === 'codex') {
        if (!codex) return send(409, { error:'Codex 暂不可用。' });
        await codex.check();
        if (native ? codex.get(id) !== native : body.accountScope !== codex.scope)
          return send(409, { error:'无法确认当前 Codex 账号。' });
        if (!id) return send(201, codex.create());
      } else {
        if (starting) throw accountError(startupIssue || 'doubao_starting');
        await checkAccount();
      }
      if(req.method==='POST' && !id){
        if (res.destroyed) return;
        const slot=standby;
        const unclaimed=slot && !slot.closing && !slot.sessionId && !store.has(slot.chat.id);
        const chat=store.create(initialPermission(permissionOptions),unclaimed ? slot.chat.id : undefined);
        if(unclaimed){
          slot.chat=chat;
          recentChatId=chat.id;
        }else focusChat(chat.id);
        return send(201,chat);
      }
      if (!id) return send(404,{error:'入口不存在。'});
      if (!native && req.method==='GET' && (!resource || resource==='events') && store.missing(id)) {
        return send(404,{issue:'chat_missing',error:'找不到这段对话。'});
      }
      const chat = native || store.get(id);
      if (native && req.method === 'GET') {
        if (!resource || resource === 'events') return send(200, await codex.snapshot(chat, url.searchParams.get('requestId')));
        if (resource === 'files') return send(200, []);
        return send(404,{error:'入口不存在。'});
      }
      if (!native) releaseCached(chat);
      if (req.method==='GET' && resource === 'files') return send(200,await listReplyFiles(store.root,chat));
      const file = resource?.match(/^(?:assets|files\/([a-f0-9-]{36}))\/([a-f0-9]{64})$/i);
      if (req.method==='GET' && file) {
        const [, requestId, digest] = file;
        const {asset, bytes} = requestId
          ? {bytes:await readReplyFile(store.root,chat,requestId,digest)}
          : await assetBytes(chat,digest);
        if (!bytes) return send(404,{error:'本轮交付文件已变化或无法读取。'});
        res.writeHead(200,{'Content-Type':asset?.mimeType || 'application/octet-stream','Content-Length':bytes.length,
          'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff',
          ...(!asset || asset.exported ? {'Content-Disposition':'attachment'} : {})});
        return res.end(bytes);
      }
      if (req.method === 'GET' && (!resource || resource === 'events')) {
        const params = url.searchParams;
        const older = resource && params.has('before');
        const cursor = Number(params.get(older ? 'before' : 'after'));
        if (!Number.isSafeInteger(cursor) || cursor < 0) return send(400, { error:'消息位置无效。' });
        if (older) return send(200, store.page(chat, cursor));
        const from = Number(params.get('from')), through = Number(params.get('through'));
        const loaded = Number.isSafeInteger(from) && from > 0 && Number.isSafeInteger(through) && through >= from
          ? { from, through } : undefined;
        if (!resource || !cursor) history.schedule(chat);
        return send(200, resource
          ? store.updates(chat, cursor, loaded)
          : store.snapshot(chat, params.get('requestId'), cursor, loaded));
      }
      if(req.method==='POST'&&resource==='rename'){
        const title=typeof body.title==='string'?body.title.trim():'';
        if(!title||title.length>40||/[\x00-\x1f]/.test(title))return send(400,{error:'请输入 1 至 40 个字符的对话名称。'});
        const prior={title:chat.title,renamed:chat.renamed};
        Object.assign(chat,{title,renamed:true});
        try { owner(chat).save(chat); }
        catch(error) { Object.assign(chat,prior); throw error; }
        return send(200,{title});
      }
      if (req.method === 'POST' && resource === 'turn') {
        if (res.destroyed) return;
        return acceptTurn(chat, body, send);
      }
      const turn = turns.get(chat.id);
      if(req.method==='POST'&&resource==='cancel'){
        if(!validId(body?.requestId))return send(409,{error:'无法确认要停止的消息。请重新打开最新版插件再试。'});
        if(body.requestId!==turn?.requestId)return send(409,{error:'这条消息的处理已结束。'});
        stopTurn(turn);
        return send(202,{state:chat.state});
      }
      const prompt = turn && turnActive(chat, turn.requestId) && turn.pending.get(body?.id);
      if (req.method === 'POST' && resource === 'answer') {
        if (prompt?.kind !== 'question') return send(409, { error: '这个提问已失效。' });
        const { action } = body;
        if (!['accept', 'decline', 'cancel'].includes(action)) return send(400, { error: '无效的回答操作。' });
        const answer = action === 'accept' ? validateElicitationAnswer(prompt.data, body.content) : null;
        prompt.resolve(answer ? { action, content: answer.content } : { action },
          { action, answers: answer?.answers, answerPairs: answer?.answerPairs, ...(action === 'cancel' && { closedByUser: true }) });
        return send(200, { ok: true });
      }
      if (req.method === 'POST' && resource === 'permission') {
        if (prompt?.kind !== 'permission' || !prompt.data.options.some(o => o.optionId === body.optionId))
          return send(409, { error: '这次授权请求已失效。' });
        prompt.resolve({ outcome: 'selected', optionId: body.optionId });
        return send(200, { ok: true });
      }
      send(404,{error:'入口不存在。'});
    } catch (error) {
      const issue = error.accountIssue || (['doubao_unavailable','doubao_upgrade'].includes(error.issue) ? error.issue : undefined);
      send(error.accountIssue ? 409 : 400, { error: error.message, issue });
    }
  }
  const wss=new WebSocketServer({noServer:true,maxPayload:12*1024*1024});
  server.on('upgrade',(req,socket,head)=>{
    if (closing || !server.listening || req.url !== '/events' || !localRequest(req)) return socket.destroy();
    wss.handleUpgrade(req,socket,head,peer=>wss.emit('connection',peer));
  });
  wss.on('connection',peer=>{
    peer.on('error',()=>peer.terminate());
    peer.missedPongs=0;
    peer.on('pong',()=>{peer.missedPongs=0;});
    peer.on('message',()=>{peer.missedPongs=0;});
    peer.connectionId=randomUUID();
    const timeout=setTimeout(()=>peer.close(),5000);peers.add(peer);
    peer.on('close',(code, reason)=>{
      clearTimeout(timeout);
      peers.delete(peer);
      const dismissed = code === 1000 && reason?.toString() === 'panel-closed';
      store?.release(peer, !!peer.viewId && !closing && !dismissed);
      if(peer.authenticated)panelActivity();
      canvas?.disconnect(peer);
    });
    peer.on('message',async bytes=>{try{
      if (peer.readyState !== 1) return;
      const msg=JSON.parse(bytes.toString());
      if (!peer.authenticated) {
        if (peer.checking || msg.type !== 'hello' || !equal(msg.token,token)) return peer.close();
        // Local pairing outlives the CLI login. Do not open the event stream
        // on that credential alone, even when there are no panels to poll.
        peer.checking = true;
        let rows;
        try { rows = await listChats(msg.codexScope || null); }
        catch (error) {
          if (peer.readyState === 1) peer.send(JSON.stringify({type:'account_issue',issue:error.accountIssue}));
          return peer.close();
        }
        if (peer.readyState !== 1 || closing || (accountIssue && !msg.codexScope)) return peer.close();
        if (msg.codexScope === codex?.scope) peer.codexScope = msg.codexScope;
        peer.viewId = panelId(msg.panelId);
        peer.authenticated = true;
        clearTimeout(timeout);
        panelActivity();
        peer.send(JSON.stringify({type:'ready',chats:rows}));
        return;
      }
      if(msg.type==='chat_view'){
        const drafts=Array.isArray(msg.draftChatIds)?msg.draftChatIds:[];
        if (!store || accountIssue) return;
        store.protect(peer,[msg.chatId,...drafts]);
        if (store.has(msg.chatId) && peer.openChatId !== msg.chatId) {
          focusChat(msg.chatId);
          const chat = store.get(msg.chatId);
          releaseCached(chat);
          history.schedule(chat, { reopen: true });
        }
        const enteredHome = msg.agent !== 'codex' && msg.chatId === '' && peer.openChatId !== '';
        peer.openChatId = msg.agent === 'codex' ? undefined : msg.chatId;
        if (enteredHome) {
          // Keep the one warm slot for a conversation still open in another panel.
          if (standby?.sessionId && ![...peers].some(p => p.openChatId===standby.chat.id)) {
            await invalidatePrewarm();
          }
          if (peer.openChatId==='' && peers.has(peer)) primeConnection();
        }
      }
      else await canvas?.receive(peer,msg);
    } catch { peer.close(); }});
  });
  // A missing Doubao login must not gate the paired Codex client.
  if (codex && retryStartup) void startDoubao().catch(() => { startupIssue ||= 'account_unavailable'; });
  else await startDoubao();
  // Native WebSocket control frames work with older panels and do not count
  // as agent progress. Allow a missed ping during system sleep.
  const heartbeat=setInterval(()=>{
    if (openPanels() && !closing) {
      if (!identity && !starting) void checkAccount().catch(()=>{});
      if (codex?.connected) void codex.check().catch(()=>{});
    }
    for(const peer of peers)if(peer.authenticated && peer.readyState===1) {
      if(peer.missedPongs>=2)peer.terminate();
      else { peer.missedPongs++; peer.ping(); }
    }
  },heartbeatMs);
  heartbeat.unref();
  return {server,get store(){return store;},get client(){return discovery?.client;},capabilities,close:async()=>{
    clearInterval(heartbeat);
    closing=true;
    clearTimeout(idleTimer);
    login.cancel();
    updater.close();
    wakeStartup?.();
    codex?.close();
    store?.close();
    const historyClosed=history.close();
    const standbyClosed=invalidatePrewarm();
    const activeTurns=[...turns.values()];
    for(const turn of activeTurns){
      if(turn.chat.state==='finishing')continue;
      if(turn.prompted){
        turn.disconnected=Error('本地连接已结束。');
        turn.rejectPrompt(turn.disconnected);
      }
      stopTurn(turn);
    }
    for(const p of peers)p.close();
    wss.close();
    await Promise.all([historyClosed,standbyClosed,closeDiscovery(),
      ...activeTurns.map(turn=>closeConnection(turn.connection))]);
    await Promise.all(activeTurns.map(turn=>turn.done));
    // Turns have drained. Bound the remaining socket wait.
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
  const codexBinary = process.env.VIZZIE_CODEX_BIN ||
    ({ darwin:macCodexBinary, win32:windowsCodexBinary }[process.platform] || 'codex');
  createDoubaoBridge({root,retryStartup:true,codexBinary,port:Number(process.env.VIZZIE_DOUBAO_PORT)||4322,binary:process.env.VIZZIE_DOUBAO_BIN||'doubao'})
    .then(bridge => {
      console.log('Vizzie Deskmate 本地连接已启动（127.0.0.1）。');
      const stop = () => void bridge.close().then(() => process.exit());
      for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, stop);
      watchWindowsLauncher(stop);
    })
    .catch(error=>{console.error(error.message);process.exitCode=1;});
}
