import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { startAppServer } from './codex-app-server.js';
import { codexInput, codexResult, threadEvents, unknownResult } from './codex-thread.js';
import { codexItem } from './codex-items.js';
import { codexRequest } from './codex-requests.js';
import { cacheEvent } from './doubao-reply.js';
import { validId } from './doubao-store.js';
import { saveInputs } from './doubao-assets.js';
import { skillAccountScope } from './doubao-discovery.js';
import { isActiveTaskState } from './doubao-operation-contract.js';

const skillKey = s => 'codex:' + createHash('sha256').update(s.path).update('\0').update(s.name).digest('hex');
const missingThread = e => e.code === -32600 && /no rollout found for thread id|thread not found/i.test(e.message);
const belongs = turn => turn?.chat.agent === 'codex';

export function codexConnection({ root, binary, turns, publish, ask, activity, disconnected,
  promptIdleTimeoutMs, toolIdleTimeoutMs, cancelGraceMs }) {
  const storage = path.join(root, 'codex');
  // A new thread initially inherits the server cwd. Keep account indexes out of it.
  const cwd = path.join(storage, 'server');
  const chats = new Map();
  let client, scope, catalog, checking, directory, closed = false;

  async function connect() {
    if (!client) {
      const command = typeof binary === 'function' ? await binary() : binary;
      if (closed) throw Error('Codex 连接已断开。');
      fs.mkdirSync(cwd, { recursive:true, mode:0o700 });
      const rpc = startAppServer({ cwd, binary:command, onMessage:message => receive(rpc, message),
        onClose() {
          if (client !== rpc) return;
          client = catalog = undefined;
          for (const turn of turns.values()) {
            if (turn.rpc === rpc && turn.submitted) void reconcile(turn);
          }
          if (scope) disconnected();
        },
      });
      client = rpc;
    }
    return client;
  }

  async function account() {
    const rpc = await connect();
    await rpc.ready;
    const { account } = await rpc.request('account/read').catch(error => {
      rpc.close();
      throw error;
    });
    // Never share native history between credentials whose identity the
    // protocol does not disclose (for example an opaque API key).
    const current = account?.type === 'chatgpt' && account.email
      ? skillAccountScope('codex\0' + account.email + '\0' + (account.workspaceName || '')) : undefined;
    if (rpc !== client || !current || scope && current !== scope) {
      if (rpc === client && scope) {
        scope = catalog = undefined;
        // An account switch invalidates live prompts as well as future reads.
        // Clear the broadcast scope before settling the previous user's turns.
        for (const turn of turns.values()) if (belongs(turn)) finish(turn, { state:'interrupted', error:unknownResult });
        chats.clear();
        rpc.close();
        disconnected();
      }
      throw Error('无法确认当前 Codex 账号。');
    }
    if (!scope) {
      directory = path.join(storage, current);
      fs.mkdirSync(directory, { recursive:true, mode:0o700 });
      for (const name of fs.readdirSync(directory)) {
        if (!name.endsWith('.json') || !validId(name.slice(0, -5))) continue;
        try {
          const link = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
          if (link.id + '.json' !== name || link.agent !== 'codex' || !link.requests) continue;
          const requestId = Object.keys(link.requests).at(-1);
          if (isActiveTaskState(link.state)) link.state = link.requests[requestId].state = 'interrupted';
          chats.set(link.id, { ...link, requestId, events:[] });
        } catch { /* A damaged link cannot authorize another native thread. */ }
      }
      scope = current;
    }
    return rpc;
  }
  function check() {
    return checking ??= account().finally(() => { checking = undefined; });
  }

  async function skills(rpc, forceReload) {
    // Leave room in the panel's 7.5s connection probe. An explicit refresh
    // can wait longer, but neither scan may disconnect unrelated turns.
    const reply = await rpc.request('skills/list', { cwds:[cwd], forceReload }, forceReload ? 12_000 : 3500);
    return reply.data.flatMap(row => row.skills).filter(s => s.enabled && s.path && s.name);
  }
  async function capabilities(refresh) {
    const rpc = await check();
    if (catalog && !refresh) return catalog;
    const models = [];
    let cursor;
    do {
      const page = await rpc.request('model/list', { cursor });
      for (const m of page.data) {
        if (m.hidden || !m.model) continue;
        models.push({ agent:'codex', id:m.model, name:m.displayName || m.model,
          efforts:m.supportedReasoningEfforts.map(e => e.reasoningEffort),
          default_effort:m.defaultReasoningEffort, is_default:m.isDefault });
      }
      cursor = page.nextCursor;
    } while (cursor);
    const active = models.find(m => m.is_default) || models[0];
    if (!active) return;
    const entries = await skills(rpc, refresh).catch(() => []);
    if (rpc !== client) return;
    return catalog = { agent:'codex', connected:true, accountScope:scope, models, detachedSelection:true,
      preferred:{ model:active.id, effort:active.default_effort },
      // Codex's sandbox and approval policy do not have a 1:1 VD mode.
      permissionOptions:[], accountSkillProtocol:2,
      skills:entries.map(s => ({ name:s.name, key:skillKey(s), displayName:s.interface?.displayName,
        description:s.interface?.shortDescription || s.shortDescription || s.description,
        available:true, verified:true, sourceType:s.scope === 'user' ? 'personal' : 'system' })),
    };
  }

  function create() {
    const id = randomUUID();
    const chat = { id, agent:'codex', createdAt:Date.now(), state:'idle', seq:0, requests:{}, events:[] };
    chats.set(id, chat);
    return { id, agent:'codex' };
  }
  function summary({ id, agent, title, renamed, state, createdAt, updatedAt, model, effort, seq, historyOnly }) {
    return { id, agent, title, renamed, state, createdAt, updatedAt, model, effort, seq, historyOnly };
  }
  function save(chat) {
    if (chats.get(chat.id) !== chat) throw Error('Codex 账号已切换。');
    const file = path.join(directory, chat.id + '.json');
    const link = { ...summary(chat), threadId:chat.threadId, requests:chat.requests };
    fs.writeFileSync(file + '.tmp', JSON.stringify(link), { mode:0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  function event(chat, kind, data, requestId = chat.requestId) {
    const row = { kind, data, requestId, seq:++chat.seq, at:Date.now() };
    if (chat.requests[requestId]) chat.requests[requestId].state = chat.state;
    if (kind === 'user' || kind === 'finished') chat.updatedAt = row.at;
    cacheEvent(chat.events, row);
    return row;
  }
  function accept(chat, requestId, fingerprint, header, title) {
    const prior = { ...chat };
    if (!chat.seq && !chat.renamed) chat.title = title;
    chat.requestId = requestId;
    chat.state = 'connecting';
    chat.requests[requestId] = { fingerprint };
    const row = event(chat, 'user', header);
    // Commit the receipt before acknowledging the panel or touching turn/start.
    try { save(chat); } catch (error) {
      chat.events.pop();
      delete chat.requests[requestId];
      Object.assign(chat, prior);
      throw error;
    }
    return row;
  }

  async function readThread(rpc, threadId) {
    try {
      return await rpc.request('thread/read', { threadId, includeTurns:true });
    } catch (e) {
      // A cold server can report “not loaded”. Only a failed resume can
      // distinguish that response from a genuinely missing rollout.
      if (e.code !== -32600 || !/thread not loaded/i.test(e.message)) throw e;
      return rpc.request('thread/resume', { threadId });
    }
  }

  async function snapshot(chat, requestId) {
    const { seq, threadId } = chat;
    if (threadId && !turns.has(chat.id)) {
      try {
        const { thread } = await readThread(client, threadId);
        if (thread.id === threadId && chat.seq === seq && !turns.has(chat.id)) {
          const rows = threadEvents(thread, chat.requests);
          const last = rows.at(-1);
          if (last && last.requestId === chat.requestId) {
            chat.state = chat.requests[last.requestId].state = last.data.state;
            chat.events = rows;
          } else if (!chat.events.length) chat.events = rows;
        }
      } catch (e) {
        if (missingThread(e)) { chat.historyOnly = true; save(chat); }
        else if (!chat.events.length && chat.state !== 'interrupted') throw e;
      }
    }
    if (chats.get(chat.id) !== chat) throw Error('Codex 账号已切换。');
    // There may be a durable receipt but no native message if the connector
    // exited between accepting the request and receiving its turn ID.
    if (chat.state === 'interrupted' && chat.events.at(-1)?.requestId !== chat.requestId) {
      chat.events.push({ kind:'finished', requestId:chat.requestId, seq:chat.events.length + 1,
        at:chat.updatedAt, data:{ state:'interrupted', error:unknownResult } });
    }
    chat.seq = Math.max(chat.seq, chat.events.length);
    const requests = {};
    if (validId(requestId) && chat.requests[requestId]) {
      requests[requestId] = { state:chat.requests[requestId].state,
        events:chat.events.filter(e => e.requestId === requestId && (e.kind === 'user' || e.kind === 'finished')) };
    }
    return { ...summary(chat), events:chat.events, requests, reset:true };
  }

  function current(turn) {
    return turns.get(turn.chat.id) === turn && chats.get(turn.chat.id) === turn.chat;
  }
  function finish(turn, data) {
    const { chat, requestId } = turn;
    if (turns.get(chat.id) !== turn) return;
    clearTimeout(turn.timer);
    chat.state = data.state;
    for (const pending of turn.pending.values()) pending.resolve();
    turns.delete(chat.id);
    if (chats.get(chat.id) === chat) {
      publish(chat, 'finished', { ...data, historyOnly:chat.historyOnly }, requestId);
      try { save(chat); } catch { /* The pre-dispatch receipt remains durable. */ }
    }
    activity();
  }

  function watch(turn) {
    if (turn.recovering || turn.chat.state === 'cancelling') return;
    clearTimeout(turn.timer);
    if (turn.chat.state !== 'running') return;
    turn.timer = setTimeout(() => stop(turn), turn.items.size ? toolIdleTimeoutMs : promptIdleTimeoutMs);
    turn.timer.unref();
  }

  async function complete(turn, result) {
    const { chat, rpc, turnId } = turn;
    const data = codexResult(result, chat.state === 'cancelling');
    // Interrupt leaves unified exec terminals alive. Only stop commands started
    // by this turn, never an interaction with an older terminal or a new server.
    if (data.state === 'cancelled' && turn.interrupting && result.id === turnId && rpc === client) {
      clearTimeout(turn.timer);
      const stops = [];
      for (const item of turn.items.values()) {
        if (item.turnId !== turnId || item.type !== 'commandExecution' ||
            item.source !== 'unifiedExecStartup' || !item.processId) continue;
        stops.push(rpc.request('thread/backgroundTerminals/terminate',
          { threadId:chat.threadId, processId:item.processId }, cancelGraceMs));
      }
      // Older servers may only support the already-confirmed turn interruption.
      await Promise.allSettled(stops);
    }
    finish(turn, data);
  }

  // On transport loss read the native result once. Never turn an uncertain
  // dispatch into a second turn/start, even if the original reply was lost.
  async function reconcile(turn) {
    if (turn.recovering || !current(turn)) return;
    turn.recovering = true;
    clearTimeout(turn.timer);
    const { chat, requestId, turnId } = turn;
    if (chat.threadId && turn.submitted) {
      try {
        const rpc = await check();
        const { thread } = await readThread(rpc, chat.threadId);
        if (!current(turn)) return;
        const result = thread.id === chat.threadId && thread.turns.find(t => t.id === turnId ||
          t.items.some(item => item.type === 'userMessage' && item.clientId === requestId));
        if (result && result.status !== 'inProgress') {
          chat.requests[requestId].turnId = result.id;
          for (const item of result.items) {
            const data = codexItem(item);
            if (data) publish(chat, 'codex', data);
          }
          return complete(turn, result);
        }
      } catch { /* An unreadable native result is not a confirmed failure. */ }
    }
    finish(turn, { state:'interrupted', error:unknownResult });
  }

  function interrupt(turn) {
    if (!turn.turnId || turn.interrupting) return;
    turn.interrupting = true;
    void turn.rpc.request('turn/interrupt', { threadId:turn.chat.threadId, turnId:turn.turnId })
      .catch(() => reconcile(turn));
  }
  function stop(turn) {
    const { chat } = turn;
    if (chat.state === 'cancelling') return;
    chat.state = 'cancelling';
    for (const prompt of turn.pending.values()) prompt.resolve();
    publish(chat, 'state', { state:'cancelling' });
    if (!turn.submitted) return finish(turn, { state:'cancelled' });
    clearTimeout(turn.timer);
    turn.timer = setTimeout(() => void reconcile(turn), cancelGraceMs);
    interrupt(turn);
  }

  function receive(rpc, message) {
    if (rpc !== client) return;
    const { id, method, params:p } = message;
    if (method === 'account/updated') void check().catch(() => {});
    const turn = p?.threadId && [...turns.values()].find(t => t.rpc === rpc && t.chat.threadId === p.threadId);
    const turnId = p?.turnId || p?.turn?.id;
    if (!turn?.submitted || !current(turn) || turnId && turn.turnId && turnId !== turn.turnId) {
      if (id != null) rpc.send({ id, error:{ code:-32601, message:'No active turn' } });
      return;
    }
    const { chat } = turn;
    if (id != null) {
      const prompt = codexRequest(message, turn.items.get(p.itemId));
      if (!prompt) return rpc.send({ id, error:{ code:-32601, message:'Unsupported request' } });
      if (prompt.result || chat.state === 'cancelling')
        return rpc.send({ id, result:prompt.result || prompt.answer({ action:'cancel', outcome:'cancelled' }) });
      const resolve = ask(turn, prompt.kind, prompt.data, response => {
        if (turn.prompts.delete(id) && rpc === client) rpc.send({ id, result:prompt.answer(response) });
      });
      turn.prompts.set(id, resolve);
    } else if (method === 'serverRequest/resolved') {
      const resolve = turn.prompts.get(p.requestId);
      turn.prompts.delete(p.requestId);
      resolve?.();
    } else if (method === 'turn/started') {
      turn.turnId = p.turn.id;
      chat.requests[turn.requestId].turnId = turn.turnId;
      if (chat.state === 'cancelling') interrupt(turn);
    } else if (method === 'turn/completed') {
      return complete(turn, p.turn);
    } else if (method === 'item/agentMessage/delta') {
      publish(chat, 'codex', { type:'agentMessage', id:p.itemId, delta:p.delta });
    } else if (method === 'item/started' || method === 'item/completed') {
      const completed = method === 'item/completed';
      if (completed) turn.items.delete(p.item.id);
      else turn.items.set(p.item.id, { ...p.item, turnId });
      const data = codexItem(p.item, completed);
      if (data) publish(chat, 'codex', data);
    }
    watch(turn);
  }

  async function run(turn, body, files) {
    const { chat, requestId } = turn;
    try {
      // The authenticated HTTP route already checked this client and chat.
      const rpc = turn.rpc = client;
      const model = catalog?.models.find(m => m.id === body.model);
      if (!model || body.effort && !model.efforts.includes(body.effort))
        throw Error('所选模型或思考深度不可用。');
      let skill;
      if (body.skill) {
        skill = (await skills(rpc, true)).find(s => s.name === body.skill && skillKey(s) === body.expectedSkillKey);
        if (!skill || body.expectedSkillAccount !== scope) throw Error('所选技能不可用。');
      }
      if (!current(turn)) return;
      chat.cwd = path.join(directory, chat.id);
      fs.mkdirSync(chat.cwd, { recursive:true, mode:0o700 });
      const { attachments } = await saveInputs(chat, files);
      if (!current(turn)) return;
      // Explicit cwd on thread/start can persist project trust in the user's
      // config. Set the working directory on the turn, before any tool runs.
      const { thread } = chat.threadId
        ? await rpc.request('thread/resume', { threadId:chat.threadId, cwd:chat.cwd, model:model.id })
        : await rpc.request('thread/start', { model:model.id });
      if (!current(turn)) return;
      if (!thread.id || (chat.threadId && thread.id !== chat.threadId) || thread.status?.type === 'active')
        throw Error('无法确认原对话已就绪。');
      chat.threadId = thread.id;
      chat.model = model.id;
      chat.effort = body.effort || model.default_effort;
      chat.state = 'running';
      save(chat);
      publish(chat, 'started', { model:chat.model, modelName:model.name, effort:chat.effort });
      turn.items = new Map();
      turn.prompts = new Map();
      turn.submitted = true;
      watch(turn);
      const { turn:started } = await rpc.request('turn/start', {
        threadId:thread.id, clientUserMessageId:requestId, cwd:chat.cwd, model:chat.model, effort:chat.effort,
        input:codexInput(turn, skill, attachments),
      });
      if (!current(turn)) return;
      turn.turnId = started.id;
      chat.requests[requestId].turnId = started.id;
      if (chat.state === 'cancelling') interrupt(turn);
      try { save(chat); } catch { /* clientUserMessageId also identifies this turn. */ }
    } catch (e) {
      if (!current(turn) || turn.recovering) return;
      if (turn.submitted && ![-32600, -32601, -32602].includes(e.code)) return reconcile(turn);
      if (!turn.submitted && missingThread(e) && chat.threadId) chat.historyOnly = true;
      finish(turn, { state:'failed', rejected:true, error:chat.historyOnly ? '原对话无法恢复。' : e.message });
    }
  }

  return {
    capabilities, check, create, save, summary, event, accept, snapshot, run, stop, watch,
    get scope() { return scope; },
    get connected() { return !!catalog; },
    get:id => chats.get(id),
    list:() => [...chats.values()].filter(c => c.seq).map(summary),
    // Drop the idle app server without disabling the next capability probe.
    releaseIdle() { client?.close(); },
    close() {
      closed = true;
      for (const turn of turns.values()) if (belongs(turn)) finish(turn, { state:'interrupted', error:unknownResult });
      client?.close();
    },
  };
}
