import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const native = 'codex-cli/CodexCLI.app/Contents/MacOS/codex';

function executable(file) {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch { return false; }
}

async function registeredAppBinary() {
  // Launch Services can return an arbitrary bundle outside Applications.
  // Check the actual executable's signer before trusting that location.
  try {
    const { stdout } = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e',
      'ObjC.import("AppKit"); $.NSWorkspace.sharedWorkspace.URLForApplicationWithBundleIdentifier("com.openai.codex").path.js'],
      { timeout:1000 });
    const app = stdout.trim();
    if (!path.isAbsolute(app)) return;
    const file = [native, 'codex'].map(name => path.join(app, 'Contents/Resources', name)).find(executable);
    if (!file) return;
    await run('/usr/bin/codesign', ['--verify',
      '-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2"', file], { timeout:1500 });
    return file;
  } catch { return undefined; }
}

export async function macCodexBinary({ home = os.homedir(), searchPath = process.env.PATH || '',
  applications = ['/Applications', path.join(home, 'Applications')], registered = registeredAppBinary,
  fallback = [path.join(home, '.local/bin/codex'), '/opt/homebrew/bin/codex', '/usr/local/bin/codex'] } = {}) {
  for (const dir of searchPath.split(':')) {
    if (path.isAbsolute(dir) && executable(path.join(dir, 'codex'))) return path.join(dir, 'codex');
  }
  for (const app of ['ChatGPT.app', 'Codex.app']) {
    for (const dir of applications) {
      for (const name of ['codex-cli/bin/codex', native, 'codex']) {
        const file = path.join(dir, app, 'Contents/Resources', name);
        if (executable(file)) return file;
      }
    }
  }
  const bundled = await registered();
  if (bundled) return bundled;
  const cli = fallback.find(executable);
  if (!cli) throw Error('未找到 Codex CLI。');
  return cli;
}
