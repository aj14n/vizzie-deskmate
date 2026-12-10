import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { isUpdateIssue, publicUpdateFailure, updateFailure } from '../bridge/doubao-update-issues.js';

export async function installVerifiedRelease(directory, base, installation, phase, requestId) {
  const proof = await fs.readFile(directory + '.proof.json', 'utf8');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(directory, 'scripts', 'install-doubao.mjs'), 'update'], {
      cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, VIZZIE_INSTALL_ROOT: base, VIZZIE_DOUBAO_DATA: installation.data,
        VIZZIE_DOUBAO_BIN: installation.binary, VIZZIE_DOUBAO_PORT: String(installation.port),
        VIZZIE_DOUBAO_SERVICE_LABEL: installation.label, VIZZIE_UPDATE_WAIT: '1', VIZZIE_UPDATE_PROOF: proof, VIZZIE_UPDATE_REQUEST_ID: requestId || '' },
    });
    let failure, progressError;
    const lines = createInterface({ input: child.stdout });
    lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!message) return;
      if (isUpdateIssue(message.updateError) || message.updateError === 'release_unavailable')
        failure = publicUpdateFailure(message);
      if (message.updatePhase === 'waiting' || message.updatePhase === 'installing') {
        try { phase(message.updatePhase); }
        catch (error) { progressError = error; }
      }
    });
    child.once('error', error => reject(publicUpdateFailure(error)));
    child.once('close', code => {
      if (code === 0) return progressError ? reject(progressError) : resolve();
      reject(failure || updateFailure(code === 4 ? 'doubao_login' : 'local_problem'));
    });
  });
}

export async function verifiedInstallation(base, root, version) {
  const installed = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8'));
  if (installed.version !== version || await fs.realpath(installed.data) !== await fs.realpath(root)) throw Error('安装记录尚未切换。');
  try {
    const response = await fetch('http://127.0.0.1:' + installed.port + '/health', { redirect:'error', signal:AbortSignal.timeout(5000) });
    const health = await response.json();
    if (!response.ok || health.product !== 'vizzie-deskmate' || !health.connected || health.version !== version)
      throw updateFailure('local_problem');
  } catch { throw updateFailure('local_problem'); }
}
