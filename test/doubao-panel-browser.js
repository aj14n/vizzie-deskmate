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
  const $ = selector => document.querySelector(selector);
  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  const native = pluginMessage => dispatchEvent(new MessageEvent('message', { data: { pluginMessage } }));
  const check = (ok, message) => { if (!ok) throw Error(message); };
  const controls = { $, tick, native, check };
  Promise.resolve(setup?.(controls)).then(panel => scenario({ ...controls, ...panel })).then(
    () => window.parent.document.body.textContent = 'passed',
    e => window.parent.document.body.textContent = e.stack || String(e),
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
