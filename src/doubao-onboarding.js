import { DEV_SETUP } from './doubao-plugin-config.js';
import { parseTeamConfig } from './doubao-team-config.js';
import { releaseFeed, releasesPage } from './doubao-updates.js';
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
    '知识包为可选功能，knowledge.phase 为 pending 无需等待。失败时停止并说明原因，勿跳过校验。',
  ].join('\n');
}

export const setupChallenge = setup => bytesToHex(sha256(setup.verifier));

export function preparationInstruction({ team, setup, platform = globalThis.navigator?.platform }) {
  if (!validSetup(setup)) throw Error('准备指令已过期，请重新复制。');
  const config = team == null ? null : parseTeamConfig(team);
  if (team != null && !config) throw Error('团队准备信息无效，请重新打开插件。');
  const challenge = setupChallenge(setup);
  if (config?.native && !DEV_SETUP) return quickSetup(challenge, platform);
  const args = ['--agent', '--setup-challenge', challenge, ...(config?.native ? ['--panel-config'] : config ? ['--skill-package', config.skillPackage] : []),
    ...(!config?.native && config?.minimumSkillVersion ? ['--skill-version', config.minimumSkillVersion] : [])];
  return [
    '请在这台电脑上自动安装或更新 Figma「设计同桌」连接器。保留原有配对、会话和作品，不降级。需要我登录、扫码或授权时再暂停，完成后继续。',
    ...(DEV_SETUP ? [DEV_SETUP.instructions, DEV_SETUP.command + args.join(' ')] : publishedSetup(config, args)),
    ...(DEV_SETUP?.native || config?.enterpriseOnly ? ['团队知识包为可选功能，由豆包工作同步，不另装技能。knowledge.phase 为 pending 表示等待 Figma 连接后检查，不影响连接器安装成功。无需等待团队技能就绪，可在设计同桌「全部技能」中查看同步状态。']
      : config ? ['团队知识包需要完整安装。若尚未就绪，可从 ' + config.installUrl + ' 登录并安装完整 Plugin，再运行上面的命令复查。'] : []),
    setupReceipt,
    '失败时说明原因和下一步。勿读取或输出本机令牌、登录凭据和聊天内容。',
  ].join('\n');
}

function publishedSetup(config, args) {
  const archive = 'vizzie-deskmate-doubao-<版本>.zip';
  if (config?.setupUrl && !config.setupSha256) throw Error('指定准备包缺少 SHA-256，请联系管理员。');
  const source = config?.setupUrl
    ? ['仅下载指定准备包 ' + config.setupUrl + '，解压前核对 SHA-256 为 ' + config.setupSha256 + '。']
    : [
      '在新临时目录中用 curl -fsSL -D headers.txt -o manifest.json（Windows 用 curl.exe）下载以下清单。仅用 HTTPS，不调用 GitHub API，不解析网页，不输出响应头。',
      releaseFeed,
      '清单 version 须为三段数字的稳定版本（至少 ' + VERSION + '），与 headers.txt 中首次重定向的标签 v<版本> 一致。',
      '替换占位符，只从以下地址下载 ZIP，允许 GitHub 附件的 HTTPS 重定向。',
      releasesPage + '/download/v<版本>/' + archive,
      '解压前核对文件字节数和 SHA-256 与清单的 size 和 sha256 完全一致。',
    ];
  return [
    '仅支持 Apple 芯片 Mac（darwin-arm64）和 Windows x64（win32-x64）。普通包需要 Node.js 20 及以上，缺少时先通过官方来源准备。',
    ...source,
    '平台不支持、下载失败、信息缺失或校验不符时停止并说明原因。校验通过后解压到新临时目录，进入该目录，只执行本机对应的一条命令，保留全部参数。',
    'Mac   /bin/bash ./Install.command ' + args.join(' '),
    'Windows   cmd.exe /d /c Install.cmd ' + args.join(' '),
  ];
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
