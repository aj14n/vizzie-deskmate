import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { inspectInstallation } from '../install-doubao.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CANVAS_PROTOCOL } from '../../bridge/doubao-operation-contract.js';
import { VERSION } from '../../bridge/doubao-version.js';
import { hasNewerRelease } from '../../src/doubao-updates.js';
import { ask } from '../migration/dialogs.mjs';
import { loginForUpdate } from '../../bridge/doubao-update-login.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const base = process.env.VIZZIE_INSTALL_ROOT || (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Vizzie Deskmate')
  : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vizzie Deskmate'));

export async function requestConnector(port, token, route, { body, timeout = 5000 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error('本机连接器操作未完成。'), {
    issue: result?.issue === 'account_changed' ? 'account_changed' : response.status === 401 ? 'pairing' : 'connector',
  });
  return result;
}

export async function install(action = 'setup', progress, {node = process.execPath, env = process.env} = {}) {
  const child = spawn(node, [path.join(root, 'scripts/install-doubao.mjs'), action, ...(progress ? ['--agent'] : [])], {
    cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    env: { ...env, VIZZIE_SETUP_DIALOG: '1' },
  });
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  const receipt = async () => {
    let result;
    for await (const line of createInterface({ input: child.stdout })) {
      try {
        const reply = JSON.parse(line);
        if (reply?.setupPhase === 'login') progress?.('login');
        if (reply?.pairingFile || reply?.needsLogin || reply?.verificationFailed || reply?.setupError) result = reply;
      } catch { /* Ignore progress from dependencies. */ }
    }
    return result;
  };
  const [code, result] = await Promise.all([completion, receipt()]);
  if ((code === 0 && result?.pairingFile) || (code === 4 && result?.needsLogin)) return result;
  throw Object.assign(Error(result?.setupError || (result?.verificationFailed ? '暂时无法验证豆包登录。请检查网络后重试。' : '安装未完成，请检查网络与可用磁盘空间，然后重新打开安装器。')), {
    issue: result?.loginFailed ? 'login' : result?.verificationFailed ? 'verification' : 'installation',
  });
}

async function readOptional(file) {
  try { return await fs.readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const installationFile = path.join(base, 'installation.json');
const failure = issue => ({ phase: 'failed', issue });

export async function verifiedConnector() {
  const installation = JSON.parse(await readOptional(installationFile));
  if (!installation || !(await inspectInstallation(installation)).connected) return null;
  const token = (await fs.readFile(path.join(installation.data, 'pairing-token'), 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const capabilities = await requestConnector(installation.port, token, '/capabilities');
  if (capabilities.version !== installation.version || !capabilities.connected) return null;
  return { installation, token, capabilities };
}

async function installForAgent(action, progress) {
  progress('connector');
  let result = await install(action, progress);
  if (result.needsLogin) {
    progress('login');
    try { await loginForUpdate(result.command[0]); }
    catch (error) { throw Object.assign(Error('豆包登录未完成。', { cause: error }), { issue: 'login' }); }
    result = await install(action);
  }
  if (!result.pairingFile) throw Object.assign(Error('豆包登录未完成。'), { issue: 'login' });
  const verified = await verifiedConnector();
  if (!verified) throw Object.assign(Error('未能验证本机连接器。'), { issue: 'verification' });
  return verified;
}

function available(connector) {
  return connector?.capabilities.canvas?.protocol === CANVAS_PROTOCOL;
}

function verifiedAgent(connector) {
  return connector?.capabilities.models?.length ? { phase: 'ready' } : failure('verification');
}

async function setupAgent({ values }) {
  const challenge = values['setup-challenge'];
  if (!/^[a-f0-9]{64}$/.test(challenge)) throw Error('请从设计同桌重新复制完整准备指令。');
  const progress = phase => console.error({ connector: '正在准备本机连接器…',
    login: '请用飞书或豆包 App 扫码，在手机上确认登录后将自动继续安装。' }[phase]);
  let active = await verifiedConnector().catch(() => null);
  const previous = active;
  let connectorError, attemptedUpdate = false;
  try {
    if (!active) active = await installForAgent('setup', progress);
    if (hasNewerRelease(active.installation.version, VERSION)) {
      attemptedUpdate = true;
      active = await installForAgent('update', progress);
    }
  } catch (error) {
    connectorError = error.issue || 'installation';
    active = await verifiedConnector().catch(() => null);
  }
  const agent = active ? verifiedAgent(active) : failure(connectorError || 'connector');
  const updateFailed = (!active && attemptedUpdate) || hasNewerRelease(active?.installation.version, VERSION);
  const connector = updateFailed
    ? { ...failure('update'), ...(active ? { version: active.installation.version } : {}), requiredVersion: VERSION }
    : available(active)
    ? { phase: 'ready', version: active.installation.version, existing: previous?.installation.release === active.installation.release }
    : { ...failure(connectorError || (active ? 'incompatible' : 'verification')),
      ...(active ? { version: active.installation.version } : {}) };
  const result = { connector, agent };
  if (connector.phase === 'ready' && agent.phase === 'ready') {
    try {
      const receipt = await requestConnector(active.installation.port, active.token, '/setup/approve', { body: { challenge } });
      if (receipt.approved !== true) throw Error('未能授权本机连接。');
      result.approved = true;
    } catch {
      result.connector = failure('authorization');
    }
  }
  if (!result.approved && connectorError === 'login') {
    result.next = '登录未完成。请在原对话中重试安装命令，用飞书或豆包 App 扫描新二维码并在手机上确认。';
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.approved ? 0 : 1;
}

async function setup() {
  console.log('正在检查本机连接器，安装可能需要几分钟。');
  const previous = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8').catch(e => { if (e.code !== 'ENOENT') throw e; return 'null'; }));
  const action = previous && hasNewerRelease(previous.version, VERSION) ? 'update' : 'setup';
  let result = await install(action);
  if (result.needsLogin) {
    if (ask('请用飞书或豆包 App 扫码，在手机上确认登录后将自动继续安装。', '打开登录二维码') !== '打开登录二维码') return;
    const pending = JSON.parse(await fs.readFile(path.join(base, 'pending-installation.json'), 'utf8'));
    await loginForUpdate(pending.binary);
    result = await install(action);
  }
  if (!result.pairingFile) throw Error('豆包登录尚未完成，请重新打开安装器。');
  const message = (result.existing ? '这台电脑已经安装了设计同桌。' : '安装完成。') +
    '请回到 Figma 设计同桌，将「复制准备指令」得到的内容发送给豆包工作，完成自动连接。';
  console.log(message);
  ask(message, '知道了');
}

const agentMode = process.argv.includes('--agent', 2);
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) try {
  if (agentMode) await setupAgent(parseArgs({ options: {
    agent: { type: 'boolean' }, 'panel-config': { type: 'boolean' }, 'setup-challenge': { type: 'string' }, 'skill-package': { type: 'string' }, 'skill-version': { type: 'string' }, 'team-source': { type: 'string' },
  } }));
  else await setup();
} catch (error) {
  if (agentMode) console.log(JSON.stringify({ connector: failure('configuration'), agent: failure('configuration') }));
  else {
    const message = error.userMessage || error.message || '安装未完成，请重新打开安装器。';
    console.error(message);
    ask(message, '关闭');
  }
  process.exitCode = 1;
}
