import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function openUpdateDesktop(destination, platform = process.platform, execute = run) {
  if (destination !== 'storage' && destination !== 'doubaoWork') throw Error('未知的更新操作。');
  let program, args;
  if (platform === 'darwin') {
    program = '/usr/bin/open';
    args = destination === 'storage' ? ['x-apple.systempreferences:com.apple.settings.Storage'] : ['-b','com.work.pc.doubao'];
  } else if (platform === 'win32') {
    program = 'powershell.exe';
    const uri = destination === 'storage' ? 'ms-settings:storagesense' : 'doubaoworkapp://';
    args = ['-NoProfile','-NonInteractive','-Command', "Start-Process -ErrorAction Stop -FilePath '"+uri+"'"];
  } else throw Error('当前系统不支持此操作。');
  await execute(program,args,{windowsHide:true,timeout:3500,maxBuffer:4096});
}
