import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

// Run inside the built panel. Only the Figma host and the connector are simulated.
function stopWhileWaiting() {
  const chat = { id: 'A', state: 'idle', events: [], seq: 0, updatedAt: Date.now() };
  const cancels = [];
  window.postMessage = ({ pluginMessage }) => {
    if (pluginMessage?.type !== 'init') return;
    const init = { ...pluginMessage, protocol: 4, config: { token: 'test', chatId: chat.id } };
    dispatchEvent(new MessageEvent('message', { data: { pluginMessage: init } }));
  };
  window.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    if (path === '/capabilities') return Response.json({ connected: true, canvas: { protocol: 4 }, models: [] });
    if (path === '/chats') return Response.json([chat]);
    if (path === '/chats/A' || path === '/chats/A/events') return Response.json(chat);
    if (path.endsWith('/cancel')) {
      const { promise, resolve } = Promise.withResolvers();
      const ack = () => resolve({ ok: true, json: async () => ({}) });
      cancels.push({ path, requestId: JSON.parse(options.body).requestId, ack });
      return promise;
    }
    return Response.json({});
  };
  const tick = () => new Promise(resolve => setTimeout(resolve, 0));
  const stop = () => document.getElementById('stop-btn');
  async function run(socket) {
    const deliver = message => socket.onmessage({ data: JSON.stringify(message) });
    await deliver({ type: 'ready' });
    await tick();
    const emit = (requestId, kind, data) => deliver({ type: 'event', chatId: chat.id,
      event: { seq: ++chat.seq, requestId, kind, data } });
    for (const [id, kind, data] of [
      ['turn-a', 'permission', { id: 'read', tool: { title: 'Read' }, options: [{ kind: 'allow_once', optionId: 'once' }] }],
      ['turn-b', 'question', { id: 'style', fields: [{ key: 'color', title: 'Color' }] }],
    ]) {
      emit(id, 'user', { text: id });
      emit(id, 'started', {});
      if (kind === 'permission') {
        emit(id, 'canvas_started', { callId: 'write', writes: true, binding: { requestId: id, fileKey: 'doc', pageId: '1:1' } });
        emit(id, 'canvas_finished', { callId: 'write', state: 'unknown' });
      }
      emit(id, kind, data);
      await tick();
      const button = stop();
      button?.getAnimations().forEach(animation => animation.finish());
      if (!button?.checkVisibility({ opacityProperty: true, visibilityProperty: true }) || button.disabled) throw Error(id + ' cannot stop');
      const { x, y, width, height } = button.getBoundingClientRect();
      const target = document.elementFromPoint(x + width / 2, y + height / 2);
      if (!button.contains(target)) throw Error(id + ' stop is obscured');
      button.click();
      await tick();
      if (cancels.at(-1)?.requestId !== id || !stop()?.disabled) throw Error(id + ' did not stop its own turn');
      if (kind === 'permission') emit(id, 'finished', { state: 'cancelled' });
    }
    if (!document.body.innerText.includes('已停止') || !document.querySelector('[role="alert"]')?.checkVisibility()) {
      throw Error('stopping must not hide a pending write warning or the stop result');
    }
    cancels[0].ack();
    await tick();
    if (!stop()?.disabled) throw Error('old response unlocked next stop');
    cancels[1].ack();
    await tick();
    if (stop()?.disabled !== false) throw Error('second stop did not settle');
    return cancels.map(({ path, requestId }) => [path, requestId]);
  }
  window.WebSocket = class {
    send() {}
    constructor() {
      setTimeout(() => run(this).catch(String).then(result => document.body.textContent = JSON.stringify(result)));
    }
  };
}

test('the built panel stops both waiting turns and ignores a late response', async t => {
  const chrome = [process.env.CHROME_BIN, '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find(path => path && existsSync(path));
  const panel = new URL('../public-doubao/index.html', import.meta.url);
  if (!chrome || !existsSync(panel)) return t.skip('requires Chrome and npm run build');
  const dir = mkdtempSync(join(tmpdir(), 'vd-panel-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'panel.html');
  writeFileSync(file, readFileSync(panel, 'utf8').replace('<head>', () => '<head><script>(' + stopWhileWaiting + ')()</script>'));
  const { stdout } = await promisify(execFile)(chrome, ['--headless', '--use-mock-keychain', '--user-data-dir=' + dir, '--no-first-run',
    '--disable-background-networking', '--virtual-time-budget=1000', '--dump-dom', pathToFileURL(file).href], { timeout: 15000 });
  assert.deepEqual(JSON.parse(stdout.match(/<body>([^<]+)<\/body>/)?.[1] ?? 'null'),
    [['/chats/A/cancel', 'turn-a'], ['/chats/A/cancel', 'turn-b']]);
});
