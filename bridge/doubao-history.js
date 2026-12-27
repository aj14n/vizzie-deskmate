import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { nativeEvent, toolUpdate } from './doubao-reply.js';

const historyTimeout = 90_000;
const identified = value => typeof value === 'string' && value.length > 0 && value.length <= 1024;
const finishedTool = status => ['completed', 'failed', 'cancelled'].includes(status);

function needsCheck(turn, state) {
  if (!turn?.started || turn.rejected) return false;
  if (state === 'done') return turn.guarded || !turn.output ||
    [...turn.tools.values()].some(status => status !== 'completed');
  if (state === 'interrupted') return true;
  return state === 'failed' && !turn.stopReason && !!(turn.tools.size || turn.userId || turn.messages.size);
}

// A single direct answer stays visible unless the native journal verifies
// that exact message under an earlier input.
function ownsLiveAnswer(answers, turn) {
  return answers?.some(({ messageId, text }) => messageId === turn.liveReplyId && turn.messages.get(messageId) === text);
}

// Read at turn boundaries, after the stream has been coalesced. One cursor
// covers both legacy snapshots and new events, regardless of sequence gaps.
function track(chat, plan) {
  function settle(state) {
    const turn = plan.current;
    plan.current = null;
    if (!turn?.started || turn.rejected) return;
    turn.index = plan.sent++;
    if (!needsCheck(turn, state)) return;
    // The stream is in memory until the next durable event. After a crash
    // only the original input and started marker may be left.
    if (state === 'interrupted' && !turn.userId && !turn.messages.size && !turn.tools.size) {
      const prompt = turn.user.text?.trim();
      if (!prompt || turn.guarded || chat.events.some(e => e.kind === 'user' &&
          e.requestId !== turn.requestId && e.data.text?.trim() === prompt)) return;
      turn.lostStream = true;
    }
    plan.pending.set(turn.requestId, turn);
  }
  while (plan.cursor < chat.events.length) {
    const { kind, data, requestId } = chat.events[plan.cursor++];
    if (kind === 'user') {
      if (plan.current) settle(chat.requests[plan.current.requestId]?.state);
      plan.current = { requestId, user: data, tools: new Map(), messages: new Map() };
      continue;
    }
    // A crash has no finished event. On the next restart, close the
    // interrupted request before applying its saved recovery marker.
    if (plan.current?.requestId === requestId && (kind === 'native_history' || kind === 'history_checked'))
      settle(chat.requests[requestId]?.state);
    if (kind === 'native_history' && data.sessionId === chat.sessionId) {
      const recovered = plan.pending.get(requestId);
      if (recovered) {
        plan.pending.delete(requestId);
        // An earlier result may appear several questions later. Keep the
        // intervening user anchors until all dependent replies are resolved.
        let needed = false;
        for (const following of plan.pending.values()) {
          if (following.index === recovered.index + 1) following.predecessor = data.userMessageId;
          if (following.index > recovered.index && following.liveReplyId && ownsLiveAnswer(data.answers, following)) {
            following.displaced = true;
            following.checked = false;
          }
          if (!following.liveReplyId || following.displaced) needed = true;
        }
        if (!needed) plan.pending.clear();
      }
      continue;
    }
    if (kind === 'history_checked' && plan.pending.has(requestId)) plan.pending.get(requestId).checked = true;
    if (kind === 'history_progress' && plan.pending.has(requestId)) plan.pending.get(requestId).background = data.running;
    const turn = plan.current;
    if (!turn || requestId !== turn.requestId) continue;
    if (kind === 'started' && data.sessionId === chat.sessionId) {
      turn.started = data;
      turn.guarded = data.verifyHistory || guardNext(plan);
    }
    if (kind === 'finished') {
      turn.rejected = data.rejected;
      turn.stopReason = data.stopReason;
      if (Number.isFinite(data.checkingReplyUntil)) turn.deadline = data.checkingReplyUntil;
      if (data.liveReplyId && turn.messages.has(data.liveReplyId)) {
        turn.liveReplyId = data.liveReplyId;
        turn.checked = true; // Never start another read solely for a direct reply.
      }
      settle(data.state);
    }
    if (kind === 'file' || kind === 'export' || kind === 'image' && data.source === 'published') turn.output = true;
    if (!nativeEvent(kind)) continue;
    if (kind === 'native_pending' && (toolUpdate(data) || !identified(data.messageId) ||
        data.content?.type !== 'text')) turn.mixed = true;
    if (data.sessionUpdate === 'agent_message_chunk' && data.content?.type === 'text') {
      if (identified(data.messageId)) turn.messages.set(data.messageId, (turn.messages.get(data.messageId) || '') + data.content.text);
      if (kind === 'native' && data.content.text?.trim()) turn.output = true;
    }
    if (kind === 'native' && toolUpdate(data) && identified(data.toolCallId)) turn.tools.set(data.toolCallId, data.status);
    if (data.sessionUpdate === 'user_message_chunk' && identified(data.messageId)) turn.userId = data.messageId;
  }
  if (plan.current && ['failed', 'interrupted', 'cancelled'].includes(chat.state)) settle(chat.state);
  return plan;
}

// A live follow-up can contain fragments of a delegated task. Even a
// single text chunk is tentative until end_turn closes the whole stream.
function directReply(turn, plan) {
  if (!turn.guarded || turn.mixed || turn.tools.size || turn.messages.size !== 1) return;
  const [[id, text]] = turn.messages;
  if (!text.trim()) return;
  for (const prior of plan.pending.values()) {
    if (prior.messages.has(id) || [...prior.messages.values()].some(value => value.trim() === text.trim())) return;
  }
  return id;
}

function guardNext(plan) {
  return [...plan.pending.values()].some(turn => !turn.checked && (turn.tools.size || turn.guarded));
}

// Consume ACP replay incrementally. Earlier complete turns cost one ordinal,
// regardless of text length, tool payload size or number of native fragments.
async function readHistory(client, plan, sessionId, cwd, signal) {
  const wanted = new Map(), anchors = new Map();
  for (const turn of plan.pending.values()) {
    const entry = { turn };
    wanted.set(turn.index, entry);
    if (turn.userId) anchors.set('u:' + turn.userId, entry);
    if (!turn.guarded) for (const key of turn.tools.keys()) anchors.set('t:' + key, entry);
  }
  let count = 0, id, group, started = false, remaining = 16 * 1024 * 1024;
  function mark(key) {
    const owner = anchors.get(key);
    if (owner && owner !== group) {
      owner.incomplete = true;
      if (group) group.incomplete = true;
    }
  }
  function reserve(cost) {
    if (cost > remaining) {
      group.incomplete = true;
      return false;
    }
    remaining -= cost;
    return true;
  }
  client.on('notification', ({ method, params }) => {
    if (signal.aborted || method !== 'session/update' || params?.sessionId !== sessionId || !params.update) return;
    const { update } = params;
    const { sessionUpdate, messageId, toolCallId, content } = update;
    if (sessionUpdate === 'user_message_chunk') {
      if (started || !id || id !== messageId) {
        started = false;
        const previousId = id;
        id = messageId;
        group = wanted.get(count++);
        if (!identified(id)) group = null;
        if (group) Object.assign(group, { id, previousId, text: '', tools: new Map(), answers: new Map() });
        mark('u:' + id);
      }
      if (group && !group.incomplete && content?.type === 'text' && typeof content.text === 'string' &&
          reserve(2 * content.text.length)) group.text += content.text;
      return;
    }
    const tool = toolUpdate(update);
    if (!tool && sessionUpdate !== 'agent_message_chunk') return;
    started = true;
    if (tool) mark('t:' + toolCallId);
    if (!group || group.incomplete) return;
    if (tool) {
      if (!identified(toolCallId)) group.incomplete = true;
      else if (group.tools.has(toolCallId) || reserve(128 + toolCallId.length * 2))
        group.tools.set(toolCallId, update.status);
    } else if (content?.type === 'text' && identified(messageId) && typeof content.text === 'string') {
      const previous = group.answers.get(messageId);
      if (!reserve(content.text.length * 2 + (previous === undefined ? 128 + messageId.length * 2 : 0))) return;
      group.answers.set(messageId, (previous || '') + content.text);
    }
  });
  client.on('request', message => {
    try { client.reject(message.id, 'Read-only history'); } catch { /* already closed */ }
  });
  await client.start();
  signal.throwIfAborted();
  const info = await client.load(sessionId, cwd, []);
  if (!info || (info.sessionId && info.sessionId !== sessionId)) return [];
  return corrections(wanted, count === plan.sent);
}

function corrections(wanted, complete) {
  const results = [];
  let previous;
  for (const [index, entry] of wanted) {
    const { turn } = entry;
    if (!entry.id || entry.incomplete || (turn.userId && turn.userId !== entry.id)) continue;
    const expected = turn.started.sentText ?? (turn.user.skill ? undefined : turn.user.text);
    const attachments = turn.started.attachments;
    const matches = attachments?.length
      ? (!expected || entry.text.startsWith(expected.trim())) && attachments.every(file =>
        entry.text.includes(file.id) || entry.text.includes(file.name))
      : expected && entry.text.trim() === expected.trim();
    const anchored = turn.userId === entry.id || !turn.guarded && (
      [...turn.tools.keys()].some(key => entry.tools.has(key)) ||
      index === 0 && [...turn.messages.keys()].some(key => entry.answers.has(key)));
    const followsKnownTurn = previous === index - 1 || turn.predecessor && turn.predecessor === entry.previousId;
    if (!matches || !anchored && (!complete || turn.guarded && !followsKnownTurn)) continue;
    previous = index;
    // A delegated task can still run after end_turn, even when the first
    // stream reported failure. Require an exact tool ID on native replay.
    const background = [...entry.tools].some(([id,status]) => turn.tools.has(id) &&
      (status === 'pending' || status === 'in_progress'));
    if (background !== !!turn.background && !turn.checked && turn.deadline > Date.now()) {
      results.push({requestId:turn.requestId,progress:background});
    }
    if ([...entry.tools.values()].some(status => !finishedTool(status))) continue;
    let answers = [...entry.answers].filter(([, text]) => text.trim());
    if (turn.lostStream && (answers.length !== 1 || !complete)) continue;
    if (turn.liveReplyId) {
      if (!turn.displaced && !results.some(row => ownsLiveAnswer(row.data?.answers, turn))) continue;
      if (answers.length !== 1 || entry.answers.has(turn.liveReplyId)) continue;
    } else if (turn.guarded) {
      // Replay can put a delegated answer after a later user's message.
      // A single matching live ID/text is evidence. Position alone is not.
      answers = answers.filter(([key, text]) => turn.messages.get(key) === text);
      if (answers.length !== 1) continue;
    } else {
      const seen = new Set(turn.messages.values());
      answers = answers.filter(([key, text]) => {
        const visible = turn.messages.get(key);
        return !seen.has(text) && (!visible || text.startsWith(visible));
      });
    }
    if (!answers.length) continue;
    results.push({ requestId: turn.requestId, data: {
      sessionId: turn.started.sessionId, userMessageId: entry.id,
      answers: answers.map(([messageId, text]) => ({ messageId, text, final: true })),
      tools: [...entry.tools].map(([toolCallId, status]) => ({ toolCallId, status })),
    } });
  }
  return results;
}

export function historyRecovery({ createClient, sameAccount, idle, canReplay = () => true, append,
  delays = [500, 3000, 6500, 11000, 18000, 24000] }) {
  const active = new Map();
  const plans = new WeakMap();
  function snapshot(chat) {
    if (!plans.has(chat)) plans.set(chat, { cursor: 0, sent: 0, pending: new Map() });
    return track(chat, plans.get(chat));
  }
  function stop(chat) {
    const job = active.get(chat);
    if (!job) return;
    active.delete(chat);
    job.controller.abort();
    return job.closing;
  }
  function begin(turn) {
    const { chat } = turn;
    void stop(chat);
    turn.verifyHistory = guardNext(snapshot(chat));
  }
  function pendingReply(chat, requestId, state, stopReason) {
    if (state !== 'done') return;
    const plan = snapshot(chat);
    const turn = plan.current;
    if (turn?.requestId !== requestId || !needsCheck(turn, state)) return;
    const liveReplyId = stopReason === 'end_turn' && directReply(turn, plan);
    if (liveReplyId) return { liveReplyId };
    if (canReplay(chat)) return { checkingReplyUntil: Date.now() + historyTimeout };
  }
  function schedule(chat, { reopen = false } = {}) {
    if (active.has(chat) || !idle(chat)) return;
    const plan = snapshot(chat);
    if (!plan.pending.size) return;
    // Initial and resumed reads share the deadline advertised to the panel.
    // Each new turn can still receive its own full window.
    let remaining = 0;
    const now = Date.now();
    for (const turn of plan.pending.values()) {
      if (!turn.checked) remaining = Math.max(remaining, turn.deadline ? turn.deadline - now : historyTimeout);
    }
    const exhausted = !remaining;
    if (exhausted && !reopen || !canReplay(chat)) return;
    const { sessionId, cwd } = chat;
    const job = { controller: new AbortController() };
    const reader = new AbortController();
    const signal = AbortSignal.any([job.controller.signal, reader.signal]);
    const owns = () => !job.controller.signal.aborted && idle(chat) && chat.sessionId === sessionId && chat.cwd === cwd;
    const current = () => !signal.aborted && owns();
    active.set(chat, job);
    // Closing a stalled ACP client need not settle its load promise. Retire
    // that reader independently, then verify ownership before ending the wait.
    const deadline = setTimeout(() => reader.abort(), Math.min(remaining || historyTimeout, historyTimeout)).unref();
    const timeout = once(signal, 'abort').then(() => []);
    const waits = exhausted ? [0] : delays;
    // The last verified replay can also retire still-missing answers. Neither
    // a timeout nor an account change is evidence for an answer.
    async function commit(corrections, final = false) {
      if (!owns() || !(await sameAccount(final ? job.controller.signal : signal)) || !owns()) return;
      if (!signal.aborted) {
        for (const correction of corrections) {
          if (!current() || !append(chat, correction)) return;
        }
      }
      const pending = snapshot(chat).pending;
      if (!final) return [...pending.values()].some(turn => !turn.checked);
      for (const turn of pending.values()) {
        if (!turn.checked) append(chat, { requestId: turn.requestId, checked: true });
      }
    }
    const run = async () => {
      for (const [index, ms] of waits.entries()) {
        await delay(ms, undefined, { signal, ref: false });
        if (!current() || !(await sameAccount(signal)) || !current()) return;
        const client = createClient(chat);
        job.closing = null;
        const close = () => job.closing ??= Promise.resolve().then(() => client.close()).catch(() => false);
        signal.addEventListener('abort', close, { once: true });
        let corrections;
        try {
          corrections = await readHistory(client, plan, sessionId, cwd, signal);
        } catch {
          continue;
        } finally {
          await close();
          signal.removeEventListener('abort', close);
        }
        if (!current()) return;
        if (index === waits.length - 1) return corrections;
        // Empty intermediate reads publish nothing. Recheck the account
        // before the next read and before any actual journal update.
        if (corrections.length && !(await commit(corrections))) return;
      }
      return [];
    };
    Promise.race([run(), timeout]).then(results => results && commit(results, true))
      .catch(() => { /* Retry on reopen without altering the original record. */ }).finally(() => {
        clearTimeout(deadline);
        if (active.get(chat) === job) active.delete(chat);
      });
  }
  return { schedule, begin, pendingReply, reading: chat => active.has(chat), close: () => Promise.all([...active.keys()].map(stop)) };
}
