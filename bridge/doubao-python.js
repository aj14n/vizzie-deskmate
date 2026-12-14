import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const windows = process.platform === 'win32';
const environmentExecutable = windows ? ['Scripts', 'python.exe'] : ['bin', 'python'];
const supportedMinors = [14, 13, 12];
const pythonDistributions = {
  'darwin-arm64': { target: 'aarch64-apple-darwin', size: 25660261, sha256: '2b0c3a141c5af9ea19383ecfc42fd52158e9ef74cfdaf5a18050534436bf27b1' },
  'win32-x64': { target: 'x86_64-pc-windows-msvc', size: 48616498, sha256: 'f8d22ea1ca7274e0f48910911c0082b5b0562b1dd254d1aafa56887a2b4eee10' },
};
export function pythonDistribution(platform) {
  if (!Object.hasOwn(pythonDistributions, platform)) return null;
  const distribution = pythonDistributions[platform];
  const filename = 'cpython-3.13.18%2B20261201-' + distribution.target + '-install_only.tar.gz';
  return { ...distribution, url: 'https://github.com/astral-sh/python-build-standalone/releases/download/20261201/' + filename };
}

const pythonRoot = root => path.join(root, 'python');
const pythonEnvironments = root => path.join(pythonRoot(root), 'environments');
async function installedRuntime(root) {
  const record = await fs.readFile(path.join(pythonRoot(root), 'current.json'), 'utf8').then(JSON.parse).catch(() => null);
  if (!record || !/^env-[A-Za-z0-9]{6}$/.test(record.environment) || !/^[a-f0-9]{64}$/.test(record.requirementsHash)) return null;
  const binary = path.join(pythonEnvironments(root), record.environment, 'venv', ...environmentExecutable);
  try {
    if (!(await fs.stat(binary)).isFile()) return null;
    await fs.access(binary, constants.X_OK);
    return { binary, requirementsHash: record.requirementsHash };
  } catch {
    return null;
  }
}

/** The installer publishes a completed environment with an atomic pointer. */
export async function installedPython(root) {
  if (!path.isAbsolute(root)) return null;
  return (await installedRuntime(root))?.binary ?? null;
}

function pythonCandidates() {
  const directories = (process.env.PATH || '').split(path.delimiter).filter(path.isAbsolute);
  if (process.platform === 'darwin') directories.push('/opt/homebrew/bin', '/usr/local/bin');
  if (windows && process.env.LOCALAPPDATA) {
    for (const minor of supportedMinors) directories.push(path.join(process.env.LOCALAPPDATA, 'Programs', 'Python', 'Python3' + minor));
  }
  const names = windows ? ['python.exe'] : ['python3', ...supportedMinors.map(minor => 'python3.' + minor)];
  return [...new Set(directories.flatMap(dir => names.map(name => path.join(dir, name))))].filter(file =>
    file !== '/usr/bin/python3' && !file.toLowerCase().includes('\\microsoft\\windowsapps\\'));
}

async function compatiblePython(candidates) {
  const machines = process.arch === 'arm64' ? ['arm64', 'aarch64'] : ['amd64', 'x86_64'];
  for (const binary of candidates) {
    if (!path.isAbsolute(binary)) continue;
    try {
      await fs.access(binary, constants.X_OK);
      const { stdout } = await exec(binary, ['-I', '-c',
        'import ensurepip,json,platform,sys,sysconfig; print(json.dumps([sys.implementation.name, *sys.version_info[:2], platform.machine().lower(), bool(sysconfig.get_config_var("Py_GIL_DISABLED"))]))',
      ], { timeout: 5000, windowsHide: true });
      const [implementation, major, minor, machine, freeThreaded] = JSON.parse(stdout);
      if (implementation === 'cpython' && major === 3 && supportedMinors.includes(minor) && machines.includes(machine) && !freeThreaded) return binary;
    } catch { /* A missing or incompatible executable does not prevent the managed fallback. */ }
  }
  return null;
}

async function extractPython(directory, preparedArchive) {
  const distribution = pythonDistribution(process.platform + '-' + process.arch);
  if (!distribution) throw Error('没有可用的 Python 3.12–3.14，也没有适用于当前平台的内置下载配置。');
  const archive = path.join(directory, 'python.tar.gz');
  let body;
  if (preparedArchive) body = createReadStream(preparedArchive);
  else {
    const response = await fetch(distribution.url, { signal: AbortSignal.timeout(180000) });
    if (!response.ok || !response.body || !response.url.startsWith('https://')) throw Error('无法下载本机 Python，请检查到 GitHub 的连接后重试安装。');
    body = response.body;
  }
  const hash = createHash('sha256');
  const bytes = await fs.open(archive, 'wx', 0o600);
  let length = 0;
  try {
    for await (const chunk of body) {
      length += chunk.byteLength;
      if (length > distribution.size) throw Error('本机 Python 下载大小与发行记录不一致。');
      hash.update(chunk);
      await bytes.writeFile(chunk);
    }
  } finally {
    await bytes.close();
  }
  if (length !== distribution.size || hash.digest('hex') !== distribution.sha256) throw Error('本机 Python 下载校验失败。');
  const tar = windows ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
  await exec(tar, ['-xzf', archive, '-C', directory], { timeout: 60000, windowsHide: true });
  await fs.rm(archive);
  return path.join(directory, 'python', ...(windows ? ['python.exe'] : ['bin', 'python3']));
}

async function verifyPackages(binary, versions) {
  const check = 'import sys,numpy; from PIL import Image; from importlib.metadata import version; sys.exit(0 if [version("Pillow"), version("numpy")] == sys.argv[1:] else 1)';
  return exec(binary, ['-I', '-c', check, ...versions], { timeout: 10000, windowsHide: true }).then(() => true, () => false);
}

export async function stagePythonRuntime(root, requirementsFile, { candidates = pythonCandidates(), prepared } = {}) {
  if (!path.isAbsolute(root)) throw Error('Python 环境目录必须是绝对路径。');
  const requirements = await fs.readFile(requirementsFile, 'utf8');
  const versions = ['Pillow', 'numpy'].map(name => requirements.match(new RegExp('^' + name + '==(\\d+\\.\\d+\\.\\d+)', 'mi'))?.[1]);
  if (versions.some(version => !version)) throw Error('发行包没有完整的团队图像依赖版本。');
  const requirementsHash = createHash('sha256').update(requirements).digest('hex');
  const current = await installedRuntime(root);
  if (current?.requirementsHash === requirementsHash && await verifyPackages(current.binary, versions)) return {binary:current.binary};

  await fs.mkdir(pythonEnvironments(root), { recursive: true, mode: 0o700 });
  const directory = await fs.mkdtemp(path.join(pythonEnvironments(root), 'env-'));
  const temporaryMarker = path.join(pythonRoot(root), `current-${randomUUID()}.json`);
  const venv = path.join(directory, 'venv');
  const binary = path.join(venv, ...environmentExecutable);
  const discard = async () => {
    await fs.rm(temporaryMarker, {force:true});
    await fs.rm(directory, {recursive:true,force:true});
  };
  const createVenv = python => exec(python, ['-I', '-m', 'venv', ...(prepared ? ['--without-pip'] : []), venv], { timeout: 60000, windowsHide: true });
  try {
    const system = prepared ? null : await compatiblePython(candidates);
    let created = false;
    if (system) {
      created = await createVenv(system).then(() => true, () => false);
      if (!created) await fs.rm(venv, { recursive: true, force: true });
    }
    let installer = binary;
    if (!created) {
      const bundled = await extractPython(directory, prepared?.pythonArchive);
      await createVenv(bundled);
      // The pinned distribution already contains pip. Avoid installing a second
      // copy in the isolated image environment just to unpack two local wheels.
      if (prepared) installer = bundled;
    }
    const index = prepared ? ['--no-index', '--find-links', prepared.wheelhouse] : ['--index-url', 'https://pypi.org/simple'];
    await exec(installer, ['-I', '-m', 'pip', '--isolated', ...(prepared ? ['--python', binary] : []),
      'install', '--no-input', '--disable-pip-version-check', ...(prepared ? ['--no-compile'] : []),
      ...index, '--require-hashes', '--only-binary=:all:', '--no-deps', '-r', requirementsFile,
    ], { timeout: 180000, windowsHide: true, env: { ...process.env, PIP_CONFIG_FILE: os.devNull } });
    if (!await verifyPackages(binary, versions)) throw Error('新环境无法导入发行包声明的 Pillow 与 NumPy。');
    await fs.writeFile(temporaryMarker, JSON.stringify({ environment: path.basename(directory), requirementsHash }), { mode: 0o600, flag: 'wx' });
    return { binary, activate:() => fs.rename(temporaryMarker, path.join(pythonRoot(root), 'current.json')), discard };
  } catch (error) {
    await discard().catch(() => {});
    throw Error(prepared ? '无法从准备包启用图像环境。请重新获取适用本机的安装包。'
      : '无法准备团队图像脚本的本机 Python 环境。请检查 PyPI 与 GitHub 的连接后重试安装。', { cause: error });
  }
}

export async function preparePythonRuntime(root, requirementsFile, options) {
  const prepared = await stagePythonRuntime(root, requirementsFile, options);
  try {
    await prepared.activate?.();
    return prepared.binary;
  } catch (error) {
    await prepared.discard?.();
    throw error;
  }
}
