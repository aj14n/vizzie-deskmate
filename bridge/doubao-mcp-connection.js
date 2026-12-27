import fs from 'node:fs';
import path from 'node:path';
import { CallToolResultSchema, isJSONRPCResultResponse } from '@modelcontextprotocol/sdk/types.js';
import { validId } from './doubao-store.js';

export const CANVAS_CALL_ID_META = 'vizzie-deskmate/canvasCallId';
export const validMcpConnectionId = id => validId(id) || typeof id === 'string' && id.startsWith('warm-') && validId(id.slice(5));

export function mcpConfigFile(root, chatId, connectionId) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || !validId(chatId) || !validMcpConnectionId(connectionId)) {
    throw Error('有效的设计同桌对话和连接 ID 为必填项。');
  }
  return path.join(root, chatId, connectionId + '.json');
}

export async function callTurnTool(root, chatId, connectionId, params, signal) {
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
  // The CLI has already initialized the stdio server. The local endpoint is
  // stateless, so a call needs no second handshake or event subscription.
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    headers: { Authorization: 'Bearer ' + config.token, 'X-Vizzie-Request-Id': config.requestId,
      'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc:'2.0', id:1, method:'tools/call', params }),
  });
  const packet = await response.json();
  if (typeof packet.error === 'string') throw Error(packet.error);
  if (!response.ok || !isJSONRPCResultResponse(packet) || packet.id !== 1) throw Error('本轮 MCP 连接已过期或不可用。');
  return CallToolResultSchema.parse(packet.result);
}
