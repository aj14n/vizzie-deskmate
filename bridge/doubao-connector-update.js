import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { VERSION } from './doubao-version.js';
import { isUpdateIssue, publicUpdateFailure, updateFailure } from './doubao-update-issues.js';
import { xml } from '../scripts/doubao-service.js';
import { hasNewerRelease } from '../src/doubao-updates.js';

const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const stateFile = root => path.join(root, 'connector-update.json');
const active = new Set(['preparing', 'waiting', 'installing']);


const validRequest = id => typeof id === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id);
export function validRecovery(recovery) {
  return recovery && Object.keys(recovery).length === 2 && validRequest(recovery.attemptId) &&
    ['doubao_login','access_denied'].includes(recovery.issue);
}
const oldIssues = new Map([
  ['上次更新已中断，请重试。','interrupted'],
  ['连接器已卸载，更新已取消。','uninstalled'],
  ['更新未完成，已恢复之前的连接器，可以重试。','restored'],
  ['连接器需要修复，请使用更新助手。','repair'],
  ['正式版本已变化，请刷新连接设置后重试。','release_changed'],
  ['请先登录本机豆包工作，再重试更新。','doubao_login'],
  ['正式安装包尚未就绪，请稍后重试。','package_pending'],
  ['安装包校验失败，请重新下载正式版本。','package_invalid'],
  ['正式下载地址校验失败，请刷新后重试。','package_invalid'],
]);
const progressFile = (root, id) => path.join(root, 'connector-update-' + id + '.json');

function currentRequest(root) {
  try { return JSON.parse(fs.readFileSync(stateFile(root), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { phase: 'idle' }; throw error; }
}

export function readUpdate(root) {
  const request = currentRequest(root);
  if (!validRequest(request.id)) return request;
  try { return { ...request, ...JSON.parse(fs.readFileSync(progressFile(root, request.id), 'utf8')) }; }
  catch (error) { if (error.code === 'ENOENT') return request; throw error; }
}

function writeState(file, state) {
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify({ ...state, updatedAt: Date.now() }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
  } finally { fs.rmSync(temp, { force: true }); }
}

export function recordUpdate(root, id, changes) {
  const state = readUpdate(root);
  if (!validRequest(id) || state.id !== id) throw Error('本次更新已被替代。');
  // Only the bridge replaces the active request pointer. A late worker can
  // write to its own receipt without overwriting a newer worker's progress.
  writeState(progressFile(root, id), { ...state, ...changes });
}

function interrupted(state) {
  return active.has(state.phase) && Date.now() - state.updatedAt >= 90000;
}

export function updateJobName(root) {
  return 'com.vizzie.deskmate.update.' + createHash('sha256').update(root).digest('hex').slice(0, 18);
}

// Both schedulers start the updater outside the connection service's process tree.
// The definition is private to this installation and has no login or restart trigger.
export function launchUpdateJob(root, program, args) {
  const name = updateJobName(root);
  const run = (cmd, argv) => {
    try { execFileSync(cmd, argv, { stdio:['ignore','ignore','pipe'], windowsHide:true, timeout:15000 }); }
    catch (error) {
      // Win32 ERROR_ACCESS_DISABLED_BY_POLICY, or its HRESULT, identifies a
      // managed restriction. Generic access denied also occurs on broken installs.
      if (process.platform === 'win32' && (error.status === 1260 || (error.status >>> 0) === 0x800704ec ||
          /^\s*(?:(?:HRESULT|ERROR(?: CODE)?|错误(?:代码)?)\s*[:：=]?\s*)?0x800704ec[.)]?\s*$/im.test(String(error.stderr || '')))) throw updateFailure('policy_blocked');
      throw publicUpdateFailure(error);
    }
  };
  if (process.platform === 'darwin') {
    const domain = 'gui/' + process.getuid(), target = domain + '/' + name;
    const plist = path.join(root, 'connector-update.plist');
    const items = [program, ...args].map(arg => '<string>' + xml(arg) + '</string>').join('');
    fs.writeFileSync(plist, '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>Label</key><string>' +
      name + '</string><key>ProgramArguments</key><array>' + items +
      '</array><key>RunAtLoad</key><true/><key>Umask</key><integer>63</integer></dict></plist>', { mode: 0o600 });
    if (spawnSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }).status === 0) run('/bin/launchctl', ['bootout', target]);
    run('/bin/launchctl', ['bootstrap', domain, plist]);
    return;
  }
  if (process.platform === 'win32') {
    // Windows paths cannot contain double quotes. Our paths refer to files or normalized directories.
    const argumentsText = args.map(arg => '"' + arg.replace(/(\\+)$/, '$1$1') + '"').join(' ');
    const file = path.join(root, 'connector-update.xml');
    const task = '<?xml version="1.0" encoding="UTF-16"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">' +
      '<Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>' +
      '<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>' +
      '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit></Settings>' +
      '<Actions Context="Author"><Exec><Command>' + xml(program) + '</Command><Arguments>' + xml(argumentsText) + '</Arguments></Exec></Actions></Task>';
    fs.writeFileSync(file, '\ufeff' + task, { encoding: 'utf16le', mode: 0o600 });
    run('schtasks.exe', ['/Create', '/TN', name, '/XML', file, '/F']);
    run('schtasks.exe', ['/Run', '/TN', name]);
    return;
  }
  throw Error('此系统不支持本机更新。');
}

export function connectorUpdater({ root, release = packageRoot, current = VERSION, launch = launchUpdateJob, ready = () => false }) {
  const directory = fs.realpathSync(release), base = path.dirname(path.dirname(directory));
  const installedRecord = () => JSON.parse(fs.readFileSync(path.join(base, 'installation.json'), 'utf8'));
  function committed(version) {
    if (!ready() || version !== current || fs.existsSync(path.join(base, 'pending-activation.json'))) return false;
    try {
      const installed = installedRecord();
      return installed.version === current && fs.realpathSync(installed.release) === directory &&
        fs.realpathSync(installed.data) === fs.realpathSync(root);
    } catch { return false; }
  }
  function status() {
    const state = readUpdate(root);
    const {phase, version, id} = state;
    const receipt = {...(version ? {version} : {}), ...(validRequest(id) ? {attemptId:id} : {})};
    const stale = interrupted(state);
    if (phase !== 'failed' && !stale) return {phase,...receipt};
    if (committed(version)) return {phase:'done',...receipt};
    const issue = stale ? 'interrupted' : isUpdateIssue(state.issue) ? state.issue : oldIssues.get(state.error) || 'local_problem';
    const {userMessage,missingBytes} = updateFailure(issue,state.missingBytes);
    const prev = state.previousFailure;
    const failureCount = prev?.issue === issue && Number.isSafeInteger(prev.count) && prev.count > 0
      ? Math.min(prev.count+1,Number.MAX_SAFE_INTEGER) : 1;
    return {phase:'failed',...receipt,issue,error:userMessage,failureCount,...(missingBytes ? {missingBytes} : {})};
  }
  const preference = path.join(root, 'connector-preferences.json');
  function autoUpdate() {
    try { return JSON.parse(fs.readFileSync(preference, 'utf8')).autoUpdate === true; }
    catch { return false; }
  }
  function setAutoUpdate(enabled) {
    if (typeof enabled !== 'boolean') throw Error('自动更新设置无效。');
    writeState(preference, { autoUpdate: enabled });
  }
  function start(version, busy = false, recovery, automatic = false) {
    const previous = status();
    if (automatic && (!autoUpdate() || busy || !ready() || recovery ||
        (previous.phase === 'failed' && previous.version === version))) return previous;
    if (recovery && (!validRecovery(recovery) || previous.phase !== 'failed' || previous.version !== version ||
        previous.attemptId !== recovery.attemptId || previous.issue !== recovery.issue)) return previous;
    if (active.has(previous.phase)) {
      if (previous.version !== version) throw Error('已有更新正在进行。');
      return previous;
    }
    if (version === current && previous.version === current && previous.phase === 'done') return previous;
    if (!hasNewerRelease(current, version)) throw updateFailure('release_changed');
    try {
      const installed = installedRecord();
      if (fs.realpathSync(installed.release) !== directory || fs.realpathSync(installed.data) !== fs.realpathSync(root)) throw Error();
    } catch { throw updateFailure('repair'); }
    const id = randomUUID();
    const old = currentRequest(root);
    const previousFailure = previous.phase === 'failed' && previous.version === version
      ? {issue:previous.issue,count:previous.failureCount} : null;
    writeState(stateFile(root), { id, version, phase: busy ? 'waiting' : 'preparing',
      ...(previousFailure ? {previousFailure} : {}), ...(recovery ? {recovery} : {}) });
    if (validRequest(old.id)) fs.rmSync(progressFile(root, old.id), {force:true});
    try { launch(root, process.execPath, [path.join(directory, 'scripts', 'run-connector-update.mjs'), base, root, id]); }
    catch (error) { recordUpdate(root, id, {phase:'failed',issue:publicUpdateFailure(error).issue}); }
    return status();
  }
  return { status, start, autoUpdate, setAutoUpdate };
}
