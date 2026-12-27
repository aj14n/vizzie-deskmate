import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { cacheEvent, inProgress, lastActivity, nativeEvent, toolUpdate } from './doubao-reply.js';
import { isActiveTaskState, validNodeId } from './doubao-operation-contract.js';

const historySize = 500;
const pageSize = 12;
export const validId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
export const unresolvedReceipt = receipt => receipt?.state === 'pending' || receipt?.state === 'unknown';

export function requestEvents(events, id) {
  const start = events.findLastIndex(e => e.kind === 'user' && e.requestId === id);
  return events.slice(Math.max(0, start)).filter(e => e.requestId === id);
}

export function historyOnlyError(error) {
  return error?.data?.reason === 'stop_unconfirmed' ||
    error?.message === 'Internal error: Execution could not be confirmed stopped. This session is history-only.';
}

function writeSnapshot(file, json) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, json, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

// Freeze only the prefix before a new user message. Corrections, late canvas
// receipts and the current streaming message always append to the writable tail.
// Commit each part before the snapshot that references it. An interrupted
// rollover leaves the previous snapshot readable, with no replay on recovery.
const savedPrefixes = new WeakMap();

function writeChat(file, chat) {
  const { events } = chat;
  let prefix = savedPrefixes.get(chat);
  const offset = prefix?.count ?? 0;
  if (events.at(-1)?.kind === 'user' && events.length - offset > pageSize) {
    const end = events.length - 1;
    let turns = 0;
    for (let i = offset; i < end; i++) {
      if (events[i].kind === 'user') turns++;
    }
    if (turns >= pageSize) {
      const part = JSON.stringify(events.slice(offset, end));
      const digest = createHash('sha256').update(part).digest('hex');
      writeSnapshot(file + '.' + digest + '.part', part);
      prefix = { parts: [...(prefix?.parts ?? []), digest], count: end };
    }
  }
  const snapshot = prefix ? { ...chat, events: { ...prefix, tail: events.slice(prefix.count) } } : chat;
  writeSnapshot(file, JSON.stringify(snapshot));
  if (prefix) savedPrefixes.set(chat, prefix);
}

function loadEvents(file, chat) {
  if (Array.isArray(chat.events)) return;
  const { parts, count, tail } = chat.events ?? {};
  if (!Array.isArray(parts) || !parts.length || !Array.isArray(tail) || tail[0]?.kind !== 'user')
    throw Error('Invalid conversation');
  const events = [];
  for (const digest of parts) {
    if (typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw Error('Invalid history part');
    const source = file + '.' + digest + '.part';
    if (!identity(source)) throw Error('Missing history part');
    const part = fs.readFileSync(source, 'utf8');
    if (createHash('sha256').update(part).digest('hex') !== digest) throw Error('Damaged history part');
    const rows = JSON.parse(part);
    if (!Array.isArray(rows) || !rows.length || (events.length && rows[0].seq <= events.at(-1).seq))
      throw Error('Invalid history part');
    for (const row of rows) events.push(row);
  }
  // A valid set of hashes alone cannot detect a missing or reordered part.
  if (events.length !== count || tail[0].seq <= events.at(-1).seq) throw Error('Incomplete history');
  savedPrefixes.set(chat, { parts, count });
  chat.events = events.concat(tail);
}

// Native tool payloads can include file contents. The UI only needs a label
// and status. Permission events retain their own explicit request data.
function visibleUpdate(data) {
  const { sessionUpdate, toolCallId, messageId, kind, title, status, content } = data;
  if (toolUpdate(data)) return { sessionUpdate, toolCallId, ...(title && { title }), ...(status && { status }), ...(kind && { kind }) };
  if (sessionUpdate === 'agent_message_chunk' && content?.type === 'text')
    return { sessionUpdate, messageId, content: { type: 'text', text: content.text } };
  if (sessionUpdate === 'plan' && Array.isArray(data.entries)) {
    // Only unfinished work changes whether a message is progress or a reply.
    const active = data.entries.find(inProgress);
    return { sessionUpdate, entries: active ? [{ status: active.status }] : [] };
  }
  // The original user text and attachment references are already in the header.
  return { sessionUpdate, messageId };
}

// Keep the original indices of mixed batches and distinguish screenshots from fills.
// Current writes use creation digests. Only legacy receipts depend on stored sizes.
export function canvasSummary(result, writes = false) {
  const results = [];
  const items = Array.isArray(result.results) ? result.results : [];
  for (const item of items) {
    const ref = {};
    if (validNodeId(item?.id)) ref.id = item.id;
    if (writes && typeof item?.removed === 'string') ref.removed = item.removed;
    if (typeof item?.asset?.id === 'string') {
      ref.asset = { id: item.asset.id };
      if (item.fillIndex !== undefined) ref.fillIndex = item.fillIndex;
    }
    if ((writes || ref.asset) && validNodeId(item?.nodeId)) ref.nodeId = item.nodeId;
    if (writes && validNodeId(item?.mainComponentId)) ref.mainComponentId = item.mainComponentId;
    if (writes || ref.id || ref.asset) results.push(ref);
  }
  if (!writes) return { fileKey: result.fileKey, pageId: result.pageId, ...(results.length && { results }) };
  const summary = { ...result, results };
  if (result.verified) summary.verified = result.verified.map(node => ({ id:node?.id, x:node?.x, y:node?.y }));
  return summary;
}

function restore(chat, root, account) {
  if (!Array.isArray(chat.events) || !Number.isSafeInteger(chat.seq) || !chat.requests) throw Error('Invalid conversation');
  if (chat.sessionId && !chat.cwd) chat.cwd = path.join(root, 'workspace');
  delete chat.eventLimitReached;
  delete chat.limitError;
  const events = [];
  for (const event of chat.events) {
    if (!event?.data || !Number.isSafeInteger(event.seq) || event.seq > chat.seq) throw Error('Invalid conversation event');
    if (event.kind === 'finished' && (event.data.historyOnly || historyOnlyError({ message: event.data.error }))) chat.historyOnly = true;
    if (nativeEvent(event.kind)) event.data = visibleUpdate(event.data);
    cacheEvent(events, event);
  }
  chat.events = events;
  // No active call survives a restart. Keep the panel's evidence, without
  // rewriting the original file or carrying two copies of inspector content.
  if (Object.values(chat.toolReceipts || {}).some(r => r && !r.write)) {
    for (const [key, read] of confirmedCanvasReads(chat, account)) {
      if (!read) continue;
      const receipt = chat.toolReceipts[key];
      if (read.finish?.state === 'done' && !read.finish.error) {
        const { fileKey, pageId } = read.binding;
        if (![read.finish.result, receipt.result].every(r => r?.fileKey === fileKey && r.pageId === pageId &&
            Array.isArray(r.results) && !r.deliverables?.length && !r.placements?.length)) continue;
        read.finish.result = canvasSummary(read.finish.result);
      } else if (!unresolvedReceipt(receipt) || receipt.result) continue;
      delete chat.toolReceipts[key];
    }
  }
  chat.updatedAt = lastActivity(events) ?? chat.updatedAt;
  if (isActiveTaskState(chat.state)) {
    const request = chat.requests[chat.requestId];
    // Only a durable, solitary user header proves that dispatch never started.
    const beforeDispatch = chat.state === 'connecting' && request?.state === 'connecting' &&
      events.filter(e => e.requestId === chat.requestId).length === 1 &&
      events.some(e => e.requestId === chat.requestId && e.kind === 'user');
    chat.state = beforeDispatch ? 'failed' : 'interrupted';
    if (request) request.state = chat.state;
    chat.error = beforeDispatch ? '连接中断，消息未发送。' : '连接中断，未重复发送。';
    if (beforeDispatch) events.push({ seq: ++chat.seq, at: chat.updatedAt, requestId: chat.requestId,
      kind: 'finished', data: { state: chat.state, error: chat.error } });
  }
  return chat;
}

function identity(file) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info?.isFile()) return [info.size, info.mtimeMs, info.ino].join('/');
}

// Earlier receipts have no write flag. Match one explicit read start under
// the original account, chat and request. Conflicting events invalidate it.
function confirmedCanvasReads(chat, account) {
  const reads = new Map();
  for (const { kind, data, requestId } of chat.events) {
    if (kind !== 'canvas_started' && kind !== 'canvas_finished') continue;
    if (!validId(requestId) || !validId(data.callId) || !Object.hasOwn(chat.requests, requestId)) continue;
    const key = `${account}/${chat.id}/${requestId}/${data.callId}`;
    const receipt = chat.toolReceipts[key];
    if (!receipt || receipt.write || receipt.legacyBinding || (receipt.writes !== undefined && receipt.writes !== false) ||
        receipt.inputCount !== undefined || receipt.copy || receipt.reconciled || receipt.editDigests ||
        receipt.requestId !== requestId || !/^[a-f0-9]{64}$/.test(receipt.digest)) continue;
    const { binding } = data, read = reads.get(key);
    if (kind === 'canvas_started' && !reads.has(key) && data.writes === false &&
        binding?.chatId === chat.id && binding.requestId === requestId && binding.fileKey && binding.pageId) {
      reads.set(key, { binding });
    } else if (kind === 'canvas_finished' && read && !read.finish && (data.writes === undefined || data.writes === false) &&
        !data.reconciled && !data.notApplied && data.state === receipt.state && (data.state === 'done' || !data.result)) {
      read.finish = data;
    } else reads.set(key, null);
  }
  return reads;
}

export class DoubaoStore {
  #account;
  constructor(root, account) {
    this.#account = account;
    this.root = path.join(root, createHash('sha256').update(account).digest('hex').slice(0, 24));
    // Never rewrite a previous release's originals. The index can be rebuilt
    // from the latest per-chat copies, including after an interrupted rename.
    this.dir = path.join(this.root, 'history');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.indexFile = path.join(this.dir, 'index.json');
    this.index = new Map();
    this.chats = new Map();
    this.panels = new Map();
    let previous = new Map();
    try {
      const rows = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      previous = new Map(rows.map(row => [row.summary.id, row]));
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error;
    }
    const files = new Set([...fs.readdirSync(this.root), ...fs.readdirSync(this.dir)]);
    let changed = false;
    for (const name of files) {
      const id = name.slice(0, -5);
      if (!name.endsWith('.json') || !validId(id) || files.has(id + '.retired')) continue;
      const row = previous.get(id);
      try {
        const file = this.file(id);
        const stamp = identity(file);
        // A first migration reads each legacy file once to discover bindings
        // and unresolved writes. Ordinary restarts only open those needing work.
        if (stamp && stamp === row?.stamp && !row.pending && !isActiveTaskState(row.summary.state)) {
          this.index.set(id, row);
          continue;
        }
        const chat = this.read(id, file);
        const entry = this.entry(chat, stamp);
        this.index.set(id, entry);
        if (entry.pending) this.chats.set(id, chat);
        changed = true;
      } catch {
        // A corrupt entry cannot block another file. Keep its bytes untouched.
        changed = true;
      }
    }
    if (this.trim() || changed || previous.size !== this.index.size) this.writeIndex();
  }

  file(id) {
    const file = path.join(this.dir, id + '.json');
    return fs.existsSync(file) ? file : path.join(this.root, id + '.json');
  }
  read(id, file) {
    if (!identity(file)) throw Error('找不到这段对话。');
    const chat = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (chat.id !== id) throw Error('会话存储损坏，请从本机备份恢复。');
    loadEvents(file, chat);
    return restore(chat, this.root, this.#account);
  }
  entry(chat, stamp) {
    return { summary: this.summary(chat), sessionId: chat.sessionId, cwd: chat.cwd, stamp,
      pending: isActiveTaskState(chat.state) || Object.values(chat.toolReceipts || {}).some(unresolvedReceipt) };
  }
  writeIndex() {
    // The index is a cache. Once a chat was renamed into place, a failed
    // index update must never make an accepted message look unsent.
    try { writeSnapshot(this.indexFile, JSON.stringify([...this.index.values()])); }
    catch { /* Rebuilt from the authoritative files at the next start. */ }
  }
  protect(peer, ids) {
    const key = peer.viewId ?? peer;
    clearTimeout(this.panels.get(key)?.expiry);
    this.panels.set(key, { peer, ids: new Set(ids.filter(id => this.has(id))) });
    if (this.trim()) this.writeIndex();
  }
  release(peer, reconnecting = false) {
    const key = peer.viewId ?? peer;
    const view = this.panels.get(key);
    if (view?.peer !== peer) return;
    // A reconnect keeps the panel ID. A delayed close from its old socket
    // cannot release the replacement's drafts. Retain IDs only, never text.
    if (reconnecting && view.ids.size) {
      view.peer = null;
      view.expiry = setTimeout(() => {
        if (this.panels.get(key) !== view) return;
        this.panels.delete(key);
        try { if (this.trim()) this.writeIndex(); } catch { /* Retry on save. */ }
      }, 60_000);
      view.expiry.unref();
      return;
    }
    this.panels.delete(key);
    if (this.trim()) this.writeIndex();
  }
  close() {
    for (const view of this.panels.values()) clearTimeout(view.expiry);
    this.panels.clear();
  }
  trim() {
    const size = this.index.size;
    if (size <= historySize) return false;
    const listed = this.list();
    let excess = listed.length - historySize;
    if (excess <= 0) return false;
    const panels = [...this.panels.values()];
    for (const { id } of listed.reverse()) {
      if (this.index.get(id).pending || panels.some(view => view.ids.has(id))) continue;
      // Removal is local to the list. Leave the workspace, assets, outputs,
      // native session and all legacy files untouched even on index rebuild.
      const copy = path.join(this.dir, id + '.json');
      const retired = path.join(this.dir, id + '.retired');
      if (fs.existsSync(copy)) fs.renameSync(copy, retired);
      else fs.writeFileSync(retired, '', { mode: 0o600, flag: 'wx' });
      this.index.delete(id);
      this.chats.delete(id);
      if (--excess === 0) break;
    }
    return this.index.size < size;
  }
  create(permissionMode, id = randomUUID()) {
    const now = Date.now();
    const chat = { id, title: '新对话', state: 'idle', createdAt: now, updatedAt: now,
      events: [], seq: 0, requests: {}, ...(permissionMode && { permissionMode }) };
    this.chats.set(chat.id, chat);
    return chat;
  }
  has(id) {
    return validId(id) && (this.chats.has(id) || this.index.has(id));
  }
  // Only an unused reservation disappears completely on restart. A malformed
  // snapshot, retired entry or orphan workspace is not evidence of non-delivery.
  missing(id) {
    if (!validId(id) || this.has(id)) return false;
    const markers = [
      path.join(this.dir, id + '.json'), path.join(this.dir, id + '.retired'),
      path.join(this.root, id + '.json'), path.join(this.root, 'workspaces', id),
    ];
    try { return markers.every(file => !fs.lstatSync(file, { throwIfNoEntry:false })); }
    catch { return false; }
  }
  get(id) {
    if (!this.has(id)) throw Error('找不到这段对话。');
    let chat = this.chats.get(id);
    if (!chat) {
      try { chat = this.read(id, this.file(id)); }
      catch { throw Error('无法打开这段对话的本地记录。'); }
    }
    this.chats.delete(id);
    this.chats.set(id, chat);
    return chat;
  }
  // Only discard a clean, reloadable snapshot. Reservations, failed saves
  // and unconfirmed writes may contain the only evidence of a submission.
  releaseCached(inUse, keep = 8) {
    if (this.chats.size <= keep) return;
    const views = [...this.panels.values()];
    for (const [id, chat] of this.chats) {
      const row = this.index.get(id);
      if (!row || row.pending || row.summary.seq !== chat.seq || isActiveTaskState(chat.state) ||
          views.some(view => view.ids.has(id)) || inUse(chat)) continue;
      this.chats.delete(id);
      if (this.chats.size <= keep) break;
    }
  }
  sessionInUse(sessionId, exceptChat) {
    for (const [id, entry] of this.index) if (id !== exceptChat.id && entry.sessionId === sessionId) return true;
    return false;
  }
  save(chat) {
    if (!validId(chat.id)) throw Error('找不到这段对话。');
    this.chats.set(chat.id, chat);
    if (!chat.seq && !chat.sessionId) return;
    const file = path.join(this.dir, chat.id + '.json');
    const entry = this.entry(chat);
    try { writeChat(file, chat); }
    catch { throw Error('无法保存对话，请检查本机存储空间和权限。'); }
    this.index.set(chat.id, entry);
    try {
      this.trim();
      // Active chats cannot be evicted. Their snapshots alone recover an
      // interrupted turn, including when another chat flushes the index.
      if (isActiveTaskState(chat.state)) return;
      entry.stamp = identity(file);
      this.writeIndex();
    } catch { /* Retry housekeeping on a later save. */ }
  }
  accept(chat, requestId, fingerprint, header, title) {
    const previous = { title:chat.title, requestId:chat.requestId, state:chat.state };
    if (!chat.events.length && !chat.renamed) chat.title = title;
    chat.requestId = requestId;
    chat.state = 'connecting';
    chat.requests[requestId] = { state:chat.state, fingerprint };
    try {
      return this.event(chat, 'user', header);
    } catch (error) {
      Object.assign(chat, previous);
      delete chat.requests[requestId];
      throw error;
    }
  }
  event(chat, kind, data, requestId = chat.requestId ?? null) {
    const stream = nativeEvent(kind);
    const event = { seq: ++chat.seq, at: Date.now(), requestId, kind, data: stream ? visibleUpdate(data) : data };
    const request = requestId === chat.requestId && chat.requests[requestId];
    const previous = request?.state, updatedAt = chat.updatedAt;
    if (request) request.state = chat.state;
    if (kind === 'user' || kind === 'finished') chat.updatedAt = event.at;
    cacheEvent(chat.events, event);
    // Read progress is visible immediately and joins the next checkpoint.
    // A mutation still commits its intent and outcome synchronously.
    const canvas = kind === 'canvas_started' || kind === 'canvas_finished';
    if (stream || (canvas && data.writes === false)) return event;
    try { this.save(chat); }
    catch (error) {
      // Dispatch, receipts and export acknowledgements require a committed snapshot. Already observed
      // status updates remain visible in memory until another save succeeds.
      if (kind === 'user' || kind === 'started' || canvas || kind === 'export' || (kind === 'image' && data.exported)) {
        chat.events.pop();
        chat.seq--;
        chat.updatedAt = updatedAt;
        if (request) request.state = previous;
        throw error;
      }
      if (kind === 'finished') data.warning = data.warning || error.message;
    }
    return event;
  }
  summary(chat) {
    const { id, title, renamed, state, createdAt, updatedAt, model, effort, seq, events } = chat;
    const fileKey = events.findLast(e => e.kind === 'user')?.data.selection?.fileKey || chat.binding?.fileKey;
    return { id, title, ...(renamed && { renamed: true }), state, createdAt, updatedAt,
      model, effort, seq, ...(fileKey && { fileKey }) };
  }
  list() {
    const rows = [];
    for (const [id, { summary }] of this.index) {
      if (!summary.seq) continue;
      const chat = this.chats.get(id);
      rows.push(chat && chat.seq !== summary.seq ? this.summary(chat) : summary);
    }
    return rows.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  page(chat, before) {
    // Page by the original user boundaries, not array positions. Late receipts
    // and history corrections stay on the page of the request they belong to.
    const { events, seq, state } = chat;
    const ids = new Set();
    let start = events.length;
    for (let i = events.length - 1; i >= 0; i--) {
      const event = events[i];
      if (event.kind !== 'user' || (before !== undefined && event.seq >= before)) continue;
      if (ids.size === pageSize) return { events: events.slice(start).filter(e => ids.has(e.requestId)),
        seq, state, before: events[start].seq };
      ids.add(event.requestId);
      start = i;
    }
    return { events: before === undefined ? events : events.filter(e => ids.has(e.requestId)), seq, state };
  }
  snapshot(chat, requestId, after = 0, loaded) {
    const { sessionId, permissionMode, historyOnly } = chat;
    const page = this.page(chat);
    // A reset advances the global cursor. Refresh changed turns already on
    // screen, even when a late receipt belongs outside the newest page.
    if (page.before && loaded?.from < page.before && after < chat.seq) {
      const latest = new Set(page.events.map(event => event.requestId));
      const changed = new Set();
      for (let i = chat.events.length - 1; i >= 0 && chat.events[i].seq > after; i--) {
        const id = chat.events[i].requestId;
        if (!latest.has(id)) changed.add(id);
      }
      if (changed.size) {
        const ids = new Set();
        page.refreshed = chat.events.filter(event => {
          if (event.kind === 'user' && event.seq >= loaded.from && event.seq <= loaded.through &&
              changed.has(event.requestId)) ids.add(event.requestId);
          return ids.has(event.requestId);
        });
      }
    }
    const requests = validId(requestId) ? {} : undefined;
    if (requests && chat.requests[requestId]) {
      // A different panel may have taken the conversation several pages ahead.
      // Settle the original draft without inserting a stray turn in the latest page.
      const receipt = requests[requestId] = { state: chat.requests[requestId].state };
      if (page.before && !page.events.some(e => e.requestId === requestId)) {
        receipt.events = requestEvents(chat.events, requestId).filter(e => ['user','started','finished'].includes(e.kind));
      }
    }
    return { ...this.summary(chat), ...page, sessionId, permissionMode, historyOnly, requests };
  }
  updates(chat, after, loaded) {
    const { seq, state, events, updatedAt } = chat;
    const count = seq - after;
    const start = events.length - count;
    // A coalesced update may end at after + 1 but contain the entire text
    // already seen by the client. Never append it as a one-chunk delta.
    if (count && (after <= 0 || count < 0 || count > 500 || events[start - 1]?.seq !== after))
      return { ...this.snapshot(chat, undefined, after, loaded), reset: true };
    return { events: events.slice(start), seq, state, updatedAt };
  }
}
