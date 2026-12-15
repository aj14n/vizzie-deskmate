import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { validId } from './doubao-store.js';
import { VERSION } from './doubao-version.js';

export const CANVAS_CALL_ID_META = 'vizzie-deskmate/canvasCallId';
export const validMcpConnectionId = id => validId(id) || typeof id === 'string' && id.startsWith('warm-') && validId(id.slice(5));

export function toolCallParams(name, args, allocateId = randomUUID) {
  if (name !== 'figma_operations' || !args || Array.isArray(args) || typeof args !== 'object') {
    return { name, arguments: args };
  }
  const { callId = allocateId(), ...inputs } = args;
  return { name, arguments: inputs, _meta: { [CANVAS_CALL_ID_META]: callId } };
}

export function mcpConfigFile(root, chatId, connectionId) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || !validId(chatId) || !validMcpConnectionId(connectionId)) {
    throw Error('有效的设计同桌对话和连接 ID 为必填项。');
  }
  return path.join(root, chatId, connectionId + '.json');
}

export async function withTurnMcp(root, chatId, connectionId, use, transport='native') {
  const file = mcpConfigFile(root, chatId, connectionId);
  let config, url;
  try {
    // A call dispatched while the adapter is unbound must fail before yielding.
    config = JSON.parse(fs.readFileSync(file, 'utf8'));
    url = new URL(config.url);
  } catch {
    throw Error('本轮 MCP 连接已过期或不可用。');
  }
  if (config.chatId !== chatId || !validId(config.requestId) ||
      (config.connectionId ?? config.requestId) !== connectionId ||
      (validId(connectionId) && config.requestId !== connectionId) ||
      typeof config.token !== 'string' || !/^[a-f0-9]{64}$/.test(config.token)) {
    throw Error('MCP 连接与本轮请求不匹配。');
  }
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/mcp' ||
      url.username || url.password || url.search || url.hash) {
    throw Error('无效的本地 MCP 入口。');
  }
  const client = new Client({ name: 'vizzie-deskmate', version: VERSION });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, {
      requestInit: {
        redirect: 'error',
        headers: { Authorization: 'Bearer ' + config.token, 'X-Vizzie-Request-Id': config.requestId, 'X-Vizzie-Transport': transport },
      },
    }));
    return await use(client);
  } finally {
    await client.close();
  }
}
