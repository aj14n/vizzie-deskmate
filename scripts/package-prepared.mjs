import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import JSZip from 'jszip';
import { VERSION } from '../bridge/doubao-version.js';
import { pythonDistribution } from '../bridge/doubao-python.js';
import { readPanel, writeArtifactDirectory } from './figma-prepare.mjs';
import { connectorArchive } from './package-doubao.mjs';
import { json, sha256, zipFiles } from './release-archive.mjs';
import { nodePath } from './setup/prepared-runtime.mjs';

const exec = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));
const nodeVersion = '24.14.0';
// nodejs.org/dist/v24.14.0/SHASUMS256.txt
const distributions = {
  'darwin-arm64': { target: 'darwin-arm64', extension: 'tar.xz', sha256: '448f01d4dfa5a21d280cfbacf00abc22b51aad52f38db0f4886e0e5d00df541d', wheel: 'macosx_11_0_arm64' },
  'win32-x64': { target: 'win-x64', extension: 'zip', sha256: '313fa40c0d7b18575821de8cb17483031fe07d95de5994f6f435f3b345f85c66', wheel: 'win_amd64' },
};
const tar = process.platform === 'win32'
  ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

async function download(url, maxBytes, digest) {
  if (!url.startsWith('https://')) throw Error('准备包子制品必须从 HTTPS 获取。');
  const response = await fetch(url, { signal: AbortSignal.timeout(600000) });
  if (!response.ok || !response.body || !response.url.startsWith('https://')) throw Error('准备包下载失败：HTTP ' + response.status + ' ' + url);
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw Error('准备包子制品超过下载上限。');
    chunks.push(chunk);
  }
  const contents = Buffer.concat(chunks);
  if (digest && sha256(contents) !== digest) throw Error('准备包子制品校验失败：' + url);
  return contents;
}

async function walkFiles(directory, prefix, files) {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const file = path.join(directory, entry.name);
    const name = prefix + '/' + entry.name;
    if (entry.isDirectory()) await walkFiles(file, name, files);
    else if (entry.isFile()) files[name] = await fs.readFile(file);
    else throw Error('准备包运行时包含非普通文件：' + name);
  }
}

async function nodeFiles(scratch, platform, distribution) {
  const dirname = 'node-v' + nodeVersion + '-' + distribution.target;
  const filename = dirname + '.' + distribution.extension;
  const bytes = await download('https://nodejs.org/dist/v' + nodeVersion + '/' + filename, 64 * 1024 * 1024, distribution.sha256);
  const executable = nodePath(platform.split('-')[0]);
  const npmDirectory = platform === 'win32-x64' ? 'node_modules/npm' : 'lib/node_modules/npm';
  if (distribution.extension === 'zip') {
    const zip = await JSZip.loadAsync(bytes);
    const selected = Object.values(zip.files).filter(file => !file.dir &&
      (file.name === dirname + '/node.exe' || file.name === dirname + '/LICENSE'
        || file.name.startsWith(dirname + '/' + npmDirectory + '/')));
    return Object.fromEntries(await Promise.all(selected.map(async file =>
      ['node/' + file.name.slice(dirname.length + 1), await file.async('nodebuffer')])));
  }
  const archive = path.join(scratch, filename);
  await fs.writeFile(archive, bytes);
  await exec(tar, ['-xf', archive, '-C', scratch, dirname + '/bin/node', dirname + '/LICENSE', dirname + '/' + npmDirectory], { timeout: 60000 });
  const unpacked = path.join(scratch, dirname);
  const files = {
    [executable]: await fs.readFile(path.join(unpacked, 'bin', 'node')),
    'node/LICENSE': await fs.readFile(path.join(unpacked, 'LICENSE')),
  };
  await walkFiles(path.join(unpacked, npmDirectory), 'node/' + npmDirectory, files);
  return files;
}

async function productionArchive(scratch, files) {
  const directory = path.join(scratch, 'production');
  await fs.mkdir(directory);
  await Promise.all(['package.json', 'package-lock.json'].map(name => fs.writeFile(path.join(directory, name), files[name])));
  const lock = JSON.parse(files['package-lock.json']);
  if (Object.values(lock.packages).some(pkg => pkg.os || pkg.cpu || pkg.libc || pkg.hasInstallScript)) {
    throw Error('生产依赖含需要按平台安装的条目，无法复用同一准备过程。');
  }
  if (!process.env.npm_execpath) throw Error('请通过 npm run package:prepared 构建准备包。');
  await exec(process.execPath, [process.env.npm_execpath, 'ci', '--omit=dev', '--ignore-scripts', '--no-bin-links',
    '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org/'], { cwd: directory, timeout: 180000 });
  const dependencies = {};
  await walkFiles(path.join(directory, 'node_modules'), 'node_modules', dependencies);
  return zipFiles(dependencies);
}

async function pythonFiles(platform, wheelTag, requirements) {
  const distribution = pythonDistribution(platform);
  const locked = requirements.toString('utf8').split(/\r?\n\s*\r?\n/).map(block => {
    const version = block.match(/^([\w.-]+)==([\d.]+)(?:\s|$)/m);
    return version && { name: version[1], version: version[2], hashes: [...block.matchAll(/--hash=sha256:([a-f0-9]{64})/g)].map(match => match[1]) };
  }).filter(Boolean);
  if (locked.length !== 2) throw Error('准备包需要已锁定的 Pillow 和 NumPy。');
  const [archive, ...wheels] = await Promise.all([
    download(distribution.url, distribution.size, distribution.sha256),
    ...locked.map(async ({ name, version, hashes }) => {
      const entries = JSON.parse(await download('https://pypi.org/pypi/' + name + '/' + version + '/json', 1024 * 1024));
      const wheel = entries.urls.find(file => file.filename.endsWith('-cp313-cp313-' + wheelTag + '.whl')
        && hashes.includes(file.digests.sha256) && !file.yanked && file.url.startsWith('https://files.pythonhosted.org/'));
      if (!wheel) throw Error('未找到匹配锁文件的 ' + name + ' 平台 wheel。');
      return ['wheels/' + wheel.filename, await download(wheel.url, wheel.size, wheel.digests.sha256)];
    }),
  ]);
  if (archive.length !== distribution.size) throw Error('Python 下载大小与锁定发行记录不符。');
  return { files: { 'python.tar.gz': archive, ...Object.fromEntries(wheels) }, wheels: wheels.map(([name]) => name) };
}

export async function buildPreparedArchive(platform, panel) {
  if (!Object.hasOwn(distributions, platform)) throw Error('准备包平台必须为 darwin-arm64 或 win32-x64。');
  const distribution = distributions[platform];
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-prepared-'));
  try {
    const connector = await JSZip.loadAsync(await connectorArchive(panel));
    const ordinary = Object.fromEntries(await Promise.all(Object.values(connector.files).filter(file => !file.dir)
      .map(async file => [file.name, await file.async('nodebuffer')])));
    const [node, production, python] = await Promise.all([
      nodeFiles(scratch, platform, distribution),
      productionArchive(scratch, ordinary),
      pythonFiles(platform, distribution.wheel, ordinary['scripts/doubao-python-requirements.txt']),
    ]);
    const prepared = { ...node, 'production.zip': production, ...python.files };
    const hashes = Object.fromEntries(Object.entries(prepared).map(([name, bytes]) => [name, sha256(bytes)]));
    const executable = nodePath(platform.split('-')[0]);
    if (!hashes[executable]) throw Error('Node.js 发行包缺少目标可执行文件。');
    prepared['runtime.json'] = json({
      schema: 1, platform, nodeVersion, requirementsSha256: sha256(ordinary['scripts/doubao-python-requirements.txt']),
      lockSha256: sha256(ordinary['package-lock.json']), wheels: python.wheels, files: hashes,
    });
    prepared['node.sha256'] = Buffer.from(hashes[executable] + '\n');
    return zipFiles({
      ...ordinary,
      ...Object.fromEntries(Object.entries(prepared).map(([name, bytes]) => ['prepared/' + name, bytes])),
    });
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

async function main(platform) {
  const panel = await readPanel(path.join(root, 'public-doubao'));
  const bytes = await buildPreparedArchive(platform, panel);
  const name = 'vizzie-deskmate-first-use-' + VERSION + '-' + platform;
  const archiveName = name + '.zip';
  const dist = path.join(root, 'dist-doubao');
  await fs.mkdir(dist, { recursive: true });
  const directory = await writeArtifactDirectory(dist, name, {
    [archiveName]: bytes,
    SHA256SUMS: Buffer.from(sha256(bytes) + '  ' + archiveName + '\n'),
  });
  console.log(JSON.stringify({ archive: path.join(directory, archiveName), platform, bytes: bytes.length, sha256: sha256(bytes) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
