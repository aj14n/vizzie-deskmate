import { updateFeedback } from './components/connector-update-feedback.js';
import { hasNewerRelease, retryableConnectorFailure } from './doubao-updates.js';

export function deriveRecoveryState({
  token,
  connection,
  synchronization,
  linkIssue,
  connectorPort,
  installed,
  releases,
  reviewedCatalog,
  releaseError,
  checkingReleases,
  connectorUpdate,
  updater,
  submittingUpdate,
  awaitingUpdateReceipt,
  updateNotice,
  connectorAhead,
  recoveryNeeded,
  migrationTarget,
  downloadingHelper,
  helperFailed,
  actionIssue,
  repairFor,
  hasDraft,
  hasSetup,
  detectedVersion,
  hasDestination,
}) {
  const connected = connection === 'online';
  const synchronized = connected && synchronization === 'synced';
  const connecting = connection === 'connecting' || connection === 'initial';
  const awaitingService = linkIssue === 'connector' || linkIssue === 'doubao';
  const connectorOffline = !!token && linkIssue === 'connector' && (connection === 'offline' || connection === 'reconnecting');

  const availableUpdate = releases?.connector && hasNewerRelease(installed?.connector, releases.connector.version)
    ? releases.connector : undefined;
  const recoveryVersion = releases?.connector?.version;
  const updating = !!(submittingUpdate || awaitingUpdateReceipt || ['preparing', 'waiting', 'installing'].includes(connectorUpdate?.phase));
  const targetReached = !!connectorUpdate?.version && (
    installed?.connector === connectorUpdate.version || hasNewerRelease(connectorUpdate.version, installed?.connector)
  );
  const verifyingUpdate = connectorUpdate?.phase === 'done' && !connected && connection !== 'incompatible';
  const updateIncomplete = connectorUpdate?.phase === 'done' && connected && !targetReached;
  const switching = connectorUpdate?.phase === 'installing' || verifyingUpdate;

  let failure = null;
  if (!updating) {
    if (helperFailed || actionIssue || updateIncomplete) {
      failure = {
        phase: 'failed',
        version: repairFor?.version || recoveryVersion,
        issue: helperFailed ? 'repair' : actionIssue || 'local_problem',
        missingBytes: repairFor?.missingBytes,
      };
    } else if (!migrationTarget && connectorUpdate?.phase === 'failed') {
      if (!reviewedCatalog || connectorUpdate.version === releases?.connector?.version) {
        failure = connectorUpdate;
      }
    }
  }

  const canRepair = connectorUpdate?.canRepair === true && !!installed?.connector && recoveryVersion === installed.connector;
  const needsCliUpdate = linkIssue === 'doubao' && connectorUpdate?.startupIssue === 'doubao_upgrade';
  const autoTarget = availableUpdate?.version || (canRepair && needsCliUpdate ? recoveryVersion : undefined);
  const autoEnabled = connectorPort === 4322 && connectorUpdate?.backgroundUpdate !== false && !connectorAhead;
  const retryPending = !!(autoEnabled && autoTarget && failure === connectorUpdate && retryableConnectorFailure(connectorUpdate));
  const feedback = !retryPending && failure ? updateFeedback(failure, hasDestination) : null;
  const assistantFallback = !!(token && recoveryVersion && !feedback && recoveryNeeded);
  const hasUpdate = !!(recoveryNeeded || feedback || updateNotice || connectorAhead);

  const upgradeRequired = (connection === 'incompatible' && !connectorAhead) || needsCliUpdate;
  const upgradeBlocked = !updating && (
    hasUpdate || !!releaseError || (!!reviewedCatalog && !autoTarget) || (!!autoTarget && updater === 'available' && !autoEnabled)
  );
  const inlineRecovery = upgradeRequired || (!hasDraft && awaitingService && !connected);
  const coldRecovery = inlineRecovery && !hasDraft;
  const upgradingToConnect = upgradeRequired && !upgradeBlocked;

  const canAutoUpdate = !!(
    autoEnabled
    && (connected || connection === 'incompatible' || needsCliUpdate)
    && !updating
    && !feedback
    && !recoveryNeeded
    && !migrationTarget
    && !checkingReleases
    && !updateNotice
    && !downloadingHelper
    && updater === 'available'
  );
  const readyToSend = synchronized && !linkIssue && !switching;
  const pending = upgradingToConnect || awaitingService || connecting || connection === 'reconnecting' || switching || (connected && !synchronized);

  const upgradeMessage = retryPending ? '更新暂时中断，稍后会自动重试。'
    : connectorUpdate?.phase === 'waiting' ? '等进行中的任务结束后自动更新。'
    : connectorUpdate?.phase === 'installing' ? '正在安装更新，完成后会自动恢复对话。'
    : updating ? '正在准备更新，已有任务会继续运行。'
    : '正在检查更新…';

  const connectionLabel = upgradingToConnect ? '正在更新'
    : upgradeRequired ? '需要更新'
    : linkIssue === 'doubao' ? '等待豆包'
    : connection === 'incompatible' ? '版本不兼容'
    : connected ? (synchronization === 'synced' ? '已连接' : '正在同步')
    : (awaitingService || connection === 'reconnecting') ? '正在重连'
    : connecting ? '正在连接'
    : hasSetup ? '等待连接'
    : '未连接';

  const topoLabel = upgradingToConnect ? '正在更新设计同桌…'
    : verifyingUpdate ? '正在重新连接'
    : linkIssue === 'account' ? '豆包账号已切换'
    : linkIssue === 'authorization' ? '连接授权已失效'
    : linkIssue === 'doubao' ? '等待豆包工作就绪'
    : linkIssue === 'connector' ? '正在重连本机连接器'
    : switching ? '正在更新连接器'
    : pending ? '正在连接豆包工作'
    : connected ? '已连接豆包工作'
    : connection === 'incompatible' ? '版本不兼容'
    : detectedVersion ? '等待授权'
    : '未检测到连接器';

  const stage = !token ? 'unpaired'
    : connectorAhead ? 'connector_ahead'
    : upgradingToConnect ? 'upgrading'
    : upgradeRequired ? 'upgrade_blocked'
    : (awaitingService || connection === 'reconnecting' || switching) ? 'recovering'
    : connected ? 'online'
    : 'offline';

  return {
    stage,
    connected,
    synchronized,
    connecting,
    awaitingService,
    connectorOffline,
    availableUpdate,
    recoveryVersion,
    updating,
    targetReached,
    verifyingUpdate,
    updateIncomplete,
    switching,
    failure,
    canRepair,
    needsCliUpdate,
    autoTarget,
    autoEnabled,
    retryPending,
    feedback,
    assistantFallback,
    hasUpdate,
    upgradeRequired,
    upgradeBlocked,
    inlineRecovery,
    coldRecovery,
    upgradingToConnect,
    canAutoUpdate,
    readyToSend,
    pending,
    upgradeMessage,
    connectionLabel,
    topoLabel,
  };
}
