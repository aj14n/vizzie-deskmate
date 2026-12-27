import { hasNewerRelease, isVersion } from './doubao-version.js';
import { updateFailure } from './doubao-update-issues.js';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Windows npm .cmd shims cannot be spawned as executables without a shell. Use the official JS launcher. */
export function doubaoCommand(
  binary,
  args,
  {
    platform = process.platform,
    node = process.execPath,
    exists = fs.existsSync,
    realpath = fs.realpathSync,
  } = {}
) {
  if (binary.endsWith('.cjs')) return { file: node, args: [binary, ...args] };
  if (platform !== 'win32') {
    // A previous npm installation may only have a symlink with an env-node
    // shebang. Reuse the managed Node when its target is the official script.
    if (path.isAbsolute(binary) && exists(binary)) {
      const launcher = realpath(binary);
      if (launcher.endsWith('/@bytedance/doubao-cli/scripts/run.cjs'))
        return { file: node, args: [launcher, ...args] };
    }
    return { file: binary, args };
  }
  const win = path.win32;
  if (!win.isAbsolute(binary))
    binary = execFileSync('where.exe', [binary], { encoding: 'utf8', windowsHide: true })
      .trim()
      .split(/\r?\n/)[0];
  if (!/\.(?:cmd|bat)$/i.test(binary)) return { file: binary, args };
  const directory = win.dirname(binary),
    candidates = [];
  for (const base of [win.join(directory, 'node_modules'), win.resolve(directory, '..')])
    candidates.push(win.join(base, '@bytedance', 'doubao-cli', 'scripts', 'run.cjs'));
  const launcher = candidates.find(exists);
  if (!launcher)
    throw Error('找不到官方豆包 CLI 的 Node 启动器，请重新安装 @bytedance/doubao-cli。');
  return { file: node, args: [launcher, ...args] };
}

export async function account(binary = 'doubao', verify = false, signal) {
  const command = doubaoCommand(binary, ['auth', 'status', ...(verify ? ['--verify'] : [])]);
  let output;
  try {
    const {stdout,stderr} = await exec(command.file, command.args, {
      // Local status guards each chat request. Only online verification
      // during sign-in and startup needs a network round trip.
      timeout:verify ? 12_000 : 4_000,maxBuffer:16384,signal,windowsHide:true,env:{...process.env,DOUBAO_CLI_NO_UPDATE_CHECK:'1'},
    });
    const id = stdout.match(/(?:用户 ID|User ID)\s*[:：]\s*(\d+)/i)?.[1];
    if (id) return id;
    output = stdout + '\n' + stderr;
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'ENOENT') throw Object.assign(Error('正在等待豆包更新。'), {issue:'doubao_upgrade'});
    output = [error.stdout,error.stderr].join('\n');
  }
  // A timeout, network failure or malformed response never starts a login.
  const required = /未登录|登录(?:已)?失效|登录(?:已)?过期|请(?:先|重新)?登录|not logged in|login required|please log in|session expired/i.test(output);
  throw Object.assign(Error(required ? '请登录豆包工作。' : '暂时无法确认豆包账号。'),
    {accountIssue:required ? 'login_required' : 'account_unavailable'});
}

// Check the installed binary at setup and the version advertised by the live ACP connection.
export const cliBaseline = JSON.parse(
  fs.readFileSync(new URL('../scripts/agent-runtime/package.json', import.meta.url))
).dependencies['@bytedance/doubao-cli'];
export function requireCompatibleCli(version) {
  if (!isVersion(version)) throw updateFailure('cli_unknown');
  if (hasNewerRelease(version, cliBaseline)) {
    throw Object.assign(Error('豆包工作需要更新，已有任务不会被中断。'), {
      issue: 'doubao_upgrade',
    });
  }
}
