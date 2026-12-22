import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { StringDecoder } from 'node:string_decoder';
import { VERSION } from './doubao-version.js';
import { doubaoCommand, requireCompatibleCli } from './doubao-command.js';

const exec = promisify(execFile);
const MAX_LINE = 16 * 1024 * 1024;
// The native runtime may retry workspace downloads for several minutes during session setup.
const SESSION_SETUP_TIMEOUT_MS = 5 * 60_000;

export function defaultModel(models) {
  const usable = models.filter(model => typeof model?.id === 'string' && model.id);
  const model = usable.find(entry => entry.is_default === true) || usable[0];
  if (!model) throw Error('当前账号没有可用模型，请在豆包工作中确认模型权限。');
  const efforts = Array.isArray(model.efforts) ? model.efforts : [];
  const effort = efforts.includes(model.default_effort) ? model.default_effort : efforts[0];
  return { model: model.id, effort, fallback: null };
}

export async function discoverModels(binary = 'doubao') {
  const command=doubaoCommand(binary,['model','list','--json']);
  const { stdout } = await exec(command.file, command.args, { timeout: 30000, maxBuffer: MAX_LINE });
  const data = JSON.parse(stdout);
  if (data.is_error || !Array.isArray(data.result?.models)) throw Error('无法读取豆包模型目录。');
  return data.result.models;
}

/** A native ACP connection. Session history is restored by the CLI. */
export class DoubaoACP extends EventEmitter {
  constructor({ binary = 'doubao', cwd, model, effort, readTextFile = false, formElicitation = false, sessionSetupTimeoutMs = SESSION_SETUP_TIMEOUT_MS, spawnProcess = spawn } = {}) {
    super();
    this.options = { binary, cwd, model, effort, readTextFile, formElicitation };
    this.spawnProcess = spawnProcess;
    this.sessionSetupTimeoutMs = sessionSetupTimeoutMs;
    this.pending = new Map();
    this.nextId = 0;
    this.ended = false;
    this.buffer = '';
    this.decoder = new StringDecoder('utf8');
  }
  async start() {
    if (this.ready) return this.ready;
    this.ready = this.connect();
    return this.ready;
  }
  async connect() {
    const { binary, cwd, model, effort, readTextFile, formElicitation } = this.options;
    const command=doubaoCommand(binary,['acp', 'serve', ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])]);
    this.child = this.spawnProcess(command.file, command.args,
      { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
        env: { ...process.env, DOUBAO_CLI_NO_UPDATE_CHECK: '1' } });
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => this.fail(Error(`豆包 ACP 连接已结束 (${code ?? signal})。`)));
    // stderr may include account/runtime metadata; never forward raw diagnostics to the UI.
    this.child.stderr.on('data', () => {});
    this.child.stdout.on('data', bytes => this.consume(bytes));
    const info = await this.request('initialize', { protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile, writeTextFile: false }, terminal: false,
        ...(formElicitation ? { elicitation: { form: {} } } : {}) },
      clientInfo: { name: 'vizzie-deskmate', version: VERSION } });
    if (info.agentInfo?.name === 'doubao') requireCompatibleCli(info.agentInfo.version);
    if (!info.agentCapabilities?.loadSession) throw Error('此豆包版本不支持原生会话恢复。');
    this.info = info;
    return info;
  }
  consume(bytes) {
    this.buffer += this.decoder.write(bytes);
    if (Buffer.byteLength(this.buffer) > MAX_LINE) return this.fail(Error('豆包事件超过大小限制。'));
    let offset;
    while ((offset = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, offset); this.buffer = this.buffer.slice(offset + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { this.fail(Error('豆包返回了无效的 ACP 事件。')); return; }
      if (message.method) {
        if (message.id !== undefined) this.emit('request', message);
        else this.emit('notification', message);
      } else {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        clearTimeout(pending.timer); this.pending.delete(message.id);
        if (message.error) {
          const { message: text, code, data } = message.error;
          // Never relay arbitrary native error metadata to history or the panel.
          const error = Object.assign(Error(text), { code });
          if (data?.reason === 'stop_unconfirmed') error.data = { reason: data.reason };
          pending.reject(error);
        }
        else pending.resolve(message.result);
      }
    }
  }
  send(message) {
    if (this.ended || !this.child || this.child.killed || this.child.stdin.writableEnded || this.child.stdin.destroyed) throw Error('豆包未连接。');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  request(method, params, timeoutMs = 60000) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeoutMs ? setTimeout(() => {
        this.pending.delete(id); reject(Object.assign(Error(`豆包 ${method} 超时；不会自动重发任务。`), { code: 'ACP_TIMEOUT' }));
      }, timeoutMs) : null;
      this.pending.set(id, { resolve, reject, timer });
      try { this.send({ id, method, params }); } catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  respond(id, result) { this.send({ id, result }); }
  reject(id, message) { this.send({ id, error: { code: -32601, message } }); }
  create(cwd, mcpServers = []) { return this.request('session/new', { cwd, mcpServers }, this.sessionSetupTimeoutMs); }
  load(sessionId, cwd, mcpServers = []) { return this.request('session/load', { sessionId, cwd, mcpServers }, this.sessionSetupTimeoutMs); }
  configure(sessionId, configId, value) { return this.request('session/set_config_option', { sessionId, configId, value }); }
  prompt(sessionId, text, attachments = []) {
    return this.request('session/prompt', { sessionId, prompt: text ? [{ type: 'text', text }, ...attachments] : attachments }, 0);
  }
  cancel(sessionId) { this.send({ method: 'session/cancel', params: { sessionId } }); }
  fail(error) {
    if (this.ended) return;
    this.ended = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(error); }
    this.pending.clear();
    this.emit('disconnect', error);
  }
  close() {
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return this.closing ?? Promise.resolve(true);
    this.closing ??= new Promise(resolve => {
      const signal = value => {
        try {
          if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, value);
          else child.kill(value);
        } catch { child.kill(value); }
      };
      const terminate = setTimeout(() => signal('SIGTERM'), 750);
      const force = setTimeout(() => signal('SIGKILL'), 2250);
      const deadline = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        this.fail(Error('豆包 ACP 连接已停止响应。'));
        finish(false);
      }, 3500);
      const exited = () => finish(true);
      const finish = confirmed => {
        clearTimeout(terminate);
        clearTimeout(force);
        clearTimeout(deadline);
        child.off('exit', exited);
        child.off('close', exited);
        resolve(confirmed);
      };
      child.once('exit', exited);
      child.once('close', exited);
      child.stdin.end();
    });
    return this.closing;
  }
}
