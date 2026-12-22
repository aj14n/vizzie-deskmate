// Old connectors returned only these fixed messages. Ambiguous download failures stay unclassified.
const legacyIssues = new Map([
  ['请先登录本机豆包工作，再重试更新。', 'doubao_login'],
  ['正式版本已变化，请刷新连接设置后重试。', 'release_changed'],
  ['正式安装包尚未就绪，请稍后重试。', 'package_pending'],
  ['安装包校验失败，请重新下载正式版本。', 'package_invalid'],
  ['更新未完成，已恢复之前的连接器，可以重试。', 'restored'],
  ['连接器需要修复，请使用更新助手。', 'repair'],
  ['上次更新已中断，请重试。', 'interrupted'],
  ['连接器已卸载，更新已取消。', 'uninstalled'],
]);

const actions = {
  access_denied: ['暂时无法读取正式安装包。可以查看发布页，确认这个版本是否仍可下载。', '查看发布页', 'releases'],
  doubao_upgrade: ['需要先更新豆包。', '复制修复指令', 'copy'],
  doubao_login: ['请先登录这台电脑上的豆包工作。', '登录豆包工作', 'login'],
  network: ['连接不到下载服务，请检查网络连接后重试。', '重试更新', 'retry'],
  disk_full: ['这台电脑的可用空间不足。', '打开存储设置', 'storage'],
  release_changed: ['正式版本已变化，请检查最新版本。', '检查最新版本', 'catalog'],
  package_invalid: ['安装包没有通过校验。重新下载后再试一次。', '重新下载并更新', 'retry'],
  package_pending: ['正式安装包尚未就绪，可以稍后再检查。', '检查更新', 'catalog'],
  restored: ['更新没有完成，已恢复到之前的版本，可以继续使用。', '重试更新', 'retry'],
  repair: ['连接器没有恢复，需要修复。', '复制修复指令', 'copy'],
  interrupted: ['上次更新中断了。', '继续更新', 'retry'],
  local_problem: ['连接器更新没有完成，需要进一步检查。', '复制修复指令', 'copy'],
  policy_blocked: ['这台电脑限制了安装。请让设备管理员允许安装设计同桌连接器。', '复制修复指令', 'copy'],
  uninstalled: ['本机连接器已卸载，需要重新安装。', '复制修复指令', 'copy'],
};

export function updateIssue(status) {
  return Object.hasOwn(actions, status?.issue) ? status.issue : legacyIssues.get(status?.error) || 'local_problem';
}

export function updateFeedback(status, hasDestination) {
  const issue = updateIssue(status);
  let [message, label, action] = actions[issue];
  if (issue === 'disk_full') {
    const bytes = status?.missingBytes;
    if (Number.isSafeInteger(bytes) && bytes > 0) message += '请至少腾出 ' + Math.ceil(bytes / 1024 / 1024) + ' MB。';
    if (!hasDestination('storage')) [label, action] = ['腾出空间后重试', 'retry'];
  }

  if (status?.failureCount >= 2 && ['package_invalid', 'restored', 'interrupted'].includes(issue)) {
    if (issue === 'restored') message = '更新再次失败，已恢复到之前的版本。';
    else if (issue === 'package_invalid') message = '重新下载的安装包仍未通过校验。';
    [label, action] = ['复制修复指令', 'copy'];
  }
  return { message, label, action, issue };
}
