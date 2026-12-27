import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const systemRoot =
  process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Vizzie Deskmate')
    : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vizzie Deskmate');
export const defaultLabel = 'com.vizzie.deskmate.doubao';
export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const platform = process.platform + '-' + process.arch;
export const tar =
  process.platform === 'win32'
    ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe')
    : '/usr/bin/tar';

export async function optional(read) {
  try {
    return await read;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export async function readRecord(file) {
  return JSON.parse(await optional(fs.readFile(file, 'utf8')));
}

// Never replace a usable marker with a partial write. Flush before publishing it.
export async function writeFile(file, contents, options = {}) {
  const temporary = file + '.' + randomUUID() + '.next';
  try {
    await fs.writeFile(temporary, contents, { mode: 0o600, flag: 'wx', flush: true, ...options });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true });
  }
}

export const writeRecord = (file, record) => writeFile(file, JSON.stringify(record, null, 2));

export async function privateDirectory(dir) {
  if (!path.isAbsolute(dir)) throw Error('需要绝对路径。');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(dir);
  if (
    !info.isDirectory() ||
    (process.platform !== 'win32' && (info.uid !== process.getuid() || info.mode & 0o022))
  ) {
    throw Error('安装目录不安全。');
  }
  return dir;
}

export async function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !path.isAbsolute(a) || !path.isAbsolute(b))
    return false;
  if (!path.relative(a, b)) return true;
  const [source, target] = await Promise.all([optional(fs.realpath(a)), optional(fs.realpath(b))]);
  return source !== null && target !== null && !path.relative(source, target);
}
