import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readUpdate, recordUpdate } from '../bridge/doubao-connector-update.js';
import { prepareConnectorRelease } from '../bridge/doubao-release-download.js';
import { loginForUpdate } from '../bridge/doubao-update-login.js';
import { publicUpdateFailure, updateFailure } from '../bridge/doubao-update-issues.js';

import { installVerifiedRelease, verifiedInstallation } from './connector-install-client.mjs';

// The script and installation marker belong to the currently paired installation.
export async function runUpdate(base, root, id, { prepare = prepareConnectorRelease, install = installVerifiedRelease, verify = verifiedInstallation, login = loginForUpdate } = {}) {
  const request = readUpdate(root);
  if (request.id !== id || !['preparing', 'waiting'].includes(request.phase)) return;
  const record = changes => recordUpdate(root, id, changes);
  record({});
  const heartbeat = setInterval(() => {
    try { record({}); }
    catch { clearInterval(heartbeat); }
  }, 10000);
  heartbeat.unref();
  let stage;
  try {
    const installed = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8'));
    if (await fs.realpath(installed.data) !== await fs.realpath(root)) throw Error('安装目录不匹配。');
    const service = await fs.readFile(path.join(root, 'service-installation.json'), 'utf8').then(JSON.parse).catch(error => {
      if (error.code === 'ENOENT') throw updateFailure('uninstalled');
      throw error;
    });
    if (service.environmentPath) process.env.PATH = service.environmentPath;
    stage = await fs.mkdtemp(path.join(base, 'update-'));
    if (request.recovery?.issue === 'doubao_login') await login(installed.binary);
    const directory = await prepare(request.version, stage);
    record({});
    await install(directory, base, installed, phase => record({ phase }), id);
    await verify(base, root, request.version);
    record({ phase: 'done' });
  } catch (error) {
    const {issue,userMessage,missingBytes} = publicUpdateFailure(error);
    if (issue === 'disk_full' && stage) {
      await fs.rm(stage, {recursive:true,force:true}).catch(() => {});
      stage = null;
    }
    record({phase:'failed',issue,error:userMessage,...(missingBytes ? {missingBytes} : {})});
  } finally {
    clearInterval(heartbeat);
    if (stage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  runUpdate(...process.argv.slice(2)).catch(() => { process.exitCode = 1; });
}
