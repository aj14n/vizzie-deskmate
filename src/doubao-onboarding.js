import { DEV_SETUP } from './doubao-plugin-config.js';
import { releasesPage } from './doubao-updates.js';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { bootstrapFiles } from './doubao-bootstrap.js';
import { VERSION } from '../bridge/doubao-version.js';

// Keep the verifier across delayed QR retries. The connector's separate single-use
// approval still expires ten minutes after the installer verifies the login.
export function createSetup() {
  return { verifier: bytesToHex(crypto.getRandomValues(new Uint8Array(32))), expiresAt: Date.now() + 24 * 60 * 60_000 };
}

export function validSetup(setup) {
  return /^[0-9a-f]{64}$/.test(setup?.verifier) && Number.isSafeInteger(setup.expiresAt) && setup.expiresAt > Date.now();
}

const setupReceipt = '错过扫码后，如果我要求重发二维码或重试，请重新执行完整安装命令。仅当本次安装器 JSON 回执 approved 为 true 时，才报告安装完成，并提醒我在 10 分钟内回到 Figma 等待自动连接。连接状态以插件为准。';

function quickSetup(challenge, platform) {
  const windows = /^Win/i.test(platform);
  if (!windows && !/Mac/i.test(platform)) throw Error('请在 Apple 芯片 Mac 或 Windows x64 上打开 Figma 桌面版。');
  const file = windows ? 'vizzie-setup.ps1' : 'vizzie-setup.sh';
  const url = releasesPage + '/download/v' + VERSION + '/' + file;
  const hash = bytesToHex(sha256(bootstrapFiles[file]));
  const command = windows
    ? `& { $ErrorActionPreference='Stop'; $f=Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()+'.ps1'); try { curl.exe -qfsSL --proto =https --proto-redir =https -o $f ${url}; if ($LASTEXITCODE -or (Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash -ne '${hash}') { throw '下载或校验失败' }; & $f ${challenge} } finally { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }`
    : `/bin/bash -ec 'f=$(mktemp); cleanup(){ rm -f "$f"; }; trap cleanup EXIT; curl -qfsSL --proto =https --proto-redir =https -o "$f" ${url}; echo "${hash}  $f" | /usr/bin/shasum -a 256 -c --status; /bin/bash "$f" ${challenge}'`;
  return [
    `请在本机${windows ? ' PowerShell ' : '终端'}原样执行以下一条命令，安装或更新 Figma「设计同桌」连接器。脚本会检查环境、校验安装包并按需安装豆包 CLI，请等待执行结束。`,
    command,
    '如需登录，提醒我用飞书或豆包 App 扫码，在手机上确认后会自动继续。勿在对话中展示二维码、凭据或聊天内容。',
    setupReceipt,
    '失败时停止并说明原因，勿跳过校验。',
  ].join('\n');
}

export const setupChallenge = setup => bytesToHex(sha256(setup.verifier));

export function preparationInstruction({ setup, platform = globalThis.navigator?.platform }) {
  if (!validSetup(setup)) throw Error('准备指令已过期，请重新复制。');
  const challenge = setupChallenge(setup);
  if (!DEV_SETUP) return quickSetup(challenge, platform);
  const args = ['--agent', '--setup-challenge', challenge];
  return [
    '请在这台电脑上自动安装或更新 Figma「设计同桌」连接器。保留原有配对、会话和作品，不降级。需要我登录、扫码或授权时再暂停，完成后继续。',
    DEV_SETUP.instructions,
    DEV_SETUP.command + args.join(' '),
    setupReceipt,
    '失败时说明原因和下一步。勿读取或输出本机令牌、登录凭据和聊天内容。',
  ].join('\n');
}

export async function claimSetup(base, setup, signal) {
  if (!validSetup(setup)) return;
  const response = await fetch(base + '/setup/claim', {
    method: 'POST', headers: { Authorization: 'Setup ' + setup.verifier },
    redirect: 'error', credentials: 'omit', signal,
  });
  if (response.status !== 200) return;
  const result = await response.json();
  if (typeof result?.token === 'string' && /^[a-f0-9]{64}$/.test(result.token)) return result.token;
}
