import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { VERSION, hasNewerRelease, isVersion } from './doubao-version.js';
import { fetchConnectorCatalog } from './doubao-update-proof.js';
import { isUpdateIssue, publicUpdateFailure } from './doubao-update-issues.js';
import { launchJob } from '../scripts/doubao-service.js';
import { defaultLabel, platform, sha256, systemRoot } from '../scripts/doubao-files.mjs';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const stateFile = (root) => path.join(root, 'connector-stable-update.json');
const active = new Set(['preparing', 'installing']);
const phases = new Set([...active, 'idle', 'waiting', 'done', 'failed']);
const validRequest = (id) => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
const progressFile = (root, id) => path.join(root, 'connector-update-' + id + '.json');

function readFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return fallback;
  }
}

export function readUpdate(root) {
  const request = readFile(stateFile(root), { phase: 'idle' });
  if (!validRequest(request.id)) return request;
  return { ...request, ...readFile(progressFile(root, request.id)) };
}

function writeState(file, state) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...state, updatedAt: Date.now() }), {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function recordUpdate(root, id, changes) {
  // The bridge owns the request. A late worker can update only its own
  // receipt, never the active request or the next worker's progress.
  if (!validRequest(id) || readFile(stateFile(root))?.id !== id) throw Error('本次更新已被替代。');
  const file = progressFile(root, id);
  writeState(file, { ...readFile(file), ...changes });
}

function interrupted(state) {
  return active.has(state.phase) && Date.now() - state.updatedAt >= 90000;
}

export const updateJobName = root => 'com.vizzie.deskmate.update.' + sha256(root).slice(0, 18);

export function launchUpdateJob(root, program, args) {
  launchJob(root, updateJobName(root), [program, ...args]);
}

function readInstallation(base) {
  try {
    return readFile(path.join(base, 'installation.json'));
  } catch {
    return null;
  }
}

// The OS starts the committed combination by default. The sole exception is
// one offered trial. If its installer dies mid-boot, end that trial once.
function trialPending(base, directory) {
  const key = process.env.VIZZIE_TRIAL;
  if (
    !validRequest(key) ||
    path.resolve(process.argv[1] || '') !== path.join(directory, 'bridge', 'doubao-server.js')
  )
    return () => false;
  const deadline = Date.now() + 12000;
  let pending = true;
  const timer = setInterval(() => {
    if (readInstallation(base)?.activationId === key) {
      pending = false;
      clearInterval(timer);
    } else if (Date.now() >= deadline) process.exit(1);
  }, 100);
  timer.unref();
  return () => pending;
}

export function connectorUpdater({
  root,
  port,
  release = packageRoot,
  current = VERSION,
  launch = launchUpdateJob,
  canAutoUpdate = () => true,
  hasActiveChats = () => false,
  releaseIdle = async () => {},
  cliRequired = () => false,
  catalog = fetchConnectorCatalog,
  now = Date.now,
}) {
  const directory = fs.realpathSync(release);
  const base = path.dirname(path.dirname(directory));
  const pendingTrial = trialPending(base, directory);
  const production =
    launch !== launchUpdateJob ||
    (port === 4322 &&
      ['darwin', 'win32'].includes(process.platform) &&
      !path.relative(systemRoot, base) &&
      !path.relative(path.join(systemRoot, 'data'), root));
  let count = 0,
    idleSince = now(),
    checking,
    closed = false,
    interval,
    timer,
    released;
  function activeInstallation() {
    if (!production || closed || !canAutoUpdate() || pendingTrial()) return;
    const installed = readInstallation(base);
    if (
      installed?.managed &&
      installed.version === current &&
      installed.port === port &&
      installed.label === defaultLabel &&
      typeof installed.release === 'string' &&
      typeof installed.data === 'string' &&
      !path.relative(directory, installed.release) &&
      !path.relative(root, installed.data)
    ) return installed;
  }
  function read() {
    if (!production) return { phase: 'idle' };
    try {
      return readUpdate(root);
    } catch {
      return { phase: 'failed', issue: 'local_problem' };
    }
  }
  function required(state) {
    return pendingTrial() || hasNewerRelease(current, state.minSupportedVersion) || !!cliRequired();
  }
  // The worker probes and the scheduler both use the same idle window.
  function delayUntilIdle(state) {
    if (closed || hasActiveChats()) return Infinity;
    if (required(state)) return 0;
    return count ? Infinity : Math.max(0, idleSince + 30000 - now());
  }
  const eligible = () => delayUntilIdle(read()) === 0;
  function status() {
    const state = read();
    const phase = interrupted(state) || !phases.has(state.phase) ? 'failed' : state.phase;
    return {
      phase,
      required: required(state),
      ...(isVersion(state.catalog?.version) && { version: state.catalog.version }),
      ...(isUpdateIssue(state.issue) && { issue: state.issue }),
    };
  }
  // Repeated authenticated capability checks must not reacquire the CLI
  // after releaseIdle and before the worker can take its maintenance lease.
  // The durable phase survives worker handoff and external CLI contention.
  function draining() {
    if (!activeInstallation()) return false;
    const { phase, required } = status();
    return required && (phase === 'waiting' || phase === 'installing') && !hasActiveChats();
  }
  function replace(state) {
    const old = readFile(stateFile(root));
    writeState(stateFile(root), state);
    if (validRequest(old?.id)) fs.rmSync(progressFile(root, old.id), { force: true });
  }
  function schedule(ms, fn = advance) {
    clearTimeout(timer);
    if (closed) return;
    timer = setTimeout(() => void fn().catch(() => {}), ms);
    timer.unref();
  }
  function start(stage, { catalog, cliOnly, minSupportedVersion, candidate }) {
    const id = randomUUID();
    const phase = stage === 'prepare' ? 'preparing' : 'installing';
    replace({ id, stage, phase, catalog, cliOnly, minSupportedVersion, candidate: cliOnly ? undefined : candidate });
    const worker = path.join(directory, 'scripts/run-connector-update.mjs');
    try {
      launch(root, process.execPath, [worker, base, root, id]);
    } catch (error) {
      recordUpdate(root, id, { phase: 'failed', issue: publicUpdateFailure(error).issue });
    }
    schedule(1000);
  }
  async function advance() {
    if (!activeInstallation()) return;
    const state = read();
    if (interrupted(state)) return check();
    if (active.has(state.phase)) return schedule(1000);
    if (state.phase === 'failed') {
      const blocked = ['restored', 'repair', 'policy_blocked', 'service_disabled', 'uninstalled'];
      if (!blocked.includes(state.issue)) schedule(60000, check);
      return;
    }
    if (state.phase !== 'waiting' || !Number.isFinite(delayUntilIdle(state))) return;
    if (released !== state.id) {
      released = state.id;
      await releaseIdle();
      if (!activeInstallation() || read().id !== state.id) return;
    }
    const delay = Math.max(delayUntilIdle(state), (state.retryAt || 0) - now());
    if (delay === 0) start('switch', state);
    else if (Number.isFinite(delay)) schedule(delay);
  }
  function retry(available = () => true) {
    return check((state) =>
      (state.phase === 'failed' || interrupted(state)) &&
      state.issue !== 'uninstalled' &&
      required(state) &&
      !hasActiveChats() &&
      available()
    );
  }
  async function check(retryAllowed) {
    const installed = activeInstallation();
    if (!installed) return;
    const state = read();
    if (retryAllowed && (!validRequest(installed.activationId) || !retryAllowed(state))) return;
    // A panel click can join a scheduled catalog read. Its permission is
    // scoped to this failed request and is never saved for the next check.
    if (checking) {
      if (checking.id === state.id && checking.owner === installed.activationId)
        checking.retryAllowed ??= retryAllowed;
      return checking.promise;
    }
    if (active.has(state.phase) && !interrupted(state)) return schedule(1000);
    const job = { id: state.id, owner: installed.activationId, retryAllowed };
    checking = job;
    job.promise = reconcile(job).finally(() => { checking = null; });
    return job.promise;
  }

  async function reconcile(job) {
    let latest;
    try {
      latest = await catalog();
    } catch {
      return schedule(60000, check);
    }
    const installed = activeInstallation();
    if (!installed || installed.activationId !== job.owner) return;
    const state = read();
    if (state.id !== job.id || (job.retryAllowed && !job.retryAllowed(state))) return;

    // Withdrawing a recommendation cannot lower a previously confirmed floor.
    const floor = state.minSupportedVersion;
    const minSupportedVersion = hasNewerRelease(latest.minSupportedVersion, floor)
      ? floor : latest.minSupportedVersion;
    if (hasNewerRelease(current, minSupportedVersion) && hasNewerRelease(latest.version, minSupportedVersion)) {
      replace({ phase: 'failed', minSupportedVersion, issue: 'release_changed' });
      return schedule(60000, check);
    }
    const cliOnly = !hasNewerRelease(current, latest.version);
    if (cliOnly && !cliRequired()) return replace({ phase: 'idle', minSupportedVersion });

    const prior = state.catalog;
    const sameCombination = prior?.version === latest.version &&
      prior.connector?.sha256 === latest.connector.sha256 &&
      prior.platforms?.[platform]?.sha256 === latest.platforms[platform]?.sha256;
    if (sameCombination && !job.retryAllowed && state.phase === 'failed' &&
        ['restored', 'repair'].includes(state.issue)) {
      if (floor !== minSupportedVersion)
        replace({ phase: 'failed', issue: state.issue, catalog: latest, minSupportedVersion });
      return;
    }
    const reuse = state.cliOnly === cliOnly && floor === minSupportedVersion &&
      isDeepStrictEqual(prior, latest);
    if (reuse && state.phase === 'waiting') return advance();
    const candidate = reuse && !cliOnly && state.stage === 'prepare' ? state.candidate : undefined;
    start('prepare', { catalog: latest, minSupportedVersion, cliOnly, candidate });
  }

  function activity() {
    idleSince = now();
    released = undefined;
    if (activeInstallation()) schedule(0);
  }
  function panels(open) {
    if (open === count) return;
    const first = !count && open > 0;
    count = open;
    activity();
    if (first && production) {
      void check().catch(() => {});
      interval = setInterval(() => void check().catch(() => {}), 30 * 60_000);
      interval.unref();
    } else if (!count) clearInterval(interval);
  }
  function close() {
    closed = true;
    clearTimeout(timer);
    clearInterval(interval);
  }
  // A prepared job can outlive its originating panel or bridge process.
  if (production && ['waiting', 'preparing', 'installing', 'failed'].includes(read().phase))
    schedule(1000);
  return { status, draining, panels, activity, close, eligible, check, retry };
}
