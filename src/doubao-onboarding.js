import { DEV_SETUP } from './doubao-plugin-config.js';
import { parseTeamConfig } from './doubao-team-config.js';
import { hasNewerRelease, parseConnectorCatalog, releaseFeed } from './doubao-updates.js';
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

export function preparationInstruction({ team, connector, setup }) {
  if (!validSetup(setup)) throw Error('准备指令已过期，请重新复制。');
  const config = team == null ? null : parseTeamConfig(team);
  if (team != null && !config) throw Error('团队准备信息无效，请重新打开插件。');
  const args = ['--agent', '--setup-challenge', bytesToHex(sha256(setup.verifier)), ...(config?.native ? ['--panel-config'] : config ? ['--skill-package', config.skillPackage] : []),
    ...(!config?.native && config?.minimumSkillVersion ? ['--skill-version', config.minimumSkillVersion] : [])];
  return [
    '请在本机为 Figma 插件「设计同桌」准备运行环境。只在需要我登录、扫码或确认系统权限时暂停，完成后继续。保留现有配对、会话和作品，已有更新版本不要降级。',
    ...(DEV_SETUP ? [DEV_SETUP.instructions, DEV_SETUP.command + args.join(' ')] : publishedSetup(config, connector, args)),
    ...(DEV_SETUP?.native || config?.enterpriseOnly ? ['团队技能由豆包工作自动同步。如果知识包未就绪，请提醒我在豆包工作「插件 · 技能」中确认团队插件已启用，再新建工作任务并刷新。请勿安装其他来源的同名包。']
      : config ? ['团队知识包需要完整安装。若尚未就绪，可从 ' + config.installUrl + ' 登录并安装完整 Plugin，再运行上面的命令复查。'] : []),
    '请保留命令中的 --setup-challenge 参数。只依据安装器 JSON 回执说明各项实际状态。approved 为 true 时提醒我回到 Figma，插件会自动连接。若部分失败，说明缺失项和解决方法。勿读取或输出本机令牌、登录凭据和聊天内容。',
  ].join('\n');
}

function publishedSetup(config, connector, args) {
  if (config?.native) {
    return [
      '读取 GitHub 正式版 ' + releaseFeed + '，仅使用 v0.2.21 或更高的稳定版本。取 tag_name 去掉 v 作为版本。',
      '仅支持 Apple 芯片 Mac（darwin-arm64）与 Windows x64（win32-x64）。按本机平台选取 assets 中唯一的 vizzie-deskmate-first-use-<版本>-<平台>.zip。',
      '仅从 https://github.com/aj14n/vizzie-deskmate/releases/download/<tag_name>/ 下载该附件，先核对大小和该附件 digest 中的 SHA-256，再解压到新临时目录并进入该目录。来源不可用、校验值缺失或不符时停止并说明原因。',
      'Mac   /bin/bash ./Install.command ' + args.join(' '),
      'Windows   cmd.exe /d /c Install.cmd ' + args.join(' '),
      'knowledge 为 pending 时由 Figma 连接后自动检查，请勿另行安装技能。',
    ];
  }
  const release = connector ? parseConnectorCatalog({ connector }).connector : null;
  const source = config?.setupUrl ? { setupUrl: config.setupUrl, setupSha256: config.setupSha256 }
    : release && !hasNewerRelease(release.version, VERSION) ? release : { catalog: releaseFeed };
  return [
    '获取 ' + VERSION + ' 或更高版本的安装包。来源与校验信息 ' + JSON.stringify(source),
    '优先用指定的团队准备包或正式连接器 ZIP。若给出 catalog，请读取其中的正式版本和对应 vizzie-deskmate-doubao-<版本>.zip 的下载地址与 digest。下载后先核对 SHA-256，再解压执行。来源不可用、缺少可信校验值或校验不符时停止并说明原因。',
    '仅支持 Apple 芯片 Mac 和 Windows x64。普通包需要 Node.js 20 及以上，缺少时先通过官方来源准备。进入解压目录后执行对应命令。',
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
