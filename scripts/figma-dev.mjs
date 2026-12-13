import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import JSZip from 'jszip';
import { VERSION } from '../bridge/doubao-version.js';
import { parseTeamConfig } from '../src/doubao-team-config.js';
import { resolvePluginId } from '../src/doubao-plugin-config.js';
import { readExternalTeamConfig, teamPanel } from './figma-prepare.mjs';
import { connectorArchiveName } from './package-doubao.mjs';
import { sha256 } from './release-archive.mjs';

// Each connector reserves port + 1 during maintenance. Keep both pairs disjoint.
const port = 4332;
const name = 'VD Dev · 自动连接';
const label = 'com.vizzie.deskmate.doubao.dev-' + port;

async function localSetup(file, team) {
  const archive = await fs.realpath(file).catch(() => null);
  if (!archive || /[\u0000-\u001f"<>]/.test(archive) || !archive.endsWith('.zip')) {
    throw Error('请先运行 npm run package:connector 或用 --archive 指定本机可信 ZIP。');
  }
  const [bytes, sums] = await Promise.all([
    fs.readFile(archive),
    fs.readFile(archive + '.sha256', 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return fs.readFile(path.join(path.dirname(archive), 'SHA256SUMS'), 'utf8');
    }),
  ]);
  const hash = sha256(bytes);
  if (!sums.split(/\r?\n/).includes(hash + '  ' + path.basename(archive))) throw Error('开发安装包 SHA-256 校验失败。');
  const zip = await JSZip.loadAsync(bytes);
  const release = JSON.parse(await zip.file('release.json')?.async('string') ?? 'null');
  if (release?.product !== 'vizzie-deskmate-doubao' || release.version !== VERSION ||
      !zip.file('Install.command') || !zip.file('Install.cmd')) throw Error('需要版本为 ' + VERSION + ' 的连接器安装包。');
  const source = zip.file('team-source/team.json');
  if (source) {
    const bundled = parseTeamConfig(JSON.parse(await source.async('string')));
    if (bundled?.enterpriseOnly && !zip.file('team-source/native-skills.json')) throw Error('企业版缺少技能校验清单。');
    if (!team || !bundled || bundled.skillPackage !== team.skillPackage || bundled.installUrl !== team.installUrl) {
      throw Error('团队安装包需要与 --team-config 一致的技能包和安装入口。');
    }
  }
  const prepared = zip.file('prepared/runtime.json');
  const platform = process.platform + '-' + process.arch;
  if (prepared && JSON.parse(await prepared.async('string')).platform !== platform) throw Error('开发准备包与本机平台不匹配。');

  const windows = process.platform === 'win32';
  const home = '$HOME/Library/Application Support/Vizzie Deskmate Dev/' + port;
  return {
    native: !!zip.file('team-source/native-skills.json'),
    instructions: '仅限本机开发。请先校验本地安装包 "' + archive + '" 的 SHA-256 为 ' + hash +
      '。校验失败请停止。校验通过后在一次工具调用中解压到新临时目录并进入该目录，在独立的' + (windows ? ' PowerShell ' : ' Bash ') +
      '进程中执行以下完整命令。安装器会检查依赖、版本、端口和登录状态，无需重复检查。保留所有隔离变量，不修改正式服务，勿改用其他安装包。',
    command: windows
      ? "$env:VIZZIE_INSTALL_ROOT=Join-Path $env:LOCALAPPDATA 'Vizzie Deskmate Dev\\" + port +
        "'; $env:VIZZIE_DOUBAO_DATA=Join-Path $env:VIZZIE_INSTALL_ROOT 'data'; $env:VIZZIE_DOUBAO_PORT='" + port +
        "'; $env:VIZZIE_DOUBAO_SERVICE_LABEL='" + label + "'; cmd.exe /d /c Install.cmd "
      : 'VIZZIE_INSTALL_ROOT="' + home + '" VIZZIE_DOUBAO_DATA="' + home + '/data" VIZZIE_DOUBAO_PORT=' + port +
        ' VIZZIE_DOUBAO_SERVICE_LABEL=' + label + ' /bin/bash ./Install.command ',
  };
}

export async function prepareDevBuild(args, root = process.cwd()) {
  const { values } = parseArgs({ args, options: {
    archive: { type: 'string' }, 'team-config': { type: 'string' },
    'plugin-id': { type: 'string', default: 'vizzie-deskmate-dev' }, output: { type: 'string', default: 'figma-dev' },
  } });
  const pluginId = resolvePluginId({ VIZZIE_PLUGIN_ID: values['plugin-id'] });
  if (!pluginId.startsWith('vizzie-deskmate-dev') || pluginId === resolvePluginId()) throw Error('请选择独立的 vizzie-deskmate-dev 开发 ID。');
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(values.output)) throw Error('--output 只能是 output 下的单个目录名。');
  const team = values['team-config'] === undefined ? null : await readExternalTeamConfig(values['team-config']);
  const setup = await localSetup(values.archive ?? path.join(root, 'dist-doubao', connectorArchiveName), team?.config);
  const parent = path.join(root, 'output');
  const directory = path.join(parent, values.output);
  await fs.mkdir(parent, { recursive: true });
  if (!(await fs.lstat(parent)).isDirectory()) throw Error('开发输出目录不能为符号链接。');
  await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  if (!(await fs.lstat(directory)).isDirectory()) throw Error('开发插件目录不能为符号链接。');
  if ((await fs.readdir(directory)).length) {
    const current = JSON.parse(await fs.readFile(path.join(directory, 'manifest.json'), 'utf8'));
    if (current.id !== pluginId || current.name !== name) throw Error('请勿覆盖其他插件的构建目录。');
  }
  const staging = await fs.mkdtemp(path.join(parent, '.figma-dev-'));
  return {
    staging, name, pluginId, port, setup,
    async writePanel() {
      const htmlFile = path.join(staging, 'index.html');
      const html = await fs.readFile(htmlFile);
      const panel = team ? teamPanel({ 'index.html': html }, team.config)['index.html'] : html;
      await fs.writeFile(htmlFile, panel.toString().replace('</head>', '<meta name="vizzie-development"></head>'));
      for (const file of ['code.js', 'index.html', 'manifest.json']) {
        const source = path.join(staging, file);
        await fs.chmod(source, 0o600);
        await fs.rename(source, path.join(directory, file));
      }
      return { manifest: path.join(directory, 'manifest.json'), pluginId, port, version: VERSION, team: !!team };
    },
  };
}
