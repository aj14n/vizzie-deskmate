import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

function launch(scenario, setup) {
  // In a sized frame, route Figma messages to the same mock as a standalone test.
  if (window.parent !== window) window.parent.postMessage = (...args) => window.postMessage(...args);
  const errors = [];
  window.addEventListener('error', e => errors.push(e.message));
  window.addEventListener('unhandledrejection', e => errors.push(e.reason?.stack || e.reason));
  const $ = selector => document.querySelector(selector);
  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  const native = pluginMessage => dispatchEvent(new MessageEvent('message', { data: { pluginMessage } }));
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const click = async selector => {
    const button = $(selector);
    check(button && !button.disabled, 'missing or disabled ' + selector);
    button.click();
    await tick(30);
  };
  const open = async id => {
    if ($('#history-drawer-btn').ariaExpanded !== 'true') await click('#history-drawer-btn');
    await click('[data-chat-id=' + id + ']');
  };
  const editor = () => $('#prompt-editor');
  const input = async (...nodes) => {
    editor().replaceChildren(...nodes);
    editor().dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
  };

  const attach = async (name, bytes) => {
    const picker = $('input[type=file]'), transfer = new DataTransfer();
    transfer.items.add(new File(['abc'], name));
    picker.files = transfer.files;
    if (bytes !== undefined) Object.defineProperty(picker.files[0], 'size', { value: bytes });
    picker.dispatchEvent(new Event('change', { bubbles: true }));
    // FileReader completes outside Chrome's virtual clock. Let the actual composer signal readiness.
    do { await tick(); } while ($('#attach-btn').disabled);
  };

  // Set up the browser boundaries before the bundled panel asks Figma to initialize.
  // Tests supply the protocol, routes and any deliberately late host responses.
  async function connector({ onHost, manualReady = false }) {
    const boot = Promise.withResolvers(), first = Promise.withResolvers();
    const host = [], sockets = [], outgoing = [], requests = [];
    const routes = {
      '/health': { product: 'vizzie-deskmate', localReady: true, connected: true, version: '0.2.27' },
      '/connector-update': { updateProtocol: 3, phase: 'idle', required: false },
    };
    window.postMessage = ({ pluginMessage: message }) => {
      if (!message) return;
      host.push(message);
      if (message.type === 'init') boot.resolve(message);
      else return onHost?.(message);
    };
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() {
        sockets.push(this);
        first.resolve(this);
        if (!manualReady) setTimeout(() => {
          this.onopen();
          const rows = routes['/chats'];
          this.receive({ type: 'ready', chats: Array.isArray(rows) ? rows : [] });
        }, 0);
      }
      receive(message) { return this.onmessage({ data: JSON.stringify(message) }); }
      close() { if (this.readyState === 1) { this.readyState = 3; this.onclose(); } }
      send(text) { outgoing.push(JSON.parse(text)); }
    };
    window.fetch = async (url, { body, method = 'GET', headers, redirect, signal } = {}) => {
      const { pathname: path, search, port } = new URL(url);
      const call = { path, search, port, method, headers, redirect, body: body && JSON.parse(body), signal };
      requests.push(call);
      const route = routes[method === 'GET' ? path : method + ' ' + path];
      if (route === undefined) {
        errors.push('Unexpected ' + method + ' ' + path);
        return Response.json({}, { status: 404 });
      }
      const result = typeof route === 'function' ? await route(call) : route;
      // Chrome's virtual clock can outrun the native body stream. Only binary and error routes need it.
      if (result instanceof Response) return result;
      const data = structuredClone(result ?? {});
      return { ok: true, status: 200, json: async () => data };
    };
    const emit = (chat, kind, data, requestId, state = kind === 'finished' ? data.state : undefined) => {
      const event = { seq: ++chat.seq, kind, data, requestId, at: Date.now() };
      chat.events.push(event);
      if (kind === 'user' || kind === 'finished') chat.updatedAt = event.at;
      if (state) chat.state = state;
      const { id, title, updatedAt, seq } = chat;
      return sockets.at(-1).receive({ type: 'event', chatId:id, event, summary:state && {id,title,updatedAt,seq,state} });
    };
    const beginTurn = (chat, requestId, text, started = {}) => {
      emit(chat, 'user', { text }, requestId, 'connecting');
      return emit(chat, 'started', started, requestId, 'running');
    };
    return { init: await boot.promise, first: first.promise, host, sockets, outgoing, requests, routes, emit, beginTurn };
  }
  const controls = { $, tick, native, check, click, open, editor, input, attach, connector };
  Promise.resolve(setup?.(controls)).then(panel => scenario({ ...controls, ...panel })).then(
    () => window.parent.document.body.textContent = errors.length ? errors.join(' | ') : 'passed',
    e => window.parent.document.body.textContent = (e.stack || String(e)) + ' :: ' + errors.join(' | ') + ' :: ' + document.body.innerText.slice(0,650),
  );
}

export async function runPanel(t, scenario, setup, width) {
  const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(path => path && existsSync(path));
  const panel = new URL('../public-doubao/index.html', import.meta.url);
  if (!process.env.CI && !chrome) return t.skip('requires Chrome or CHROME_BIN');
  assert.ok(chrome, 'set CHROME_BIN to run panel tests');
  assert.ok(existsSync(panel), 'build the panel with npm run build first');
  const dir = mkdtempSync(join(tmpdir(), 'vd-panel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'panel.html');
  const html = readFileSync(panel, 'utf8').replace('<head>', () => '<head><script>(' + launch + ')(' + scenario + ',' + setup + ')</script>');
  // Headless Chrome enforces a 500px minimum window width. An iframe uses the actual plugin viewport.
  writeFileSync(file, width
    ? `<iframe width="${width}" height="680" srcdoc="${html.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`
    : html);
  const { stdout } = await promisify(execFile)(chrome, ['--headless', '--use-mock-keychain', '--user-data-dir=' + dir, '--no-first-run',
    '--disable-background-networking', '--virtual-time-budget=50000', '--dump-dom', pathToFileURL(file).href], { timeout: 15000 });
  assert.equal(stdout.match(/<body>([^<]+)<\/body>/)?.[1] ?? 'panel did not finish', 'passed');
}
