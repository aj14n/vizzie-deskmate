<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
  import { formatBytes } from './reply-assets.js';
  import { makeId } from '../utils';
  import '../v7.css';
  import { icon, mark } from '../v7-icons.js';
  import { panelSkills } from '../v7-catalog.js';
  import { createMotion, miniStatus } from '../v7-motion.js';
  import { receivePlacement } from '../doubao-placement.js';
  import DoubaoWelcome from './DoubaoWelcome.svelte';
  import DoubaoSkillList from './DoubaoSkillList.svelte';
  import DoubaoRun from './DoubaoRun.svelte';
  import DoubaoEditor from './DoubaoEditor.svelte';
  import DoubaoTopology from './DoubaoTopology.svelte';
  import DoubaoMessages from './DoubaoMessages.svelte';
  import DoubaoUpdateInteractions from './DoubaoUpdateInteractions.svelte';
  import { MAX_ASSET_BYTES, MAX_INPUT_BYTES } from '../../bridge/doubao-operation-contract.js';
  import { doubaoReplies } from '../../bridge/doubao-reply.js';
  import { blankDraft, clearInput, hasInput, hasSubmission, matchesDraft, mergeHistory,
    needsRecovery, rememberEvents, restoreInput } from '../doubao-session.js';
  import { copyRepairInstruction, hasUpdateDestination, openUpdateDestination } from '../doubao-update-help.js';
  import PanelSetup from './PanelSetup.svelte';
  import { setupRoute } from '../doubao-panel-setup.js';
  import DoubaoSetup from './DoubaoSetup.svelte';
  import { claimSetup, createSetup, setupChallenge, validSetup } from '../doubao-onboarding.js';
  import { updateFeedback, updateIssue } from './connector-update-feedback.js';
  import { downloadMigrationHelper } from '../doubao-migration.js';
  import { hasNewerRelease, parseConnectorCatalog, retryableConnectorFailure } from '../doubao-updates.js';
  import { applySkillMinimum, readTeamConfig } from '../doubao-team-config.js';
  import { PLUGIN_ID, CONNECTOR_PORT, MAC_INSTALLER } from '../doubao-plugin-config.js';

  type View = 'setup' | 'chat' | 'skills' | 'settings';
  type Popover = 'selection' | 'run' | 'skills';
  type Connection = 'initial' | 'unpaired' | 'connecting' | 'online' | 'offline' | 'reconnecting' | 'incompatible';
  type Synchronization = 'syncing' | 'retrying' | 'synced';
  type Session = { events: any[]; pending: Map<number, any>; state: string; stateSeq: number; draft: Draft };
  type SyncRun = { request?: AbortController; timer?: ReturnType<typeof setTimeout> };
  type Attachment = { id: string; name: string; mimeType: string; bytes: number; data: string };
  type Attempt = {
    requestId: string; prompt: string; skill?: string; skillOffset?: number; attachments: Attachment[];
    pageId: string; fileKey: string; detached: boolean;
  };
  type Draft = {
    prompt: string; skill?: string; skillOffset?: number; attachments: Attachment[]; permissionMode?: string;
    sending?: symbol; addingFiles?: boolean; stopping?: string; permission?: string; issue?: string;
    answers?: Map<string, any>; readTop?: number; composing?: boolean;
    submitted?: Attempt; rejected?: Record<string,Attempt>; historyOnly?: boolean;
    detached?: boolean; selectionFailed?: boolean; restored?: string[]; attempt?: Attempt; retry?: Attempt; targetWarning?: {message:string; token:string};
  };
  type TeamSkill = { name: string; displayName?: string; available: boolean; verified: boolean; packageHash?: string };

  const pluginName = 'Vizzie Deskmate Local 设计同桌';
  const base = `http://localhost:${CONNECTOR_PORT}`;
  const teamConfig = readTeamConfig(document);
  const teamPlugin = document.querySelector<HTMLMetaElement>('meta[name=vizzie-team-plugin]')?.content;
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
    incomplete: '回复未完成', refused: '豆包未接受这项请求',
  };
  function replyStatusLabel(outcome?: ReturnType<typeof latestTurnOutcome>) {
    return replyLabels[outcome?.reply ?? ''];
  }
  const effortLabels: Record<string, string> = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };
  const layerLabels: Record<string, string> = {
    FRAME: '画框', COMPONENT: '组件', COMPONENT_SET: '组件集', INSTANCE: '实例', GROUP: '编组',
    TEXT: '文字', RECTANGLE: '矩形', ELLIPSE: '椭圆', VECTOR: '矢量', SECTION: '分区',
    LINE: '直线', STAR: '星形', POLYGON: '多边形', BOOLEAN_OPERATION: '布尔图形', TEXT_PATH: '路径文字', SLICE: '切片',
  };

  let token = $state(''), chatId = $state('');
  type Route = 'connector' | 'helper' | 'install' | 'assistant';
  type Setup = { verifier: string; expiresAt: number; panel?: Route };
  const mac = CONNECTOR_PORT === 4322 && typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform);
  let route = $state<Route>();
  let detecting = $state(mac);
  let loginUpdate: string | undefined;
  let alternateSetup = $state(false);
  let setup = $state.raw<Setup | undefined>();
  let setupExpired = $state(false);
  let approvalFile = $state('');
  let syncDelayed = $state(false);
  let setupCanvas = $state<HTMLCanvasElement>();
  let view = $state<View>('chat'), popover = $state<Popover | null>(null);
  let connection = $state<Connection>('initial'), error = $state('');
  let synchronization = $state<Synchronization>('syncing');
  let capabilities = $state<any>(null), chats = $state<any[]>([]);
  type ReplyFile = { id: string; name: string; bytes: number; reference: number };
  let fileIndex = $state<{ chatId: string; token: string; through: string; files: Record<string, ReplyFile[]> }>();
  let fileIndexFailed = $state(false), fileRetry = $state(0);
  function retryFiles() { fileRetry++; }
  let executionOpen = $state<Record<string, boolean>>({});
  let selection = $state<any>(null), model = $state(''), effort = $state('medium');
  let savedPermissionMode = $state('ask_always');
  let sessions = $state<Record<string, Session>>({});
  const session = $derived(sessions[chatId]);
  const events = $derived(session?.events ?? []);
  const state = $derived(session?.state ?? 'idle');
  const draft = $derived(session?.draft);
  let refreshing = $state(false);
  let teamRefreshPending = false;
  let skillSyncRequest = $state.raw<AbortController>();
  let skillSyncError = $state('');
  let lastNativeRefresh = 0;
  let nativeSettleTimer = $state.raw<ReturnType<typeof setTimeout> | undefined>();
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
    backgroundUpdate?: boolean; canRepair?: boolean; startupIssue?: string; attemptId?: string; failureCount?: number; missingBytes?: number };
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
  const copiedUpdateHelp = '修复指令已复制';
  let catalogMessage = $state(''), storageOpened = $state(false);
  let updateRead: Promise<boolean | undefined> | undefined, updateRevision = 0;
  let installed = $state({ connector: '', manifest: false });
  let releaseError = $state(false), checkingReleases = $state(false);
  let checkedAt = 0, inventoryRevision = 0, readingInventory = 0;
  let linkIssue = $state<'' | 'connector' | 'doubao' | 'authorization' | 'account'>('');
  const awaitingService = $derived(linkIssue === 'connector' || linkIssue === 'doubao');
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
  const needsMigration = $derived(!!token && !!installed.connector && !canCheckReleases() && !connectorAhead);
  const connectorOffline = $derived(!!token && linkIssue === 'connector' && (connection === 'offline' || connection === 'reconnecting'));
  const recoveryVersion = $derived(releases.connector?.version);
  const failure = $derived.by(() => {
    if (updating) return null;
    if (helperFailed || actionIssue || updateIncomplete) return { phase: 'failed', version: repairFor?.version || recoveryVersion, issue: helperFailed ? 'repair' : actionIssue || 'local_problem', missingBytes: repairFor?.missingBytes };
    if (migrationTarget || updater === 'legacy' || connectorUpdate.phase !== 'failed') return null;
    if (reviewedCatalog && connectorUpdate.version !== releases.connector?.version) return null;
    return connectorUpdate;
  });
  const canRepair = $derived(connectorUpdate.canRepair === true && !!installed.connector && recoveryVersion === installed.connector);
  const autoTarget = $derived(availableUpdate?.version || (canRepair && connectorUpdate.startupIssue === 'doubao_upgrade'
    && linkIssue === 'doubao' ? recoveryVersion : undefined));
  const autoEnabled = $derived(CONNECTOR_PORT === 4322 && connectorUpdate.backgroundUpdate !== false && !connectorAhead);
  const retryPending = $derived(autoEnabled && !!availableUpdate && failure === connectorUpdate && retryableConnectorFailure(connectorUpdate));
  const feedback = $derived(!retryPending && failure && updateFeedback(failure, hasUpdateDestination));
  const assistantFallback = $derived(token && recoveryVersion && !feedback && recoveryNeeded);
  const needsHelper = $derived(needsMigration || updater === 'legacy' && !!availableUpdate);
  const hasUpdate = $derived(needsHelper || recoveryNeeded || !!feedback || !!updateNotice || connectorAhead);
  const switching = $derived(connectorUpdate.phase === 'installing' || verifyingUpdate);
  let minimized = $state(false), resizingPanel = $state(false);
  let openingChat = $state(''), creatingChat = $state(false);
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
  let otherExpanded = $state(false);
  let drawer = $state(false), query = $state(''), tier = $state('all');
  let favorites = $state<string[]>([]), preview = $state<string | null>(null);
  let renaming = $state(''), renameInput = $state<HTMLInputElement>();
  let toastText = $state(''), toastSerial = $state(0);
  let refreshBusy = $state(false), detectedVersion = $state('');

  let socket: WebSocket | null = null, reconnect: ReturnType<typeof setTimeout> | null = null, disposed = false;
  let viewGeneration = 0, socketGeneration = 0, executorProtocol = 0;
  let pagedReads = 0, executorReceiptLookup = 0, receiptLookup: { id: string; socket: WebSocket } | undefined;
  let syncRun: SyncRun | undefined, cachePairing: string | undefined, accountScope: string | undefined;
  const nativeInitId = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  let nativeSender: { source: MessageEventSource | null; origin: string } | undefined;
  const snapshots = new Map<string, { resolve: (s: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  const sendNative = (message: any) => parent.postMessage({ pluginId: PLUGIN_ID, pluginMessage: message }, 'https://www.figma.com');

  const busy = $derived(activeStates.includes(state));
  const connected = $derived(connection === 'online');
  const synchronized = $derived(connected && synchronization === 'synced');
  const connecting = $derived(connection === 'connecting' || connection === 'initial');
  const connectionLabel = $derived(linkIssue === 'doubao' ? '等待豆包' : connection === 'incompatible' ? '版本不兼容' : connected
    ? synchronization === 'synced' ? '已连接' : '正在同步'
    : awaitingService || connection === 'reconnecting' ? '正在重连' : connecting ? '正在连接' : setup ? '等待连接' : '未连接');
  const selectedModel = $derived(capabilities?.models?.find((m: any) => m.id === model));
  const team = $derived(connected && teamConfig && capabilities?.teamSkillProtocol === 1 ? capabilities.team : undefined);
  const teamStatusMessage = $derived(teamGuidance(team));
  const skills = $derived(panelSkills(teamSkills(team).map(s => ({scope:'plugin', ...s})))
    .map(s => ({...s, ready: skillReady(s, team?.status)})));
  const hasSkills = $derived(skills.some(s => s.ready));
  const showTeamGuide = $derived(teamConfig?.enterpriseOnly && !hasSkills && !!team);
  const selectedSkill = $derived(skills.find(s => s.name === skill && s.ready));
  const teamVersion = $derived(team?.packages?.length === 1 ? team.packages[0].version : undefined);
  const selectionCount = $derived(selection?.total ?? selection?.nodes?.length ?? 0);
  const selectionTitle = $derived(selectionCount === 1 ? selection.nodes[0]?.name || '1 个图层' : selectionCount ? `${selectionCount} 个图层` : '未选中图层');
  const waitingElsewhere = $derived(chats.filter(chat => chat.id !== chatId && chat.state?.startsWith('waiting_')));
  const anyBusy = $derived(busy || chats.some(chat => activeStates.includes(chat.state)));
  const chatTitle = $derived(chats.find(c => c.id === chatId)?.title || '新对话');
  const activeRequestId = $derived(busy ? events.findLast(event => event.kind === 'user')?.requestId : undefined);
  const addingFiles = $derived(!!draft?.addingFiles);
  const sending = $derived(!!draft?.sending);
  const pendingInput = $derived(Object.values(sessions).some(({ draft }) => draft.sending || draft.addingFiles));
  const stopping = $derived(!!activeRequestId && draft?.stopping === activeRequestId);
  const sendingPermission = $derived(draft?.permission || '');
  // The user bubble already shows this message during preparation. Keep the
  // original draft off screen until dispatch succeeds or preparation fails.
  const inputDraft = $derived(state === 'connecting' && draft?.attempt ? undefined : draft);
  const selectionOverflow = $derived(selectionCount > 12 && !draft?.detached);
  const skill = $derived(draft?.skill || '');
  const permissionMode = $derived(draft?.permissionMode ?? savedPermissionMode);
  const canSend = $derived(!draft?.historyOnly && synchronized && !linkIssue && !switching && !busy && !sending && !addingFiles && !openingChat && !selectionOverflow && (!skill || !!selectedSkill) && !!selectedModel &&
    !!draft && !!(draft.prompt.trim() || skill || draft.attachments.length));

  function teamSkills(team: any): TeamSkill[] {
    return ['ready', 'partial', 'unavailable', 'version_mismatch'].includes(team?.status) && team.packages?.length === 1
      ? team.packages[0].skills || []
      : [];
  }

  function skillReady(s: TeamSkill, packageStatus?: string) {
    return (packageStatus === 'ready' || packageStatus === 'partial') && s.available && s.verified;
  }

  function hasUnloadedTeamSkills(next: any) {
    if (!teamConfig || next?.teamSkillProtocol !== 1) return false;
    if (next.team?.nativeUpdates && ['missing', 'unavailable', 'outdated', 'version_mismatch'].includes(next.team.status)) return true;
    return teamSkills(next.team).some(skill => !skill.available);
  }

  function awaitingNativeSkills(team: any) {
    return team?.nativeUpdates && (!team.issue || team.issue === 'syncing' || team.issue === 'disabled')
      && ['missing', 'unavailable', 'version_mismatch'].includes(team.status);
  }

  function canSyncTeam(next: any) {
    const team = next?.team;
    return teamConfig?.enterpriseOnly && next?.teamSyncProtocol === 1 && team?.nativeUpdates &&
      (team.status === 'missing' || team.status === 'unavailable' && (!team.issue || ['disabled', 'syncing'].includes(team.issue)));
  }

  function teamGuidance(team: any) {
    if (teamConfig && connection === 'reconnecting') return '连接中断，重连后会自动加载团队技能。';
    if (team?.packages?.[0]?.source === 'preview') return '本地联调 · ' + team.packages[0].version;
    switch (team?.status) {
      case 'outdated': return team.message;
      case 'missing': return '暂未检测到团队技能。请在豆包工作左侧「插件·技能」中安装或启用团队插件，再回到「全部技能」同步。';
      case 'ambiguous': return '请在豆包工作的插件管理中只保留一个团队插件版本，再点「刷新」。';
      case 'incompatible': return '请在豆包工作中更新团队插件，再点「刷新」。';
      case 'version_mismatch': return '请在豆包工作中更新团队插件并新建对话，再点「刷新」。';
      case 'unavailable':
        switch (team.issue) {
          case 'config_conflict': return '团队配置不一致，请联系管理员检查组织插件版本。';
          case 'connector_update': return '连接器更新后会自动加载团队技能。请在「连接设置」查看进度。';
          case 'account_unavailable': return '暂时无法确认豆包账号。请确认已登录豆包工作，再点「刷新」。';
          case 'permission': return '当前账号没有团队插件权限，请联系管理员开通后刷新。';
          case 'local_access': return '请检查本机连接器对豆包工作技能目录的读取权限，再点「刷新」。';
          case 'disabled': return '团队插件已停用，请在豆包工作左侧「插件·技能」中启用后刷新。';
          case 'syncing': return '豆包工作正在同步团队技能，请稍后刷新。';
          case 'source_conflict': return '技能来源与团队插件不符，请联系管理员核对后刷新。';
          default: return '请在豆包工作中启用团队插件，再回到「全部技能」同步。';
        }
      default: return '';
    }
  }

  const replies = $derived(doubaoReplies(events, state,
    fileIndex?.chatId === chatId && fileIndex.token === token ? fileIndex.files : {}));
  // Only suppress a confirmed non-dispatch that this panel restored in full.
  // Keep the journal intact so reopening without that draft still shows it.
  const messages = $derived(replies.filter(reply =>
    reply.outcome?.reply !== 'not_sent' || !draft?.restored?.includes(reply.requestId)));
  const failedDraft = $derived(draft?.retry && matchesDraft(draft, draft.retry)
    ? replies.find(reply => reply.requestId === draft.retry?.requestId && reply.outcome?.reply === 'not_sent')
    : undefined);
  const welcome = $derived(!messages.length && !busy);
  const processing = $derived(busy && state !== 'waiting_permission' && state !== 'waiting_input');
  const miniState = $derived(!connected ? (token ? 'interrupted' : 'idle') : state.startsWith('waiting_') ? state
    : waitingElsewhere[0]?.state ?? (anyBusy ? 'running' : state));
  const mini = $derived(miniStatus(miniState));
  const modelTitle = $derived((selectedModel?.name || selectedModel?.id || '暂无模型') +
    (selectedModel?.efforts?.includes(effort) ? ' · ' + (effortLabels[effort] || effort) : ''));
  const pending = $derived(awaitingService || connecting || connection === 'reconnecting' || switching || (connected && !synchronized));
  const upgradingToConnect = $derived(connection === 'incompatible' && autoEnabled && !hasUpdate
    && (checkingReleases || !!availableUpdate || updating));
  const topoLabel = $derived(verifyingUpdate ? '正在重新连接' :
    linkIssue === 'account' ? '豆包账号已切换' : linkIssue === 'authorization' ? '连接授权已失效' :
    linkIssue === 'doubao' ? '等待豆包工作就绪' : linkIssue === 'connector' ? '正在重连本机连接器' :
    upgradingToConnect ? '正在更新设计同桌…' : switching ? '正在更新连接器' :
    pending ? '正在连接豆包工作' : connected ? '已连接豆包工作' : connection === 'incompatible' ? '版本不兼容' :
    detectedVersion ? '等待授权' : '未检测到连接器');
  const pageTitle = $derived([selection?.fileName, selection?.pageName].filter(Boolean).join(' / '));
  const interactionTurnActive = $derived(['running', 'waiting_permission', 'waiting_input'].includes(state));
  const filesThrough = $derived(messages.some((turn: any) => turn.fileReferences.length)
    ? [messages.findLast((turn: any) => turn.done)?.requestId, events.findLast(event => event.kind === 'native_history')?.seq].filter(Boolean).join('/') : undefined);
  const fileIndexReady = $derived(!!fileIndex && fileIndex.chatId === chatId && fileIndex.token === token && fileIndex.through === filesThrough);

  $effect(loadFiles);
  function loadFiles() {
    const id = chatId, pairing = token, through = filesThrough;
    fileRetry;
    fileIndexFailed = false;
    if (!id || !pairing || !connected || linkIssue || !through || view !== 'chat') return;
    let active = true;
    let request: AbortController, timer: ReturnType<typeof setTimeout>;
    async function readFiles(retry: boolean) {
      request = new AbortController();
      const timeout = setTimeout(() => request.abort(), syncReadTimeout);
      try {
        const files = await api('/chats/' + id + '/files', undefined, request.signal);
        if (active) fileIndex = { chatId: id, token: pairing, through, files };
      } catch (e: any) {
        if (!active || handleAccountIssue(e)) return;
        if (retry && e?.status !== 401) timer = setTimeout(() => readFiles(false), 800);
        else fileIndexFailed = true;
      } finally {
        clearTimeout(timeout);
      }
    }
    void readFiles(true);
    return () => { active = false; request.abort(); clearTimeout(timer); };
  }

  function openNode(fileKey: string, nodeId: string) {
    error = '';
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
      if (waitingElsewhere.length && !state.startsWith('waiting_')) drawer = true;
      refreshTeamOnReturn();
      await tick();
      if (follow) await scrollToLatest();
      minimizeButton?.focus();
    }
  }

  async function api(route: string, body?: any, signal?: AbortSignal, scoped = false) {
    let response: Response;
    const connectionError = route.endsWith('/turn')
      ? '暂时无法确认发送结果，正在重新连接。'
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
    if (response.status === 401) throw Object.assign(Error('连接授权已失效，请在连接设置中重新授权。'), { status: 401 });
    let result;
    try {
      result = await response.json();
    } catch {
      throw Object.assign(Error(route.endsWith('/turn')
        ? '暂时无法确认发送结果。' : '无法读取连接程序的回复，请重新连接。'), { status: response.status, network: true });
    }
    if (!response.ok) throw Object.assign(Error(result?.error || '操作未完成，请查看连接状态。'), { status: response.status, issue: result?.issue, code: result?.code, historyOnly: result?.historyOnly, missingBytes: result?.missingBytes, confirmTarget: result?.confirmTarget });
    return result;
  }

  async function readCapabilities(current: () => boolean, negotiate = false) {
    const scoped = !!teamConfig && !negotiate && connected && capabilities?.teamSkillProtocol === 1;
    const signal = AbortSignal.timeout(syncReadTimeout);
    const next = await api('/capabilities', undefined, signal, scoped);
    if (current() && negotiate) recordInstalled(next);
    if (current() && !scoped && teamConfig && next.teamSkillProtocol === 1 && next.connected
        && next.canvas?.protocol === executorProtocol) {
      if (teamConfig.native && next.teamConfigProtocol === 1) {
        try {
          return await api('/team-plugin/config', teamConfig, signal, true);
        } catch (e: any) {
          if (e?.status !== 409) throw e;
          return { ...next, team: { status: 'unavailable', issue: 'config_conflict', packages: [] } };
        }
      }
      return api('/capabilities', undefined, signal, true);
    }
    return next;
  }

  function save() { sendNative({ type: 'save-config', token, chatId }); }
  function fail(e: unknown) { error = e instanceof Error ? e.message : String(e); }

  // Never merge delayed reads across a reconnect or pairing change. A protocol
  // mismatch closes its own socket before the caller can report that error.
  function connectionGuard() {
    const generation = socketGeneration, pairing = token;
    return (allow?: 'incompatible') => !disposed && pairing === token &&
      (generation === socketGeneration || allow === 'incompatible' && connection === 'incompatible');
  }

  function closeSocket() {
    ++socketGeneration;
    stopSynchronization();
    if (reconnect !== null) clearTimeout(reconnect);
    reconnect = null;
    socket?.close();
    socket = null;
  }

  // A reconnect keeps local drafts. A different account or pairing cannot.
  function clearChats() {
    accountScope = undefined;
    chats = [];
    sessions = {};
    fileIndex = undefined;
    executionOpen = {};
    chatId = '';
  }

  function handleAccountIssue(e: any) {
    if (e?.issue === 'account_unavailable') {
      pauseHistory();
      return true;
    }
    if (e?.issue !== 'account_changed') return false;
    closeSocket();
    clearChats();
    ++knowledgeRevision;
    checkingKnowledge = false;
    knowledgeNotice = '';
    ++viewGeneration;
    selection = null;
    openingChat = '';
    capabilities = null;
    connection = 'offline';
    synchronization = 'syncing';
    linkIssue = 'account';
    fail(e);
    void showView('settings', false);
    return true;
  }

  // Stop receiving events and invalidate outstanding reads, but retain unsent
  // input until the connector can verify which account owns the conversation.
  function pauseHistory() {
    linkIssue = 'doubao';
    if (connection === 'offline' && !socket) return;
    closeSocket();
    ++viewGeneration;
    openingChat = '';
    drawer = false;
    renaming = '';
    connection = 'offline';
    synchronization = 'syncing';
  }

  async function refreshHistory() {
    if (linkIssue) return;
    const valid = connectionGuard();
    const rows = await api('/chats', undefined, AbortSignal.timeout(syncReadTimeout));
    if (!valid()) return;
    // Pairing tokens rotate independently of accounts. Only restore drafts
    // for chat IDs returned by the newly authenticated account.
    if (cachePairing !== undefined && cachePairing !== token) {
      const owned = new Set(rows.map((row: any) => row.id));
      sessions = Object.fromEntries(Object.entries(sessions).filter(([id]) => owned.has(id)));
      chats = [];
      executionOpen = {};
      fileIndex = undefined;
      if (!owned.has(chatId)) chatId = '';
    }
    cachePairing = token;
    chats = mergeHistory(chats, rows, sessions);
    const current = rows.find((chat: any) => chat.id === chatId);
    if (socket && connected && !syncRun && current?.seq > events.length) {
      synchronizeEvents(socket);
    }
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
    if ((next === 'settings' || next === 'setup') && previous !== next) {
      if (!token && !setup) void detectConnector();
      void checkReleases();
      if (connected) void syncInstalled();
      if (linkIssue !== 'authorization') void readConnectorUpdate();
    }
    popover = null;
    await tick();
    if (view !== next) return;
    if (next === 'chat' && previous !== 'chat' && !awayFromLatest) void scrollToLatest();
    if (!focus) return;
    if (next === 'setup') panel.querySelector<HTMLButtonElement>('.vd-setup button')?.focus();
    else if (next === 'skills') (searchInput || viewHeading)?.focus();
    else if (next === 'settings') viewHeading?.focus();
    else if (previous !== 'chat') promptInput?.focus();
  }

  function initialPermission() {
    return ['ask_always', 'ask_risky'].find(mode => capabilities.permissionOptions?.some((o:any) => o.value === mode)) || 'ask_always';
  }

  async function openChat(id: string) {
    if (linkIssue) return false;
    const generation = ++viewGeneration, valid = connectionGuard();
    const isCurrent = () => generation === viewGeneration && valid();
    stopSynchronization();
    openingChat = id;
    try {
      const chat = await api('/chats/' + id, undefined, AbortSignal.timeout(syncReadTimeout));
      if (!isCurrent()) return false;
      const opened = rememberEvents(sessions, chats, id, chat.events, chat);
      for (const key of Object.keys(executionOpen)) {
        if (key.startsWith(id + '/') && key.endsWith('/done')) delete executionOpen[key];
      }
      chatId = id;
      registerChatView();
      if (chat.historyOnly) opened.draft.historyOnly = true;
      lastScrollTop = 0;
      if (opened.draft.issue) {
        error = opened.draft.issue;
        delete opened.draft.issue;
      }
      if (needsRecovery(opened, chat.seq, chats.find(row => row.id === id)?.seq)) synchronization = 'syncing';
      const availableModel = capabilities.models.find((item: any) => item.id === chat.model);
      if (availableModel) {
        changeModel(availableModel.id);
        if (availableModel.efforts?.includes(chat.effort)) effort = chat.effort;
      } else {
        model = capabilities.preferred?.model || '';
        effort = capabilities.preferred?.effort || '';
      }
      savedPermissionMode = chat.events.length && chat.permissionMode || initialPermission();
      save();
      return true;
    } catch (e) {
      if (isCurrent() && !handleAccountIssue(e)) throw e;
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
      if (!await openChat(id)) return;
      await showView('chat');
      if (chatId !== id || !messagesElement) return;
      if (draft.readTop === undefined) await scrollToLatest();
      else {
        messagesElement.scrollTop = draft.readTop;
        lastScrollTop = messagesElement.scrollTop;
      }
    } catch (e) { fail(e); }
  }

  async function createChat() {
    const valid = connectionGuard();
    const chat = await api('/chats', {}, AbortSignal.timeout(syncReadTimeout));
    if (!valid()) return false;
    chats = mergeHistory(chats, [chat], sessions);
    return openChat(chat.id);
  }

  async function newChat(recovery?: Attempt) {
    if (!synchronized || linkIssue || creatingChat || openingChat) return;
    creatingChat = true;
    error = '';
    try {
      const owner = draft;
      const carry = !recovery && owner?.historyOnly && hasInput(owner);
      if (carry && (owner.addingFiles || owner.sending)) return;
      const reuse = !recovery && !owner?.historyOnly && chatId && !busy && !events.length && !hasInput(owner) && !chats.find(c => c.id === chatId)?.renamed;
      if (reuse) {
        session.draft = blankDraft();
        savedPermissionMode = initialPermission();
      }
      if (reuse || await createChat()) {
        // Transfer content only on explicit navigation. Never inherit broader
        // permissions, resend automatically or overwrite another draft.
        if (recovery || carry) {
          const source = recovery || owner;
          const target = draft;
          if (!target || target === owner || hasInput(target)) return;
          restoreInput(target, source);
          session.draft = { ...target };
          if (recovery) delete owner.rejected?.[recovery.requestId];
          else clearInput(owner);
        }
        await showView('chat', false);
        promptInput?.focus();
      }
    } catch (e: any) {
      if (e?.code === 'history_full') drawer = true;
      fail(e);
    } finally { creatingChat = false; }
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
      const cursor = events.length;
      try {
        const [rows, replay] = await Promise.all([
          api('/chats', undefined, request.signal),
          id ? api(`/chats/${id}/events?after=${cursor}`, undefined, request.signal) : undefined,
        ]);
        if (!isCurrent()) return;
        if (request.signal.aborted || id && (!Array.isArray(replay?.events) || !Number.isSafeInteger(replay.seq)
          || replay.seq < cursor || typeof replay.state !== 'string')) throw Error('Incomplete event recovery');
        chats = mergeHistory(chats, rows, sessions);
        if (id) {
          const recovered = rememberEvents(sessions, chats, id, replay.events, replay);
          if (needsRecovery(recovered, replay.seq, chats.find(chat => chat.id === id)?.seq)) {
            throw Error('Incomplete event recovery');
          }
        }
        synchronization = 'synced';
        syncRun = undefined;
      } catch (e: any) {
        if (!isCurrent()) return;
        if (e?.status === 401 || e?.issue) {
          connectionFailure(e);
          if (!isCurrent()) return;
        }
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

  function connectionFailure(e: any) {
    if (handleAccountIssue(e)) return;
    if (e?.issue === 'doubao_starting' || e?.issue === 'doubao_upgrade') {
      pauseHistory();
      if (e.issue === 'doubao_upgrade' && !connectorUpdate.startupIssue) void readConnectorUpdate();
      return;
    }
    if (e?.status === 401) {
      closeSocket();
      // A receipt from the previous pairing must not hide reauthorization.
      ++updateRevision;
      updateRead = undefined;
      submittingUpdate = awaitingUpdateReceipt = false;
      connectorUpdate = { phase: 'idle' };
      linkIssue = 'authorization';
      // Another file may already have completed reauthorization.
      if (nativeSender) sendNative({type:'read-pairing', generation:socketGeneration});
      connection = 'offline';
      synchronization = 'syncing';
      void showView('settings', false);
    } else if (e?.issue === 'doubao_unavailable' || e?.status === 400) {
      linkIssue = 'doubao';
    } else if (!connected) {
      linkIssue = 'connector';
      if (e?.network) noteUpdateDelay();
    }
  }

  function connectEvents() {
    closeSocket();
    const valid = connectionGuard(), pairing = token;
    receiptLookup = undefined;
    const ws = new WebSocket(`ws://localhost:${CONNECTOR_PORT}/events`);
    socket = ws;
    const isCurrent = () => ws === socket && valid();
    // A half-open socket may never receive either ready or a close event.
    const handshake = setTimeout(() => {
      if (isCurrent()) lost();
    }, 8000);
    ws.onopen = () => { if (isCurrent()) ws.send(JSON.stringify({ type: 'hello', token: pairing })); };
    ws.onmessage = async ({ data }) => {
      try {
        if (!isCurrent()) return;
        const message = JSON.parse(data);
        if (message.type === 'canvas_export_ack') { sendNative(message); return; }
        if (message.type === 'account_issue') {
          handleAccountIssue(Object.assign(Error('豆包账号已切换。'), {issue:message.issue}));
          return;
        }
        if (message.type === 'doubao_disconnected') {
          linkIssue = 'doubao';
          if (connected) void syncInstalled();
          return;
        }
        if (message.type === 'ready') {
          clearTimeout(handshake);
          let next;
          try {
            next = await readCapabilities(isCurrent, true);
            if (!isCurrent()) return;
            validateCapabilities(next);
          } catch (e) {
            if (isCurrent()) {
              connectionFailure(e);
              if (isCurrent()) lost();
            }
            if (connection === 'incompatible') fail(e);
            return;
          }
          connection = 'online';
          // The original pairing can recover while the user is still looking at the download.
          if (setup?.panel && !loginUpdate) setup = undefined;
          void syncKnowledge('check');
          connectorAhead = false;
          statusUnavailableSince = 0;
          recoveryNeeded = false;
          clearVerifiedRecovery(installed.connector);
          if (migrationTarget && reachedVersion(migrationTarget, installed.connector)) {
            migrationTarget = '';
            migrationHint = '';
          }
          void readConnectorUpdate();
          registerTarget();
          registerChatView();
          synchronizeEvents(ws);
          if (hasUnloadedTeamSkills(next) || (next.team?.nativeUpdates && next.team?.packages?.[0]?.source !== 'preview')) {
            void refreshConnection(true);
          }
        } else if (!connected) {
          // Events are replayed after the new endpoint's business protocol is verified.
          return;
        } else if (message.type === 'event') {
          if (message.event.kind === 'finished') sendNative({type:'release-page', chatId:message.chatId, requestId:message.event.requestId});
          const updated = rememberEvents(sessions, chats, message.chatId, [message.event]);
          if (message.chatId === chatId && !syncRun && updated.pending.size) synchronizeEvents(ws);
          if (message.summary?.id === message.chatId && message.summary.seq === message.event.seq) {
            chats = mergeHistory(chats, [message.summary], sessions);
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
    function lost() {
      clearTimeout(handshake);
      if (!isCurrent()) return;
      stopSynchronization();
      socket = null;
      ++socketGeneration;
      ws.close();
      synchronization = 'syncing';
      connection = 'reconnecting';
      if (linkIssue !== 'doubao') linkIssue = 'connector';
      reconnect = setTimeout(reconnectEvents, 2000);
    }
    ws.onclose = lost;
  }

  // An old connector silently closes a socket when authorization has expired.
  // Check the HTTP response before opening another event stream.
  async function reconnectEvents(backoff = 2000) {
    if (reconnect !== null) clearTimeout(reconnect);
    reconnect = null;
    const valid = connectionGuard();
    const current = () => valid() && connection === 'reconnecting';
    if (!current()) return;
    try {
      const next = await api('/capabilities', undefined, AbortSignal.timeout(syncReadTimeout));
      if (!current()) return;
      if (next.connected) return connectEvents();
      linkIssue = 'doubao';
    } catch (e: any) {
      if (!current()) return;
      connectionFailure(e);
    }
    if (current()) reconnect = setTimeout(() => reconnectEvents(Math.min(8000, backoff * 2)), backoff);
  }

  function registerTarget() {
    if (connected && socket?.readyState === WebSocket.OPEN && selection) {
      socket.send(JSON.stringify({ type: 'target', fileKey: selection.fileKey, pageId: selection.pageId, protocol: executorProtocol, pagedReads, receiptLookup: executorReceiptLookup, panelId: nativeInitId }));
    }
  }

  function registerChatView() {
    if (connected && socket?.readyState === WebSocket.OPEN && chatId) {
      socket.send(JSON.stringify({ type: 'chat_view', chatId }));
    }
  }

  function recordInstalled(next: any) {
    if (updater === 'legacy' && next.version !== installed.connector) updater = 'unknown';
    const manifest = next.releaseManifestProtocol === 1;
    const changed = manifest !== installed.manifest || next.version !== installed.connector;
    installed = { connector: next.version || '', manifest };
    if (changed) {
      catalogRequest?.abort();
      catalogPairing = undefined;
      releases = {};
      reviewedCatalog = releaseError = false;
      if (canCheckReleases()) void checkReleases();
    }
  }

  function beginInventory() {
    const valid = connectionGuard(), revision = ++inventoryRevision;
    const current = (allow?: 'incompatible') => revision === inventoryRevision && valid(allow);
    return { current, revision };
  }

  async function syncInstalled(reloadTeam = false) {
    if (refreshing || readingInventory && !reloadTeam) return;
    const { revision, current } = beginInventory();
    readingInventory = revision;
    try {
      const next = await readCapabilities(current, !connected);
      if (!current()) return;
      if (connected) validateCapabilities(next);
      else {
        if (connection === 'offline' && (next.canvas?.protocol !== executorProtocol || !next.connected || next.team?.issue === 'account_unavailable')) validateCapabilities(next);
        if ((connection === 'incompatible' || connection === 'offline') && next.canvas?.protocol === executorProtocol && next.connected) {
          void connect(connection === 'incompatible' || !draft, next);
        }
      }
      if (connected && reloadTeam && hasUnloadedTeamSkills(next)) await refreshConnection(true);
    } catch (e: any) {
      if (!current('incompatible')) return;
      if (connection === 'incompatible') { if (!e?.network) fail(e); }
      else connectionFailure(e);
    } finally {
      if (readingInventory === revision) readingInventory = 0;
    }
  }

  function shouldRefreshTeamOnReturn() {
    return !disposed && teamConfig && connected && !document.hidden && !minimized && capabilities?.teamSkillProtocol === 1
      && (teamInstallPending || capabilities.team?.nativeUpdates || ['missing', 'outdated'].includes(capabilities.team?.status) || capabilities.team?.issue === 'account_unavailable'
        || hasUnloadedTeamSkills(capabilities));
  }

  function refreshTeamOnReturn() {
    void syncKnowledge('check');
    if (!shouldRefreshTeamOnReturn()) return;
    if (teamReturnTimer !== undefined) clearTimeout(teamReturnTimer);
    const valid = connectionGuard();
    teamReturnTimer = setTimeout(() => {
      teamReturnTimer = undefined;
      if (!valid() || !shouldRefreshTeamOnReturn()) return;
      if (skillSyncRequest) return;
      if (refreshing) teamRefreshPending = true;
      else {
        teamInstallPending = false;
        void syncInstalled(true);
      }
    }, 50);
  }

  async function syncKnowledge(action: 'status' | 'check' | 'refresh' | 'install') {
    const install = action === 'install';
    if (!knowledge || checkingKnowledge || !connected || (install ? knowledgeUpdating : document.hidden)) return;
    if (action === 'check' && Date.now() - (knowledge.checkedAt || 0) < 15 * 60 * 1000) return;
    const valid = connectionGuard(), revision = ++knowledgeRevision;
    const current = () => revision === knowledgeRevision && valid();
    checkingKnowledge = true;
    if (install) knowledgeNotice = '';
    try {
      const signal = AbortSignal.timeout(install ? 180000 : syncReadTimeout);
      const next = action === 'status'
        ? await api('/team-plugin/update', undefined, signal, true)
        : await api('/team-plugin/check', install ? { login: true } : {}, signal, true);
      if (!current()) return;
      const changed = next.phase === 'done' && (knowledge?.phase !== 'done' || teamVersion !== next.installedVersion);
      capabilities = { ...capabilities, teamUpdate: next };
      knowledgeNotice = '';
      if (!install) {
        if (changed) await syncInstalled();
        return;
      }
      if (next.checkIssue || !next.latestVersion) return;
      const update = await api('/team-plugin/update', { version: next.latestVersion, login: true }, AbortSignal.timeout(syncReadTimeout), true);
      if (current()) capabilities = { ...capabilities, teamUpdate: update };
    } catch (e: any) {
      if (current() && !handleAccountIssue(e)) knowledgeNotice = install ? '未能确认安装结果，请检查更新状态。' : '暂时无法检查知识包，请重试。';
    } finally {
      if (revision === knowledgeRevision) checkingKnowledge = false;
    }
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

  function reachedVersion(target: string, version: string) {
    if (target === 'latest') return installed.manifest;
    return version === target || hasNewerRelease(target, version);
  }

  function clearVerifiedRecovery(version: string, statusVerified = false) {
    const reached = (scope?: RecoveryScope) => scope?.pairing === token && (scope.version
      ? reachedVersion(scope.version, version)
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
    const grace = connectorOffline && !updating && !verifyingUpdate ? 8000 : 45000;
    recoveryNeeded = Date.now() - statusUnavailableSince >= grace;
  }

  function readConnectorUpdate() {
    if (!token || submittingUpdate || linkIssue === 'authorization') return;
    if (updateRead) return updateRead;
    const revision = ++updateRevision, pairing = token;
    const current = () => !disposed && revision === updateRevision && token === pairing;
    updateRead = (async () => {
      try {
        const status = await api('/connector-update', undefined, AbortSignal.timeout(syncReadTimeout));
        if (!current()) return;
        if (!connected && status?.installed?.version) recordInstalled(status.installed);
        const legacy = needsMigration || status?.updateProtocol !== 2;
        // Observe an older updater's active job before offering migration.
        const next: UpdateStatus = legacy && !['preparing', 'waiting', 'installing'].includes(status?.phase)
          ? { phase: 'idle' } : decodeUpdate(status);
        updater = legacy ? 'legacy' : 'available';
        const changed = connectorUpdate.phase !== next.phase || connectorUpdate.version !== next.version
          || connectorUpdate.attemptId !== next.attemptId;
        connectorUpdate = next;
        if (changed) storageOpened = false;
        if (connected && next.phase === 'idle' && repairFor?.receiptError && !repairFor.version) clearVerifiedRecovery(installed.connector, true);
        if (connectorOffline || next.phase === 'done' && !connected && connection !== 'incompatible') {
          noteUpdateDelay();
        } else {
          statusUnavailableSince = 0;
          recoveryNeeded = false;
        }
        if (awaitingUpdateReceipt && next.phase === 'idle') setLocalIssue('network', recoveryVersion);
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
        if (updating || verifyingUpdate || connectorOffline) noteUpdateDelay();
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

  // Downloads may overlap a turn. The installer owns the cross-file idle check.
  const canAutoUpdate = $derived(autoEnabled && (connected || connection === 'incompatible' ||
    linkIssue === 'doubao' && connectorUpdate.startupIssue === 'doubao_upgrade')
    && !updating && !feedback && !recoveryNeeded && !migrationTarget && !checkingReleases
    && !updateNotice && !downloadingHelper && updater === 'available');

  $effect(scheduleConnectorUpdate);
  function scheduleConnectorUpdate() {
    const version = autoTarget;
    if (!canAutoUpdate || !version) return;
    const timer = setTimeout(async () => {
      if (retryPending && await checkReleases(true) === false) return;
      await updateConnector(version, undefined, true);
    }, retryPending ? updateRetryInterval : 0);
    return () => clearTimeout(timer);
  }

  async function updateConnector(version: string, recovery?: Recovery, automatic = false) {
    if (!token || updating || releases.connector?.version !== version) return;
    const requestedPairing = token, attempt = connectorUpdate.attemptId;
    const fresh = await readConnectorUpdate();
    if (disposed || token !== requestedPairing || releases.connector?.version !== version) return;
    if (automatic) {
      if (!fresh) { updater = 'unknown'; return; }
      if (!canAutoUpdate || connectorUpdate.attemptId !== attempt || autoTarget !== version) return;
    }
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
      // Protocol 2 predates the automatic flag. Its version-only request also
      // works on 0.2.20 and installations with the former preference disabled.
      const request = {version, ...(canRepair && {repair:true}),
        ...(automatic && connectorUpdate.backgroundUpdate ? {automatic} : recovery && {recovery})};
      const status = await api('/connector-update', request, AbortSignal.timeout(syncReadTimeout));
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
    const scope: RecoveryScope = repairFor || { pairing: token, version: migrationTarget || recoveryVersion, offline: connectorOffline };
    const repeated = copyMessage === copiedUpdateHelp;
    copiedFor = scope;
    try {
      await copyRepairInstruction({ currentVersion: installed.connector, targetVersion: scope.version,
        phase: migrationTarget || helperFailed ? 'migration' : connection === 'offline' ? 'offline' : connectorUpdate.phase, issue });
      if (!disposed && scope.pairing === token && copiedFor === scope) {
        copyMessage = copiedUpdateHelp;
        if (repeated) toast('已重新复制修复指令');
      }
    } catch {
      if (!disposed && scope.pairing === token && copiedFor === scope) copyMessage = '未能访问剪贴板，请再点一次复制。';
    }
  }

  async function recoverUpdate(action: string, issue: string) {
    if (actionBusy) return;
    const pairing = token, version = recoveryVersion;
    actionBusy = true;
    if (action !== 'copy') copyMessage = '';
    try {
      if (action === 'copy') { await copyUpdateHelp(issue); return; }
      if (action === 'releases' || action === 'storage') {
        await openUpdateDestination(action, updater === 'available' && connected ? api : undefined);
        if (action === 'storage' && !disposed && pairing === token) storageOpened = true;
        return;
      }
      if (action === 'catalog' || action === 'retry' && !version) {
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
      if (action === 'helper') { await useMigrationHelper(version, {selectArchive:true}); return; }
      if (action === 'login' && issue === 'doubao_login') {
        const recovery = boundRecovery('doubao_login');
        if (recovery) await updateConnector(version, recovery);
        else setLocalIssue('repair', version);
      } else if (action === 'retry') await updateConnector(version);
    } catch {
      if (disposed || pairing !== token) return;
      setLocalIssue('local_problem', version);
    } finally { actionBusy = false; }
  }

  async function migrateLegacy() {
    const pairing = token;
    const canMigrate = () => (needsMigration || updater === 'legacy' || (releaseError && !installed.manifest)) && !updating && !downloadingHelper;
    if (!canMigrate()) return;
    const fresh = await readConnectorUpdate();
    if (disposed || token !== pairing || !canMigrate()) return;
    if (!fresh) return setLocalIssue('repair', 'latest');
    await useMigrationHelper('latest');
  }

  async function useMigrationHelper(version: string, { selectArchive = false, repair = false } = {}) {
    if (downloadingHelper) return;
    const pairing = token;
    downloadingHelper = true;
    helperFailed = false;
    copyMessage = '';
    try {
      const file = await downloadMigrationHelper(version, { selectArchive, ...(repair && {repair:{port:CONNECTOR_PORT}}) });
      if (disposed || pairing !== token) return;
      repairFor = undefined;
      actionIssue = '';
      migrationTarget = version;
      migrationHint = `解压后双击「${file}」，完成后会自动连接。`;
    } catch (e) {
      if (disposed || pairing !== token) return;
      setLocalIssue('repair', version);
      helperFailed = true;
      migrationHint = repair ? '未能下载修复助手，请重试。' : '更新助手下载失败，请用修复指令重试。';
    } finally {
      downloadingHelper = false;
    }
  }

  function canCheckReleases() {
    // These two releases already support the paired catalog and fall back to the
    // release manifest on rate limits. New connectors advertise it explicitly.
    return installed.manifest || installed.connector === '0.2.20' || installed.connector === '0.2.21';
  }

  async function checkReleases(force = false) {
    if (!token || !canCheckReleases()) return;
    const pairing = token, now = Date.now();
    if (catalogPairing === pairing && (checkingReleases || now - checkedAt < (force ? updateRetryInterval : updateInterval))) return;
    catalogRequest?.abort();
    const controller = new AbortController();
    catalogRequest = controller;
    catalogPairing = pairing;
    checkingReleases = true;
    checkedAt = now;
    const current = () => !disposed && token === pairing && catalogRequest === controller && !controller.signal.aborted;
    const timeout = setTimeout(() => controller.abort(), 12000);
    try {
      const catalog = parseConnectorCatalog(await api('/connector-release', undefined, controller.signal));
      if (!current()) return;
      releases = catalog;
      releaseError = false;
      reviewedCatalog = true;
      catalogMessage = '';
      return true;
    } catch {
      if (!disposed && canCheckReleases() && token === pairing && catalogRequest === controller) {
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
    if (accountScope && next.accountScope && accountScope !== next.accountScope) {
      throw Object.assign(Error('豆包账号已切换，请重新打开插件。'), { issue: 'account_changed' });
    }
    if (next.accountScope) accountScope = next.accountScope;
    recordInstalled(next);
    if (next.canvas?.protocol !== executorProtocol) {
      linkIssue = '';
      connection = 'incompatible';
      capabilities = null;
      synchronization = 'syncing';
      closeSocket();
      void showView('settings', false);
      connectorAhead = next.canvas?.protocol > executorProtocol;
      throw Error(connectorAhead ? '关闭并重新打开插件后即可使用新版设计同桌。' : '当前连接器需要更新。');
    }
    if (next.team?.issue === 'account_unavailable') {
      throw Object.assign(Error('正在确认豆包账号。'), { issue: 'account_unavailable' });
    }
    if (!next.connected) {
      throw Object.assign(Error('正在重新连接豆包工作。'), { issue: 'doubao_unavailable' });
    }
    linkIssue = '';
    if (teamConfig?.native && (next.team?.issue === 'config_conflict' ||
        next.teamConfigProtocol === 1 && connected && capabilities?.team?.issue === 'config_conflict')) {
      next = { ...next, team: { status: 'unavailable', issue: 'config_conflict', packages: [] }, teamUpdateProtocol: undefined };
    } else if (teamConfig?.enterpriseOnly && !next.team?.nativeUpdates && next.team?.issue !== 'account_unavailable') {
      const team = teamConfig.native && next.teamConfigProtocol !== 1
        ? { status: 'unavailable', issue: 'connector_update', packages: [] }
        : { status: 'missing', packages: [] };
      next = { ...next, team, teamUpdateProtocol: undefined };
    }
    capabilities = teamConfig?.minimumSkillVersion
      ? { ...next, team: applySkillMinimum(next.team, teamConfig.minimumSkillVersion) } : next;
    void syncKnowledge('check');
  }

  function watchNativeInstall() {
    clearTimeout(nativeSettleTimer);
    nativeSettleTimer = undefined;
    const team = capabilities?.team;
    const pending = awaitingNativeSkills(team);
    if (!pending && !(team?.nativeUpdates && ['ready', 'outdated'].includes(team.status))) return;
    // Session creation can finish before the CLI has written both files and
    // install records. Re-read the paired catalog without opening more sessions.
    const delays = pending ? [2, 3, 5, 6, 9, 15] : [12];
    const valid = connectionGuard();
    const active = () => connected && valid()
      && !document.hidden && !minimized && (!pending || awaitingNativeSkills(capabilities?.team));
    function schedule(index: number) {
      const timer = setTimeout(async () => {
        if (nativeSettleTimer !== timer) return;
        if (active()) await syncInstalled();
        if (nativeSettleTimer !== timer) return;
        nativeSettleTimer = undefined;
        if (index + 1 < delays.length && active()) schedule(index + 1);
      }, delays[index] * 1000);
      nativeSettleTimer = timer;
    }
    schedule(0);
  }

  // Focus, polling and generic refreshes must never trigger a model request.
  async function syncTeamAfterInstall() {
    if (refreshing || refreshBusy || updating || !connected || !canSyncTeam(capabilities)) return;
    const { current } = beginInventory();
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort(), 85_000);
    clearTimeout(nativeSettleTimer);
    nativeSettleTimer = undefined;
    skillSyncRequest = request;
    skillSyncError = '';
    refreshing = true;
    lastNativeRefresh = Date.now();
    try {
      const retry = capabilities.passiveTeamSync && capabilities.canRetryTeamSync;
      const next = await api('/team-plugin/sync', retry ? { allowGreeting: true } : {}, request.signal, true);
      if (!current()) return;
      validateCapabilities(next);
      if (canSyncTeam(capabilities)) {
        skillSyncError = '暂未同步成功，请确认当前账号已启用插件。';
      }
    } catch (e: any) {
      if (!current() || handleAccountIssue(e)) return;
      skillSyncError = e?.status === 409 ? '连接器正在同步或更新，请稍后重试。' : '同步未完成，请稍后重试。';
    } finally {
      clearTimeout(timeout);
      skillSyncRequest = undefined;
      refreshing = false;
    }
  }

  async function refreshConnection(automatic = false) {
    if (refreshing) return;
    if (!connected) { if (!automatic) await retryConnection(); return; }
    const { current } = beginInventory();
    refreshing = true;
    if (!automatic) error = '';
    try {
      if (capabilities?.team?.nativeUpdates) lastNativeRefresh = Date.now();
      const next = await api('/refresh', {}, AbortSignal.timeout(automatic ? 15000 : 75000), capabilities?.teamSkillProtocol === 1);
      if (!current()) return;
      validateCapabilities(next);
      watchNativeInstall();
      if (automatic) return;
      if (!selectedModel) changeModel(capabilities.preferred?.model);
      else if (!selectedModel.efforts?.includes(effort)) changeModel(model);
      await refreshHistory();
      return current();
    } catch (e: any) {
      if (!current('incompatible')) return;
      if (e?.issue || e?.status === 401) connectionFailure(e);
      else if (!automatic) fail(e);
    } finally {
      refreshing = false;
      if (teamRefreshPending) {
        teamRefreshPending = false;
        refreshTeamOnReturn();
      }
    }
  }

  async function connect(returnToChat = false, verifiedCapabilities?: any) {
    if (connection === 'connecting') return;
    connection = 'connecting';
    synchronization = 'syncing';
    error = '';
    closeSocket();
    const current = connectionGuard();
    let verified = false;
    try {
      // Verify the team account before requesting any stored conversation.
      const next = verifiedCapabilities ?? await readCapabilities(current, true);
      if (!current()) return;
      validateCapabilities(next);
      verified = true;
      void readConnectorUpdate();
      await refreshHistory();
      if (!current()) return;
      if (chatId && chats.some(c => c.id === chatId)) await openChat(chatId);
      else await createChat();
      if (!current()) return;
      connectEvents();
      if (returnToChat && view !== 'setup') await showView('chat', false);
      if (view === 'chat' && !awayFromLatest) await scrollToLatest();
    } catch (e: any) {
      if (!current('incompatible')) return;
      if (e?.code === 'history_full' && chats.length) {
        chatId = '';
        connectEvents();
        await showView('chat', false);
        drawer = true;
        fail(e);
        return;
      }
      if (connection !== 'incompatible') {
        connection = 'offline';
        if (!verified || e?.network || e?.status === 401 || e?.issue) connectionFailure(e);
        if (!current()) return;
      }
      void readConnectorUpdate();
      if (!awaitingService) fail(e);
      if (!draft && view !== 'setup') await showView('settings', false);
    }
  }

  async function retryConnection() {
    if (connection === 'reconnecting') connectEvents();
    else if (connected) await syncInstalled();
    else await connect(!draft);
  }

  function saveSetup(next: Setup) {
    setup = next;
    setupExpired = false;
    error = '';
    sendNative({ type: 'save-config', token: '', setup: next });
  }

  function downloadInstaller() { sendNative({type:'open-mac-installer'}); }

  function beginPanel(panel: Route, download = true) {
    setupExpired = false;
    const next = {...createSetup(), panel};
    if (panel !== 'assistant') next.expiresAt = Date.now() + 10 * 60_000;
    route = panel;
    if (token) setup = next;
    else saveSetup(next);
    if (panel === 'install' && download) downloadInstaller();
  }

  async function finishPanel(value: string) {
    const version = loginUpdate;
    loginUpdate = undefined;
    if (value === token && version) {
      setup = undefined;
      await updateConnector(version);
    } else await pair(value);
  }

  function cancelPanel() {
    loginUpdate = undefined;
    setup = undefined;
    if (!token) { route = undefined; detecting = mac; save(); void detectConnector(); }
  }

  async function recoverPanel() {
    if (downloadingHelper || setup || !token) return;
    const issue = linkIssue, pairing = token;
    if (mac) {
      downloadingHelper = true;
      try { await detectConnector(); }
      finally { downloadingHelper = false; }
      if (disposed || linkIssue !== issue || pairing !== token || setup) return;
      if (!route && (issue === 'authorization' || issue === 'connector' || issue === 'doubao' && !feedback)) return beginPanel('assistant');
      if (route) {
        loginUpdate = feedback && feedback.issue === 'doubao_login' ? connectorUpdate.version : undefined;
        return beginPanel(route);
      }
    }
    if (issue === 'authorization') await reauthorize();
    else if (issue === 'connector') await useMigrationHelper('latest', {repair:true});
    else if (feedback && feedback.issue === 'doubao_login') await recoverUpdate('login',feedback.issue);
    else await retryConnection();
  }

  async function reauthorize() {
    if (downloadingHelper || linkIssue !== 'authorization') return;
    const request = createSetup();
    request.expiresAt = Date.now() + 10 * 60_000;
    const valid = connectionGuard();
    downloadingHelper = true;
    setupExpired = false;
    error = '';
    try {
      const file = await downloadMigrationHelper('latest', { approval:{
        challenge:setupChallenge(request), expiresAt:request.expiresAt, port:CONNECTOR_PORT,
      }});
      if (!valid() || linkIssue !== 'authorization') return;
      approvalFile = file;
      setup = request;
    } catch {
      if (valid()) error = '未能准备授权文件，请重试。';
    } finally { downloadingHelper = false; }
  }

  $effect(watchSetup);
  function watchSetup() {
    const pending = setup;
    const pairing = token;
    const current = () => !disposed && pending === setup && token === pairing && (!pairing || linkIssue === 'authorization');
    if (!pending || pending.panel || !current()) return;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    async function poll() {
      if (controller || !current()) return;
      clearTimeout(timer);
      if (!validSetup(pending)) {
        setup = undefined;
        setupExpired = true;
        if (!pairing) save();
        return;
      }
      const request = controller = new AbortController();
      const timeout = setTimeout(() => request.abort(), Math.min(syncReadTimeout, pending.expiresAt - Date.now()));
      const authorized = await claimSetup(base, pending, request.signal).catch(() => undefined);
      clearTimeout(timeout);
      controller = undefined;
      if (!current()) return;
      if (authorized && validSetup(pending)) {
        setup = undefined;
        await pair(authorized);
      } else {
        const interval = Date.now() - started < 5 * 60_000 ? 2000 : 30_000;
        timer = setTimeout(poll, Math.min(interval, Math.max(0, pending.expiresAt - Date.now())));
      }
    }
    function resume() {
      if (!document.hidden) void poll();
    }
    window.addEventListener('focus', resume);
    document.addEventListener('visibilitychange', resume);
    void poll();
    return () => {
      window.removeEventListener('focus', resume);
      document.removeEventListener('visibilitychange', resume);
      clearTimeout(timer);
      controller?.abort();
    };
  }

  // A grant alone does not mean the conversation is usable.
  const setupReady = $derived(view === 'setup' && !!token && synchronized && !!draft && !!selectedModel);
  $effect(() => {
    if (view !== 'setup' || !token || setupReady) {
      syncDelayed = false;
      return;
    }
    if (syncDelayed) return;
    const timer = setTimeout(() => syncDelayed = true, 25000);
    return () => clearTimeout(timer);
  });

  function retrySetupSync() {
    syncDelayed = false;
    if (connected && socket && selectedModel) synchronizeEvents(socket);
    else if (connecting && socket && draft) connectEvents();
    else void connect();
  }

  $effect(finishSetup);
  function finishSetup() {
    if (!setupReady) return;
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const openHome = () => {
      if (!disposed && setupReady) return showView('chat', false);
    };
    const timer = setTimeout(() => {
      if (disposed || !setupReady) return;
      if (!reduced && !minimized && document.startViewTransition) {
        document.startViewTransition(openHome);
      } else {
        void openHome();
      }
    }, reduced ? 450 : 1350);
    return () => clearTimeout(timer);
  }

  async function pair(value: string) {
    setup = undefined;
    if (value !== token) {
      accountScope = undefined;
      teamInstallPending = false;
      capabilities = null;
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
      installed = { connector: '', manifest: false };
    }
    token = value;
    linkIssue = '';
    save();
    await connect(true);
  }

  function remainingInputBytes(files: Attachment[]) {
    return files.reduce((remaining, file) => remaining - file.bytes, MAX_INPUT_BYTES);
  }

  function snapshot(previewBudget = MAX_INPUT_BYTES, requestId = makeId(), chatId?: string, detached = false) {
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => {
        snapshots.delete(requestId);
        reject(Error('未能读取 Figma 选区，消息未发送。请回到画布后再发送。'));
      }, 15000);
      snapshots.set(requestId, { resolve, reject, timer });
      sendNative({ type: 'snapshot', requestId, previewBudget, chatId, detached });
    });
  }

  function changePermissionMode(value: string) {
    if (draft) draft.permissionMode = value;
  }

  function toggleSelection() {
    if (!draft || sending || state === 'connecting' && draft.attempt) return;
    if (!draft.detached && !capabilities?.detachedSelection) return;
    draft.detached = !draft.detached;
    delete draft.selectionFailed;
    error = '';
    popover = null;
    promptInput?.focus();
  }

  async function submit(confirmTarget?: string) {
    if (!canSend) return;
    const targetId = chatId, owner = draft, pairing = token, endpoint = socketGeneration;
    const ownsDraft = () => pairing === token && sessions[targetId]?.draft === owner;
    const input = { prompt: owner.prompt, attachments: [...owner.attachments], skill, skillOffset: skill ? owner.skillOffset : undefined };
    const detached = !!owner.detached;
    delete owner.targetWarning;
    delete owner.selectionFailed;
    const choice = { model, effort, permissionMode,
      minimumSkillVersion: skill ? teamConfig?.minimumSkillVersion : undefined,
      expectedSkillSource: skill && capabilities?.team?.nativeUpdates ? capabilities.team.packages[0]?.source : undefined,
      expectedTeamVersion: skill ? teamVersion : undefined,
      expectedSkillHash: skill ? selectedSkill?.packageHash : undefined };
    // An HTTP failure may arrive after the turn has already been recorded.
    async function findSubmission(requestId: string) {
      const chat = await api('/chats/' + targetId, undefined, AbortSignal.timeout(syncReadTimeout));
      if (!ownsDraft() || owner.attempt?.requestId !== requestId) return true;
      if (!Array.isArray(chat?.events)) throw Error('暂时无法确认发送结果。');
      const recovered = rememberEvents(sessions, chats, targetId, chat.events, chat);
      return hasSubmission(recovered, chat, requestId, chats.find(row => row.id === targetId)?.seq);
    }

    const submission = owner.sending = Symbol();
    error = '';
    try {
      const previous = owner.attempt;
      if (previous && await findSubmission(previous.requestId)) return;
      if (detached && !capabilities?.detachedSelection) throw Error('连接已变化，请重新选择本条消息的选区。');
      const sameAttempt = previous && matchesDraft(owner, previous);
      const requestId = sameAttempt ? previous.requestId : makeId();
      const captured = await snapshot(remainingInputBytes(input.attachments), requestId, targetId, detached).catch(e => {
        owner.selectionFailed = true;
        throw e;
      });
      if (!synchronized || endpoint !== socketGeneration || !ownsDraft()) {
        throw Error('消息未发送。请等连接和同步完成后再试。');
      }
      const retry = owner.retry || (sameAttempt && previous);
      const unchanged = retry && matchesDraft(owner, retry);
      const target = JSON.stringify([captured.fileKey, captured.pageId]);
      if (unchanged && !detached && confirmTarget !== target &&
          (retry.pageId !== captured.pageId || retry.fileKey !== captured.fileKey)) {
        owner.targetWarning = { message: '发送位置已切换到「' + captured.pageName + '」。', token: target };
        if (chatId === targetId) error = owner.targetWarning.message;
        else owner.issue = owner.targetWarning.message;
        return;
      }
      owner.attempt = { ...input, requestId, pageId: captured.pageId, fileKey: captured.fileKey, detached };
      delete owner.retry;
      // Follow an explicit new turn, never a delayed HTTP acknowledgement.
      delete owner.readTop;
      if (chatId === targetId) void scrollToLatest();
      try {
        await api(`/chats/${targetId}/turn`, { requestId,
          ...(unchanged && retry.requestId !== requestId ? { retryOf: retry.requestId } : {}),
          panelId: nativeInitId, selection: captured, ...input,
          ...(typeof confirmTarget==='string' && confirmTarget !== target ? {confirmTarget}:{}), ...choice },
          AbortSignal.timeout(60_000), !!input.skill && capabilities?.teamSkillProtocol === 1);
      } catch (e: any) {
        if (owner.attempt?.requestId !== requestId || !ownsDraft()) return;
        if (e?.network || e?.status >= 500) {
          if (await findSubmission(requestId)) return;
          throw Error('消息未发送，草稿已保留。');
        }
        delete owner.attempt;
        throw e;
      }
      try { await refreshHistory(); }
      catch { if (socket && connected && !syncRun) synchronizeEvents(socket); }
    } catch (e: any) {
      if (pairing === token && endpoint === socketGeneration && handleAccountIssue(e)) return;
      if (!ownsDraft()) return;
      if (e?.historyOnly) owner.historyOnly = true;
      if (chatId === targetId) {
        if (typeof e?.confirmTarget === 'string') {
          owner.targetWarning = { message:e.message, token:e.confirmTarget };
        }
        if (e?.status === 429 || e?.code === 'history_full') drawer = true;
        fail(e);
        if (socket && connected && !syncRun) synchronizeEvents(socket);
      } else owner.issue = e.message;
    } finally {
      if (owner.sending === submission) delete owner.sending;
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
    error = '';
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
    } catch (e: any) {
      if (draft === target) fail(e);
      else target.issue = e.message;
    } finally { delete target.addingFiles; }
    if (target.attachments.length > previousCount) {
      await tick();
      if (draft === target && draftAttachments) draftAttachments.scrollTop = draftAttachments.scrollHeight;
    }
  }

  async function cancel() {
    const targetId = chatId, requestId = activeRequestId, owner = draft;
    if (!requestId || !owner || owner.stopping === requestId) return;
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
    if (!owner || owner.permission) return;
    owner.permission = id;
    try { await api(`/chats/${targetId}/permission`, { id, optionId }); return true; }
    catch (e) {
      if (draft === owner && requestId === activeRequestId) fail(e);
      return false;
    } finally { if (owner.permission === id) delete owner.permission; }
  }

  async function answerQuestion(id: string, action: 'accept' | 'decline' | 'cancel', content?: Record<string, string>) {
    await api('/chats/' + chatId + '/answer', { id, action, content });
  }

  function changeModel(value: string) {
    const next = capabilities?.models?.find((m: any) => m.id === value) || capabilities?.models?.[0];
    model = next?.id || '';
    const efforts = next?.efforts || [];
    if (!efforts.includes(effort)) effort = efforts.includes('medium') ? 'medium'
      : efforts.includes(next?.default_effort) ? next.default_effort : efforts[0] || '';
  }

  $effect(() => {
    if (connected && capabilities && (!selectedModel || !(selectedModel.efforts || []).includes(effort))) {
      changeModel(selectedModel?.id || capabilities.preferred?.model);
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

  function windowKeydown(e: KeyboardEvent) {
    if (setup?.panel || minimized || e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    if (drawer) { closeDrawer(); e.preventDefault(); }
    else if (popover) {
      const trigger = popover === 'run' ? runButton : popover === 'skills' ? promptInput : selectionButton;
      popover = null;
      trigger?.focus();
      e.preventDefault();
    } else if (view === 'settings' && !token) {
      void showView('setup');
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
      favorites = Array.isArray(m.favorites) ? m.favorites : [];
      executorProtocol = m.protocol || 0;
      pagedReads = m.pagedReads === 1 ? 1 : 0;
      executorReceiptLookup = m.receiptLookup === 1 ? 1 : 0;
      token = m.config.token || '';
      chatId = m.config.chatId || '';
      if (token) {
        void connect();
      }
      else {
        connection = 'unpaired';
        if (validSetup(m.config.setup) && (!m.config.setup.panel || mac)) setup = m.config.setup;
        else if (m.config.setup) { setupExpired = true; save(); }
        if (setup) {
          route = setup.panel;
          detecting = false;
        }
        void showView('setup', false);
      }
    } else if (!nativeSender || event.source !== nativeSender.source || event.origin !== nativeSender.origin) return;
    if (m.type === 'pairing' && m.generation === socketGeneration && linkIssue === 'authorization' &&
        !setup && m.token !== token && /^[0-9a-f]{64}$/.test(m.token)) {
      void pair(m.token);
      return;
    }
    if (m.type === 'placement-result') { receivePlacement(m); return; }
    if (m.type === 'selection') {
      selection = m.selection;
      if (!selectionCount && popover === 'selection') popover = null;
      else if (popover === 'selection') void loadSelection();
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

  // Older connectors only expose CLI loss through /health. Also catch an
  // unresponsive process whose event socket stayed open across sleep.
  let checkingHealth = false, missedHealth: WebSocket | null = null;
  async function checkHealth() {
    if (!disposed && !document.hidden && token && awaitingService && !connected) {
      if (connection === 'reconnecting' && reconnect !== null) return reconnectEvents();
      if (connection === 'offline') return syncInstalled();
    }
    const ws = socket;
    if (!ws || !connected || checkingHealth || document.hidden || disposed) return;
    checkingHealth = true;
    try {
      const response = await fetch(base + '/health', {signal: AbortSignal.timeout(syncReadTimeout)});
      const health = await response.json();
      if (!response.ok || health.product !== 'vizzie-deskmate') throw Error();
      if (disposed || ws !== socket) return;
      missedHealth = null;
      if (health.connected === false) {
        linkIssue = 'doubao';
        void syncInstalled();
      }
    } catch {
      if (disposed || ws !== socket) return;
      if (missedHealth === ws) {
        missedHealth = null;
        linkIssue = 'connector';
        connection = 'reconnecting';
        synchronization = 'syncing';
        connectEvents();
      } else missedHealth = ws;
    } finally { checkingHealth = false; }
  }

  // Event reconnect owns its own backoff. Avoid polling the same unavailable
  // service for both capabilities and update receipts while the socket is down.
  $effect(() => {
    if (!token) return;
    const probe = connection === 'incompatible' || (connection === 'offline' && awaitingService) || (connected && linkIssue === 'doubao');
    const update = updating || verifyingUpdate || connection === 'incompatible';
    const skills = connected && knowledge && (knowledgeUpdating || knowledgeNotice);
    if (!probe && !update && !skills) return;
    const timer = setInterval(() => {
      if (probe) void syncInstalled();
      if (update) void readConnectorUpdate();
      if (skills) void syncKnowledge('status');
    }, connectorOffline && recoveryNeeded && !update ? 8000 : 2000);
    return () => clearInterval(timer);
  });

  onMount(() => {
    window.addEventListener('message', native);
    const updateTimer = setInterval(() => {
      // The first lookup happens after mount. Use its timestamp to avoid
      // skipping the first 30-minute check by a few milliseconds.
      if (connection !== 'initial') void checkReleases(releaseError);
      if (availableUpdate && (updater === 'unknown' || connectorUpdate.backgroundUpdate === false)) void readConnectorUpdate();
    }, updateRetryInterval);
    const healthTimer = setInterval(() => { if (connected) void checkHealth(); }, 15000);
    window.addEventListener('focus', checkHealth);
    let inventoryAt = Date.now();
    const knowledgeTimer = setInterval(() => {
      if (!connected || document.hidden || minimized) return;
      if (!team?.nativeUpdates && Date.now() - inventoryAt >= updateInterval) {
        inventoryAt = Date.now();
        void syncInstalled();
      }
      if (!team?.nativeUpdates) return void syncKnowledge('check');
      // Local snapshots change when the CLI syncs. Only occasionally start an
      // empty discovery session to pick up new releases while the panel is idle.
      if (!busy && !sending && team.packages?.[0]?.source !== 'preview' && Date.now() - lastNativeRefresh >= 15 * 60 * 1000) {
        void refreshConnection(true);
      } else void syncInstalled();
    }, 60 * 1000);
    sendNative({ type: 'init', requestId: nativeInitId });
    return () => {
      window.removeEventListener('focus', checkHealth);
      clearInterval(healthTimer);
      clearInterval(updateTimer); clearInterval(knowledgeTimer); catalogRequest?.abort();
    };
  });
  $effect(() => {
    if (!connected) skillSyncRequest?.abort();
    if (!connected || hasSkills) skillSyncError = '';
  });

  onDestroy(() => {
    disposed = true;
    closeSocket();
    if (teamReturnTimer !== undefined) clearTimeout(teamReturnTimer);
    clearTimeout(nativeSettleTimer);
    skillSyncRequest?.abort();
    window.removeEventListener('message', native);
    for (const pending of snapshots.values()) clearTimeout(pending.timer);
  });

  $effect(() => {
    const sky = setupCanvas || welcomeCanvas;
    if (!sky) return;
    const motion = createMotion(panel, sky, miniCanvas);
    $effect(() => {
      const shown = view === 'setup' || (welcome && view === 'chat');
      motion.update({
        welcome: shown, home: shown && !drawer && !popover && !minimized,
        mini: minimized, status: miniState, skill: skills.find(item => item.name === preview) || selectedSkill || null,
      });
    });
    return () => motion.destroy();
  });

  function previewSkill() {
    const button = panel.querySelector<HTMLElement>('[data-welcome-skill]:hover:not(:disabled)')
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
    tier = 'all';
    if (canSyncTeam(capabilities)) void syncInstalled();
    else if (hasUnloadedTeamSkills(capabilities)) refreshTeamOnReturn();
    await showView('skills');
  }

  async function choose(item: any) {
    const target = inputDraft;
    if (!item.ready || !target || sending) return;
    await showView('chat', false);
    if (inputDraft === target && !sending) promptInput?.insert(item);
  }

  function skillLayout(list: HTMLElement) {
    const top = list.getBoundingClientRect().top;
    const layout = new Map<string, {item:HTMLElement, y:number}>();
    for (const item of list.querySelectorAll<HTMLElement>('.vd-skill-row, .vd-sec-head, .vd-collapse-btn, .vd-empty')) {
      const name = item.querySelector<HTMLElement>('[data-like]')?.dataset.like;
      const group = item.closest<HTMLElement>('[data-group]')?.dataset.group;
      layout.set(name || group + ':' + item.className, {item, y:item.getBoundingClientRect().top - top});
    }
    return layout;
  }

  async function favorite(e: MouseEvent) {
    const button = e.currentTarget as HTMLButtonElement;
    const name = button.dataset.like!;
    const list = button.closest<HTMLElement>('#popover-list, #page-list');
    const before = list && !matchMedia('(prefers-reduced-motion: reduce)').matches ? skillLayout(list) : null;
    const adding = !favorites.includes(name);
    favorites = adding ? [...favorites,name] : favorites.filter(id => id !== name);
    sendNative({type:'save-favorites', names:[...favorites]});
    await tick();
    const heart = list ? list.querySelector<HTMLButtonElement>('[data-like="' + CSS.escape(name) + '"]') : button;
    heart?.classList.toggle('is-burst', adding);
    if (e.detail === 0) (heart || list?.querySelector<HTMLElement>('[data-toggle-other]') || searchInput)?.focus();
    if (!list || !before) return;
    const timing = {delay:70, duration:420, fill:'backwards' as const, easing:getComputedStyle(list).getPropertyValue('--ease-soft').trim()};
    for (const [key,{item,y}] of skillLayout(list)) {
      const start = before.get(key)?.y;
      if (start === undefined) item.animate([{opacity:0},{opacity:1}],timing);
      else if (Math.abs(start-y) > .5) {
        if (key === name) item.classList.add('is-relocating');
        item.animate([{transform:'translateY(' + (start-y) + 'px)'},{transform:'none'}],timing);
      }
    }
  }

  function toast(text: string) { toastText = text; toastSerial++; }
  function dismiss() { toastText = ''; }
  $effect(() => {
    if (!toastText) return;
    toastSerial;
    const timer = setTimeout(dismiss,2200);
    return () => clearTimeout(timer);
  });

  async function detectConnector() {
    let service;
    try {
      const response = await fetch(base + '/health', {signal:AbortSignal.timeout(1800),redirect:'error',credentials:'omit'});
      if (response.ok) service = await response.json();
    } catch { /* The independent setup agent may still be available. */ }
    detectedVersion = service?.product === 'vizzie-deskmate' ? service.version : '';
    if (mac) route = await setupRoute(service) ?? (MAC_INSTALLER ? 'install' : undefined);
    detecting = false;
    return !!detectedVersion;
  }

  async function refreshFrom(label: string) {
    if (refreshBusy || refreshing || connecting) return;
    refreshBusy = true;
    try {
      let ok;
      if (!token) ok = await detectConnector();
      else if (connected) ok = await refreshConnection();
      else await retryConnection();
      if (label === '连接状态') await checkReleases(true);
      if (label === '技能列表' && capabilities?.team?.nativeUpdates && capabilities.team.status !== 'ready') return;
      if (ok && (!token || connected) && !error && (label !== '连接状态' || !releaseError)) toast(label + '已刷新');
    } finally { refreshBusy = false; }
  }

  const disconnectDisabled = $derived(!connected || !!linkIssue || anyBusy || pendingInput || updating || !!openingChat || creatingChat);
  function disconnect(confirmed?: boolean) {
    if (confirmed !== true || disconnectDisabled) return;
    closeSocket();
    ++viewGeneration;
    clearChats();
    detectedVersion = installed.connector || detectedVersion;
    linkIssue = '';
    token = error = '';
    catalogRequest?.abort();
    installed = { connector: '', manifest: false };
    releases = {};
    reviewedCatalog = releaseError = false;
    setupExpired = false;
    capabilities = null;
    connection = 'unpaired';
    synchronization = 'syncing';
    save();
    void showView('setup');
  }

  function closeDrawer() {
    drawer = false;
    historyButton?.focus();
  }

  const historyGroups = $derived.by(() => {
    const today = new Date().setHours(0,0,0,0);
    const sorted = chats.filter(c => c.seq || c.renamed || c.title !== '新对话' || hasInput(sessions[c.id]?.draft))
      .sort((a,b) => b.updatedAt - a.updatedAt);
    const other = sorted.filter(c => !activeStates.includes(c.state));
    return [
      {label:'进行中', items:sorted.filter(c => activeStates.includes(c.state))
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
    const row = chats.find(c => c.id === id);
    if (!row || !title || row.title === title) return;
    const pairing = token;
    try {
      const result = await api('/chats/' + id + '/rename',{title});
      const current = chats.find(c => c.id === id);
      if (current && pairing === token) { current.title = result.title; current.renamed = true; }
    } catch (e: any) {
      if (pairing !== token) return;
      if (e?.code === 'history_full') drawer = true;
      fail(e);
    }
  }
</script>

{#snippet knowledgeControls()}
  {#if knowledge}
    <div class="knowledge-controls">
      <span>知识包 {knowledge.installedVersion || '未安装'}</span>
      {#if knowledgeUpdating}
        <span role="status">{knowledge.phase === 'waiting' ? '等待任务结束后更新' : knowledge.phase === 'activating' ? '正在启用…' : knowledge.phase === 'authenticating' ? '等待登录…' : '正在下载…'}</span>
      {:else}
        <button type="button" class="secondary" disabled={checkingKnowledge || updating}
          onclick={() => syncKnowledge(knowledgeAvailable || !knowledge.installedVersion || knowledge.phase === 'failed' || knowledge.checkIssue === 'login'
            ? 'install' : 'refresh')}>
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

{#snippet repairPrompt(issue: string, prompt: string)}
  {@const copied = copyMessage === copiedUpdateHelp}
  <div class="vd-repair">
    <div class="vd-repair-message" role="status">
      {#if copied}
        <strong><span aria-hidden="true">{@html icon('tick', 12)}</span>{copyMessage}</strong>
        <p>请在豆包工作中粘贴并发送。</p>
      {:else if copyMessage}
        <p class="vd-copy-error">{copyMessage}</p>
      {:else}
        <p>{prompt}</p>
      {/if}
    </div>
    <button type="button" class="vd-action is-compact" class:is-primary={!copied}
      disabled={actionBusy} onclick={() => recoverUpdate('copy', issue)}>
      {@html icon('copy', 13)}{copyMessage ? '重新复制' : '复制修复指令'}
    </button>
  </div>
{/snippet}

{#snippet recovery()}
  {#if token || installed.connector}
    <div class="vd-service">
      {#if linkIssue === 'doubao' && !feedback}
        {#if mac && !updating && !autoTarget && connectorUpdate.startupIssue !== 'doubao_upgrade'}
          <button type="button" class="vd-action is-compact" disabled={downloadingHelper} onclick={recoverPanel}>登录豆包工作</button>
        {:else if !updating && !autoTarget && canRepair}
          <button type="button" class="vd-action is-compact" onclick={() => updateConnector(installed.connector)}>修复连接</button>
        {:else if !updating && !canAutoUpdate && availableUpdate && updater === 'available'}
          <button type="button" class="vd-action is-compact" onclick={() => updateConnector(availableUpdate!.version)}>更新并重新连接</button>
        {:else if !updating}
          <p role="status">{connectorUpdate.startupIssue === 'doubao_upgrade' ? '正在等待豆包更新，完成后会自动连接。' : '正在等待豆包工作就绪，恢复后会自动连接。'}</p>
        {/if}
      {:else if linkIssue === 'connector' && (!switching || recoveryNeeded)}
        {#if migrationHint}
          <p role="status">{migrationHint}</p>
        {:else}
          <p role="status">{recoveryNeeded ? '仍未连接。修复会保留你的对话和草稿。' : '正在自动重连，你可以继续编辑草稿。'}</p>
        {/if}
        {#if recoveryNeeded}
          <button type="button" class="vd-action is-compact" disabled={downloadingHelper}
            onclick={recoverPanel}>{downloadingHelper ? '正在准备…' : mac ? '修复连接' : '下载修复助手'}</button>
        {/if}
      {:else if linkIssue === 'authorization'}
        <p role="status">{setup && !setup.panel ? `解压后双击「${approvalFile}」并允许连接。完成后会自动返回对话。` :
          setupExpired ? '授权已过期，请重试。' : '重新授权会保留原账号的草稿，无需重新安装。'}</p>
      {:else if linkIssue === 'account'}
        <p role="status">请切回原账号，或重启本机连接器并重新打开插件。</p>
      {:else if connectorAhead}
        <button type="button" class="vd-action is-compact" onclick={() => sendNative({ type: 'close-plugin' })}>关闭插件</button>
      {:else if feedback}
        {#if feedback.action === 'copy'}
          {@render repairPrompt(feedback.issue, helperFailed ? migrationHint : feedback.message)}
        {:else}
          <p role="status">{feedback.message}</p>
          <div class="vd-recovery-actions">
            {#if storageOpened && feedback.action === 'storage'}
              <button type="button" class="vd-action is-compact" disabled={actionBusy} onclick={() => recoverUpdate('retry', feedback!.issue)}>腾出空间后重试</button>
            {:else}
              <button type="button" class="vd-action is-compact" disabled={actionBusy}
                onclick={() => mac && feedback!.action === 'login' ? recoverPanel() : recoverUpdate(feedback!.action, feedback!.issue)}>{feedback.label}</button>
            {/if}
            {#if feedback.issue === 'access_denied' && recoveryVersion}
              <button type="button" class="vd-action is-compact" disabled={actionBusy || downloadingHelper}
                onclick={() => recoverUpdate('helper', feedback!.issue)}>选择已下载的安装包</button>
            {/if}
          </div>
          {#if (connectorUpdate.failureCount || 0) >= 2 && !['doubao_upgrade', 'restored', 'local_problem'].includes(feedback.issue)}
            {@render repairPrompt(feedback.issue, '仍然无法更新？')}
          {/if}
        {/if}
      {:else if migrationTarget}
        {#if !copyMessage}<p role="status">{migrationHint}</p>{/if}
        {@render repairPrompt('repair', '助手未能完成？')}
      {:else if recoveryNeeded}
        <p role="status">暂时连不上更新程序，正在重试。</p>
        {#if assistantFallback}
          <button type="button" class="vd-action is-compact" disabled={downloadingHelper} onclick={() => useMigrationHelper(recoveryVersion!)}>使用更新助手</button>
        {/if}
      {:else if (needsHelper || (releaseError && !installed.manifest)) && !updating}
        <div class="vd-repair">
          <p>{releaseError ? '暂时无法检查更新。' : '此版本需要更新助手。'}</p>
          <button type="button" class="vd-action is-compact is-signal" disabled={downloadingHelper} onclick={migrateLegacy}>
            {@html icon('download', 13)}{downloadingHelper ? '正在准备…' : '下载一次性更新助手'}
          </button>
        </div>
      {:else if releaseError}
        <p role="status">未能检查更新，请稍后刷新。</p>
      {:else if canRepair && connected && !updating}
        <button type="button" class="vd-action is-compact is-quiet" onclick={() => updateConnector(installed.connector)}>修复连接</button>
      {:else if connection === 'incompatible' && reviewedCatalog && !availableUpdate}
        {@render repairPrompt('repair', '暂时没有可安装的兼容版本。')}
      {/if}
      {#if catalogMessage}<p role="status">{catalogMessage}</p>
      {:else if reviewedCatalog && !releases.connector && connectorUpdate.phase === 'failed' && updateIssue(connectorUpdate) === 'release_changed'}
        <p role="status">暂时没有可获取的正式版本。</p>
      {/if}
      {@render knowledgeControls()}
      {#if updateNotice && !feedback}<p role="status">{updateNotice}</p>{/if}
      {#if token && (connection === 'incompatible' || connectorUpdate.phase === 'waiting' || migrationTarget)}
        {#key token}<DoubaoUpdateInteractions {api} />{/key}
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet setupAction()}
  {#if linkIssue === 'authorization'}
    {#if setup}
      <button type="button" class="vd-action is-compact" onclick={() => setup = undefined}>取消授权申请</button>
    {:else}
      <button type="button" class="vd-action is-compact" disabled={downloadingHelper} onclick={recoverPanel}>{downloadingHelper ? '正在准备…' : '重新授权'}</button>
    {/if}
  {:else if token}
    {#if !(linkIssue === 'connector' && recoveryNeeded || linkIssue === 'doubao' && (canRepair || availableUpdate || feedback))}
      <button type="button" class="vd-action is-compact" disabled={connecting || updating} onclick={retryConnection}>重新连接</button>
    {/if}
  {:else}
    <button type="button" class="vd-action is-compact" onclick={() => showView('setup')}>返回引导</button>
  {/if}
{/snippet}

{#snippet refresh(id: string, label: string)}
  <button type="button" id={id+'-refresh-btn'} class="vd-mini-btn" data-refresh={label} aria-label={'刷新'+label}
    aria-busy={refreshBusy || refreshing || undefined} disabled={refreshBusy || refreshing || connecting || updating}
    onclick={() => refreshFrom(label)}>{@html icon('refresh')}刷新</button>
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

{#snippet installTeam(disabled = false)}
  在豆包工作左侧点击「插件·技能」，<br />
  {#if teamPlugin}
    搜索并{disabled ? '启用' : '安装'}「<span class="vd-plugin-name">{teamPlugin}</span>」。
  {:else}
    安装或启用团队插件。
  {/if}
{/snippet}

<svelte:head><title>{pluginName}</title></svelte:head>
<svelte:window onfocus={refreshTeamOnReturn} onkeydown={windowKeydown} oninput={dismiss}
  onpointerdown={(e) => { if (popover && !footer?.contains(e.target as Node)) popover = null; }} />
<svelte:document onvisibilitychange={refreshTeamOnReturn} />

<main id="vd-frame" class="vd-frame vd-theme-dark" class:is-minimized={minimized} class:is-busy={processing}
  bind:this={panel} style:--mini-tone={mini.color} tabindex="-1">
  {#if setup?.panel}
    {@const pending = setup}
    {#key pending}
      <PanelSetup {base} team={teamConfig} setup={pending} pairing={linkIssue === 'authorization' ? '' : token}
        cancel={cancelPanel} download={downloadInstaller} alternate={() => beginPanel('assistant')}
        retry={() => beginPanel(pending.panel!, false)}
        connected={(value:string) => { if (!disposed && pending === setup) void finishPanel(value); }} />
    {/key}
  {/if}
  <button id="restore-btn" type="button" bind:this={restoreButton} disabled={resizingPanel} onclick={togglePanel}
    aria-label={'展开设计同桌，' + mini.label} data-mode={mini.mode}>
    <span class="vd-status-dot" class:is-waiting={mini.mode.startsWith('waiting')} aria-hidden="true"></span>
    <span id="mini-label" aria-live="polite">{mini.label}</span>
    <canvas id="mini-art" width="228" height="114" bind:this={miniCanvas} aria-hidden="true"></canvas>
    {@html icon('restore')}
  </button>
  <button id="history-drawer-btn" type="button" class="vd-conv-select" class:is-active={drawer} class:vd-hidden={view !== 'chat'}
    title={drawer ? '收起历史对话' : '打开历史对话'} aria-label={drawer ? '收起历史对话' : waitingElsewhere.length ? '历史对话，' + waitingElsewhere.length + ' 个等你处理' : '打开历史对话'} aria-expanded={drawer}
    disabled={!connected || !!linkIssue} aria-controls="history-drawer" bind:this={historyButton} onclick={() => { drawer = !drawer; preview=null; popover=null; }}>
    {@html icon('history')}
    {#if waitingElsewhere.length && !drawer}
      <span class="vd-history-alert" title="有对话等你处理">{waitingElsewhere.length}</span>
    {/if}
  </button>
  <div class="vd-masthead" inert={drawer}>
    <div class="vd-brand"><span class="vd-logo">{@html mark()}</span><strong>Vizzie Deskmate</strong><span class="vd-brand-cn">设计同桌</span></div>
    <div id="conv-bar" class="vd-conv-bar" class:vd-hidden={view !== 'chat'}>
      <div class="vd-conv-left">
        {#if renaming && renaming === chatId && !drawer}
          {@render titleInput(chatId,chatTitle,true)}
        {:else}
          <button type="button" id="conv-title" class="vd-conv-title" title="双击重命名对话" ondblclick={() => !welcome && editTitle(chatId)}>{chatTitle}</button>
        {/if}
      </div>
      <button id="btn-new-chat" type="button" class="vd-new-chat" title="新对话" aria-label="新对话"
        disabled={!synchronized || creatingChat || !!openingChat} onclick={() => newChat()}>{@html icon('new')}</button>
    </div>
    <div class="vd-header-actions">
      <span class="vd-header-sep" aria-hidden="true"></span>
      <span id="conn-status" class="vd-conn">
        <span class="vd-status-dot" class:is-online={!pending && connected} class:is-waiting={pending} aria-hidden="true"></span>
        <span id="conn-label">{switching ? '正在更新' : connectionLabel}</span>
      </span>
      <button id="settings-btn" type="button" class="vd-icon-btn" class:has-update={hasUpdate || knowledgeAttention} class:is-active={view==='settings'}
        aria-label="连接设置" title={hasUpdate || knowledgeAttention ? '连接设置，有更新状态' : '连接设置'}
        aria-pressed={view === 'settings'} disabled={connection==='initial'} onclick={() => showView(view === 'settings' && (draft || !token) ? (token ? 'chat' : 'setup') : 'settings')}>
        {@html icon('settings')}
      </button>
      <button id="minimize-btn" type="button" class="vd-icon-btn" title="收起" aria-label="收起" bind:this={minimizeButton}
        disabled={connection==='initial' || resizingPanel} onclick={togglePanel}>{@html icon('minimize')}</button>
    </div>
  </div>
  {#if error && !upgradingToConnect}
    <div class="vd-notice" role="alert">
      <span>{error}</span>
      {#if view==='chat' && draft?.targetWarning?.message===error}
        <button type="button" class="vd-target-confirm" disabled={!canSend} onclick={()=>submit(draft.targetWarning?.token)}>在当前页发送</button>
      {/if}
      {#if view==='chat' && error && selectionCount && !draft?.detached && capabilities?.detachedSelection && draft?.selectionFailed}
        <button type="button" class="vd-target-confirm" onclick={toggleSelection}>仅提问</button>
      {/if}
      <button type="button" class="vd-icon-btn is-small" aria-label="关闭提示" onclick={() => error=''}>{@html icon('close')}</button>
    </div>
  {/if}
  <div id="view-chat" class="vd-body" class:vd-hidden={view !== 'chat'} inert={drawer}>
    <div id="messages-area" class="vd-messages vd-scroll" role="log" aria-label="对话" bind:this={messagesElement} onscroll={trackScroll}>
      <DoubaoWelcome visible={welcome} bind:canvas={welcomeCanvas} {skills} {skill} {favorites} {favorite} {choose} preview={previewSkill} {expand}
        showSkills={!!teamConfig} suggest={(text: string) => promptInput?.suggest(text)} disabled={!draft || sending} />
      {#if !welcome}
        <div class="vd-turns" use:watchMessages>
          <DoubaoMessages {messages} answers={draft?.answers} rejected={draft?.rejected}
            recoverDraft={(requestId: string) => draft?.rejected?.[requestId] && newChat(draft.rejected[requestId])}
            {chatId} {token} {state} {executionOpen} {interactionTurnActive} {stopping} {synchronized}
          {sendingPermission} {permission} {answerQuestion} {openNode} {replyStatusLabel} {toast} {skills}
          {sendNative} fileKey={selection?.fileKey || ''} pageId={selection?.pageId || ''} {fileIndexReady} {fileIndexFailed} {retryFiles} />
        </div>
      {/if}
    </div>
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
      {#if selectionOverflow || (synchronized && skill && !selectedSkill) || (failedDraft && !error && !sending)}
        <div class="vd-notice" role="alert">
          <span>{selectionOverflow ? '最多附带 12 个图层，请缩小选区。' :
            synchronized && skill && !selectedSkill ? '所选技能不可用，请删除标签或选择其他技能。' :
            failedDraft?.notices[0]?.text || replyLabels.not_sent}</span>
          {#if selectionOverflow && capabilities?.detachedSelection}
            <button type="button" class="vd-target-confirm" onclick={toggleSelection}>仅提问</button>
          {/if}
        </div>
      {/if}
      <div class="vd-composer">
        <DoubaoEditor bind:this={promptInput} {hasSkills} draft={inputDraft} selected={selectedSkill} {submit} {slash} {picker} {dismiss} disabled={!inputDraft || sending || draft?.historyOnly} />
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
          <button id="attach-btn" type="button" title="添加附件" aria-label="添加附件" class="vd-tool-icon" disabled={!inputDraft || addingFiles || sending || draft?.historyOnly}
            onclick={() => { popover=null; attachmentInput?.click(); }}>{@html icon('attach')}</button>
          {#if teamConfig}
            <button id="composer-skill-btn" type="button" title={hasSkills ? '选择技能 (/)' : '全部技能'} class="vd-skill-trigger"
              class:is-active={popover==='skills'} disabled={!inputDraft || sending || draft?.historyOnly} onclick={() => hasSkills ? togglePopover('skills') : expand()}>
              {@html icon('skill')}<span>技能</span>{#if hasSkills}<span class="vd-kbd-hint">/</span>{/if}
            </button>
          {/if}
          <button id="run-settings-btn" type="button" class="vd-model-btn" title={modelTitle} aria-label={permissionMode === 'always_allow' ? '运行设置，本对话全部允许' : '运行设置'}
            class:is-active={popover==='run'} aria-expanded={popover==='run'} bind:this={runButton} onclick={() => togglePopover('run')}>
            <span class="vd-model-orb" aria-hidden="true"></span>
            <span id="run-model-label" class="vd-model-label">{permissionMode === 'always_allow' ? '全部允许 · ' + (selectedModel?.name || model) : modelTitle}</span>{@html icon('model-chev')}
          </button>
          {#if busy}
            <button id="stop-btn" type="button" class="vd-stop-btn" title="停止任务" disabled={!activeRequestId || stopping || state==='cancelling' || !connected} onclick={cancel}>
              <span class="vd-stop-ring" aria-hidden="true"></span>{@html icon('stop')}<span class="sr-only">停止</span>
            </button>
          {:else if draft?.historyOnly}
            <button type="button" class="vd-mini-btn" disabled={!synchronized || creatingChat || !!openingChat || addingFiles}
              onclick={() => newChat()}>{@html icon('new')}新对话</button>
          {:else}
            <button id="send-btn" type="button" class="vd-send-btn" title="按 Enter 发送" disabled={!canSend} onclick={submit}>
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
                <button id="popover-expand-btn" type="button" title="展开为全高技能列表" class="vd-mini-btn" onclick={expand}>{@html icon('expand')}展开</button>
                <button id="popover-close-btn" type="button" class="vd-icon-btn is-small" aria-label="关闭技能列表" onclick={() => { popover=null; promptInput?.focus(); }}>{@html icon('close')}</button>
              </div>
            </div>
            <input id="popover-search" type="text" class="vd-search-input" bind:this={searchInput} bind:value={query}
              onkeydown={e => picker?.keydown(e)} placeholder="搜索技能名称、作者、简介或 /命令…" />
          </div>
          <DoubaoSkillList bind:this={picker} {skills} {skill} {favorites} {favorite} {choose} {query} compact bind:otherExpanded notice={teamStatusMessage} />
        </div>
      {:else if popover === 'run'}
        <DoubaoRun models={capabilities?.models || []} {model} {changeModel} bind:effort {effortLabels}
          permissions={capabilities?.permissionOptions} {permissionMode} {changePermissionMode} {refresh} close={() => { popover=null; promptInput?.focus(); }} />
      {:else if popover === 'selection'}
        <div id="selection-popover" class="vd-popover">
          <div class="vd-popover-head">
            <div class="vd-popover-title-row">
              <strong>当前选区 <span style="font:500 10px/1 var(--font-mono);color:var(--vd-faint)">{selectionCount} 个图层</span></strong>
              {#if capabilities?.detachedSelection}
                <button class="vd-mini-btn" type="button" onclick={toggleSelection}>不带选区提问</button>
              {/if}
              <button id="selection-close-btn" type="button" class="vd-icon-btn is-small" aria-label="关闭当前选区" onclick={() => popover=null}>{@html icon('close')}</button>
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
  </div>

  {#if view === 'setup'}
    <DoubaoSetup {detecting} route={alternateSetup ? undefined : route} beginPanel={beginPanel} alternate={() => alternateSetup = true}
      bind:canvas={setupCanvas} team={teamConfig} {installTeam} {setup} {saveSetup}
      existing={!!detectedVersion} connecting={!!token} ready={setupReady} expired={setupExpired} {syncDelayed} {retrySetupSync} />
  {:else if view === 'skills'}
    <div id="view-skills" class="vd-skills-page">
      <div class="vd-skills-head">
        <div class="vd-page-heading">
          <div style="display:flex;align-items:baseline;gap:9px">
            <h2 tabindex="-1" bind:this={viewHeading}>全部技能</h2>
            {#if !showTeamGuide}<span id="skills-count-badge" class="vd-count-badge">{skills.filter(s => s.ready).length} 个可用</span>{/if}
          </div>
          <div class="vd-header-actions">
            {#if !showTeamGuide}{@render refresh('page','技能列表')}{/if}
            <button id="page-close-btn" type="button" class="vd-icon-btn" title="返回对话" aria-label="返回对话" onclick={() => showView('chat')}>{@html icon('close')}</button>
          </div>
        </div>
        {#if !showTeamGuide}
          <input id="page-search" type="text" class="vd-search-input" placeholder="搜索技能名称、作者、简介或 /命令…" bind:this={searchInput} bind:value={query} />
          <div class="vd-segments" role="group" aria-label="筛选技能">
            {#each [['all','全部'],['curated','仅精选'],['community','设计师贡献']] as [key,label]}
              <button type="button" data-tier={key} class:is-active={tier===key} aria-pressed={tier===key} onclick={() => tier=key}>{label}</button>
            {/each}
          </div>
        {/if}
      </div>
      {#if showTeamGuide}
        {@const syncing = !!skillSyncRequest}
        {@const manualSync = canSyncTeam(capabilities)}
        <div class="vd-team-guide vd-scroll">
          {#if syncing || (team.issue === 'syncing' && !skillSyncError)}
            <h3>{@html icon('skill', 16)}正在同步团队技能</h3>
            <p role="status">技能就绪后会自动显示，可先返回对话。</p>
          {:else if team.status === 'missing' || team.issue === 'disabled' || (manualSync && skillSyncError)}
            <h3>{@html icon('skill', 16)}启用团队知识包</h3>
            <p>{@render installTeam(team.issue === 'disabled')}</p>
            {#if !manualSync}
              <p>连接器更新后即可一键同步。旧版可在豆包工作新建任务并发送一条消息，再回来刷新。</p>
            {/if}
          {:else}
            <p role="status">{teamStatusMessage || '暂时无法读取团队技能，请稍后刷新。'}</p>
          {/if}
          {#if manualSync}
            {#if !syncing && (!capabilities.passiveTeamSync || capabilities.canRetryTeamSync)}
              <p class="vd-sync-note">必要时会在独立的豆包会话里发一次「你好」。</p>
            {/if}
            {#if skillSyncError}<p role="status">{skillSyncError}</p>{/if}
            <button type="button" class="vd-action is-compact is-signal" disabled={refreshBusy || refreshing || updating}
              aria-busy={syncing} onclick={syncTeamAfterInstall}>
              {@html icon('refresh', 14)}{syncing ? '正在同步技能…' : skillSyncError ? '重新同步' : team.issue === 'disabled' ? '已启用，同步技能' : '已安装，同步技能'}
            </button>
          {:else}
            <button type="button" class="vd-action is-compact is-primary" disabled={refreshBusy || refreshing || updating}
              onclick={() => refreshFrom('技能列表')}>{@html icon('refresh', 14)}{refreshBusy || refreshing ? '刷新中…' : '刷新技能'}</button>
          {/if}
        </div>
      {:else}
        <DoubaoSkillList {skills} {skill} {favorites} {favorite} {choose} {query} {tier} bind:otherExpanded notice={teamStatusMessage} />
        <div class="vd-skills-foot">
          <span>{team?.packages?.[0]?.source === 'preview' ? '仅限开发环境' : '技能由豆包工作同步'}{team?.nativeUpdates && teamVersion ? ' · ' + teamVersion : ''}</span>
          {#if team?.status === 'missing' && teamConfig && !teamConfig.enterpriseOnly && !knowledge}
            <a href={teamConfig.installUrl} target="_blank" rel="noopener noreferrer" onclick={() => teamInstallPending = true}>安装团队技能</a>
          {/if}
        </div>
      {/if}
    </div>
  {:else if view === 'settings'}
    <section id="view-settings" class="vd-settings-page" aria-labelledby="settings-title">
      <div class="vd-page-heading vd-settings-head">
        <h2 id="settings-title" tabindex="-1" bind:this={viewHeading}>连接设置</h2>
        <div class="vd-header-actions">
          {@render refresh('settings','连接状态')}
          {#if draft}
            <button id="settings-close-btn" type="button" class="vd-icon-btn" title="返回对话" aria-label="返回对话" onclick={() => showView('chat')}>{@html icon('close')}</button>
          {/if}
        </div>
      </div>
      <div class="vd-settings-body vd-scroll">
        <DoubaoTopology {connected} {pending} detected={!!(detectedVersion || installed.connector || connected)} label={topoLabel}
          paired={!!token} {linkIssue} connectorVersion={installed.connector || detectedVersion}
          updating={updating || verifyingUpdate} {disconnect} {setupAction} {recovery}
          latest={!!releases.connector && !availableUpdate && !hasUpdate && !releaseError} phase={connectorUpdate.phase}
          {disconnectDisabled} />
      </div>
    </section>
  {/if}

  {#key toastSerial}
    <div id="vd-toast" class="vd-toast" class:vd-hidden={!toastText} role="status" aria-atomic="true"><span>{toastText}</span></div>
  {/key}
  {#if drawer}<button type="button" id="history-scrim" class="vd-drawer-scrim" aria-label="收起历史对话" tabindex="-1" onclick={closeDrawer}></button>{/if}
  <aside id="history-drawer" class="vd-history-drawer" aria-label="历史对话" aria-hidden={!drawer} inert={!drawer}
    class:is-open={drawer} class:is-entering={drawer}>
    <div class="vd-drawer-head"><strong>历史对话</strong></div>
    <div class="vd-drawer-new-wrap">
      <button id="drawer-new-chat" type="button" class="vd-drawer-new-btn" disabled={!synchronized || creatingChat || !!openingChat} onclick={() => newChat()}>
        {@html icon('plus')}新对话
      </button>
    </div>
    <div id="history-list" class="vd-drawer-list vd-scroll">
      {#each historyGroups as group (group.label)}
        <div class="vd-drawer-group-label">{group.label}</div>
        {#each group.items as chat (chat.id)}
          <div class="vd-drawer-item" class:is-active={chat.id===chatId && !welcome}>
            {#if drawer && renaming===chat.id}
              {@render titleInput(chat.id,chat.title)}
            {:else}
              {@const unsent = !chat.seq && !chat.renamed && sessions[chat.id]?.draft}
              {@const title = unsent && (unsent.prompt.trim() || unsent.attachments[0]?.name || skills.find(s => s.name === unsent.skill)?.displayName) || chat.title}
              <button type="button" class="vd-drawer-item-main" data-chat-id={chat.id} disabled={!connected || !!linkIssue || !!openingChat} onclick={() => selectChat(chat.id)}>
                <span class="vd-drawer-item-title" title={title}>{title}</span>
                <span class="vd-drawer-item-meta">
                  {#if stateLabels[chat.state] && chat.state !== 'done'}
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
              </button>
              <button type="button" class="vd-drawer-rename" aria-label="重命名对话" title="重命名对话" onclick={() => editTitle(chat.id)}>{@html icon('pencil')}</button>
            {/if}
          </div>
        {/each}
      {:else}
        <div class="vd-empty">暂无历史对话</div>
      {/each}
    </div>
  </aside>
</main>
