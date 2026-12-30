import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import JSZip from 'jszip';
import { VERSION } from '../bridge/doubao-version.js';
import { connectorName } from '../bridge/doubao-update-proof.js';
import { releaseManifest } from '../bridge/doubao-release-download.js';
import { setupDependency } from '../src/doubao-bootstrap.js';
import { resolvePluginId } from '../src/doubao-plugin-config.js';
import { optional, sha256 } from './doubao-files.mjs';

// Each connector reserves port + 1 during maintenance. Keep both pairs disjoint.
const port = 4332;
const name = 'VD Dev · 自动连接';
const label = 'com.vizzie.deskmate.doubao.dev-' + port;

async function localSetup(file) {
  const archive = await fs.realpath(file).catch(() => null);
  if (!archive || /[\u0000-\u001f"<>]/.test(archive) || !archive.endsWith('.zip')) {
    throw Error('请先运行 npm run package:connector 或用 --archive 指定本机可信 ZIP。');
  }
  const [bytes, sums] = await Promise.all([
    fs.readFile(archive),
    optional(fs.readFile(archive + '.sha256', 'utf8')).then(sidecar =>
      sidecar ?? fs.readFile(path.join(path.dirname(archive), 'SHA256SUMS'), 'utf8')),
  ]);
  const hash = sha256(bytes);
  if (!sums.split(/\r?\n/).includes(hash + '  ' + path.basename(archive))) throw Error('开发安装包 SHA-256 校验失败。');
  const zip = await JSZip.loadAsync(bytes);
  const release = await zip.file('release.json')?.async('nodebuffer').then(releaseManifest).catch(() => null);
  if (release?.version !== VERSION || Object.keys(release.files).some(name => !zip.file(name)))
    throw Error('需要版本为 ' + VERSION + ' 的连接器安装包。');
  const windows = process.platform === 'win32';
  const node = process.execPath.replaceAll("'", windows ? "''" : "'\\''");
  const home = '$HOME/Library/Application Support/Vizzie Deskmate Dev/' + port;
  return {
    instructions: '仅限本机开发。安装包 "' + archive + '" 的 SHA-256 为 ' + hash +
      (windows ? '。命令会校验并解压安装包，请在独立的 PowerShell 进程中执行。'
        : '。请先校验，失败请停止。校验通过后在一次工具调用中解压到新临时目录并进入该目录，在独立的 Bash 进程中执行以下完整命令。') +
      '保留所有隔离变量，不修改正式服务，勿改用其他安装包。',
    suffix: windows ? ' } finally { Pop-Location; Remove-Item -LiteralPath $work.FullName -Recurse -Force -ErrorAction SilentlyContinue } }' : '',
    command: windows
      ? "& { $ErrorActionPreference='Stop'; $zip='" + archive.replaceAll("'", "''") +
        "'; $work=New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())); " +
        "Push-Location -LiteralPath $work.FullName; try { Copy-Item -LiteralPath $zip -Destination dev.zip; " +
        "if ((Get-FileHash -LiteralPath dev.zip -Algorithm SHA256).Hash -ne '" + hash + "') { throw '开发安装包校验失败' }; " +
        "tar.exe -xf dev.zip; if ($LASTEXITCODE) { throw '开发安装包解压失败' }; " +
        "$env:VIZZIE_INSTALL_ROOT=Join-Path $env:LOCALAPPDATA 'Vizzie Deskmate Dev\\" + port +
        "'; $env:VIZZIE_DOUBAO_DATA=Join-Path $env:VIZZIE_INSTALL_ROOT 'data'; $env:VIZZIE_DOUBAO_PORT='" + port +
        "'; $env:VIZZIE_DOUBAO_SERVICE_LABEL='" + label + "'; tar.exe -xf production.zip " + setupDependency +
        "; if ($LASTEXITCODE) { throw '依赖解压失败' }; " +
        "$cli=Get-Command doubao -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source; " +
        "if (!$cli) { $cli=Join-Path $env:LOCALAPPDATA 'doubao_cli\\app\\current\\doubao.exe' }; " +
        "if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw '未找到豆包 CLI，请先安装开发依赖。' }; " +
        "$env:VIZZIE_DOUBAO_BIN=$cli; & '"+node+"' scripts/setup/first-install.mjs --development "
      : '/usr/bin/tar -xf production.zip ' + setupDependency + ' && VIZZIE_INSTALL_ROOT="' + home +
        '" VIZZIE_DOUBAO_DATA="' + home + '/data" VIZZIE_DOUBAO_PORT=' + port +
        ' VIZZIE_DOUBAO_SERVICE_LABEL=' + label + " VIZZIE_DOUBAO_BIN=\"$(command -v doubao)\" '" + node + "' scripts/setup/first-install.mjs --development ",
  };
}

export async function prepareDevBuild(args, root = process.cwd()) {
  const { values } = parseArgs({ args, options: {
    archive: { type: 'string' },
    'plugin-id': { type: 'string', default: 'vizzie-deskmate-dev' }, output: { type: 'string', default: 'figma-dev' },
  } });
  const pluginId = resolvePluginId({ VIZZIE_PLUGIN_ID: values['plugin-id'] });
  if (!pluginId.startsWith('vizzie-deskmate-dev') || pluginId === resolvePluginId()) throw Error('请选择独立的 vizzie-deskmate-dev 开发 ID。');
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(values.output)) throw Error('--output 只能是 output 下的单个目录名。');
  const setup = await localSetup(values.archive ?? path.join(root, 'dist-doubao', connectorName(VERSION)));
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
      await fs.writeFile(htmlFile, html.toString().replace('</head>', '<meta name="vizzie-development"></head>'));
      for (const file of ['code.js', 'index.html', 'manifest.json']) {
        const source = path.join(staging, file);
        await fs.chmod(source, 0o600);
        await fs.rename(source, path.join(directory, file));
      }
      return { manifest: path.join(directory, 'manifest.json'), pluginId, port, version: VERSION };
    },
  };
}
