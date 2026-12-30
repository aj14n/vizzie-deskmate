import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { prepareConnectorRelease } from '../bridge/doubao-release-download.js';
import { confirmConnectorRelease, validateCatalog } from '../bridge/doubao-update-proof.js';
import { updateFailure } from '../bridge/doubao-update-issues.js';
import { VERSION } from '../bridge/doubao-version.js';
import {
  activateInstallation,
  assertInstallationUnchanged,
  recoverPendingActivation,
  validateTarget,
} from './doubao-activation.mjs';
import {
  defaultLabel,
  privateDirectory,
  readRecord,
  samePath,
} from './doubao-files.mjs';
import { inspectInstallation, pairedRequest, service, withServiceLock } from './doubao-service.js';
import { checkSetupExpiry } from './setup/migration-control.mjs';
import {
  cacheSetupLauncher,
  prepareDependencies,
  releaseInventory,
  selfTest,
  stageNode,
} from './setup/prepared-runtime.mjs';

function location(base, previous, target) {
  if (previous) {
    const { data, port, label, binary } = previous;
    return { data, port, label, binary };
  }
  return target || { data: path.join(base, 'data'), port: 4322, label: defaultLabel };
}

export async function prepareCandidate(
  base,
  previous,
  catalog,
  { archive, nodeArchive, development, target } = {}
) {
  const root = await privateDirectory(path.join(base, 'versions'));
  const version = development ? VERSION : validateCatalog(catalog).version;
  if (previous) validateTarget(previous.version, version);
  const locationInfo = location(base, previous, target);
  await privateDirectory(locationInfo.data);
  let release;
  try {
    const prepareRelease = async () => {
      if (development) {
        const source = fileURLToPath(new URL('../', import.meta.url));
        release = await fs.mkdtemp(path.join(root, 'verified-'));
        const { files } = await releaseInventory(source);
        for (const name of ['release.json', ...Object.keys(files)]) {
          const output = path.join(release, name);
          await fs.mkdir(path.dirname(output), { recursive: true });
          await fs.copyFile(path.join(source, name), output);
        }
      } else {
        release = await prepareConnectorRelease(catalog, root, archive);
      }
      return prepareDependencies(release, version);
    };
    const [runtime, connector, launcher] = await Promise.allSettled([
      stageNode(base, catalog, { source: nodeArchive, development }),
      prepareRelease(),
      !development && !archive && cacheSetupLauncher(base, catalog),
    ]);
    for (const job of [runtime, connector, launcher])
      if (job.status === 'rejected') throw job.reason;
    const { node, nodeSha256, nodeLicenseSha256 } = runtime.value;
    // Only a verified archive or an earlier record establishes ownership
    // of the license. Never adopt a user file on cache reuse.
    const license = nodeLicenseSha256 ||
      [previous, previous?.previous].find(item => item?.node === node)?.nodeLicenseSha256;
    const next = {
      ...locationInfo,
      ...connector.value,
      node, nodeSha256,
      ...(license && { nodeLicenseSha256: license }),
      managed: true,
      activationId: randomUUID(),
      release,
      version,
    };
    await selfTest(next);
    return next;
  } catch (error) {
    if (release) await fs.rm(release, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

// Always use the candidate's pinned CLI requirement, even when preparation
// was started by an older connector with a different minimum.
export async function candidateCli(base, next, options = {}) {
  const { prepareCli } = await import(
    pathToFileURL(path.join(next.release, 'scripts', 'doubao-cli.mjs'))
  );
  const cli = await prepareCli(base, next.binary, {
    node: next.node,
    ...options,
  });
  next.binary = cli.binary;
  return cli;
}

// The OS may have recovered the service during local verification. A
// restarted process can approve setup only for the same installation.
async function localService(base, record, guard, mode) {
  if (!record?.managed) return;
  const running = async () => {
    const status = await inspectInstallation(base, record);
    await assertInstallationUnchanged(base, record);
    return !!status.running;
  };
  if (await running()) return 'existing';
  if (mode === 'authorize') return;
  try {
    await selfTest(record);
    if (!(await running())) await service('repair', { base, record, guard });
  } catch (error) {
    if (['service_disabled', 'policy_blocked', 'authorization', 'active_tasks'].includes(error.issue))
      throw error;
  }
  if (await running()) return 'restored';
}

export async function runPreparation({
  base,
  setup,
  catalog,
  archive,
  nodeArchive,
  development = false,
  local = false,
  target,
  prepare = prepareCandidate,
  prepareCli = candidateCli,
  activate = activateInstallation,
  confirm = confirmConnectorRelease,
  sleep = delay,
  onWaiting = () => {},
  onStep = () => {},
}) {
  const { challenge, expiresAt, mode } = setup;
  if (
    typeof challenge !== 'string' || !/^[0-9a-f]{64}$/.test(challenge) ||
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= Date.now() ||
    expiresAt > Date.now() + 86400000 ||
    !['setup', 'authorize', 'repair'].includes(mode)
  )
    throw updateFailure('authorization');
  onStep('installation');
  await privateDirectory(base);
  const marker = path.join(base, 'installation.json');
  const old =
    (await readRecord(marker)) ||
    (await readRecord(path.join(base, 'pending-activation.json')))?.previous;
  if (
    target &&
    old &&
    (target.port !== old.port ||
      target.label !== old.label ||
      !(await samePath(target.data, old.data)))
  ) {
    throw updateFailure('repair');
  }
  const { port } = location(base, old, target);
  onStep('lock');
  return withServiceLock(port, async (guard) => {
    guard.onStep = onStep;
    onStep('installation');
    if (mode !== 'authorize') await recoverPendingActivation(base, guard, { setup, onWaiting });
    let active = await readRecord(marker);
    if (
      active &&
      (active.port !== guard.port ||
        !(await samePath(path.dirname(path.dirname(active.release)), base)))
    ) {
      throw updateFailure('repair');
    }
    const localState = await localService(base, active, guard, mode);
    if (!localState) {
      if (mode === 'authorize') throw updateFailure('authorization');
      if (local) throw Object.assign(updateFailure('repair'), { download: true });
      onStep('prepare');
      const next = await prepare(base, active, catalog, {
        archive, nodeArchive, development, target,
      });
      let cli, waiting = false;
      const check = async () => {
        checkSetupExpiry(setup);
        onStep('release');
        if (!development) await confirm(catalog);
      };
      // Before cutover, retry preparation. After a legacy stop, only retry
      // the CLI so the old connector cannot reacquire its lock.
      const retryCli = async (attempt, revalidate) => {
        let interval = 1000;
        for (;;) {
          checkSetupExpiry(setup);
          try {
            return await attempt();
          } catch (error) {
            if (development || !['cli_busy', 'cli_unknown'].includes(error.issue)) throw error;
            if (!waiting) onWaiting(error);
            waiting = true;
          }
          await sleep(Math.min(interval, Math.max(0, expiresAt - Date.now())));
          interval = Math.min(interval * 2, 30000);
          await check();
          await revalidate();
        }
      };
      const install = async () => {
        onStep('cli');
        cli ??= await prepareCli(base, next, { allowInstall: !development });
        onStep('activation');
        return activate({
          base,
          previous: active,
          next,
          guard,
          setup,
          cli,
          confirm: check,
          retryCli,
          onWaiting,
        });
      };
      active = await retryCli(install, () => assertInstallationUnchanged(base, active));
    }
    // Approval is local, independent of login, ACP or a model catalog.
    onStep('approval');
    checkSetupExpiry(setup);
    const receipt = await pairedRequest(active, '/setup/approve', { challenge, expiresAt });
    if (receipt.approved !== true) throw updateFailure('authorization');
    return { approved: true, version: active.version, existing: localState === 'existing' };
  });
}
