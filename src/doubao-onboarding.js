import { DEV_SETUP } from './doubao-plugin-config.js';
import { parseTeamConfig } from './doubao-team-config.js';
import { releaseFeed, releasesPage, setupFeed } from './doubao-updates.js';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex } from '@noble/hashes/utils';
import { VERSION } from '../bridge/doubao-version.js';

// The instruction is visible to the Agent. Only the plugin retains the random verifier.
export function createSetup() {
  return { verifier: bytesToHex(crypto.getRandomValues(new Uint8Array(32))), expiresAt: Date.now() + 30 * 60_000 };
}

export function validSetup(setup) {
  return /^[0-9a-f]{64}$/.test(setup?.verifier) && Number.isSafeInteger(setup.expiresAt) && setup.expiresAt > Date.now();
}

export function preparationInstruction({ team, setup }) {
  if (!validSetup(setup)) throw Error('准备指令已过期，请重新复制。');
  const config = team == null ? null : parseTeamConfig(team);
  if (team != null && !config) throw Error('团队准备信息无效，请重新打开插件。');
  const args = ['--agent', '--setup-challenge', bytesToHex(sha256(setup.verifier)), ...(config?.native ? ['--panel-config'] : config ? ['--skill-package', config.skillPackage] : []),
    ...(!config?.native && config?.minimumSkillVersion ? ['--skill-version', config.minimumSkillVersion] : [])];
  return [
    '请在这台电脑上自动安装或更新 Figma「设计同桌」连接器。保留原有配对、会话和作品，不降级。需要我登录、扫码或授权时再暂停，完成后继续。',
    ...(DEV_SETUP ? [DEV_SETUP.instructions, DEV_SETUP.command + args.join(' ')] : publishedSetup(config, args)),
    ...(DEV_SETUP?.native || config?.enterpriseOnly ? ['团队知识包为可选功能，由豆包工作同步，不另装技能。knowledge.phase 为 pending 表示等待 Figma 连接后检查，不影响连接器安装成功。无需等待团队技能就绪，可在设计同桌「全部技能」中查看同步状态。']
      : config ? ['团队知识包需要完整安装。若尚未就绪，可从 ' + config.installUrl + ' 登录并安装完整 Plugin，再运行上面的命令复查。'] : []),
    '仅根据安装器 JSON 回执报告结果。approved 为 true 时提醒我回到 Figma 等待自动连接。失败时说明原因和下一步。勿读取或输出本机令牌、登录凭据和聊天内容。',
  ].join('\n');
}

function publishedSetup(config, args) {
  const native = config?.native;
  const archive = native ? 'vizzie-deskmate-first-use-<版本>-<平台>.zip' : 'vizzie-deskmate-doubao-<版本>.zip';
  if (config?.setupUrl && !config.setupSha256) throw Error('指定准备包缺少 SHA-256，请联系管理员。');
  const source = config?.setupUrl
    ? ['仅下载指定准备包 ' + config.setupUrl + '，解压前核对 SHA-256 为 ' + config.setupSha256 + '。']
    : [
      '在新临时目录中用 curl -fsSL -D headers.txt -o manifest.json（Windows 用 curl.exe）下载以下清单。仅用 HTTPS，不调用 GitHub API，不解析网页，不输出响应头。',
      native ? setupFeed : releaseFeed,
      '清单 version 须为三段数字的稳定版本（至少 ' + VERSION + '），与 headers.txt 中首次重定向的标签 v<版本> 一致。' +
        (native ? '取 platforms 下本机平台的条目，name 必须等于 ' + archive + '。' : ''),
      '替换占位符，只从以下地址下载 ZIP，允许 GitHub 附件的 HTTPS 重定向。',
      releasesPage + '/download/v<版本>/' + archive,
      '解压前核对文件字节数和 SHA-256 与' + (native ? '该条目' : '清单') + '的 size 和 sha256 完全一致。',
    ];
  return [
    '仅支持 Apple 芯片 Mac（darwin-arm64）和 Windows x64（win32-x64）。' +
      (native ? '安装包已含运行环境。' : '普通包需要 Node.js 20 及以上，缺少时先通过官方来源准备。'),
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
