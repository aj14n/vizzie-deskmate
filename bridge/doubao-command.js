import { hasNewerRelease, isVersion } from '../src/doubao-updates.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

/** Windows npm .cmd shims cannot be spawned as executables without a shell. Use the official JS launcher. */
export function doubaoCommand(binary,args,{platform=process.platform,node=process.execPath,exists=fs.existsSync}={}){
  if(platform!=='win32')return{file:binary,args};
  const win=path.win32;
  if(!win.isAbsolute(binary))binary=execFileSync('where.exe',[binary],{encoding:'utf8',windowsHide:true}).trim().split(/\r?\n/)[0];
  if(!/\.(?:cmd|bat)$/i.test(binary))return{file:binary,args};
  const directory=win.dirname(binary),candidates=[];
  for(const base of [win.join(directory,'node_modules'),win.resolve(directory,'..')])candidates.push(win.join(base,'@bytedance','doubao-cli','scripts','run.cjs'));
  const launcher=candidates.find(exists);if(!launcher)throw Error('找不到官方豆包 CLI 的 Node 启动器，请重新安装 @bytedance/doubao-cli。');
  return{file:node,args:[launcher,...args]};
}

// Check the installed binary at setup and the version advertised by the live ACP connection.
export const macCliBaseline = '2.41.1';
export function requireCompatibleCli(version, platform = process.platform) {
  if (platform !== 'darwin') return;
  if (!isVersion(version) || hasNewerRelease(version, macCliBaseline)) {
    throw Object.assign(Error('请先通过豆包官方渠道更新豆包 CLI，已有任务不会被中断。'), {issue:'doubao_upgrade'});
  }
}
