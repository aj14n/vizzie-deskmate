import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip/dist/jszip.js';
import { isDeepStrictEqual } from 'node:util';
import { hasNewerRelease, isVersion } from '../bridge/doubao-version.js';
import { readUpdate } from '../bridge/doubao-connector-update.js';
import { updateFailure } from '../bridge/doubao-update-issues.js';
import { optional, readRecord, samePath, sha256, writeRecord } from './doubao-files.mjs';
import {
  acquireMaintenance,
  inspectInstallation,
  portOpen,
  service,
  validRecord,
} from './doubao-service.js';
import { checkSetupExpiry, migrationControl } from './setup/migration-control.mjs';
import { releaseInventory, selfTest } from './setup/prepared-runtime.mjs';

export function validateTarget(installed, target) {
  if (!isVersion(installed) || !isVersion(target) || hasNewerRelease(target, installed))
    throw updateFailure('release_changed');
}

const marker = (base) => path.join(base, 'installation.json');
const repair = () => updateFailure('repair');
export const sameInstallation = (a, b) => a.data === b.data && a.port === b.port && a.label === b.label;

export async function assertInstallationUnchanged(base, expected) {
  if (!isDeepStrictEqual(await readRecord(marker(base)), expected)) throw repair();
}

// Only an active setup request can wait for or stop legacy tasks.
async function pauseService(record, guard, { automatic, setup, onWaiting }) {
  if (record.managed || !setup) return acquireMaintenance(record, { update: automatic });
  checkSetupExpiry(setup);
  const gate = migrationControl(record, setup);
  guard.migration = gate.handle;
  try {
    return await acquireMaintenance(record, { stopAllowed: gate.stopAllowed, onWaiting });
  } finally {
    delete guard.migration;
  }
}

async function recheckService(base, record, running, automatic) {
  const current = await inspectInstallation(base, record, { automatic });
  if (!!current.running !== !!running || current.running?.instanceId !== running?.instanceId)
    throw repair();
}

// Only the old installer could leave a partially applied per-file journal.
// Recover the program record, never user data, Python or a local Figma copy.
export async function recoverPendingActivation(base, guard, { manage = service, setup, onWaiting } = {}) {
  const file = path.join(base, 'pending-activation.json');
  const journal = await readRecord(file);
  if (!journal) return;
  const { previous, next, directory } = journal;
  if (
    !validRecord(previous) ||
    !validRecord(next) ||
    !sameInstallation(previous, next) ||
    guard.port !== previous.port ||
    !/^\.activation-[A-Za-z0-9]{6}$/.test(directory) ||
    !(await fs.lstat(path.join(base, directory))).isDirectory()
  )
    throw repair();
  const installed = await readRecord(marker(base));
  if (
    installed &&
    (!sameInstallation(installed, previous) || ![previous.release, next.release].includes(installed.release))
  )
    throw repair();
  const { registration, owner, running: state } = await inspectInstallation(base, next, { previous });
  if (installed?.release === next.release && owner === next && state?.connected) {
    await fs.unlink(file);
    return;
  }
  const resume = { ...previous, node: previous.node || registration?.node };
  if (!resume.node || !path.isAbsolute(resume.node)) throw repair();
  const release = state && await pauseService(owner, guard, { setup, onWaiting });
  try {
    await recheckService(base, owner, state);
    await release?.check();
    await assertInstallationUnchanged(base, installed);
    if (!isDeepStrictEqual(await readRecord(file), journal)) throw repair();
    checkSetupExpiry(setup);
    await writeRecord(marker(base), resume);
    if (!journal.keepUninstalled)
      await manage('repair', { base, record: resume, guard, previous: owner });
    await fs.unlink(file);
  } finally {
    await release?.();
  }
}

// A receipt only covers the shipped files. Never infer that a whole directory
// is disposable from its name. Compare dependencies to the original ZIP too.
async function removeVerifiedTree(directory, expected) {
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  const parents = new Set(entries.map((entry) => entry.parentPath));
  const files = [], folders = [directory];
  for (const entry of entries) {
    const file = path.join(entry.parentPath, entry.name);
    if (entry.isDirectory()) {
      if (!parents.has(file)) return; // No empty directories are shipped.
      folders.push(file);
      continue;
    }
    const name = path.relative(directory, file).split(path.sep).join('/');
    if (!entry.isFile() || !expected.has(name)) return;
    const proof = expected.get(name);
    const bytes = await fs.readFile(file);
    const matches = typeof proof === 'string'
      ? sha256(bytes) === proof
      : bytes.equals(await proof.async('nodebuffer'));
    if (!matches) return;
    expected.delete(name);
    files.push(file);
  }
  if (expected.size) return;
  // Do not recursively remove files added after the check.
  for (const file of files) await fs.unlink(file);
  for (const folder of folders.sort((a, b) => b.length - a.length)) await fs.rmdir(folder);
}

async function removePreparation(directory) {
  for (const file of ['release.json', '.prepared', 'production.zip']) {
    if (!(await optional(fs.lstat(path.join(directory, file))))?.isFile()) return;
  }
  const { files, proof } = await releaseInventory(directory);
  const archive = await fs.readFile(path.join(directory, 'production.zip'));
  if (sha256(archive) !== files['production.zip']) return;
  const expected = new Map(Object.entries(files));
  expected.set('release.json', proof.manifestHash);
  expected.set('.prepared', sha256(JSON.stringify(proof, null, 2)));
  const zip = await JSZip.loadAsync(archive);
  for (const file of Object.values(zip.files)) {
    if (file.dir || !file.name.startsWith('node_modules/') || expected.has(file.name)) return;
    expected.set(file.name, file);
  }
  await removeVerifiedTree(directory, expected);
}

async function retire(base, old, current) {
  // The installer owns the port lock through commit. Other journals, half-written
  // records or an incomplete update can still reference an unknown combination.
  const files = await fs.readdir(base);
  if (
    files.some(
      (name) =>
        ['pending-activation.json', 'pending-installation.json', 'trial.json'].includes(name) ||
        name.endsWith('.next')
    )
  )
    return;
  const update = readUpdate(current.data);
  if (
    !['idle', 'done', 'waiting', 'installing', 'failed'].includes(update.phase) ||
    (['waiting', 'installing'].includes(update.phase) && !update.cliOnly && !update.candidate)
  )
    return;
  const selected = [current, current.previous, update.candidate, update.candidate?.previous].filter(
    Boolean
  );
  if (selected.some((item) => !validRecord(item) || !sameInstallation(item, current))) return;
  if (!isDeepStrictEqual(await readRecord(marker(base)), current)) return;
  const link = path.join(base, 'current');
  if (
    current.previous &&
    !current.previous.managed &&
    (await optional(fs.lstat(link)))?.isSymbolicLink() &&
    (await samePath(link, current.previous.release))
  )
    await fs.unlink(link);

  const root = path.join(base, 'versions');
  const runtimes = path.join(base, 'runtimes');
  if (!(await optional(fs.lstat(root)))?.isDirectory()) return;
  const versions = await fs.readdir(root, { withFileTypes: true });
  const nodes = (await optional(fs.lstat(runtimes)))?.isDirectory()
    ? await fs.readdir(runtimes, { withFileTypes: true })
    : [];
  const paths = [
    ...[...versions, ...nodes]
      .filter((entry) => entry.isSymbolicLink())
      .map((entry) => path.join(entry.parentPath, entry.name)),
    ...selected.flatMap((item) => [item.release, item.node, item.data, item.binary]),
    process.argv[1],
    process.execPath,
    process.cwd(),
    await optional(fs.realpath(link)),
  ].filter(Boolean);
  const canonical = await fs.realpath(base);
  const protectedPaths = await Promise.all(
    paths.map(async (file) => (await optional(fs.realpath(file))) || file)
  );
  const inUse = (directory) =>
    protectedPaths.some((file) => {
      const relative = path.relative(path.join(canonical, path.relative(base, directory)), file);
      return !path.isAbsolute(relative) && !relative.startsWith('..');
    });
  for (const entry of versions) {
    const directory = path.join(root, entry.name);
    // Legacy npm installs have no authenticated dependency inventory.
    if (!entry.isDirectory() || !/^verified-[A-Za-z0-9]{6}$/.test(entry.name) || inUse(directory))
      continue;
    await removePreparation(directory).catch(() => {});
  }
  if (
    !old?.managed ||
    !old.node ||
    !old.nodeSha256 ||
    !old.nodeLicenseSha256 ||
    !sameInstallation(old, current)
  )
    return;
  const node = path.dirname(old.node);
  const executable = process.platform === 'win32' ? 'node.exe' : 'node';
  if (
    inUse(node) ||
    path.dirname(node) !== runtimes ||
    path.basename(old.node) !== executable ||
    !/^(darwin-arm64|win32-x64)-[a-f0-9]{64}(?:-[A-Za-z0-9]{6})?$/.test(path.basename(node)) ||
    !(await optional(fs.lstat(runtimes)))?.isDirectory() ||
    !(await optional(fs.lstat(node)))?.isDirectory()
  )
    return;
  await removeVerifiedTree(
    node,
    new Map([
      [executable, old.nodeSha256],
      ['LICENSE', old.nodeLicenseSha256],
    ])
  );
}

// The caller holds the OS mutation lock from ownership check through commit.
// A busy CLI or failed preflight must leave a usable current bridge untouched.
export async function activateInstallation({
  base,
  previous,
  next,
  guard,
  automatic = false,
  cliOnly = false,
  setup,
  cli,
  confirm = async () => {},
  retryCli = (attempt) => attempt(),
  onWaiting,
  manage = service,
  preflight = selfTest,
}) {
  if (!validRecord(next) || !isVersion(next.version) || guard.port !== next.port) throw repair();
  await assertInstallationUnchanged(base, previous);
  let original, running;
  if (previous) {
    validateTarget(previous.version, next.version);
    if (!sameInstallation(previous, next)) throw repair();
    const status = await inspectInstallation(base, previous, { automatic });
    running = status.running;
    if (automatic && !running) throw updateFailure('interrupted');
    const { previous: retired, ...active } = previous;
    original = { ...active, node: active.node || status.registration?.node };
    if (running && (!original.node || !path.isAbsolute(original.node))) throw repair();
  } else if (await portOpen(next.port)) throw repair();
  await preflight(next);
  const migration = previous && !previous.managed;
  if (automatic && migration) throw repair();
  const probe = async () => {
    if (automatic && running) await acquireMaintenance(previous, { update: true, probe: true });
  };
  let stopFirst = migration && running && cli.needsInstall;
  let release,
    switching = false,
    attemptedTrial = false;

  const checkStopped = async () => {
    if (await portOpen(previous.port)) throw repair();
    await assertInstallationUnchanged(base, original);
  };
  const beforeInstall = async () => {
    checkSetupExpiry(setup);
    if (stopFirst) return checkStopped();
    await confirm();
    await probe();
    guard.onStep?.('cli');
  };
  const verifyCli = () => {
    guard.onStep?.('cli');
    return cli.activate({ cwd: next.release, verify: !!previous, beforeInstall });
  };
  try {
    await probe();
    if (!stopFirst) {
      try {
        await verifyCli();
      } catch (error) {
        // A closed panel cannot refresh a withdrawn target during a CLI lock retry.
        if (automatic && ['cli_busy', 'cli_unknown'].includes(error.issue)) await confirm();
        // A legacy connector can keep an old ACP alive behind a current launcher.
        if (!migration || !running || !error.staleAcp) throw error;
        stopFirst = true;
      }
    }
    // A shared CLI upgrade still needs the same release and idle checks.
    // Reuse the live service if its launcher did not change.
    if (cliOnly && previous.binary === cli.binary) return previous;
    await confirm();
    if (running) {
      guard.onStep?.('maintenance');
      release = await pauseService(previous, guard, { setup, automatic, onWaiting });
    }
    // A migration may wait hours. Revalidate the actual target before shutdown.
    if (migration && running) await confirm();
    guard.onStep?.('activation');
    if (previous) await recheckService(base, previous, running, automatic);
    await release?.check();
    await assertInstallationUnchanged(base, previous);
    checkSetupExpiry(setup);
    if (migration && original.node) await writeRecord(marker(base), original);
    switching = true;
    if (stopFirst) {
      // Restoring this legacy service would immediately reacquire the CLI
      // lock. Keep the same one-time cutover while the external owner exits.
      await manage('stop', { base, record: previous, guard });
      await retryCli(verifyCli, async () => {
        await checkStopped();
        await preflight(next);
      });
      await checkStopped();
      checkSetupExpiry(setup);
    }
    attemptedTrial = true;
    const state = await manage('trial', { base, record: next, previous, guard });
    if (state?.version !== next.version || !state.localReady) throw repair();
    guard.onStep?.('commit');
    const record = { ...next, ...(original?.node && { previous: original }) };
    await writeRecord(marker(base), record);
    switching = false;
    // A cleanup problem can never undo a committed installation.
    await retire(base, previous?.previous, record).catch(() => {});
    return record;
  } catch (error) {
    if (!switching || ['service_disabled', 'policy_blocked'].includes(error.issue)) throw error;
    if (stopFirst && !attemptedTrial) await checkStopped();
    try {
      if (original?.node) {
        await manage('restore', { base, record: original, previous: next, guard });
      } else if (attemptedTrial) {
        await manage('uninstall', { base, record: next, guard });
      }
    } catch {
      throw repair();
    }
    if (original?.node && attemptedTrial) throw updateFailure('restored');
    throw error;
  } finally {
    await release?.();
  }
}
