import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { configureTeamSource, installTeamKnowledge } from '../install-team-package.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VERSION } from '../../bridge/doubao-version.js';
import { hasNewerRelease } from '../../src/doubao-updates.js';
import { ask } from '../migration/dialogs.mjs';
import { loginForUpdate } from '../../bridge/doubao-update-login.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const base = process.env.VIZZIE_INSTALL_ROOT || (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Vizzie Deskmate')
  : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vizzie Deskmate'));

async function install(action = 'setup') {
  const child = spawn(process.execPath, [path.join(root, 'scripts/install-doubao.mjs'), action], {
    cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    env: { ...process.env, VIZZIE_SETUP_DIALOG: '1' },
  });
  let result;
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  for await (const line of createInterface({ input: child.stdout })) {
    try { result = JSON.parse(line); } catch { /* Ignore progress from dependencies. */ }
  }
  const code = await completion;
  if ((code === 0 && result?.pairingFile) || (code === 4 && result?.needsLogin)) return result;
  throw Error(result?.setupError || (result?.verificationFailed ? '暂时无法验证豆包登录。请检查网络后重试。' : '安装未完成，请检查网络与可用磁盘空间，然后重新打开安装器。'));
}

async function showPairing(file, installed) {
  const token = (await fs.readFile(file, 'utf8').catch(() => '')).trim();
  if (!token) throw Error('未找到配对码。请重新启动连接器后，再次打开安装助手。');
  const message = (installed ? '这台电脑已经安装了设计同桌。' : '安装完成。') +
    '打开 Figma 插件的「连接设置」，粘贴本机配对码。以后可以直接在插件里更新。';
  console.log(message);
  if (ask(message, '复制配对码') !== '复制配对码') return;
  const result = process.platform === 'darwin'
    ? spawnSync('/usr/bin/pbcopy', [], { input: token })
    : spawnSync('powershell.exe', ['-NoProfile', '-STA', '-Command',
      'Add-Type -AssemblyName System.Windows.Forms; [Windows.Forms.Clipboard]::SetText([Console]::In.ReadToEnd())'], { input: token, windowsHide: true });
  if (result.status !== 0) throw Error('复制失败。请在本机打开配对码文件并手动复制：' + file);
  console.log('配对码已复制，请回到设计同桌的「连接设置」。');
}

async function setup() {
  console.log('正在检查本机连接器，安装可能需要几分钟。');
  const source = path.join(root, 'team-source');
  const hasTeam = await fs.stat(path.join(source, 'team.json')).then(s=>s.isFile()).catch(()=>false);
  const previous = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return 'null';}));
  const action = hasTeam && previous && hasNewerRelease(previous.version, VERSION) ? 'update' : 'setup';
  let result = await install(action);
  if (result.needsLogin) {
    if (ask('请用自己的账号登录豆包工作。扫码完成后，安装会自动继续。', '打开登录二维码') !== '打开登录二维码') return;
    const pending = JSON.parse(await fs.readFile(path.join(base, 'pending-installation.json'), 'utf8'));
    await loginForUpdate(pending.binary);
    result = await install(action);
  }
  if (!result.pairingFile) throw Error('豆包登录尚未完成，请重新打开安装器。');
  const installation = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8'));
  if (hasTeam) {
    await configureTeamSource(installation.data, source);
    const { service } = await import(pathToFileURL(path.join(installation.release, 'scripts/doubao-service.js')).href);
    await service('restart', { root: installation.data, binary: installation.binary, port: installation.port, label: installation.label });
  }
  const knowledge = await installTeamKnowledge(installation.data, installation.port);
  console.log(JSON.stringify({ knowledge }));
  if (!['done', 'unconfigured'].includes(knowledge.phase)) {
    ask('连接器已就绪，团队知识包尚未安装完成。请回到 VD，点击「安装知识包」继续；需要登录或权限时会有提示。', '继续配对');
  }
  await showPairing(result.pairingFile, result.existing === true);
}

setup().catch(error => {
  const message = error.userMessage || error.message || '安装未完成，请重新打开安装器。';
  console.error(message);
  ask(message, '关闭');
  process.exitCode = 1;
});
