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
import { chooseArchive, offerRepair, recoveryAction } from './dialogs.mjs';

const helper = fileURLToPath(new URL('../../', import.meta.url));
const config = JSON.parse(await fs.readFile(path.join(helper, 'target.json'), 'utf8'));
const base = process.env.VIZZIE_INSTALL_ROOT || (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Vizzie Deskmate')
  : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vizzie Deskmate'));

async function migrate() {
  let installed;
  try { installed = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8')); }
  catch { throw updateFailure('repair'); }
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
  const problem = publicUpdateFailure(error);
  console.error(problem.userMessage);
  await offerRepair({targetVersion:config.version,issue:problem.issue});
  process.exitCode = 1;
});
