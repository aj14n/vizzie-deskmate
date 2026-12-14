import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { parseTeamConfig, TEAM_CONFIG_SCRIPT_ID } from '../src/doubao-team-config.js';
import { resolvePluginId } from '../src/doubao-plugin-config.js';
import { releaseFeed, setupFeed } from '../src/doubao-updates.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const pluginId = resolvePluginId();
const pluginName = 'Vizzie Deskmate Local 设计同桌';
const files = ['manifest.json', 'code.js', 'index.html'];
const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const privateMode = info => process.platform === 'win32' || (info.mode & 0o077) === 0;
const teamConfigElement = new RegExp(
  `<script\\b[^>]*\\s+id\\s*=\\s*(?:"${TEAM_CONFIG_SCRIPT_ID}"|'${TEAM_CONFIG_SCRIPT_ID}'|${TEAM_CONFIG_SCRIPT_ID}(?=[\\s>]))`,
  'i',
);

function command(program, args, { cwd = root, capture = false, env = process.env } = {}) {
  const result = spawnSync(program, args, {
    cwd, env, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit',
  });
  if (result.error || result.status !== 0) throw Error(`${program} ${args[0]} 执行失败。`, { cause: result.error });
  return result.stdout?.trim();
}

async function readRegularFile(file, privateFile = false) {
  const info = await fs.lstat(file);
  if (!info.isFile() || !info.size) throw Error(`需要非空普通文件：${path.basename(file)}`);
  if (privateFile && !privateMode(info)) throw Error('需要仅当前用户可访问的制品文件。');
  return fs.readFile(file);
}

export function assertGenericPanel(panel) {
  if (panel['index.html'].includes('name="vizzie-development"')) throw Error('通用制品不能包含开发面板。');
  if (teamConfigElement.test(panel['index.html'])) throw Error('通用制品不能包含团队配置。');
}

export async function readPanel(directory, onlineFeed = releaseFeed) {
  const panel = {};
  for (const name of files) panel[name] = await readRegularFile(path.join(directory, name));
  assertGenericPanel(panel);
  const manifest = JSON.parse(panel['manifest.json']);
  if (manifest.id !== pluginId || manifest.name !== pluginName || manifest.main !== 'code.js'
    || manifest.ui !== 'index.html' || !manifest.editorType?.includes('figma')) {
    throw Error('构建产物与 Figma 目标插件或入口不符。');
  }
  if (!panel['index.html'].includes(onlineFeed)
    || (onlineFeed === releaseFeed && !panel['index.html'].includes(setupFeed))
    || panel['index.html'].includes('api.github.com')
    || manifest.networkAccess?.allowedDomains?.includes('https://api.github.com')) {
    throw Error('构建产物未使用正式更新清单。');
  }
  return panel;
}

export async function readExternalTeamConfig(filename) {
  const resolved = await fs.realpath(filename).catch(() => null);
  if (!resolved) throw Error('无法读取团队配置文件。');
  const relative = path.relative(await fs.realpath(root), resolved);
  if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
    throw Error('团队配置文件须放在源码目录之外。');
  }
  const info = await fs.stat(resolved).catch(() => null);
  if (!info?.isFile() || info.size === 0 || info.size > 16 * 1024) {
    throw Error('团队配置须为不超过 16 KiB 的非空 JSON 文件。');
  }
  let config;
  try {
    config = parseTeamConfig(JSON.parse(await fs.readFile(resolved, 'utf8')));
  } catch {
    throw Error('无法读取团队配置 JSON。');
  }
  if (!config) throw Error('团队配置须指定有效的 skillPackage，并选择 enterpriseOnly 或 HTTPS installUrl。');
  if (config.enterpriseOnly) {
    const file = path.join(path.dirname(resolved), 'native-skills.json');
    if (config.native || config.setupUrl || (await fs.lstat(file).catch(() => null))?.size > 64 * 1024) {
      throw Error('请使用企业配置和同目录的技能校验清单，无需指定安装包。');
    }
    const native = await readRegularFile(file).then(JSON.parse).catch(() => null);
    config = parseTeamConfig({ configRevision: 1, ...config, native });
    if (!config) throw Error('请检查同目录的 native-skills.json 及团队更新公钥。');
  }
  return { config, directory: path.join(path.dirname(resolved), 'figma-team-release') };
}

export function teamPanel(panel, value, figmaVersion, pluginLabel) {
  assertGenericPanel(panel);
  const config = parseTeamConfig(value);
  if (!config) throw Error('团队配置须指定有效的 skillPackage，并选择 enterpriseOnly 或 HTTPS installUrl。');
  const html = panel['index.html'].toString('utf8');
  const headEnd = html.indexOf('</head>');
  if (headEnd < 0 || !html.includes(TEAM_CONFIG_SCRIPT_ID)) throw Error('所选提交的面板未支持团队配置。');
  if (figmaVersion !== undefined && (!Number.isSafeInteger(figmaVersion) || figmaVersion < 1)) {
    throw Error('Figma 发布序号须为正整数。');
  }
  if (/<meta\s+name=["']vizzie-panel-version["']/i.test(html)) throw Error('面板已包含版本号，请使用未标记的构建。');
  const version = figmaVersion === undefined ? '' : `<meta name="vizzie-panel-version" content="Ver.${figmaVersion}" />\n`;
  // Display copy stays out of the connector's versioned verification policy.
  const label = config.enterpriseOnly && pluginLabel
    ? `<meta name="vizzie-team-plugin" content="${pluginLabel.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')}" />\n` : '';
  const json = JSON.stringify(config).replaceAll('<', '\\u003c');
  const script = `<script id="${TEAM_CONFIG_SCRIPT_ID}" type="application/json">${json}</script>\n`;
  return { ...panel, 'index.html': Buffer.from(html.slice(0, headEnd) + version + label + script + html.slice(headEnd)) };
}

async function readNotices(directory) {
  return Object.fromEntries(await Promise.all(['LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md'].map(async name =>
    [name, await readRegularFile(path.join(directory, name))]
  )));
}

async function build(commit) {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-figma-build-'));
  const checkout = path.join(temporary, 'source');
  let added = false;
  try {
    command('git', ['worktree', 'add', '--detach', '--quiet', checkout, commit]);
    added = true;
    command(process.execPath, [process.env.npm_execpath, 'ci', '--registry=https://registry.npmjs.org/', '--no-audit', '--no-fund'], { cwd: checkout });
    command(process.execPath, [process.env.npm_execpath, 'run', 'check'], { cwd: checkout });
    return {
      panel: await readPanel(path.join(checkout, 'public-doubao')),
      online: releaseFeed,
      notices: await readNotices(checkout),
    };
  } finally {
    if (added) command('git', ['worktree', 'remove', '--force', checkout]);
    await fs.rmdir(temporary);
  }
}

async function ensureDirectory(directory, mode) {
  await fs.mkdir(directory, { mode }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || await fs.realpath(directory) !== directory) {
    throw Error(`制品目录需要真实本地路径：${directory}`);
  }
  if (mode === 0o700 && !privateMode(info)) throw Error('组织版制品目录须仅当前用户可访问。');
}

async function panelArtifactFiles(commit, { panel, online, notices }, metadata = {}) {
  if (!/^[a-f0-9]{40,64}$/.test(commit)) throw Error('无效构建提交。');
  const payload = {
    ...Object.fromEntries(files.map(name => [name, panel[name]])),
    ...(notices ?? await readNotices(root)),
    'BUILD.json': Buffer.from(JSON.stringify({ commit, pluginId, name: pluginName, updateFeed: online, ...metadata }, null, 2) + '\n'),
  };
  const sums = Object.entries(payload).map(([name, bytes]) => `${checksum(bytes)}  ${name}\n`).join('');
  return { ...payload, 'SHA256SUMS': Buffer.from(sums) };
}

export async function figmaArtifactFiles(commit, artifact) {
  assertGenericPanel(artifact.panel);
  return panelArtifactFiles(commit, artifact);
}

export async function writeArtifactDirectory(base, name, contents, { privateArtifact = false } = {}) {
  const output = path.join(base, name);
  async function matchExisting() {
    try {
      const info = await fs.lstat(output);
      if (!info.isDirectory()) throw Error('同名制品路径已存在。');
      if (privateArtifact && !privateMode(info)) throw Error('组织版制品目录须仅当前用户可访问。');
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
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

export async function writeTeamArtifact(base, commit, artifact, teamConfig) {
  const panel = teamPanel(artifact.panel, teamConfig);
  const contents = await panelArtifactFiles(commit, { ...artifact, panel }, { variant: 'team' });
  const revision = checksum(panel['index.html']).slice(0, 12);
  await ensureDirectory(base, 0o700);
  return writeArtifactDirectory(base, `vizzie-deskmate-figma-team-${commit}-${revision}`, contents, { privateArtifact: true });
}

async function main() {
  const { values } = parseArgs({ options: {
    commit: { type: 'string' }, 'team-config': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log('npm run figma:prepare -- [--commit <引用>] [--team-config <外部 JSON 文件>]');
    return;
  }
  if (command('git', ['status', '--porcelain'], { capture: true })) throw Error('请从干净的 Git 工作树准备制品。');
  const commit = command('git', ['rev-parse', '--verify', '--end-of-options', `${values.commit || 'HEAD'}^{commit}`], { capture: true });
  const team = values['team-config'] === undefined ? null : await readExternalTeamConfig(values['team-config']);
  const artifact = await build(commit);
  let output;
  if (team) {
    output = await writeTeamArtifact(team.directory, commit, artifact, team.config);
  } else {
    const local = path.join(root, '.local');
    await ensureDirectory(local);
    const base = path.join(local, 'figma-release');
    await ensureDirectory(base);
    output = await writeArtifact(base, commit, artifact);
  }
  console.log(JSON.stringify({ directory: output, manifest: path.join(output, 'manifest.json'), commit, pluginId }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
