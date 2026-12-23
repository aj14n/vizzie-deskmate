const actions = {
  access_denied: ['暂时无法读取正式安装包。可以查看发布页，确认这个版本是否仍可下载。', '查看发布页', 'releases'],
  doubao_upgrade: ['豆包尚未完成更新，稍后可以再试。', '重试更新', 'retry'],
  doubao_login: ['请先登录这台电脑上的豆包工作。', '登录豆包工作', 'login'],
  network: ['连接不到下载服务，请检查网络连接后重试。', '重试更新', 'retry'],
  disk_full: ['这台电脑的可用空间不足。', '打开存储设置', 'storage'],
  release_changed: ['正式版本已变化，请检查最新版本。', '检查最新版本', 'catalog'],
  package_invalid: ['安装包没有通过校验。重新下载后再试一次。', '重新下载并更新', 'retry'],
  package_pending: ['正式安装包尚未就绪，可以稍后再检查。', '检查更新', 'catalog'],
  restored: ['更新没有完成，已恢复到之前的版本，可以继续使用。', '重试更新', 'retry'],
  repair: ['连接器没有恢复，需要修复。', '复制修复指令', 'copy'],
  interrupted: ['上次更新中断了。', '继续更新', 'retry'],
  local_problem: ['更新没有完成，可以再试一次。', '重试更新', 'retry'],
  policy_blocked: ['这台电脑限制了安装。请让设备管理员允许安装设计同桌连接器。', '复制修复指令', 'copy'],
  uninstalled: ['本机连接器已卸载，需要重新安装。', '复制修复指令', 'copy'],
};

export function updateIssue(status) {
  return Object.hasOwn(actions, status?.issue) ? status.issue : 'local_problem';
}

export function updateFeedback(status, hasDestination) {
  const issue = updateIssue(status);
  let [message, label, action] = actions[issue];
  if (issue === 'disk_full') {
    const bytes = status?.missingBytes;
    if (Number.isSafeInteger(bytes) && bytes > 0) message += '请至少腾出 ' + Math.ceil(bytes / 1024 / 1024) + ' MB。';
    if (!hasDestination('storage')) [label, action] = ['腾出空间后重试', 'retry'];
  }

  if (status?.failureCount >= 2 && ['package_invalid', 'interrupted'].includes(issue)) {
    if (issue === 'package_invalid') message = '重新下载的安装包仍未通过校验。';
    [label, action] = ['复制修复指令', 'copy'];
  }
  return { message, label, action, issue };
}
