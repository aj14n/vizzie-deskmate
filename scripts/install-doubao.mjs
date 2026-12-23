import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { loginForUpdate } from '../bridge/doubao-update-login.js';
import { DoubaoACP } from '../bridge/doubao-acp.js';
import { hasNewerRelease } from '../src/doubao-updates.js';
import { setTimeout as delay } from 'node:timers/promises';
import { doubaoCommand, macCliBaseline, requireCompatibleCli } from '../bridge/doubao-command.js';
import { activateInstallation, ownsService, recoverPendingActivation, validateTarget } from './doubao-activation.mjs';
import { health } from './doubao-service.js';
import { publicUpdateFailure, updateFailure } from '../bridge/doubao-update-issues.js';
import { confirmConnectorRelease } from '../bridge/doubao-update-proof.js';
import { stagePythonRuntime } from '../bridge/doubao-python.js';
import { preparedDependencies } from './setup/prepared-runtime.mjs';

const source=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const action=process.argv[2]||'install';
const setup = action === 'setup';
const base=process.env.VIZZIE_INSTALL_ROOT||(process.platform==='darwin'?path.join(os.homedir(),'Library','Application Support','Vizzie Deskmate'):path.join(process.env.LOCALAPPDATA||os.homedir(),'Vizzie Deskmate'));
const marker=path.join(base,'installation.json');
const waitForTasks = action === 'update' && process.env.VIZZIE_UPDATE_WAIT === '1';
const onPhase = phase => console.log(JSON.stringify({updatePhase:phase}));
let privateCandidate;

function readRecord(file) {
  return fs.readFile(file, 'utf8').then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function inspectInstallation(installation) {
  const { data, release, port, label, version } = installation;
  if (typeof data !== 'string' || !path.isAbsolute(data) ||
      typeof release !== 'string' || !path.isAbsolute(release) ||
      !Number.isInteger(port) || port < 1024 || port > 65535 ||
      !/^com\.vizzie\.deskmate\.doubao(?:\.[a-z0-9-]+)?$/.test(label)) {
    throw Error('无法确认原安装位置。请在设计同桌的「连接设置」中取得修复指令。');
  }
  const registration = await readRecord(path.join(data, 'service-installation.json'));
  if (registration && !await ownsService(installation, registration)) {
    throw Error('本机的服务注册与原安装位置不一致。请在「连接设置」中取得修复指令。');
  }
  const running = await health(port);
  if (running && (!registration || running.product !== 'vizzie-deskmate' || running.version !== version)) {
    throw Error('本机端口上的服务与原安装记录不一致。请在「连接设置」中取得修复指令。');
  }
  return { registered: Boolean(registration), connected: running?.connected === true };
}

function reportCompletion({ data, version }, result) {
  const figmaDirectory=path.join(base,'figma');
  console.log(JSON.stringify({
    ...result,
    version,
    pluginManifest:path.join(figmaDirectory,'manifest.json'),
    pairingFile:path.join(data,'pairing-token'),
    next:'回到 Figma 设计同桌，将准备指令发送给豆包工作后自动连接。',
  }));
}

async function removeUnpublishedCandidate() {
  if (!privateCandidate) return;
  // Keep the candidate if another process recorded it, or if recovery
  // metadata cannot be read. Never remove a reused or handed-off release.
  for (const file of ['installation.json','pending-installation.json','pending-activation.json']) {
    let record;
    try { record = JSON.parse(await fs.readFile(path.join(base,file),'utf8')); }
    catch (error) { if (error.code === 'ENOENT') continue; return; }
    if (file === 'pending-activation.json' || typeof record?.release !== 'string' ||
        !path.relative(privateCandidate,record.release)) return;
    try { if (!path.relative(privateCandidate,await fs.realpath(record.release))) return; }
    catch (error) { if (error.code !== 'ENOENT') return; }
  }
  await fs.rm(privateCandidate,{recursive:true,force:true}).catch(() => {});
}

export async function ensureCliRuntime(runtime, install) {
  const root = runtime.appRoot();
  if (await fs.lstat(path.join(root, 'current')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  })) {
    return runtime.checkCurrent(root);
  }
  await install();
}

function cliVersion(binary) {
  const result = spawnSync(binary, ['--version'], { encoding:'utf8', timeout:10000 });
  return result.status === 0 && /^doubao (\d+\.\d+\.\d+)$/.exec(result.stdout.trim())?.[1];
}

function checkCliFeatures(binary) {
  const command = doubaoCommand(binary, ['--help']);
  const help = spawnSync(command.file, command.args, { encoding:'utf8', windowsHide:true, timeout:30000 });
  if (help.status !== 0 || !['acp serve','model list','--export','--permission-mode'].every(flag => help.stdout.includes(flag))) {
    throw updateFailure('doubao_upgrade');
  }
}

async function verifyCliConnection(binary, cwd) {
  const client = new DoubaoACP({binary, cwd});
  // Initialize only. No session, prompt or access to the user's conversation.
  try {
    const info = await client.start(10000);
    requireCompatibleCli(info.agentInfo?.version, 'darwin');
  } finally {
    await client.close();
  }
}

// Download while the old connector can still serve chats. Its own ACP process
// holds a runtime lock until the idle service has actually stopped.
async function stageCliUpgrade(runtime, install) {
  const root = runtime.appRoot();
  const scripts = path.join(runtime.packageRoot, 'scripts');
  const { default: installer } = await import(pathToFileURL(path.join(scripts, 'install.cjs')));
  const { default: updates } = await import(pathToFileURL(path.join(scripts, 'update.cjs')));
  const config = await readRecord(path.join(runtime.packageRoot, 'artifacts.json'));
  installer.validateConfig(config, macCliBaseline);
  runtime.directory(root);
  const artifact = config.platforms[runtime.platform];
  const cached = path.join(root, 'downloads', artifact.sha256.toLowerCase());
  const temporary = await fs.mkdtemp(path.join(root, '.vd-download-'));
  try {
    await installer.cachedArchive(root, temporary, artifact);
    await fs.access(cached);
  } finally {
    await fs.rm(temporary, { recursive:true, force:true });
  }
  return async () => {
    if (!hasNewerRelease(runtime.checkCurrent(root), macCliBaseline)) return;
    const updater = path.join(root, 'current', runtime.updaterName);
    for (let attempt = 0; updates.runtimeBusy(updater, root); attempt++) {
      if (attempt >= 12) throw updateFailure('doubao_upgrade');
      await delay(250);
    }
    // Do not start a new download while the service is offline.
    if (hasNewerRelease(runtime.checkCurrent(root), macCliBaseline)) {
      await fs.access(cached);
      install();
    }
  };
}

// A new installation has no active runtime to replace. Stage its local wheels
// during the phone confirmation, but never activate them without verified login.
export async function prepareDuringLogin(stage, login, verify) {
  const [runtime, session] = await Promise.allSettled([stage(), login()]);
  if (session.status === 'rejected' || !verify()) {
    if (runtime.status === 'fulfilled') await runtime.value.discard?.();
    throw Object.assign(Error('豆包登录未完成。'), { loginFailed: true });
  }
  if (runtime.status === 'rejected') throw runtime.reason;
  return runtime.value;
}

async function main() {
  if(!['setup','install','update','repair','status','uninstall','restart'].includes(action))throw Error('Unknown installation action.');
  if (Number(process.versions.node.split('.')[0]) < 20) throw Error('请先安装 Node.js 20 或更新版本。');
  if (!((process.platform === 'darwin' && process.arch === 'arm64') || (process.platform === 'win32' && process.arch === 'x64'))) {
    throw Error('连接器支持搭载 Apple 芯片的 Mac 和 Windows x64。请安装与本机芯片匹配的 Node.js。');
  }
  if (['setup','install','update','repair'].includes(action)) {
    const host = await import('./doubao-service.js');
    await recoverPendingActivation(base,host,{automatic:waitForTasks,onWaiting:waitForTasks ? () => onPhase('waiting') : undefined});
  }
  const previous = await readRecord(marker);
  if (setup && previous && (await inspectInstallation(previous)).connected) {
    reportCompletion(previous, { existing: true });
    return;
  }
  const setupRepair = setup && previous !== null;

  const pending=await fs.readFile(path.join(base,'pending-installation.json'),'utf8').then(JSON.parse).catch(()=>null);
  const data = setupRepair ? previous.data : process.env.VIZZIE_DOUBAO_DATA || previous?.data || pending?.data || path.join(base, 'data');
  const port = setupRepair ? previous.port : Number(process.env.VIZZIE_DOUBAO_PORT || previous?.port || pending?.port || 4322);
  const label = setupRepair ? previous.label : process.env.VIZZIE_DOUBAO_SERVICE_LABEL || previous?.label || pending?.label || 'com.vizzie.deskmate.doubao';
  const serviceOptions=binary=>({root:data,binary,port,label});
  if(!path.isAbsolute(base)||!path.isAbsolute(data))throw Error('安装目录必须是绝对路径。');
  if(action==='status'){
    if(!previous){console.log(JSON.stringify({installed:false}));process.exit(1);}
    const {service}=await import(pathToFileURL(path.join(previous.release,'scripts/doubao-service.js')));console.log(JSON.stringify(await service('status',serviceOptions(previous.binary))));process.exit();
  }
  if(action==='uninstall'||action==='restart'){
    if(!previous)throw Error('未找到安装记录。');const {service}=await import(pathToFileURL(path.join(previous.release,'scripts/doubao-service.js')));console.log(JSON.stringify(await service(action,serviceOptions(previous.binary))));process.exit();
  }
  const release=JSON.parse(await fs.readFile(path.join(source,'release.json'),'utf8'));
  const prepared = await preparedDependencies(source, process.env.VIZZIE_PREPARED_RUNTIME);
  if (previous && action === 'install' && previous.version !== release.version) {
    throw Error('已安装连接器，请到设计同桌的「连接设置」中更新，以保留正在运行的任务。');
  }
  if(release.product!=='vizzie-deskmate-doubao'||!/^\d+\.\d+\.\d+$/.test(release.version))throw updateFailure('package_invalid');
  if (previous && (setupRepair || action === 'update')) validateTarget(previous.version, release.version);
  for(const [relative,hash]of Object.entries(release.files)){
    if(path.isAbsolute(relative)||relative.split(/[\\/]/).includes('..'))throw updateFailure('package_invalid');
    if(createHash('sha256').update(await fs.readFile(path.join(source,relative))).digest('hex')!==hash)throw updateFailure('package_invalid');
  }
  await fs.mkdir(base,{recursive:true,mode:0o700});await fs.mkdir(data,{recursive:true,mode:0o700});
  // Every unfinished candidate is private to this process, including its CLI.
  // Only a completely prepared recorded release may be reused read-only.
  const digest=createHash('sha256').update(JSON.stringify(release.files)).digest('hex').slice(0,12),prefix=release.version+'-'+digest;
  let reusable;
  // A verified same-version repair must rebuild dependencies even if the old
  // directory still has its ready marker. It uses the normal idle lease.
  const repair = action === 'repair' || setupRepair || (waitForTasks && previous?.version === release.version);
  const candidates = repair ? (setupRepair ? [pending] : []) : [previous, pending];
  for (const candidate of candidates) {
    if(!candidate?.release)continue;const name=path.basename(candidate.release);
    if((name===prefix||name.startsWith(prefix+'-'))&&await fs.readFile(path.join(candidate.release,'.dependencies-ready'),'utf8').catch(()=>null)===digest){reusable=candidate;break;}
  }
  const destination=reusable?.release||path.join(base,'versions',prefix+'-'+randomUUID());
  if (!reusable) {
    await fs.mkdir(path.dirname(destination),{recursive:true,mode:0o700});
    await fs.mkdir(destination,{mode:0o700});
    privateCandidate = destination;
  }
  for(const relative of [...Object.keys(release.files),'release.json']){const target=path.join(destination,relative);if(reusable){const bytes=await fs.readFile(target).catch(()=>null);if(!bytes||!bytes.equals(await fs.readFile(path.join(source,relative))))throw Error('已安装文件缺失或损坏，请执行 repair；当前目录已保留。');}else{await fs.mkdir(path.dirname(target),{recursive:true,mode:0o700});await fs.copyFile(path.join(source,relative),target);}}
  const npmLocations=process.platform==='win32'?[path.join(path.dirname(process.execPath),'node_modules/npm/bin/npm-cli.js')]:[path.resolve(path.dirname(process.execPath),'../lib/node_modules/npm/bin/npm-cli.js')];
  let npmCli;for(const candidate of npmLocations)if(await fs.stat(candidate).then(s=>s.isFile()).catch(()=>false))npmCli=candidate;
  if(!npmCli)throw Error('当前 Node 安装缺少 npm，请重新安装官方 Node 发行包。');
  function npm(args,cwd) {
    try {
      execFileSync(process.execPath,[npmCli,...args,'--registry=https://registry.npmjs.org/','--no-audit','--no-fund'],
        {cwd,stdio:'pipe',env:{...process.env,PATH:path.dirname(process.execPath)+path.delimiter+(process.env.PATH||'')}});
    } catch (error) {
      if (!waitForTasks) throw error;
      const code=String(error.stderr || '').match(/^npm (?:error|ERR!) code ([A-Z_0-9]+)\s*$/mi)?.[1];
      throw publicUpdateFailure(code ? {code} : error);
    }
  }
  const ready=path.join(destination,'.dependencies-ready');
  if(!reusable){
    if (prepared) {
      const tar = process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar';
      execFileSync(tar, ['-xf', prepared.productionArchive, '-C', destination], { timeout: 60000, windowsHide: true });
    } else npm(['ci','--omit=dev','--ignore-scripts'],destination);
    await fs.writeFile(ready,digest,{mode:0o600});
  }
  let binary=process.env.VIZZIE_DOUBAO_BIN||previous?.binary||reusable?.binary;
  if(binary&&!await fs.stat(binary).then(()=>true).catch(()=>false))binary=undefined;
  if(!binary){const found=spawnSync(process.platform==='win32'?'where.exe':'/usr/bin/which',['doubao'],{encoding:'utf8'});if(found.status===0)binary=found.stdout.trim().split(/\r?\n/)[0];}
  if (binary && !path.isAbsolute(binary)) throw Error('豆包 CLI 路径无效。');
  const mac = process.platform === 'darwin';
  let version = mac && binary && cliVersion(binary);
  let upgradeCli;
  if (!binary || hasNewerRelease(version, macCliBaseline) || (mac && repair && !version)) {
    const cliRoot = path.join(destination, 'scripts', 'agent-runtime');
    const scripts = path.join(cliRoot, 'node_modules/@bytedance/doubao-cli/scripts');
    if (!reusable) npm(['ci', '--omit=dev', '--ignore-scripts'], cliRoot);
    const { default: runtime } = await import(pathToFileURL(path.join(scripts, 'runtime.cjs')));
    const install = () => execFileSync(process.execPath, [path.join(scripts, 'install.cjs')], {
      cwd: cliRoot, stdio: 'pipe', windowsHide: true,
    });
    const current = await ensureCliRuntime(runtime, install);
    binary = path.join(cliRoot, 'node_modules/.bin', mac ? 'doubao' : 'doubao.cmd');
    if (mac && hasNewerRelease(current, macCliBaseline)) {
      if (previous) upgradeCli = await stageCliUpgrade(runtime, install);
      else install();
    }
    if (mac && !upgradeCli) version = cliVersion(binary);
  }
  if (!upgradeCli) {
    if (mac) requireCompatibleCli(version);
    checkCliFeatures(binary);
  }
  const authCommand=doubaoCommand(binary,['auth','status','--verify']);
  const checkLogin=()=>spawnSync(authCommand.file,authCommand.args,{encoding:'utf8',windowsHide:true,timeout:30000});
  const authentication=checkLogin();
  let loginDuringSetup = false;
  if(authentication.status!==0){
    const needsLogin=/未登录|请[^\n]*登录|not logged in|login required|please log in/i.test((authentication.stdout||'')+'\n'+(authentication.stderr||''));
    const pendingPath=path.join(base,'pending-installation.json'),pendingTemp=pendingPath+'.'+randomUUID()+'.next';
    try {
      await fs.writeFile(pendingTemp,JSON.stringify({release:destination,binary,data,port,label,version:release.version,needsLogin},null,2),{mode:0o600});
      await fs.rename(pendingTemp,pendingPath);
      privateCandidate = undefined;
    } finally { await fs.rm(pendingTemp,{force:true}).catch(() => {}); }
    if (waitForTasks) throw updateFailure(needsLogin ? 'doubao_login' : 'local_problem');
    loginDuringSetup = needsLogin && setup && !previous && prepared && process.argv[3] === '--agent';
    if (!loginDuringSetup) {
      console.log(JSON.stringify(needsLogin?{needsLogin:true,command:[binary,'login','--qr=png'],next:'扫码完成后，重新执行本安装命令。已有安装记录未改变。'}:{needsLogin:false,verificationFailed:true,next:'暂时无法验证豆包登录状态。请先重试安装；持续失败时用 doubao auth status --verify 检查，已有安装和登录未改变。'}));
      process.exit(needsLogin?4:5);
    }
  }
  if (mac && previous && !upgradeCli) await verifyCliConnection(binary, data);
  const {service,withServiceLock}=await import(pathToFileURL(path.join(destination,'scripts/doubao-service.js')));
  const next = {release:destination,binary,data,port,label,version:release.version};
  const completed = await withServiceLock(port, async maintenanceGuard => {
    let keepUninstalled;
    if (setup) {
      const current = await readRecord(marker);
      if (current) {
        const status = await inspectInstallation(current);
        if (status.connected) {
          await removeUnpublishedCandidate();
          return { installation: current, result: { existing: true } };
        }
        keepUninstalled = !status.registered;
      }
    }
    const stage = () => stagePythonRuntime(data,path.join(destination,'scripts','doubao-python-requirements.txt'),{ prepared });
    const result = await activateInstallation({
      base, previous, next, repair, waitForTasks, keepUninstalled, maintenanceGuard,
      activateCli: upgradeCli && (async () => {
        await upgradeCli();
        requireCompatibleCli(cliVersion(binary));
        checkCliFeatures(binary);
        await verifyCliConnection(binary, data);
      }),
      prepareRuntime: () => {
        if (!loginDuringSetup) return stage();
        console.log(JSON.stringify({ setupPhase: 'login' }));
        return prepareDuringLogin(stage, () => loginForUpdate(binary), () => checkLogin().status === 0);
      },
      confirmRelease: waitForTasks && process.env.VIZZIE_UPDATE_PROOF
        ? () => confirmConnectorRelease(release.version,JSON.parse(process.env.VIZZIE_UPDATE_PROOF)) : undefined,
      onPhase,
    }, service);
    privateCandidate = undefined;
    return { installation: next, result };
  });
  if (waitForTasks) return;
  reportCompletion(completed.installation, completed.result);
}

if (process.argv[1] && pathToFileURL(await fs.realpath(process.argv[1]).catch(() => path.resolve(process.argv[1]))).href === import.meta.url) try {
  await main();
} catch (error) {
  await removeUnpublishedCandidate();
  if (!waitForTasks) {
    if (process.env.VIZZIE_SETUP_DIALOG !== '1') throw error;
    const safe = typeof error.code === 'string' || error.stderr || error.cmd
      ? publicUpdateFailure(error).userMessage : error.message;
    console.log(JSON.stringify({ loginFailed: error.loginFailed, setupError: safe || '安装未完成，请重试。' }));
    process.exit(1);
  }
  const {issue,missingBytes} = publicUpdateFailure(error);
  const updateError = error.updateError === 'release_unavailable' ? 'release_unavailable' : issue;
  console.log(JSON.stringify({updateError,...(missingBytes ? {missingBytes} : {})}));
  process.exitCode = issue === 'doubao_login' ? 4 : 1;
}
