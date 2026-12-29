import { codexItem } from './codex-items.js';

const marker = '\n\n[Figma]\n';
const canvasContext = '用户正在 Figma 插件中与你协作，设计结果默认交付到当前画布。';

// Keep the user's text intact. The native thread owns the message, including
// the target captured on this send, so a later page change cannot redirect it.
export function codexInput({ prompt, selection }, skill, attachments) {
  const { fileKey, fileName, pageName, pageId, nodes } = selection;
  const file = 'https://www.figma.com/design/' + encodeURIComponent(fileKey);
  const link = id => file + '?node-id=' + encodeURIComponent(id.replaceAll(':', '-'));
  const context = {
    fileKey, fileName, file, pageId, pageName, page:link(pageId),
    ...(nodes.length && !selection.detached ? {
      nodes:nodes.map(({ id, name, type }) => ({ id, name, type, link:link(id) })),
    } : {}),
  };
  const text = prompt + marker + JSON.stringify(context) + '\n' + canvasContext;
  const input = [{ type:'text', text, text_elements:[] }];
  if (skill) input.push({ type:'skill', name:skill.name, path:skill.path });
  for (const file of attachments) {
    if (['image/png', 'image/jpeg', 'image/webp'].includes(file.mimeType))
      input.push({ type:'localImage', path:file.path });
    else input.push({ type:'text', text:'\n\n' + file.name + '\n' + file.path, text_elements:[] });
  }
  return input;
}

function userMessage(content) {
  const text = content.filter(part => part.type === 'text').map(part => part.text).join('');
  const start = text.lastIndexOf(marker);
  const skill = content.find(part => part.type === 'skill')?.name;
  if (start >= 0) {
    try {
      const context = JSON.parse(text.slice(start + marker.length).split('\n')[0]);
      if (context.fileKey && context.pageId) return {
        text:text.slice(0, start), skill, selection:{ nodes:[], ...context },
      };
    } catch { /* Other native messages can contain the same literal label. */ }
  }
  return { text, skill };
}

export const unknownResult = '连接中断，本轮结果未知。请核对原对话和画布。';

export function codexResult(turn, stopping = false) {
  if (turn?.status === 'completed') return { state:'done', stopReason:'end_turn' };
  if (turn?.status === 'interrupted' && stopping) return { state:'cancelled' };
  if (turn?.status === 'failed') return { state:'failed', error:turn.error?.message || 'Codex 执行失败。' };
  return { state:'interrupted', error:unknownResult };
}

// Build a panel snapshot from the original thread. No rollout, assistant text,
// tool arguments or approval payloads are stored in the connector's index.
export function threadEvents(thread, requests) {
  const events = [];
  const byTurn = new Map(Object.entries(requests).map(([id, r]) => [r.turnId, id]));
  for (const turn of thread.turns) {
    const user = turn.items.find(item => item.type === 'userMessage');
    if (!user) continue;
    const requestId = byTurn.get(turn.id) || user.clientId || turn.id;
    const append = (kind, data, at = turn.startedAt) =>
      events.push({ seq:events.length + 1, requestId, kind, data, at:at * 1000 });
    append('user', userMessage(user.content));
    append('started', {});
    for (const item of turn.items) {
      const data = codexItem(item);
      if (data) append('codex', data);
    }
    append('finished', codexResult(turn, requests[requestId]?.state === 'cancelled'), turn.completedAt || turn.startedAt);
  }
  return events;
}
