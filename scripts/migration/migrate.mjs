import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fetchConnectorCatalog } from '../../bridge/doubao-update-proof.js';
import { hasNewerRelease } from '../../src/doubao-updates.js';
import { prepareConnectorRelease, prepareLocalConnectorRelease } from '../../bridge/doubao-release-download.js';
import { publicUpdateFailure, updateFailure } from '../../bridge/doubao-update-issues.js';
import { loginForUpdate } from '../../bridge/doubao-update-login.js';
import { installVerifiedRelease, verifiedInstallation } from '../connector-install-client.mjs';
import { ownsService } from '../doubao-activation.mjs';
import { portOpen, service as manageService, withServiceLock } from '../doubao-service.js';
import { ask, chooseArchive, offerRepair, recoveryAction } from './dialogs.mjs';

const helper = fileURLToPath(new URL('../../', import.meta.url));
const config = JSON.parse(await fs.readFile(path.join(helper, 'target.json'), 'utf8'));
const base = process.env.VIZZIE_INSTALL_ROOT || (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Vizzie Deskmate')
  : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vizzie Deskmate'));

// A missing OS job can be restored without the network. Never restart a
// listener that came back while the user was opening the helper.
async function restoreService(installed) {
  const {data:root,port,label,binary,release,version} = installed;
  if (await portOpen(port)) return;
  await withServiceLock(port, async maintenanceGuard => {
    const current = JSON.parse(await fs.readFile(path.join(base,'installation.json'),'utf8'));
    if (current.release !== release || await portOpen(port)) return;
    const registration = await fs.readFile(path.join(root,'service-installation.json'),'utf8').then(JSON.parse).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (registration && !await ownsService(installed,registration)) throw updateFailure('repair');
    await Promise.all([path.join(release,'bridge','doubao-server.js'), binary].map(file => fs.access(file)));
    await manageService('install', {root,port,label,binary,releaseDirectory:release,expectedVersion:version,maintenanceGuard});
  });
}

async function migrate() {
  let installed;
  try { installed = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8')); }
  catch { throw updateFailure('repair'); }
  if (config.approval) {
    // Only the local helper sees the pairing token. The download contains
    // the public challenge, never the verifier kept by the requesting panel.
    const {challenge, expiresAt, port} = config.approval;
    if (!/^[a-f0-9]{64}$/.test(challenge) || port !== installed.port || !Number.isInteger(port) ||
        !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) throw Error('请重新发起授权。');
    if (ask('仅当你刚刚在 Figma 中点击了「重新授权」时，才允许设计同桌连接本机豆包并访问对话。','允许连接','取消') !== '允许连接') return;
    if (Date.now() >= expiresAt) throw Error('请重新发起授权。');
    const token = (await fs.readFile(path.join(installed.data, 'pairing-token'), 'utf8')).trim();
    const response = await fetch('http://127.0.0.1:' + port + '/setup/approve', {
      method:'POST', redirect:'error', signal:AbortSignal.timeout(5000),
      headers:{ Authorization:'Bearer ' + token, 'Content-Type':'application/json' },
      body:JSON.stringify({challenge}),
    });
    if (!response.ok || !(await response.json()).approved) throw Error('连接授权未完成。');
    console.log('已允许连接，请返回设计同桌。');
    return;
  }
  if (config.repair) {
    if (config.repair.port !== installed.port) throw updateFailure('repair');
    try {
      await restoreService(installed);
      await verifiedInstallation(base, installed.data, installed.version);
      console.log('连接已恢复，请返回设计同桌。');
      return;
    } catch { /* Reinstall the verified release below. */ }
  }
  // The legacy connector cannot supply a version without contacting the REST API.
  if (config.version === 'latest') {
    const { connector } = await fetchConnectorCatalog();
    if (!connector) throw updateFailure('release_changed');
    config.version = connector.version;
  }
  if (!hasNewerRelease(installed.version, config.version)) {
    if (installed.version === config.version) {
      try { await verifiedInstallation(base, installed.data, config.version); console.log('已经是这个版本，请返回设计同桌插件。'); return; }
      catch { /* Install the same verified release again to repair a broken service. */ }
    } else { console.log('请从设计同桌插件的连接设置重新获取适合当前版本的更新助手。'); return; }
  }
  const service = await fs.readFile(path.join(installed.data, 'service-installation.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  if (service.environmentPath) process.env.PATH = service.environmentPath;
  let stage;
  const details = {currentVersion:installed.version,targetVersion:config.version};
  let selectArchive = config.selectArchive === true;
  let action = selectArchive ? 'select' : 'download';
  let directory, previousIssue, count = 0;
  try {
    while (action) {
      try {
        stage ??= await fs.mkdtemp(path.join(base, 'migration-'));
        if (action === 'doubao_login') await loginForUpdate(installed.binary);
        if (action === 'select') {
          selectArchive = true;
          const file = chooseArchive();
          if (!file) return;
          directory = await prepareLocalConnectorRelease(config.version, stage, file);
        } else if (!directory) {
          selectArchive = false;
          console.log('正在取得正式连接器 ' + config.version + '。');
          directory = await prepareConnectorRelease(config.version, stage);
        }
        await installVerifiedRelease(directory, base, installed, phase => {
          console.log(phase === 'waiting' ? '正在等设计任务结束。如果任务需要你确认，请回到插件处理。' : '正在安装…');
        });
        await verifiedInstallation(base, installed.data, config.version);
        console.log('更新完成。回到设计同桌插件即可继续使用。');
        return;
      } catch (error) {
        const problem = publicUpdateFailure(error);
        count = problem.issue === previousIssue ? count + 1 : 1;
        previousIssue = problem.issue;
        if (problem.issue === 'package_invalid' && directory) {
          await fs.rm(directory,{recursive:true,force:true}).catch(() => {});
          directory = undefined;
        }
        action = await recoveryAction(problem, details, count);
        if (action === 'retry' && !directory && selectArchive) action = 'select';
        if (action === 'select' || action === 'download') directory = undefined;
      }
    }
  } finally { if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {}); }
}

migrate().catch(async error => {
  if (config.approval) {
    console.error('请返回设计同桌，重新发起授权。');
    process.exitCode = 1;
    return;
  }
  const problem = publicUpdateFailure(error);
  console.error(problem.userMessage);
  await offerRepair({targetVersion:config.version,issue:problem.issue});
  process.exitCode = 1;
});
