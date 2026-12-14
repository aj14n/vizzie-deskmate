import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const hex = /^[a-f0-9]{64}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const invalid = () => Error('首次安装准备包不完整或校验不符。请重新获取适用本机的正式安装包。');
const isPath = name => typeof name === 'string' && name.length <= 240
  && name.split('/').every(part => !!part && part !== '.' && part !== '..' && /^[\w.@+-]+$/.test(part));

export const nodePath = platform => platform === 'win32' ? 'node/node.exe' : 'node/bin/node';

async function metadata(source, expected, platform) {
  const directory = path.join(source, 'prepared');
  const entries = await fs.readFile(path.join(directory, 'runtime.json'));
  const digest = hash(entries);
  if (expected && digest !== expected) throw invalid();
  const record = JSON.parse(entries);
  const files = record?.files;
  if (record?.schema !== 1 || record.platform !== platform
    || record.lockSha256 !== hash(await fs.readFile(path.join(source, 'package-lock.json')))
    || record.requirementsSha256 !== hash(await fs.readFile(path.join(source, 'scripts', 'doubao-python-requirements.txt')))
    || !files || Array.isArray(files) || Object.keys(files).length > 6000
    || !files[nodePath(platform.split('-')[0])] || !files['production.zip']
    || !files['python.tar.gz'] || !Array.isArray(record.wheels) || record.wheels.length !== 2
    || record.wheels.some(name => !/^wheels\/[\w.+-]+\.whl$/.test(name) || !files[name])
    || Object.entries(files).some(([name, digest]) => !isPath(name) || !hex.test(digest))) throw invalid();
  return { directory, digest, files, wheels: record.wheels };
}

async function verifiedFile(directory, relative, expected) {
  const filename = path.join(directory, relative);
  const stat = await fs.lstat(filename);
  if (!stat.isFile() || await fs.realpath(filename) !== filename) throw invalid();
  const bytes = await fs.readFile(filename);
  if (hash(bytes) !== expected) throw invalid();
  return bytes;
}

export async function preparedDependencies(source, expected, platform = process.platform + '-' + process.arch) {
  if (!expected) return null;
  if (!hex.test(expected)) throw invalid();
  const prepared = await metadata(await fs.realpath(source), expected, platform);
  for (const relative of ['production.zip', 'python.tar.gz', ...prepared.wheels]) {
    await verifiedFile(prepared.directory, relative, prepared.files[relative]);
  }
  return {
    productionArchive: path.join(prepared.directory, 'production.zip'),
    pythonArchive: path.join(prepared.directory, 'python.tar.gz'),
    wheelhouse: path.join(prepared.directory, 'wheels'),
  };
}

export async function stagePreparedNode(source, base, platform = process.platform + '-' + process.arch) {
  const prepared = await metadata(await fs.realpath(source), undefined, platform);
  const relativeNode = nodePath(platform.split('-')[0]);
  const parent = path.join(base, 'prepared-runtimes');
  await fs.mkdir(parent, { recursive: true, mode: 0o700 });
  const target = path.join(await fs.realpath(parent), prepared.digest);
  const nodeFiles = Object.entries(prepared.files).filter(([name]) => name.startsWith('node/'));

  // npm contains thousands of small files. Bound open handles and wait for
  // every in-flight write before cleaning up a failed staging directory.
  async function processFiles(directory, staging = false) {
    for (let i = 0; i < nodeFiles.length; i += 16) {
      const batch = await Promise.allSettled(nodeFiles.slice(i, i + 16).map(async ([name, digest]) => {
        const bytes = await verifiedFile(staging ? prepared.directory : directory, name, digest);
        if (!staging) return;
        const output = path.join(directory, name);
        await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
        await fs.writeFile(output, bytes, { flag: 'wx', mode: name === relativeNode ? 0o700 : 0o600 });
      }));
      const failed = batch.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    }
  }

  const exists = await fs.lstat(target).then(stat => {
    if (!stat.isDirectory()) throw invalid();
    return true;
  }).catch(error => { if (error.code === 'ENOENT') return false; throw error; });
  if (exists) await processFiles(target);
  else {
    const staged = await fs.mkdtemp(path.join(path.dirname(target), '.staging-'));
    try {
      await processFiles(staged, true);
      await fs.rename(staged, target).catch(async error => {
        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code)) throw error;
        await processFiles(target);
      });
    } finally {
      await fs.rm(staged, { recursive: true, force: true });
    }
  }
  return { node: path.join(target, relativeNode), digest: prepared.digest };
}

async function main(args) {
  const source = fileURLToPath(new URL('../../', import.meta.url));
  const base = process.env.VIZZIE_INSTALL_ROOT || (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Vizzie Deskmate')
    : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vizzie Deskmate'));
  if (!path.isAbsolute(base)) throw invalid();
  const { node, digest } = await stagePreparedNode(source, base);
  const child = spawn(node, [path.join(source, 'scripts', 'setup', 'first-install.mjs'), ...args], {
    cwd: source, stdio: 'inherit', windowsHide: true,
    env: {
      ...process.env,
      PATH: [path.dirname(node), process.env.PATH].filter(Boolean).join(path.delimiter),
      VIZZIE_PREPARED_RUNTIME: digest,
    },
  });
  process.exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => resolve(code ?? 1));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
