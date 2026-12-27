import { optional, sha256 } from './doubao-files.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { DEFAULT_PLUGIN_ID, resolvePluginId } from '../src/doubao-plugin-config.js';
import { stableFeed } from '../bridge/doubao-version.js';

const root = path.resolve(import.meta.dirname, '..');
export const pluginId = resolvePluginId();
const pluginName = 'Vizzie Deskmate Local 设计同桌';
const files = ['manifest.json', 'code.js', 'index.html'];
export const noticeFiles = ['LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md'];
const privateMode = info => process.platform === 'win32' || (info.mode & 0o077) === 0;

export function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
}

export function checkBuild(cwd, env = process.env) {
  execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'check'], {
    cwd, stdio: 'inherit', env,
  });
}

async function readRegularFile(file, privateFile = false) {
  const info = await fs.lstat(file);
  if (!info.isFile() || !info.size) throw Error(`需要非空普通文件：${path.basename(file)}`);
  if (privateFile && !privateMode(info)) throw Error('需要仅当前用户可访问的制品文件。');
  return fs.readFile(file);
}

export async function readArtifacts(directory, names) {
  return Object.fromEntries(await Promise.all(names.map(async name =>
    [name, await readRegularFile(path.join(directory, name))]
  )));
}

export function assertGenericPanel(panel) {
  if (panel['index.html'].includes('name="vizzie-development"')) throw Error('通用制品不能包含开发面板。');
}

// Organization builds also use readPanel. Apply these checks only at public release boundaries.
export function assertPublicBuildEnvironment(env = process.env) {
  for (const key of ['VIZZIE_PLUGIN_ID', 'VIZZIE_ENABLE_PRIVATE_PLUGIN_API', 'VIZZIE_MAC_INSTALLER']) {
    if (env[key]) throw Error(`通用发布前请清除 ${key}。`);
  }
}

export async function readPanel(directory, { publicRelease = false } = {}) {
  const panel = await readArtifacts(directory, files);
  assertGenericPanel(panel);
  const manifest = JSON.parse(panel['manifest.json']);
  if (publicRelease) {
    if (manifest.id !== DEFAULT_PLUGIN_ID || Object.hasOwn(manifest, 'enablePrivatePluginApi')) {
      throw Error('通用安装包需要默认插件 ID 且不能包含私有 API 配置。');
    }
    if (panel['code.js'].includes('-darwin-arm64.pkg') || panel['index.html'].includes('-darwin-arm64.pkg')) {
      throw Error('通用安装包不能包含 Mac 安装包下载入口。');
    }
  }
  if ((!publicRelease && manifest.id !== pluginId) || manifest.name !== pluginName || manifest.main !== 'code.js'
    || manifest.ui !== 'index.html' || !manifest.editorType?.includes('figma')) {
    throw Error('构建产物与 Figma 目标插件或入口不符。');
  }
  if (!panel['index.html'].includes(stableFeed)
    || panel['index.html'].includes('releases/latest/download/')
    || panel['index.html'].includes('api.github.com')
    || manifest.networkAccess?.allowedDomains?.includes('https://api.github.com')) {
    throw Error('构建产物未使用正式更新清单。');
  }
  return panel;
}

export function versionedPanel(panel, figmaVersion) {
  assertGenericPanel(panel);
  if (!Number.isSafeInteger(figmaVersion) || figmaVersion < 1) {
    throw Error('Figma 发布序号须为正整数。');
  }
  const html = panel['index.html'].toString('utf8');
  const headEnd = html.indexOf('</head>');
  if (headEnd < 0) throw Error('面板 HTML 缺少 </head> 标签。');
  if (/<meta\s+name=["']vizzie-panel-version["']/i.test(html)) throw Error('面板已包含版本号，请使用未标记的构建。');
  const version = `<meta name="vizzie-panel-version" content="Ver.${figmaVersion}" />\n`;
  return { ...panel, 'index.html': Buffer.from(html.slice(0, headEnd) + version + html.slice(headEnd)) };
}

async function build(commit) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-figma-build-'));
  const checkout = path.join(temporary, 'source');
  let added = false;
  try {
    git('worktree', 'add', '--detach', '--quiet', checkout, commit);
    added = true;
    execFileSync(process.execPath, [process.env.npm_execpath, 'ci', '--registry=https://registry.npmjs.org/', '--no-audit', '--no-fund'],
      { cwd: checkout, stdio: 'inherit' });
    checkBuild(checkout);
    return {
      panel: await readPanel(path.join(checkout, 'public-doubao')),
      notices: await readArtifacts(checkout, noticeFiles),
    };
  } finally {
    if (added) git('worktree', 'remove', '--force', checkout);
    await fs.rmdir(temporary);
  }
}

async function ensureDirectory(directory) {
  await fs.mkdir(directory, { recursive: true });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || await fs.realpath(directory) !== directory) {
    throw Error(`制品目录需要真实本地路径：${directory}`);
  }
}

export async function figmaArtifactFiles(commit, { panel, notices }) {
  assertGenericPanel(panel);
  if (!/^[a-f0-9]{40,64}$/.test(commit)) throw Error('无效构建提交。');
  const payload = {
    ...Object.fromEntries(files.map(name => [name, panel[name]])),
    ...(notices ?? await readArtifacts(root, noticeFiles)),
    'BUILD.json': Buffer.from(JSON.stringify({ commit, pluginId, name: pluginName, updateFeed: stableFeed }, null, 2) + '\n'),
  };
  const sums = Object.entries(payload).map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`).join('');
  return { ...payload, 'SHA256SUMS': Buffer.from(sums) };
}

export async function writeArtifactDirectory(base, name, contents, { privateArtifact = false } = {}) {
  const output = path.join(base, name);
  async function matchExisting() {
    const info = await optional(fs.lstat(output));
    if (!info) return false;
    if (!info.isDirectory()) throw Error('同名制品路径已存在。');
    if (privateArtifact && !privateMode(info)) throw Error('组织版制品目录须仅当前用户可访问。');
    const existing = await fs.readdir(output);
    if (existing.length !== Object.keys(contents).length
      || !existing.every(name => Object.hasOwn(contents, name))) throw Error('同名制品目录包含其他文件。');
    for (const [name, bytes] of Object.entries(contents)) {
      if (!(await readRegularFile(path.join(output, name), privateArtifact)).equals(bytes)) throw Error('同名制品内容不同，原目录已保留。');
    }
    return true;
  }

  if (await matchExisting()) return output;
  const staging = await fs.mkdtemp(path.join(base, '.staging-'));
  try {
    for (const [name, bytes] of Object.entries(contents)) {
      await fs.writeFile(path.join(staging, name), bytes, { flag: 'wx', mode: privateArtifact ? 0o600 : undefined });
    }
    await fs.rename(staging, output).catch(async error => {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code) || !await matchExisting()) throw error;
    });
    return output;
  } finally {
    await fs.rm(staging, { recursive: true, force: true });
  }
}

export async function writeArtifact(base, commit, artifact) {
  const contents = await figmaArtifactFiles(commit, artifact);
  return writeArtifactDirectory(base, `vizzie-deskmate-figma-${commit}`, contents);
}

async function main() {
  const { values } = parseArgs({ options: {
    commit: { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('npm run figma:prepare -- [--commit <引用>]');
    return;
  }
  if (git('status', '--porcelain')) throw Error('请从干净的 Git 工作树准备制品。');
  const commit = git('rev-parse', '--verify', '--end-of-options', `${values.commit || 'HEAD'}^{commit}`);
  const artifact = await build(commit);
  const local = path.join(root, '.local');
  await ensureDirectory(local);
  const base = path.join(local, 'figma-release');
  await ensureDirectory(base);
  const output = await writeArtifact(base, commit, artifact);
  console.log(JSON.stringify({ directory: output, manifest: path.join(output, 'manifest.json'), commit, pluginId }));
}

if (process.argv[1] === import.meta.filename) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
