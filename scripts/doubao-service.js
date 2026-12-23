import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packageRoot=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const xml=s=>String(s).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;').replaceAll("'",'&apos;');
const ps=s=>"'"+String(s).replaceAll("'","''")+"'";
const maintenanceGuards=new WeakSet();
// An OS-owned loopback listener is an exclusive mutation lock, released even if
// the installer crashes. It carries no API, credentials, or document data.
export async function withServiceLock(port,work){
  const lockPort=port===65535?65534:port+1,lock=net.createServer(socket=>socket.destroy());
  await new Promise((resolve,reject)=>{lock.once('error',()=>reject(Error(`已有维护操作或本机端口 ${lockPort} 被占用，未改变服务。请稍后重试。`)));lock.listen({host:'127.0.0.1',port:lockPort,exclusive:true},resolve);});
  const guard={port};maintenanceGuards.add(guard);
  try{return await work(guard);}finally{maintenanceGuards.delete(guard);await new Promise(resolve=>lock.close(resolve));}
}
export function macPlist({label,node,entry,root,binary,port,environmentPath}){
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${xml(label)}</string>
<key>ProgramArguments</key><array><string>${xml(node)}</string><string>${xml(entry)}</string></array>
<key>WorkingDirectory</key><string>${xml(root)}</string>
<key>EnvironmentVariables</key><dict><key>PATH</key><string>${xml(environmentPath)}</string><key>VIZZIE_DOUBAO_DATA</key><string>${xml(root)}</string><key>VIZZIE_DOUBAO_BIN</key><string>${xml(binary)}</string><key>VIZZIE_DOUBAO_PORT</key><string>${port}</string></dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer><key>Umask</key><integer>63</integer>
<key>StandardOutPath</key><string>${xml(path.join(root,'service.log'))}</string><key>StandardErrorPath</key><string>${xml(path.join(root,'service-error.log'))}</string></dict></plist>\n`;
}
export function windowsTask({node, bootstrap, entry, root}) {
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Triggers><LogonTrigger><Enabled>true</Enabled></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>10</Count></RestartOnFailure>
    <Hidden>true</Hidden>
  </Settings>
  <Actions Context="Author"><Exec>
    <Command>${xml(node)}</Command>
    <Arguments>${xml(`--require "${bootstrap}" "${entry}"`)}</Arguments>
    <WorkingDirectory>${xml(root)}</WorkingDirectory>
  </Exec></Actions>
</Task>`;
}
async function writeServiceFile(file, contents, encoding) {
  const temporary = file + '.' + randomUUID() + '.next';
  try {
    await fs.writeFile(temporary, contents, {encoding, mode:0o600, flag:'wx'});
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, {force:true});
  }
}
export async function health(port){try{const r=await fetch(`http://127.0.0.1:${port}/health`,{redirect:'error',signal:AbortSignal.timeout(2000)});return r.ok ? await r.json() : null;}catch{return null;}}
export function portOpen(port){return new Promise((resolve,reject)=>{const socket=net.connect({host:'127.0.0.1',port});socket.setTimeout(1500);socket.once('connect',()=>{socket.destroy();resolve(true);});socket.once('error',e=>{socket.destroy();e.code==='ECONNREFUSED'?resolve(false):reject(Error('无法确认连接程序状态：'+e.message));});socket.once('timeout',()=>{socket.destroy();reject(Error('连接程序状态检查超时，未停止服务。'));});});}
// The bridge refuses maintenance while any turn is active. Empty conversations
// have no task to protect and must not reset the grace period on every launch.
export function updateIdleDelay(chats, now = Date.now()) {
  let remaining = 0;
  for (const chat of chats) {
    if (chat.state === 'idle') continue;
    if (!Number.isFinite(chat.updatedAt)) throw Error('无法确认对话空闲时间。');
    remaining = Math.max(remaining, 30_000 - Math.max(0, now - chat.updatedAt));
  }
  return remaining;
}

export async function acquireMaintenance(root,port,{onWaiting, update = false}={}){
  if(!await portOpen(port))return async()=>{};
  const live=await health(port);if(!live)throw Error('连接程序正在监听，但健康检查失败；未停止服务，请检查日志。');
  if(live.product!=='vizzie-deskmate')throw Error(`端口 ${port} 被其他程序使用。`);
  const token=await fs.readFile(path.join(root,'pairing-token'),'utf8').catch(()=>null);if(!token)throw Error('该端口已有另一份 Vizzie 连接。请先通过其安装目录停止它。');
  const headers={Authorization:'Bearer '+token,'Content-Type':'application/json'};
  const owner=randomUUID();
  let waiting = false;
  for (;;) {
    const response = await fetch(`http://127.0.0.1:${port}/maintenance`, {
      method: 'POST', headers, body: JSON.stringify(update ? {owner, update:true} : {owner}), redirect:'error', signal: AbortSignal.timeout(3000),
    });
    const result = await response.json().catch(() => ({}));
    if (response.ok && result.maintenance === true) {
      const release = async () => {
        await fetch(`http://127.0.0.1:${port}/maintenance`, {
          method: 'POST', headers, body: JSON.stringify({active:false, owner, instanceId:result.instanceId}), redirect:'error',
          signal: AbortSignal.timeout(1000),
        }).catch(() => {});
      };
      if (!update || result.idleChecked) return release;
      // Older bridges only check active turns. Read the last activity while
      // the lease protects the snapshot, and give it back before sleeping.
      let remaining;
      try {
        const history = await fetch(`http://127.0.0.1:${port}/chats`, {
          headers, redirect:'error', signal:AbortSignal.timeout(3000),
        });
        if (!history.ok) throw Error('无法确认对话空闲时间。');
        remaining = updateIdleDelay(await history.json());
        if (!remaining) return release;
      } finally {
        if (remaining !== 0) await release();
      }
      if (!waiting) onWaiting?.();
      waiting = true;
      await delay(remaining);
      continue;
    }
    // Shipped connectors up to 0.2.14 have no machine-readable busy code.
    const activeTasks = response.status === 409 && (result.code === 'active_tasks' ||
      (!result.code && result.error === '仍有豆包任务运行，请完成或在 VD 终止后重试。'));
    if (onWaiting && activeTasks) {
      if (!waiting) onWaiting();
      waiting = true;
      await delay(1000);
      continue;
    }
    if (response.status === 404) throw Error('当前旧版连接不支持安全维护，请先完成任务并退出连接程序。');
    throw Error(result.error || '无法取得维护许可，未停止任何进程。');
  }
}
export async function service(action,{root=process.env.VIZZIE_DOUBAO_DATA||path.join(os.homedir(),'.vizzie-deskmate'),port=Number(process.env.VIZZIE_DOUBAO_PORT)||4322,label=process.env.VIZZIE_DOUBAO_SERVICE_LABEL||'com.vizzie.deskmate.doubao',binary=process.env.VIZZIE_DOUBAO_BIN,maintenanceGuard,releaseDirectory=packageRoot,expectedVersion,onWaiting,onSwitch}={}){
  if(!/^com\.vizzie\.deskmate\.doubao(?:\.[a-z0-9-]+)?$/.test(label)||!path.isAbsolute(root)||!Number.isSafeInteger(port)||port<1024||port>65535)throw Error('服务配置无效。');
  if(!['darwin','win32'].includes(process.platform))throw Error('此安装入口支持 macOS 和 Windows。');
  if(action!=='status'&&(!maintenanceGuard||!maintenanceGuards.has(maintenanceGuard)||maintenanceGuard.port!==port))return withServiceLock(port,guard=>service(action,{root,port,label,binary,maintenanceGuard:guard,releaseDirectory,expectedVersion,onWaiting,onSwitch}));
  if(!binary){const finder=process.platform==='win32'?'where.exe':'/usr/bin/which';binary=execFileSync(finder,['doubao'],{encoding:'utf8'}).trim().split(/\r?\n/)[0];}
  if(!path.isAbsolute(binary))throw Error('请先安装豆包 CLI，并提供其绝对路径。');
  await fs.mkdir(root,{recursive:true,mode:0o700});
  const marker=path.join(root,'service-installation.json');
  const current=JSON.parse(await fs.readFile(marker,'utf8').catch(()=>'null'));
  const run=(command,args)=>execFileSync(command,args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe']});
  const tolerate=(command,args)=>spawnSync(command,args,{windowsHide:true,stdio:'ignore'});
  if(action==='status')return {installed:Boolean(current),health:await health(port),platform:process.platform,root,label};
  const cfg={label,node:process.execPath,entry:path.join(releaseDirectory,'bridge','doubao-server.js'),root,binary,port,environmentPath:[path.dirname(process.execPath),path.dirname(binary),process.env.PATH||''].join(path.delimiter)};
  const ready = state => state?.product === 'vizzie-deskmate' && state.connected === true &&
    (!expectedVersion || state.version === expectedVersion);
  if(action==='install' && JSON.stringify(current) === JSON.stringify(cfg)){
    const state = await health(port);
    if(ready(state))return {unchanged:true,health:state,root};
  }
  const releaseMaintenance=await acquireMaintenance(root,port,{onWaiting,update:!!onSwitch && !!onWaiting});
  try{
  await onSwitch?.();
  const waitStopped=async()=>{for(let i=0;i<20;i++){if(!await portOpen(port))return;await new Promise(r=>setTimeout(r,250));}throw Error('服务仍在监听，已保留安装记录；请检查日志。');};
  if(process.platform==='darwin'){
    const domain=`gui/${process.getuid()}`,target=domain+'/'+label,plist=path.join(os.homedir(),'Library','LaunchAgents',label+'.plist');
    const stop=async()=>{const present=tolerate('/bin/launchctl',['print',target]);if(present.status===0){run('/bin/launchctl',['bootout',target]);for(let i=0;i<20&&tolerate('/bin/launchctl',['print',target]).status===0;i++)await new Promise(r=>setTimeout(r,250));if(tolerate('/bin/launchctl',['print',target]).status===0)throw Error('LaunchAgent 仍已注册，未删除安装记录。');}await waitStopped();};
    if(action==='uninstall'||action==='stop'){await stop();if(action==='uninstall'){await fs.rm(plist,{force:true});await fs.rm(marker,{force:true});}return {stopped:true,dataRetained:true,root};}
    if(!['install','restart','repair'].includes(action))throw Error('Unknown service action.');
    await stop();await fs.mkdir(path.dirname(plist),{recursive:true});await fs.writeFile(plist,macPlist(cfg),{mode:0o600});run('/usr/bin/plutil',['-lint',plist]);run('/bin/launchctl',['bootstrap',domain,plist]);run('/bin/launchctl',['enable',target]);run('/bin/launchctl',['kickstart',target]);
  }else{
    const taskName='VizzieDeskmateDoubao'+label.slice('com.vizzie.deskmate.doubao'.length);
    const taskState=()=>run('powershell.exe',['-NoProfile','-NonInteractive','-Command',`$task = Get-ScheduledTask -TaskName ${ps(taskName)} -ErrorAction SilentlyContinue; if ($task) { [string]$task.State }`]).trim();
    const stop=async()=>{if(taskState()==='Running')run('schtasks.exe',['/End','/TN',taskName]);for(let i=0;i<20&&taskState()==='Running';i++)await new Promise(r=>setTimeout(r,250));if(taskState()==='Running')throw Error('计划任务仍在运行，未删除安装记录。');await waitStopped();};
    if(action==='uninstall'||action==='stop'){await stop();if(action==='uninstall'){if(taskState())run('schtasks.exe',['/Delete','/TN',taskName,'/F']);if(taskState())throw Error('计划任务仍存在，未删除安装记录。');await fs.rm(marker,{force:true});}return {stopped:true,dataRetained:true,root};}
    if(!['install','restart','repair'].includes(action))throw Error('Unknown service action.');
    await stop();
    const bootstrap = path.join(root, 'start-bridge.cjs');
    const taskFile = path.join(root, 'scheduled-task.xml');
    await writeServiceFile(bootstrap, await fs.readFile(new URL('./doubao-service-env.cjs', import.meta.url)));
    await writeServiceFile(path.join(root, 'start-bridge.json'), JSON.stringify(cfg, null, 2));
    await writeServiceFile(taskFile, '\ufeff' + windowsTask({ ...cfg, bootstrap }), 'utf16le');
    run('schtasks.exe', ['/Create', '/TN', taskName, '/XML', taskFile, '/F']);
    run('schtasks.exe', ['/Run', '/TN', taskName]);
  }
  // A cold CLI session alone may take 60 s. Only extend the wait for the
  // expected connector while it explicitly reports startup in progress.
  const started = Date.now();
  do {
    const state = await health(port);
    if (ready(state)) {
      await writeServiceFile(marker, JSON.stringify(cfg, null, 2));
      return {installed:true,health:state,root,label};
    }
    const starting = state?.product === 'vizzie-deskmate' && state.starting === true &&
      (!expectedVersion || state.version === expectedVersion);
    if (starting && state.issue === 'doubao_upgrade') throw Error('豆包尚未切换到所需版本。');
    if (!starting && Date.now() - started >= 15_000) break;
    await delay(500);
  } while (Date.now() - started < 90_000);
  throw Error('连接程序启动后未能确认目标版本可用。');
  }finally{await releaseMaintenance();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(await fs.realpath(process.argv[1]).catch(()=>path.resolve(process.argv[1]))).href)service(process.argv[2]||'status').then(x=>console.log(JSON.stringify(x))).catch(error=>{console.error(error.message);process.exitCode=1;});
