import { isActiveTaskState } from '../bridge/doubao-operation-contract.js';
import { cacheEvent, doubaoReplies, lastActivity } from '../bridge/doubao-reply.js';

export function hasInput(value) {
  return !!(value?.prompt || value?.skill || value?.attachments.length || value?.addingFiles || value?.sending || value?.composing);
}

export function matchesDraft(value, attempt) {
  return value.prompt === attempt.prompt && (value.skill || '') === (attempt.skill || '') &&
    (!value.skill || ((value.skillKey || '') === (attempt.skillKey || '') && (value.skillOffset || 0) === (attempt.skillOffset || 0))) &&
    !!value.detached === attempt.detached && value.attachments.length === attempt.attachments.length &&
    value.attachments.every((file, index) => file.id === attempt.attachments[index].id);
}

// A draft owns exactly one delivery. Only unconfirmed sends may be checked
// before a manual retry. Accepted input must wait for the journal to settle.
export function unconfirmed(draft) {
  const delivery = draft?.delivery;
  if (delivery?.phase === 'pending' || delivery?.phase === 'checking') return delivery;
}

export function pendingInput(draft) {
  if (draft?.delivery?.phase !== 'retry') return draft?.delivery;
}

export function retryInput(draft) {
  if (draft?.delivery?.phase === 'retry') return draft.delivery;
}

export function beginDelivery(draft, input) {
  draft.delivery = { ...input, phase:'pending' };
  delete draft.readTop;
}

function resetInput(draft, retry) {
  draft.prompt = retry?.prompt ?? '';
  draft.skill = retry?.skill ?? '';
  draft.skillKey = retry?.skillKey;
  draft.skillOffset = retry?.skillOffset;
  draft.detached = retry?.detached;
  draft.attachments = retry ? [...retry.attachments] : [];
}

// The user bubble owns the sent input as soon as it is recorded. A later
// dispatch or rejection cannot replace the next draft, even during IME.
function settleDraft(session, { kind, data, requestId }, events = session.events) {
  const { draft } = session;
  // A decision belongs to this chat until its journal confirms it, even
  // if the card unmounts after HTTP acknowledgement. A new turn starts clean.
  if (kind === 'user' || (kind === 'permission_resolved' && draft.permission === data.id)) delete draft.permission;
  if (kind === 'started' && data?.permissionMode) session.permissionMode = data.permissionMode;
  if (kind === 'finished' && data.historyOnly) draft.historyOnly = true;
  const attempt = pendingInput(draft);
  if (!attempt || attempt.requestId !== requestId) return;
  delete draft.sending;
  if (draft.issue?.requestId === requestId) delete draft.issue;
  if ((kind === 'user' || kind === 'started') && unconfirmed(draft)) {
    if (!draft.composing && !draft.addingFiles && matchesDraft(draft, attempt)) resetInput(draft);
    draft.delivery = { ...attempt, phase:'accepted' };
  }
  if (kind === 'started' && data?.permissionMode && attempt.permissionChoice === draft.permissionChoice) {
    delete draft.permissionChoice;
  }
  if (kind !== 'finished') return;
  const notSent = data.rejected === true || data.state === 'failed' &&
    !events.findLast(event => event.requestId === requestId && event.kind === 'started');
  if (notSent && !draft.historyOnly && !hasInput(draft)) {
    resetInput(draft, attempt);
    draft.delivery = { ...attempt, phase:'retry' };
    draft.restored = [...(draft.restored || []), requestId];
  } else delete draft.delivery;
}

// Live summaries can already know the result of a chat whose journal has
// a gap. They update just that entry, independently of the visible page.
export function setSummary(history, row, expired) {
  const prior = history.get(row.id);
  if (prior && !expired?.has(prior) && row.seq < prior.seq) return;
  history.set(row.id, row);
}

export function replaceHistory(history, rows, expired) {
  const missing = new Set(history.keys());
  for (const row of rows) {
    setSummary(history, row, expired);
    missing.delete(row.id);
  }
  for (const id of missing) history.delete(id);
}

export const recentChats = history => [...history.values()].sort((a, b) => b.updatedAt - a.updatedAt);

export function groupHistory(ordered, sessions, drafts) {
  const midnight = new Date().setHours(0, 0, 0, 0);
  const waiting = [], running = [], today = [], older = [];
  for (const chat of ordered) {
    if (!chat.seq && !chat.renamed && chat.title === '新对话' && !hasInput(sessions[chat.id]?.draft)) continue;
    if (isActiveTaskState(chat.state)) {
      (chat.state.startsWith('waiting_') ? waiting : running).push(chat);
    } else if (chat.updatedAt >= midnight) today.push(chat);
    else if (chat.updatedAt < midnight) older.push(chat);
  }
  return [
    { label: '', items: drafts },
    { label: '进行中', items: waiting.concat(running) },
    { label: '今天', items: today },
    { label: '更早', items: older },
  ].filter(group => group.items.length);
}

export function blankSession() {
  return { events: [], pending: new Map(), state: 'idle', cursor: 0, draft: { prompt: '', attachments: [], answers: new Map() } };
}

// An inactive transcript can be loaded again. The panel alone owns unsent
// input, interrupted text, local retry notices and reading positions.
export function releaseIdleSessions(sessions, current, keep = 8) {
  const ids = Object.keys(sessions).filter(id => id && id !== current);
  let excess = ids.length - keep;
  for (const id of ids) {
    if (excess <= 0) break;
    const { state, draft, interrupted, pending } = sessions[id];
    if (isActiveTaskState(state) || interrupted || pending.size || hasInput(draft) ||
        draft.delivery || draft.detached || draft.permissionChoice || draft.permission || draft.stopping ||
        draft.issue || draft.restored?.length || draft.readTop !== undefined || draft.answers?.size) continue;
    delete sessions[id];
    excess--;
  }
}

function ordered(events) {
  return [...new Map(events.map(event => [event.seq, event])).values()].sort((a, b) => a.seq - b.seq);
}

// A page groups complete turns. A late reply on an older page may have a
// higher seq than any message on the latest page. Never move the live cursor.
export function prependPage(session, page) {
  session.events = ordered([...page.events, ...session.events]);
  session.before = page.before;
}

// Advertise only the user boundaries already loaded. An instance change
// invalidates sequence deltas but does not discard the reader's older pages.
export function journalRoute(id, session, requestId, delta = false) {
  const params = new URLSearchParams();
  if (requestId) params.set('requestId', requestId);
  if (delta || session?.cursor) params.set('after', String(session?.restarting ? 0 : session?.cursor || 0));
  const first = session?.events.find(event => event.kind === 'user');
  if (first) {
    params.set('from', String(first.seq));
    params.set('through', String(session.events.findLast(event => event.kind === 'user').seq));
  }
  const query = params.toString();
  return '/chats/' + id + (delta ? '/events' : '') + (query ? '?' + query : '');
}

function includesLastUser(session, events) {
  const user = session.events.findLast(event => event.kind === 'user');
  return !!user?.requestId && events.some(event => event.kind === 'user' && event.seq === user.seq &&
    event.requestId === user.requestId && event.data?.text === user.data.text);
}

// Only the authenticated replacement instance may lower a live cursor. The
// persisted user and original turn must still match this panel's last turn.
export function canRewind(session, snapshot) {
  if (!session.restarting || snapshot.reset !== true || !Array.isArray(snapshot.events) ||
      !Number.isSafeInteger(snapshot.seq) || snapshot.seq < 1 || snapshot.seq >= session.cursor) return false;
  // A Codex snapshot is a full read of the authenticated native thread.
  // Its item order is independent of the previous process's streaming deltas.
  return (snapshot.agent === 'codex' || includesLastUser(session, snapshot.events)) &&
    snapshot.events.every(event => Number.isSafeInteger(event.seq) && event.seq > 0 && event.seq <= snapshot.seq);
}

// Retain only already displayed text. The old live sequence must never enter
// the new journal, where a subsequent update can reuse those very numbers.
function preserveText(session) {
  // A finished reply is durable. The journal can correct the ownership of
  // its provisional text, which must not reappear after a restart.
  if (session.events.findLast(e => e.kind === 'finished' || e.kind === 'user')?.kind !== 'user') return;
  const reply = doubaoReplies(session.events, 'interrupted').at(-1);
  const body = reply?.body.length ? reply.body : reply?.interruptedText && [{ id:'interrupted', text:reply.interruptedText }];
  if (body) session.interrupted = { ...session.interrupted, [reply.requestId]: body };
}

export function sessionReplies(session, files) {
  const replies = doubaoReplies(session.events, session.state, files);
  if (session.interrupted) for (const reply of replies) {
    const body = session.interrupted[reply.requestId];
    if (!Array.isArray(body)) continue;
    const prior = body.map(row => row.text).join('\n\n');
    const actual = reply.body.map(row => row.text).join('\n\n');
    if (prior.length > actual.length && prior.startsWith(actual)) reply.body = body;
  }
  return replies;
}

function replaceLatest(session, incoming, snapshot) {
  // Keep already-read earlier turns, including late events belonging to them.
  const refreshed = snapshot.refreshed ?? [];
  const visible = new Set(incoming.map(event => event.requestId));
  const earlier = snapshot.agent === 'codex' ? [] : session.events.filter(event => !visible.has(event.requestId) && event.seq <= snapshot.seq);
  const replaced = new Set(refreshed.map(event => event.requestId));
  const retained = replaced.size ? earlier.filter(event => !replaced.has(event.requestId)) : earlier;
  // A lost native rollout can prove read-only status but cannot replace the
  // same chat's visible history. Keep it only in the current panel.
  if (snapshot.agent !== 'codex' || !snapshot.historyOnly || incoming.some(event => event.kind === 'user')) {
    session.events = ordered([...retained, ...refreshed, ...incoming]);
  }
  if (!earlier.some(event => event.kind === 'user') ||
      !incoming.some(event => event.kind === 'user' && event.seq <= session.cursor)) {
    session.before = snapshot.before;
  }
  const { draft } = session;
  const receipt = snapshot.requests?.[pendingInput(draft)?.requestId];
  for (const event of receipt?.events ?? []) settleDraft(session, event, receipt.events);
  for (const event of incoming) {
    if (event.seq > session.cursor) settleDraft(session, event);
  }
  if (receipt?.state === 'interrupted' && draft.delivery?.phase === 'accepted') delete draft.delivery;
  if (snapshot.permissionMode) session.permissionMode = snapshot.permissionMode;
  session.cursor = snapshot.seq;
  session.state = snapshot.state;
  for (const seq of session.pending.keys()) if (seq <= session.cursor) session.pending.delete(seq);
}

export function rememberEvents(sessions, chats, id, incoming, snapshot, expired) {
  sessions[id] ??= blankSession();
  const session = sessions[id];
  const { pending, cursor } = session;
  if (snapshot?.historyOnly) session.draft.historyOnly = true;
  const rewind = snapshot && canRewind(session, snapshot);
  if (snapshot?.reset && (snapshot.seq >= cursor || rewind)) {
    if (session.restarting) {
      // A new connector can reuse the last uncommitted sequence numbers even
      // when another panel has already advanced the journal beyond our cursor.
      if (rewind || includesLastUser(session, incoming) || includesLastUser(session, snapshot.refreshed ?? [])) preserveText(session);
      delete session.restarting;
    }
    replaceLatest(session, incoming, snapshot);
  } else if (!snapshot?.reset) {
    for (const event of incoming) {
      if (Number.isSafeInteger(event?.seq) && event.seq > (session.restarting ? 0 : cursor) &&
          !pending.has(event.seq)) pending.set(event.seq, { event });
    }
    // A live summary or replay describes the connector state at its own
    // sequence. Keep it behind any gap, including across a compacted page.
    const boundary = pending.get(snapshot?.seq);
    if (boundary) boundary.state = snapshot.state;
  }
  if (session.restarting) return session;
  while (pending.has(session.cursor + 1)) {
    const { event, state } = pending.get(++session.cursor);
    pending.delete(event.seq);
    cacheEvent(session.events, event);
    if (state) session.state = state;
    settleDraft(session, event);
  }
  if (snapshot?.seq === session.cursor) {
    session.state = snapshot.state;
    // A restarted connector can interrupt a submitted turn without adding a finish event.
    if (session.state === 'interrupted' && session.draft.delivery?.phase === 'accepted') delete session.draft.delivery;
  }
  if (snapshot && (rewind || snapshot.seq >= cursor)) {
    const row = chats.get(id);
    if (row && (expired?.has(row) || row.seq !== snapshot.seq || row.state !== snapshot.state)) {
      // Status can advance without changing a previously confirmed title.
      const updatedAt = snapshot.updatedAt ?? lastActivity(incoming) ?? row.updatedAt;
      setSummary(chats, { ...row, seq:snapshot.seq, state:snapshot.state, updatedAt }, expired);
    }
  }
  return session;
}

export function needsRecovery(session, seq, listedSeq) {
  return !!session.restarting || session.pending.size > 0 || session.cursor < Math.max(seq ?? 0, listedSeq ?? 0);
}

// Only a complete, current journal can establish that it is safe to submit again.
export function hasSubmission(session, chat, requestId, listedSeq) {
  if (chat.requests?.[requestId] || session.events.some(event => event.requestId === requestId)) return true;
  if (!chat.requests || !Number.isSafeInteger(chat.seq) || chat.seq !== session.cursor ||
      needsRecovery(session, chat.seq, listedSeq)) throw Error('暂时无法确认发送结果。');
  return false;
}
