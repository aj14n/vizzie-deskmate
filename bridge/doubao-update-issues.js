// Only these product messages may leave the updater. CLI/OS diagnostics can
// contain private identities, download headers, filesystem paths or login URLs.
const messages = {
  network: '暂时无法连接更新服务，请检查网络后重试。',
  release_changed: '正式版本已变化，请刷新连接设置后重试。',
  package_invalid: '安装包校验失败，请重新下载正式版本。',
  doubao_upgrade: '正在准备豆包更新。',
  cli_busy: '正在等待豆包空闲。',
  cli_unknown: '暂时无法确认豆包工作状态，请稍后重试。',
  active_tasks: '等待当前任务完成。',
  service_disabled:
    process.platform === 'win32'
      ? '设计同桌的计划任务已停用，请联系设备管理员。'
      : '请在系统设置里允许设计同桌在后台运行。',
  authorization: '本次授权未完成，请回到设计同桌重新复制授权指令。',
  account_changed: '豆包账号已变化，请重新检查当前任务。',
  disk_full: '本机磁盘空间不足，请释放空间后重试。',
  restored: '更新未完成，已恢复之前的连接器，可以重试。',
  repair: '连接器需要修复。',
  interrupted: '上次更新已中断，请重试。',
  local_problem: '本机未能完成更新。',
  policy_blocked: '这台电脑的管理策略阻止了更新，请联系设备管理员。',
  uninstalled: '连接器已卸载，更新已取消。',
};

export const isUpdateIssue = (issue) => typeof issue === 'string' && Object.hasOwn(messages, issue);
const validByteCount = (value) => Number.isSafeInteger(value) && value > 0;
export function updateFailure(issue, missingBytes) {
  if (!isUpdateIssue(issue)) issue = 'local_problem';
  return Object.assign(Error(messages[issue]), {
    issue,
    userMessage: messages[issue],
    ...(issue === 'disk_full' && validByteCount(missingBytes) ? { missingBytes } : {}),
  });
}

const networkCodes = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
// Win32 ERROR_ACCESS_DISABLED_BY_POLICY or its HRESULT is evidence of
// a managed restriction. Generic access denied is not.
function blocked(error) {
  if (error.code === 'ERROR_ACCESS_DISABLED_BY_POLICY') return true;
  if (error.errno === 1260 && error.syscall?.startsWith('spawn')) return true;
  return process.platform === 'win32' && (error.status === 1260 || error.status >>> 0 === 0x800704ec ||
    /^\s*(?:(?:HRESULT|ERROR(?: CODE)?|错误(?:代码)?)\s*[:：=]?\s*)?0x800704ec[.)]?\s*$/im.test(error.stderr));
}

export function publicUpdateFailure(error) {
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
    if (isUpdateIssue(current.issue)) return updateFailure(current.issue, current.missingBytes);
    if (['ENOSPC', 'EDQUOT'].includes(current.code)) return updateFailure('disk_full');
    if (networkCodes.has(current.code) || current.name === 'TimeoutError')
      return updateFailure('network');
    if (blocked(current)) return updateFailure('policy_blocked');
  }
  return updateFailure('local_problem');
}

export async function checkUpdateSpace(directory, bytes, statfs) {
  if (!validByteCount(bytes)) return;
  let stats;
  try {
    stats = await statfs(directory, { bigint: true });
  } catch {
    return;
  } // Some filesystems cannot report space. ENOSPC still takes precedence on write.
  const available = stats.bavail * stats.bsize;
  if (available < 0n) return;
  const shortfall = BigInt(bytes) - available;
  if (shortfall > 0n) throw updateFailure('disk_full', Number(shortfall));
}
