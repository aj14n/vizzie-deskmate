import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyCanvasProtocol, deriveRecoveryState } from '../src/doubao-recovery-state.js';
import { updateFeedback, updateIssue } from '../src/components/connector-update-feedback.js';

const base = (overrides = {}) => ({
  token: 'paired',
  connection: 'online',
  synchronization: 'synced',
  linkIssue: '',
  connectorPort: 4322,
  installed: { connector: '0.2.25', manifest: true },
  releases: { connector: { version: '0.2.26' } },
  reviewedCatalog: true,
  releaseError: false,
  checkingReleases: false,
  connectorUpdate: { phase: 'idle', backgroundUpdate: true },
  updater: 'available',
  submittingUpdate: false,
  awaitingUpdateReceipt: false,
  updateNotice: '',
  connectorAhead: false,
  recoveryNeeded: false,
  migrationTarget: '',
  downloadingHelper: false,
  helperFailed: false,
  actionIssue: '',
  repairFor: undefined,
  hasDraft: false,
  hasSetup: false,
  detectedVersion: '',
  hasDestination: () => true,
  ...overrides,
});

test('protocol 5 incompatible upgrade stays in place and distinguishes cold vs warm draft', () => {
  const cold = deriveRecoveryState(base({ connection: 'incompatible', synchronization: 'syncing', hasDraft: false }));
  assert.equal(cold.upgradeRequired, true);
  assert.equal(cold.upgradeBlocked, false);
  assert.equal(cold.upgradingToConnect, true);
  assert.equal(cold.coldRecovery, true);
  assert.equal(cold.inlineRecovery, true);
  assert.equal(cold.canAutoUpdate, true);
  assert.equal(cold.readyToSend, false);
  assert.equal(cold.stage, 'upgrading');
  assert.equal(cold.connectionLabel, '正在更新');

  const warm = deriveRecoveryState(base({ connection: 'incompatible', synchronization: 'syncing', hasDraft: true }));
  assert.equal(warm.coldRecovery, false);
  assert.equal(warm.inlineRecovery, true);
  assert.equal(warm.readyToSend, false);
  assert.equal(warm.canAutoUpdate, true);
});

test('auto update stays off for dev port, newer connector protocol, disabled flag, active update, or unknown updater', () => {
  for (const overrides of [
    { connectorPort: 4332 },
    { connectorAhead: true },
    { connectorUpdate: { phase: 'idle', backgroundUpdate: false } },
    { connectorUpdate: { phase: 'installing', version: '0.2.26' } },
    { submittingUpdate: true },
    { awaitingUpdateReceipt: true },
    { downloadingHelper: true },
    { updater: 'unknown' },
  ]) {
    assert.equal(deriveRecoveryState(base(overrides)).canAutoUpdate, false);
  }
  const ahead = deriveRecoveryState(base({ connection: 'incompatible', connectorAhead: true }));
  assert.equal(ahead.upgradeRequired, false);
  assert.equal(ahead.stage, 'connector_ahead');
  assert.equal(ahead.connectionLabel, '版本不兼容');
});

test('CLI upgrade requirement triggers same-version repair when updater supports it', () => {
  const state = deriveRecoveryState(base({
    connection: 'offline',
    linkIssue: 'doubao',
    installed: { connector: '0.2.26', manifest: true },
    releases: { connector: { version: '0.2.26' } },
    connectorUpdate: { phase: 'idle', backgroundUpdate: true, canRepair: true, startupIssue: 'doubao_upgrade' },
  }));
  assert.equal(state.needsCliUpdate, true);
  assert.equal(state.canRepair, true);
  assert.equal(state.autoTarget, '0.2.26');
  assert.equal(state.upgradeRequired, true);
  assert.equal(state.canAutoUpdate, true);
});

test('retryable failures defer feedback on first attempt and block upgrade after retry budget is exhausted', () => {
  const first = deriveRecoveryState(base({
    connection: 'incompatible',
    connectorUpdate: { phase: 'failed', issue: 'network', failureCount: 1, version: '0.2.26', backgroundUpdate: true },
  }));
  assert.equal(first.retryPending, true);
  assert.equal(first.feedback, null);
  assert.equal(first.upgradeBlocked, false);
  assert.match(first.upgradeMessage, /自动重试/);

  const second = deriveRecoveryState(base({
    connection: 'incompatible',
    connectorUpdate: { phase: 'failed', issue: 'network', failureCount: 2, version: '0.2.26', backgroundUpdate: true },
  }));
  assert.equal(second.retryPending, false);
  assert.equal(second.feedback?.action, 'retry');
  assert.equal(second.upgradeBlocked, true);
  assert.equal(second.stage, 'upgrade_blocked');
  assert.equal(second.connectionLabel, '需要更新');
});

test('stale failed version is ignored after catalog advances, and incomplete done state reports local_problem', () => {
  const stale = deriveRecoveryState(base({
    reviewedCatalog: true,
    releases: { connector: { version: '0.2.27' } },
    connectorUpdate: { phase: 'failed', issue: 'network', failureCount: 5, version: '0.2.26' },
  }));
  assert.equal(stale.failure, null);
  assert.equal(stale.feedback, null);

  const incomplete = deriveRecoveryState(base({
    connection: 'online',
    installed: { connector: '0.2.25', manifest: true },
    connectorUpdate: { phase: 'done', version: '0.2.26' },
  }));
  assert.equal(incomplete.updateIncomplete, true);
  assert.equal(incomplete.feedback?.issue, 'local_problem');
});

test('switching, verifyingUpdate, link issues, and unsynced events block readyToSend', () => {
  assert.equal(deriveRecoveryState(base()).readyToSend, true);
  assert.equal(deriveRecoveryState(base()).stage, 'online');
  for (const overrides of [
    { synchronization: 'syncing' },
    { linkIssue: 'doubao' },
    { linkIssue: 'connector' },
    { connectorUpdate: { phase: 'installing', version: '0.2.26' } },
    { connection: 'reconnecting', connectorUpdate: { phase: 'done', version: '0.2.26' } },
  ]) {
    assert.equal(deriveRecoveryState(base(overrides)).readyToSend, false);
  }
  const verifying = deriveRecoveryState(base({
    connection: 'reconnecting',
    connectorUpdate: { phase: 'done', version: '0.2.26' },
  }));
  assert.equal(verifying.verifyingUpdate, true);
  assert.equal(verifying.switching, true);
  assert.equal(verifying.topoLabel, '正在重新连接');
});

test('each update issue offers its own recovery and unclassified receipts never imply a permission problem', () => {
  const expected = {
    access_denied: 'releases', network: 'retry', release_changed: 'catalog', package_invalid: 'retry',
    package_pending: 'catalog', doubao_login: 'login', disk_full: 'storage', restored: 'retry', repair: 'copy', interrupted: 'retry',
    doubao_upgrade: 'retry', local_problem: 'retry', policy_blocked: 'copy', uninstalled: 'copy',
  };
  for (const [issue, action] of Object.entries(expected)) assert.equal(updateFeedback({ issue }, () => true).action, action);
  assert.equal(updateFeedback({ issue: 'access_denied' }, () => true).label, '查看发布页');
  assert.equal(updateFeedback({ issue: 'disk_full' }, () => true).action, 'storage');
  assert.equal(updateFeedback({ issue: 'disk_full' }, () => false).action, 'retry');
  assert.match(updateFeedback({ issue: 'disk_full', missingBytes: 1048577 }, () => true).message, /2 MB/);
  assert.doesNotMatch(updateFeedback({ issue: 'disk_full', missingBytes: -8 }, () => true).message, /MB/);
  assert.equal(updateFeedback({ issue: 'package_invalid', failureCount: 2 }, () => true).action, 'copy');
  assert.equal(updateFeedback({ issue: 'restored', failureCount: 2 }, () => true).action, 'retry');
  for (const issue of ['doubao_login', 'network', 'disk_full', 'policy_blocked', 'access_denied']) {
    assert.equal(updateFeedback({ issue, failureCount: 3 }, () => true).action, expected[issue]);
  }
  assert.equal(updateIssue({ error: '更新未完成，已恢复之前的连接器，可以重试。' }), 'local_problem');
  assert.equal(updateIssue({ issue: 'unknown', error: '403 access denied at a proxy' }), 'local_problem');
  assert.equal(updateIssue({ error: '下载没有完成。' }), 'local_problem');
});

test('classifyCanvasProtocol separates match, legacy, ahead, and unknown values', () => {
  assert.equal(classifyCanvasProtocol(6, 6), 'match');
  assert.equal(classifyCanvasProtocol(5, 6), 'legacy');
  assert.equal(classifyCanvasProtocol(7, 6), 'ahead');
  for (const value of [undefined, null, 0, 4, '5', NaN]) {
    assert.equal(classifyCanvasProtocol(value, 6), 'unknown');
  }
  assert.equal(classifyCanvasProtocol(6, 0), 'unknown');
});

test('unknown canvas protocol blocks automatic installation while keeping inline recovery', () => {
  const state = deriveRecoveryState(base({
    connection: 'incompatible',
    synchronization: 'syncing',
    connectorProtocol: 'unknown',
  }));
  assert.equal(state.unknownProtocol, true);
  assert.equal(state.upgradeRequired, false);
  assert.equal(state.autoEnabled, false);
  assert.equal(state.canAutoUpdate, false);
  assert.equal(state.inlineRecovery, true);
  assert.equal(state.stage, 'incompatible');
  assert.equal(state.connectionLabel, '版本不兼容');
});

test('legacy protocol with unknown updater and recovery timeout blocks automatic upgrade and exposes fallback', () => {
  const state = deriveRecoveryState(base({
    connection: 'incompatible',
    synchronization: 'syncing',
    connectorProtocol: 'legacy',
    updater: 'unknown',
    recoveryNeeded: true,
  }));
  assert.equal(state.upgradeRequired, true);
  assert.equal(state.upgradeBlocked, true);
  assert.equal(state.upgradingToConnect, false);
  assert.equal(state.canAutoUpdate, false);
  assert.equal(state.assistantFallback, true);
});

test('done update stops verifying after target version is reached or account/auth is blocked', () => {
  const reached = deriveRecoveryState(base({
    connection: 'reconnecting',
    installed: { connector: '0.2.26', manifest: true },
    connectorUpdate: { phase: 'done', version: '0.2.26' },
  }));
  assert.equal(reached.verifyingUpdate, false);
  assert.equal(reached.switching, false);

  const account = deriveRecoveryState(base({
    connection: 'offline',
    linkIssue: 'account',
    installed: { connector: '0.2.25', manifest: true },
    connectorUpdate: { phase: 'done', version: '0.2.26' },
  }));
  assert.equal(account.verifyingUpdate, false);
  assert.equal(account.switching, false);
  assert.equal(account.connectionLabel, '账号已切换');
  assert.equal(account.topoLabel, '豆包账号已切换');

  const auth = deriveRecoveryState(base({
    connection: 'offline',
    linkIssue: 'authorization',
    installed: { connector: '0.2.25', manifest: true },
    connectorUpdate: { phase: 'done', version: '0.2.26' },
  }));
  assert.equal(auth.verifyingUpdate, false);
  assert.equal(auth.switching, false);
  assert.equal(auth.connectionLabel, '等待授权');
  assert.equal(auth.topoLabel, '连接授权已失效');

  const offline = deriveRecoveryState(base({
    connection: 'reconnecting',
    linkIssue: 'connector',
    installed: { connector: '0.2.25', manifest: true },
    connectorUpdate: { phase: 'done', version: '0.2.26' },
  }));
  assert.equal(offline.verifyingUpdate, true);
  assert.equal(offline.switching, true);
});

test('account and authorization blocks override local update progress', () => {
  for (const linkIssue of ['account', 'authorization']) {
    for (const overrides of [
      { connectorUpdate: { phase: 'waiting', version: '0.2.27', backgroundUpdate: true } },
      { connectorUpdate: { phase: 'installing', version: '0.2.27', backgroundUpdate: true } },
      { submittingUpdate: true },
    ]) {
      const state = deriveRecoveryState(base({ connection: 'offline', linkIssue, ...overrides }));
      assert.equal(state.updating, false);
      assert.equal(state.switching, false);
      assert.equal(state.canAutoUpdate, false);
      assert.equal(state.autoEnabled, false);
    }
  }
});

test('stale update status blocks sending after reconnect until refreshed', () => {
  const stale = deriveRecoveryState(base({ updateStatusStale: true }));
  assert.equal(stale.verifyingStatus, true);
  assert.equal(stale.readyToSend, false);
  assert.equal(stale.pending, true);
  assert.equal(stale.connectionLabel, '正在同步');
  assert.equal(stale.inlineRecovery, false);

  const timedOut = deriveRecoveryState(base({ updateStatusStale: true, recoveryNeeded: true }));
  assert.equal(timedOut.inlineRecovery, true);
  assert.equal(timedOut.readyToSend, false);

  const settled = deriveRecoveryState(base({ updateStatusStale: false }));
  assert.equal(settled.verifyingStatus, false);
  assert.equal(settled.readyToSend, true);
  assert.equal(settled.connectionLabel, '已连接');
});
