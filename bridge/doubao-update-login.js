import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { doubaoCommand } from './doubao-command.js';
import { publicUpdateFailure, updateFailure } from './doubao-update-issues.js';

const run = promisify(execFile);
const png = Buffer.from('89504e470d0a1a0a', 'hex');

async function openLoginImage(filename, show) {
  if (!path.isAbsolute(filename) || path.extname(filename).toLowerCase() !== '.png') throw updateFailure('doubao_login');
  const info = await fs.lstat(filename);
  if (!info.isFile() || info.size < png.length || info.size > 4 * 1024 * 1024 ||
      (process.getuid && info.uid !== process.getuid())) throw updateFailure('doubao_login');
  const file = await fs.open(filename, 'r');
  try {
    const signature = Buffer.alloc(png.length);
    const { bytesRead } = await file.read(signature, 0, png.length, 0);
    if (bytesRead !== png.length || !signature.equals(png)) throw updateFailure('doubao_login');
  } finally { await file.close(); }
  await show(filename);
}

async function systemViewer(filename) {
  const options = { windowsHide:true, timeout:10000, maxBuffer:4096 };
  if (process.platform === 'darwin') return run('/usr/bin/open', ['-a','Preview',filename], options);
  if (process.platform === 'win32') return run('powershell.exe', ['-NoProfile','-NonInteractive','-Command',
    'Start-Process -ErrorAction Stop -FilePath $env:VIZZIE_LOGIN_PNG'], { ...options, env:{ ...process.env, VIZZIE_LOGIN_PNG:filename } });
  throw updateFailure('local_problem');
}

// Invoked only after an explicit login click. The official CLI owns the QR
// image and removes it after login. Its raw output never enters a receipt.
export async function loginForUpdate(binary, { launch = spawn, show = systemViewer } = {}) {
  const command = doubaoCommand(binary, ['login','--qr=png']);
  await new Promise((resolve, reject) => {
    const child = launch(command.file, command.args, { windowsHide:true, timeout:300000, stdio:['ignore','pipe','pipe'] });
    let showing = Promise.resolve(), lastImage;
    const onLine = line => {
      if (!line.startsWith('QR_IMAGE=')) return;
      const filename = line.slice('QR_IMAGE='.length).trim();
      if (filename === lastImage) return;
      lastImage = filename;
      showing = showing.then(() => openLoginImage(filename,show));
      showing.catch(() => { child.kill(); });
    };
    for (const stream of [child.stdout,child.stderr]) createInterface({input:stream}).on('line',onLine);
    child.once('error', error => reject(publicUpdateFailure(error)));
    child.once('close', code => showing.then(
      () => code === 0 ? resolve() : reject(updateFailure('doubao_login')),
      () => reject(updateFailure('doubao_login')),
    ));
  });
}
