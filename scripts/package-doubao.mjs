import fs from 'node:fs/promises';
import ts from 'typescript';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { VERSION } from '../bridge/doubao-version.js';
import { connectorName } from '../bridge/doubao-update-proof.js';
import { assertPublicBuildEnvironment, noticeFiles, readArtifacts } from './figma-prepare.mjs';
import { json, sha256, zipFiles } from './release-archive.mjs';

const root = path.resolve(import.meta.dirname, '..');
export const connectorArchiveName = connectorName(VERSION);

const scripts = [
  'scripts/doubao-activation.mjs',
  'scripts/doubao-cli.mjs',
  'scripts/doubao-files.mjs',
  'scripts/doubao-service.js',
  'scripts/install-doubao.mjs',
  'scripts/run-connector-update.mjs',
  'scripts/setup/first-install.mjs',
  'scripts/setup/migration-control.mjs',
  'scripts/setup/prepared-runtime.mjs',
  'scripts/setup/start-connector.sh',
  'scripts/setup/start-connector.ps1',
  'scripts/agent-runtime/package.json',
  'scripts/agent-runtime/package-lock.json',
];

export async function archiveDependencies(directory) {
  const files = {};
  const entries = await fs.readdir(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw Error('生产依赖含非普通文件。');
    const file = path.join(entry.parentPath, entry.name);
    const name = 'node_modules/' + path.relative(directory, file).split(path.sep).join('/');
    // Ship the published JavaScript, package metadata and notices. Exclude
    // development sources, maps and sample programs from the runtime archive.
    if (entry.name === '.jekyll-metadata' || /\.(?:[cm]?ts|[cm]?[jt]s\.map)$/.test(name) ||
        /\/(?:test|tests|examples|benchmarks)\/.*\.[cm]?js$/.test(name)) continue;
    const bytes = await fs.readFile(file);
    assertPublicContent(name, bytes.toString('utf8'));
    files[name] = bytes;
  }
  return zipFiles(Object.fromEntries(Object.keys(files).sort().map(name => [name, files[name]])));
}

export async function productionArchive(pkg, lock) {
  if (
    Object.values(lock.packages).some(
      (item) => item.os || item.cpu || item.libc || item.hasInstallScript
    )
  ) {
    throw Error('生产依赖含平台限定或安装脚本，请先检查兼容性。');
  }
  const npm =
    process.env.npm_execpath ||
    path.resolve(
      path.dirname(process.execPath),
      process.platform === 'win32'
        ? 'node_modules/npm/bin/npm-cli.js'
        : '../lib/node_modules/npm/bin/npm-cli.js'
    );
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-production-'));
  try {
    await fs.writeFile(path.join(directory, 'package.json'), json(pkg));
    await fs.writeFile(path.join(directory, 'package-lock.json'), json(lock));
    await promisify(execFile)(
      process.execPath,
      [
        npm,
        'ci',
        '--omit=dev',
        '--ignore-scripts',
        '--no-bin-links',
        '--prefer-offline',
        '--no-audit',
        '--no-fund',
        '--registry=https://registry.npmjs.org/',
      ],
      { cwd: directory, timeout: 180000 }
    );
    return await archiveDependencies(path.join(directory, 'node_modules'));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

function assertPublicContent(name, text) {
  const forbidden =
    /(?:ghp_|github_pat_)[A-Za-z0-9_]{20,}|(?:\/Users\/|[A-Za-z]:\\Users\\)[^/\\\s]+[\/\\]|https?:\/\/[^/\s]*\.(?:byted|bytedance)\.org/;
  // A parser may compare input with a literal PEM header. Keep the stricter
  // header-only check for our own sources.
  const key = name.startsWith('node_modules/')
    ? /-----BEGIN [A-Z ]*PRIVATE KEY-----(?:\s|\\[rn])*[a-zA-Z0-9+/]/
    : /-----BEGIN [A-Z ]*PRIVATE KEY-----/;
  if (forbidden.test(text) || key.test(text)) throw Error('制品含有未脱敏内容，请检查 ' + name);
}

function checkSources(contents) {
  for (const [name, source] of Object.entries(contents)) {
    const text = source.toString('utf8');
    assertPublicContent(name, text);
    if (!/\.m?js$/.test(name)) continue;
    for (const { fileName: relative } of ts.preProcessFile(text, true, true).importedFiles) {
      if (!relative.startsWith('.')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), relative));
      if (!Object.hasOwn(contents, target))
        throw Error('运行依赖未纳入制品：' + name + ' → ' + target);
    }
  }
}

export async function connectorArchive({ production = productionArchive } = {}) {
  assertPublicBuildEnvironment();
  const source = await readArtifacts(root, ['package.json', 'package-lock.json']);
  const sourcePackage = JSON.parse(source['package.json']);
  const sourceLock = JSON.parse(source['package-lock.json']);
  const identity = { name: 'vizzie-deskmate-connector', version: VERSION };
  const runtime = { engines: { node: '>=20' }, dependencies: sourcePackage.dependencies };
  const pkg = { ...identity, private: true, type: 'module', ...runtime };
  const dependencies = Object.fromEntries(
    Object.entries(sourceLock.packages).filter(([name, entry]) => name && !entry.dev)
  );
  const packages = { '': { ...identity, ...runtime }, ...dependencies };
  const lock = { ...identity, lockfileVersion: 3, requires: true, packages };
  const modules = (await fs.readdir(path.join(root, 'bridge'), { withFileTypes: true }))
    .filter((entry) => entry.isFile() && /^[a-z][a-z0-9-]*\.js$/.test(entry.name))
    .map((entry) => 'bridge/' + entry.name);
  if (!modules.includes('bridge/doubao-server.js')) throw Error('缺少连接器启动入口。');
  const contents = await readArtifacts(root, [...modules, ...scripts, ...noticeFiles].sort());
  contents['package.json'] = json(pkg);
  contents['package-lock.json'] = json(lock);
  checkSources(contents);
  contents['production.zip'] = await production(pkg, lock);
  const files = Object.fromEntries(
    Object.entries(contents).map(([name, bytes]) => [name, sha256(bytes)])
  );
  contents['release.json'] = json({ product: 'vizzie-deskmate-doubao', version: VERSION, files });
  return zipFiles(contents);
}

async function main() {
  const bytes = await connectorArchive();
  const artifact = {
    version: VERSION,
    name: connectorArchiveName,
    sha256: sha256(bytes),
    bytes: bytes.length,
  };
  const out = path.join(root, 'dist-doubao');
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, artifact.name), bytes);
  await fs.writeFile(path.join(out, 'SHA256SUMS'), artifact.sha256 + '  ' + artifact.name + '\n');
  console.log(JSON.stringify(artifact));
}

if (process.argv[1] === import.meta.filename) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
