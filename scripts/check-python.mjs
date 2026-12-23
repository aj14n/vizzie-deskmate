import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function checkPython(platform = process.platform, run = spawnSync) {
  const candidates = platform === 'win32' ? [['py', '-3'], ['python3'], ['python']] : [['python3'], ['python']];
  for (const [command, ...prefix] of candidates) {
    const probe = run(command, [...prefix, '-c', 'import sys; sys.exit(sys.version_info.major != 3)'], { stdio: 'ignore' });
    if (probe.status !== 0 || probe.error) continue;
    const result = run(command, [...prefix, '-m', 'unittest', 'discover', '-s', 'test', '-p', '*_test.py'], { stdio: 'inherit' });
    if (result.status !== 0 || result.error) {
      throw Error(`Python 单测失败（${[command, ...prefix].join(' ')}，${result.error?.message ?? result.signal ?? result.status}）。`);
    }
    return;
  }
  throw Error('找不到可用的 Python 3 解释器，请检查安装和 PATH。');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { checkPython(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
