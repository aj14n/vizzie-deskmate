import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { DoubaoACP } from '../bridge/doubao-acp.js';
import { cliBaseline, doubaoCommand, requireCompatibleCli } from '../bridge/doubao-command.js';
import { hasNewerRelease, isVersion } from '../bridge/doubao-version.js';
import { readBytes } from '../bridge/doubao-update-proof.js';
import { updateFailure } from '../bridge/doubao-update-issues.js';
import { optional, privateDirectory, readRecord, tar, writeFile } from './doubao-files.mjs';

const exec = promisify(execFile);
const command = async (binary, args) => {
  const { file, args: argv } = doubaoCommand(binary, args);
  return (
    await exec(file, argv, {
      timeout: 10000,
      windowsHide: true,
      env: { ...process.env, DOUBAO_CLI_NO_UPDATE_CHECK: '1' },
    })
  ).stdout;
};

async function versionOf(binary) {
  if (!binary || !path.isAbsolute(binary) || !(await optional(fs.stat(binary)))) return;
  const version = /^doubao (\d+\.\d+\.\d+)$/.exec(
    (await command(binary, ['--version'])).trim()
  )?.[1];
  if (!isVersion(version)) throw updateFailure('cli_unknown');
  return version;
}

async function checkFeatures(binary) {
  const help = await command(binary, ['--help']);
  if (!help.includes('acp serve') || !help.includes('model list'))
    throw updateFailure('doubao_upgrade');
}

export async function verifyCliConnection(binary, cwd, spawnProcess) {
  const client = new DoubaoACP({ binary, cwd, spawnProcess });
  try {
    await client.start(10000);
  } finally {
    await client.close();
  }
}

const launcherFiles = [
  'package.json',
  'artifacts.json',
  'scripts/install.cjs',
  'scripts/update.cjs',
  'scripts/runtime.cjs',
  'scripts/run.cjs',
];
const authentic = (bytes, pkg) =>
  bytes && 'sha512-' + createHash('sha512').update(bytes).digest('base64') === pkg.integrity;

async function reuseLauncher(stage, location) {
  for (const entry of ['', 'package', path.join('package', 'scripts')]) {
    if (!(await optional(fs.lstat(path.join(location, entry))))?.isDirectory()) return false;
  }
  for (const name of launcherFiles) {
    const file = path.join(location, 'package', name);
    if (!(await optional(fs.lstat(file)))?.isFile()) return false;
    const expected = await fs.readFile(path.join(stage, 'package', name));
    if (!(await fs.readFile(file)).equals(expected)) return false;
  }
  return true;
}

// Compare executable scripts to a fresh extraction of the npm-locked bytes,
// not to a locally mutable list of hashes. Repair beside an in-use launcher.
async function verifiedLauncher(base) {
  const parent = await privateDirectory(path.join(base, 'cli-launchers'));
  const lock = JSON.parse(
    await fs.readFile(new URL('./agent-runtime/package-lock.json', import.meta.url))
  );
  const pkg = lock.packages['node_modules/@bytedance/doubao-cli'];
  if (
    pkg.version !== cliBaseline ||
    pkg.resolved !==
      'https://registry.npmjs.org/@bytedance/doubao-cli/-/doubao-cli-' + cliBaseline + '.tgz'
  ) {
    throw updateFailure('package_invalid');
  }
  const stored = path.join(parent, cliBaseline + '.tgz');
  const stat = await optional(fs.lstat(stored));
  let bytes = stat?.isFile() && stat.size <= 1024 * 1024 ? await fs.readFile(stored) : null;
  if (!authentic(bytes, pkg)) {
    const response = await fetch(pkg.resolved, {
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok || !response.body) throw updateFailure('network');
    bytes = await readBytes(response, 1024 * 1024, false);
    if (!authentic(bytes, pkg)) throw updateFailure('package_invalid');
    await writeFile(stored, bytes);
  }
  const stage = await fs.mkdtemp(path.join(parent, '.launcher-'));
  try {
    const archive = path.join(stage, 'source.tgz');
    await fs.writeFile(archive, bytes, { flag: 'wx', mode: 0o600 });
    await exec(tar, ['-xf', archive, '-C', stage, 'package'], {
      windowsHide: true,
      timeout: 15000,
    });
    await fs.unlink(archive);
    for (const entry of await fs.readdir(parent, { withFileTypes: true })) {
      if (
        entry.isDirectory() &&
        (entry.name === cliBaseline || entry.name.startsWith(cliBaseline + '-'))
      ) {
        const candidate = path.join(parent, entry.name);
        if (await reuseLauncher(stage, candidate)) return path.join(candidate, 'package');
      }
    }
    const fixed = path.join(parent, cliBaseline);
    const directory = (await optional(fs.lstat(fixed)))
      ? fixed + '-' + path.basename(stage).slice(-6)
      : fixed;
    await fs.rename(stage, directory);
    return path.join(directory, 'package');
  } finally {
    await fs.rm(stage, { recursive: true, force: true });
  }
}

async function officialLauncher(base, node) {
  const dir = await verifiedLauncher(base);
  const load = (name) =>
    import(pathToFileURL(path.join(dir, 'scripts', name + '.cjs'))).then((mod) => mod.default);
  const [runtime, installer, updates] = await Promise.all(
    ['runtime', 'install', 'update'].map(load)
  );
  const config = await readRecord(path.join(dir, 'artifacts.json'));
  installer.validateConfig(config, cliBaseline);
  const root = runtime.appRoot();
  const artifact = config.platforms[runtime.platform];
  const binary = path.join(dir, 'scripts', 'run.cjs');
  return {
    binary,
    current: async () =>
      (await optional(fs.lstat(path.join(root, 'current'))))
        ? runtime.checkCurrent(root)
        : undefined,
    busy: () => updates.runtimeBusy(path.join(root, 'current', runtime.updaterName), root),
    async stage() {
      runtime.directory(root);
      const scratch = await fs.mkdtemp(path.join(root, '.vd-'));
      const cached = path.join(root, 'downloads', artifact.sha256.toLowerCase());
      try {
        const reused = await installer.verifyChecksum(cached, artifact.sha256).then(
          () => true,
          () => false
        );
        if (reused) return;
        // The official download helper uses synchronous curl and may print
        // private diagnostics. Keep it off the update heartbeat and Agent IPC.
        await exec(
          process.execPath,
          [
            '-e',
            'const [modulePath,root,temp,item]=process.argv.slice(1);require(modulePath).cachedArchive(root,temp,JSON.parse(item)).catch(()=>process.exitCode=1)',
            path.join(dir, 'scripts', 'install.cjs'),
            root,
            scratch,
            JSON.stringify(artifact),
          ],
          { cwd: dir, windowsHide: true, timeout: 650000 }
        );
        await installer.verifyChecksum(cached, artifact.sha256);
      } finally {
        await fs.rm(scratch, { recursive: true, force: true });
      }
    },
    async install(existing) {
      // An update job rechecks its source version and lock immediately before
      // native activation. Never inherit flags that ask other processes to exit.
      const env = { ...process.env, DOUBAO_CLI_NO_UPDATE_CHECK: '1' };
      for (const key of ['UPDATE_JOB', 'INSTALL_OPERATION', 'WAIT_FOR_RUNTIME', 'UPDATE_YES'])
        delete env['DOUBAO_CLI_' + key];
      let result;
      if (existing) {
        env.DOUBAO_CLI_INSTALL_OPERATION = 'update';
        env.DOUBAO_CLI_UPDATE_JOB = randomUUID();
        const job = updates.updateJob(root, env.DOUBAO_CLI_UPDATE_JOB);
        await privateDirectory(job.directory);
        result = job.installResult;
      }
      try {
        await exec(node, [path.join(dir, 'scripts', 'install.cjs')], {
          cwd: dir,
          env,
          windowsHide: true,
          timeout: 120000,
        });
      } finally {
        if (result) await fs.rm(result, { force: true });
      }
    },
  };
}

const meetsBaseline = (version) => isVersion(version) && !hasNewerRelease(version, cliBaseline);

async function currentVersion(runtime) {
  let version;
  try {
    version = await runtime.current();
  } catch {
    throw updateFailure('cli_unknown');
  }
  if (version !== undefined && !isVersion(version)) throw updateFailure('cli_unknown');
  return version;
}

async function runtimeBusy(runtime) {
  try {
    const busy = await runtime.busy();
    if (typeof busy === 'boolean') return busy;
  } catch { /* An unreadable lock is not safe to replace. */ }
  throw updateFailure('cli_unknown');
}

export async function waitForCli(runtime, { timeout = 10000, now = Date.now, sleep = delay } = {}) {
  const deadline = now() + timeout;
  for (;;) {
    const current = await currentVersion(runtime);
    if (meetsBaseline(current)) return false;
    if (!current || !(await runtimeBusy(runtime))) return true;
    const remaining = deadline - now();
    if (remaining <= 0) throw updateFailure('cli_busy');
    await sleep(Math.min(250, remaining));
  }
}

async function installIfNeeded(runtime, installed) {
  const latest = await currentVersion(runtime);
  // Another client can update the shared runtime while we wait for maintenance.
  if (meetsBaseline(latest)) return;
  if (installed && !latest) throw updateFailure('cli_unknown');
  try {
    await runtime.install(latest);
  } catch (error) {
    if (meetsBaseline(await currentVersion(runtime))) return;
    if (error.code === 'ELOCKED' || (latest && (await runtimeBusy(runtime))))
      throw updateFailure('cli_busy');
    throw error;
  }
}

export async function prepareCli(
  base,
  configured,
  {
    launcher = officialLauncher,
    version = versionOf,
    features = checkFeatures,
    connect = verifyCliConnection,
    clock,
    allowInstall = true,
    node = process.execPath,
  } = {}
) {
  // Old installation-local shims must not keep a retired connector alive.
  const managed =
    configured &&
    ['versions', 'cli-launchers'].some((folder) => {
      const relative = path.relative(path.join(base, folder), configured);
      return !path.isAbsolute(relative) && !relative.startsWith('..');
    });
  const existing = !managed && configured ? await version(configured) : undefined;
  let runtime;
  if (!meetsBaseline(existing)) {
    if (!allowInstall) throw updateFailure('doubao_upgrade');
    runtime = await launcher(base, node);
  }
  const binary = runtime?.binary || configured;
  const installed = runtime && (await currentVersion(runtime));
  const needsInstall = !!runtime && !meetsBaseline(installed);
  if (needsInstall) await runtime.stage();
  return {
    binary,
    needsInstall,
    async activate({ cwd, verify = true, beforeInstall = async () => {} }) {
      if (needsInstall && await waitForCli(runtime, clock)) {
        await beforeInstall();
        await installIfNeeded(runtime, installed);
      }
      requireCompatibleCli(await version(binary));
      // First setup must work before login. Probe the required commands offline at cutover.
      await features(binary);
      if (verify) {
        try {
          await connect(binary, cwd);
        } catch (error) {
          if (error.issue !== 'doubao_upgrade') throw error;
          // A shared older background may outlive the launcher. Never reinstall
          // an already sufficient CLI or force the other clients to exit.
          throw Object.assign(updateFailure('cli_busy'), { staleAcp: true });
        }
      }
    },
  };
}
