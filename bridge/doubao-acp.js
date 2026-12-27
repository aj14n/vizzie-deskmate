import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { VERSION } from './doubao-version.js';
import { doubaoCommand, requireCompatibleCli } from './doubao-command.js';

const exec = promisify(execFile);
const MAX_LINE = 16 * 1024 * 1024;
// Limit silent control traffic independently of model work. A large session
// can keep replaying for the previous maximum while it is actually advancing.
const CONTROL_IDLE_MS = 12_000;
const REPLAY_LIMIT_MS = 5 * 60_000;

export function defaultModel(models) {
  const usable = models.filter(model => typeof model?.id === 'string' && model.id);
  const model = usable.find(entry => entry.is_default === true) || usable[0];
  if (!model) throw Error('当前账号没有可用模型，请在豆包工作中确认模型权限。');
  const efforts = Array.isArray(model.efforts) ? model.efforts : [];
  const effort = efforts.includes(model.default_effort) ? model.default_effort : efforts[0];
  return { model: model.id, effort };
}

export async function discoverModels(binary = 'doubao') {
  const command=doubaoCommand(binary,['model','list','--json']);
  const { stdout } = await exec(command.file, command.args, { timeout: CONTROL_IDLE_MS, maxBuffer: MAX_LINE });
  const data = JSON.parse(stdout);
  if (data.is_error || !Array.isArray(data.result?.models)) throw Error('无法读取豆包模型目录。');
  return data.result.models;
}

/** A native ACP connection. Session history is restored by the CLI. */
export class DoubaoACP extends EventEmitter {
  constructor({ binary = 'doubao', cwd, model, effort, readTextFile = false, formElicitation = false, spawnProcess = spawn } = {}) {
    super();
    this.options = { binary, cwd, model, effort, readTextFile, formElicitation };
    this.spawnProcess = spawnProcess;
    this.pending = new Map();
    this.nextId = 0;
    this.ended = false;
    this.buffer = '';
  }
  start(timeoutMs) {
    return this.ready ??= this.connect(timeoutMs);
  }
  async connect(timeoutMs) {
    const { binary, cwd, model, effort, readTextFile, formElicitation } = this.options;
    const command=doubaoCommand(binary,['acp', 'serve', ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : [])]);
    this.child = this.spawnProcess(command.file, command.args,
      { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
        env: { ...process.env, DOUBAO_CLI_NO_UPDATE_CHECK: '1' } });
    this.child.stdin.on('error', error => this.fail(error));
    this.child.on('error', error => this.fail(error));
    this.child.on('exit', (code, signal) => this.fail(Error(`豆包 ACP 连接已结束 (${code ?? signal})。`)));
    // The process can outlive its response pipe, including during a permission prompt.
    const pipeClosed = () => this.fail(Error('豆包 ACP 连接已结束。'));
    this.child.stdout.on('end', pipeClosed);
    this.child.stdout.on('close', pipeClosed);
    this.child.stdout.on('error', pipeClosed);
    // stderr may include account/runtime metadata; never forward raw diagnostics to the UI.
    this.child.stderr.on('error', pipeClosed);
    this.child.stderr.resume();
    this.child.stdout.setEncoding('utf8').on('data', text => this.consume(text));
    const info = await this.request('initialize', { protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile, writeTextFile: false }, terminal: false,
        ...(formElicitation ? { elicitation: { form: {} } } : {}) },
      clientInfo: { name: 'vizzie-deskmate', version: VERSION } }, timeoutMs);
    requireCompatibleCli(info?.agentInfo?.name === 'doubao' ? info.agentInfo.version : undefined);
    if (!info.agentCapabilities?.loadSession) throw Error('此豆包版本不支持原生会话恢复。');
    return info;
  }
  consume(text) {
    if (this.ended || this.closing) return;
    this.buffer += text;
    let offset;
    while ((offset = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, offset); this.buffer = this.buffer.slice(offset + 1);
      if (Buffer.byteLength(line) > MAX_LINE) return this.fail(Error('豆包事件超过大小限制。'));
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { this.fail(Error('豆包返回了无效的 ACP 事件。')); return; }
      if (message.method) {
        if (message.id !== undefined) this.emit('request', message);
        else {
          const kind = message.params?.update?.sessionUpdate;
          if (message.method === 'session/update' && message.params?.sessionId && kind && kind !== 'available_commands_update') {
            for (const pending of this.pending.values()) {
              if (pending.replay === message.params.sessionId) pending.until = Date.now() + pending.timeoutMs;
            }
          }
          this.emit('notification', message);
        }
        if (this.ended || this.closing) return;
      } else if (message.error) {
        const { message: reason, code, data } = message.error;
        // Never relay arbitrary native error metadata to history or the panel.
        const error = Object.assign(Error(reason), { code });
        if (data?.reason === 'stop_unconfirmed') error.data = { reason: data.reason };
        this.settle(message.id, error);
      } else this.settle(message.id, null, message.result);
    }
    if (Buffer.byteLength(this.buffer) > MAX_LINE) this.fail(Error('豆包事件超过大小限制。'));
  }
  send(message) {
    if (this.ended || !this.child || this.child.killed || this.child.stdin.writableEnded || this.child.stdin.destroyed) throw Error('豆包未连接。');
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }
  settle(id, error, result) {
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(error);
    else call.resolve(result);
  }
  request(method, params, timeoutMs = CONTROL_IDLE_MS) {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const call = { resolve, reject, timeoutMs };
      if (method === 'session/load') call.replay = params.sessionId;
      const limit = Date.now() + REPLAY_LIMIT_MS;
      const expire = () => {
        const remaining = Math.min(limit, call.until ?? 0) - Date.now();
        if (remaining > 0) call.timer = setTimeout(expire, remaining);
        else this.settle(id, Object.assign(Error('连接豆包超时，本次请求未自动重发。'), { code: 'ACP_TIMEOUT' }));
      };
      if (timeoutMs) call.timer = setTimeout(expire, timeoutMs);
      this.pending.set(id, call);
      try { this.send({ id, method, params }); } catch (error) { this.settle(id, error); }
    });
  }
  respond(id, result) { this.send({ id, result }); }
  reject(id, message) { this.send({ id, error: { code: -32601, message } }); }
  create(cwd, mcpServers = []) { return this.request('session/new', { cwd, mcpServers }); }
  load(sessionId, cwd, mcpServers = []) { return this.request('session/load', { sessionId, cwd, mcpServers }); }
  // Only after a bound session/load returned Resource not found. A generic
  // resource failure, incomplete list or failed lookup is not a read-only verdict.
  async confirmsMissingSession(sessionId, cwd) {
    const result = await this.request('session/list', { cwd }).catch(() => null);
    return Array.isArray(result?.sessions) && result.nextCursor == null &&
      result.sessions.every(entry => entry?.cwd === cwd && typeof entry.sessionId === 'string'
        && entry.sessionId && entry.sessionId !== sessionId);
  }
  configure(sessionId, configId, value) { return this.request('session/set_config_option', { sessionId, configId, value }); }
  prompt(sessionId, text, attachments = []) {
    return this.request('session/prompt', { sessionId, prompt: text ? [{ type: 'text', text }, ...attachments] : attachments }, 0);
  }
  cancel(sessionId) { this.send({ method: 'session/cancel', params: { sessionId } }); }
  fail(error) {
    if (this.ended) return;
    this.ended = true;
    for (const id of this.pending.keys()) this.settle(id, error);
    void this.close();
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
