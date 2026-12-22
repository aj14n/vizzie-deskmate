<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte';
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
  import DoubaoPermission from './DoubaoPermission.svelte';
  import DoubaoUpdateInteractions from './DoubaoUpdateInteractions.svelte';
  import { MAX_ASSET_BYTES, MAX_INPUT_BYTES } from '../../bridge/doubao-operation-contract.js';
  import { doubaoReplies, latestTurnOutcome } from '../../bridge/doubao-reply.js';
  import { copyRepairInstruction, hasUpdateDestination, openUpdateDestination } from '../doubao-update-help.js';
  import DoubaoSetup from './DoubaoSetup.svelte';
  import { claimSetup, validSetup } from '../doubao-onboarding.js';
  import { updateFeedback, updateIssue } from './connector-update-feedback.js';
  import { downloadMigrationHelper } from '../doubao-migration.js';
  import { hasNewerRelease, parseConnectorCatalog, retryableConnectorFailure } from '../doubao-updates.js';
  import { applySkillMinimum, readTeamConfig } from '../doubao-team-config.js';
  import { PLUGIN_ID, CONNECTOR_PORT } from '../doubao-plugin-config.js';

  type View = 'setup' | 'chat' | 'skills' | 'settings';
  type Popover = 'selection' | 'run' | 'skills';
  type Connection = 'initial' | 'unpaired' | 'connecting' | 'online' | 'offline' | 'reconnecting' | 'incompatible';
  type Synchronization = 'syncing' | 'retrying' | 'synced';
  type EventStream = { events: any[]; pending: Map<number, any>; state: string; stateSeq: number };
  type ReadSnapshot = { events: any[]; state: string; seq: number };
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
  const livePermissionLabels: Record<string, string> = {
    allow_once: '允许本次', allow_always: '始终允许', reject_once: '拒绝', reject_always: '始终拒绝',
  };
  function permissionOptionLabel(option: { kind?: string; name?: string; optionId?: string }) {
    const fallback = livePermissionLabels[option.kind ?? option.optionId ?? ''];
    const name = option.name?.trim();
    if (!name) return fallback || option.optionId || '未知选项';
    if (/^(?:allow|reject|deny)(?: once| always)?$|^always (?:allow|reject|deny)$/i.test(name)) return fallback || name;
    return name;
  }
  const effortLabels: Record<string, string> = { minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' };
  const layerLabels: Record<string, string> = {
    FRAME: '画框', COMPONENT: '组件', COMPONENT_SET: '组件集', INSTANCE: '实例', GROUP: '编组',
    TEXT: '文字', RECTANGLE: '矩形', ELLIPSE: '椭圆', VECTOR: '矢量', SECTION: '分区',
    LINE: '直线', STAR: '星形', POLYGON: '多边形', BOOLEAN_OPERATION: '布尔图形', TEXT_PATH: '路径文字', SLICE: '切片',
  };

  let token = $state(''), chatId = $state('');
  type Setup = { verifier: string; expiresAt: number };
  let setup = $state.raw<Setup | undefined>();
  let setupExpired = $state(false);
  let syncDelayed = $state(false);
  let setupCanvas = $state<HTMLCanvasElement>();
  let view = $state<View>('chat'), popover = $state<Popover | null>(null);
  let connection = $state<Connection>('initial'), error = $state('');
  let synchronization = $state<Synchronization>('syncing');
  let capabilities = $state<any>(null), chats = $state<any[]>([]), events = $state<any[]>([]);
  type ReplyFile = { id: string; name: string; bytes: number; reference: number };
  let fileIndex = $state<{ chatId: string; token: string; through: string; files: Record<string, ReplyFile[]> }>();
  let fileIndexFailed = $state(false), fileRetry = $state(0);
  function retryFiles() { fileRetry++; }
  let executionOpen = $state<Record<string, boolean>>({});
  let selection = $state<any>(null), state = $state('idle'), model = $state(''), effort = $state('medium');
  let savedPermissionMode = $state('ask_always');
  let drafts = $state<Record<string, Draft>>({});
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
    backgroundUpdate?: boolean; attemptId?: string; failureCount?: number; missingBytes?: number };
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
  const needsMigration = $derived(!!token && !!installed.connector && !canCheckReleases() && !connectorAhead);
  const offlineWithoutCatalog = $derived(!!token && !releases.connector && (connection === 'offline' || connection === 'reconnecting'));
  const recoveryVersion = $derived(releases.connector?.version);
  const failure = $derived.by(() => {
    if (updating) return null;
    if (helperFailed || actionIssue || updateIncomplete) return { phase: 'failed', version: repairFor?.version || recoveryVersion, issue: actionIssue || 'local_problem', missingBytes: repairFor?.missingBytes };
    if (migrationTarget || updater === 'legacy' || connectorUpdate.phase !== 'failed') return null;
    if (reviewedCatalog && connectorUpdate.version !== releases.connector?.version) return null;
    return connectorUpdate;
  });
  const autoEnabled = $derived(CONNECTOR_PORT === 4322 && connectorUpdate.backgroundUpdate !== false && !connectorAhead);
  const retryPending = $derived(autoEnabled && !!availableUpdate && failure === connectorUpdate && retryableConnectorFailure(connectorUpdate));
  const feedback = $derived(!retryPending && failure && updateFeedback(failure, hasUpdateDestination));
  const assistantFallback = $derived(token && recoveryVersion && !feedback &&
    (recoveryNeeded || !updating && connection === 'offline'));
  const needsHelper = $derived(needsMigration || updater === 'legacy' && !!availableUpdate);
  const hasUpdate = $derived(needsHelper || recoveryNeeded || !!feedback || !!updateNotice || connectorAhead);
  const switching = $derived(connectorUpdate.phase === 'installing' || verifyingUpdate);
  let minimized = $state(false), resizingPanel = $state(false);
  let openingChat = $state(''), creatingChat = $state(false);
  let awayFromLatest = $state(false);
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
  let confirmDiscard = $state(false);
  let drawer = $state(false), query = $state(''), tier = $state('all');
  let favorites = $state<string[]>([]), preview = $state<string | null>(null);
  let renaming = $state(''), renameInput = $state<HTMLInputElement>();
  let toastText = $state(''), toastSerial = $state(0);
  let refreshBusy = $state(false), detectedVersion = $state('');

  let socket: WebSocket | null = null, reconnect: ReturnType<typeof setTimeout> | null = null, disposed = false;
  let viewGeneration = 0, socketGeneration = 0, executorProtocol = 0;
  let pagedReads = 0, executorReceiptLookup = 0, receiptLookup: { id: string; socket: WebSocket } | undefined;
  let syncRun: SyncRun | undefined, cachePairing: string | undefined, accountScope: string | undefined;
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
    ? synchronization === 'synced' ? '已连接' : '正在同步'
    : connection === 'reconnecting' ? '正在重连' : connecting ? '正在连接' : '未连接');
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
  const draft = $derived(drafts[chatId]);
  const activeRequestId = $derived(busy ? events.findLast(event => event.kind === 'user')?.requestId : undefined);
  const addingFiles = $derived(!!draft?.addingFiles);
  const sending = $derived(!!draft?.sending);
  const pendingInput = $derived(Object.values(drafts).some(value => value.sending || value.addingFiles));
  const stopping = $derived(!!activeRequestId && draft?.stopping === activeRequestId);
  const sendingPermission = $derived(draft?.permission || '');
  // The user bubble already shows this message during preparation. Keep the
  // original draft off screen until dispatch succeeds or preparation fails.
  const inputDraft = $derived(state === 'connecting' && draft?.attempt ? undefined : draft);
  const selectionOverflow = $derived(selectionCount > 12 && !draft?.detached);
  const skill = $derived(draft?.skill || '');
  const permissionMode = $derived(draft?.permissionMode ?? savedPermissionMode);
  const canSend = $derived(!draft?.historyOnly && synchronized && !switching && !busy && !sending && !addingFiles && !openingChat && !selectionOverflow && (!skill || !!selectedSkill) && !!selectedModel &&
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
  const pending = $derived(connecting || connection === 'reconnecting' || switching || (connected && !synchronized));
  const upgradingToConnect = $derived(connection === 'incompatible' && autoEnabled && !hasUpdate
    && (checkingReleases || !!availableUpdate || updating));
  const topoLabel = $derived(verifyingUpdate || connection === 'reconnecting' ? '正在重新连接' :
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
    if (!id || !pairing || !connected || !through || view !== 'chat') return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function readFiles(retry: boolean) {
      const request = new AbortController();
      const timeout = setTimeout(() => request.abort(), syncReadTimeout);
      const stop = () => request.abort();
      abort.signal.addEventListener('abort', stop, { once: true });
      try {
        const files = await api('/chats/' + id + '/files', undefined, request.signal);
        if (!abort.signal.aborted) fileIndex = { chatId: id, token: pairing, through, files };
      } catch (e: any) {
        if (abort.signal.aborted || blockChangedAccount(e)) return;
        if (retry && e?.status !== 401) timer = setTimeout(() => readFiles(false), 800);
        else fileIndexFailed = true;
      } finally {
        clearTimeout(timeout);
        abort.signal.removeEventListener('abort', stop);
      }
    }
    void readFiles(true);
    return () => { abort.abort(); clearTimeout(timer); };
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
    if (response.status === 401) throw Object.assign(Error('连接授权已失效，请重新发送准备指令。'), { status: 401 });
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
    accountScope = undefined;
    chats = [];
    events = [];
    drafts = {};
    selection = null;
    fileIndex = undefined;
    executionOpen = {};
    chatId = '';
    openingChat = '';
    state = 'idle';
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
      title: !chat.renamed && first?.kind === 'user' ? first.data.text.trim().slice(0, 36) || chat.title : chat.title,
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
    if (added.length) {
      stream.events = stream.events.concat(added);
      if (drafts[id]) settleDraft(drafts[id], added);
    }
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
    events = stream.events;
    state = stream.state;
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
      if (scrollHeight - scrollTop - clientHeight <= 4) awayFromLatest = false;
      else if (scrollTop < lastScrollTop) awayFromLatest = true;
      lastScrollTop = scrollTop;
      if (drafts[chatId]) drafts[chatId].readTop = awayFromLatest ? scrollTop : undefined;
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
    confirmDiscard = false;
    view = next;
    drawer = false;
    preview = null;
    if ((next === 'settings' || next === 'setup') && previous !== next) {
      if (next === 'settings' && !token) void detectConnector();
      void checkReleases();
      if (connected) void syncInstalled();
      void readConnectorUpdate();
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
      drafts[id].answers ??= new Map();
      if (chat.historyOnly || stream.events.some(e => e.kind === 'finished' && e.data.historyOnly)) drafts[id].historyOnly = true;
      awayFromLatest = drafts[id].readTop !== undefined;
      lastScrollTop = 0;
      if (drafts[id].issue) {
        error = drafts[id].issue!;
        delete drafts[id].issue;
      }
      showEvents(stream);
      if (stream.pending.size || stream.events.length < Math.max(chat.seq ?? 0, chats.find(row => row.id === id)?.seq ?? 0)) {
        synchronization = 'syncing';
      }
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
      if (isCurrent() && !blockChangedAccount(e)) throw e;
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
      if (drafts[id].readTop === undefined) await scrollToLatest();
      else {
        messagesElement.scrollTop = drafts[id].readTop!;
        lastScrollTop = messagesElement.scrollTop;
      }
    } catch (e) { fail(e); }
  }

  async function createChat() {
    const generation = socketGeneration, pairing = token;
    const chat = await api('/chats', {}, AbortSignal.timeout(syncReadTimeout));
    if (disposed || generation !== socketGeneration || pairing !== token) return false;
    mergeHistory([chat]);
    return openChat(chat.id);
  }

  async function newChat(recovery?: Attempt) {
    if (!synchronized || creatingChat || openingChat) return;
    creatingChat = true;
    error = '';
    try {
      const owner = drafts[chatId];
      const carry = !recovery && owner?.historyOnly && hasInput(owner);
      if (carry && (owner.addingFiles || owner.sending)) return;
      const reuse = !recovery && !owner?.historyOnly && chatId && !busy && !events.length && !hasInput(drafts[chatId]) && !chats.find(c => c.id === chatId)?.renamed;
      if (reuse) {
        drafts[chatId] = { prompt:'', attachments:[], answers:new Map() };
        savedPermissionMode = initialPermission();
      }
      if (reuse || await createChat()) {
        // Transfer content only on explicit navigation. Never inherit broader
        // permissions, resend automatically or overwrite another draft.
        if (recovery || carry) {
          const source = recovery || owner;
          const target = drafts[chatId];
          if (!target || target === owner || hasInput(target)) return;
          restoreInput(target, source);
          drafts[chatId] = { ...target };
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
    const ws = new WebSocket(`ws://localhost:${CONNECTOR_PORT}/events`);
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
        if ((connection === 'incompatible' || connection === 'offline') && next.canvas?.protocol === executorProtocol && next.connected) {
          void connect(connection === 'incompatible');
        }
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
      && (teamInstallPending || capabilities.team?.nativeUpdates || ['missing', 'outdated'].includes(capabilities.team?.status) || capabilities.team?.issue === 'account_unavailable'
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
      if (skillSyncRequest) return;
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
        if (offlineWithoutCatalog || next.phase === 'done' && !connected && connection !== 'incompatible') {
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

  // Downloads may overlap a turn. The installer owns the cross-file idle check.
  const canAutoUpdate = $derived(autoEnabled && (connected || connection === 'incompatible')
    && !updating && !feedback && !recoveryNeeded && !migrationTarget && !checkingReleases
    && !updateNotice && !downloadingHelper && updater === 'available');

  $effect(scheduleConnectorUpdate);
  function scheduleConnectorUpdate() {
    const version = availableUpdate?.version;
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
      if (!canAutoUpdate || connectorUpdate.attemptId !== attempt || availableUpdate?.version !== version) return;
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
      const request = automatic && connectorUpdate.backgroundUpdate ? { version, automatic }
        : recovery ? { version, recovery } : { version };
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
    const scope: RecoveryScope = repairFor || { pairing: token, version: migrationTarget || recoveryVersion, offline: offlineWithoutCatalog };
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
      migrationHint = `解压后双击「${file}」运行更新助手。`;
    } catch (e) {
      if (disposed || pairing !== token) return;
      setLocalIssue('repair', version);
      helperFailed = true;
      migrationHint = '更新助手下载失败，请用修复指令重试。';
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
      throw Error(connectorAhead ? '关闭并重新打开插件后即可使用新版设计同桌。' : '当前连接器需要更新。');
    }
    if (!next.connected) throw Error('未能连接豆包工作。请确认已登录，再重启连接程序。');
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
    void readKnowledge(true);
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
    const pairing = token, generation = socketGeneration;
    const active = () => !disposed && connected && pairing === token && generation === socketGeneration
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
    const revision = ++inventoryRevision, pairing = token, generation = socketGeneration;
    const current = () => !disposed && revision === inventoryRevision && pairing === token && generation === socketGeneration;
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
      if (!current() || blockChangedAccount(e)) return;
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
    const revision = ++inventoryRevision, pairing = token, generation = socketGeneration;
    const current = () => !disposed && revision === inventoryRevision && pairing === token && generation === socketGeneration;
    refreshing = true;
    if (!automatic) error = '';
    try {
      if (capabilities?.team?.nativeUpdates) lastNativeRefresh = Date.now();
      const next = await api('/refresh', {}, automatic ? AbortSignal.timeout(15000) : undefined, capabilities?.teamSkillProtocol === 1);
      if (!current()) return;
      validateCapabilities(next);
      watchNativeInstall();
      if (automatic) return;
      if (!selectedModel) changeModel(capabilities.preferred?.model);
      else if (!selectedModel.efforts?.includes(effort)) changeModel(model);
      await refreshHistory();
      return current();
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
        accountScope = undefined;
        chats = [];
        events = [];
        chatId = '';
        drafts = {};
        state = 'idle';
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
      if (returnToChat && view !== 'setup') await showView('chat', false);
      if (view === 'chat' && !awayFromLatest) await scrollToLatest();
    } catch (e: any) {
      if (disposed || pairing !== token || generation !== socketGeneration && connection !== 'incompatible') return;
      if (blockChangedAccount(e)) return;
      if (e?.code === 'history_full' && chats.length) {
        chatId = '';
        connectEvents();
        await showView('chat', false);
        drawer = true;
        fail(e);
        return;
      }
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

  function saveSetup(next: Setup) {
    setup = next;
    setupExpired = false;
    error = '';
    sendNative({ type: 'save-config', token: '', setup: next });
  }

  $effect(watchSetup);
  function watchSetup() {
    const pending = setup;
    if (!pending || token) return;
    const started = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let controller: AbortController | undefined;
    async function poll() {
      if (controller || disposed || pending !== setup || token) return;
      clearTimeout(timer);
      if (!validSetup(pending)) {
        setup = undefined;
        setupExpired = true;
        save();
        return;
      }
      const request = controller = new AbortController();
      const timeout = setTimeout(() => request.abort(), Math.min(syncReadTimeout, pending.expiresAt - Date.now()));
      const authorized = await claimSetup(base, pending, request.signal).catch(() => undefined);
      clearTimeout(timeout);
      controller = undefined;
      if (disposed || pending !== setup || token) return;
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
      installed = { connector: '', manifest: false };
    }
    token = value;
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
    const currentDraft = drafts[chatId];
    if (currentDraft) currentDraft.permissionMode = value;
  }

  function hasInput(value?: Draft) {
    return !!(value?.prompt || value?.skill || value?.attachments.length || value?.addingFiles || value?.sending || value?.composing);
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

  function matchesDraft(value: Draft, attempt: Attempt) {
    return value.prompt === attempt.prompt && (value.skill || '') === (attempt.skill || '') &&
      (!value.skill || (value.skillOffset || 0) === (attempt.skillOffset || 0)) &&
      !!value.detached === attempt.detached && value.attachments.length === attempt.attachments.length &&
      value.attachments.every((file, index) => file.id === attempt.attachments[index].id);
  }

  function clearInput(value: Draft) {
    value.prompt = '';
    value.skill = '';
    value.attachments = [];
    delete value.skillOffset;
    delete value.detached;
    delete value.retry;
  }

  function restoreInput(value: Draft, source: Draft | Attempt) {
    value.prompt = source.prompt;
    value.skill = source.skill;
    value.skillOffset = source.skillOffset;
    value.detached = source.detached;
    value.attachments = [...source.attachments];
  }

  // A start frees the editor but does not establish acceptance. Retain only
  // this turn's inputs until a definitive result or an ambiguous disconnect.
  function settleDraft(value: Draft, changes: any[]) {
    for (const event of changes) {
      if (event.kind === 'finished' && event.data.historyOnly) value.historyOnly = true;
      const attempt = value.attempt || value.submitted;
      if (!attempt || event.requestId !== attempt.requestId) continue;
      delete value.sending;
      if (event.kind === 'started' && value.attempt) {
        if (matchesDraft(value, attempt)) clearInput(value);
        value.submitted = attempt;
        delete value.attempt;
      }
      if (event.kind !== 'finished') continue;
      const failed = event.data.rejected === true || event.data.historyOnly === true ||
        (!value.submitted && event.data.state === 'failed');
      if (failed) {
        if (!hasInput(value) || !value.submitted && matchesDraft(value, attempt)) {
          restoreInput(value, attempt);
          value.retry = attempt;
          value.restored = [...(value.restored || []), attempt.requestId];
        } else {
          // A newer draft, file read or IME composition owns the editor.
          value.rejected = { ...value.rejected, [attempt.requestId]: attempt };
        }
      }
      delete value.attempt;
      delete value.submitted;
    }
  }

  // The connector journals the request before acknowledging a turn. If its
  // response was lost, find that turn before considering another submission.
  async function findSubmission(id: string, value: Draft, pairing: string) {
    const requestId = value.attempt?.requestId;
    if (!requestId) return true;
    const chat = await api('/chats/' + id, undefined, AbortSignal.timeout(syncReadTimeout));
    if (pairing !== token || drafts[id] !== value || value.attempt?.requestId !== requestId) return true;
    if (!Array.isArray(chat?.events)) throw Error('暂时无法确认发送结果。');
    const stream = rememberEvents(id, chat.events, chat);
    settleDraft(value, stream.events);
    if (chatId === id) showEvents(stream);
    if (chat.requests?.[requestId] || stream.events.some(event => event.requestId === requestId)) return true;
    // An incomplete or stale read cannot prove a request was not accepted.
    if (!chat.requests || !Number.isSafeInteger(chat.seq) || stream.pending.size || chat.seq !== stream.events.length ||
        chat.seq < (chats.find(row => row.id === id)?.seq || 0)) throw Error('暂时无法确认发送结果。');
    return false;
  }

  async function submit(confirmTarget?: string) {
    if (!canSend || drafts[chatId]?.historyOnly) return;
    const targetId = chatId, currentDraft = drafts[targetId];
    const endpoint = socketGeneration, pairing = token;
    const text = currentDraft.prompt, files = [...currentDraft.attachments];
    const detached = !!currentDraft.detached;
    delete currentDraft.targetWarning;
    delete currentDraft.selectionFailed;
    const choice = { model, effort, skill, skillOffset: skill ? currentDraft.skillOffset : undefined, permissionMode: currentDraft.permissionMode ?? savedPermissionMode,
      minimumSkillVersion: skill ? teamConfig?.minimumSkillVersion : undefined,
      expectedSkillSource: skill && capabilities?.team?.nativeUpdates ? capabilities.team.packages[0]?.source : undefined,
      expectedTeamVersion: skill ? teamVersion : undefined,
      expectedSkillHash: skill ? selectedSkill?.packageHash : undefined };
    const submission = currentDraft.sending = Symbol();
    error = '';
    try {
      const previous = currentDraft.attempt;
      if (previous && await findSubmission(targetId, currentDraft, pairing)) return;
      if (detached && !capabilities?.detachedSelection) throw Error('连接已变化，请重新选择本条消息的选区。');
      const sameAttempt = previous && matchesDraft(currentDraft, previous);
      const requestId = sameAttempt ? previous.requestId : makeId();
      const captured = await snapshot(remainingInputBytes(files), requestId, targetId, detached).catch(e => {
        currentDraft.selectionFailed = true;
        throw e;
      });
      if (!synchronized || endpoint !== socketGeneration || pairing !== token || drafts[targetId] !== currentDraft) {
        throw Error('消息未发送。请等连接和同步完成后再试。');
      }
      const retry = currentDraft.retry || (sameAttempt && previous);
      const target = JSON.stringify([captured.fileKey, captured.pageId]);
      if (retry && !detached && matchesDraft(currentDraft, retry) && confirmTarget !== target &&
          (retry.pageId !== captured.pageId || retry.fileKey !== captured.fileKey)) {
        currentDraft.targetWarning = { message: '发送位置已切换到「' + captured.pageName + '」。', token: target };
        if (chatId === targetId) error = currentDraft.targetWarning.message;
        else currentDraft.issue = currentDraft.targetWarning.message;
        return;
      }
      currentDraft.attempt = { requestId, prompt:text, skill:choice.skill, skillOffset:choice.skillOffset, attachments:files,
        pageId:captured.pageId, fileKey:captured.fileKey, detached };
      delete currentDraft.retry;
      // Follow an explicit new turn, never a delayed HTTP acknowledgement.
      delete currentDraft.readTop;
      if (chatId === targetId) {
        awayFromLatest = false;
        void scrollToLatest();
      }
      try {
        await api(`/chats/${targetId}/turn`, { requestId,
          ...(retry && retry.requestId !== requestId && matchesDraft(currentDraft, retry) ? { retryOf:retry.requestId } : {}),
          panelId: nativeInitId, prompt: text, selection: captured, attachments: files,
          ...(typeof confirmTarget==='string' && confirmTarget !== target ? {confirmTarget}:{}), ...choice },
          AbortSignal.timeout(60_000), !!choice.skill && capabilities?.teamSkillProtocol === 1);
      } catch (e: any) {
        if (currentDraft.attempt?.requestId !== requestId || pairing !== token || drafts[targetId] !== currentDraft) return;
        if (e?.network || e?.status >= 500) {
          if (await findSubmission(targetId, currentDraft, pairing)) return;
          throw Error('消息未发送，草稿已保留。');
        }
        delete currentDraft.attempt;
        throw e;
      }
      try { await refreshHistory(); }
      catch { if (socket && connected && !syncRun) synchronizeEvents(socket); }
    } catch (e: any) {
      if (pairing === token && endpoint === socketGeneration && blockChangedAccount(e)) return;
      if (e?.historyOnly && drafts[targetId] === currentDraft) currentDraft.historyOnly = true;
      if (chatId === targetId && pairing === token) {
        if (typeof e?.confirmTarget === 'string') {
          currentDraft.targetWarning = { message:e.message, token:e.confirmTarget };
        }
        if (e?.status === 429 || e?.code === 'history_full') drawer = true;
        fail(e);
        if (socket && connected && !syncRun) synchronizeEvents(socket);
      }
      else if (drafts[targetId] === currentDraft && pairing === token) currentDraft.issue = e.message;
    } finally {
      if (currentDraft.sending === submission) delete currentDraft.sending;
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
    const targetId = chatId, requestId = activeRequestId, owner = drafts[targetId];
    if (!requestId || !owner || owner.stopping === requestId) return;
    owner.stopping = requestId;
    try { await api(`/chats/${targetId}/cancel`, { requestId }); }
    catch (e) {
      if (drafts[chatId] === owner && activeRequestId === requestId) fail(e);
    } finally {
      if (owner.stopping === requestId) delete owner.stopping;
    }
  }

  async function permission(id: string, optionId: string) {
    const targetId = chatId, owner = drafts[targetId], requestId = activeRequestId;
    if (!owner || owner.permission) return;
    owner.permission = id;
    try { await api(`/chats/${targetId}/permission`, { id, optionId }); return true; }
    catch (e) {
      if (drafts[chatId] === owner && requestId === activeRequestId) fail(e);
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

  function formatBytes(bytes: number) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function windowKeydown(e: KeyboardEvent) {
    if (minimized || e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return;
    if (confirmDiscard) { confirmDiscard = false; e.preventDefault(); return; }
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
        if (validSetup(m.config.setup)) setup = m.config.setup;
        else if (m.config.setup) { setupExpired = true; save(); }
        void showView('setup', false);
      }
    } else if (!nativeSender || event.source !== nativeSender.source || event.origin !== nativeSender.origin) return;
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

  onMount(() => {
    window.addEventListener('message', native);
    const updateTimer = setInterval(() => {
      // The first lookup happens after mount. Use its timestamp to avoid
      // skipping the first 30-minute check by a few milliseconds.
      if (connection !== 'initial') void checkReleases(releaseError);
      if (availableUpdate && (updater === 'unknown' || connectorUpdate.backgroundUpdate === false)) void readConnectorUpdate();
    }, updateRetryInterval);
    const inventoryTimer = setInterval(() => {
      if (connected) void syncInstalled();
    }, updateInterval);
    const knowledgeTimer = setInterval(() => {
      if (!connected || document.hidden || minimized) return;
      if (!team?.nativeUpdates) return void readKnowledge(true);
      // Local snapshots change when the CLI syncs. Only occasionally start an
      // empty discovery session to pick up new releases while the panel is idle.
      if (!busy && !sending && team.packages?.[0]?.source !== 'preview' && Date.now() - lastNativeRefresh >= 15 * 60 * 1000) {
        void refreshConnection(true);
      } else void syncInstalled();
    }, 60 * 1000);
    const progressTimer = setInterval(() => {
      if (connected && knowledge && (knowledgeUpdating || knowledgeNotice)) void readKnowledge();
      if (token && (updating || verifyingUpdate || offlineWithoutCatalog || connection === 'incompatible' || connection === 'offline' && awaitingService)) {
        void readConnectorUpdate();
        if (connection === 'incompatible' || connection === 'offline') void syncInstalled();
      }
    }, 2000);
    sendNative({ type: 'init', requestId: nativeInitId });
    return () => { clearInterval(progressTimer); clearInterval(updateTimer); clearInterval(inventoryTimer); clearInterval(knowledgeTimer); catalogRequest?.abort(); };
  });
  $effect(() => {
    if (!connected) skillSyncRequest?.abort();
    if (!connected || hasSkills) skillSyncError = '';
  });

  onDestroy(() => {
    disposed = true;
    stopSynchronization();
    socket?.close();
    if (reconnect !== null) clearTimeout(reconnect);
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
    try {
      const response = await fetch(base + '/health', {signal:AbortSignal.timeout(syncReadTimeout)});
      const service = await response.json();
      if (response.ok && service.product === 'vizzie-deskmate') {
        detectedVersion = service.version;
        return true;
      }
    } catch { /* The installation action remains available when the service is down. */ }
    detectedVersion = '';
    return false;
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

  function disconnect() {
    if (anyBusy || updating || pendingInput || creatingChat || openingChat) return;
    if (!confirmDiscard && Object.values(drafts).some(hasInput)) {
      confirmDiscard = true;
      return;
    }
    confirmDiscard = false;
    stopSynchronization();
    ++socketGeneration;
    ++viewGeneration;
    if (reconnect !== null) clearTimeout(reconnect);
    reconnect = null;
    socket?.close();
    socket = null;
    detectedVersion = installed.connector;
    token = chatId = error = '';
    accountScope = undefined;
    catalogRequest?.abort();
    installed = { connector: '', manifest: false };
    releases = {};
    reviewedCatalog = releaseError = false;
    setupExpired = false;
    capabilities = null;
    chats = [];
    events = [];
    drafts = {};
    fileIndex = undefined;
    executionOpen = {};
    eventCache.clear();
    state = 'idle';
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
    const sorted = chats.filter(c => c.seq || c.renamed || c.title !== '新对话' || hasInput(drafts[c.id]))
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
  <DoubaoPermission {message} {available} {choose} {permissionOptionLabel} />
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
      {#if connectorAhead}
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
                onclick={() => recoverUpdate(feedback!.action, feedback!.issue)}>{feedback.label}</button>
            {/if}
            {#if feedback.issue === 'access_denied' && recoveryVersion}
              <button type="button" class="vd-action is-compact" disabled={actionBusy || downloadingHelper}
                onclick={() => recoverUpdate('helper', feedback!.issue)}>选择已下载的安装包</button>
            {/if}
          </div>
          {#if (connectorUpdate.failureCount || 0) >= 2}
            {@render repairPrompt(feedback.issue, '仍然无法更新？')}
          {/if}
        {/if}
      {:else if migrationTarget}
        {#if !copyMessage}<p role="status">{migrationHint}</p>{/if}
        {@render repairPrompt('repair', '助手未能完成？')}
      {:else if recoveryNeeded}
        {@render repairPrompt('repair', '暂时连不上更新程序，正在重试。')}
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
      {:else if assistantFallback}
        <button type="button" class="vd-action is-compact" disabled={downloadingHelper}
          onclick={() => useMigrationHelper(recoveryVersion!)}>使用更新助手</button>
      {:else if releaseError}
        <p role="status">未能检查更新，请稍后刷新。</p>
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
        {#key token}<DoubaoUpdateInteractions {api} {permissionCard} />{/key}
      {/if}
    </div>
  {/if}
{/snippet}

{#snippet setupAction()}
  <button type="button" class="vd-action is-compact" disabled={connecting || anyBusy || pendingInput || updating || confirmDiscard}
    onclick={() => token ? disconnect() : showView('setup')}>{token ? '重新准备' : '返回引导'}</button>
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
  <button id="restore-btn" type="button" bind:this={restoreButton} disabled={resizingPanel} onclick={togglePanel}
    aria-label={'展开设计同桌，' + mini.label} data-mode={mini.mode}>
    <span class="vd-status-dot" class:is-waiting={mini.mode.startsWith('waiting')} aria-hidden="true"></span>
    <span id="mini-label" aria-live="polite">{mini.label}</span>
    <canvas id="mini-art" width="228" height="114" bind:this={miniCanvas} aria-hidden="true"></canvas>
    {@html icon('restore')}
  </button>
  <button id="history-drawer-btn" type="button" class="vd-conv-select" class:is-active={drawer} class:vd-hidden={view !== 'chat'}
    title={drawer ? '收起历史对话' : '打开历史对话'} aria-label={drawer ? '收起历史对话' : waitingElsewhere.length ? '历史对话，' + waitingElsewhere.length + ' 个等你处理' : '打开历史对话'} aria-expanded={drawer}
    aria-controls="history-drawer" bind:this={historyButton} onclick={() => { drawer = !drawer; preview=null; popover=null; }}>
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
  {#if view==='settings' && confirmDiscard}
    <div class="vd-notice" role="alert">
      <span>断开会丢弃未发送的草稿。</span>
      <button class="vd-target-confirm" type="button" onclick={() => confirmDiscard = false}>取消</button>
      <button class="vd-target-confirm" type="button" disabled={anyBusy} onclick={disconnect}>丢弃并断开</button>
    </div>
  {:else if error && !upgradingToConnect}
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
          {sendingPermission} {permission} {answerQuestion} {openNode} {replyStatusLabel} {toast} {skills} {permissionOptionLabel}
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
    <DoubaoSetup bind:canvas={setupCanvas} team={teamConfig} {installTeam} {setup} {saveSetup}
      connecting={!!token} ready={setupReady} expired={setupExpired} {syncDelayed} {retrySetupSync} />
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
          connectorVersion={installed.connector || detectedVersion}
          updating={updating || verifyingUpdate} {disconnect} {setupAction} {recovery}
          latest={!!releases.connector && !availableUpdate && !hasUpdate && !releaseError} phase={connectorUpdate.phase}
          disconnectDisabled={anyBusy || pendingInput || updating || !!openingChat || creatingChat || confirmDiscard} />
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
              {@const unsent = !chat.seq && !chat.renamed && drafts[chat.id]}
              {@const title = unsent && (unsent.prompt.trim() || unsent.attachments[0]?.name || skills.find(s => s.name === unsent.skill)?.displayName) || chat.title}
              <button type="button" class="vd-drawer-item-main" data-chat-id={chat.id} disabled={!connected || !!openingChat} onclick={() => selectChat(chat.id)}>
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
