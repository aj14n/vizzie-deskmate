import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { readBytes } from '../bridge/doubao-update-proof.js';
import { sha256, zipFiles } from './release-archive.mjs';

export const nodeVersion = '24.14.0';
// Pinned from nodejs.org/dist/v24.14.0/SHASUMS256.txt, independently of VD.
const distributions = {
  'darwin-arm64': {
    target: 'darwin-arm64',
    executable: '20a18709f0154d668f1bd6f6ea8c2a7ae001447b4b2c339732f22e57a8767a55',
    extension: 'tar.xz',
    sha256: '448f01d4dfa5a21d280cfbacf00abc22b51aad52f38db0f4886e0e5d00df541d',
  },
  'win32-x64': {
    target: 'win-x64',
    executable: '63c259c81e5d472b5f11c8d506070130cb04a1ecf84b80377a34ed6ec9048088',
    extension: 'zip',
    sha256: '313fa40c0d7b18575821de8cb17483031fe07d95de5994f6f435f3b345f85c66',
  },
};

export const nodeExecutableSha256 = (platform) => distributions[platform]?.executable;

export async function buildNodeArchive(platform) {
  const distribution = distributions[platform];
  if (!distribution) throw Error('不支持的 Node 平台。');
  const directory = 'node-v' + nodeVersion + '-' + distribution.target;
  const archive = directory + '.' + distribution.extension;
  const response = await fetch('https://nodejs.org/dist/v' + nodeVersion + '/' + archive, {
    redirect: 'error',
    signal: AbortSignal.timeout(300000),
  });
  if (!response.ok || !response.body) throw Error('无法下载指定 Node。');
  const bytes = await readBytes(response, 64 * 1024 * 1024, false);
  if (sha256(bytes) !== distribution.sha256) throw Error('Node 官方压缩包摘要不匹配。');
  let node, license;
  const name = platform === 'win32-x64' ? 'node.exe' : 'node';
  if (platform === 'win32-x64') {
    const zip = await JSZip.loadAsync(bytes);
    [node, license] = await Promise.all(
      ['node.exe', 'LICENSE'].map((file) => zip.file(directory + '/' + file).async('nodebuffer'))
    );
  } else {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-node-'));
    try {
      const file = path.join(scratch, archive);
      await fs.writeFile(file, bytes);
      await promisify(execFile)(
        'tar',
        ['-xf', file, '-C', scratch, directory + '/bin/node', directory + '/LICENSE'],
        { timeout: 60000 }
      );
      [node, license] = await Promise.all(
        ['bin/node', 'LICENSE'].map((file) => fs.readFile(path.join(scratch, directory, file)))
      );
    } finally {
      await fs.rm(scratch, { recursive: true, force: true });
    }
  }
  const executableSha256 = sha256(node);
  if (executableSha256 !== distribution.executable) throw Error('Node 可执行文件摘要不匹配。');
  return {
    bytes: await zipFiles({ [name]: node, LICENSE: license }),
    executableSha256,
  };
}
