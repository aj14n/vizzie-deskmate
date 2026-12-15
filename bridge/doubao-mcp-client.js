import { toolCallParams, withTurnMcp } from './doubao-mcp-connection.js';
import { canvasInstructions, canvasTools } from './doubao-mcp.js';

const [chatId, configRoot, expectedRequest, operation, tool] = process.argv.slice(2);
if (operation !== 'list' && (operation !== 'call' || !tool)) {
  throw Error('Usage: node doubao-mcp-client.js CHAT_ID CONFIG_ROOT REQUEST_ID list | call TOOL < arguments.json');
}
const result = await withTurnMcp(configRoot, chatId, expectedRequest, async client => {
  if (operation === 'list') return { instructions: canvasInstructions, tools: canvasTools };
  let size = 0;
  const chunks = [];
  for await (const bytes of process.stdin) {
    size += bytes.length;
    if (size > 128 * 1024) throw Error('MCP arguments exceed limit.');
    chunks.push(bytes);
  }
  const input = Buffer.concat(chunks).toString('utf8');
  return client.callTool(toolCallParams(tool, JSON.parse(input || '{}')));
}, 'local');
console.log(JSON.stringify(result));
if (result.isError) process.exitCode = 1;
