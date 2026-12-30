import { DEV_SETUP } from './doubao-plugin-config.js';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { bootstrapFiles } from './doubao-bootstrap.js';
import { VERSION, releasesPage } from '../bridge/doubao-version.js';

export function createSetup() {
  return {
    verifier: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
    expiresAt: Date.now() + 86400000,
  };
}

export function validSetup(setup) {
  return (
    /^[0-9a-f]{64}$/.test(setup?.verifier) &&
    Number.isSafeInteger(setup.expiresAt) &&
    setup.expiresAt > Date.now() &&
    setup.expiresAt <= Date.now() + 86400000
  );
}

export const setupChallenge = (setup) => bytesToHex(sha256(setup.verifier));

const instructions = {
  setup:
    '准备 Figma「设计同桌」连接器。已有安装会保留配对、对话和作品，正在进行的任务默认等它完成。',
  authorize: '只为 Figma「设计同桌」恢复本机授权，保留已有安装和数据。',
  repair:
    '修复 Figma「设计同桌」的本机连接。先复查已有服务，优先使用本机程序，保留配对、对话和作品，默认等待任务完成。',
};

function quickSetup(platform, args) {
  const windows = /^Win/i.test(platform);
  if (!windows && !/Mac/i.test(platform))
    throw Error('请在 Apple 芯片 Mac 或 Windows x64 上打开 Figma 桌面版。');
  const file = windows ? 'vizzie-setup.ps1' : 'vizzie-setup.sh';
  const url = releasesPage + '/download/v' + VERSION + '/' + file;
  const hash = bytesToHex(sha256(bootstrapFiles[file]));
  // An offline repair can use the exact launcher originally approved by this
  // panel. Always verify the private snapshot, even if it came from the cache.
  return windows
    ? `& { $ErrorActionPreference='Stop'; $f=Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()+'.ps1'); $c=Join-Path $env:LOCALAPPDATA 'Vizzie Deskmate\\launchers\\${hash}.ps1'; try { if ((Test-Path -LiteralPath $c -PathType Leaf) -and (Get-FileHash -LiteralPath $c -Algorithm SHA256).Hash -eq '${hash}') { Copy-Item -LiteralPath $c -Destination $f } else { curl.exe -qfsSL --proto '=https' --proto-redir '=https' --connect-timeout 15 --max-time 30 --max-redirs 4 --max-filesize 65536 -o $f '${url}'; if ($LASTEXITCODE) { throw '无法下载准备脚本，请检查网络后重试。' } }; if ((Get-FileHash -LiteralPath $f -Algorithm SHA256).Hash -ne '${hash}') { throw '准备脚本未通过校验，已停止执行。' }; & $f ${args} } catch [System.Management.Automation.PSSecurityException] { throw '安全策略阻止了准备脚本，请联系设备管理员。' } finally { Remove-Item -LiteralPath $f -Force -ErrorAction SilentlyContinue } }`
    : `/bin/bash -ec 'f=$(mktemp); cleanup(){ rm -f "$f"; }; trap cleanup EXIT; c="$HOME/Library/Application Support/Vizzie Deskmate/launchers/${hash}.sh"; valid(){ echo "${hash}  $1" | /usr/bin/shasum -a 256 -c --status; }; if [[ -f "$c" ]] && valid "$c"; then cp "$c" "$f"; else curl -qfsSL --proto =https --proto-redir =https --connect-timeout 15 --max-time 30 --max-redirs 4 --max-filesize 65536 -o "$f" ${url} 2>/dev/null || { echo "无法下载准备脚本，请检查网络后重试。" >&2; exit 1; }; fi; valid "$f" || { echo "准备脚本未通过校验，已停止执行。" >&2; exit 1; }; /bin/bash "$f" ${args}'`;
}

export function preparationInstruction({
  setup,
  platform = globalThis.navigator?.platform,
  mode = 'setup',
  commandOnly = false,
}) {
  if (!validSetup(setup) || !Object.hasOwn(instructions, mode))
    throw Error('准备指令已过期，请重新复制。');
  const challenge = setupChallenge(setup);
  const command = DEV_SETUP
    ? DEV_SETUP.command +
      [
        '--agent',
        '--setup-challenge',
        challenge,
        '--expires-at',
        setup.expiresAt,
        '--mode',
        mode,
      ].join(' ') + DEV_SETUP.suffix
    : quickSetup(platform, [challenge, setup.expiresAt, mode].join(' '));
  if (commandOnly) return command;
  return [
    '请在本机使用 ' +
      (/^Win/i.test(platform) ? 'PowerShell' : 'Bash') +
      ' 原样执行以下一条命令，' +
      instructions[mode],
    ...(DEV_SETUP ? [DEV_SETUP.instructions] : []),
    command,
    ...(mode !== 'authorize'
      ? ['如需等待旧任务，提醒我可回到 Figma 查看进度。请勿替我停止任务。']
      : []),
    '请等待执行结束。仅当回执 approved 为 true 时报告成功，提醒我回到 Figma 自动连接。如需登录我会在插件中扫码。失败时请提供原始 JSON 回执并说明失败步骤。不要跳过校验、关闭系统保护或输出凭据、对话和文件。',
    ...(/^Win/i.test(platform) ? ['若策略阻止启动 PowerShell，请停止并提示我查看插件中的 Windows 手动安装说明。'] : []),
  ].join('\n');
}

export async function claimSetup(base, setup, signal) {
  if (!validSetup(setup)) return;
  const response = await setupRequest(base, setup, '/setup/claim', signal, 'POST');
  // Only an explicit consumed receipt distinguishes a lost response from a pending approval.
  if (response.status === 202 && (await response.json())?.pending === false) return null;
  if (response.status !== 200) return;
  const result = await response.json();
  if (typeof result?.token === 'string' && /^[a-f0-9]{64}$/.test(result.token)) return result.token;
}

function setupRequest(base, setup, route, signal, method = 'GET', body) {
  const url = new URL(base);
  if (
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(url.hostname) ||
    url.pathname !== '/' ||
    Number(url.port) < 1024 ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('本机连接地址无效。');
  if (route.startsWith('/migration/')) {
    if (!validSetup(setup)) throw Error('本次授权无效。');
    url.port = String(Number(url.port) === 65535 ? 65534 : Number(url.port) + 1);
  }
  return fetch(url.origin + route, {
    method, body, signal, credentials: 'omit', redirect: 'error',
    headers: { Authorization: 'Setup ' + setup.verifier, ...(body && { 'Content-Type': 'application/json' }) },
  });
}

export async function migrationActive(base, setup, signal) {
  try {
    const response = await setupRequest(base, setup, '/migration/status', signal);
    return response.ok && (await response.json())?.active === true;
  } catch {
    return false;
  }
}

export async function stopMigration(base, setup, tasks, signal) {
  const body = JSON.stringify({
    tasks: tasks.map(({ id, seq, requestId }) => ({ id, seq, ...(requestId && { requestId }) })),
  });
  const response = await setupRequest(base, setup, '/migration/stop', signal, 'POST', body);
  if (!response.ok || !(await response.json()).accepted) throw Error('正在重新检查当前任务。');
  return true;
}
