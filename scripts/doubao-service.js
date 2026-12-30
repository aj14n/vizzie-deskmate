import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { updateFailure } from '../bridge/doubao-update-issues.js';
import {
  defaultLabel,
  optional,
  readRecord,
  samePath,
  sha256,
  writeFile,
  writeRecord,
} from './doubao-files.mjs';

const xml = (s) =>
  String(s)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
const ps = (s) => "'" + String(s).replaceAll("'", "''") + "'";
const guards = new WeakSet();
const windows = process.platform === 'win32';
const launcher = windows ? 'start-connector.ps1' : 'start-connector.sh';

// Task Scheduler ends the PowerShell action, but can leave its Node child
// listening. Only the managed launcher starts the bridge in the data folder.
export function watchWindowsLauncher(onExit) {
  const data = process.env.VIZZIE_DOUBAO_DATA;
  if (!windows || !data || path.relative(process.cwd(), data) || !process.env.VIZZIE_DOUBAO_PORT) return;
  const parent = process.ppid;
  const timer = setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch (error) {
      if (error.code !== 'ESRCH') return;
      clearInterval(timer);
      onExit();
    }
  }, 500);
  timer.unref();
}

export async function withServiceLock(port, work) {
  const lockPort = port === 65535 ? 65534 : port + 1;
  const guard = { port, lockPort };
  const lock = http.createServer(
    { requestTimeout: 5000, headersTimeout: 5000 },
    async (req, res) => {
      if (!['127.0.0.1:' + lockPort, 'localhost:' + lockPort].includes(req.headers.host))
        return res.writeHead(403).end();
      res.setHeader('Cache-Control', 'no-store');
      try {
        if (
          guard.trial &&
          !req.headers.origin &&
          req.method === 'GET' &&
          req.url === '/trial/' + guard.trial.key
        ) {
          const { proof } = guard.trial;
          delete guard.trial;
          return res.end(proof);
        }
        if (guard.migration && ['/migration/status', '/migration/stop'].includes(req.url))
          return await guard.migration(req, res);
        res.writeHead(404).end();
      } catch {
        res.writeHead(409).end();
      }
    }
  );
  lock.listen({ host: '127.0.0.1', port: lockPort, exclusive: true });
  await once(lock, 'listening').catch(() => {
    throw Error('已有维护操作或本机端口被占用，未改变服务。');
  });
  guards.add(guard);
  try {
    return await work(guard);
  } finally {
    guards.delete(guard);
    await new Promise((resolve) => {
      lock.close(resolve);
      lock.closeAllConnections();
    });
  }
}

// Registration is per-user in both cases. Only the resident service is
// launched on login or restarted by the OS. A switch job runs exactly once.
export function macPlist({ label, entry, root, environmentPath, command }) {
  const args = (command || ['/bin/bash', entry]).map(arg => `<string>${xml(arg)}</string>`);
  const options = command ? '' : `<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(environmentPath)}</string></dict>
`;
  const restart = command ? '' : '<key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>2</integer>';
  const logs = command ? '' : `
<key>StandardOutPath</key><string>${xml(path.join(root, 'service.log'))}</string><key>StandardErrorPath</key><string>${xml(path.join(root, 'service-error.log'))}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array>${args.join('')}</array>
${options}<key>RunAtLoad</key><true/>${restart}<key>Umask</key><integer>63</integer>${logs}</dict></plist>\n`;
}

const windowsArguments = (entry) => `-NoProfile -NonInteractive -WindowStyle Hidden -File "${entry}"`;

export function windowsTask({ entry, root, command, userSid }) {
  const user = userSid ? '<UserId>' + xml(userSid) + '</UserId>' : '';
  // Windows paths cannot contain quotes. Double trailing slashes before the closing quote.
  const args = command
    ? command.slice(1).map(arg => '"' + arg.replace(/(\\+)$/, '$1$1') + '"').join(' ')
    : windowsArguments(entry);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Vizzie Deskmate</Description></RegistrationInfo>
  ${command ? '' : '<Triggers><LogonTrigger><Enabled>true</Enabled>' + user + '</LogonTrigger></Triggers>'}
  <Principals><Principal id="Author">${user}<LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    ${command ? '' : '<RestartOnFailure><Interval>PT1M</Interval><Count>10</Count></RestartOnFailure>'}
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>${xml(command ? command[0] : 'powershell.exe')}</Command>
    <Arguments>${xml(args)}</Arguments>
    ${command ? '' : `<WorkingDirectory>${xml(root)}</WorkingDirectory>`}
  </Exec></Actions>
</Task>`;
}

export async function health(port) {
  try {
    const r = await fetch('http://127.0.0.1:' + port + '/health', {
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

export async function portOpen(port) {
  const socket = net.connect({ host: '127.0.0.1', port });
  try {
    await once(socket, 'connect', { signal: AbortSignal.timeout(1500) });
    return true;
  } catch (error) {
    if (error.code === 'ECONNREFUSED') return false;
    throw error;
  } finally {
    socket.destroy();
  }
}

export async function pairedRequest(record, route, body, timeout = 3000) {
  const token = (await fs.readFile(path.join(record.data, 'pairing-token'), 'utf8')).trim();
  if (!/^[0-9a-f]{64}$/.test(token)) throw updateFailure('authorization');
  const response = await fetch('http://127.0.0.1:' + record.port + route, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(body && { body: JSON.stringify(body) }),
  });
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 409 && result.code === 'active_tasks')
      throw updateFailure('active_tasks');
    throw updateFailure(response.status === 401 ? 'authorization' : 'local_problem');
  }
  return result;
}

export function validRecord(record) {
  return (
    !!record &&
    /^com\.vizzie\.deskmate\.doubao(?:\.[a-z0-9-]+)?$/.test(record.label) &&
    [record.data, record.binary, record.release].every(
      (file) => typeof file === 'string' && path.isAbsolute(file)
    ) &&
    Number.isInteger(record.port) &&
    record.port >= 1024 &&
    record.port <= 65535
  );
}

// A legacy switch can stop with either version registered. Never mix the
// identity of one installation with the executable of another.
export async function readRegistration(base, record, previous) {
  if (!validRecord(record)) throw updateFailure('repair');
  const marker = path.join(record.data, 'service-installation.json');
  const registration = await readRecord(marker);
  if (!registration) return { marker, registration };
  const { label, port, root, entry } = registration;
  for (const owner of validRecord(previous) ? [record, previous] : [record]) {
    if (label !== owner.label || port !== owner.port || !(await samePath(root, owner.data))) continue;
    if (
      (await samePath(entry, path.join(base, launcher))) ||
      (!owner.managed && (await samePath(entry, path.join(owner.release, 'bridge', 'doubao-server.js'))))
    )
      return { marker, registration, owner };
  }
  throw updateFailure('repair');
}

export async function inspectInstallation(base, record, { automatic, previous } = {}) {
  const { registration, owner = previous || record } = await readRegistration(base, record, previous);
  if (automatic && !registration) throw updateFailure('uninstalled');
  const running = await health(owner.port);
  if (running) {
    if (!registration || running.product !== 'vizzie-deskmate' || running.version !== owner.version)
      throw updateFailure('repair');
    await pairedRequest(owner, '/connector-update');
  } else if (await portOpen(owner.port)) throw updateFailure('repair');
  return { registration, running, owner };
}

export async function acquireMaintenance(
  record,
  { update = false, probe = false, stopAllowed, onWaiting } = {}
) {
  const owner = randomUUID();
  let notified = false;
  for (;;) {
    let reply;
    try {
      reply = await pairedRequest(record, '/maintenance', { owner, update, probe });
    } catch (error) {
      if (error.cause?.code === 'ECONNREFUSED') throw updateFailure(update ? 'interrupted' : 'repair');
      if (!stopAllowed || error.issue !== 'active_tasks') throw error;
      if (!notified) {
        onWaiting?.(error);
        notified = true;
      }
      if (await stopAllowed()) {
        // A lost cancellation receipt cannot grant permission over a later turn.
        let final;
        const release = async () => final?.();
        release.check = async () => {
          if (!(await stopAllowed())) final = await acquireMaintenance(record, { update });
        };
        return release;
      }
      await delay(500);
      continue;
    }
    if (probe && reply.eligible === true && reply.idleChecked === true) return;
    if (reply.maintenance !== true || !reply.instanceId) throw updateFailure('repair');
    const release = () =>
      pairedRequest(
        record,
        '/maintenance',
        { active: false, owner, instanceId: reply.instanceId },
        1000
      ).catch(() => {});
    if (probe || (update && !reply.idleChecked)) {
      await release();
      throw updateFailure('repair');
    }
    release.check = async () => {
      const state = await pairedRequest(record, '/maintenance', { owner, update });
      if (
        state.maintenance !== true ||
        state.instanceId !== reply.instanceId ||
        (update && !state.idleChecked)
      ) {
        throw updateFailure('repair');
      }
    };
    return release;
  }
}

// The OS job and the local listener can stop at different times.
async function waitStopped(port, jobRunning, attempts = 40) {
  for (let i = 0; i < attempts && jobRunning(); i++) await delay(125);
  if (jobRunning()) throw updateFailure('repair');
  for (let i = 0; i < 40; i++) {
    if (!(await portOpen(port))) return;
    await delay(125);
  }
  throw updateFailure('repair');
}

async function waitLocal(record, previousId, timeout = 8000, trial = false) {
  const deadline = Date.now() + timeout;
  do {
    const state = await health(record.port);
    if (state && (!previousId || state.instanceId !== previousId)) {
      if (state.product !== 'vizzie-deskmate' || state.version !== record.version)
        throw updateFailure('repair');
      if (state.localReady === true || (!record.managed && (state.connected || state.starting))) {
        const receipt = await pairedRequest(record, '/connector-update');
        // A crashed same-version repair can fall back to the committed Node.
        // It must not pass as a successful boot of the trial combination.
        if (trial && receipt.trial !== sha256(record.activationId)) throw updateFailure('repair');
        return state;
      }
    }
    await delay(100);
  } while (Date.now() < deadline);
  throw updateFailure('repair');
}

const run = (file, args) => execFileSync(file, args, {
  encoding: 'utf8',
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
  timeout: 15000,
});

const launch = (...args) => run('/bin/launchctl', args);
const scheduler = (...args) => run('schtasks.exe', args);

// Keep the installer outside the service's process tree during cutover.
export function launchJob(root, label, command) {
  if (windows) {
    const file = path.join(root, 'connector-update.xml');
    writeFileSync(file, '\ufeff' + windowsTask({ command }), { encoding: 'utf16le', mode: 0o600 });
    scheduler('/Create', '/TN', label, '/XML', file, '/F');
    scheduler('/Run', '/TN', label);
    return;
  }
  if (process.platform !== 'darwin') throw Error('此系统不支持本机更新。');
  const domain = 'gui/' + process.getuid();
  const target = domain + '/' + label;
  const file = path.join(root, 'connector-update.plist');
  writeFileSync(file, macPlist({ label, command }), { mode: 0o600 });
  if (spawnSync('/bin/launchctl', ['print', target], { stdio: 'ignore' }).status === 0)
    launch('bootout', target);
  launch('bootstrap', domain, file);
}

async function macService(action, cfg, registration, register) {
  const domain = 'gui/' + process.getuid(),
    target = domain + '/' + cfg.label;
  const plist = path.join(os.homedir(), 'Library', 'LaunchAgents', cfg.label + '.plist');
  const job = () => {
    try {
      return launch('print', target);
    } catch (error) {
      if (!error.status) throw updateFailure('repair');
      return null;
    }
  };
  const loaded = job();
  const existing = await optional(fs.readFile(plist, 'utf8'));
  if (loaded !== null) {
    const actual = loaded.match(/^\s*path = (.*)$/m)?.[1];
    if (!registration || !(await samePath(actual, plist))) throw updateFailure('repair');
  }
  if (
    existing &&
    (!existing.includes('<key>Label</key><string>' + xml(cfg.label) + '</string>') ||
      ![registration?.entry, cfg.entry].some(
        (file) => file && existing.includes('<string>' + xml(file) + '</string>')
      ))
  ) {
    throw updateFailure('repair');
  }
  if (action !== 'stop' && action !== 'uninstall') {
    const disabled = launch('print-disabled', domain)
      .split('\n')
      .some((line) => line.includes('"' + cfg.label + '"') && /=>\s*(?:disabled|true)/.test(line));
    if (disabled) throw updateFailure('service_disabled');
  }
  if (action === 'restart' && loaded !== null && existing === macPlist(cfg)) {
    launch('kickstart', '-k', target);
    return;
  }
  if (loaded !== null) launch('bootout', target);
  await waitStopped(cfg.port, () => loaded !== null && job() !== null);
  if (action === 'stop') return;
  if (action === 'uninstall') return fs.rm(plist, { force: true });
  await fs.mkdir(path.dirname(plist), { recursive: true });
  await writeFile(plist, macPlist(cfg));
  run('/usr/bin/plutil', ['-lint', plist]);
  await register();
  launch('bootstrap', domain, plist);
}

export function ownsWindowsTask(action, cfg, registration) {
  if (!registration || action.WorkingDirectory !== cfg.root) return false;
  if (
    action.Execute === 'powershell.exe' &&
    action.Arguments === windowsArguments(cfg.entry)
  )
    return true;
  const bootstrap = path.win32.join(cfg.root, 'start-bridge.cjs');
  return (
    !!registration.node &&
    action.Execute === registration.node &&
    action.Arguments === '--require "' + bootstrap + '" "' + registration.entry + '"'
  );
}

async function windowsService(action, cfg, registration, register, onStep) {
  onStep?.('task_query');
  const name = 'VizzieDeskmateDoubao' + cfg.label.slice(defaultLabel.length);
  const task = () => {
    const text = run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); ' +
        // SilentlyContinue still exits PowerShell 5.1 with code 1 for a missing task.
        "try { $t=Get-ScheduledTask -TaskPath '\\' -TaskName " +
        ps(name) +
        ' -ErrorAction Stop } catch { ' +
        "if ($_.FullyQualifiedErrorId -eq 'CmdletizationQuery_NotFound,Get-ScheduledTask') { exit 0 }; throw }; " +
        '@{state=[string]$t.State;actions=@($t.Actions | Select-Object Execute,Arguments,WorkingDirectory)} | ConvertTo-Json -Depth 3 -Compress',
    ]).trim();
    return text ? JSON.parse(text) : {};
  };
  const { state, actions } = task();
  if (state && (actions?.length !== 1 || !ownsWindowsTask(actions[0], cfg, registration)))
    throw updateFailure('repair');
  if (state === 'Disabled' && !['stop', 'uninstall'].includes(action))
    throw updateFailure('service_disabled');
  onStep?.('task_stop');
  if (state === 'Running') scheduler('/End', '/TN', name);
  await waitStopped(cfg.port, () => state === 'Running' && task().state === 'Running', 20);
  if (action === 'stop') return;
  if (action === 'uninstall') {
    if (state) scheduler('/Delete', '/TN', name, '/F');
    return;
  }
  if (!state || action !== 'restart') {
    onStep?.('task_register');
    const file = path.join(cfg.root, 'scheduled-task.xml');
    const userSid = run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    ]).trim();
    if (!/^S-1-(?:\d+-)+\d+$/.test(userSid)) throw updateFailure('repair');
    await writeFile(file, '\ufeff' + windowsTask({ ...cfg, userSid }), { encoding: 'utf16le' });
    scheduler('/Create', '/TN', name, '/XML', file, ...(state ? ['/F'] : []));
    await register();
  }
  onStep?.('task_start');
  scheduler('/Run', '/TN', name);
}

// Registration points to a fixed OS-native entry, independent of the candidate
// Node. Ordinary switches restart the existing job instead of registering it.
export async function service(action, { base, record, guard, previous, timeout }) {
  // Cleanup must not obscure the step that failed during the trial.
  const onStep = ['restore', 'uninstall'].includes(action) ? undefined : guard?.onStep;
  onStep?.('activation');
  if (
    !guards.has(guard) ||
    guard.port !== record?.port ||
    !path.isAbsolute(base) ||
    !['darwin', 'win32'].includes(process.platform)
  )
    throw updateFailure('repair');
  const { marker, registration } = await readRegistration(base, record, previous);
  const { data: root, port, label } = record;
  const current = await health(port);
  if (current && (!registration || current.product !== 'vizzie-deskmate'))
    throw updateFailure('repair');
  const entry = path.join(base, launcher);
  const environmentPath = registration?.environmentPath || process.env.PATH || '/usr/bin:/bin';
  const cfg = { root, port, label, entry, environmentPath };
  const operate = windows ? windowsService : macService;
  if (action === 'stop' || action === 'uninstall') {
    await operate(action, cfg, registration, undefined, onStep);
    if (action === 'uninstall') await fs.rm(marker, { force: true });
    return;
  }
  const script = await fs.readFile(new URL('./setup/' + launcher, import.meta.url));
  cfg.entrySha256 = sha256(script);
  const status = await optional(fs.lstat(entry));
  if (status && !status.isFile()) throw updateFailure('repair');
  const ownsEntry = registration && (await samePath(registration.entry, entry));
  const existing = status && sha256(await fs.readFile(entry));
  if (!ownsEntry && existing && existing !== cfg.entrySha256) throw updateFailure('repair');
  const unchanged = ownsEntry && existing === (registration.entrySha256 || cfg.entrySha256);
  if (!unchanged || action === 'repair') await writeFile(entry, script, { mode: 0o700 });
  const trialFile = path.join(base, 'trial.json');
  if (action === 'trial') {
    guard.trial = { key: record.activationId, proof: randomUUID() };
    await writeRecord(trialFile, { ...record, ...guard.trial, lockPort: guard.lockPort });
  }
  try {
    // Persist ownership before the first OS start. Even if this process dies
    // immediately afterwards, a repair can still recognize its own job.
    await operate(unchanged && action !== 'repair' ? 'restart' : 'install', cfg, registration,
      () => writeRecord(marker, cfg), onStep);
    onStep?.('health');
    return await waitLocal(record, current?.instanceId, timeout, action === 'trial');
  } finally {
    delete guard.trial;
    if (action === 'trial') await fs.rm(trialFile, { force: true });
  }
}
