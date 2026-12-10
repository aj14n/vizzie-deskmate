<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { makeId } from '../utils';
  import logoUrl from '../assets/vizzie-deskmate-icon.svg';
  import DoubaoExecution from './DoubaoExecution.svelte';
  import DoubaoReplyFile from './DoubaoReplyFile.svelte';
  import DoubaoNodeLink from './DoubaoNodeLink.svelte';
  import DoubaoImage from './DoubaoImage.svelte';
  import DoubaoText from './DoubaoText.svelte';
  import DoubaoWelcome from './DoubaoWelcome.svelte';
  import DoubaoInteractionCard from './DoubaoInteractionCard.svelte';
  import DoubaoQuestion from './DoubaoQuestion.svelte';
  import DoubaoUpdateInteractions from './DoubaoUpdateInteractions.svelte';
  import Icon from './Icon.svelte';
  import { doubaoReplies, doubaoToolLabel, latestTurnOutcome } from '../../bridge/doubao-reply.js';
  import { copyRepairInstruction, hasUpdateDestination, openUpdateDestination } from '../doubao-update-help.js';
  import { updateLinks } from '../doubao-update-links.js';
  import { updateFeedback, updateIssue } from './connector-update-feedback.js';
  import { downloadMigrationHelper } from '../doubao-migration.js';
  import { fetchCatalog, hasNewerRelease, parseConnectorCatalog, releaseFeed } from '../doubao-updates.js';
  import { readTeamConfig } from '../doubao-team-config.js';
  import { PLUGIN_ID } from '../doubao-plugin-config.js';

  type View = 'chat' | 'history' | 'settings';
  type Popover = 'selection' | 'run';
  type Connection = 'initial' | 'unpaired' | 'connecting' | 'online' | 'offline' | 'reconnecting' | 'incompatible';
  type Synchronization = 'syncing' | 'retrying' | 'synced';
  type EventStream = { events: any[]; pending: Map<number, any>; state: string; stateSeq: number };
  type ReadSnapshot = { events: any[]; state: string; seq: number };
  type SyncRun = { request?: AbortController; timer?: ReturnType<typeof setTimeout> };
  type Attachment = { id: string; name: string; mimeType: string; bytes: number; data: string };
  type Draft = { prompt: string; attachments: Attachment[]; permissionMode?: string };
  type TeamSkill = { name: string; displayName?: string; available: boolean; verified: boolean; packageHash?: string };

  const pluginName = 'Vizzie Deskmate Local 设计同桌';
  const base = 'http://localhost:4322';
  const teamConfig = readTeamConfig(document);
  const syncReadTimeout = 5000;
  const activeStates = ['connecting', 'running', 'waiting_permission', 'waiting_input', 'cancelling', 'finishing'];
  const stateLabels: Record<string, string> = {
    connecting: '正在准备', running: '处理中', waiting_permission: '等待授权', waiting_input: '等你回答',
    cancelling: '正在停止', finishing: '处理中', failed: '处理失败', interrupted: '连接中断',
    cancelled: '已停止', done: '已结束',
  };
  const replyLabels: Record<string, string> = {
    done: '已结束', cancelled: '已停止', not_sent: '消息未发送',
    missing_reply: '未收到最终回复', unknown: '本轮结果未知',
  };
  function canvasStatusLabel(canvas?: string | null) {
    return canvas === 'verified' || canvas === 'mixed' ? '画布已修改' : '';
  }
  function replyStatusLabel(outcome?: ReturnType<typeof latestTurnOutcome>) {
    return replyLabels[outcome?.reply ?? ''];
  }
  const livePermissionLabels: Record<string, string> = {
    allow_once: '本次允许', allow_always: '始终允许', reject_once: '本次拒绝', reject_always: '始终拒绝',
  };
  function permissionOptionLabel(option: { kind?: string; name?: string; optionId?: string }) {
    const fallback = livePermissionLabels[option.kind ?? option.optionId ?? ''];
    const name = option.name?.trim();
    if (!name) return fallback || option.optionId || '未知选项';
    if (/^(?:allow|reject|deny)(?: once| always)?$|^always (?:allow|reject|deny)$/i.test(name)) return fallback || name;
    return name;
  }
  const effortLabels: Record<string, string> = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };
  const permissionLabels: Record<string, string> = {
    ask_always: '每次询问', ask_risky: '由豆包按风险询问', always_allow: '自动允许，不询问',
  };
  const layerLabels: Record<string, string> = {
    FRAME: '画框', COMPONENT: '组件', COMPONENT_SET: '组件集', INSTANCE: '实例', GROUP: '编组',
    TEXT: '文字', RECTANGLE: '矩形', ELLIPSE: '椭圆', VECTOR: '矢量', SECTION: '分区',
    LINE: '直线', STAR: '星形', POLYGON: '多边形', BOOLEAN_OPERATION: '布尔图形', TEXT_PATH: '路径文字', SLICE: '切片',
  };

  let token = $state(''), tokenDraft = $state(''), chatId = $state('');
  let view = $state<View>('chat'), popover = $state<Popover | null>(null);
  let connection = $state<Connection>('initial'), error = $state('');
  let synchronization = $state<Synchronization>('syncing');
  let capabilities = $state<any>(null), chats = $state<any[]>([]), events = $state<any[]>([]);
  type ReplyFile = { id: string; name: string; bytes: number; reference: number };
  let fileIndex = $state<{ chatId: string; token: string; files: Record<string, ReplyFile[]> }>();
  let executionOpen = $state<Record<string, boolean>>({});
  let selection = $state<any>(null), state = $state('idle'), model = $state(''), effort = $state('medium'), skill = $state('');
  let savedPermissionMode = $state('ask_always');
  let drafts = $state<Record<string, Draft>>({});
  let refreshing = $state(false);
  let teamRefreshPending = false;
  let teamInstallPending = false;
  let checkingKnowledge = $state(false), knowledgeNotice = $state('');
  let knowledgeRevision = 0;
  const knowledge = $derived(team && capabilities?.teamUpdateProtocol === 1 ? capabilities.teamUpdate : null);
  const knowledgeUpdating = $derived(!!knowledge && ['downloading', 'waiting', 'activating', 'authenticating'].includes(knowledge.phase));
  const knowledgeAvailable = $derived(!!knowledge?.latestVersion && (!knowledge.installedVersion || hasNewerRelease(knowledge.installedVersion, knowledge.latestVersion)));
  const knowledgeAttention = $derived(knowledgeAvailable || knowledgeUpdating || knowledge?.phase === 'failed' || !!knowledge?.checkIssue);

  let teamReturnTimer: ReturnType<typeof setTimeout> | undefined;
  type Release = { version: string; url: string; sha256: string; commit: string; size: number };
  let releases = $state<{connector?: Release}>({});
  type UpdateStatus = { phase: 'idle' | 'preparing' | 'waiting' | 'installing' | 'done' | 'failed'; version?: string; error?: string; issue?: string;
    attemptId?: string; failureCount?: number; missingBytes?: number };
  type Recovery = { issue: 'doubao_login'; attemptId: string };
  type RecoveryScope = { pairing: string; version?: string; offline?: boolean; receiptError?: boolean; missingBytes?: number };
  let connectorUpdate = $state<UpdateStatus>({ phase: 'idle' });
  let updater = $state<'unknown' | 'available' | 'legacy'>('unknown');
  let submittingUpdate = $state(false), awaitingUpdateReceipt = $state(false), updateNotice = $state('');
  let migrationHint = $state(''), migrationTarget = $state(''), downloadingHelper = $state(false);
  let statusUnavailableSince = 0, recoveryNeeded = $state(false);
  let repairFor = $state.raw<RecoveryScope | undefined>(), copiedFor: RecoveryScope | undefined;
  let actionIssue = $state(''), copyMessage = $state(''), actionBusy = $state(false);
  let helperFailed = $state(false), reviewedCatalog = $state(false), connectorAhead = $state(false);
  const copiedUpdateHelp = '已复制，发给豆包工作 Agent 修复';
  let catalogMessage = $state(''), storageOpened = $state(false);
  let updateRead: Promise<boolean | undefined> | undefined, updateRevision = 0;
  let installed = $state({ connector: '' });
  let releaseError = $state(false), checkingReleases = $state(false);
  let checkedAt = 0, inventoryRevision = 0, readingInventory = 0;
  let awaitingService = false;
  let catalogRequest: AbortController | undefined;
  let catalogPairing: string | undefined;
  const updateInterval = 30 * 60 * 1000;
  const updateRetryInterval = 60 * 1000;
  const availableUpdate = $derived(releases.connector && hasNewerRelease(installed.connector, releases.connector.version)
    ? releases.connector : undefined);
  const updating = $derived(submittingUpdate || awaitingUpdateReceipt || ['preparing', 'waiting', 'installing'].includes(connectorUpdate.phase));
  const targetReached = $derived(!!connectorUpdate.version && (installed.connector === connectorUpdate.version || hasNewerRelease(connectorUpdate.version, installed.connector)));
  const verifyingUpdate = $derived(connectorUpdate.phase === 'done' && !connected && connection !== 'incompatible');
  const updateIncomplete = $derived(connectorUpdate.phase === 'done' && connected && !targetReached);
  const offlineWithoutCatalog = $derived(!!token && releaseError && (connection === 'offline' || connection === 'reconnecting'));
  const recoveryVersion = $derived(releases.connector?.version);
  const failure = $derived.by(() => {
    if (updating) return null;
    if (helperFailed || actionIssue || updateIncomplete) return { phase: 'failed', version: repairFor?.version || recoveryVersion, issue: actionIssue || 'local_problem', missingBytes: repairFor?.missingBytes };
    if (migrationTarget || updater === 'legacy' || connectorUpdate.phase !== 'failed') return null;
    if (reviewedCatalog && connectorUpdate.version !== releases.connector?.version) return null;
    return connectorUpdate;
  });
  const feedback = $derived(failure && updateFeedback(failure, hasUpdateDestination));
  const assistantFallback = $derived(token && recoveryVersion && !feedback &&
    (recoveryNeeded || !updating && connection === 'offline'));
  const hasUpdate = $derived(recoveryNeeded || !!feedback || updating || verifyingUpdate || updateIncomplete || connection === 'incompatible' || !!availableUpdate);
  let minimized = $state(false), resizingPanel = $state(false);
  let addingFiles = $state(false), sending = $state(false), openingChat = $state(''), creatingChat = $state(false);
  let sendingPermission = $state(''), stopping = $state(false), awayFromLatest = $state(false);
  let attachmentInput = $state<HTMLInputElement>();
  let promptInput = $state<HTMLTextAreaElement>();
  let messagesElement = $state<HTMLElement>();
  let footer = $state<HTMLElement>();
  let historyButton = $state<HTMLButtonElement>();
  let settingsButton = $state<HTMLButtonElement>();
  let minimizeButton = $state<HTMLButtonElement>();
  let restoreButton = $state<HTMLButtonElement>();
  let viewHeading = $state<HTMLElement>();
  let selectionButton = $state<HTMLButtonElement>();
  let runButton = $state<HTMLButtonElement>();
  let firstRunSelect = $state<HTMLSelectElement>();
  let composing = false;
  let socket: WebSocket | null = null, reconnect: ReturnType<typeof setTimeout> | null = null, disposed = false;
  let viewGeneration = 0, socketGeneration = 0, executorProtocol = 0;
  let executorReceiptLookup = 0, receiptLookup: { id: string; socket: WebSocket } | undefined;
  let syncRun: SyncRun | undefined, cachePairing: string | undefined;
  const eventCache = new Map<string, EventStream>();
  const nativeInitId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  let nativeSender: { source: MessageEventSource | null; origin: string } | undefined;
  const snapshots = new Map<string, { resolve: (s: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const sendNative = (message: any) => parent.postMessage({ pluginId: PLUGIN_ID, pluginMessage: message }, 'https://www.figma.com');

  const busy = $derived(activeStates.includes(state));
  const connected = $derived(connection === 'online');
  const synchronized = $derived(connected && synchronization === 'synced');
  const connecting = $derived(connection === 'connecting' || connection === 'initial');
  const connectionLabel = $derived(connection === 'incompatible' ? '版本不兼容' : connected
    ? synchronization === 'synced' ? '本地已连接' : '正在同步'
    : connection === 'reconnecting' ? '正在重连' : connecting ? '正在连接' : connection === 'unpaired' ? '未配对' : '未连接');
  const selectedModel = $derived(capabilities?.models?.find((m: any) => m.id === model));
  const team = $derived(connected && teamConfig && capabilities?.teamSkillProtocol === 1 ? capabilities.team : undefined);
  const teamStatusMessage = $derived(teamGuidance(team));
  const skills = $derived(teamSkills(team));
  const selectedSkill = $derived(skills.find(s => s.name === skill && skillReady(s, team.status)));
  const teamVersion = $derived(team?.packages?.length === 1 ? team.packages[0].version : undefined);
  const selectionCount = $derived(selection?.total ?? selection?.nodes?.length ?? 0);
  const selectionTitle = $derived(selectionCount === 1 ? selection.nodes[0]?.name || '1 个图层' : selectionCount ? `${selectionCount} 个图层` : '未选中图层');
  const selectionOverflow = $derived(selectionCount > 12);
  const chatTitle = $derived(chats.find(c => c.id === chatId)?.title || '新对话');
  const draft = $derived(drafts[chatId]);
  const permissionMode = $derived(draft?.permissionMode ?? savedPermissionMode);
  const canSend = $derived(synchronized && !busy && !sending && !addingFiles && !openingChat && !selectionOverflow && (!skill || !!selectedSkill) && !!draft?.prompt.trim());

  function teamSkills(team: any): TeamSkill[] {
    return ['ready', 'partial', 'unavailable', 'version_mismatch'].includes(team?.status) && team.packages?.length === 1
      ? team.packages[0].skills || []
      : [];
  }

  function skillReady(s: TeamSkill, packageStatus?: string) {
    return (packageStatus === 'ready' || packageStatus === 'partial') && s.available && s.verified;
  }

  function hasUnloadedTeamSkills(next: any) {
    return !!teamConfig && next.teamSkillProtocol === 1 && teamSkills(next.team).some(skill => !skill.available);
  }

  function teamGuidance(team: any) {
    switch (team?.status) {
      case 'ambiguous': return '请在豆包工作的插件管理中只保留一个团队插件版本，再点「刷新」。';
      case 'incompatible': return '请在豆包工作中更新团队插件，再点「刷新」。';
      case 'version_mismatch': return '请在豆包工作中更新团队插件并新建对话，再点「刷新」。';
      case 'unavailable': return team.issue === 'account_unavailable'
        ? '暂时无法确认豆包账号。请确认已登录豆包工作，再点「刷新」。'
        : '请在豆包工作中启用团队插件并新建对话，再点「刷新」。';
      default: return '';
    }
  }

  const messages = $derived(doubaoReplies(events, state,
    fileIndex?.chatId === chatId && fileIndex.token === token ? fileIndex.files : {}));
  const latestOutcome = $derived(messages.findLast(turn => turn.headers.some(message => message.role === 'user'))?.outcome);
  const collapsedOutcome = $derived(busy ? undefined : latestOutcome);
  const collapsedStatus = $derived([
    replyStatusLabel(collapsedOutcome) || (synchronized ? stateLabels[state] || connectionLabel : connectionLabel),
    canvasStatusLabel(collapsedOutcome?.canvas),
  ].filter(Boolean));
  const collapsedDescription = $derived([
    ...collapsedStatus,
    collapsedOutcome?.reply && !synchronized ? connectionLabel : '',
  ].filter(Boolean).join('，'));
  const interactionTurnActive = $derived(['running', 'waiting_permission', 'waiting_input'].includes(state));
  const needsAttention = $derived(state === 'waiting_input' || state === 'waiting_permission');
  const filesThrough = $derived(messages.some((turn: any) => turn.fileReferences.length)
    ? messages.findLast((turn: any) => turn.done)?.requestId : undefined);

  $effect(() => {
    const id = chatId, pairing = token;
    if (!id || !pairing || !connected || !filesThrough || view !== 'chat') return;
    const abort = new AbortController();
    void fetch(`${base}/chats/${id}/files`, {
      headers: { Authorization: 'Bearer ' + pairing }, signal: abort.signal,
    }).then(async response => {
      const files = response.ok ? await response.json() : {};
      if (!abort.signal.aborted) fileIndex = { chatId: id, token: pairing, files };
    }).catch(() => {});
    return () => abort.abort();
  });

  function openNode(fileKey: string, nodeId: string) {
    error = '';
    sendNative({ type: 'open-node', fileKey, nodeId });
  }

  function togglePanel() {
    if (resizingPanel) return;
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
      refreshTeamOnReturn();
      await tick();
      if (follow) await scrollToLatest();
      minimizeButton?.focus();
    }
  }

  async function api(route: string, body?: any, signal?: AbortSignal, scoped = false) {
    let response: Response;
    const connectionError = route.endsWith('/turn')
      ? '连接中断。重连后请先查看对话，避免重复发送。'
      : '连不上本机连接器。请检查它是否在运行，再重新连接。';
    try {
      response = await fetch(base + route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': 'application/json',
          ...(scoped && token && teamConfig ? { 'X-Vizzie-Skill-Package': teamConfig.skillPackage } : {}),
        },
        signal,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw Object.assign(Error(connectionError), { network: true });
    }
    if (response.status === 401) throw Object.assign(Error('配对码无效。请在连接设置中填写安装助手提供的配对码。'), { status: 401 });
    let result;
    try {
      result = await response.json();
    } catch {
      throw Object.assign(Error(route.endsWith('/turn')
        ? '没有收到发送结果。请先查看对话，避免重复发送。' : '无法读取连接程序的回复，请重新连接。'), { status: response.status });
    }
    if (!response.ok) throw Object.assign(Error(result?.error || '操作未完成，请查看连接状态。'), { status: response.status, issue: result?.issue, missingBytes: result?.missingBytes });
    return result;
  }

  async function readCapabilities(current: () => boolean, negotiate = false) {
    const scoped = !!teamConfig && !negotiate && connected && capabilities?.teamSkillProtocol === 1;
    const signal = AbortSignal.timeout(syncReadTimeout);
    const next = await api('/capabilities', undefined, signal, scoped);
    if (current() && !scoped && teamConfig && next.teamSkillProtocol === 1 && next.connected
        && next.canvas?.protocol === executorProtocol) {
      return api('/capabilities', undefined, signal, true);
    }
    return next;
  }

  function save() { sendNative({ type: 'save-config', token, chatId }); }
  function fail(e: unknown) { error = e instanceof Error ? e.message : String(e); }
  function blockChangedAccount(e: any) {
    if (e?.issue !== 'account_changed') return false;
    stopSynchronization();
    ++knowledgeRevision; checkingKnowledge = false; knowledgeNotice = '';
    ++socketGeneration;
    ++viewGeneration;
    if (reconnect !== null) clearTimeout(reconnect);
    reconnect = null;
    socket?.close();
    socket = null;
    eventCache.clear();
    chats = [];
    events = [];
    drafts = {};
    selection = null;
    fileIndex = undefined;
    executionOpen = {};
    chatId = '';
    openingChat = '';
    state = 'idle';
    skill = '';
    capabilities = null;
    connection = 'offline';
    synchronization = 'syncing';
    awaitingService = false;
    fail(e);
    void showView('settings', false);
    return true;
  }
  function historyWithEvents(chat: any, stream: EventStream, includeSameSeq = false) {
    const seq = stream.events.length, listedSeq = chat.seq ?? 0;
    const lastAt = stream.events.at(-1)?.at ?? 0;
    if (chat.seq == null && (lastAt < chat.updatedAt || lastAt === chat.updatedAt && !includeSameSeq && stream.state !== chat.state)) return chat;
    if (seq < listedSeq || seq === listedSeq && (!includeSameSeq || stream.state === chat.state)) return chat;
    const first = stream.events[0];
    return {
      ...chat, seq, state: stream.state,
      title: first?.kind === 'user' ? first.data.text.trim().slice(0, 36) : chat.title,
      updatedAt: stream.events.at(-1)?.at ?? chat.updatedAt,
      latestOutcome: latestTurnOutcome(stream.events, stream.state),
    };
  }

  function mergeHistory(rows: any[]) {
    const merged = new Map(chats.map(chat => [chat.id, chat]));
    for (const row of rows) {
      const previous = merged.get(row.id);
      if (previous && (row.seq != null && previous.seq != null
        ? row.seq < previous.seq
        : row.updatedAt < previous.updatedAt)) continue;
      const stream = eventCache.get(row.id);
      merged.set(row.id, stream ? historyWithEvents(row, stream) : row);
    }
    chats = [...merged.values()];
  }

  async function refreshHistory() {
    const generation = socketGeneration, pairing = token;
    const rows = await api('/chats', undefined, AbortSignal.timeout(syncReadTimeout));
    if (disposed || generation !== socketGeneration || pairing !== token) return;
    mergeHistory(rows);
    const current = rows.find((chat: any) => chat.id === chatId);
    if (socket && connected && !syncRun && current?.seq > (eventCache.get(chatId)?.events.length ?? 0)) {
      synchronizeEvents(socket);
    }
  }

  function eventState(event: any) {
    if (event.kind === 'user') return 'connecting';
    if (event.kind === 'started') return 'running';
    if (event.kind === 'permission') return 'waiting_permission';
    if (event.kind === 'question') return 'waiting_input';
    if (event.kind === 'finished' || event.kind === 'state') return event.data.state;
  }

  function rememberEvents(id: string, incoming: any[], snapshot?: ReadSnapshot) {
    let stream = eventCache.get(id);
    if (!stream) {
      stream = { events: [], pending: new Map(), state: 'idle', stateSeq: 0 };
      eventCache.set(id, stream);
    }
    for (const event of incoming) {
      if (Number.isSafeInteger(event?.seq) && event.seq > stream.events.length && !stream.pending.has(event.seq)) {
        stream.pending.set(event.seq, event);
      }
    }
    // Live events can arrive while a read is in flight. Only expose the gap-free prefix.
    const previousState = stream.state, added = [];
    for (let seq = stream.events.length + 1; stream.pending.has(seq); seq++) {
      const event = stream.pending.get(seq);
      stream.pending.delete(seq);
      added.push(event);
      const next = eventState(event);
      if (next !== undefined) { stream.state = next; stream.stateSeq = seq; }
    }
    if (added.length) stream.events = stream.events.concat(added);
    if (snapshot && snapshot.seq >= stream.stateSeq && snapshot.seq <= stream.events.length) {
      stream.state = snapshot.state;
      stream.stateSeq = snapshot.seq;
    }
    const index = chats.findIndex(chat => chat.id === id);
    if (index !== -1 && (added.length || previousState !== stream.state)) {
      chats[index] = historyWithEvents(chats[index], stream, true);
    }
    return stream;
  }

  function showEvents(stream: EventStream) {
    const newQuestion = state !== 'waiting_input' && stream.state === 'waiting_input';
    events = stream.events;
    state = stream.state;
    if (!minimized && (!awayFromLatest || newQuestion)) void scrollToLatest();
  }

  function trackScroll() {
    if (!minimized && messagesElement) {
      awayFromLatest = messagesElement.scrollHeight - messagesElement.scrollTop - messagesElement.clientHeight > 72;
    }
  }

  async function scrollToLatest() {
    await tick();
    if (!minimized && messagesElement) messagesElement.scrollTop = messagesElement.scrollHeight;
    trackScroll();
  }

  async function showView(next: View, focus = true) {
    const previous = view;
    view = next;
    if (next === 'settings' && previous !== next) {
      void checkReleases();
      if (connected) void syncInstalled();
      void readConnectorUpdate();
    }
    popover = null;
    await tick();
    if (view !== next) return;
    if (next === 'chat' && previous !== 'chat') void scrollToLatest();
    if (!focus) return;
    if (next !== 'chat') viewHeading?.focus();
    else if (previous === 'history') historyButton?.focus();
    else if (previous === 'settings') settingsButton?.focus();
  }

  async function openChat(id: string) {
    const generation = ++viewGeneration, endpoint = socketGeneration, pairing = token;
    const isCurrent = () => !disposed && generation === viewGeneration && endpoint === socketGeneration && pairing === token;
    stopSynchronization();
    openingChat = id;
    try {
      const chat = await api('/chats/' + id, undefined, AbortSignal.timeout(syncReadTimeout));
      if (!isCurrent()) return false;
      const stream = rememberEvents(id, chat.events, chat);
      for (const key of Object.keys(executionOpen)) {
        if (key.startsWith(id + '/') && key.endsWith('/done')) delete executionOpen[key];
      }
      chatId = id;
      registerChatView();
      drafts[id] ??= { prompt: '', attachments: [] };
      showEvents(stream);
      if (stream.pending.size || stream.events.length < Math.max(chat.seq ?? 0, chats.find(row => row.id === id)?.seq ?? 0)) {
        synchronization = 'syncing';
      }
      const availableModel = capabilities.models.find((item: any) => item.id === chat.model);
      if (availableModel) {
        changeModel(availableModel.id);
        if (availableModel.efforts.includes(chat.effort)) effort = chat.effort;
      } else {
        model = capabilities.preferred.model;
        effort = capabilities.preferred.effort;
      }
      savedPermissionMode = chat.permissionMode || 'ask_always';
      save();
      return true;
    } catch (e) {
      if (isCurrent()) throw e;
      return false;
    } finally {
      if (generation === viewGeneration) {
        openingChat = '';
        if (socket && connected && synchronization !== 'synced') synchronizeEvents(socket);
      }
    }
  }

  async function selectChat(id: string) {
    error = '';
    try {
      if (await openChat(id)) await showView('chat');
    } catch (e) { fail(e); }
  }

  async function createChat() {
    const generation = socketGeneration, pairing = token;
    const chat = await api('/chats', {});
    if (disposed || generation !== socketGeneration || pairing !== token) return false;
    mergeHistory([chat]);
    return openChat(chat.id);
  }

  async function newChat() {
    if (!synchronized || creatingChat) return;
    creatingChat = true;
    error = '';
    try {
      if (await createChat()) {
        await showView('chat', false);
        promptInput?.focus();
      }
    } catch (e) { fail(e); }
    finally { creatingChat = false; }
  }

  function receive(event: any, id: string) {
    const previousSeq = eventCache.get(id)?.events.length ?? 0;
    const stream = rememberEvents(id, [event]);
    if (id !== chatId) return;
    if (stream.events.length !== previousSeq) showEvents(stream);
    if (socket && connected && !syncRun && stream.pending.size) synchronizeEvents(socket);
  }

  function stopSynchronization() {
    const previous = syncRun;
    syncRun = undefined;
    previous?.request?.abort();
    if (previous?.timer !== undefined) clearTimeout(previous.timer);
  }

  function synchronizeEvents(ws: WebSocket) {
    stopSynchronization();
    const id = chatId, generation = viewGeneration, pairing = token;
    const run: SyncRun = {};
    syncRun = run;
    synchronization = 'syncing';
    let backoff = 500;
    const isCurrent = () => !disposed && syncRun === run && socket === ws && ws.readyState === WebSocket.OPEN
      && viewGeneration === generation && chatId === id && token === pairing;

    async function read() {
      if (!isCurrent()) return;
      const request = new AbortController();
      run.request = request;
      const timeout = setTimeout(() => request.abort(), syncReadTimeout);
      run.timer = timeout;
      const cursor = eventCache.get(id)?.events.length ?? 0;
      try {
        const [rows, replay] = await Promise.all([
          api('/chats', undefined, request.signal),
          id ? api(`/chats/${id}/events?after=${cursor}`, undefined, request.signal) : undefined,
        ]);
        if (!isCurrent()) return;
        if (request.signal.aborted || id && (!Array.isArray(replay?.events) || !Number.isSafeInteger(replay.seq)
          || replay.seq < cursor || typeof replay.state !== 'string')) throw Error('Incomplete event recovery');
        mergeHistory(rows);
        if (id) {
          const stream = rememberEvents(id, replay.events, replay);
          showEvents(stream);
          const listedSeq = chats.find(chat => chat.id === id)?.seq ?? 0;
          if (stream.pending.size || stream.events.length < Math.max(replay.seq, listedSeq)) {
            throw Error('Incomplete event recovery');
          }
        }
        synchronization = 'synced';
        syncRun = undefined;
      } catch {
        if (!isCurrent()) return;
        synchronization = 'retrying';
        run.timer = setTimeout(read, backoff);
        backoff = Math.min(backoff * 2, 8000);
      } finally {
        clearTimeout(timeout);
        request.abort();
        run.request = undefined;
      }
    }
    void read();
  }

  function connectEvents() {
    if (reconnect !== null) clearTimeout(reconnect);
    reconnect = null;
    stopSynchronization();
    const generation = ++socketGeneration;
    const pairing = token;
    receiptLookup = undefined;
    socket?.close();
    const ws = new WebSocket('ws://localhost:4322/events');
    socket = ws;
    const isCurrent = () => !disposed && ws === socket && generation === socketGeneration && pairing === token;
    ws.onopen = () => { if (isCurrent()) ws.send(JSON.stringify({ type: 'hello', token: pairing })); };
    ws.onmessage = async ({ data }) => {
      try {
        if (!isCurrent()) return;
        const message = JSON.parse(data);
        if (message.type === 'canvas_export_ack') { sendNative(message); return; }
        if (message.type === 'ready') {
          let next;
          try {
            next = await readCapabilities(isCurrent, true);
            if (!isCurrent()) return;
            validateCapabilities(next);
          } catch (e) {
            if (isCurrent() && !blockChangedAccount(e)) ws.close();
            if (connection === 'incompatible') fail(e);
            return;
          }
          connection = 'online';
          void readKnowledge(true);
          connectorAhead = false;
          statusUnavailableSince = 0;
          recoveryNeeded = false;
          clearVerifiedRecovery(installed.connector);
          if (migrationTarget && (installed.connector === migrationTarget || hasNewerRelease(migrationTarget, installed.connector))) {
            migrationTarget = '';
            migrationHint = '';
          }
          void readConnectorUpdate();
          registerTarget();
          registerChatView();
          synchronizeEvents(ws);
          if (hasUnloadedTeamSkills(next)) void refreshConnection(true);
        } else if (!connected) {
          // Events are replayed after the new endpoint's business protocol is verified.
          return;
        } else if (message.type === 'event') {
          receive(message.event, message.chatId);
          if (message.summary?.id === message.chatId && message.summary.seq === message.event.seq) {
            mergeHistory([message.summary]);
          }
          ws.send(JSON.stringify({ type: 'received', chatId: message.chatId, seq: message.event.seq }));
        } else if (message.type === 'canvas_call' || message.type === 'revoke_request') {
          sendNative(message);
        } else if (message.type === 'canvas_receipt_lookup' && executorReceiptLookup === 1) {
          receiptLookup = { id: message.lookupId, socket: ws };
          sendNative(message);
        }
      } catch (e) { fail(e); }
    };
    ws.onclose = () => {
      if (!isCurrent()) return;
      stopSynchronization();
      socket = null;
      ++socketGeneration;
      synchronization = 'syncing';
      connection = 'reconnecting';
      reconnect = setTimeout(connectEvents, 2000);
    };
  }

  function registerTarget() {
    if (connected && socket?.readyState === WebSocket.OPEN && selection) {
      socket.send(JSON.stringify({ type: 'target', fileKey: selection.fileKey, pageId: selection.pageId, protocol: executorProtocol, receiptLookup: executorReceiptLookup }));
    }
  }

  function registerChatView() {
    if (connected && socket?.readyState === WebSocket.OPEN && chatId) {
      socket.send(JSON.stringify({ type: 'chat_view', chatId }));
    }
  }

  function recordInstalled(next: any) {
    if (updater === 'legacy' && next.version !== installed.connector) updater = 'unknown';
    installed = { connector: next.version || '' };
  }

  async function syncInstalled(reloadTeam = false) {
    if (refreshing || readingInventory && !reloadTeam) return;
    const revision = ++inventoryRevision, pairing = token, generation = socketGeneration;
    const current = () => !disposed && revision === inventoryRevision && pairing === token && generation === socketGeneration;
    readingInventory = revision;
    try {
      const next = await readCapabilities(current);
      if (!current()) return;
      if (connected) validateCapabilities(next);
      else {
        recordInstalled(next);
        if (connection === 'offline' && next.canvas?.protocol !== executorProtocol) validateCapabilities(next);
        if ((connection === 'incompatible' || connection === 'offline') && next.canvas?.protocol === executorProtocol && next.connected) void connect();
      }
      if (connected && reloadTeam && hasUnloadedTeamSkills(next)) await refreshConnection(true);
    } catch (e: any) {
      if (disposed || revision !== inventoryRevision || pairing !== token
          || generation !== socketGeneration && connection !== 'incompatible') return;
      if (blockChangedAccount(e)) return;
      if (e?.status === 401) awaitingService = false;
      if (connection === 'incompatible' && !e?.network) fail(e);
    } finally {
      if (readingInventory === revision) readingInventory = 0;
    }
  }

  function shouldRefreshTeamOnReturn() {
    return !disposed && teamConfig && connected && !document.hidden && !minimized && capabilities?.teamSkillProtocol === 1
      && (teamInstallPending || capabilities.team?.status === 'missing' || capabilities.team?.issue === 'account_unavailable'
        || hasUnloadedTeamSkills(capabilities));
  }

  function refreshTeamOnReturn() {
    if(connected)void readKnowledge(true);
    if (!shouldRefreshTeamOnReturn()) return;
    if (teamReturnTimer !== undefined) clearTimeout(teamReturnTimer);
    const pairing = token, generation = socketGeneration;
    teamReturnTimer = setTimeout(() => {
      teamReturnTimer = undefined;
      if (pairing !== token || generation !== socketGeneration || !shouldRefreshTeamOnReturn()) return;
      if (refreshing) teamRefreshPending = true;
      else {
        teamInstallPending = false;
        void syncInstalled(true);
      }
    }, 50);
  }

  async function readKnowledge(check = false, force = false) {
    if (!knowledge || checkingKnowledge || !connected || document.hidden) return;
    if (check && !force && Date.now() - (knowledge.checkedAt || 0) < 15 * 60 * 1000) return;
    const pairing = token, generation = socketGeneration, revision = ++knowledgeRevision;
    const current = () => !disposed && pairing === token && generation === socketGeneration && revision === knowledgeRevision;
    checkingKnowledge = true;
    try {
      const next = await api(check ? '/team-plugin/check' : '/team-plugin/update', check ? {} : undefined,
        AbortSignal.timeout(syncReadTimeout), true);
      if (!current()) return;
      const changed = next.phase === 'done' && (knowledge?.phase !== 'done' || teamVersion !== next.installedVersion);
      capabilities = { ...capabilities, teamUpdate: next };
      knowledgeNotice = '';
      if (changed) await syncInstalled();
    } catch(e: any) {
      if (current() && !blockChangedAccount(e)) knowledgeNotice = '暂时无法检查知识包，请重试。';
    } finally { if(revision === knowledgeRevision) checkingKnowledge = false; }
  }

  async function updateKnowledge() {
    if (!knowledge || checkingKnowledge || knowledgeUpdating || !connected) return;
    const pairing = token, generation = socketGeneration, revision = ++knowledgeRevision;
    const current = () => !disposed && pairing === token && generation === socketGeneration && revision === knowledgeRevision;
    checkingKnowledge = true; knowledgeNotice = '';
    try {
      const checked = await api('/team-plugin/check', { login: true }, AbortSignal.timeout(180000), true);
      if (!current()) return;
      capabilities = { ...capabilities, teamUpdate: checked };
      if (checked.checkIssue || !checked.latestVersion) return;
      const next = await api('/team-plugin/update', { version: checked.latestVersion, login: true }, AbortSignal.timeout(syncReadTimeout), true);
      if (current()) capabilities = { ...capabilities, teamUpdate: next };
    } catch(e: any) {
      if (current() && !blockChangedAccount(e)) knowledgeNotice = '未能确认安装结果，请检查更新状态。';
    } finally { if(revision === knowledgeRevision) checkingKnowledge = false; }
  }

  function decodeUpdate(status: any): UpdateStatus {
    if (!['idle', 'preparing', 'waiting', 'installing', 'done', 'failed'].includes(status?.phase)
      || status.phase !== 'idle' && typeof status.version !== 'string') throw Error('无法读取连接器更新状态，请重试。');
    return status;
  }

  function setLocalIssue(issue: string, version?: string, extra?: { receiptError?: boolean; missingBytes?: number }) {
    repairFor = { pairing: token, version, ...extra };
    actionIssue = issue;
  }

  function clearVerifiedRecovery(version: string, statusVerified = false) {
    const reached = (scope?: RecoveryScope) => scope?.pairing === token && (scope.version
      ? version === scope.version || hasNewerRelease(scope.version, version)
      : scope.offline || scope.receiptError && statusVerified);
    if (reached(repairFor)) {
      repairFor = undefined;
      actionIssue = '';
      if (helperFailed) migrationHint = '';
      helperFailed = false;
      updateNotice = '';
    }
    if (reached(copiedFor)) { copiedFor = undefined; copyMessage = ''; }
  }

  function noteUpdateDelay() {
    if (!statusUnavailableSince) statusUnavailableSince = Date.now();
    recoveryNeeded = Date.now() - statusUnavailableSince >= 45000;
  }

  function readConnectorUpdate() {
    if (!token || submittingUpdate) return;
    if (updateRead) return updateRead;
    const revision = ++updateRevision, pairing = token;
    const current = () => !disposed && revision === updateRevision && token === pairing;
    updateRead = (async () => {
      try {
        const status = await api('/connector-update', undefined, AbortSignal.timeout(syncReadTimeout));
        if (!current()) return;
        const legacy = status?.updateProtocol !== 2;
        // Observe an older updater's active job before offering migration.
        const next: UpdateStatus = legacy && !['preparing', 'waiting', 'installing'].includes(status?.phase)
          ? { phase: 'idle' } : decodeUpdate(status);
        updater = legacy ? 'legacy' : 'available';
        const changed = connectorUpdate.phase !== next.phase || connectorUpdate.version !== next.version
          || connectorUpdate.attemptId !== next.attemptId;
        connectorUpdate = next;
        if (changed) storageOpened = false;
        if (connected && next.phase === 'idle' && repairFor?.receiptError && !repairFor.version) clearVerifiedRecovery(installed.connector, true);
        if (offlineWithoutCatalog || next.phase === 'done' && !connected && connection !== 'incompatible') {
          noteUpdateDelay();
        } else {
          statusUnavailableSince = 0;
          recoveryNeeded = false;
        }
        if (awaitingUpdateReceipt && next.phase === 'idle') updateNotice = '未能确认更新请求，请重试。';
        awaitingUpdateReceipt = false;
        if (next.phase === 'done' && connected && next.version !== installed.connector) void syncInstalled();
        if (changed && ['preparing', 'waiting', 'installing', 'done'].includes(next.phase)) {
          updateNotice = '';
        }
        return true;
      } catch (e: any) {
        if (!current()) return;
        if (e?.status === 409 && typeof e.issue === 'string') {
          setLocalIssue(updateIssue(e), repairFor?.version, { receiptError: true, missingBytes: e.missingBytes });
          return false;
        }
        if (updating || verifyingUpdate || offlineWithoutCatalog) noteUpdateDelay();
        if ([404, 405].includes(e?.status) && installed.connector) {
          updater = 'legacy';
          return true;
        }
        return false;
      } finally {
        if (revision === updateRevision) updateRead = undefined;
      }
    })();
    return updateRead;
  }

  async function updateConnector(version: string, recovery?: Recovery) {
    if (!token || updating || releases.connector?.version !== version) return;
    const requestedPairing = token;
    const fresh = await readConnectorUpdate();
    if (disposed || token !== requestedPairing || releases.connector?.version !== version) return;
    if (recovery && (!fresh || connectorUpdate.phase !== 'failed' || connectorUpdate.version !== version ||
      connectorUpdate.attemptId !== recovery.attemptId || connectorUpdate.issue !== recovery.issue)) {
      if (!fresh) updateNotice = '暂时无法检查更新状态，请稍后再试。';
      return;
    }
    if (fresh && updater === 'legacy') {
      if (!updating) return useMigrationHelper(version);
      return;
    }
    if (!fresh || updating || updater !== 'available') {
      if (!actionIssue && (!fresh || updater === 'unknown')) {
        updateNotice = '暂时连不上更新程序。';
        setLocalIssue('repair', version);
      }
      return;
    }
    const pairing = token, revision = ++updateRevision;
    updateRead = undefined;
    migrationHint = '';
    migrationTarget = '';
    copyMessage = '';
    copiedFor = undefined;
    helperFailed = false;
    actionIssue = '';
    repairFor = undefined;
    catalogMessage = '';
    storageOpened = false;
    recoveryNeeded = false;
    statusUnavailableSince = 0;
    submittingUpdate = true;
    updateNotice = '';
    try {
      const status = await api('/connector-update', recovery ? { version, recovery } : { version }, AbortSignal.timeout(syncReadTimeout));
      if (!disposed && pairing === token && revision === updateRevision) connectorUpdate = decodeUpdate(status);
    } catch (e: any) {
      if (disposed || pairing !== token || revision !== updateRevision) return;
      if (e?.network) awaitingUpdateReceipt = true;
      else setLocalIssue(updateIssue({ issue: e?.issue, error: e?.message }), version, { missingBytes: e?.missingBytes });
    } finally {
      if (!disposed && pairing === token && revision === updateRevision) {
        submittingUpdate = false;
        // The worker may already have accepted a request whose HTTP reply was lost.
        void readConnectorUpdate();
      }
    }
  }

  function boundRecovery(issue: Recovery['issue']): Recovery | undefined {
    const { phase, attemptId } = connectorUpdate;
    if (phase === 'failed' && connectorUpdate.issue === issue && typeof attemptId === 'string' && attemptId) return { issue, attemptId };
  }

  async function copyUpdateHelp(issue: string) {
    const scope: RecoveryScope = repairFor || { pairing: token, version: migrationTarget || recoveryVersion, offline: offlineWithoutCatalog };
    copiedFor = scope;
    copyMessage = '';
    try {
      await copyRepairInstruction({ currentVersion: installed.connector, targetVersion: scope.version,
        phase: migrationTarget || helperFailed ? 'migration' : connection === 'offline' ? 'offline' : connectorUpdate.phase, issue });
      if (!disposed && scope.pairing === token && copiedFor === scope) copyMessage = copiedUpdateHelp;
    } catch {
      if (!disposed && scope.pairing === token && copiedFor === scope) copyMessage = '未能访问剪贴板，请再点一次复制。';
    }
  }

  async function recoverUpdate(action: string, issue: string) {
    if (actionBusy) return;
    const pairing = token, version = recoveryVersion;
    actionBusy = true;
    if (action !== 'agent') copyMessage = '';
    try {
      if (action === 'copy') { await copyUpdateHelp(issue); return; }
      if (action === 'agent') {
        try { await openUpdateDestination('doubaoWork', updater === 'available' && connected ? api : undefined); }
        catch { /* The instruction is already on the clipboard. */ }
        return;
      }
      if (action === 'releases' || action === 'storage') {
        await openUpdateDestination(action, updater === 'available' && connected ? api : undefined);
        if (action === 'storage' && !disposed && pairing === token) storageOpened = true;
        return;
      }
      if (action === 'catalog') {
        const current = await checkReleases(true);
        if (disposed || pairing !== token || current === false) return;
        if (!current) { catalogMessage = '刚检查过更新，请稍后重试。'; return; }
        const release = releases.connector;
        if (!release) { catalogMessage = '暂时没有可获取的正式版本。'; return; }
        if (release.version !== connectorUpdate.version) { catalogMessage = ''; return; }
        if (issue === 'package_pending' && release.sha256 && release.commit) {
          // The manifest now pins an artifact. The worker still has to verify actual availability.
          await updateConnector(release.version);
        } else catalogMessage = issue === 'package_pending' ? '安装包仍在准备中，可以稍后再检查。' : '目前还没有新的正式版本。';
        return;
      }
      if (!version) return;
      if (action === 'helper') { await useMigrationHelper(version, true); return; }
      if (action === 'login' && issue === 'doubao_login') {
        const recovery = boundRecovery('doubao_login');
        if (recovery) await updateConnector(version, recovery);
        else await openUpdateDestination('doubaoWork', updater === 'available' && connected ? api : undefined);
      } else if (action === 'retry') await updateConnector(version);
    } catch {
      if (disposed || pairing !== token) return;
      setLocalIssue('local_problem', version);
    } finally { actionBusy = false; }
  }

  async function useMigrationHelper(version: string, selectArchive = false) {
    if (downloadingHelper) return;
    const pairing = token;
    downloadingHelper = true;
    helperFailed = false;
    copyMessage = '';
    try {
      const file = await downloadMigrationHelper(version, { selectArchive });
      if (disposed || pairing !== token) return;
      repairFor = undefined;
      actionIssue = '';
      migrationTarget = version;
      migrationHint = `解压后双击「${file}」。以后可直接在这里更新。`;
    } catch (e) {
      if (disposed || pairing !== token) return;
      setLocalIssue('repair', version);
      helperFailed = true;
      migrationHint = '未能下载更新助手，可以请豆包工作 Agent 帮忙修复。';
    } finally {
      downloadingHelper = false;
    }
  }

  async function checkReleases(force = false) {
    const pairing = token, now = Date.now();
    if (catalogPairing === pairing && (checkingReleases || now - checkedAt < (force ? updateRetryInterval : updateInterval))) return;
    catalogRequest?.abort();
    const controller = new AbortController();
    catalogRequest = controller;
    catalogPairing = pairing;
    checkingReleases = true;
    checkedAt = now;
    const current = () => !disposed && token === pairing && catalogRequest === controller && !controller.signal.aborted;
    let timeout = setTimeout(() => controller.abort(), syncReadTimeout);
    try {
      let catalog;
      try {
        catalog = await fetchCatalog(releaseFeed, controller.signal);
      } catch (e: any) {
        if (!current() || !pairing || e?.code !== 'rate_limited') throw e;
        // Allow the connector's own ten-second release check to complete.
        clearTimeout(timeout);
        timeout = setTimeout(() => controller.abort(), 12000);
        catalog = parseConnectorCatalog(await api('/connector-release', undefined, controller.signal));
      }
      if (!current()) return;
      releases = catalog;
      releaseError = false;
      reviewedCatalog = true;
      catalogMessage = '';
      return true;
    } catch {
      if (!disposed && token === pairing && catalogRequest === controller) {
        releases = {};
        releaseError = true;
        reviewedCatalog = false;
      }
      return false;
    } finally {
      clearTimeout(timeout);
      if (catalogRequest === controller) {
        catalogRequest = undefined;
        checkingReleases = false;
      }
    }
  }

  function validateCapabilities(next: any) {
    recordInstalled(next);
    if (next.canvas?.protocol !== executorProtocol) {
      connection = 'incompatible';
      capabilities = null;
      synchronization = 'syncing';
      stopSynchronization();
      ++socketGeneration;
      if (reconnect !== null) clearTimeout(reconnect);
      reconnect = null;
      socket?.close();
      socket = null;
      void showView('settings', false);
      connectorAhead = next.canvas?.protocol > executorProtocol;
      throw Error(connectorAhead ? '关闭并重新打开插件后即可使用新版设计同桌。' : '更新本机连接器后即可继续使用设计同桌。');
    }
    if (!next.connected) throw Error('未能连接豆包工作。请确认已登录，再重启连接程序。');
    capabilities = next;
    void readKnowledge(true);
  }

  async function refreshConnection(automatic = false) {
    if (refreshing) return;
    if (!connected) { if (!automatic) await retryConnection(); return; }
    const revision = ++inventoryRevision, pairing = token, generation = socketGeneration;
    const current = () => !disposed && revision === inventoryRevision && pairing === token && generation === socketGeneration;
    refreshing = true;
    if (!automatic) error = '';
    try {
      const next = await api('/refresh', {}, automatic ? AbortSignal.timeout(15000) : undefined, capabilities?.teamSkillProtocol === 1);
      if (!current()) return;
      validateCapabilities(next);
      if (automatic) return;
      if (!selectedModel) changeModel(capabilities.preferred.model);
      else if (!selectedModel.efforts.includes(effort)) changeModel(model);
      await refreshHistory();
    } catch (e) {
      if (!disposed && revision === inventoryRevision && pairing === token
          && (generation === socketGeneration || connection === 'incompatible')
          && !blockChangedAccount(e) && !automatic) fail(e);
    } finally {
      refreshing = false;
      if (teamRefreshPending) {
        teamRefreshPending = false;
        refreshTeamOnReturn();
      }
    }
  }

  async function connect(returnToChat = false) {
    if (connection === 'connecting') return;
    connection = 'connecting';
    synchronization = 'syncing';
    error = '';
    const generation = ++socketGeneration, pairing = token;
    const current = () => !disposed && generation === socketGeneration && pairing === token;
    stopSynchronization();
    if (reconnect !== null) clearTimeout(reconnect);
    reconnect = null;
    socket?.close();
    socket = null;
    try {
      // Verify the team account before requesting any stored conversation.
      const next = await readCapabilities(current, true);
      if (!current()) return;
      if (cachePairing !== undefined && cachePairing !== token) {
        eventCache.clear();
        chats = [];
        events = [];
        chatId = '';
        drafts = {};
        state = 'idle';
        skill = '';
        teamInstallPending = false;
      }
      cachePairing = token;
      validateCapabilities(next);
      awaitingService = false;
      void readConnectorUpdate();
      await refreshHistory();
      if (!current()) return;
      if (chatId && chats.some(c => c.id === chatId)) await openChat(chatId);
      else await createChat();
      if (!current()) return;
      connectEvents();
      if (returnToChat) await showView('chat', false);
      if (view === 'chat') await scrollToLatest();
    } catch (e: any) {
      if (disposed || pairing !== token || generation !== socketGeneration && connection !== 'incompatible') return;
      if (blockChangedAccount(e)) return;
      awaitingService = !!e?.network;
      if (connection !== 'incompatible') connection = 'offline';
      socket?.close();
      void readConnectorUpdate();
      fail(e);
      if (!draft || returnToChat) await showView('settings', false);
    }
  }

  async function retryConnection() {
    if (connection === 'reconnecting') connectEvents();
    else if (!connected) await connect();
  }

  async function pair() {
    const value = tokenDraft.trim();
    if (!value || connecting) return;
    if (value === token && (connected || connection === 'reconnecting')) {
      if (!connected) await retryConnection();
      await showView('chat');
      return;
    }
    const previous = token;
    if (value !== token) {
      ++updateRevision;
      updateRead = undefined;
      submittingUpdate = false;
      awaitingUpdateReceipt = false;
      connectorUpdate = { phase: 'idle' };
      updater = 'unknown';
      updateNotice = '';
      copyMessage = '';
      copiedFor = undefined;
      repairFor = undefined;
      actionIssue = '';
      helperFailed = false;
      storageOpened = false;
      catalogMessage = '';
      catalogPairing = undefined;
      catalogRequest?.abort();
      releases = {};
      releaseError = false;
      reviewedCatalog = false;
      migrationHint = '';
      migrationTarget = '';
      statusUnavailableSince = 0;
      recoveryNeeded = false;
      installed = { connector: '' };
    }
    token = value;
    await connect(true);
    if (connection === 'offline') token = previous;
    else if (connection === 'incompatible') save();
    void checkReleases();
  }

  function snapshot() {
    return new Promise<any>((resolve, reject) => {
      const requestId = makeId();
      const timer = setTimeout(() => {
        snapshots.delete(requestId);
        reject(Error('未能读取 Figma 选区，消息未发送。请回到画布后再发送。'));
      }, 15000);
      snapshots.set(requestId, { resolve, reject, timer });
      sendNative({ type: 'snapshot', requestId });
    });
  }

  function changePermissionMode(value: string) {
    const currentDraft = drafts[chatId];
    if (currentDraft) currentDraft.permissionMode = value;
  }

  async function submit() {
    if (!canSend) return;
    const targetId = chatId, currentDraft = drafts[targetId];
    const endpoint = socketGeneration, pairing = token;
    const text = currentDraft.prompt, files = [...currentDraft.attachments];
    const choice = { model, effort, skill, permissionMode: currentDraft.permissionMode ?? savedPermissionMode,
      expectedTeamVersion: skill ? teamVersion : undefined,
      expectedSkillHash: skill ? selectedSkill?.packageHash : undefined };
    sending = true;
    error = '';
    try {
      const captured = await snapshot();
      if (!synchronized || endpoint !== socketGeneration || pairing !== token) {
        throw Error('消息未发送。请等连接和同步完成后再试。');
      }
      await api(`/chats/${targetId}/turn`, { requestId: makeId(), prompt: text, selection: captured, attachments: files, ...choice },
        undefined, !!choice.skill && capabilities?.teamSkillProtocol === 1);
      if (currentDraft.prompt === text) currentDraft.prompt = '';
      currentDraft.attachments = currentDraft.attachments.filter(file => !files.includes(file));
      if (chatId === targetId) await scrollToLatest();
      try { await refreshHistory(); }
      catch { if (socket && connected && !syncRun) synchronizeEvents(socket); }
    } catch (e) {
      if (chatId === targetId && pairing === token) {
        fail(e);
        if (socket && connected && !syncRun) synchronizeEvents(socket);
      }
    } finally { sending = false; }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.isComposing || composing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  }

  function useStarter(text: string) {
    if (!draft) return;
    if (!draft.prompt.trim()) draft.prompt = text;
    promptInput?.focus();
  }

  async function addFiles(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const target = draft;
    if (!target || addingFiles) return;
    addingFiles = true;
    error = '';
    try {
      for (const file of Array.from(input.files || [])) {
        if (target.attachments.length >= 8) throw Error('一条消息最多添加 8 个附件。请先移除一个。');
        if (file.size > 8 * 1024 * 1024) throw Error(`「${file.name}」超过 8 MB，请换个小一点的文件。`);
        const data = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result).split(',')[1]);
          reader.onerror = () => reject(Error(`无法读取「${file.name}」。请重新选择文件。`));
          reader.readAsDataURL(file);
        });
        target.attachments = [...target.attachments, { id: makeId(), name: file.name, mimeType: file.type || 'application/octet-stream', bytes: file.size, data }];
      }
    } catch (e) { fail(e); }
    finally { input.value = ''; addingFiles = false; }
  }

  async function cancel() {
    const targetId = chatId;
    try { await api(`/chats/${targetId}/cancel`, {}); }
    catch (e) { if (chatId === targetId) fail(e); }
  }

  async function stopTurn() {
    if (stopping) return;
    stopping = true;
    try { await cancel(); }
    finally { stopping = false; }
  }

  async function permission(id: string, optionId: string) {
    if (sendingPermission) return;
    const targetId = chatId;
    sendingPermission = id;
    try { await api(`/chats/${targetId}/permission`, { id, optionId }); }
    catch (e) { if (chatId === targetId) fail(e); }
    finally { sendingPermission = ''; }
  }

  async function answerQuestion(id: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, string>) {
    await api('/chats/' + chatId + '/answer', { id, action, content });
  }

  function changeModel(value: string) {
    const next = capabilities.models.find((m: any) => m.id === value);
    if (!next) return;
    model = value;
    effort = next.efforts.includes('medium') ? 'medium' : next.default_effort;
  }

  async function togglePopover(next: Popover) {
    popover = popover === next ? null : next;
    if (popover === 'run') {
      await tick();
      firstRunSelect?.focus();
    }
  }

  function formatBytes(bytes: number) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function windowKeydown(e: KeyboardEvent) {
    if (minimized || e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    if (popover) {
      const trigger = popover === 'run' ? runButton : selectionButton;
      popover = null;
      trigger?.focus();
      e.preventDefault();
    } else if (view !== 'chat' && draft) {
      void showView('chat');
      e.preventDefault();
    }
  }

  function native(event: MessageEvent) {
    const m = event.data?.pluginMessage;
    if (!m) return;
    if (m.type === 'init') {
      if (m.requestId !== nativeInitId || nativeSender) return;
      nativeSender = { source: event.source, origin: event.origin };
      selection = m.selection;
      executorProtocol = m.protocol || 0;
      executorReceiptLookup = m.receiptLookup === 1 ? 1 : 0;
      token = m.config.token || '';
      tokenDraft = token;
      chatId = m.config.chatId || '';
      if (token) {
        void connect();
        void checkReleases();
      }
      else { connection = 'unpaired'; void showView('settings', false); }
    } else if (!nativeSender || event.source !== nativeSender.source || event.origin !== nativeSender.origin) return;
    if (m.type === 'selection') {
      selection = m.selection;
      if (!selectionCount && popover === 'selection') popover = null;
      registerTarget();
    }
    if (m.type === 'panel-state' && typeof m.minimized === 'boolean') {
      if (m.error) error = m.error;
      void applyPanelState(m.minimized);
    }
    if (['canvas_result', 'canvas_export_chunk', 'request_revoked'].includes(m.type) && socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(m));
    if (m.type === 'canvas_receipt_result' && receiptLookup && m.lookupId === receiptLookup.id) {
      const peer = receiptLookup.socket;
      receiptLookup = undefined;
      if (peer === socket && peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify(m));
    }
    if (m.type === 'snapshot' || m.type === 'error') {
      const pending = snapshots.get(m.requestId);
      if (pending) {
        clearTimeout(pending.timer);
        snapshots.delete(m.requestId);
        m.error ? pending.reject(Error(m.error)) : pending.resolve(m.selection);
      } else if (m.error) error = m.error;
    }
  }

  onMount(() => {
    window.addEventListener('message', native);
    const updateTimer = setInterval(() => {
      if (!document.hidden && connection !== 'initial') void checkReleases();
      if (connected) void syncInstalled();
    }, updateInterval);
    const knowledgeTimer = setInterval(() => { if(connected)void readKnowledge(true); }, 60 * 1000);
    const progressTimer = setInterval(() => {
      if (connected && knowledge && (knowledgeUpdating || knowledgeNotice)) void readKnowledge();
      if (token && (updating || verifyingUpdate || offlineWithoutCatalog || connection === 'incompatible' || connection === 'offline' && awaitingService)) {
        void readConnectorUpdate();
        if (connection === 'incompatible' || connection === 'offline') void syncInstalled();
      }
    }, 2000);
    sendNative({ type: 'init', requestId: nativeInitId });
    return () => { clearInterval(progressTimer); clearInterval(updateTimer); clearInterval(knowledgeTimer); catalogRequest?.abort(); };
  });
  onDestroy(() => {
    disposed = true;
    stopSynchronization();
    socket?.close();
    if (reconnect !== null) clearTimeout(reconnect);
    if (teamReturnTimer !== undefined) clearTimeout(teamReturnTimer);
    window.removeEventListener('message', native);
    for (const pending of snapshots.values()) clearTimeout(pending.timer);
  });
</script>

{#snippet knowledgeControls()}
  {#if knowledge}
    <div class="knowledge-controls">
      <span>知识包 {knowledge.installedVersion || '未安装'}</span>
      {#if knowledgeUpdating}
        <span role="status">{knowledge.phase === 'waiting' ? '等待任务结束后更新' : knowledge.phase === 'activating' ? '正在启用…' : knowledge.phase === 'authenticating' ? '等待登录…' : '正在下载…'}</span>
      {:else}
        <button type="button" class="secondary" disabled={checkingKnowledge || updating}
          onclick={() => knowledgeAvailable || !knowledge.installedVersion || knowledge.phase === 'failed' || knowledge.checkIssue === 'login' ? updateKnowledge() : readKnowledge(true, true)}>
          {checkingKnowledge ? '正在检查…' : knowledge.checkIssue === 'login' ? '登录并重试' : !knowledge.installedVersion ? '安装知识包' : knowledgeAvailable ? `更新到 ${knowledge.latestVersion}` : knowledge.phase === 'failed' ? '重试更新' : '检查更新'}
        </button>
      {/if}
    </div>
    {#if knowledgeNotice || knowledge.error}<p role="status">{knowledgeNotice || knowledge.error}</p>{/if}
    {#if knowledge.checkIssue === 'permission' || knowledge.issue === 'permission'}
      <p role="status">当前账号没有知识包下载权限。<a href={teamConfig!.installUrl} target="_blank" rel="noopener noreferrer">查看团队入口</a></p>
    {:else if knowledge.checkIssue === 'login'}<p role="status">请登录团队知识服务后重试。</p>
    {:else if knowledge.checkIssue}<p role="status">暂时无法检查知识包更新，请稍后重试。</p>{/if}
  {/if}
{/snippet}

{#snippet permissionCard(message: any, available: boolean, choose: (id: string, option: string) => void)}
  {@const operation = doubaoToolLabel(message.tool, '豆包未提供操作说明')}
  {@const input = message.tool?.rawInput}
  {@const detail = typeof input?.command === 'string' ? input.command : operation.detail}
  {@const operationId = 'permission-operation-' + message.id}
  {@const detailId = 'permission-detail-' + message.id}
  <DoubaoInteractionCard permission labelledBy={'permission-title-' + message.id}
    describedBy={detail ? `${operationId} ${detailId}` : operationId}>
    <div class="permission-content">
      <h2 id={'permission-title-' + message.id}>是否允许此操作？</h2>
      <p id={operationId}>{operation.text}</p>
      {#if detail}<pre id={detailId}><code>{detail}</code></pre>{/if}
      {#if input != null && (typeof input !== 'object' || Object.keys(input).length)}
        <details><summary>操作详情</summary><pre>{typeof input === 'string' ? input : JSON.stringify(input, null, 2)}</pre></details>
      {/if}
    </div>
    {#snippet actions()}
      {#each message.options as option}
        <button type="button" class:card-primary={option.kind === 'allow_once'}
          disabled={!available}
          onclick={() => choose(message.id, option.optionId)}>
          {permissionOptionLabel(option)}
        </button>
      {/each}
    {/snippet}
  </DoubaoInteractionCard>
{/snippet}

<svelte:head><title>{pluginName}</title></svelte:head>
<svelte:window onfocus={refreshTeamOnReturn} onkeydown={windowKeydown} onpointerdown={(e) => { if (popover && !footer?.contains(e.target as Node)) popover = null; }} />
<svelte:document onvisibilitychange={refreshTeamOnReturn} />

<main>
  {#if minimized}
    <button type="button" class="collapsed-bar" bind:this={restoreButton} onclick={togglePanel} disabled={resizingPanel}
      aria-label={`展开对话：${collapsedDescription}`} aria-expanded="false" aria-controls="workspace"
      title={`展开对话：${collapsedDescription}`}>
      <img src={logoUrl} alt="" width="21" height="21" />
      <span class="collapsed-status" class:attention={needsAttention || !synchronized} aria-live="polite">
        {#if synchronized && busy && !needsAttention}<Icon name="spinner" size={12} />{/if}
        {#if synchronized && state === 'done' && collapsedStatus.length === 1}<Icon name="tick" size={12} />{/if}
        <span class="status-lines" class:compact={collapsedStatus.length > 1}>
          {#each collapsedStatus as label}<span>{label}</span>{/each}
        </span>
      </span>
      <span class="restore-chevron"><Icon name="chevron-down" size={11} /></span>
    </button>
  {/if}
  <div class="workspace" id="workspace" hidden={minimized}>
  <header class="masthead">
    <div class="brand">
      <img src={logoUrl} alt="" width="32" height="32" />
      <strong>{pluginName}</strong>
    </div>
    <div class="header-actions">
      {#if view !== 'chat' || connected || !draft}
        <span class="connection" class:online={synchronized} class:pending={connecting || connection === 'reconnecting' || connected && !synchronized} aria-live="polite">
          <span class="signal"></span>{connectionLabel}
        </span>
      {/if}
      <button class="icon-button" class:active={view === 'settings'} bind:this={settingsButton} type="button"
        class:update-available={hasUpdate || knowledgeAttention} aria-label={hasUpdate || knowledgeAttention ? '连接设置，有更新状态' : '连接设置'}
        title={hasUpdate || knowledgeAttention ? '连接设置，有更新状态' : '连接设置'} aria-pressed={view === 'settings'} disabled={connection === 'initial'}
        onclick={() => showView(view === 'settings' && draft ? 'chat' : 'settings')}>
        <Icon name="settings" />
      </button>
      <button class="icon-button" type="button" bind:this={minimizeButton} aria-label="收起" title="收起"
        aria-expanded="true" aria-controls="workspace" disabled={connection === 'initial' || resizingPanel} onclick={togglePanel}>
        <Icon name="minus" />
      </button>
    </div>
  </header>

  {#if draft || view === 'history'}
    <nav class="conversation-bar" aria-label="对话">
      <button type="button" class="conversation" class:active={view === 'history'} bind:this={historyButton}
        aria-label={`查看历史对话，当前：${chatTitle}`} aria-expanded={view === 'history'}
        onclick={() => showView(view === 'history' ? 'chat' : 'history')}>
        <Icon name="history" size={15} />
        <span>{chatTitle === '新对话' ? '历史对话' : chatTitle}</span>
        <Icon name="chevron-down" size={10} />
      </button>
      <button type="button" class="new-chat" disabled={!synchronized || creatingChat || !!openingChat} onclick={newChat}>
        <Icon name={creatingChat ? 'spinner' : 'plus'} size={14} />新对话
      </button>
    </nav>
  {/if}

  {#if error}
    <div class="notice" role="alert">
      <span>{error}</span>
      <button type="button" class="icon-button" aria-label="关闭提示" title="关闭提示" onclick={() => error = ''}><Icon name="close" size={12} /></button>
    </div>
  {/if}

  {#if view === 'settings'}
    <section class="page" aria-labelledby="settings-title">
      <div class="page-heading">
        <h1 id="settings-title" tabindex="-1" bind:this={viewHeading}>连接设置</h1>
        {#if draft}<button type="button" class="icon-button" aria-label="返回对话" title="返回对话" onclick={() => showView('chat')}><Icon name="close" /></button>{/if}
      </div>
      <form class="pairing panel" onsubmit={(e) => { e.preventDefault(); void pair(); }}>
        <label for="pairing">配对码</label>
        <p id="pairing-help">在安装助手里点「复制配对码」，然后粘贴到这里。</p>
        {#if !token}
          {#if releases.connector}
            <a href={releases.connector.url} target="_blank" rel="noopener noreferrer">下载本机连接器</a>
          {:else}
            <a href={updateLinks.guide} target="_blank" rel="noopener noreferrer">查看安装指南</a>
          {/if}
          <p>解压安装包后，Mac 双击 Install.command，Windows 双击 Install.cmd。</p>
        {/if}
        <input id="pairing" type="password" autocomplete="off" spellcheck="false" aria-describedby="pairing-help" bind:value={tokenDraft} placeholder="粘贴配对码" />
        <button type="submit" class="primary" disabled={connecting || !tokenDraft.trim()}>
          {#if connecting}<Icon name="spinner" size={14} />{/if}{connecting ? '正在连接' : '连接'}
        </button>
      </form>
      {#if token || capabilities || installed.connector}
        <div class="panel services">
          <dl>
            <div><dt>本机连接器</dt><dd>
              {installed.connector || '版本未知'}
              {#if updating || verifyingUpdate}
                <span class="update-status" role="status">{awaitingUpdateReceipt ? '正在确认更新…' : connectorUpdate.phase === 'waiting' ? '等待任务结束后更新' : verifyingUpdate ? '正在重连…' : '正在更新…'}</span>
              {:else if availableUpdate && !feedback && !migrationTarget && !connectorAhead && !assistantFallback}
                <button type="button" class="secondary" disabled={!token || downloadingHelper}
                  onclick={() => updateConnector(availableUpdate!.version)}>
                  {updater === 'legacy' ? '下载更新助手' : `更新到 ${availableUpdate.version} 版本`}
                </button>
              {/if}
            </dd></div>
          </dl>
          {#if connectorAhead}
            <button type="button" class="secondary" onclick={() => sendNative({ type: 'close-plugin' })}>关闭插件</button>
          {:else if feedback}
            <div class="update-feedback">
              <p role="status">{feedback.message}</p>
              {#if copyMessage === copiedUpdateHelp && feedback.action === 'copy'}
                <button type="button" class="secondary" disabled={actionBusy} onclick={() => recoverUpdate('agent', feedback!.issue)}>打开豆包工作</button>
              {:else if storageOpened && feedback.action === 'storage'}
                <button type="button" class="secondary" disabled={actionBusy} onclick={() => recoverUpdate('retry', feedback!.issue)}>腾出空间后重试</button>
              {:else}
                <button type="button" class="secondary" disabled={actionBusy}
                  onclick={() => recoverUpdate(feedback!.action, feedback!.issue)}>{feedback.label}</button>
              {/if}
              {#if feedback.issue === 'access_denied' && recoveryVersion}
                <button type="button" class="text-action" disabled={actionBusy || downloadingHelper}
                  onclick={() => recoverUpdate('helper', feedback!.issue)}>选择已下载的安装包</button>
              {/if}
              {#if feedback.action !== 'copy' && (connectorUpdate.failureCount || 0) >= 2}
                <button type="button" class="text-action" disabled={actionBusy}
                  onclick={() => recoverUpdate(copyMessage === copiedUpdateHelp ? 'agent' : 'copy', feedback!.issue)}>{copyMessage === copiedUpdateHelp ? '打开豆包工作' : '复制修复指令'}</button>
              {/if}
            </div>
          {:else if recoveryNeeded}
            <p role="status">暂时连不上更新程序，正在重试。</p>
            <button type="button" class="secondary" disabled={actionBusy}
              onclick={() => recoverUpdate(copyMessage === copiedUpdateHelp ? 'agent' : 'copy', 'repair')}>{copyMessage === copiedUpdateHelp ? '打开豆包工作' : '复制修复指令'}</button>
            {#if assistantFallback}
              <button type="button" class="text-action" disabled={downloadingHelper} onclick={() => useMigrationHelper(recoveryVersion!)}>使用更新助手</button>
            {/if}
          {:else if assistantFallback}
            <button type="button" class="secondary" disabled={downloadingHelper}
              onclick={() => useMigrationHelper(recoveryVersion!)}>使用更新助手</button>
          {/if}
          {#if copyMessage}<p role="status">{copyMessage}</p>{/if}
          {#if catalogMessage}<p role="status">{catalogMessage}</p>
          {:else if reviewedCatalog && !releases.connector && connectorUpdate.phase === 'failed' && updateIssue(connectorUpdate) === 'release_changed'}
            <p role="status">暂时没有可获取的正式版本。</p>
          {/if}
          {@render knowledgeControls()}
          {#if updateNotice && !feedback}<p role="status">{updateNotice}</p>{/if}
          {#if migrationHint}<p role="status">{migrationHint}</p>{/if}
          {#if migrationTarget && !feedback}
            <details class="helper-help">
              <summary>助手未能完成？</summary>
              <button type="button" class="secondary" disabled={actionBusy}
                onclick={() => recoverUpdate(copyMessage === copiedUpdateHelp ? 'agent' : 'copy', 'repair')}>{copyMessage === copiedUpdateHelp ? '打开豆包工作' : '复制修复指令'}</button>
            </details>
          {/if}
          {#if token && (connection === 'incompatible' || connectorUpdate.phase === 'waiting' || migrationTarget)}
            {#key token}<DoubaoUpdateInteractions {api} {permissionCard} />{/key}
          {/if}
          {#if releaseError}<p role="status">未能检查更新，请稍后刷新。</p>
          {:else if connection === 'incompatible' && !connectorAhead && reviewedCatalog && !availableUpdate && !feedback}
            <p role="status">暂时没有可安装的兼容版本。</p>
            <button type="button" class="text-action" disabled={actionBusy}
              onclick={() => recoverUpdate(copyMessage === copiedUpdateHelp ? 'agent' : 'copy', 'repair')}>{copyMessage === copiedUpdateHelp ? '打开豆包工作' : '复制修复指令'}</button>
          {/if}
          {#if !feedback || releaseError}
            <button type="button" class="secondary" disabled={!token || connecting || refreshing || checkingReleases} onclick={() => { void checkReleases(true); void refreshConnection(); }}>
              <Icon name={refreshing ? 'spinner' : 'refresh'} size={14} />{refreshing || checkingReleases ? '正在刷新' : connected ? '刷新' : '重新连接'}
            </button>
          {/if}
        </div>
      {/if}
    </section>
  {:else if view === 'history'}
    <section class="page" aria-labelledby="history-title">
      <div class="page-heading">
        <h1 id="history-title" tabindex="-1" bind:this={viewHeading}>历史对话</h1>
        <button type="button" class="icon-button" aria-label="返回对话" title="返回对话" onclick={() => showView('chat')}><Icon name="close" /></button>
      </div>
      {#if chats.length}
        <ul class="history-list">
          {#each [...chats].sort((a, b) => b.updatedAt - a.updatedAt) as chat (chat.id)}
            {@const replyLabel = replyStatusLabel(chat.latestOutcome) || stateLabels[chat.state]}
            {@const canvasLabel = canvasStatusLabel(chat.latestOutcome?.canvas)}
            <li>
              <button type="button" class="history-entry" aria-current={chat.id === chatId ? 'true' : undefined}
                disabled={!connected || creatingChat || !!openingChat} onclick={() => selectChat(chat.id)}>
                <span class="history-icon"><Icon name={openingChat === chat.id ? 'spinner' : 'chat'} size={16} /></span>
                <span class="history-description">
                  <strong>{chat.title}</strong>
                  <small>{new Date(chat.updatedAt).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</small>
                </span>
                {#if replyLabel || canvasLabel}
                  <span class="history-state status-lines" class:working={activeStates.includes(chat.state)}>
                    {#if replyLabel}<span>{replyLabel}</span>{/if}
                    {#if canvasLabel}<span>{canvasLabel}</span>{/if}
                  </span>
                {/if}
                {#if chat.id === chatId}<Icon name="tick" size={14} />{/if}
              </button>
            </li>
          {/each}
        </ul>
      {:else}
        <p class="muted">暂无对话</p>
      {/if}
    </section>
  {:else}
    {#if draft && !connected}
      <div class="connection-banner">
        <span role="status">{connectionLabel}</span>
        <button class="secondary" type="button" disabled={connecting} onclick={retryConnection}>重连</button>
      </div>
    {/if}
    <div class="chat-space">
      <div class="messages" bind:this={messagesElement} onscroll={trackScroll}>
        {#if !draft || !messages.length && busy}
          <div class="loading" role="status"><Icon name="spinner" />{draft ? stateLabels[state] : '正在加载对话'}</div>
        {:else if !messages.length}
          <DoubaoWelcome
            onReview={() => useStarter(`请检查${selectionCount ? '当前选区' : '当前 Figma 页面'}的视觉层级、对齐和间距，并按优先级给出修改建议。`)}
            onExplore={() => useStarter('请为当前设计提出三个视觉方向，分别说明配色、版式和适用场景。')} />
        {:else}
          <div class="transcript" role="log" aria-label="对话消息" aria-relevant="additions">
            {#each messages as reply (reply.requestId)}
              {@const executionKey = chatId + '/' + reply.requestId + '/' + (reply.done ? 'done' : 'active')}
              {@const replyLabel = reply.outcome.reply !== 'done' && replyStatusLabel(reply.outcome)}
              {@const canvasLabel = canvasStatusLabel(reply.outcome.canvas)}
              {@const steps = reply.steps.filter(step => step.role !== 'permission')}
              {#each reply.headers.filter(message => message.role === 'user') as message (message.id)}
                <article class="user" aria-label="你的消息">
                  {#if message.selection?.nodes?.length}
                    <div class="source" title={message.selection.nodes.map((n: any) => n.name).join('、')}>
                      <Icon name="frame" size={12} />
                      <span>{message.selection.nodes.length === 1 ? message.selection.nodes[0].name : `${message.selection.nodes.length} 个图层`}</span>
                    </div>
                  {/if}
                  <DoubaoText text={message.text} {openNode} />
                </article>
              {/each}
              {#if steps.length}
                <article class="execution">
                  <DoubaoExecution {steps} current={reply.current} done={reply.done} expanded={!!executionOpen[executionKey]}
                    toggle={() => executionOpen[executionKey] = !executionOpen[executionKey]}
                    {chatId} {token} {openNode} />
                </article>
              {/if}
              {#each (interactionTurnActive && !reply.done ? reply.permissions : []) as message (message.id)}
                {@render permissionCard(message, synchronized && !sendingPermission, permission)}
              {/each}
              {#each reply.questions as question (question.id)}
                <DoubaoQuestion {question} expired={reply.done || state === 'cancelling'}
                  available={synchronized && interactionTurnActive && !stopping} onanswer={answerQuestion} />
              {/each}
              {#if reply.body.length}
                {@const previewGeneratedImages = reply.done && !reply.images.some((asset: any) => asset.source === 'published')}
                <article class="assistant">
                  <div class="author"><img src={logoUrl} width="21" height="21" alt="" /><strong>豆包</strong></div>
                  <div class="reply-body">
                    {#each reply.body as message (message.id)}
                      <DoubaoText text={message.text} {openNode} {previewGeneratedImages} />
                    {/each}
                  </div>
                </article>
              {/if}
              {#if replyLabel}
                <article class="reply-status" class:attention={reply.outcome.reply !== 'cancelled'} role="status">
                  <strong>{replyLabel}</strong>
                  {#each reply.notices as message (message.id)}
                    <DoubaoText text={message.text} {openNode} />
                  {/each}
                </article>
              {:else}
                {#each reply.notices as message (message.id)}
                  <article class={message.role}><DoubaoText text={message.text} {openNode} /></article>
                {/each}
              {/if}
              {#if canvasLabel && reply.canvas}
                <div class="canvas-results" aria-label="画布结果">
                  <p class="canvas-result" role="status"><strong>{canvasLabel}</strong></p>
                  {#each reply.canvas.primary as item (`${item.fileKey}/${item.nodeId}`)}
                    <DoubaoNodeLink name={item.name} fileKey={item.fileKey} nodeId={item.nodeId} {openNode} />
                  {/each}
                  {#if reply.canvas.more.length}
                    <details>
                      <summary>更多图层（{reply.canvas.more.length}）</summary>
                      <ul>
                        {#each reply.canvas.more as item (`${item.fileKey}/${item.nodeId}`)}
                          <li><DoubaoNodeLink name={item.name} fileKey={item.fileKey} nodeId={item.nodeId} {openNode} /></li>
                        {/each}
                      </ul>
                    </details>
                  {/if}
                </div>
              {/if}
              {#if reply.images.length}
                <div class="output-images" class:grid={reply.images.length > 1} aria-label="交付图片">
                  {#each reply.images as asset (asset.id)}
                    <DoubaoImage {asset} {chatId} {token} compact={reply.images.length > 1} />
                  {/each}
                </div>
              {/if}
              {#if reply.files.length || reply.exports.length}
                <div class="output-files" aria-label="交付文件">
                  {#each reply.exports as file (file.id)}
                    <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} exported />
                  {/each}
                  {#each reply.files as file (file.id)}
                    <DoubaoReplyFile {file} {chatId} requestId={reply.requestId} {token} />
                  {/each}
                </div>
              {/if}
            {/each}
          </div>
        {/if}
      </div>
      {#if awayFromLatest && messages.length}
        <button type="button" class="jump secondary" onclick={scrollToLatest}><Icon name="chevron-down" size={11} />回到最新消息</button>
      {/if}
    </div>

    {#if draft}
      <footer bind:this={footer} class:answering={state === 'waiting_input'}>
        {#if state === 'waiting_input'}
          <div class="answer-actions">
            <button type="button" class="stop-button secondary" onclick={stopTurn} disabled={!synchronized || stopping}>
              <Icon name="stop" size={14} />停止任务
            </button>
          </div>
        {:else if busy && messages.length}
          <div class="turn-status" class:attention={needsAttention} role="status">
            <Icon name={state === 'waiting_permission' ? 'settings' : 'spinner'} size={14} />
            <span>{stateLabels[state]}</span>
          </div>
        {/if}

        <div class="canvas-context" class:has-selection={selectionCount} class:over-limit={selectionOverflow}>
          <Icon name="frame" size={14} />
          <span class="canvas-name" title={selection?.pageName}>{selection?.pageName || 'Figma'}</span>
          <button type="button" class="context-button" bind:this={selectionButton} aria-expanded={popover === 'selection'}
            aria-controls="canvas-selection" disabled={!selectionCount} title={selectionTitle} onclick={() => togglePopover('selection')}>
            <span>{selectionTitle}</span>
            {#if selectionCount}<Icon name="chevron-down" size={9} />{/if}
          </button>
        </div>
        {#if selectionOverflow}<p class="context-warning" role="status">一次最多发送 12 个图层，请减少选中的图层。</p>{/if}
        {#if skill && !selectedSkill}<p class="context-warning" role="status">所选技能不可用。请在运行设置中换一个，或选择「不指定」。</p>{/if}

        <form class="composer" onsubmit={(e) => { e.preventDefault(); void submit(); }}>
          <textarea aria-label="给豆包发消息" bind:this={promptInput} bind:value={draft.prompt}
            placeholder="想让豆包帮你做什么？" onkeydown={handleKeydown}
            oncompositionstart={() => composing = true} oncompositionend={() => composing = false} rows="2"></textarea>
          {#if draft.attachments.length}
            <ul class="attachments" aria-label="附件">
              {#each draft.attachments as file (file.id)}
                <li><button type="button" title={`移除附件：${file.name}`} aria-label={`移除附件：${file.name}`}
                  onclick={() => { draft.attachments = draft.attachments.filter(a => a.id !== file.id); }}>
                  <Icon name={file.mimeType.startsWith('image/') ? 'image' : 'paperclip'} size={12} />
                  <span>{file.name}</span><span class="file-size">{formatBytes(file.bytes)}</span><Icon name="close" size={10} />
                </button></li>
              {/each}
            </ul>
          {/if}
          <input class="file-input" type="file" multiple bind:this={attachmentInput} onchange={addFiles} aria-label="添加附件" />
          <div class="composer-tools">
            <button type="button" class="icon-button attach-button" onclick={() => attachmentInput?.click()} disabled={addingFiles}
              title="添加附件" aria-label={addingFiles ? '正在添加附件' : '添加附件'}>
              <Icon name={addingFiles ? 'spinner' : 'paperclip'} size={15} />
            </button>
            <button type="button" class="run-button" class:active={popover === 'run'} bind:this={runButton}
              aria-label="运行设置" aria-expanded={popover === 'run'} aria-controls="run-settings"
              title="运行设置" disabled={!capabilities} onclick={() => togglePopover('run')}>
              <Icon name="settings" size={13} />
              <span>{selectedModel?.name || '运行设置'}{selectedModel && effort ? ` · ${effortLabels[effort] || effort}` : ''}</span>
              {#if selectedSkill}<span class="skill-mark" title={selectedSkill.displayName || selectedSkill.name}><Icon name="spark" size={11} /></span>{/if}
              <Icon name="chevron-down" size={9} />
            </button>
            {#if busy}
              <button type="button" class="stop-button secondary" onclick={stopTurn} disabled={!synchronized || state === 'cancelling' || stopping}>
                <Icon name="stop" size={14} />停止
              </button>
            {:else}
              <button type="submit" class="primary send-button" title="按 Enter 发送" disabled={!canSend}>
                <span>{sending ? '正在发送' : '发送'}</span><Icon name={sending ? 'spinner' : 'arrow-up'} size={14} />
              </button>
            {/if}
          </div>
        </form>

        {#if popover === 'selection'}
          <section class="floating-panel selection-panel" id="canvas-selection" aria-label="当前 Figma 选区">
            <div class="floating-heading"><strong>当前选区</strong><small>{selectionCount} 个图层</small></div>
            <ul>
              {#each selection.nodes as node (node.id)}
                <li>
                  <Icon name={node.type === 'FRAME' ? 'frame' : 'layers'} size={14} />
                  <span title={node.name}>{node.name}</span>
                  <small>{layerLabels[node.type] || '图层'}{#if Number.isFinite(node.width) && Number.isFinite(node.height)} · {Math.round(node.width)} × {Math.round(node.height)}{/if}</small>
                </li>
              {/each}
            </ul>
          </section>
        {:else if popover === 'run'}
          <section class="floating-panel run-panel" id="run-settings" aria-labelledby="run-title">
            <div class="floating-heading">
              <strong id="run-title">运行设置</strong>
              <button type="button" class="secondary" disabled={connecting || refreshing} onclick={() => refreshConnection()}>
                <Icon name={refreshing ? 'spinner' : 'refresh'} size={12} />{refreshing ? '正在刷新' : connected ? '刷新' : '重新连接'}
              </button>
            </div>
            <div class="config-fields">
              <div>
                <label for="run-model">模型</label>
                <select id="run-model" bind:this={firstRunSelect} value={model} onchange={(e) => changeModel(e.currentTarget.value)}>
                  {#each capabilities?.models || [] as m}<option value={m.id}>{m.name}</option>{/each}
                </select>
              </div>
              <div>
                <label for="run-effort">思考深度</label>
                <select id="run-effort" bind:value={effort} disabled={!selectedModel?.efforts?.length}>
                  {#each selectedModel?.efforts || [] as e}<option value={e}>{effortLabels[e] || e}</option>{/each}
                </select>
              </div>
              {#if team?.status === 'missing' && teamConfig && !knowledge}
                <a class="secondary team-install" href={teamConfig.installUrl} target="_blank" rel="noopener noreferrer"
                  onclick={() => teamInstallPending = true}>安装团队技能</a>
              {/if}
              {#if (skills.length || skill) && team?.issue !== 'account_unavailable'}
              <div>
                <label for="run-skill">技能</label>
                <select id="run-skill" bind:value={skill}>
                  <option value="">不指定</option>
                  {#if skill && !skills.some(s => s.name === skill)}<option value={skill} disabled>{skill} · 不可用</option>{/if}
                  {#each skills as s (s.name)}
                    <option value={s.name} disabled={!skillReady(s, team?.status)}>
                      {s.displayName || s.name}{skillReady(s, team?.status) ? '' : ' · 不可用'}
                    </option>
                  {/each}
                </select>
              </div>
              {/if}
              {#if capabilities?.permissionOptions?.length}
                <div>
                  <label for="run-permission">工具权限</label>
                  <select id="run-permission" value={permissionMode} aria-describedby="run-permission-scope" onchange={(e) => changePermissionMode(e.currentTarget.value)}>
                    {#if !capabilities.permissionOptions.some((option: any) => option.value === permissionMode)}
                      <option value={permissionMode} disabled>{permissionLabels[permissionMode] || '原设置'} · 不可用</option>
                    {/if}
                    {#each capabilities.permissionOptions as option}<option value={option.value}>{permissionLabels[option.value] || option.name}</option>{/each}
                  </select>
                </div>
              {/if}
            </div>
            {@render knowledgeControls()}
            {#if teamConfig && connected && capabilities?.teamSkillProtocol !== 1}
              <p class="muted">更新本机连接器后可使用团队技能。</p>
            {:else if teamStatusMessage}
              <p class="muted team-status" role="status">{teamStatusMessage}</p>
            {/if}
            {#if capabilities?.permissionOptions?.length}
              <p class="muted" id="run-permission-scope">下次发送时生效，适用于当前对话中的所有豆包工具。</p>
            {/if}
          </section>
        {/if}
      </footer>
    {/if}
  {/if}
  </div>
</main>



<style>
  :global(*) { box-sizing:border-box; }
  :global(body) {
    margin:0;
    font:13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  }
  main {
    --paper:#111212;
    --surface:#191a1b;
    --raised:#202122;
    --hover:#242526;
    --ink:#f3f2ee;
    --muted:#aaaca9;
    --line:#2c2e2e;
    --line-strong:#4c4e4e;
    --accent:#a5b0ff;
    --accent-wash:#282c45;
    --action:#f0efeb;
    --action-hover:#fff;
    --action-ink:#1a1a19;
    --success:#8bddb4;
    --warning:#f1c880;
    --warning-wash:#272218;
    --warning-line:#664f2a;
    --danger:#ffb1a9;
    --danger-wash:#2c1c1d;
    --danger-line:#683d39;
    --art:#161819;
    --art-dot:#313436;
    --art-guide:#363b4c;
    --art-register:#686d77;
    --art-echo:#525977;
    --art-plane:#1d2026;
    --floating-shadow:0 12px 32px #0006;
    display:flex;
    flex-direction:column;
    height:100vh;
    height:100dvh;
    overflow:hidden;
    color:var(--ink);
    background:var(--paper);
    color-scheme:dark;
  }
  :global(.figma-light) main {
    --paper:#f7f6f3;
    --surface:#fdfcfa;
    --raised:#fff;
    --hover:#ecebe7;
    --ink:#202122;
    --muted:#555956;
    --line:#ddded9;
    --line-strong:#b8bcb8;
    --accent:#3f50a8;
    --accent-wash:#e8eafa;
    --action:#242627;
    --action-hover:#393b3c;
    --action-ink:#fff;
    --success:#23714d;
    --warning:#755016;
    --warning-wash:#fbf1df;
    --warning-line:#e0c899;
    --danger:#a43228;
    --danger-wash:#fbeeea;
    --danger-line:#e6b8ae;
    --art:#eaece8;
    --art-dot:#bfc4bf;
    --art-guide:#c3c9d5;
    --art-register:#7d8487;
    --art-echo:#a6aec1;
    --art-plane:#f5f6f4;
    --floating-shadow:0 12px 30px #292c2826;
    color-scheme:light;
  }
  :global(main :focus-visible) { outline:2px solid var(--accent); outline-offset:2px; }
  :global(main button), input, textarea, select { font:inherit; }
  :global(main button) {
    color:inherit;
    border:1px solid transparent;
    background:transparent;
    border-radius:6px;
    cursor:pointer;
    transition:background-color 140ms ease, border-color 140ms ease, color 140ms ease;
  }
  :global(main button:disabled) { cursor:default; }
  :global(main svg) { flex:none; }
  :global(main svg.spinning) { animation:spin .9s linear infinite; }
  @keyframes spin { to { transform:rotate(360deg); } }

  .workspace { display:flex; flex:1; min-height:0; flex-direction:column; }
  .workspace[hidden] { display:none; }
  .collapsed-bar {
    display:flex;
    align-items:center;
    gap:7px;
    min-height:0;
    margin:3px;
    padding:4px 7px;
    color:var(--ink);
  }
  .collapsed-bar:hover { background:var(--hover); }
  .collapsed-bar img { border-radius:4px; flex:none; }
  .collapsed-status { display:flex; align-items:center; gap:5px; min-width:0; font-size:12px; }
  .collapsed-status.attention { color:var(--warning); }
  .status-lines { display:grid; line-height:1.2; }
  .collapsed-status .status-lines { text-align:left; }
  .collapsed-status .compact { font-size:11px; }
  .restore-chevron { display:flex; margin-left:auto; transform:rotate(180deg); }

  .masthead, .conversation-bar, .header-actions, .brand { display:flex; align-items:center; }
  .masthead {
    justify-content:space-between;
    gap:12px;
    flex:none;
    padding:12px 16px;
    border-bottom:1px solid var(--line);
  }
  .brand { gap:10px; min-width:0; }
  .brand img { flex:none; border-radius:6px; }
  .brand strong { font-size:14px; letter-spacing:-.025em; font-weight:650; }
  .header-actions { gap:9px; }
  .connection { display:inline-flex; align-items:center; gap:5px; color:var(--muted); font-size:11px; white-space:nowrap; }
  .signal { width:6px; height:6px; border:1px solid currentColor; border-radius:50%; }
  .online .signal { background:var(--success); border-color:var(--success); }
  .pending .signal { background:var(--warning); border-color:var(--warning); }

  .icon-button {
    width:30px;
    height:30px;
    flex:none;
    display:inline-grid;
    place-items:center;
    padding:0;
    color:var(--muted);
  }
  .icon-button:hover:not(:disabled), .active { color:var(--ink); background:var(--hover); }
  .update-available { position:relative; }
  .update-available::after {
    content:''; position:absolute; top:2px; right:2px; width:7px; height:7px;
    background:var(--accent); border:2px solid var(--paper); border-radius:50%;
  }
  .icon-button:disabled { opacity:.5; }
  .conversation-bar {
    flex:none;
    gap:8px;
    padding:8px 16px;
    border-bottom:1px solid var(--line);
  }
  .conversation, .new-chat, .run-button, .primary, .secondary {
    display:inline-flex;
    align-items:center;
    justify-content:center;
    gap:6px;
    min-height:30px;
    padding:4px 9px;
    font-size:12px;
    line-height:1.4;
  }
  .conversation { min-width:0; max-width:100%; justify-content:start; margin-right:auto; padding-inline:7px; }
  .conversation span, .run-button > span:first-of-type { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .conversation > :global(svg), .new-chat > :global(svg) { color:var(--muted); }
  .conversation:hover, .new-chat:hover:not(:disabled), .run-button:hover:not(:disabled) { background:var(--hover); }
  .new-chat { flex:none; border-color:var(--line); }
  .new-chat:disabled, .secondary:disabled { opacity:.55; }

  .primary { background:var(--action); border-color:var(--action); color:var(--action-ink); font-weight:600; }
  .primary:hover:not(:disabled) { background:var(--action-hover); border-color:var(--action-hover); }
  .primary:disabled { background:var(--hover); border-color:var(--line); color:var(--muted); }
  .secondary { background:var(--surface); border-color:var(--line); }
  .secondary:hover:not(:disabled) { background:var(--hover); border-color:var(--line-strong); }

  .page { flex:1; min-height:0; overflow:auto; padding:18px 16px 24px; }
  .page-heading { display:flex; justify-content:space-between; align-items:center; margin-bottom:14px; gap:8px; }
  .page-heading h1 { margin:0; font-size:21px; font-weight:650; letter-spacing:-.04em; }
  .page-heading h1:focus { outline:none; }
  .panel { border:1px solid var(--line); border-radius:8px; background:var(--surface); padding:14px; }
  .panel + .panel { margin-top:10px; }
  .pairing { display:grid; gap:8px; }
  .pairing label { font-weight:600; }
  .pairing p, .services p { margin:0; color:var(--muted); font-size:12px; }
  .pairing input, .config-fields select {
    width:100%;
    min-width:0;
    min-height:32px;
    padding:5px 8px;
    color:var(--ink);
    background:var(--paper);
    border:1px solid var(--line-strong);
    border-radius:5px;
  }
  .pairing button { justify-self:start; margin-top:3px; }
  .pairing input::placeholder, textarea::placeholder { color:var(--muted); opacity:1; }
  .services dl { display:grid; gap:9px; margin:0 0 12px; }
  .services dl > div { display:flex; justify-content:space-between; gap:8px; }
  .services dd { margin:0; color:var(--muted); overflow-wrap:anywhere; text-align:right; }
  .services dd :is(button, .update-status) { margin-inline-start:6px; }
  .services p { margin-bottom:12px; }
  .update-feedback, .helper-help { margin-bottom:12px; }
  .update-feedback p { margin-bottom:6px; }
  .helper-help summary { cursor:pointer; color:var(--muted); font-size:12px; }
  .helper-help[open] summary { margin-bottom:6px; }
  .text-action { color:var(--accent); background:none; border:0; font:inherit; font-size:12px; cursor:pointer; }

  .muted { color:var(--muted); font-size:12px; }

  .history-list { display:grid; gap:6px; list-style:none; margin:0; padding:0; }
  .history-entry {
    display:flex;
    text-align:left;
    align-items:center;
    gap:9px;
    width:100%;
    min-height:56px;
    padding:7px 9px;
    border:1px solid var(--line);
    background:var(--surface);
  }
  .history-entry:hover:not(:disabled), .history-entry[aria-current='true'] { border-color:var(--line-strong); background:var(--hover); }
  .history-icon { display:grid; place-items:center; flex:none; width:28px; height:28px; border-radius:4px; color:var(--muted); }
  .history-entry[aria-current='true'] .history-icon, .history-entry > :global(svg) { color:var(--accent); }
  .history-description { display:grid; flex:1; min-width:0; }
  .history-description strong { font-size:12px; font-weight:600; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .history-description small, .history-state { color:var(--muted); font-size:11px; }
  .history-state { text-align:right; max-width:44%; }
  .history-state.working { color:var(--accent); }
  .sr-only { position:absolute; width:1px; height:1px; padding:0; overflow:hidden; clip-path:inset(50%); white-space:nowrap; }

  .notice, .connection-banner {
    display:flex;
    align-items:center;
    justify-content:space-between;
    gap:8px;
    margin:8px 16px 0;
    padding:5px 6px 5px 9px;
    border:1px solid var(--danger-line);
    border-radius:6px;
    color:var(--danger);
    background:var(--danger-wash);
    font-size:12px;
    overflow-wrap:anywhere;
  }
  .notice span { max-height:74px; overflow:auto; }
  .notice .icon-button { width:25px; height:25px; color:inherit; }
  .connection-banner { color:var(--warning); background:var(--warning-wash); border-color:var(--warning-line); }

  .chat-space { display:flex; flex:1; min-height:0; position:relative; }
  .messages {
    display:flex;
    flex:1;
    flex-direction:column;
    min-width:0;
    overflow:auto;
    padding:14px 16px;
    scrollbar-width:thin;
    scrollbar-color:var(--line-strong) transparent;
  }
  .loading { display:flex; justify-content:center; align-items:center; gap:7px; margin:auto; color:var(--muted); }
  .transcript { width:100%; max-width:560px; margin-inline:auto; display:grid; gap:10px; }
  article { min-width:0; overflow-wrap:anywhere; }
  .user {
    justify-self:end;
    min-width:0;
    max-width:88%;
    padding:9px 11px;
    border:1px solid var(--line);
    border-radius:8px 8px 2px 8px;
    background:var(--raised);
  }
  .author, .source { display:flex; align-items:center; gap:6px; }
  .author { margin-bottom:6px; font-size:12px; }
  .author img { border-radius:4px; }
  .source {
    color:var(--accent);
    font-size:11px;
    margin-bottom:5px;
  }
  .source span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .reply-body, .output-images, .output-files { display:grid; gap:7px; }
  .output-images.grid { grid-template-columns:repeat(2, minmax(0, 1fr)); }
  .output-files { justify-items:start; }
  .reply-status { display:grid; gap:3px; color:var(--muted); font-size:12px; }
  .reply-status.attention > strong { color:var(--warning); }
  .canvas-results { display:grid; justify-items:start; gap:5px; font-size:12px; min-width:0; }
  .canvas-result { margin:0; color:var(--muted); }
  .canvas-results details { max-width:100%; padding:3px 0; color:var(--muted); }
  .canvas-results summary { width:fit-content; min-height:26px; padding:4px 0; }
  .canvas-results ul { display:flex; flex-wrap:wrap; gap:5px; margin:3px 0 0; padding:0; list-style:none; }
  .canvas-results li { min-width:0; max-width:100%; }
  summary { cursor:pointer; }
  .permission-content { display:grid; gap:7px; min-width:0; overflow-wrap:anywhere; }
  .permission-content h2 { margin:0; font-size:16px; font-weight:680; line-height:1.43; }
  .permission-content p { margin:0; }
  .permission-content details { font-size:11px; }
  .permission-content pre {
    margin:0;
    max-height:130px;
    overflow:auto;
    padding:7px;
    color:var(--ink);
    background:var(--surface);
    border-radius:4px;
    white-space:pre-wrap;
    font-size:11px;
  }
  .error { padding:8px 10px; color:var(--danger); border:1px solid var(--danger-line); background:var(--danger-wash); border-radius:6px; font-size:12px; }
  .jump { position:absolute; z-index:1; right:22px; bottom:8px; box-shadow:var(--floating-shadow); }

  footer {
    position:relative;
    flex:none;
    padding:7px 16px 13px;
    border-top:1px solid var(--line);
    background:var(--paper);
  }
  .turn-status, .canvas-context { display:flex; align-items:center; gap:6px; min-width:0; }
  .answering > :is(.canvas-context, .context-warning, .composer, .floating-panel) { display:none; }
  .answer-actions { display:flex; align-items:center; }
  .turn-status { color:var(--accent); font-size:12px; min-height:25px; padding-left:2px; }
  .turn-status.attention, .context-warning { color:var(--warning); }
  .canvas-context { padding:0 1px 5px; color:var(--muted); }
  .canvas-context.has-selection > :global(svg) { color:var(--accent); }
  .canvas-context.over-limit > :global(svg) { color:var(--warning); }
  .canvas-name { max-width:52%; min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; font-size:11px; }
  .context-button {
    display:flex;
    align-items:center;
    gap:5px;
    min-width:0;
    min-height:26px;
    margin-left:auto;
    padding:2px 6px;
    color:var(--accent);
    background:var(--accent-wash);
    font-size:11px;
  }
  .context-button span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .context-button:hover:not(:disabled), .context-button[aria-expanded='true'] { border-color:var(--accent); }
  .context-button:disabled { color:var(--muted); background:transparent; padding-right:0; }
  .context-warning { margin:0 0 6px; font-size:11px; }
  .composer {
    display:grid;
    grid-template-columns:minmax(0, 1fr);
    border:1px solid var(--line-strong);
    border-radius:8px;
    background:var(--surface);
  }
  .composer:focus-within { border-color:var(--accent); }
  textarea {
    display:block;
    width:100%;
    height:59px;
    resize:none;
    padding:9px 10px 4px;
    border:0;
    border-radius:8px 8px 0 0;
    color:var(--ink);
    background:transparent;
    line-height:1.55;
  }
  textarea:focus-visible { outline:none; }
  .file-input { display:none; }
  .attachments {
    display:flex;
    flex-wrap:wrap;
    max-height:66px;
    overflow:auto;
    gap:4px;
    margin:0;
    padding:4px 7px;
    list-style:none;
  }
  .attachments li { min-width:0; max-width:100%; }
  .attachments button {
    display:flex;
    align-items:center;
    gap:5px;
    min-width:0;
    max-width:100%;
    min-height:24px;
    padding:2px 5px;
    background:var(--raised);
    border-color:var(--line);
    font-size:11px;
  }
  .attachments button:hover { border-color:var(--line-strong); }
  .attachments span { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .file-size { flex:none; color:var(--muted); }
  .attachments :global(svg) { color:var(--muted); }
  .composer-tools { display:flex; align-items:center; gap:5px; min-width:0; padding:6px; }
  .attach-button { border-color:var(--line); }
  .knowledge-controls { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-top:8px; }
  .run-button { min-width:0; justify-content:start; color:var(--muted); padding-inline:6px; }
  .skill-mark { display:flex; color:var(--accent); }
  .run-button:disabled { opacity:.55; }
  .send-button, .stop-button { flex:none; margin-left:auto; min-width:62px; }
  .send-button { gap:5px; }
  .stop-button:not(:disabled) { color:var(--warning); border-color:var(--warning-line); }

  .floating-panel {
    position:absolute;
    z-index:2;
    inset:auto 16px calc(100% + 5px);
    max-height:min(250px, max(116px, calc(100dvh - 255px)));
    overflow:auto;
    padding:10px;
    border:1px solid var(--line-strong);
    border-radius:8px;
    background:var(--raised);
    box-shadow:var(--floating-shadow);
  }
  .floating-heading { display:flex; justify-content:space-between; align-items:baseline; gap:8px; margin:0 0 8px; }
  .floating-heading small, .selection-panel small { color:var(--muted); font-size:11px; }
  .selection-panel ul { display:grid; gap:4px; margin:0; padding:0; list-style:none; }
  .selection-panel li {
    display:flex;
    align-items:center;
    gap:6px;
    min-height:28px;
    padding:3px 5px;
    border-bottom:1px solid var(--line);
    font-size:12px;
  }
  .selection-panel li > span { flex:1; min-width:0; overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
  .selection-panel li > :global(svg) { color:var(--accent); }
  .selection-panel li small { max-width:52%; text-align:right; }
  .config-fields { display:grid; gap:6px; }
  .config-fields > div { display:grid; grid-template-columns:64px minmax(0,1fr); align-items:center; gap:8px; font-size:12px; }
  .config-fields select { height:30px; min-height:30px; }
  .team-install { justify-self:start; border:1px solid var(--line); border-radius:6px; color:inherit; text-decoration:none; }
  .run-panel .floating-heading { align-items:center; }
  .run-panel p { margin:8px 0 0; }

  @media (max-width:340px) {
    .masthead, .conversation-bar { padding-inline:12px; }
    .page, .messages, footer { padding-inline:12px; }
    .notice, .connection-banner { margin-inline:12px; }
    .floating-panel { inset-inline:12px; }
    .header-actions { gap:3px; }
    .brand { gap:6px; }
  }
  @media (max-height:460px) {
    .masthead { padding-block:7px; }
    .conversation-bar { padding-block:5px; }
    .messages { padding-block:8px; }
    footer { padding-bottom:7px; }
    textarea { height:49px; }
  }
  @media (prefers-reduced-motion:reduce) {
    :global(main button) { transition:none; }
    :global(main svg.spinning) { animation:none; }
  }
</style>
