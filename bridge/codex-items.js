// Project only fields the existing message and tool cards can display. Native
// arguments, command output, patches, screenshots and reasoning stay in Codex.
export function codexItem(item, completed) {
  const { type, id, phase } = item;
  if (type === 'agentMessage') return { type, id, text: item.text, phase };
  let text, detail;
  switch (type) {
    case 'mcpToolCall': {
      text = item.server + ' / ' + item.tool;
      if (item.tool === 'figma.use_figma' || item.tool === 'use_figma') {
        const result = item.result?.content?.find(part => part?.type === 'text')?.text;
        detail = typeof result === 'string' && result.trim() && result.length <= 512 && !/^\s*[\[{]/.test(result)
          ? result : item.arguments?.description;
      }
      break;
    }
    case 'dynamicToolCall':
    case 'collabAgentToolCall': text = item.tool; break;
    case 'commandExecution': text = '运行命令'; break;
    case 'fileChange': text = '编辑文件'; break;
    case 'webSearch': text = '搜索'; break;
    case 'imageView': text = '查看图片'; break;
    case 'imageGeneration': text = '生成图片'; break;
    default: return;
  }
  // Web searches and image views expose lifecycle notifications but no status.
  let status = item.status;
  if (!status && completed !== undefined) status = completed ? 'completed' : 'inProgress';
  if (status === 'inProgress') status = 'in_progress';
  if (status === 'declined') status = 'failed';
  return { type, id, text, status, ...(typeof detail === 'string' && { detail: detail.slice(0, 512) }) };
}
