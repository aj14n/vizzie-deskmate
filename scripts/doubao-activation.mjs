import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

// An absent marker is valid on first install. A permission or disk error is not.
async function optional(read) {
  try { return await read; }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const activationJournal = 'pending-activation.json';
const managedFiles = new Set(['figma/code.js','figma/index.html','figma/manifest.json','current','installation.json','pending-installation.json']);
const stableVersion = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;

export function validateTarget(installed, target) {
  if (!installed || !stableVersion.test(installed) || !stableVersion.test(target)) {
    throw Error('无法确认当前连接器版本，请使用连接器安装入口。');
  }
  const from = installed.split('.').map(Number), to = target.split('.').map(Number);
  const different = from.findIndex((part, index) => part !== to[index]);
  if (different >= 0 && from[different] > to[different]) throw Error('本机已是更新版本，请刷新连接设置。');
}

function uninstalled() {
  return Object.assign(Error('连接器已卸载，本次更新已取消。'),{updateError:'uninstalled'});
}

async function samePath(a,b) {
  if (typeof a !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  if (!path.relative(a,b)) return true;
  const [source,target] = await Promise.all([optional(fs.realpath(a)),optional(fs.realpath(b))]);
  return source !== null && target !== null && !path.relative(source,target);
}

export async function ownsService(release, registered) {
  return registered?.label === release.label && registered.port === release.port &&
    await samePath(registered.root,release.data) &&
    await samePath(registered.entry,path.join(release.release,'bridge','doubao-server.js'));
}

async function restoreRuntime(data, original) {
  const file = path.join(data, 'python', 'current.json');
  const current = await optional(fs.readFile(file));
  if (original !== null) {
    const bytes = Buffer.from(original,'base64');
    if (current?.equals(bytes)) return;
    const replacement = file + '.' + randomUUID() + '.next';
    await fs.writeFile(replacement, bytes, {mode:0o600});
    await fs.rename(replacement, file);
  } else if (current) await fs.unlink(file);
}

async function restoreFiles(base, staging, entries) {
  // Recover even if the installer exited between either of the two renames.
  for (let i = entries.length - 1; i >= 0; i--) {
    const {name, existed} = entries[i];
    if (!managedFiles.has(name)) throw Error('升级恢复记录含有未知文件。');
    const target = path.join(base,name);
    const backup = path.join(staging,'old-' + i);
    const old = await optional(fs.lstat(backup));
    if (old) {
      if (!old.isFile()) await optional(fs.unlink(target));
      await fs.rename(backup,target);
    } else if (!existed) {
      await optional(fs.unlink(target));
    }
  }
}

async function startPrevious(previous, guard, waiting, service) {
  await service('install', {root:previous.data, port:previous.port, label:previous.label, binary:previous.binary,
    releaseDirectory:previous.release, expectedVersion:previous.version, maintenanceGuard:guard, onWaiting:waiting});
}

// Recovery runs before choosing the installed release or preparing another
// candidate. The OS mutation lock protects it from a still-running installer.
export async function recoverPendingActivation(base, {service,withServiceLock}, {automatic=false,onWaiting}={}) {
  const file = path.join(base,activationJournal);
  const read = async () => JSON.parse(await optional(fs.readFile(file,'utf8')));
  const pending = await read();
  if (!pending) return;
  const previous = pending.previous;
  if (!previous || !/^\.activation-[A-Za-z0-9]{6}$/.test(pending.directory)) throw Error('连接器升级恢复记录无效。');
  await withServiceLock(previous.port, async guard => {
    const active = await read();
    if (!active) return;
    if (JSON.stringify(active) !== JSON.stringify(pending)) throw Error('另一项更新正在恢复，请稍后重试。');
    const staging = path.join(base,pending.directory);
    const info = await fs.lstat(staging);
    if (!info.isDirectory() || !active.entries.every(entry => managedFiles.has(entry.name))) throw Error('连接器升级恢复目录无效。');
    const opts = {root:previous.data,port:previous.port,label:previous.label,binary:previous.binary,maintenanceGuard:guard,onWaiting};
    const installed = JSON.parse(await optional(fs.readFile(path.join(base,'installation.json'),'utf8')));
    const registered = JSON.parse(await optional(fs.readFile(path.join(previous.data,'service-installation.json'),'utf8')));
    if (automatic && !registered) throw uninstalled();
    if (registered && !await ownsService(previous,registered) && !await ownsService(active.next,registered)) {
      throw Error('连接器服务已属于另一份安装，本次更新已取消。');
    }
    const stageComplete = (await fs.readdir(staging)).every(name => /^old-\d+$/.test(name));
    if (stageComplete && installed?.release === active.next.release && installed.version === active.next.version &&
        registered?.entry === path.join(installed.release,'bridge','doubao-server.js')) {
      const {health} = await service('status',opts);
      if (health?.product === 'vizzie-deskmate' && health.connected && health.version === installed.version) {
        await fs.unlink(file);
        await fs.rm(staging,{recursive:true,force:true}).catch(() => {});
        return;
      }
    }
    await service(active.keepUninstalled === true ? 'uninstall' : 'stop',opts);
    try {
      await restoreFiles(base, staging, active.entries);
      await restoreRuntime(previous.data, active.runtime);
      if (active.keepUninstalled !== true) await startPrevious(previous, guard, onWaiting, service);
      await fs.unlink(file);
      await fs.rm(staging,{recursive:true,force:true}).catch(() => {});
    } catch (error) {
      throw Object.assign(Error('未能恢复上一次安装，请使用更新助手修复。',{cause:error}),{updateError:'repair'});
    }
  });
}

export async function activateInstallation({
  base, previous, next, repair, waitForTasks, keepUninstalled, maintenanceGuard, prepareRuntime, activateCli, confirmRelease, onPhase,
}, service) {
  const marker = path.join(base, 'installation.json');
  const recorded = JSON.parse(await optional(fs.readFile(marker, 'utf8')));
  if (JSON.stringify(recorded) !== JSON.stringify(previous)) {
    throw Error('另一项安装已经更改当前版本，请重新检查更新。');
  }
  if (waitForTasks) {
    validateTarget(recorded?.version, next.version);
    if (recorded.data !== next.data || recorded.port !== next.port || recorded.label !== next.label)
      throw Error('连接器的安装位置已变化，请重新检查更新。');
    const registered = JSON.parse(await optional(fs.readFile(path.join(recorded.data,'service-installation.json'),'utf8')));
    if (!registered) throw uninstalled();
    if (!await ownsService(recorded,registered)) throw Error('连接器服务已属于另一份安装，本次更新已取消。');
  }
  const journal = path.join(base, activationJournal);
  if (await optional(fs.lstat(journal))) throw Error('另一次升级需要恢复，请重试。');
  const current = path.join(base, 'current');
  const link = await optional(fs.lstat(current));
  if (link && !link.isSymbolicLink()) throw Error('current 路径不是本安装器的链接，已保留该目录。');
  const oldDestination = link && await fs.readlink(current);
  const figma = path.join(base, 'figma');
  const pending = path.join(base, 'pending-installation.json');
  const runtimeMarker = path.join(next.data, 'python', 'current.json');
  const oldRuntime = (await optional(fs.readFile(runtimeMarker)))?.toString('base64') ?? null;
  const opts = {root:next.data, binary:next.binary, port:next.port, label:next.label, maintenanceGuard};
  const state = waitForTasks ? onPhase : undefined;
  const waiting = waitForTasks ? () => state?.('waiting') : undefined;
  const staging = await fs.mkdtemp(path.join(base, '.activation-'));
  const changes = [], entries = [];
  let preparedRuntime;
  let switching = false, installing = false;
  let restoreFailed = false;
  try {
    await fs.mkdir(figma, {recursive:true, mode:0o700});
    for (const name of ['code.js', 'index.html', 'manifest.json']) {
      const target = path.join(figma, name);
      const content = await fs.readFile(path.join(next.release, 'public-doubao', name));
      const before = await optional(fs.readFile(target));
      if (before?.equals(content)) continue;
      const staged = path.join(staging, name);
      await fs.writeFile(staged, content, {mode:0o600});
      changes.push({target, staged});
    }
    if (oldDestination !== next.release) {
      const staged = path.join(staging, 'current');
      await fs.symlink(next.release, staged, process.platform === 'win32' ? 'junction' : 'dir');
      changes.push({target:current, staged});
    }
    if (JSON.stringify(recorded) !== JSON.stringify(next)) {
      const staged = path.join(staging, 'installation.json');
      await fs.writeFile(staged, JSON.stringify(next,null,2), {mode:0o600});
      changes.push({target:marker, staged});
    }
    if (await optional(fs.lstat(pending))) changes.push({target:pending});
    preparedRuntime = await prepareRuntime();
    for (const change of changes) {
      entries.push({name:path.relative(base,change.target).split(path.sep).join('/'),existed:!!await optional(fs.lstat(change.target))});
    }
    const switchingStarted = async () => {
      await confirmRelease?.();
      if (previous) {
        const prepared = path.join(staging,'journal.json');
        await fs.writeFile(prepared,JSON.stringify({directory:path.basename(staging),previous,next,entries,runtime:oldRuntime,keepUninstalled}),{flag:'wx',mode:0o600});
        await fs.rename(prepared,journal);
      }
      switching = true;
      state?.('installing');
    };
    // Take the lease only once slow preparation has finished. A running turn wins
    // the race with the lease and the service stays online until that turn ends.
    if (changes.length || repair || activateCli || preparedRuntime?.activate) {
      await service('stop', {...opts, onWaiting:waiting, onSwitch:switchingStarted});
      await activateCli?.();
      await preparedRuntime?.activate?.();
      for (const [index, change] of changes.entries()) {
        const backup = path.join(staging, 'old-' + index);
        if (entries[index].existed) {
          const info = await fs.lstat(change.target);
          if (change.staged && info.isFile()) {
            // Keep the old file readable until the new one replaces it. Helpers
            // can always locate the installation even if this process exits.
            const copy = backup + '.next';
            await fs.copyFile(change.target,copy);
            await fs.rename(copy,backup);
          } else await fs.rename(change.target, backup);
        }
        if (change.staged) await fs.rename(change.staged, change.target);
      }
    }
    installing = true;
    const result = await service('install', {
      ...opts, releaseDirectory:next.release, expectedVersion:next.version, onWaiting:waiting,
      onSwitch: switching ? undefined : switchingStarted,
    });
    if (switching && previous) await fs.unlink(journal);
    await cleanupLegacyTeamFiles(next.data);
    return result;
  } catch (error) {
    try {
      // A first install can register an auto-restarting service before health checks fail.
      // Remove that registration before rolling back its entry point.
      if (switching && (previous ? keepUninstalled : installing)) await service('uninstall', opts);
      if (switching) await restoreFiles(base, staging, entries);
      if (switching) await restoreRuntime(next.data, oldRuntime);
      if (switching && previous) {
        if (!keepUninstalled) await startPrevious(previous, maintenanceGuard, waiting, service);
        await fs.unlink(journal);
      }
      await preparedRuntime?.discard?.();
    } catch (restoreError) {
      restoreFailed = true;
      throw Object.assign(new AggregateError([error,restoreError], '连接器更新失败，自动恢复未完成。请使用连接器安装入口修复。'), {updateError:'repair'});
    }
    if (switching && previous && !keepUninstalled) throw Object.assign(Error('更新失败，已恢复原版本，可以重试。', {cause:error}), {updateError:'restored'});
    throw error;
  } finally {
    if (!restoreFailed) await fs.rm(staging, {recursive:true, force:true}).catch(() => {});
  }
}

async function cleanupLegacyTeamFiles(dataRoot) {
  if (!dataRoot) return;
  const legacyPackageDir = path.join(dataRoot, 'team-package');
  const legacyPrefix = legacyPackageDir + path.sep;
  try {
    const doubaoSkillsDir = path.join(os.homedir(), 'Doubao', 'skills');
    for (const entry of await fs.readdir(doubaoSkillsDir, { withFileTypes: true })) {
      if (!entry.isSymbolicLink()) continue;
      const linkPath = path.join(doubaoSkillsDir, entry.name);
      try {
        const target = path.resolve(doubaoSkillsDir, await fs.readlink(linkPath));
        if (target === legacyPackageDir || target.startsWith(legacyPrefix)) {
          await fs.unlink(linkPath);
        }
      } catch { /* Best-effort cleanup of stale legacy symlinks. */ }
    }
  } catch { /* Directory may not exist. */ }
  for (const name of ['native-skills.json', 'team-provider.json', 'team-providers', 'team-package']) {
    try { await fs.rm(path.join(dataRoot, name), { recursive: true, force: true }); }
    catch { /* Best-effort cleanup of legacy VD team files. */ }
  }
}
