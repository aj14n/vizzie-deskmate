// Only these product messages may leave the updater. CLI/OS diagnostics can
// contain private identities, download headers, filesystem paths or login URLs.
const messages = {
  access_denied: '暂时无法取得这个版本的安装包，请稍后重试。',
  network: '暂时无法连接更新服务，请检查网络后重试。',
  release_changed: '正式版本已变化，请刷新连接设置后重试。',
  package_invalid: '安装包校验失败，请重新下载正式版本。',
  package_pending: '正式安装包尚未就绪，请稍后重试。',
  doubao_upgrade: '请先通过豆包官方渠道更新豆包 CLI，再继续更新。',
  doubao_login: '请先登录本机豆包工作，再继续更新。',
  disk_full: '本机磁盘空间不足，请释放空间后重试。',
  restored: '更新未完成，已恢复之前的连接器，可以重试。',
  repair: '连接器需要修复，请使用更新助手。',
  interrupted: '上次更新已中断，请重试。',
  local_problem: '本机未能完成更新，请重试或使用更新助手。',
  policy_blocked: '这台电脑的管理策略阻止了更新，请联系设备管理员。',
  uninstalled: '连接器已卸载，更新已取消。',
};

export const isUpdateIssue = issue => typeof issue === 'string' && Object.hasOwn(messages, issue);
export const validByteCount = value => Number.isSafeInteger(value) && value > 0;
export function updateFailure(issue, missingBytes) {
  if (!isUpdateIssue(issue)) issue = 'local_problem';
  return Object.assign(Error(messages[issue]), {
    issue, userMessage:messages[issue],
    ...(issue === 'disk_full' && validByteCount(missingBytes) ? {missingBytes} : {}),
  });
}

const networkCodes = new Set(['ENOTFOUND','EAI_AGAIN','ETIMEDOUT','ECONNRESET','ECONNREFUSED','EHOSTUNREACH','ENETDOWN','ENETUNREACH','EPIPE','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET']);
export function publicUpdateFailure(error, fallback = 'local_problem') {
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
    if (isUpdateIssue(current.issue)) return updateFailure(current.issue,current.missingBytes);
    if (isUpdateIssue(current.updateError)) return updateFailure(current.updateError,current.missingBytes);
    if (current.updateError === 'release_unavailable') return updateFailure('network');
    if (['ENOSPC','EDQUOT'].includes(current.code)) return updateFailure('disk_full');
    if (networkCodes.has(current.code) || current.name === 'TimeoutError') return updateFailure('network');
    if (current.code === 'ERROR_ACCESS_DISABLED_BY_POLICY' ||
        current.errno === 1260 && current.syscall?.startsWith('spawn')) return updateFailure('policy_blocked');
  }
  return updateFailure(fallback);
}

export async function checkUpdateSpace(directory, bytes, statfs) {
  if (!validByteCount(bytes)) return;
  let stats;
  try { stats = await statfs(directory,{bigint:true}); }
  catch { return; } // Some filesystems cannot report space. ENOSPC still takes precedence on write.
  const available = stats.bavail * stats.bsize;
  if (available < 0n) return;
  const shortfall = BigInt(bytes) - available;
  if (shortfall > 0n) throw updateFailure('disk_full',Number(shortfall));
}
