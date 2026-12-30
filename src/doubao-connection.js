import { panelObserver } from './panel-observer.js';
import { claimSetup, createSetup, migrationActive, preparationInstruction, stopMigration, validSetup } from './doubao-onboarding.js';
import { isActiveTaskState } from '../bridge/doubao-operation-contract.js';

export const initialConnection = () => ({
  token: '', wasConnected: false, local: false, version: '', stage: 'checking',
  update: {}, retrying: false, setup: undefined, tasks: [], login: undefined, hidden: false,
});

export function isLegacyConnector({ local, version }) {
  return local && /^0\.2\.(?:[0-9]|1[0-9]|2[0-6])$/.test(version);
}

export function connectionLabel(service) {
  const { stage, login, update } = service;
  if (stage === 'login') return login?.state === 'waiting' ? '等待登录' : '待登录';
  if (stage === 'changed') return '账号已变';
  if (stage === 'authorize') return '待授权';
  if (stage === 'updating') return '正在更新';
  if (update.required || stage === 'migrating' || stage === 'upgrade') return '等待更新';
  return ({
    online: '已连接', repair: '未连接', setup: isLegacyConnector(service) ? '等待更新' : '未连接',
    checking: '正在连接', connecting: '连接豆包中', reconnecting: '重连中',
    verifying: '确认账号中', incompatible: '连接未就绪',
  })[stage] || '正在连接';
}

export function connectionAction({ stage, update }) {
  if (stage === 'repair' || stage === 'authorize') return stage;
  if (update.required && update.issue === 'cli_busy') return 'wait';
  if (update.required && update.phase === 'failed') return 'retry';
  if (stage === 'incompatible') return 'incompatible';
  return '';
}

export function compatibleCanvas(protocol, expected) {
  return Number.isInteger(protocol) && protocol > 0 && protocol === expected;
}

export function connectorApi(base, state) {
  return async function api(route, body, signal = AbortSignal.timeout(5000)) {
    let response, result;
    try {
      response = await fetch(base + route, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', credentials: 'omit', signal,
        ...(route !== '/health' && { headers: { Authorization: 'Bearer ' + state.token, 'Content-Type': 'application/json' } }),
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      if (response.status !== 401) result = await response.json();
    } catch {
      throw Object.assign(Error(route.endsWith('/turn') ? '暂时无法确认发送结果。' : '暂时无法连接本机。'), { network: true });
    }
    if (!response.ok) {
      const { error, issue, historyOnly } = result || {};
      throw Object.assign(Error(error || '连接暂未恢复。'), { status: response.status, issue, historyOnly });
    }
    return result;
  };
}

// One owner for the health probe and its next retry. A successful local probe
// ends the repair timer, including when account verification is still pending.
export function monitorConnection(state, { base, host, online, offline, api }) {
  const { panelId, send: sendNative, readPairing } = host;
  let active = false, timer, probe, startupLogin = false, legacyUpgrade = false;
  let instance, missingSince, lastFailure, updatingUntil, loginTimer;
  let loginConfirmedUntil = 0;
  let updateRead = 0;
  const recoveryMs = 15_000;
  const saveSetup = () => sendNative({ type: 'save-config', setup: {
    ...state.setup, ...(panelObserver && legacyUpgrade && state.setup.mode === 'setup' && { upgrade:true }),
  } });
  const pendingSetup = setup => validSetup(setup) && !setup.claimed;
  // An upgrade may be claimed by a new panel that only sees the new connector.
  const installing = () => state.setup.mode === 'setup' && !state.wasConnected && !legacyUpgrade && state.setup.upgrade !== true;

  function start(config) {
    active = true;
    state.token = config.token || '';
    state.wasConnected = !!(config.wasConnected || config.token || config.chatId);
    if (panelObserver) panelObserver.open(!!config.token);
    if (validSetup(config.setup)) state.setup = config.setup;
    return check();
  }

  function prepare(mode, commandOnly = false) {
    if (!pendingSetup(state.setup) || state.setup.mode !== mode) {
      state.setup = { ...createSetup(), mode, copied: false };
      saveSetup();
    }
    return preparationInstruction({ setup: state.setup, mode, commandOnly });
  }

  function copied(mode, commandOnly = false) {
    if (!pendingSetup(state.setup) || state.setup.mode !== mode) return;
    if (panelObserver && installing()) panelObserver.copy(!!state.setup.copied);
    state.setup.copied = true;
    state.setup.commandOnly = commandOnly;
    if (mode !== 'authorize' && !state.wasConnected) startupLogin = true;
    saveSetup();
    void check();
  }

  function schedule(delay = 1200) {
    clearTimeout(timer);
    if (active) timer = setTimeout(check, delay);
  }

  async function reread(signal) {
    if (signal.aborted) return false;
    const result = await readPairing(signal);
    if (!active || signal.aborted) return false;
    if (!validSetup(state.setup) && validSetup(result.setup)) state.setup = result.setup;
    if (!result.token || state.token === result.token) return false;
    state.token = result.token;
    state.wasConnected = true;
    return true;
  }

  function pause(stage) {
    if (state.stage === 'online' || state.stage === 'connecting') offline();
    if (stage === 'updating' && state.stage !== stage) updatingUntil = performance.now() + recoveryMs;
    state.stage = stage;
  }

  function unavailable() {
    state.local = false;
    const now = performance.now();
    if (lastFailure === undefined || now - lastFailure > 5000) missingSince = now;
    lastFailure = now;
    if (now - missingSince < recoveryMs && (state.stage === 'updating' || state.stage === 'migrating')) return pause('updating');
    if (!state.wasConnected && !state.token && state.setup?.mode !== 'authorize') return pause('setup');
    pause(now - missingSince >= recoveryMs ? 'repair' : 'reconnecting');
  }

  async function migrate(signal) {
    if (panelObserver) {
      legacyUpgrade = true;
      panelObserver.connection('upgrade', undefined, true);
    }
    if (state.token && ['setup', 'repair'].includes(state.setup?.mode) && validSetup(state.setup)) {
      // Recheck a missed probe, but let the installer take over once tasks
      // have ended or the user has stopped them. A rollback still serves /health.
      const switching = state.stage === 'updating' && performance.now() < updatingUntil;
      if (switching && !state.tasks.length) return;
      const gate = await migrationActive(base, state.setup, AbortSignal.any([signal, AbortSignal.timeout(1500)]));
      const rows = gate ? await api('/chats', undefined, signal) : null;
      if (signal.aborted) return;
      if (rows) {
        state.tasks = rows.filter(row => isActiveTaskState(row.state));
        if (state.tasks.length) return pause('migrating');
      }
      if (state.stage === 'migrating' || switching) return pause('updating');
    }
    state.tasks = [];
    pause('setup');
  }

  async function stop() {
    if (state.stage !== 'migrating' || !state.tasks.length) return;
    probe?.abort();
    const tasks = state.tasks;
    state.tasks = [];
    pause('updating');
    try {
      await stopMigration(base, state.setup, tasks, AbortSignal.timeout(5000));
    } catch {
      if (!active || state.stage !== 'updating') return;
      pause('setup');
    }
    if (active) void check();
  }

  async function authorize(signal) {
    const setup = state.setup;
    if (pendingSetup(setup)) {
      const token = await claimSetup(base, setup, signal);
      if (!active || setup !== state.setup) return false;
      if (token === null) setup.claimed = true;
      if (token) {
        if (panelObserver && installing()) panelObserver.pair();
        state.token = token;
        state.setup = undefined;
        state.wasConnected = true;
        sendNative({ type: 'save-config', token, wasConnected: true });
      }
    }
    if (state.token || await reread(signal)) return true;
    if (active && !signal.aborted) pause(pendingSetup(setup) &&
      (setup.mode === 'setup' || (setup.mode === 'repair' && !state.wasConnected)) ? 'setup' : 'authorize');
    return false;
  }

  function accountIssue(error) {
    const issue = error?.status === 401 ? 'account_unavailable' : error?.issue;
    if (['account_unavailable', 'account_changed', 'login_required'].includes(issue)) {
      state.hidden = true;
      if (issue === 'account_changed') {
        loginConfirmedUntil = 0;
        pause('changed');
        resetLogin();
      } else if (issue === 'login_required') {
        pause('login');
        if (startupLogin && !state.login) void login();
        startupLogin = false;
      } else if (state.stage !== 'login') {
        // A transient account probe must not hide an existing sign-in or its
        // refresh button. Only an explicit login_required can open this screen.
        pause('verifying');
      }
    } else if (issue === 'doubao_upgrade') pause('upgrade');
    else if (['doubao_unavailable', 'doubao_starting'].includes(issue)) pause('connecting');
    else return false;
    // An old capability read must not undo a live account notice.
    if (probe) probe.abort();
    else schedule(0);
    return true;
  }

  function resetLogin() {
    clearTimeout(loginTimer);
    state.login = undefined;
  }

  async function login() {
    if (!active || state.stage !== 'login') return;
    resetLogin();
    state.login = { state: 'starting' };
    const current = state.login;
    async function poll(id) {
      let result;
      try {
        result = id ? await api(`/login/status?id=${encodeURIComponent(id)}&panelId=${encodeURIComponent(panelId)}`)
          : await api('/login/start', { panelId });
      } catch {
        result = { state: 'failed' };
      }
      if (!active || current !== state.login) {
        if (!id && result.id) void api('/login/cancel', { id: result.id, panelId }).catch(() => {});
        return;
      }
      if (result.state === 'done') {
        resetLogin();
        loginConfirmedUntil = performance.now() + recoveryMs;
        probe?.abort();
        pause('connecting');
        void check();
        return;
      }
      if (/^data:image\/png;base64,[a-zA-Z0-9+/=]+$/.test(result.image)) current.image = result.image;
      current.id = result.id;
      current.state = result.state;
      if (result.id && ['starting','waiting'].includes(result.state)) {
        loginTimer = setTimeout(() => poll(result.id), 1200);
      }
    }
    await poll();
  }

  function cancelLogin() {
    const id = state.login?.id;
    resetLogin();
    state.login = { state: 'cancelled' };
    if (id) void api('/login/cancel', { id, panelId }).catch(() => {});
  }

  async function readUpdate(retry = false) {
    if (state.retrying || !active) return;
    state.retrying = retry;
    const token = state.token, revision = ++updateRead;
    try {
      const next = retry ? await api('/connector-update/retry', {}, AbortSignal.timeout(12000))
        : await api('/connector-update', undefined, AbortSignal.timeout(4000));
      if (active && revision === updateRead && token === state.token && next.updateProtocol === 3) state.update = next;
    } catch {
      if (retry && active && revision === updateRead) void check(true);
    } finally {
      if (retry) state.retrying = false;
    }
  }

  async function probeOnce(signal, verify) {
    let health;
    try {
      health = await api('/health', undefined, AbortSignal.any([signal, AbortSignal.timeout(1800)]));
      if (health?.product !== 'vizzie-deskmate') throw Error();
    } catch {
      if (active && !signal.aborted) unavailable();
      return;
    }
    if (!active || signal.aborted) return;
    lastFailure = undefined;
    state.local = true;
    state.version = health.version || '';
    if (panelObserver) panelObserver.version(state.version);
    if (!health.localReady && isLegacyConnector(state)) return migrate(signal);
    if (!health.localReady) return pause('connecting');
    if (instance && instance !== health.instanceId && state.stage === 'online') pause('reconnecting');
    if (state.setup && !validSetup(state.setup)) state.setup = undefined;
    if (!await authorize(signal) || !active || signal.aborted) return;
    // Only an authenticated status can dismiss an update already in progress.
    if (health.acceptingTurns !== true || state.update.required) void readUpdate();
    else ++updateRead;
    if (!verify && state.stage === 'online' && health.connected && !health.maintenance) return;
    if (health.maintenance) return pause('upgrade');
    if (state.stage === 'checking') state.stage = 'connecting';
    let pending;
    try {
      pending = await api('/capabilities', undefined, signal);
    } catch (error) {
      // Older connectors cache the pre-login error until discovery finishes.
      // Keep the panel locked, and only tolerate that stale reply during startup.
      if (active && !signal.aborted && health.starting && performance.now() < loginConfirmedUntil &&
          ['login_required', 'account_unavailable'].includes(error.issue)) return pause('connecting');
      throw error;
    }
    if (!active || signal.aborted) return;
    if (!pending?.accountScope || pending.accountStatus === 'unavailable') return accountIssue({ issue: 'account_unavailable' });
    if (!pending.connected) return pause('connecting');
    const restarted = !!(instance && health.instanceId && instance !== health.instanceId);
    if (!online(pending, restarted)) return;
    instance = health.instanceId;
    loginConfirmedUntil = 0;
    startupLogin = false;
    state.wasConnected = true;
    state.hidden = false;
    state.tasks = [];
    if (state.login) resetLogin();
    if (state.setup) {
      state.setup = undefined;
      sendNative({ type: 'save-config', token: state.token, wasConnected: true });
    }
    state.stage = 'online';
  }

  async function check(verify = false) {
    if (!active || probe) return;
    clearTimeout(timer);
    probe = new AbortController();
    const timeout = setTimeout(() => probe.abort(), 7500);
    let refreshed = false;
    try {
      await probeOnce(probe.signal, verify);
    } catch (error) {
      if (!active || probe.signal.aborted) return;
      if (error?.status === 401) {
        state.hidden = true;
        pause('verifying');
        refreshed = await reread(probe.signal);
        if (!refreshed && active && !probe.signal.aborted) pause('authorize');
      } else if (!accountIssue(error) && !['migrating','updating'].includes(state.stage)) pause('connecting');
    } finally {
      clearTimeout(timeout);
      probe = undefined;
      schedule(refreshed ? 0 : state.stage === 'online' && !state.update.required ? 15000 : 1200);
    }
  }

  function lost() {
    if (!active) return;
    probe?.abort();
    ++updateRead;
    pause('reconnecting');
    schedule(200);
  }

  function dispose() {
    active = false;
    clearTimeout(timer);
    probe?.abort();
    if (state.login?.id) cancelLogin();
    resetLogin();
  }

  return { start, check, retryUpdate: () => readUpdate(true), prepare, copied, stop, accountIssue, login, cancelLogin, lost, dispose };
}
