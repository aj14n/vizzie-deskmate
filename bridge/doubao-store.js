import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { latestTurnOutcome } from './doubao-reply.js';

export const validId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);

export function historyOnlyError(error) {
  return error?.data?.reason === 'stop_unconfirmed' ||
    error?.message === 'Internal error: Execution could not be confirmed stopped. This session is history-only.';
}

const legacyInputErrors = new Set([
  'Invalid params: File references on this host require client fs/read_text_file support.',
  '文件不属于本轮附件。',
]);

// Only a missing session with a complete local history of rejected inputs can be
// replaced. A gap, an actual native answer, a cancellation or an uncertain turn
// must preserve the existing binding, even if load says "Resource not found".
export function onlyRejectedPrompts(chat) {
  const { events, sessionId, requestId } = chat;
  if (!sessionId || chat.nativeSessionId || chat.historyOnly || events.length !== chat.seq ||
      events.at(-1)?.kind !== 'user' || events.at(-1).requestId !== requestId) return false;
  let matched = false;
  for (let i = 0; i < events.length - 1;) {
    const user = events[i++];
    const started = events[i]?.kind === 'started' ? events[i++] : null;
    const finished = events[i++];
    if (user.kind !== 'user' || finished?.kind !== 'finished' || finished.requestId !== user.requestId ||
        finished.data.state !== 'failed' || chat.requests[user.requestId]?.state !== 'failed') return false;
    if (!started) continue;
    if (started.requestId !== user.requestId) return false;
    const legacy = started.data.attachments?.length && legacyInputErrors.has(finished.data.error);
    if (finished.data.rejected !== true && !legacy) return false;
    if (started.data.sessionId === sessionId) matched = true;
  }
  return matched;
}

export class DoubaoStore {
  constructor(root, identity, {eventLimit=40000}={}) {
    if(!Number.isSafeInteger(eventLimit)||eventLimit<16||eventLimit>40000)throw Error('会话事件限额无效。');
    this.eventLimit=eventLimit;this.normalEventLimit=eventLimit-8;
    this.root = path.join(root, createHash('sha256').update(identity).digest('hex').slice(0, 24));
    fs.mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.chats = new Map();
    for (const name of fs.readdirSync(this.root)) {
      if (!name.endsWith('.json') || !validId(name.slice(0, -5))) continue;
      const chat = JSON.parse(fs.readFileSync(path.join(this.root, name), 'utf8'));
      if (!validId(chat.id)) throw Error('会话存储损坏，请从本机备份恢复。');
      // Older chats omitted cwd. Resolve their retained assets even when
      // history is opened without submitting another prompt.
      if (chat.sessionId && !chat.cwd) chat.cwd = path.join(this.root, 'workspace');
      if (chat.events.some(event => event.kind === 'finished' &&
          (event.data.historyOnly === true || historyOnlyError({ message: event.data.error })))) chat.historyOnly = true;
      // ACP is called only after started has been persisted. Recover only the
      // exact pre-dispatch state, leaving older or ambiguous records interrupted.
      const request=validId(chat.requestId) && chat.requests?.[chat.requestId];
      if(chat.state==='connecting' && request?.state==='connecting' && chat.events.length<this.eventLimit){
        const events=chat.events.filter(event=>event.requestId===chat.requestId);
        if(events.length===1 && events[0].kind==='user'){
          chat.state=request.state='failed';
          this.event(chat,'finished',{state:'failed',error:'连接中断，消息未发送。'},chat.requestId,true);
          continue;
        }
      }
      // Never resubmit a task after an ambiguous disconnect/restart.
      if (['running', 'cancelling', 'connecting', 'waiting_permission', 'waiting_input', 'finishing'].includes(chat.state)) {
        chat.state = 'interrupted'; chat.error = '连接中断，未重复发送。';
        if (validId(chat.requestId) && chat.requests?.[chat.requestId]) chat.requests[chat.requestId].state = chat.state;
      }
      this.chats.set(chat.id, chat);
    }
  }
  save(chat) {
    const file = path.join(this.root, chat.id + '.json');
    fs.writeFileSync(file + '.tmp', JSON.stringify(chat), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
    this.chats.set(chat.id, chat);
  }
  checkHistoryCapacity() {
    if(this.chats.size>=500 && [...this.chats.values()].filter(chat=>chat.seq||chat.renamed||chat.title!=='新对话').length>=500)
      throw Object.assign(Error('本机已保存 500 个对话，可以继续使用已有对话。'),{code:'history_full'});
  }
  create(permissionMode) {
    this.checkHistoryCapacity();
    const chat = { id: randomUUID(), title: '新对话', state: 'idle', createdAt: Date.now(), updatedAt: Date.now(), events: [], seq: 0, requests: {} };
    if (permissionMode) chat.permissionMode = permissionMode;
    this.save(chat); return chat;
  }
  get(id) { if (!validId(id) || !this.chats.has(id)) throw Error('找不到这段对话。'); return this.chats.get(id); }
  hasCapacity(chat,count=1){return !chat.eventLimitReached&&chat.events.length+count<=this.normalEventLimit;}
  event(chat, kind, data, requestId = chat.requestId ?? null, essential=false) {
    if (chat.events.length >= (essential?this.eventLimit:this.normalEventLimit)) return null;
    if(requestId===chat.requestId && chat.requests?.[requestId])chat.requests[requestId].state=chat.state;
    const event = { seq: ++chat.seq, at: Date.now(), requestId, kind, data };
    chat.events.push(event); chat.updatedAt = event.at; this.save(chat); return event;
  }
  summary({id,title,renamed,state,createdAt,updatedAt,nativeSessionId,model,effort,seq,events}) {
    return {id,title,...(renamed?{renamed}:{}),state,createdAt,updatedAt,nativeSessionId,model,effort,seq,latestOutcome:latestTurnOutcome(events,state)};
  }
  list() {
    return [...this.chats.values()].sort((a,b) => b.updatedAt - a.updatedAt).map(chat => this.summary(chat));
  }
  since(id, cursor = 0) { return this.get(id).events.filter(e => e.seq > cursor); }
}
