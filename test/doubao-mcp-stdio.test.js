import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { canvasTools } from '../bridge/doubao-mcp.js';

async function adapter(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-stdio-'));
  const chatId = randomUUID();
  const dir = path.join(root, chatId);
  const marker = path.join(dir, '.ready-test');
  await fs.mkdir(dir);
  await fs.writeFile(marker, '');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../bridge/doubao-mcp-stdio.js', import.meta.url));
  return { command: process.execPath, args: [script, chatId, root, marker, randomUUID()], marker, dir };
}

test('the SDK discovers the shared native tool catalog before any turn credential exists', async t => {
  const { command, args, marker, dir } = await adapter(t);
  const client = new Client({ name: 'test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command, args, stderr: 'pipe' }));
  assert.equal(await fs.readFile(marker, 'utf8'), '');
  const { tools } = await client.listTools();
  assert.equal(await fs.readFile(marker, 'utf8'), 'ready');
  assert.deepEqual(await fs.readdir(dir), [path.basename(marker)]);
  assert.deepEqual(tools.map(tool => tool.name), canvasTools.map(tool => tool.name));
  assert.deepEqual(tools, canvasTools);
  const missing = await client.callTool({ name: 'figma_context', arguments: {} });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /过期或不可用/);
  await fs.rm(marker);
  await client.listTools();
  assert.deepEqual(await fs.readdir(dir), []);
});

test('the CLI startup sequence returns method-not-found for discover and preserves tools/list ID 0', { timeout: 5000 }, async t => {
  const { command, args, marker } = await adapter(t);
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const done = once(child, 'exit');
  t.after(async () => { child.stdin.end(); child.kill(); await done; });
  const reader = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  async function request(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
    return JSON.parse((await reader.next()).value);
  }
  const discover = await request({ id: 'aha:stdio-startup:0:discover:0', method: 'server/discover' });
  assert.equal(discover.id, 'aha:stdio-startup:0:discover:0');
  assert.equal(discover.error.code, -32601);
  const initialized = await request({ id: 'aha:stdio-startup:0:initialize', method: 'initialize', params: {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'doubao-replay', version: '2.39.2' },
  } });
  assert.equal(initialized.result.serverInfo.name, 'vizzie-figma');
  child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const catalog = await request({ id: 0, method: 'tools/list' });
  assert.equal(catalog.id, 0);
  assert.equal(catalog.result.tools.length, canvasTools.length);
  assert.equal(await fs.readFile(marker, 'utf8'), 'ready');
});
