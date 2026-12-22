import { setTimeout as delay } from 'node:timers/promises';
import { latestTurnOutcome } from './doubao-reply.js';

const historyTimeout = 90_000;
const followUpWait = 40_000;
const identified = id => typeof id === 'string' && id.length > 0 && id.length <= 1024;
const toolUpdate = update => ['tool_call', 'tool_call_update'].includes(update.sessionUpdate);

// Only a dispatched request can own a native user message. A connection can carry
// late output from other tasks even after a successful load and a fresh prompt.
export function historyPlan(chat) {
  const turns = new Map();
  for (const event of chat.events) {
    const { requestId, kind, data } = event;
    if (kind === 'user') turns.set(requestId, { requestId, user: data, events: [], tools: new Set(), messages: new Set() });
    const turn = turns.get(requestId);
    if (!turn) continue;
    if (kind === 'started') turn.started = data;
    if (kind === 'finished') {
      turn.finished = data;
      turn.finishedAt = event.at;
    }
    if (kind === 'history_checked') turn.checked = true;
    if (kind === 'native_history' && data.sessionId === chat.sessionId) turn.recovered = data;
    if ((kind === 'native' || kind === 'native_pending') && data.sessionUpdate === 'agent_message_chunk' && identified(data.messageId)) {
      turn.messages.add(data.messageId);
    }
    if (kind === 'native') {
      if (toolUpdate(data) && identified(data.toolCallId)) {
        turn.tools.add(data.toolCallId);
        turn.trailingTool = data.status;
      }
      if (data.sessionUpdate === 'user_message_chunk' && identified(data.messageId)) turn.userId = data.messageId;
    }
    turn.events.push(event);
  }
  const sent = [...turns.values()].filter(turn => turn.started?.sessionId === chat.sessionId && !turn.finished?.rejected);
  let pending = false, previousMissing = false, unresolvedWork = false;
  for (const [index, turn] of sent.entries()) {
    const state = turn.finished?.state || chat.requests[turn.requestId]?.state;
    // Older logs lack the quarantine flag. In particular a contaminated second
    // turn may have an apparently complete answer, so include it in the repair.
    turn.guarded = turn.started.verifyHistory || unresolvedWork || previousMissing;
    const missing = !turn.guarded && state === 'done' && turn.tools.size > 0 &&
      (!!turn.finished?.checkingReplyUntil || latestTurnOutcome(turn.events.filter(event =>
        event.kind !== 'native_history'), state)?.reply === 'missing_reply');
    const interrupted = (state === 'interrupted' || state === 'failed' && !turn.finished?.stopReason) &&
      (turn.tools.size > 0 || !!turn.userId || index === 0 && turn.messages.size > 0);
    turn.check = !turn.recovered && (missing || interrupted || turn.guarded && state === 'done');
    if (missing && turn.messages.size && turn.trailingTool !== 'completed') {
      turn.progressIds = new Set(turn.messages);
    }
    pending ||= turn.check;
    unresolvedWork ||= !turn.guarded && turn.check && turn.tools.size > 0;
    previousMissing = missing;
    // Only the initial session/new stream can supply a trusted assistant ID.
    if (turn.guarded) turn.observed = turn.messages;
    if (index || turn.guarded) turn.messages = new Set();
    if (turn.guarded) {
      turn.tools.clear();
      turn.userId = undefined;
    }
  }
  const last = sent.at(-1);
  return { sent, pending, guardNext: unresolvedWork || !!previousMissing,
    waitUntil: last?.check && last.progressIds && !last.checked ? last.finishedAt + followUpWait : 0 };
}

// Group exclusively by native user boundaries. Never retain thoughts, tool
// arguments, tool output or unrelated session metadata from a read-only load.
function groupHistory(updates) {
  const groups = [], owners = new Map();
  const mark = (key, group) => {
    if (owners.has(key) && owners.get(key) !== group) return false;
    owners.set(key, group);
    return true;
  };
  let group;
  for (const update of updates) {
    const { messageId, toolCallId, content, sessionUpdate } = update;
    if (sessionUpdate === 'user_message_chunk') {
      if (!identified(messageId)) return;
      if (group?.id !== messageId || group.tools.size || group.answers.size) {
        group = { index: groups.length, id: messageId, text: '', tools: new Map(), answers: new Map(), final: new Set() };
        if (!mark('user:' + messageId, group)) return;
        groups.push(group);
      }
      if (content?.type === 'text' && typeof content.text === 'string') group.text += content.text;
    } else if (group && toolUpdate(update)) {
      if (!identified(toolCallId) || !mark('tool:' + toolCallId, group)) return;
      group.tools.set(toolCallId, update.status);
      group.final.clear();
    } else if (group && sessionUpdate === 'agent_message_chunk' && content?.type === 'text') {
      if (!identified(messageId)) continue;
      if (!mark('answer:' + messageId, group) || typeof content.text !== 'string') return;
      group.answers.set(messageId, (group.answers.get(messageId) || '') + content.text);
      group.final.add(messageId);
    }
  }
  return { groups, owners };
}

export function nativeCorrections(plan, updates) {
  const history = groupHistory(updates);
  if (!history) return [];
  const { groups, owners } = history;
  const corrections = [];
  let previous, unresolved = false;
  for (const [index, turn] of plan.sent.entries()) {
    const userId = turn.recovered?.userMessageId || turn.userId;
    const anchors = new Set([
      userId && owners.get('user:' + userId),
      ...[...turn.tools].map(id => owners.get('tool:' + id)),
      ...[...turn.messages].map(id => owners.get('answer:' + id)),
    ].filter(Boolean));
    if (anchors.size > 1) return [];
    let [group] = anchors;
    const expected = turn.started.sentText ?? (turn.user.skill ? undefined : turn.user.text);
    // A follow-up has no trustworthy live IDs. Require the complete ordered
    // sequence, an anchored predecessor and the exact dispatched user block.
    const next = groups[index];
    const attachments = turn.started.attachments;
    const match = attachments?.length
      ? next && (!expected || next.text.startsWith(expected)) && attachments.every(file =>
        next.text.includes(file.id) || next.text.includes(file.name))
      : expected && next?.text === expected;
    if (!group && !userId && previous && groups.length === plan.sent.length &&
        groups[index - 1] === previous && match) group = next;
    if (group && expected && group.text && group.text !== expected && !turn.user.attachments?.length) return [];
    if (group && userId && group.id !== userId) return [];
    if (group && previous && group.index <= previous.index) return [];
    previous = group;
    if (turn.progressIds && turn.check && ![...(group?.final || [])].some(id => !turn.progressIds.has(id))) unresolved = true;
    if (!group || !turn.check || !group.final.size ||
        [...group.tools.values()].some(status => !['completed', 'failed', 'cancelled'].includes(status))) continue;
    const answers = [...group.answers].map(([messageId, text]) => ({ messageId, text, final: group.final.has(messageId) }));
    // A native task can also finish *after* the next user's group has begun.
    // Do not assign a new, unseen trailing message to that follow-up.
    if (unresolved && turn.guarded && !answers.some(answer => answer.final && turn.observed.has(answer.messageId))) continue;
    // Completion of the original tool alone does not turn its earlier progress
    // message into a new answer. Wait for a distinct native message.
    if (!answers.some(answer => answer.final && answer.text.trim() && !turn.progressIds?.has(answer.messageId))) continue;
    for (const answer of answers) if (turn.progressIds?.has(answer.messageId)) answer.final = false;
    corrections.push({ requestId: turn.requestId, data: {
      sessionId: turn.started.sessionId, userMessageId: group.id, answers,
      tools: [...group.tools].map(([toolCallId, status]) => ({ toolCallId, status })),
    } });
  }
  return corrections;
}

async function readHistory(client, sessionId, cwd, signal) {
  const updates = [];
  let size = 0;
  client.on('notification', ({ method, params }) => {
    if (signal.aborted || method !== 'session/update' || params?.sessionId !== sessionId) return;
    const update = params.update;
    if (!update || !toolUpdate(update) && !['user_message_chunk', 'agent_message_chunk'].includes(update.sessionUpdate)) return;
    const { sessionUpdate, messageId, toolCallId, status, content } = update;
    size += content?.type === 'text' ? content.text?.length || 0 : 0;
    if (updates.length >= 40000 || size > 8 * 1024 * 1024) return;
    updates.push({ sessionUpdate, messageId, toolCallId, status, content: content?.type === 'text' ? content : undefined });
  });
  client.on('request', message => {
    try { client.reject(message.id, 'Read-only history'); } catch { /* already closed */ }
  });
  await client.start();
  signal.throwIfAborted();
  const info = await client.load(sessionId, cwd, []);
  if (!info || info.sessionId && info.sessionId !== sessionId || updates.length >= 40000 || size > 8 * 1024 * 1024) return [];
  return updates;
}

// Each run is bounded and belongs to one inactive chat and account. A new
// foreground turn cancels its reader; only the next idle period can resume it.
export function historyRecovery({ createClient, sameAccount, idle, append, delays = [500, 3000, 6500, 11000, 18000, 24000] }) {
  const active = new Map();
  function stop(chat) {
    const job = active.get(chat);
    if (!job) return;
    active.delete(chat);
    job.controller.abort();
    return job.closing;
  }
  function schedule(chat) {
    if (active.has(chat) || !idle(chat)) return;
    const plan = historyPlan(chat);
    if (!plan.pending) return;
    const { sessionId, cwd } = chat;
    const job = { controller: new AbortController() };
    const { signal } = job.controller;
    const current = () => !signal.aborted && idle(chat) &&
      chat.sessionId === sessionId && chat.cwd === cwd;
    active.set(chat, job);
    const deadline = setTimeout(() => job.controller.abort(), historyTimeout);
    deadline.unref();
    const run = async () => {
      for (const ms of delays) {
        await delay(ms, undefined, { signal, ref: false });
        if (!current() || !(await sameAccount(signal)) || !current()) return;
        const client = createClient(chat);
        job.closing = null;
        const close = () => job.closing ??= Promise.resolve().then(() => client.close()).catch(() => false);
        signal.addEventListener('abort', close, { once: true });
        let updates;
        try {
          updates = await readHistory(client, sessionId, cwd, signal);
        } catch {
          continue;
        } finally {
          await close();
          signal.removeEventListener('abort', close);
        }
        if (!current() || !(await sameAccount(signal)) || !current()) return;
        for (const correction of nativeCorrections(plan, updates)) {
          if (!current() || !append(chat, correction)) return;
          plan.sent.find(turn => turn.requestId === correction.requestId).check = false;
        }
        if (!plan.sent.some(turn => turn.check)) return;
      }
    };
    job.done = run().catch(() => { /* Retry on reopen without altering the original record. */ }).finally(() => {
      clearTimeout(deadline);
      if (active.get(chat) === job) {
        active.delete(chat);
        for (const turn of plan.sent) {
          if (idle(chat) && turn.check && !turn.checked && turn.finished?.checkingReplyUntil)
            append(chat, { requestId: turn.requestId, checked: true });
        }
      }
    });
  }
  async function waitForPrevious(turn) {
    const { chat } = turn;
    if (!chat.sessionId) return;
    const plan = historyPlan(chat);
    turn.verifyHistory = plan.guardNext;
    const remaining = plan.waitUntil - Date.now();
    if (remaining > 0) {
      turn.waitingHistory = true;
      schedule(chat);
      const job = active.get(chat);
      if (job) {
        let timer;
        try {
          await Promise.race([job.done, new Promise(resolve => {
            turn.stopWaiting = resolve;
            timer = setTimeout(resolve, remaining);
          })]);
        } finally {
          clearTimeout(timer);
          turn.stopWaiting = undefined;
        }
      }
    }
    await stop(chat);
  }
  function pendingReply(chat, requestId, state, stopReason) {
    if (state !== 'done') return;
    const finished = { kind: 'finished', requestId, data: { state, stopReason } };
    const last = historyPlan({ ...chat, events: [...chat.events, finished] }).sent.at(-1);
    if (last?.requestId === requestId && last.check) return { checkingReplyUntil: Date.now() + historyTimeout };
  }
  return { schedule, waitForPrevious, pendingReply, close: () => Promise.all([...active.keys()].map(stop)) };
}
