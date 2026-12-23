import { bootstrapFiles } from '../src/doubao-bootstrap.js';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VERSION } from '../bridge/doubao-version.js';
import { maxReleaseBytes, releaseFeed } from '../src/doubao-updates.js';
import { connectorArchive, connectorArchiveName } from './package-doubao.mjs';
import { assertPublicBuildEnvironment, assertPublicPanel, figmaArtifactFiles, readPanel, writeArtifactDirectory } from './figma-prepare.mjs';
import { buildPreparedArchive } from './package-prepared.mjs';
import { migrationResources } from './migration/resources.mjs';
import { json, sha256, zipFiles } from './release-archive.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const tagPattern = /^v(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/;
const commitPattern = /^[a-f0-9]{40}$/;

export function setupAssets(mac, windows) {
  const files = Object.fromEntries(Object.entries(bootstrapFiles).map(([name, script]) => [name, Buffer.from(script)]));
  const platforms = {};
  for (const [platform, bytes] of [['darwin-arm64', mac], ['win32-x64', windows]]) {
    if (!bytes.length) throw Error('初装包不能为空。');
    const name = 'vizzie-deskmate-first-use-' + VERSION + '-' + platform + '.zip';
    files[name] = bytes;
    platforms[platform] = { name, size: bytes.length, sha256: sha256(bytes) };
  }
  return { ...files, 'vizzie-setup.json': json({ version: VERSION, platforms }) };
}

export async function releaseFiles(commit, panel, prepare = buildPreparedArchive) {
  if (!commitPattern.test(commit)) throw Error('构建提交必须是完整的 40 位小写 Git 哈希。');
  assertPublicPanel(panel);
  const connector = await connectorArchive(panel);
  if (connector.length < 1 || connector.length > maxReleaseBytes) {
    throw Error('连接器 ZIP 超出插件允许的下载大小。');
  }
  const online = releaseFeed;
  const figma = await zipFiles(await figmaArtifactFiles(commit, { panel, online }));
  const { migrationFiles, launchers } = migrationResources();
  const kit = { ...migrationFiles, 'target.json': json({ version: VERSION }) };
  const [mac, windows] = await Promise.all([
    zipFiles({ ...kit, 'Update.command': launchers.mac }),
    zipFiles({ ...kit, 'Update.cmd': launchers.windows.replace(/\r?\n/g, '\r\n') }),
  ]);
  return {
    [connectorArchiveName]: connector,
    ...setupAssets(
      await prepare('darwin-arm64', panel),
      await prepare('win32-x64', panel),
    ),
    'vizzie-release.json': json({ version: VERSION, commit, sha256: sha256(connector), size: connector.length }),
    [`vizzie-deskmate-figma-${VERSION}.zip`]: figma,
    [`vizzie-deskmate-migration-mac-${VERSION}.zip`]: mac,
    [`vizzie-deskmate-migration-windows-${VERSION}.zip`]: windows,
  };
}

// The signed installer is supplied by the release owner after notarization.
export function releaseChecksums(files, macSha256 = '') {
  const entries = Object.entries(files);
  if (entries.length !== 10 || entries.some(([name, data]) => !data.length || !/^vizzie-[a-z0-9.-]+\.(zip|json|sh|ps1)$/.test(name))) {
    throw Error('通用发布需要十个非空附件。');
  }
  const checksums = Object.fromEntries(entries.map(([name, data]) => [name, sha256(data)]));
  if (macSha256) {
    if (!/^[a-f0-9]{64}$/.test(macSha256)) throw Error('Mac 安装包需要完整的 SHA-256。');
    checksums[`vizzie-deskmate-${VERSION}-darwin-arm64.pkg`] = macSha256;
  }
  return checksums;
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

async function main(tag) {
  assertPublicBuildEnvironment();
  if (!tagPattern.test(tag) || tag !== 'v' + VERSION) throw Error('发布标签须为 v' + VERSION + '。');
  const commit = git('rev-parse', '--verify', '--end-of-options', `refs/tags/${tag}^{commit}`);
  if (git('rev-parse', 'HEAD') !== commit || git('status', '--porcelain', '--untracked-files=all')) {
    throw Error('请在与发布标签一致的干净工作树中准备制品。');
  }
  // npm sets this to the executable running the current package script on Windows and macOS.
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'check'], {
    cwd: root, stdio: 'inherit', env: { ...process.env, TZ: 'UTC' },
  });
  const files = await releaseFiles(commit, await readPanel(path.join(root, 'public-doubao')));
  const checksums = releaseChecksums(files, process.env.MAC_PKG_SHA256);
  const dist = path.join(root, 'dist-doubao');
  await fs.mkdir(dist, { recursive: true });
  const directory = await writeArtifactDirectory(dist, tag, files);
  if (process.env.GITHUB_OUTPUT) {
    await fs.appendFile(process.env.GITHUB_OUTPUT, `checksums=${JSON.stringify(checksums)}\n`);
  }
  console.log(JSON.stringify({ tag, commit, directory, assets: Object.keys(files), checksums }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv[2]).catch(error => { console.error(error.message); process.exitCode = 1; });
}
