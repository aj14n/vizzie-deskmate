<script lang="ts">
  import { onMount, onDestroy, tick, untrack } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { formatBytes } from './reply-assets.js';
  import { makeId } from '../utils';
  import '../v7.css';
  import { icon, mark } from '../v7-icons.js';
  import { featuredSkills, panelSkills } from '../v7-catalog.js';
  import { accountFavorites, bindLegacyFavorites, migrateSkillFavorites, toggleSkillFavorite } from '../doubao-skill-favorites.js';
  import { createMotion, miniStatus } from '../v7-motion.js';
  import { createHostBridge } from '../doubao-host-bridge.js';
  import DoubaoWelcome from './DoubaoWelcome.svelte';
  import DoubaoSkillList from './DoubaoSkillList.svelte';
  import DoubaoRun from './DoubaoRun.svelte';
  import DoubaoEditor from './DoubaoEditor.svelte';
  import DoubaoTopology from './DoubaoTopology.svelte';
  import DoubaoMessages from './DoubaoMessages.svelte';
  import { MAX_ASSET_BYTES, MAX_INPUT_BYTES, MAX_SELECTION, initialPermission, isActiveTaskState } from '../../bridge/doubao-operation-contract.js';
  import {
    beginDelivery, blankSession, canRewind, hasInput, hasSubmission, journalRoute, matchesDraft,
    needsRecovery, pendingInput, prependPage, recentChats, releaseIdleSessions, rememberEvents,
    replaceHistory, retryInput, sessionReplies, setSummary, unconfirmed,
  } from '../doubao-session.js';
  import { compatibleCanvas, connectionAction, connectionLabel as statusLabel, connectorApi, initialConnection, monitorConnection } from '../doubao-connection.js';
  import { panelObserver, observeJournal, observeReceipt } from '../panel-observer.js';
  import { CONNECTOR_PORT } from '../doubao-plugin-config.js';
  import DoubaoSetup from './DoubaoSetup.svelte';
  import DoubaoRecovery from './DoubaoRecovery.svelte';
  import Button from './Button.svelte';
  import MiniButton from './MiniButton.svelte';
  import IconButton from './IconButton.svelte';

  type View = 'chat' | 'skills' | 'settings';
  type Popover = 'selection' | 'run' | 'skills';
  type Session = { scope?: string; events: any[]; pending: Map<number, any>; state: string; cursor: number; before?: number; permissionMode?: string; restarting?: boolean; draft: Draft };
  type Attachment = { id: string; name: string; mimeType: string; bytes: number; data: string };
  type Target = { fileKey: string; pageId: string };
  type Input = {
    prompt: string; skill?: string; skillKey?: string; skillOffset?: number; attachments: Attachment[];
    detached?: boolean; permissionChoice?: { mode: string };
  };
  type Attempt = Input & {
    requestId: string; fileKey: string;
    firstScope?: string; phase: 'pending' | 'checking' | 'accepted' | 'retry';
  };
  type Draft = Input & {
    sending?: string; addingFiles?: boolean; stopping?: string; permission?: string;
    issue?: { message: string; target?: Target; selectionFailed?: boolean; requestId?: string };
    answers?: Map<string, any>; readTop?: number; composing?: boolean;
    historyOnly?: boolean; restored?: string[]; delivery?: Attempt;
  };

  const pluginName = 'Vizzie Deskmate Local 设计同桌';
  const base = `http://localhost:${CONNECTOR_PORT}`;
  const stateLabels: Record<string, string> = {
    connecting: '正在准备', running: '处理中', waiting_permission: '等待授权', waiting_input: '等你回答',
    cancelling: '正在停止', finishing: '处理中', failed: '处理失败', interrupted: '连接中断',
    cancelled: '已停止',
  };
  const effortLabels: Record<string, string> = { none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };
  const layerLabels: Record<string, string> = {
    FRAME: '画框', COMPONENT: '组件', COMPONENT_SET: '组件集', INSTANCE: '实例', GROUP: '编组',
    TEXT: '文字', RECTANGLE: '矩形', ELLIPSE: '椭圆', VECTOR: '矢量', SECTION: '分区',
    LINE: '直线', STAR: '星形', POLYGON: '多边形', BOOLEAN_OPERATION: '布尔图形', TEXT_PATH: '路径文字', SLICE: '切片',
  };


  const service = $state(initialConnection());
  const token = $derived(service.token);
  const api = connectorApi(base, service);
  let chatId = $state('');
  let setupCanvas = $state<HTMLCanvasElement>();
  let view = $state<View>('chat'), popover = $state<Popover | null>(null);
  let directory = $state<any>(null);
  let agent = $state('doubao');
  let preferred: { agent:string; model:string } | undefined, recent = '';
  const doubao = $derived(directory?.agent === 'codex' ? undefined : directory);
  const codex = $derived(directory?.agent === 'codex' ? directory : directory?.codex);
  const capabilities = $derived(agent === 'codex' ? codex : doubao);
  const models = $derived(chatId ? capabilities?.models || [] : [...(doubao?.models || []), ...(codex?.models || [])]);
  const history = new SvelteMap<string, any>();
  const chats = $derived(Array.from(history.values()));
  type ReplyFile = { id: string; name: string; bytes: number; reference: number };
  let fileIndex = $state<{ chatId: string; token: string; through: string; files: Record<string, ReplyFile[]> }>();
  let fileIndexFailed = $state(false), fileRetry = $state(0);
  function retryFiles() { fileRetry++; }
  let executionOpen = $state<Record<string, boolean>>({});
  let selection = $state<any>(null), model = $state(''), effort = $state('medium');
  let sessions = $state<Record<string, Session>>({ '': blankSession() });
  let unsent = $state<Session[]>([]);
  const session = $derived(sessions[chatId]);
  const events = $derived(session?.events ?? []);
  const state = $derived(session?.state ?? 'idle');
  const draft = $derived(session?.draft);
  const error = $derived(draft?.issue);
  let minimized = $state(false), resizingPanel = $state(false);
  let openingChat = $state<symbol>(), loadingEarlier = $state(false);
  const awayFromLatest = $derived(draft?.readTop !== undefined);
  let attachmentInput = $state<HTMLInputElement>();
  let draftAttachments = $state<HTMLDivElement>();
  let promptInput = $state<ReturnType<typeof DoubaoEditor>>();
  let messagesElement = $state<HTMLElement>();
  let lastScrollTop = 0;
  let footer = $state<HTMLElement>();
  let historyButton = $state<HTMLButtonElement>();
  let minimizeButton = $state<HTMLButtonElement>();
  let restoreButton = $state<HTMLButtonElement>();
  let viewHeading = $state<HTMLElement>();
  let selectionButton = $state<HTMLButtonElement>();
  let runButton = $state<HTMLButtonElement>();
  let panel: HTMLElement, welcomeCanvas = $state<HTMLCanvasElement>(), miniCanvas: HTMLCanvasElement;
  let searchInput = $state<HTMLInputElement>();
  let picker = $state<ReturnType<typeof DoubaoSkillList>>();
  let skillGroups = $state<Record<string, boolean>>({});
  $effect(() => { accountScope; skillGroups = {}; });
  let drawer = $state(false), query = $state('');
  let favorites = $state<string[]>([]), preview = $state<string | null>(null);
  let renaming = $state(''), renameInput = $state<HTMLInputElement>();
  let notice = $state<{ text: string }>();
  let refreshBusy = $state(false), socketReady = $state(false);
  let socket: WebSocket | null = null, receiptLookup: string | undefined;
  let executor = $state.raw({ protocol: 0, pagedReads: 0, canvasChecks: 0, receiptLookup: 0 });
  let syncRun = $state<AbortController>();
  const accountScope = $derived<string | undefined>(capabilities?.accountScope);
  const host = createHostBridge(native);
  const { panelId: nativeInitId, send: sendNative, snapshot, requestPlacement } = host;
  const busy = $derived(isActiveTaskState(state));

  const monitor = monitorConnection(service, { base, host, api, online, offline: closeSocket });
  const handleAccountIssue = monitor.accountIssue;
  const connected = $derived(service.stage === 'online' && socketReady);
  const synchronized = $derived(connected && !syncRun);
  const upgradeRequired = $derived(service.stage === 'upgrade' || !!service.update.required);
  const connectionLabel = $derived(service.stage === 'online' && !socketReady ? '连接豆包中' : statusLabel(service));
  const pending = $derived(!connected || upgradeRequired);
  const waiting = $derived(pending && !['setup', 'repair'].includes(service.stage));
  const gate = $derived(['setup', 'migrating', 'updating', 'changed', 'login'].includes(service.stage));
  const action = $derived(connectionAction(service));
  // Losing one login hides its transcript and draft. Navigation still belongs
  // to the paired panel, so the user can open another account's chats.
  const accountsHidden = $derived(service.stage === 'authorize' || service.hidden && !!directory);
  const unavailable = $derived(!!directory && (!accountScope || !!session?.scope && session.scope !== accountScope));
  const masked = $derived(accountsHidden || unavailable);
  $effect(() => {
    if (!masked && !gate) return;
    drawer = false;
    renaming = query = '';
    dismiss();
    untrack(dismissError);
    popover = preview = null;
    if (view === 'skills') view = 'chat';
    if (service.stage === 'changed') {
      unsent = [];
      sessions[''] = blankSession();
    }
  });
  const brand = $derived(view !== 'chat' || gate || accountsHidden);
  const selectedModel = $derived(capabilities?.models?.find((m: any) => m.id === model));
  const skillCatalog = $derived(accountScope && capabilities?.accountSkillProtocol === 2 && Array.isArray(capabilities.skills)
    ? panelSkills(capabilities.skills) : []);
  const skills = $derived(!masked ? skillCatalog : []);
  const favoriteKeys = $derived(accountFavorites(favorites, accountScope));
  const featured = $derived(featuredSkills(skills, favoriteKeys));
  const hasSkills = $derived(skills.length > 0);
  const selectedSkill = $derived(skills.find(s => s.key === draft?.skillKey && s.name === skill));
  const skillInvalid = $derived(synchronized && !!skill && !selectedSkill);
  const selectionCount = $derived(selection?.total ?? selection?.nodes?.length ?? 0);
  const selectionTitle = $derived(selectionCount === 1 ? selection.nodes[0]?.name || '1 个图层' : selectionCount ? `${selectionCount} 个图层` : '未选中图层');
  const waitingElsewhere = $derived(masked ? [] : recentChats(chats.filter(chat => chat.id !== chatId && chat.state?.startsWith('waiting_'))));
  const anyBusy = $derived(busy || chats.some(chat => isActiveTaskState(chat.state)));
  const chatTitle = $derived(masked ? '' : history.get(chatId)?.title || '新对话');
  const activeRequestId = $derived(busy ? events.findLast(event => event.kind === 'user')?.requestId : undefined);
  const addingFiles = $derived(!!draft?.addingFiles);
  const sending = $derived(!!draft?.sending);
  const stopping = $derived(!!activeRequestId && draft?.stopping === activeRequestId);
  const inputDraft = $derived(masked ? undefined : draft);
  const selectionOverflow = $derived(selectionCount > MAX_SELECTION && !draft?.detached);
  const skill = $derived(draft?.skill || '');

  const permissionModes: Record<string, {label: string; title: string}> = {
    ask_always: { label: '始终询问', title: '每次调用工具前均需确认' },
    ask_risky: { label: '按需确认', title: '高风险修改操作前弹窗确认' },
    always_allow: { label: '全部允许', title: '自动允许当前会话所有工具调用' },
  };
  const permissionMode = $derived(initialPermission(capabilities?.permissionOptions,
    draft?.permissionChoice?.mode || session?.permissionMode || (chatId ? 'ask_always' : '')));
  const readyToSend = $derived(synchronized && !masked && !upgradeRequired);
  const readyForInput = $derived(!!draft && !draft.historyOnly && !unconfirmed(draft)?.firstScope &&
    readyToSend && !busy && !sending && !addingFiles && !openingChat && !selectionOverflow &&
    (!skill || !!selectedSkill) && !!selectedModel);
  const canSend = $derived(readyForInput && !!(draft.prompt.trim() || skill || draft.attachments.length));

  if (panelObserver) {
    $effect(() => {
      panelObserver.connection(service.stage, service.login?.state, upgradeRequired);
      if (readyForInput) panelObserver.ready(!!doubao, !!codex);
    });
  }

  let replyClock = $state(0);
  const replies = $derived.by(() => {
    replyClock;
    return sessionReplies(session, fileIndex?.chatId === chatId && fileIndex.token === token ? fileIndex.files : {});
  });
  $effect(() => {
    const deadline = replies.reduce((earliest, reply) =>
      Math.min(earliest, reply.checkingReplyUntil ?? Infinity), Infinity);
    if (!Number.isFinite(deadline)) return;
    const timer = setTimeout(() => replyClock++, Math.max(1, deadline - Date.now()));
    return () => clearTimeout(timer);
  });
  // Only suppress a confirmed non-dispatch that this panel restored in full.
  // Keep the journal intact so reopening without that draft still shows it.
  const messages = $derived(replies.filter(reply =>
    draft?.historyOnly || reply.status !== 'not_sent' || !draft?.restored?.includes(reply.requestId)));
  const restoredInput = $derived(retryInput(draft));
  const failedDraft = $derived(!masked && restoredInput && matchesDraft(draft, restoredInput)
    ? replies.find(reply => reply.requestId === restoredInput.requestId && reply.status === 'not_sent')
    : undefined);
  const welcome = $derived(!messages.length && !busy);
  const processing = $derived(busy && state !== 'waiting_permission' && state !== 'waiting_input');
  const miniState = $derived(upgradeRequired ? 'running' : !connected ? (token ? 'interrupted' : 'idle') : state.startsWith('waiting_') ? state
    : waitingElsewhere[0]?.state ?? (anyBusy ? 'running' : state));
  const mini = $derived(miniStatus(miniState));
  const miniLabel = $derived(upgradeRequired ? connectionLabel : mini.label);
  const permissionLabel = $derived(permissionModes[permissionMode]?.label);
  const modelTitle = $derived((selectedModel?.name || selectedModel?.id || '暂无模型') +
    (selectedModel?.efforts?.includes(effort) ? ' · ' + (effortLabels[effort] || effort) : ''));
  function pageLabel(target?: {fileName?: string; pageName?: string}) {
    return [target?.fileName, target?.pageName].filter(Boolean).join(' / ');
  }
  const pageTitle = $derived(pageLabel(selection));
  const filesThrough = $derived(messages.some((turn: any) => turn.fileReferences.length)
    ? [messages.findLast((turn: any) => turn.done)?.requestId, events.findLast(event => event.kind === 'native_history')?.seq].filter(Boolean).join('/') : undefined);
  const fileIndexReady = $derived(!!fileIndex && fileIndex.chatId === chatId && fileIndex.token === token && fileIndex.through === filesThrough);

  $effect(loadFiles);
  function loadFiles() {
    const id = chatId, pairing = token, through = filesThrough;
    fileRetry;
    fileIndexFailed = false;
    if (!id || !pairing || !connected || masked || !through || view !== 'chat') return;
    const request = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function readFiles(retry: boolean) {
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(5000)]);
      try {
        const files = await api('/chats/' + id + '/files', undefined, signal);
        if (!request.signal.aborted) fileIndex = { chatId: id, token: pairing, through, files };
      } catch (e: any) {
        if (request.signal.aborted || handleAccountIssue(e)) return;
        if (retry) timer = setTimeout(() => readFiles(false), 800);
        else fileIndexFailed = true;
      }
    }
    void readFiles(true);
    return () => { request.abort(); clearTimeout(timer); };
  }

  function openNode(fileKey: string, nodeId: string) {
    dismissError();
    sendNative({ type: 'open-node', fileKey, nodeId });
  }

  function togglePanel() {
    if (resizingPanel) return;
    preview = null;
    resizingPanel = true;
    sendNative({ type: 'set-panel-minimized', minimized: !minimized });
  }

  async function applyPanelState(next: boolean) {
    resizingPanel = false;
    if (minimized === next) return;
    minimized = next;
    popover = null;
    if (minimized) {
      await tick();
      restoreButton?.focus();
    } else {
      const follow = !awayFromLatest || state === 'waiting_permission' || state === 'waiting_input';
      if (draft && view !== 'chat') view = 'chat';
      wakePanel();
      await tick();
      if (follow) await scrollToLatest();
      minimizeButton?.focus();
    }
  }

  function dismissError() { delete draft.issue; }
  function fail(e: unknown, owner = draft, details?: Partial<Draft['issue']>) {
    owner.issue = { ...details, message: e instanceof Error ? e.message : String(e) };
  }

  function connectionGuard() {
    const peer = socket, pairing = token;
    return () => peer !== null && peer === socket && pairing === token;
  }

  function closeSocket(dismissed = false) {
    openingChat = undefined;
    listRead = undefined;
    socketReady = false;
    stopSynchronization();
    const ws = socket;
    socket = null;
    receiptLookup = undefined;
    if (dismissed) ws?.close(1000, 'panel-closed');
    else ws?.close();
  }

  function validate(next: any) {
    const nextDoubao = next.agent === 'codex' ? undefined : next;
    const nextCodex = next.agent === 'codex' ? next : next.codex;
    if ((doubao && nextDoubao && nextDoubao.accountScope !== doubao.accountScope) ||
        (codex && nextCodex && codex.accountScope !== nextCodex.accountScope)) {
      handleAccountIssue({ issue: 'account_changed' });
      return false;
    }
    if (!next.accountScope || next.accountStatus === 'unavailable') {
      handleAccountIssue({ issue: 'account_unavailable' });
      return false;
    }
    if (!compatibleCanvas(next.canvas?.protocol, executor.protocol)) {
      closeSocket();
      service.stage = 'incompatible';
      return false;
    }
    const changed = !directory || !!doubao !== !!nextDoubao || !!codex !== !!nextCodex;
    directory = next;
    if (changed && !chatId && (!session.scope || !hasInput(draft))) homeModel();
    if (changed && socket) connectEvents();
    return true;
  }

  const oldSummaries = new Set<any>();
  function online(next: any, restarted: boolean) {
    if (!validate(next)) return false;
    if (restarted) {
      oldSummaries.clear();
      for (const chat of chats) oldSummaries.add(chat);
      for (const entry of Object.values(sessions)) {
        entry.pending.clear();
        if (entry.cursor) entry.restarting = true;
      }
    }
    if (!socket) connectEvents();
    return true;
  }

  async function refreshFrom(label: string) {
    if (!connected || refreshBusy) return;
    const valid = connectionGuard();
    refreshBusy = true;
    try {
      const next = await api('/refresh', {}, AbortSignal.timeout(20_000));
      if (!valid() || !validate(next)) return;
      await refreshHistory();
      if (valid()) toast(label + '已刷新');
    } catch (e) {
      if (valid() && !handleAccountIssue(e)) fail(e);
    } finally { refreshBusy = false; }
  }

  let listRead: Promise<void> | undefined;
  function refreshHistory() {
    if (!connected) return Promise.resolve();
    if (listRead) return listRead;
    const current = () => listRead === result;
    const known = new Set(chats);
    const result = api('/chats').then(rows => {
      // Keep newer rows, including confirmed renames that do not advance
      // the journal and turns accepted while the list was in flight.
      if (current()) applyHistory([...rows, ...chats.filter(chat => !known.has(chat))]);
    }).catch(e => {
      if (current() && !handleAccountIssue(e)) throw e;
    }).finally(() => {
      if (listRead === result) listRead = undefined;
    });
    listRead = result;
    return result;
  }

  function applyHistory(rows: any[]) {
    if (doubao?.accountSkillProtocol === 2 && Array.isArray(doubao.skills)) {
      const migrated = migrateSkillFavorites(favorites, panelSkills(doubao.skills), doubao.accountScope,
        doubao.previousAccountScope, rows.filter(row => row.agent !== 'codex'));
      if (migrated !== favorites) saveFavorites(migrated, true);
    }
    replaceHistory(history, rows, oldSummaries);
    oldSummaries.clear();
    const listed = history.get(chatId);
    if (!syncRun && listed?.seq > session.cursor) synchronizeEvents();
  }

  // File cards and image dimensions settle independently of chat events.
  // Follow only the reader who was already at the bottom before layout changed.
  function watchMessages(content: HTMLElement) {
    const observer = new ResizeObserver(() => {
      const viewport = messagesElement;
      if (!viewport || minimized || view !== 'chat' || awayFromLatest || !viewport.clientHeight) return;
      if (content.contains(document.activeElement) && document.activeElement?.matches('textarea,input,[contenteditable]')) return;
      viewport.scrollTop = viewport.scrollHeight;
      lastScrollTop = viewport.scrollTop;
    });
    observer.observe(content);
    observer.observe(content.parentElement!);
    return { destroy: () => observer.disconnect() };
  }

  function trackScroll() {
    if (!minimized && view === 'chat' && messagesElement?.clientHeight) {
      // A scroll event from our last follow can arrive after a larger layout
      // has committed. A growing gap alone is not a reader scrolling up.
      const { scrollTop, scrollHeight, clientHeight } = messagesElement;
      const reading = scrollHeight - scrollTop - clientHeight > 4 && (awayFromLatest || scrollTop < lastScrollTop);
      if (draft) draft.readTop = reading ? scrollTop : undefined;
      lastScrollTop = scrollTop;
    }
  }

  async function scrollToLatest() {
    const owner = chatId;
    await tick();
    if (chatId !== owner) return;
    if (!minimized && messagesElement) messagesElement.scrollTop = messagesElement.scrollHeight;
    trackScroll();
  }

  async function showView(next: View, focus = true) {
    const previous = view;
    view = next;
    drawer = false;
    preview = null;
    popover = null;
    await tick();
    if (view !== next) return;
    if (next === 'chat' && previous !== 'chat' && !awayFromLatest) void scrollToLatest();
    if (!focus) return;
    if (next === 'skills') (searchInput || viewHeading)?.focus();
    else if (next === 'settings') viewHeading?.focus();
    else if (previous !== 'chat') promptInput?.focus();
  }

  function releasePage(chatId: string, requestId: string) {
    sendNative({ type:'release-page', chatId, requestId });
  }

  function journal(id: string, delta = false) {
    const requestId = pendingInput(sessions[id]?.draft)?.requestId;
    return journalRoute(id, sessions[id], requestId, delta && !requestId);
  }

  function readJournal(id: string, journal: any, full = true) {
    const sent = pendingInput(sessions[id]?.draft);
    const read = rememberEvents(sessions, history, id, journal.events, full ? { ...journal, reset:true } : journal, oldSummaries);
    if (panelObserver) observeJournal(journal, sent?.requestId);
    if (sent && !pendingInput(read.draft)) releasePage(id, sent.requestId);
    return read;
  }

  async function selectChat(id: string) {
    if (!connected) return;
    dismissError();
    const opening = openingChat = Symbol();
    listRead = undefined;
    try {
      const chat = await api(journal(id));
      if (openingChat !== opening) return;
      const opened = readJournal(id, chat);
      for (const key of Object.keys(executionOpen)) {
        if (key.startsWith(id + '/') && key.endsWith('/done')) delete executionOpen[key];
      }
      // Keep the current replay alive until navigation actually succeeds.
      stopSynchronization();
      chatId = id;
      releaseIdleSessions(sessions, id);
      lastScrollTop = 0;
      agent = chat.agent || 'doubao';
      opened.scope = accountScope;
      if (needsRecovery(opened, chat.seq, history.get(id)?.seq)) synchronizeEvents();
      useModel(chat.model, chat.effort);
      rememberChat(id);
    } catch (e) {
      if (openingChat === opening && !handleAccountIssue(e)) fail(e);
      return;
    } finally {
      if (openingChat === opening) openingChat = undefined;
    }
    await showView('chat');
    if (chatId !== id || !messagesElement) return;
    if (draft.readTop === undefined) await scrollToLatest();
    else {
      messagesElement.scrollTop = draft.readTop;
      lastScrollTop = messagesElement.scrollTop;
    }
  }

  async function earlier() {
    if (!connected || loadingEarlier || !session.before || !messagesElement) return;
    const valid = connectionGuard(), page = session, viewport = messagesElement;
    loadingEarlier = true;
    try {
      // A reset replaces the event list and can move the paging boundary.
      // Re-read against that page instead of hiding a gap with a stale cursor.
      let result;
      for (;;) {
        const events = page.events;
        result = await api(`/chats/${chatId}/events?before=${page.before}`);
        if (!valid() || page !== session || messagesElement !== viewport || !page.before) return;
        if (page.events === events) break;
      }
      const offset = viewport.scrollHeight - viewport.scrollTop;
      draft.readTop = viewport.scrollTop;
      prependPage(page, result);
      if (panelObserver) observeJournal(result);
      // An in-flight reset must also cover the turns just made visible.
      if (syncRun) synchronizeEvents();
      await tick();
      if (page !== session) return;
      viewport.scrollTop = viewport.scrollHeight - offset;
      lastScrollTop = viewport.scrollTop;
      draft.readTop = viewport.scrollTop;
    } catch (e) {
      if (valid() && page === session && !handleAccountIssue(e)) fail(e);
    } finally { loadingEarlier = false; }
  }

  function newChat() { return openHome(blankSession()); }

  // Unsent home drafts have no connector record and never affect recency,
  // capacity or pending counts. Only this panel can switch back to them.
  async function openHome(next: Session, reserved = '') {
    if (openingChat) return;
    listRead = undefined;
    stopSynchronization();
    dismissError();
    if (!reserved) {
      const home = sessions[''];
      if (home !== next && hasInput(home.draft)) unsent.unshift(home);
      unsent = unsent.filter(item => item !== next);
      sessions[''] = next;
    }
    chatId = reserved;
    releaseIdleSessions(sessions, reserved);
    homeModel();
    rememberChat(reserved);
    if (reserved && connected) synchronizeEvents();
    await showView('chat', false);
    promptInput?.focus();
  }

  function hasAccount(scope?: string) {
    return !!scope && (scope === doubao?.accountScope || scope === codex?.accountScope);
  }

  // A reservation is only provisional until there is any evidence of a turn.
  // Its original draft stays accessible even if the connector cannot answer.
  function pendingFirst(id: string) {
    const chat = sessions[id], attempt = unconfirmed(chat?.draft);
    if (!id || !hasAccount(attempt?.firstScope) || chat.cursor || chat.pending.size ||
        history.get(id)?.seq) return;
    return attempt;
  }

  function returnToHome(id: string, message = '消息未发送，草稿已保留。') {
    const first = pendingFirst(id);
    if (!first) return false;
    const local = sessions[id];
    local.draft.issue = { message };
    delete local.draft.delivery;
    delete sessions[id];
    releasePage(id, first.requestId);
    if (chatId === id) {
      stopSynchronization();
      if (hasInput(sessions[''].draft)) unsent.unshift(sessions['']);
      chatId = '';
      sessions[''] = local;
    } else unsent.unshift(local);
    return true;
  }

  function stopSynchronization() {
    syncRun?.abort();
    syncRun = undefined;
  }

  function synchronizeEvents() {
    stopSynchronization();
    const id = chatId;
    if (!id || unavailable) return;
    // The run owns both the current read and any delayed retry. Navigation
    // and socket teardown cancel them together, including a late response.
    const run = syncRun = new AbortController();
    async function read(delay = 500) {
      const signal = AbortSignal.any([run.signal, AbortSignal.timeout(5000)]);
      const first = pendingFirst(id);
      const lookup = !!pendingInput(sessions[id]?.draft);
      try {
        const replay = await api(journal(id, true), undefined, signal);
        if (run.signal.aborted || chatId !== id) return;
        if (lookup) replay.reset = true;
        if (signal.aborted || !Array.isArray(replay?.events) || !Number.isSafeInteger(replay.seq)
          || replay.seq < session.cursor && !canRewind(session, replay) || typeof replay.state !== 'string') throw Error();
        const recovered = readJournal(id, replay, false);
        const listed = history.get(id)?.seq;
        if (needsRecovery(recovered, replay.seq, listed)) throw Error();
        if (first && pendingFirst(id)) {
          if (first.phase === 'checking' && !hasSubmission(recovered, replay, first.requestId, listed)) {
            returnToHome(id);
            return;
          }
          throw Error('暂时无法确认发送结果。');
        }
        syncRun = undefined;
      } catch (e: any) {
        if (run.signal.aborted || chatId !== id || handleAccountIssue(e)) return;
        if (first?.phase === 'checking' && !signal.aborted && e?.status === 404 && e?.issue === 'chat_missing' && returnToHome(id)) return;
        const timer = setTimeout(() => read(Math.min(8000, delay * 2)), delay);
        run.signal.onabort = () => clearTimeout(timer);
      }
    }
    void read();
  }

  function connectEvents() {
    closeSocket();
    const pairing = token;
    const ws = new WebSocket(`ws://localhost:${CONNECTOR_PORT}/events`);
    socket = ws;
    const isCurrent = connectionGuard();
    // A half-open socket may never receive either ready or a close event.
    const handshake = setTimeout(lost, 8000);
    ws.onopen = () => { if (isCurrent()) ws.send(JSON.stringify({
      type:'hello', token:pairing, panelId:nativeInitId, codexScope:codex?.accountScope,
    })); };
    ws.onmessage = async ({ data }) => {
      try {
        if (!isCurrent()) return;
        const message = JSON.parse(data);
        if (message.type === 'canvas_export_ack') { sendNative(message); return; }
        if (message.type === 'account_issue') {
          handleAccountIssue(message);
          return;
        }
        if (message.type === 'doubao_disconnected') return monitor.lost();
        if (message.type === 'ready') {
          clearTimeout(handshake);
          socketReady = true;
          synchronizeEvents();
          if (Array.isArray(message.chats)) applyHistory(message.chats);
          // Restore once, only after the current accounts have listed the ID.
          if (recent && history.has(recent) && !chatId && !hasInput(draft)) {
            void selectChat(recent);
            recent = '';
          }
        } else if (!connected) {
          return;
        } else if (message.type === 'event') {
          const { chatId: id, event, summary } = message;
          if (panelObserver) observeReceipt(event);
          if (event.kind === 'finished') releasePage(id, event.requestId);
          const row = summary?.id === id && summary.seq === event.seq ? summary : undefined;
          if (row) setSummary(history, row, oldSummaries);
          if (event.kind === 'user' && id === chatId) rememberChat(id);
          const entry = sessions[id];
          if (entry && (entry.restarting || event.seq > entry.cursor)) {
            rememberEvents(sessions, history, id, [event], row);
            if (id === chatId && !syncRun && entry.pending.size) synchronizeEvents();
          }
        } else if (message.type === 'canvas_call' || message.type === 'revoke_request') {
          sendNative(message);
        } else if (message.type === 'canvas_receipt_lookup' && executor.receiptLookup === 1) {
          receiptLookup = message.lookupId;
          sendNative(message);
        }
      } catch (e) { fail(e); }
    };
    function lost() {
      clearTimeout(handshake);
      if (isCurrent()) monitor.lost();
    }
    ws.onclose = lost;
  }

  // Selection changes on the same page share a single canvas target.
  const canvasTarget = $derived(selection && JSON.stringify({
    type: 'target', fileKey: selection.fileKey, pageId: selection.pageId, ...executor, panelId: nativeInitId,
  }));
  $effect(() => {
    if (connected && canvasTarget && socket?.readyState === WebSocket.OPEN) socket.send(canvasTarget);
  });

  // Protect every in-memory draft, without disclosing its contents or sending
  // a frame on every keystroke. The home editor has no connector ID.
  const activeViews = $derived(JSON.stringify({
    type: 'chat_view', chatId, ...(agent === 'codex' && { agent }), draftChatIds: Object.keys(sessions).filter(id =>
      !!id && id !== chatId && (hasInput(sessions[id].draft) || !!sessions[id].draft.delivery)),
  }));
  $effect(() => {
    if (connected && socket?.readyState === WebSocket.OPEN) socket.send(activeViews);
  });

  function remainingInputBytes(files: Attachment[]) {
    return files.reduce((remaining, file) => remaining - file.bytes, MAX_INPUT_BYTES);
  }

  function changePermissionMode(value: string) {
    draft.permissionChoice = { mode: value };
  }

  function toggleSelection() {
    if (!inputDraft || sending) return;
    if (!draft.detached && !capabilities?.detachedSelection) return;
    draft.detached = !draft.detached;
    dismissError();
    popover = null;
    promptInput?.focus();
  }

  async function submit(confirmed?: Target) {
    if (!canSend) return;
    let targetId = chatId;
    const owner = draft, pairing = token, current = connectionGuard();
    const firstScope = !targetId ? accountScope : undefined;
    const ownsDraft = () => pairing === token && sessions[targetId]?.draft === owner;
    const input = { prompt: owner.prompt, attachments: [...owner.attachments], skill, skillKey: skill ? owner.skillKey : undefined, skillOffset: skill ? owner.skillOffset : undefined };
    const detached = !!owner.detached;
    // Existing chats use the connector's latest mode. A different panel may
    // have changed it just before this one receives the corresponding start.
    const permissionChoice = owner.permissionChoice;
    const native = agent === 'codex';
    const tier = panelObserver && selectedSkill?.tier;
    const choice = { model, effort, ...(native && { agent }),
      permissionMode: !targetId || permissionChoice ? permissionMode : undefined,
      expectedSkillAccount: selectedSkill ? accountScope : undefined,
      expectedSkillKey: selectedSkill ? selectedSkill.key : undefined };
    // An HTTP failure may arrive after the turn has already been recorded.
    async function findSubmission(requestId: string) {
      const chat = await api(journal(targetId));
      if (!ownsDraft() || !current() || unconfirmed(owner)?.requestId !== requestId) return true;
      if (!Array.isArray(chat?.events)) throw Error('暂时无法确认发送结果。');
      const recovered = readJournal(targetId, chat);
      if (hasSubmission(recovered, chat, requestId, history.get(targetId)?.seq)) return true;
      releasePage(targetId, requestId);
      return false;
    }

    const previous = unconfirmed(owner);
    const snapshotId = owner.sending = makeId();
    let capturing: string | undefined = previous ? '' : targetId;
    let selectionFailed = false;
    dismissError();
    try {
      if (detached && !capabilities?.detachedSelection) throw Error('连接已变化，请重新选择本条消息的选区。');
      const sameAttempt = previous && matchesDraft(owner, previous);
      const requestId = sameAttempt ? previous.requestId : snapshotId;
      const capture = snapshot(remainingInputBytes(input.attachments), snapshotId, capturing, detached, native);
      if (previous) {
        // Capture on click. Only a confirmed miss needs the preview or its error.
        void capture.catch(() => {});
        if (await findSubmission(previous.requestId)) return;
      }
      const [captured, reserved] = await Promise.all([
        capture.catch(e => {
          selectionFailed = true;
          throw e;
        }),
        targetId ? undefined : api('/chats', native ? { agent, accountScope } : {}),
      ]);
      if (owner.sending !== snapshotId) return;
      if (!readyToSend || !current() || !ownsDraft()) {
        throw Error('消息未发送。请等连接和同步完成后再试。');
      }
      const retry = retryInput(owner) || (sameAttempt && previous);
      const unchanged = retry && matchesDraft(owner, retry);
      const { fileKey, pageId } = captured;
      if (unchanged && !detached && retry.fileKey !== fileKey &&
          (confirmed?.fileKey !== fileKey || confirmed?.pageId !== pageId)) {
        owner.issue = { message: '发送位置已切换到「' + (pageLabel(captured) || '当前文件') + '」。', target: { fileKey, pageId } };
        return;
      }
      if (!targetId) {
        if (chatId) return;
        targetId = reserved.id;
        sessions[targetId] = sessions[''];
        sessions[targetId].permissionMode = permissionMode;
        sessions[''] = blankSession();
        chatId = targetId;
      }
      if (!native && !capturing) sendNative({type:'bind-page', chatId:targetId, requestId, snapshotId});
      capturing = undefined;
      if (panelObserver) panelObserver.submit(requestId, {
        agent: native ? 'codex' : 'doubao', fresh: !!firstScope, selection: !!captured.nodes?.length,
        attachment: !!input.attachments.length, retry: !!unchanged, tier,
      });
      beginDelivery(owner, { ...input, requestId, fileKey, detached, permissionChoice, firstScope });
      if (chatId === targetId) void scrollToLatest();
      try {
        const response = await api(`/chats/${targetId}/turn`, { requestId,
          ...(unchanged && retry.requestId !== requestId ? { retryOf: retry.requestId } : {}),
          panelId: nativeInitId, selection: captured, ...input, ...choice },
          AbortSignal.timeout(12_000));
        if (panelObserver && response?.chatId === targetId && response.requestId === requestId) panelObserver.accept(requestId);
      } catch (e: any) {
        const active = unconfirmed(owner);
        if (active?.requestId !== requestId || sessions[targetId]?.draft !== owner) return;
        if (e?.network || e?.status >= 500 || e?.status === 404 && e?.issue !== 'chat_missing') {
          if (pendingFirst(targetId)) {
            active.phase = 'checking';
            if (chatId === targetId && connected) synchronizeEvents();
            throw Error('暂时无法确认发送结果。');
          }
          if (!ownsDraft() || await findSubmission(requestId)) return;
          throw Error('消息未发送，草稿已保留。');
        }
        if (!e?.historyOnly && returnToHome(targetId, e.message)) {
          if (panelObserver) panelObserver.sendBlocked('rejected');
          if (current()) handleAccountIssue(e);
          return;
        }
        releasePage(targetId, requestId);
        delete owner.delivery;
        throw e;
      }
      // The connector broadcasts the user event with the chat summary before
      // acknowledging the POST. Only fetch a list if the stream fell behind.
      const active = unconfirmed(owner);
      if (chatId === targetId && active?.firstScope) rememberChat(targetId);
      if (active?.requestId === requestId) delete active.firstScope;
      else if (history.has(targetId)) return;
      try { await refreshHistory(); }
      catch { if (connected && !syncRun) synchronizeEvents(); }
    } catch (e: any) {
      if (panelObserver) panelObserver.sendBlocked(selectionFailed ? 'selection' : e?.status ? 'rejected' : 'unknown');
      if (current() && handleAccountIssue(e)) return;
      if (!ownsDraft() || owner.sending !== snapshotId) return;
      if (e?.historyOnly) owner.historyOnly = true;
      fail(e, owner, selectionFailed ? { selectionFailed } : { requestId: unconfirmed(owner)?.requestId });
      if (chatId === targetId && connected && !syncRun) synchronizeEvents();
    } finally {
      if (capturing !== undefined) releasePage(capturing, snapshotId);
      if (owner.sending === snapshotId) delete owner.sending;
    }
  }

  async function addFiles(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const target = draft;
    if (!target || target.addingFiles || target.sending) return;
    const files = Array.from(input.files || []);
    input.value = '';
    const previousCount = target.attachments.length;
    target.addingFiles = true;
    dismissError();
    try {
      for (const file of files) {
        if (target.attachments.length >= 8) throw Error('一条消息最多添加 8 个附件。请先移除一个。');
        if (!file.size) throw Error(`「${file.name}」是空文件，请选择其他文件。`);
        if (file.size > MAX_ASSET_BYTES) throw Error(`「${file.name}」超过 8 MB，请换个小一点的文件。`);
        if (file.size > remainingInputBytes(target.attachments)) throw Error('本轮附件总量超过 16 MB。请减少附件后重试。');
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(Error(`无法读取「${file.name}」。请重新选择文件。`));
          reader.readAsDataURL(file);
        });
        target.attachments = [...target.attachments, { id: makeId(), name: file.name, mimeType: file.type || 'application/octet-stream', bytes: file.size, data }];
      }
    } catch (e) {
      fail(e, target);
    } finally { delete target.addingFiles; }
    if (target.attachments.length > previousCount) {
      await tick();
      if (draft === target && draftAttachments) draftAttachments.scrollTop = draftAttachments.scrollHeight;
    }
  }

  async function cancel() {
    const targetId = chatId, requestId = activeRequestId, owner = draft;
    if (!synchronized || !requestId || !owner || owner.stopping === requestId) return;
    owner.stopping = requestId;
    try { await api(`/chats/${targetId}/cancel`, { requestId }); }
    catch (e) {
      if (draft === owner && activeRequestId === requestId) fail(e);
    } finally {
      if (owner.stopping === requestId) delete owner.stopping;
    }
  }

  async function permission(id: string, optionId: string) {
    const targetId = chatId, owner = draft, requestId = activeRequestId;
    if (!synchronized || !owner || owner.permission) return;
    owner.permission = id;
    try { await api(`/chats/${targetId}/permission`, { id, optionId }); }
    catch (e) {
      if (owner.permission !== id) return;
      delete owner.permission;
      if (draft === owner && requestId === activeRequestId) fail(e);
    }
  }

  async function answerQuestion(id: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, string>) {
    await api('/chats/' + chatId + '/answer', { id, action, content });
  }

  function rememberChat(id: string) {
    recent = '';
    sendNative({ type:'save-recent', chatId:id });
  }

  function useModel(value?: string, depth?: string) {
    const list = capabilities?.models || [];
    const next = list.find((m: any) => m.id === value) ||
      list.find((m: any) => m.id === capabilities?.preferred?.model) || list[0];
    model = next?.id || '';
    const levels = next?.efforts || [];
    const fallback = agent === 'doubao' && levels.includes('medium') ? 'medium' : next?.default_effort;
    effort = levels.includes(depth) ? depth : levels.includes(fallback) ? fallback : levels[0] || '';
  }

  function homeModel() {
    if (session.scope && (chatId || hasInput(draft))) {
      agent = session.scope === codex?.accountScope ? 'codex' : 'doubao';
    } else {
      agent = !doubao || (preferred?.agent === 'codex' && codex) ? 'codex' : 'doubao';
      session.scope = accountScope;
    }
    if (preferred?.agent === agent) useModel(preferred.model);
    else useModel(undefined, capabilities?.preferred?.effort);
  }

  function changeModel(value: string, connection: string) {
    if (sending || chatId && agent !== connection) return;
    const previous = agent;
    agent = connection;
    session.scope = accountScope;
    useModel(value, previous === agent ? effort : undefined);
    recent = '';
    preferred = { agent, model };
    sendNative({ type:'save-model', ...preferred });
  }

  $effect(() => {
    if (connected && capabilities && (!selectedModel || selectedModel.efforts?.length && !selectedModel.efforts.includes(effort))) {
      useModel(model);
    }
  });

  function togglePopover(next: Popover) {
    preview = null;
    popover = popover === next ? null : next;
    if (popover === 'selection' && !selectionOverflow) void loadSelection();
    if (popover === 'skills') {
      promptInput?.resetSlash();
      query = '';
      tick().then(() => searchInput?.focus());
    }
  }

  async function loadSelection() {
    const previous = selection;
    try {
      const details = await snapshot();
      if (selection === previous && popover === 'selection') selection = details;
    } catch (e) { if (popover === 'selection') fail(e); }
  }

  function closePopover() {
    const trigger = popover === 'run' ? runButton : popover === 'skills' ? promptInput : selectionButton;
    popover = null;
    trigger?.focus();
  }

  function windowKeydown(e: KeyboardEvent) {
    if (gate && view !== 'settings' || minimized || e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    if (drawer) { closeDrawer(); e.preventDefault(); }
    else if (popover) {
      closePopover();
      e.preventDefault();
    } else if (view !== 'chat' && draft) {
      void showView('chat');
      e.preventDefault();
    }
  }

  function native(m: any) {
    if (m.type === 'init') {
      selection = m.selection;
      preferred = m.model;
      recent = m.recent || '';
      const names = Array.isArray(m.favorites) ? m.favorites : [];
      const pending = bindLegacyFavorites(names, m.config.token && m.config.chatId);
      if (pending !== names) saveFavorites(pending, true);
      else favorites = names;
      const { protocol, pagedReads = 0, canvasChecks = 0, receiptLookup = 0 } = m;
      executor = { protocol, pagedReads, canvasChecks, receiptLookup };
      void monitor.start(m.config);
      return;
    }
    if (m.type === 'selection') {
      selection = m.selection;
      if (!selectionCount && popover === 'selection') popover = null;
      else if (popover === 'selection') void loadSelection();
    }
    if (m.type === 'panel-state' && typeof m.minimized === 'boolean') {
      if (m.error) fail(m.error);
      void applyPanelState(m.minimized);
    }
    if (m.type === 'canvas_receipt_result') {
      if (!receiptLookup || m.lookupId !== receiptLookup) return;
      receiptLookup = undefined;
    } else if (!['canvas_result', 'canvas_export_chunk', 'request_revoked'].includes(m.type)) {
      if (m.type === 'error' && m.error && !masked) fail(m.error);
      return;
    }
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m));
  }

  function wakePanel() {
    if (document.visibilityState !== 'hidden') void monitor.check(true);
  }

  onMount(host.mount);
  onDestroy(() => {
    monitor.dispose();
    closeSocket(true);
  });

  $effect(() => {
    const sky = setupCanvas || welcomeCanvas;
    if (!sky) return;
    const motion = createMotion(panel, sky, miniCanvas);
    $effect(() => {
      const shown = view === 'chat' && (gate || welcome);
      motion.update({
        welcome: shown, home: shown && !drawer && !popover && !minimized,
        mini: minimized, status: miniState, skill: skills.find(item => item.key === preview) || selectedSkill || null,
      });
    });
    return () => motion.destroy();
  });

  function previewSkill() {
    const button = panel.querySelector<HTMLElement>('[data-welcome-skill]:hover')
      || panel.querySelector<HTMLElement>('[data-welcome-skill]:focus-visible');
    preview = button?.dataset.welcomeSkill || null;
  }

  function slash(value: string | null) {
    preview = null;
    if (value !== null) { query = value; popover = 'skills'; }
    else if (popover === 'skills') popover = null;
  }

  async function expand() {
    if (popover !== 'skills') { query = ''; promptInput?.resetSlash(); }
    await showView('skills');
  }

  async function choose(item: any) {
    const target = inputDraft;
    if (!target || sending) return;
    await showView('chat', false);
    if (inputDraft === target && !sending) promptInput?.insert(item);
  }

  function skillLayout(list: HTMLElement) {
    const top = list.getBoundingClientRect().top;
    const layout = new Map<string, {item:HTMLElement, y:number}>();
    for (const item of list.querySelectorAll<HTMLElement>('.vd-skill-row, .vd-group-heading, .vd-empty')) {
      const name = item.querySelector<HTMLElement>('[data-like]')?.dataset.like;
      const group = item.closest<HTMLElement>('[data-group]')?.dataset.group;
      layout.set(name || group + ':' + item.className, {item, y:item.getBoundingClientRect().top - top});
    }
    return layout;
  }

  function saveFavorites(names: string[], migrating = false) {
    favorites = names;
    sendNative({type:'save-favorites', names:[...names], migrating});
  }

  async function favorite(e: MouseEvent) {
    const button = e.currentTarget as HTMLButtonElement;
    const key = button.dataset.like!;
    const item = skills.find(s => s.key === key);
    if (!item || !accountScope) return;
    const list = button.closest<HTMLElement>('#popover-list, #page-list');
    const before = list && !matchMedia('(prefers-reduced-motion: reduce)').matches ? skillLayout(list) : null;
    const adding = !favoriteKeys.has(key);
    saveFavorites(toggleSkillFavorite(item, favorites, accountScope));
    await tick();
    const heart = list ? list.querySelector<HTMLButtonElement>('[data-like="' + CSS.escape(key) + '"]') : button;
    heart?.classList.toggle('is-burst', adding);
    if (e.detail === 0) (heart || list?.querySelector<HTMLElement>('[data-group] .vd-group-heading') || searchInput)?.focus();
    if (!list || !before) return;
    const timing = {delay:70, duration:420, fill:'backwards' as const, easing:getComputedStyle(list).getPropertyValue('--ease-soft').trim()};
    for (const [layoutKey,{item,y}] of skillLayout(list)) {
      const start = before.get(layoutKey)?.y;
      if (start === undefined) item.animate([{opacity:0},{opacity:1}],timing);
      else if (Math.abs(start-y) > .5) {
        if (layoutKey === key) item.classList.add('is-relocating');
        item.animate([{transform:'translateY(' + (start-y) + 'px)'},{transform:'none'}],timing);
      }
    }
  }

  function toast(text: string) { notice = { text }; }
  function dismiss() { notice = undefined; }
  $effect(() => {
    if (!notice) return;
    const timer = setTimeout(dismiss,2200);
    return () => clearTimeout(timer);
  });

  function closeDrawer() {
    drawer = false;
    historyButton?.focus();
  }

  // Keep the closing frame and scroll position without sorting a hidden list on updates.
  const orderedHistory = $derived(drawer ? recentChats(history) : untrack(() => recentChats(history)));
  const historyGroups = $derived.by(() => {
    const today = new Date().setHours(0,0,0,0);
    const sorted = orderedHistory.filter(c => c.seq || c.renamed || c.title !== '新对话' || hasInput(sessions[c.id]?.draft));
    const other = sorted.filter(c => !isActiveTaskState(c.state));
    const local = chatId ? [sessions[''], ...unsent] : unsent;
    const row = (item: Session, reserved = '') => ({
      local: item, reserved, title: item.draft.prompt.trim().slice(0, 36) || item.draft.skill ||
        item.draft.attachments[0]?.name || unconfirmed(item.draft)?.prompt?.slice(0, 36) || '新对话',
    });
    const drafts = local.filter(item => hasInput(item.draft) && hasAccount(item.scope)).map(item => row(item));
    for (const id of Object.keys(sessions)) {
      if (id !== chatId && pendingFirst(id)) drafts.push(row(sessions[id], id));
    }
    return [
      {label:'', items:drafts},
      {label:'进行中', items:sorted.filter(c => isActiveTaskState(c.state))
        .sort((a,b) => Number(b.state.startsWith('waiting_')) - Number(a.state.startsWith('waiting_')))},
      {label:'今天', items:other.filter(c => c.updatedAt >= today)},
      {label:'更早', items:other.filter(c => c.updatedAt < today)}
    ].filter(g => g.items.length);
  });

  function historyTime(time: number) {
    const date = new Date(time);
    const pad = (value: number) => String(value).padStart(2,'0');
    const today = new Date().setHours(0,0,0,0);
    if (time >= today) return pad(date.getHours()) + ':' + pad(date.getMinutes());
    if (time >= today - 86400000) return '昨天';
    return pad(date.getMonth() + 1) + '-' + pad(date.getDate());
  }

  async function editTitle(id: string) {
    renaming = id;
    await tick();
    renameInput?.select();
  }

  async function rename(id: string, title: string) {
    if (id !== renaming) return;
    renaming = '';
    title = title.trim();
    const row = history.get(id);
    if (!row || !title || row.title === title) return;
    const pairing = token;
    try {
      const result = await api('/chats/' + id + '/rename',{title});
      const current = history.get(id);
      if (current && pairing === token) history.set(id, { ...current, title: result.title, renamed: true });
    } catch (e: any) {
      if (pairing !== token) return;
      fail(e);
    }
  }
</script>

{#snippet refresh(id: string, label: string)}
  <MiniButton icon="refresh" id={id+'-refresh-btn'} data-refresh={label} aria-label={'刷新'+label}
    aria-busy={refreshBusy || undefined} disabled={refreshBusy || !connected}
    onclick={() => refreshFrom(label)}>刷新</MiniButton>
{/snippet}

{#snippet skillSearch(id: string)}
  <input {id} type="text" class="vd-search-input" aria-label="搜索技能" placeholder="搜索技能名称、作者、简介或 /命令…"
    bind:this={searchInput} bind:value={query} onkeydown={e => picker?.keydown(e)} />
{/snippet}

{#snippet titleInput(id: string, title: string, top = false)}
  <input type="text" id={top ? 'conv-rename-input' : undefined} class={top ? 'vd-conv-rename-input' : 'vd-drawer-rename-input'}
    bind:this={renameInput} value={title} maxlength="40" aria-label="重命名对话"
    onblur={e => rename(id,e.currentTarget.value)}
    onkeydown={e => {
      if (e.isComposing) return;
      if (e.key === 'Escape') { e.preventDefault(); renaming=''; }
      if (e.key === 'Enter') { e.preventDefault(); void rename(id,e.currentTarget.value); }
    }} />
{/snippet}

<svelte:head><title>{pluginName}</title></svelte:head>
<svelte:window onfocus={wakePanel} onkeydown={windowKeydown} oninput={dismiss}
  onpointerdown={(e) => { if (popover && !footer?.contains(e.target as Node)) popover = null; }} />
<svelte:document onvisibilitychange={wakePanel} />

<main id="vd-frame" class="vd-frame vd-theme-dark" class:is-minimized={minimized} class:is-busy={processing}
  bind:this={panel} style:--mini-tone={mini.color} tabindex="-1">
  <button id="restore-btn" type="button" bind:this={restoreButton} disabled={resizingPanel} onclick={togglePanel}
    aria-label={'展开设计同桌，' + miniLabel} data-mode={mini.mode}>
    <span class="vd-status-dot" class:is-waiting={mini.mode.startsWith('waiting')} aria-hidden="true"></span>
    <span id="mini-label" aria-live="polite">{miniLabel}</span>
    <canvas id="mini-art" width="228" height="114" bind:this={miniCanvas} aria-hidden="true"></canvas>
    {@html icon('restore')}
  </button>
  <button id="history-drawer-btn" type="button" class="vd-conv-select" class:is-active={drawer} class:vd-hidden={brand}
    title={drawer ? '收起历史对话' : '打开历史对话'} aria-label={drawer ? '收起历史对话' : waitingElsewhere.length ? '历史对话，' + waitingElsewhere.length + ' 个等你处理' : '打开历史对话'} aria-expanded={drawer}
    disabled={!connected} aria-controls="history-drawer" bind:this={historyButton} onclick={() => { drawer = !drawer; if (drawer) void refreshHistory().catch(fail);  preview=null; popover=null; }}>
    {@html icon('history')}
    {#if waitingElsewhere.length && !drawer}
      <span class="vd-history-alert" title="有对话等你处理">{waitingElsewhere.length}</span>
    {/if}
  </button>
  <div class="vd-masthead" inert={drawer}>
    <div class="vd-brand"><span class="vd-logo">{@html mark()}</span><strong>Vizzie Deskmate</strong><span class="vd-brand-cn">设计同桌</span></div>
    <div id="conv-bar" class="vd-conv-bar" class:vd-hidden={brand}>
      <div class="vd-conv-left">
        {#if renaming && renaming === chatId && !drawer}
          {@render titleInput(chatId,chatTitle,true)}
        {:else}
          <button type="button" id="conv-title" class="vd-conv-title" title={welcome ? chatTitle : chatTitle + ' · 双击重命名对话'} ondblclick={() => !welcome && editTitle(chatId)}>{chatTitle}</button>
        {/if}
      </div>
      <IconButton id="btn-new-chat" class="vd-new-chat" label="新对话" icon="new"
        disabled={!!openingChat || sending} onclick={newChat} />
    </div>
    <div class="vd-header-actions">
      <span class="vd-header-sep" aria-hidden="true"></span>
      <span id="conn-status" class="vd-conn">
        <span class="vd-status-dot" class:is-online={!pending} class:is-waiting={waiting} aria-hidden="true"></span>
        <span id="conn-label">{connectionLabel}</span>
      </span>
      <IconButton id="settings-btn" icon="settings" label="连接设置" active={view === 'settings'}
        aria-pressed={view === 'settings'} onclick={() => showView(view === 'settings' ? 'chat' : 'settings')} />
      <IconButton id="minimize-btn" icon="minimize" label="收起" bind:element={minimizeButton}
        disabled={resizingPanel} onclick={togglePanel} />
    </div>
  </div>
  {#if error && !masked && !gate}
    <div class="vd-notice" role="alert">
      <span>{error.message}</span>
      {#if view==='chat' && error.target}
        <MiniButton emphasis disabled={!canSend} onclick={()=>submit(error?.target)}>在当前页发送</MiniButton>
      {/if}
      {#if view==='chat' && selectionCount && !draft?.detached && capabilities?.detachedSelection && error.selectionFailed}
        <MiniButton emphasis onclick={toggleSelection}>仅提问</MiniButton>
      {/if}
      <IconButton small icon="close" label="关闭提示" onclick={dismissError} />
    </div>
  {/if}
  {#if gate && view !== 'settings'}
    <DoubaoSetup {service} {monitor} bind:canvas={setupCanvas} />
  {:else if view !== 'settings'}
    <div id="view-chat" class="vd-body" class:vd-hidden={view !== 'chat'} inert={drawer}>
    <div id="messages-area" class="vd-messages vd-scroll" role="log" aria-label="对话" bind:this={messagesElement} onscroll={trackScroll}>
      <DoubaoWelcome visible={welcome || masked} bind:canvas={welcomeCanvas} {featured} selectedKey={draft?.skillKey || ''} {favoriteKeys} {favorite} {choose} preview={previewSkill} {expand}
        showSkills={hasSkills} suggest={(text: string) => promptInput?.suggest(text)} disabled={masked || !draft || sending} />
      {#if !welcome && !masked}
        <div class="vd-turns" use:watchMessages>
          {#if session.before}
            <div class="vd-earlier"><MiniButton disabled={!connected || loadingEarlier} onclick={earlier}>查看更早的消息</MiniButton></div>
          {/if}
          <DoubaoMessages {messages} answers={draft?.answers}
            {chatId} {token} {state} {executionOpen} {stopping} {synchronized}
          permission={draft?.permission ? undefined : permission} {answerQuestion} {openNode} {toast} {skills}
          {requestPlacement} fileKey={selection?.fileKey || ''} pageId={selection?.pageId || ''} {fileIndexReady} {fileIndexFailed} {retryFiles} />
        </div>
      {/if}
    </div>
    {#if action}
      <DoubaoRecovery {service} {monitor} {action} />
    {/if}
    {#if !masked && draft.historyOnly}
      <div class="vd-readonly">
        <span>此会话仅供查看。</span>
        <MiniButton emphasis icon="plus" onclick={newChat}>新建会话</MiniButton>
      </div>
    {:else}
    {#if popover}<button type="button" id="popover-scrim" class="vd-scrim" aria-label="关闭浮层" tabindex="-1" onclick={() => popover=null}></button>{/if}
    <div class="vd-footer" bind:this={footer}>
      <div class="vd-context-row">
        <button id="selection-btn" type="button" class="vd-layer-ref vd-frame-pill" class:is-active={popover==='selection'} title={draft?.detached ? '恢复附带选区' : selectionTitle}
          disabled={!inputDraft || sending || !selectionCount && !draft?.detached} aria-expanded={popover==='selection'} bind:this={selectionButton}
          onclick={() => draft?.detached ? toggleSelection() : togglePopover('selection')}>
          {#if draft?.detached}
            仅提问 {@html icon('close', 12)}
          {:else}
            {@html icon('layer')}
            <span class="vd-frame-pill-text">{selection?.nodes?.[0]?.name || selectionTitle}{#if selectionCount > 1}{' '}<em>等 {selectionCount} 个图层</em>{/if}</span>
            {#if selectionCount}{@html icon('pill-chev')}{/if}
          {/if}
        </button>
        <span id="page-context" class="vd-page-label" title={pageTitle}>{@html icon('page')}<span class="vd-page-label-text">{pageTitle}</span></span>
      </div>
      {#if selectionOverflow || (failedDraft && !error && !sending)}
        <div class="vd-notice" role="alert">
          <span>{selectionOverflow ? '最多附带 ' + MAX_SELECTION + ' 个图层，请缩小选区。' :
            failedDraft?.notices[0] || '消息未发送'}</span>
          {#if selectionOverflow && capabilities?.detachedSelection}
            <MiniButton emphasis onclick={toggleSelection}>仅提问</MiniButton>
          {/if}
        </div>
      {/if}
      {#if skillInvalid && inputDraft}
        <div class="vd-notice" role="status">
          <span>已选技能「{skill}」当前不可用，请重新选择或移除，已输入内容已保留。</span>
          <MiniButton emphasis onclick={() => { if (draft) { draft.skill = ''; delete draft.skillKey; delete draft.skillOffset; } }}>移除技能</MiniButton>
        </div>
      {/if}
      <div class="vd-composer">
        <DoubaoEditor bind:this={promptInput} {hasSkills} draft={inputDraft} selected={selectedSkill} {submit} {slash} {picker} disabled={!inputDraft || sending} />
        {#if inputDraft?.attachments.length}
          <div id="draft-attachments" class="vd-draft-attachments vd-scroll" aria-label="待发送附件" bind:this={draftAttachments}>
            {#each inputDraft.attachments as file (file.id)}
              {@const kind = file.name.split('.').pop()?.slice(0,5).toUpperCase() || 'FILE'}
              <button type="button" class="vd-draft-chip is-new" disabled={sending} title={'移除 '+file.name} aria-label={'移除 '+file.name}
                onclick={() => draft.attachments = draft.attachments.filter(f => f.id !== file.id)}>
                <span class="vd-draft-chip-kind" data-kind={kind}>{kind}</span><span class="vd-draft-chip-name">{file.name}</span>
                <span class="vd-draft-chip-size">{formatBytes(file.bytes)}</span><span class="vd-draft-chip-x">{@html icon('close')}</span>
              </button>
            {/each}
          </div>
        {/if}
        <div class="vd-composer-tools">
          <input hidden type="file" multiple bind:this={attachmentInput} onchange={addFiles} />
          <IconButton id="attach-btn" label="添加附件" icon="attach" disabled={!inputDraft || addingFiles || sending || masked}
            onclick={() => { popover=null; attachmentInput?.click(); }} />
          {#if hasSkills}
            <button id="composer-skill-btn" type="button" title="选择技能 (/)" class="vd-skill-trigger"
              class:is-active={popover==='skills'} disabled={!inputDraft || sending || draft?.historyOnly} onclick={() => togglePopover('skills')}>
              {@html icon('skill')}<span>技能</span><span class="vd-kbd-hint">/</span>
            </button>
          {/if}
          {#if !masked && capabilities}
          <button id="run-settings-btn" type="button" class="vd-model-btn"
            title={permissionLabel ? modelTitle + ' · 本对话工具权限：' + permissionLabel : modelTitle}
            aria-label={permissionLabel ? '运行设置，本对话' + permissionLabel : '运行设置'}
            class:is-active={popover==='run'} aria-expanded={popover==='run'} bind:this={runButton} onclick={() => togglePopover('run')}>
            <span class="vd-model-orb" aria-hidden="true"></span>
            <span id="run-model-label" class="vd-model-label">{modelTitle}</span>{@html icon('model-chev')}
          </button>
          {/if}
          {#if !masked && busy}
            <button id="stop-btn" type="button" class="vd-stop-btn" title="停止任务" disabled={!activeRequestId || stopping || state==='cancelling' || !synchronized} onclick={cancel}>
              <span class="vd-stop-ring" aria-hidden="true"></span>{@html icon('stop')}<span class="sr-only">停止</span>
            </button>
          {:else}
            <button id="send-btn" type="button" class="vd-send-btn" title="按 Enter 发送" disabled={!canSend} onclick={() => submit()}>
              <span class="sr-only">发送</span>{@html icon('send')}
            </button>
          {/if}
        </div>
      </div>
      {#if popover === 'skills'}
        <div id="skill-popover" class="vd-popover">
          <div class="vd-popover-head">
            <div class="vd-popover-title-row">
              <strong>{@html icon('skill')}选择技能</strong>
              <div class="vd-header-actions">
                {@render refresh('popover','技能列表')}
                <MiniButton id="popover-expand-btn" icon="expand" title="展开为全高技能列表"  onclick={expand}>展开</MiniButton>
                <IconButton small icon="close" id="popover-close-btn"  label="关闭技能列表" onclick={() => { popover=null; promptInput?.focus(); }} />
              </div>
            </div>
            {@render skillSearch('popover-search')}
          </div>
          <DoubaoSkillList bind:this={picker} {skills} selectedKey={draft?.skillKey || ''} {favoriteKeys} {favorite} {choose} {query} compact bind:expanded={skillGroups} />
        </div>
      {:else if popover === 'run'}
        <DoubaoRun {models} selected={selectedModel} {changeModel} bind:effort {effortLabels}
          permissions={capabilities?.permissionOptions} {permissionModes} {permissionMode} {changePermissionMode} {refresh} close={() => { popover=null; promptInput?.focus(); }} />
      {:else if popover === 'selection'}
        <div id="selection-popover" class="vd-popover">
          <div class="vd-popover-head">
            <div class="vd-popover-title-row">
              <strong>当前选区 <span style="font:500 10px/1 var(--font-mono);color:var(--vd-faint)">{selectionCount} 个图层</span></strong>
              {#if capabilities?.detachedSelection}
                <MiniButton onclick={toggleSelection}>不带选区提问</MiniButton>
              {/if}
              <IconButton small icon="close" id="selection-close-btn" label="关闭当前选区" onclick={closePopover} />
            </div>
          </div>
          <div id="selection-list" class="vd-resource-list">
            {#each selection?.nodes || [] as layer}
              <div class="vd-resource-row vd-selection-item">
                <span class="vd-thumb">{#if layer.previewDataUrl}<img src={layer.previewDataUrl} alt="" />{:else}{@html icon('layer')}{/if}</span>
                <span class="vd-resource-name" title={layer.name}>{layer.name}</span>
                <small>{layerLabels[layer.type] || layer.type}{#if layer.width != null && layer.height != null} · {Math.round(layer.width)} × {Math.round(layer.height)}{/if}</small>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </div>
    {/if}
  </div>
  {/if}

  {#if view === 'skills' && !gate && !masked}
    <div id="view-skills" class="vd-skills-page">
      <div class="vd-skills-head">
        <div class="vd-page-heading">
          <div style="display:flex;align-items:baseline;gap:9px">
            <h2 tabindex="-1" bind:this={viewHeading}>全部技能</h2>
            <span id="skills-count-badge" class="vd-count-badge">{skills.length} 个可用</span>
          </div>
          <div class="vd-header-actions">
            {@render refresh('page','技能列表')}
            <IconButton icon="close" id="page-close-btn"  title="返回对话" label="返回对话" onclick={() => showView('chat')} />
          </div>
        </div>
        {@render skillSearch('page-search')}
      </div>
      <DoubaoSkillList {skills} selectedKey={draft?.skillKey || ''} {favoriteKeys} {favorite} {choose} {query} bind:expanded={skillGroups} />
    </div>
  {:else if view === 'settings'}
    <section id="view-settings" class="vd-settings-page" aria-labelledby="settings-title">
      <div class="vd-page-heading vd-settings-head">
        <h2 id="settings-title" tabindex="-1" bind:this={viewHeading}>连接设置</h2>
        <div class="vd-header-actions">
            <IconButton icon="close" id="settings-close-btn"  title="返回对话" label="返回对话" onclick={() => showView('chat')} />
        </div>
      </div>
      <div class="vd-settings-body vd-scroll">
        <DoubaoTopology {connected} {pending} {waiting} {service} doubao={!!doubao} codex={!!codex} label={connectionLabel} />
      </div>
    </section>
  {/if}

  {#key notice}
    <div id="vd-toast" class="vd-toast" class:vd-hidden={!notice} role="status" aria-atomic="true"><span>{notice?.text}</span></div>
  {/key}
  {#if !accountsHidden && !gate}
  {#if drawer}<button type="button" id="history-scrim" class="vd-drawer-scrim" aria-label="收起历史对话" tabindex="-1" onclick={closeDrawer}></button>{/if}
  <aside id="history-drawer" class="vd-history-drawer" aria-label="历史对话" aria-hidden={!drawer} inert={!drawer}
    class:is-open={drawer} class:is-entering={drawer}>
    <div class="vd-drawer-head"><strong>历史对话</strong></div>
    <div class="vd-drawer-new-wrap">
      <Button id="drawer-new-chat" size="drawer" full icon="plus" disabled={!!openingChat || sending} onclick={newChat}>新对话</Button>
    </div>
    <div id="history-list" class="vd-drawer-list vd-scroll">
      {#each historyGroups as group (group.label)}
        {#if group.label}<div class="vd-drawer-group-label">{group.label}</div>{/if}
        {#each group.items as chat (chat.local ?? chat.id)}
          <div class="vd-drawer-item" class:is-active={chat.id===chatId && !welcome}>
            {#if drawer && renaming===chat.id}
              {@render titleInput(chat.id,chat.title)}
            {:else}
              {@const title = chat.title}
              <button type="button" class="vd-drawer-item-main" data-chat-id={chat.id} disabled={!connected || !!openingChat} onclick={() => chat.local ? openHome(chat.local, chat.reserved) : selectChat(chat.id)}>
                <span class="vd-drawer-item-title" title={title}>{title}</span>
                {#if !chat.local}
                <span class="vd-drawer-item-meta">
                  {#if stateLabels[chat.state]}
                    {@const working = ['connecting','running','finishing','cancelling'].includes(chat.state)}
                    <span class={working ? 'vd-work-ring' : 'vd-status-dot'}
                      class:is-waiting={chat.state.startsWith('waiting_')} class:is-error={['failed','interrupted'].includes(chat.state)}
                      class:is-stopped={chat.state==='cancelled'} role="img" title={stateLabels[chat.state]} aria-label={stateLabels[chat.state]}>
                      {#if working}
                        <svg width="12.6" height="12.6" viewBox="0 0 28 28" aria-hidden="true">
                          <circle cx="14" cy="14" r="11" pathLength="100" />
                        </svg>
                      {/if}
                    </span>
                  {/if}
                  {#if chat.state?.startsWith('waiting_')}<span>{stateLabels[chat.state]}</span>{/if}
                  <span>{historyTime(chat.updatedAt)}</span>
                </span>
                {/if}
              </button>
              {#if !chat.local}
                <IconButton compact class="vd-drawer-rename" label="重命名对话" icon="pencil" onclick={() => editTitle(chat.id)} />
              {/if}
            {/if}
          </div>
        {/each}
      {:else}
        <div class="vd-empty">暂无历史对话</div>
      {/each}
    </div>
  </aside>
  {/if}
</main>
