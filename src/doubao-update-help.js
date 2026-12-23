import { releaseFeed, releasesPage } from './doubao-updates.js';
import { updateLinks } from './doubao-update-links.js';

const situations = {
  access_denied: '暂时无法取得正式安装包',
  network: '连接正式下载服务失败',
  release_changed: '正式推荐版本已变化',
  package_invalid: '正式安装包未能通过校验',
  package_pending: '正式安装包暂未就绪',
  doubao_upgrade: '请通过官方渠道升级豆包 CLI，等待任务结束后再切换，不要强制退出',
  doubao_login: '豆包工作需要本人登录',
  disk_full: '本机存储空间不足',
  restored: '更新失败，已恢复旧版',
  repair: '自动恢复未完成',
  interrupted: '更新进程中断',
  local_problem: '本机更新未能完成',
  policy_blocked: '安装受到设备管理策略限制',
  uninstalled: '检测到已卸载',
};
const phases = {
  preparing:'准备安装包', waiting:'等待设计任务结束', installing:'切换连接器',
  failed:'更新失败', done:'安装后的版本确认', offline:'无法重连', incompatible:'面板与连接器不兼容',
  migration:'使用一次性更新助手', idle:'检查本机连接器',
};
const versionText = v => typeof v === 'string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(v) ? v : '待本机核实';

export function repairInstruction({currentVersion, targetVersion, issue, phase} = {}) {
  const detail = Object.hasOwn(situations,issue) ? situations[issue] : '具体原因待检查';
  const step = Object.hasOwn(phases,phase) ? phases[phase] : '更新连接器';
  return [
    '请在我的电脑上检查并修复 Figma「设计同桌」插件使用的本机连接器（Vizzie Deskmate Local）。',
    '当前版本：'+versionText(currentVersion)+'。当时推荐的版本：'+versionText(targetVersion)+'。发生在「'+step+'」，情况是「'+detail+'」。',
    '请先核对当前运行的连接器、安装记录、版本和服务状态。如果已经可用，帮我恢复插件连接；需要安装时，按正式推荐版本和发行校验值执行更新或修复。',
    '直接下载 ' + releaseFeed + ' 获取稳定版本号 version，不调用 GitHub API。只使用 ' + releasesPage + '/download/v<版本>/vizzie-deskmate-doubao-<版本>.zip，解压前核对字节数和 SHA-256 与清单 size、sha256 一致。信息缺失或不符时停止。',
    '等正在运行的设计任务完成，再切换服务。保留已有配对、登录、会话和作品，不降级。',
    '需要我本人登录豆包或确认系统操作时，告诉我下一步。请将连接凭据和会话资料留在本机。完成后核对实际版本与插件连接。',
  ].join('\n');
}

export async function copyRepairInstruction(details) {
  return copyInstruction(repairInstruction(details), '请再点一次「复制修复指令」。');
}

export async function copyInstruction(text, failureMessage = '复制失败，请再试一次。') {
  try {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(text); return; }
  } catch { /* Embedded Figma panels may require the document clipboard path. */ }
  const previous = document.activeElement;
  const field = document.createElement('textarea');
  field.value = text;
  field.readOnly = true;
  field.setAttribute('aria-hidden','true');
  field.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
  // Outside a modal dialog the rest of the document is inert.
  (previous?.closest?.('dialog[open]') || document.body).appendChild(field);
  try {
    field.select();
    if (!document.execCommand('copy')) throw Error(failureMessage);
  } finally { field.remove(); previous?.focus?.({preventScroll:true}); }
}

export function hasUpdateDestination(key) {
  return key === 'storage' || Object.hasOwn(updateLinks,key);
}

export async function openUpdateDestination(key, api) {
  if (!hasUpdateDestination(key)) throw Error('此入口尚未开通。');
  let url = updateLinks[key];
  if (key === 'storage') {
    if (api) {
      try {
        await api('/connector-update/open', {destination:key}, AbortSignal.timeout(4000));
        return;
      } catch { /* A legacy or offline installation can still use the OS-registered link. */ }
    }
    url = /Windows/i.test(navigator.userAgent) ? 'ms-settings:storagesense' : 'x-apple.systempreferences:com.apple.settings.Storage';
  }
  const link = document.createElement('a');
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.click();
}
