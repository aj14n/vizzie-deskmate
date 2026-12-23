import fs from 'node:fs/promises';
import path from 'node:path';
import { updateFailure } from '../../bridge/doubao-update-issues.js';
import { ownsService } from '../doubao-activation.mjs';
import { portOpen, service as manageService, withServiceLock } from '../doubao-service.js';

// A missing OS job can be restored without the network. Never restart a
// listener that came back while the user was opening the helper.
export async function restoreService(base, installed) {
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
