import { latestTurnOutcome } from '../bridge/doubao-reply.js';

export function blankDraft() {
  return { prompt: '', attachments: [], answers: new Map() };
}

export function hasInput(value) {
  return !!(value?.prompt || value?.skill || value?.attachments.length || value?.addingFiles || value?.sending || value?.composing);
}

export function matchesDraft(value, attempt) {
  return value.prompt === attempt.prompt && (value.skill || '') === (attempt.skill || '') &&
    (!value.skill || ((value.skillKey || '') === (attempt.skillKey || '') && (value.skillOffset || 0) === (attempt.skillOffset || 0))) &&
    !!value.detached === attempt.detached && value.attachments.length === attempt.attachments.length &&
    value.attachments.every((file, index) => file.id === attempt.attachments[index].id);
}

export function clearInput(value) {
  value.prompt = '';
  value.skill = '';
  value.attachments = [];
  delete value.skillKey;
  delete value.skillOffset;
  delete value.detached;
  delete value.retry;
}

export function restoreInput(value, source) {
  value.prompt = source.prompt;
  value.skill = source.skill;
  if (source.skillKey !== undefined) value.skillKey = source.skillKey;
  else delete value.skillKey;
  value.skillOffset = source.skillOffset;
  value.detached = source.detached;
  value.attachments = [...source.attachments];
}

// A start frees the editor. Keep the sent content until we know whether it was dispatched.
function settleDraft(draft, { kind, data, requestId }) {
  if (kind === 'finished' && data.historyOnly) draft.historyOnly = true;
  const attempt = draft.attempt || draft.submitted;
  if (!attempt || attempt.requestId !== requestId) return;
  delete draft.sending;
  if (kind === 'started' && draft.attempt) {
    if (matchesDraft(draft, attempt)) clearInput(draft);
    draft.submitted = attempt;
    delete draft.attempt;
  }
  if (kind !== 'finished') return;
  if (data.rejected === true || data.historyOnly === true || (!draft.submitted && data.state === 'failed')) {
    if (!hasInput(draft) || !draft.submitted && matchesDraft(draft, attempt)) {
      restoreInput(draft, attempt);
      draft.retry = attempt;
      draft.restored = [...(draft.restored || []), requestId];
    } else {
      // A newer draft, file read or IME composition owns the editor.
      draft.rejected = { ...draft.rejected, [requestId]: attempt };
    }
  }
  delete draft.attempt;
  delete draft.submitted;
}

function historyWithEvents(chat, { events, state }, includeSameSeq = false) {
  const seq = events.length, listedSeq = chat.seq ?? 0;
  const lastAt = events.at(-1)?.at ?? 0;
  if (chat.seq == null && (lastAt < chat.updatedAt || lastAt === chat.updatedAt && !includeSameSeq && state !== chat.state)) return chat;
  if (seq < listedSeq || seq === listedSeq && (!includeSameSeq || state === chat.state)) return chat;
  const first = events[0];
  return {
    ...chat, seq, state,
    title: !chat.renamed && first?.kind === 'user' ? first.data.text.trim().slice(0, 36) || chat.title : chat.title,
    updatedAt: events.at(-1)?.at ?? chat.updatedAt,
    latestOutcome: latestTurnOutcome(events, state),
  };
}

// The list may already know the result of a background chat whose journal has a gap.
export function mergeHistory(chats, rows, sessions) {
  const merged = new Map(chats.map(chat => [chat.id, chat]));
  for (const row of rows) {
    const previous = merged.get(row.id);
    if (previous && (row.seq != null && previous.seq != null
      ? row.seq < previous.seq
      : row.updatedAt < previous.updatedAt)) continue;
    merged.set(row.id, sessions[row.id] ? historyWithEvents(row, sessions[row.id]) : row);
  }
  return [...merged.values()];
}

function eventState(event) {
  if (event.kind === 'user') return 'connecting';
  if (event.kind === 'started') return 'running';
  if (event.kind === 'permission') return 'waiting_permission';
  if (event.kind === 'question') return 'waiting_input';
  if (event.kind === 'finished' || event.kind === 'state') return event.data.state;
}

export function rememberEvents(sessions, chats, id, incoming, snapshot) {
  sessions[id] ??= { events: [], pending: new Map(), state: 'idle', stateSeq: 0, draft: blankDraft() };
  const session = sessions[id];
  const { events, pending, state, draft } = session;
  const before = events.length;
  for (const event of incoming) {
    if (Number.isSafeInteger(event?.seq) && event.seq > before && !pending.has(event.seq)) pending.set(event.seq, event);
  }
  // Live events may arrive during a read. Apply only the new gap-free prefix.
  for (let seq = before + 1; pending.has(seq); seq++) {
    const event = pending.get(seq);
    pending.delete(seq);
    events.push(event);
    const next = eventState(event);
    if (next !== undefined) { session.state = next; session.stateSeq = seq; }
    settleDraft(draft, event);
  }
  if (snapshot && snapshot.seq >= session.stateSeq && snapshot.seq <= events.length) {
    session.state = snapshot.state;
    session.stateSeq = snapshot.seq;
  }
  if (events.length !== before || session.state !== state) {
    const index = chats.findIndex(chat => chat.id === id);
    if (index !== -1) chats[index] = historyWithEvents(chats[index], session, true);
  }
  return session;
}

export function needsRecovery(session, seq, listedSeq) {
  return session.pending.size > 0 || session.events.length < Math.max(seq ?? 0, listedSeq ?? 0);
}

// Only a complete, current journal can establish that it is safe to submit again.
export function hasSubmission(session, chat, requestId, listedSeq) {
  if (chat.requests?.[requestId] || session.events.some(event => event.requestId === requestId)) return true;
  if (!chat.requests || !Number.isSafeInteger(chat.seq) || chat.seq !== session.events.length ||
      needsRecovery(session, chat.seq, listedSeq)) throw Error('暂时无法确认发送结果。');
  return false;
}
