import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomBytes } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { canvasInstructions, canvasTools } from './doubao-mcp.js';
import { CANVAS_CALL_ID_META, validMcpConnectionId, callTurnTool } from './doubao-mcp-connection.js';
import { validId } from './doubao-store.js';
import { VERSION } from './doubao-version.js';

const [chatId, configRoot, readyFile, connectionId] = process.argv.slice(2);
if (!validId(chatId) || !validMcpConnectionId(connectionId) || !configRoot || !path.isAbsolute(configRoot) || !readyFile ||
    path.dirname(readyFile) !== path.join(configRoot, chatId)) {
  throw Error('原生 MCP 会话绑定无效。');
}

const server = new Server({ name: 'vizzie-figma', version: VERSION }, { capabilities: { tools: {} }, instructions: canvasInstructions });
const adapterNamespace = randomBytes(32);
function transportCallId(id) {
  // SDK request IDs repeat across connections. Hash the typed ID in this connection's private namespace.
  const uuid = createHmac('sha256', adapterNamespace).update(JSON.stringify(id)).digest();
  uuid[6] = (uuid[6] & 0x0f) | 0x80; // UUID version 8, application-defined.
  uuid[8] = (uuid[8] & 0x3f) | 0x80;
  return [uuid.toString('hex', 0, 4), uuid.toString('hex', 4, 6), uuid.toString('hex', 6, 8),
    uuid.toString('hex', 8, 10), uuid.toString('hex', 10, 16)].join('-');
}

let listed = false;
server.setRequestHandler(ListToolsRequestSchema, () => {
  if (!listed) {
    // The bridge creates a different marker for each registration and consumes it after ACP responds.
    // r+ prevents a late catalog request from recreating a marker the bridge has removed.
    try { fs.writeFileSync(readyFile, 'ready', { flag: 'r+' }); } catch { /* An absent marker cannot confirm registration. */ }
    listed = true;
  }
  return { tools: canvasTools };
});
server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
  const { name, arguments: args = {} } = request.params;
  try {
    // Forward only metadata assigned by this adapter.
    const params = { name, arguments:args };
    if (name === 'figma_operations') {
      const { callId = transportCallId(extra.requestId), ...inputs } = args;
      params.arguments = inputs;
      params._meta = { [CANVAS_CALL_ID_META]:callId };
    }
    return await callTurnTool(configRoot, chatId, connectionId, params, extra.signal);
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: error.message }] };
  }
});
await server.connect(new StdioServerTransport(undefined, undefined, { maxBufferSize: 1024 * 1024 }));
