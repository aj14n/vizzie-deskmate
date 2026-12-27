import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { VERSION } from './doubao-version.js';

// App Server's stdio transport is newline-delimited JSON-RPC. A lost response
// rejects its caller; only the owner of the thread can reconcile a lost turn.
export function startAppServer({ cwd, binary = 'codex', onMessage, onClose }) {
  const args = ['app-server', '--listen', 'stdio://'];
  // An explicit npm launcher path can use the connector's Node without a shell.
  if (/\.[cm]?js$/i.test(binary)) {
    args.unshift(binary);
    binary = process.execPath;
  }
  const child = spawn(binary, args, {
    cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    detached: process.platform !== 'win32',
  });
  const pending = new Map();
  let sequence = 0, closed = false;

  function close() {
    if (closed) return;
    closed = true;
    for (const call of pending.values()) call.reject(Error('Codex 连接已断开。'));
    pending.clear();
    child.stdin.end();
    if (child.pid && child.exitCode === null && !child.signalCode) {
      const timer = setTimeout(() => {
        try {
          if (process.platform === 'win32') child.kill();
          else process.kill(-child.pid, 'SIGKILL');
        } catch { /* already exited */ }
      }, 2000);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
    onClose();
  }
  child.on('error', close);
  child.once('exit', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  const lines = createInterface({ input: child.stdout });
  lines.on('close', close);
  lines.on('line', line => {
    if (closed || !line.trim()) return;
    let message;
    try { message = JSON.parse(line); } catch { return close(); }
    if (message.method) return onMessage(message);
    const call = pending.get(message.id);
    if (!call) return;
    if (message.error) call.reject(Object.assign(Error(message.error.message), { code:message.error.code }));
    else call.resolve(message.result);
  });

  function send(message) {
    if (closed) throw Error('Codex 连接已断开。');
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  async function request(method, params = {}, softTimeoutMs) {
    const id = ++sequence;
    // Optional lookups and best-effort cleanup must not disconnect other threads.
    const timer = softTimeoutMs == null ? setTimeout(close, 20_000)
      : setTimeout(() => pending.get(id)?.reject(Error('Codex 请求超时。')), softTimeoutMs);
    try {
      return await new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        send({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      pending.delete(id);
    }
  }
  const ready = request('initialize', {
    clientInfo: { name:'vizzie-deskmate', title:'Vizzie Deskmate', version:VERSION },
    capabilities: { experimentalApi:true }, // thread/backgroundTerminals/terminate
  }).then(() => send({ method:'initialized' }));
  return { ready, request, send, close };
}
