import { fetchConnectorCatalog } from './doubao-update-proof.js';
import { openUpdateDesktop } from './doubao-update-desktop.js';
import { publicUpdateFailure } from './doubao-update-issues.js';
import { validRecovery } from './doubao-connector-update.js';
import { VERSION } from './doubao-version.js';

// The bridge refuses maintenance while any turn is active. Empty conversations
// have no task to protect and must not reset the grace period on every launch.
export function updateIdleDelay(chats, now = Date.now()) {
  let remaining = 0;
  for (const chat of chats) {
    if (chat.state === 'idle') continue;
    if (!Number.isFinite(chat.updatedAt)) throw Error('无法确认对话空闲时间。');
    remaining = Math.max(remaining, 30_000 - Math.max(0, now - chat.updatedAt));
  }
  return remaining;
}

export function createMaintenanceRoutes({
  updater,
  port,
  instanceId,
  validId,
  canAutoUpdate,
  isStarting,
  getStartupIssue,
  isClosing,
  hasActiveChats,
  getMaintenance,
  setMaintenance,
  invalidatePrewarm,
  getChats,
}) {
  async function handleRelease(req, url, send) {
    if (url.pathname !== '/connector-release') return false;
    if (req.method !== 'GET') {
      send(405, { error: '此操作不可用。' });
      return true;
    }
    if (url.search) {
      send(400, { error: '发行查询请求无效。' });
      return true;
    }
    try { send(200, await fetchConnectorCatalog()); }
    catch { send(503, { error: '无法读取正式版本。' }); }
    return true;
  }

  async function handle(req, url, body, send) {
    if (url.pathname === '/connector-update/open') {
      if (req.method !== 'POST') {
        send(405, { error: '此操作不可用。' });
        return true;
      }
      if (!body || Object.keys(body).length !== 1 || !['doubaoWork', 'storage'].includes(body.destination)) {
        send(400, { error: '未知的更新操作。' });
        return true;
      }
      try {
        await openUpdateDesktop(body.destination);
        send(200, { opened: true });
      } catch {
        send(503, { error: body.destination === 'storage' ? '请从系统设置打开存储空间。' : '请从电脑上打开豆包工作。' });
      }
      return true;
    }
    if (url.pathname === '/connector-update') {
      try {
        const starting = isStarting();
        const startupIssue = getStartupIssue();
        const receipt = status => ({
          ...status,
          updateProtocol: 2,
          canRepair: true,
          backgroundUpdate: canAutoUpdate(),
          ...((starting || startupIssue) && { installed: { version: VERSION, releaseManifestProtocol: 1 }, startupIssue }),
        });
        if (req.method === 'GET') {
          send(200, receipt(updater.status()));
          return true;
        }
        if (req.method !== 'POST') {
          send(405, { error: '此操作不可用。' });
          return true;
        }
        if (!body || typeof body.version !== 'string' || Object.keys(body).some(k => k !== 'version' && k !== 'recovery' && k !== 'automatic' && k !== 'repair')
          || (Object.hasOwn(body, 'repair') && (body.repair !== true || body.version !== VERSION || (body.automatic && !startupIssue)))
          || (Object.hasOwn(body, 'automatic') && (body.automatic !== true || port === 4332 || body.recovery))
          || (Object.hasOwn(body, 'recovery') && !validRecovery(body.recovery))) {
          send(400, { error: '更新请求无效。' });
          return true;
        }
        const { until } = getMaintenance();
        const busy = isClosing() || until > Date.now() || (!starting && hasActiveChats());
        send(202, receipt(updater.start(body.version, { ...body, busy })));
      } catch (error) {
        const { issue, userMessage, missingBytes } = publicUpdateFailure(error);
        send(409, { phase: 'failed', issue, error: userMessage, ...(missingBytes ? { missingBytes } : {}), updateProtocol: 2 });
      }
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/maintenance') {
      const { owner: maintenanceOwner, until: maintenanceUntil } = getMaintenance();
      if (body.active === false) {
        if (body.owner !== maintenanceOwner || body.instanceId !== instanceId) {
          send(409, { error: '维护许可不属于本实例或本次操作。' });
          return true;
        }
        setMaintenance(0, null);
        send(200, { maintenance: false });
        return true;
      }
      if (!validId(body.owner)) {
        send(400, { error: '维护操作标识无效。' });
        return true;
      }
      if (maintenanceUntil > Date.now() && maintenanceOwner !== body.owner) {
        send(409, { error: '另一个维护操作正在进行，请稍后重试。' });
        return true;
      }
      const starting = isStarting();
      if (!starting && hasActiveChats()) {
        send(409, { code: 'active_tasks', error: '仍有豆包任务运行，请完成任务，或在设计同桌插件中将其终止，再重试。' });
        return true;
      }
      // Check in the same turn as taking the lease so a follow-up always wins
      // during the grace period, even if it came from a different panel.
      if (!starting && body.update === true && updateIdleDelay(getChats())) {
        send(409, { code: 'active_tasks', error: '等待对话空闲后更新。' });
        return true;
      }
      const expiresAt = Date.now() + 60000;
      setMaintenance(expiresAt, body.owner);
      void invalidatePrewarm();
      send(200, { maintenance: true, expiresAt, instanceId, idleChecked: body.update === true });
      return true;
    }
    return false;
  }

  return { handleRelease, handle };
}
