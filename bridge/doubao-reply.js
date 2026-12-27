const terminalStates = new Set(['done', 'failed', 'cancelled', 'interrupted']);
export const inProgress = item => item?.status === 'pending' || item?.status === 'in_progress';
const figmaHosts = new Set(['figma.com', 'www.figma.com']);
const nodeKey = ({ fileKey, nodeId }) => fileKey + '/' + nodeId;

export const nativeEvent = kind => kind === 'native' || kind === 'native_pending';
export const toolUpdate = data => data.sessionUpdate === 'tool_call' || data.sessionUpdate === 'tool_call_update';

// Keep a projection of the visible stream. The caller still broadcasts each delta
// with its own sequence. A compact snapshot covers the entire sequence range.
export function cacheEvent(events, event) {
  const { kind, data, requestId } = event;
  const last = events.at(-1);
  if (kind === 'codex' && last?.kind === kind && last.requestId === requestId &&
      data.id === last.data.id && typeof data.delta === 'string' && typeof last.data.delta === 'string') {
    events[events.length - 1] = { ...event, data: { ...data, delta: last.data.delta + data.delta } };
    return;
  }
  if (nativeEvent(kind) && last?.kind === kind && last.requestId === requestId) {
    const prev = last.data;
    if (data.sessionUpdate === 'agent_message_chunk' && data.sessionUpdate === prev.sessionUpdate &&
        data.messageId === prev.messageId && data.content?.type === 'text' && prev.content?.type === 'text' &&
        typeof data.content.text === 'string' && typeof prev.content.text === 'string') {
      events[events.length - 1] = { ...event, data: { ...data,
        content: { type: 'text', text: prev.content.text + data.content.text } } };
      return;
    }
    if (toolUpdate(data) && toolUpdate(prev) && data.toolCallId && data.toolCallId === prev.toolCallId) {
      events[events.length - 1] = { ...event, data: { ...prev, ...data } };
      return;
    }
  }
  events.push(event);
}

const toolNames = new Map(Object.entries({
  bash: '运行命令', shell: '运行命令',
  read: '读取文件', read_file: '读取文件', read_text_file: '读取文件',
  write: '写入文件', write_file: '写入文件', edit: '编辑文件',
  glob: '查找文件', grep: '搜索文件内容',
  figma_context: '读取 Figma 选区', figma_operations: '操作 Figma 画布',
  publish_image: '展示图片', publish_file: '提供文件下载', local_runtime: '查找本地工作目录',
}));
const toolKinds = new Map(Object.entries({
  read: '读取内容', edit: '编辑内容', delete: '删除内容', move: '移动内容',
  search: '搜索', execute: '运行命令', fetch: '获取数据',
}));

function toolInfo(tool, fallback) {
  const title = typeof tool?.title === 'string' ? tool.title : '';
  const match = title.match(/^\s*(?:vizzie-figma\s*\/\s*)?([\w-]+)(?:[:：]\s*([\s\S]+))?\s*$/i);
  const name = match?.[1].toLowerCase().replace(/^mcp__vizzie[-_]figma__/, '');
  const label = toolNames.get(name);
  if (label) return { name, text: label, detail: match[2] };
  return { text: title.trim() ? title : toolKinds.get(tool?.kind) || fallback };
}

export function doubaoToolLabel(tool, fallback = '工具操作') {
  // The CLI wraps the same tool in changing, localized progress titles.
  // Do not expose the per-session identifier or infer success from the title.
  const wrapped = typeof tool?.title === 'string' &&
    tool.title.match(/^\s*(?:正在使用|已使用)?\s*mcp__acp_[a-z0-9-]+__(figma_context|figma_operations|publish_image|publish_file|local_runtime)(?![\w-])/i);
  if (wrapped) return { text:toolNames.get(wrapped[1].toLowerCase()), detail:undefined };
  const { name, ...label } = toolInfo(tool, fallback);
  return label;
}

const canvasActions = new Map(Object.entries({
  inspect: ['查看图层', '查看@'], find: ['查找图层', '在@中查找图层'],
  text_ranges: ['读取文字', '读取@的文字'], fonts: ['查看字体'],
  main_component: ['查看主组件', '查看@的主组件'], export: ['导出设计', '导出@'],
  export_image_fill: ['读取图片', '读取@的图片'], create: ['创建图层', '创建@'],
  set: ['修改图层', '修改@'], image: ['放入图片'], clone: ['复制图层', '复制@'],
  text_edit: ['修改文字', '修改@的文字'], reparent: ['移动图层', '移动@'], remove: ['删除图层', '删除@'],
  replace_image_fill: ['替换图片', '替换@的图片'], instance: ['创建实例', '用@创建实例'],
  instance_properties: ['修改实例', '修改@的实例属性'], component_from_node: ['创建组件', '把@转为组件'],
}));

// Descriptions come from tools. Keep commands, internal references and recovery instructions out of summaries.
function canvasDescription(value) {
  const description = typeof value === 'string' ? value.trim().replace(/[。.]$/, '') : '';
  if (!description || description.length > 64 || /[\r\n_{}\x60=|<>/\\$]|\d[:：]\d|--/.test(description)
    || /\b(?:mcp|acp|nodeId|callId|bash|shell|python|inspect|verify|retry)\b/i.test(description)
    || /回读|核对|核验|重试|重放|请|操作 Figma 画布|^操作画布$/.test(description)) return '';
  return description;
}

function canvasPermission(operations, selection, description) {
  const nodes = new Map(selection?.nodes?.map(node => [node.id, node.name]));
  const actions = new Set();
  for (const operation of operations) {
    const [action, named] = canvasActions.get(operation?.op) || ['操作画布'];
    const id = operation?.nodeId === 'selected' && nodes.size === 1 ? selection.nodes[0].id : operation?.nodeId;
    const name = operation?.op === 'create' ? operation.props?.name ?? operation.name : id && nodes.get(id);
    if (named && typeof name === 'string' && name.trim() && name.trim() !== id) {
      actions.add(named.replace('@', () => '「' + name.trim() + '」'));
    } else if (operations.length === 1 && (description.startsWith(action.slice(0, 2))
      || operation?.op === 'text_edit' && /^(更改|更新|改写|调整)/.test(description))) {
      actions.add(description);
    } else {
      actions.add(action);
    }
  }
  return [...actions].join('、');
}

// Describe known requests from the actual arguments. A command's title cannot attest to its effects.
export function permissionSummary(tool, selection) {
  const { name, text, detail } = toolInfo(tool, '豆包未提供操作说明');
  const input = tool?.rawInput;
  if (typeof input?.command === 'string' || text === '运行命令') {
    return { text: '在本机运行命令', detail: tool?.description || input?.description || detail, command: input?.command };
  }
  const scope = [selection?.fileName, selection?.pageName].filter(Boolean).join(' / ');
  if (name === 'figma_context') return { text, detail: scope };
  if (name === 'figma_operations' && Array.isArray(input?.operations) && input.operations.length) {
    const description = canvasDescription(tool.description) || canvasDescription(input.description) || canvasDescription(detail);
    return { text: canvasPermission(input.operations, selection, description), detail: scope };
  }
  const path = input?.path || input?.file_path;
  return { text, detail: typeof path === 'string' ? path.split(/[\\/]/).at(-1) : detail || tool?.description };
}

const decisions = new Map([
  ['allow_once', '已允许本次操作'], ['allow_always', '已设为始终允许'],
  ['reject_once', '已拒绝'], ['reject_always', '已设为始终拒绝'],
]);

const noticeLabels = new Map([
  ['Internal error: Execution could not be confirmed stopped. This session is history-only.', '豆包连接中断。此对话只能查看历史记录。'],
  ['Internal error: MCP server startup failed.', 'Figma 工具暂不可用，请稍后重试。'],
  ['此对话已达事件保存上限，已请求终止本轮。请核对已有结果后新建对话。', '对话已达到长度上限，请新建对话。'],
  ['本地连接已重启。请核对豆包原会话后继续，不会自动重发任务。', '本地连接已重启。'],
  ['连接中断，请核对本轮结果。', '连接中断。'],
  ['会话准备期间已终止，本轮没有发送给豆包。', '消息未发送。'],
  ['无法确认豆包原生 MCP 工具目录已就绪，本轮未发送。', 'Figma 工具暂不可用，请稍后重试。'],
  ['豆包未采用所选配置，本轮未发出。', '所选模型或推理强度未生效，请重新选择。'],
  ['豆包不支持此工具确认模式。', '当前豆包版本不支持所选权限设置。'],
  ['豆包未采用所选工具确认模式。', '所选权限设置未生效，请重新选择。'],
  ['此豆包版本没有提供工具确认配置。', '当前豆包版本不支持更改权限设置。'],
  ['豆包返回了无效的 ACP 事件。', '无法读取豆包的回复。'],
  ['豆包 ACP 连接已停止响应。', '豆包连接无响应。'],
  ['画布撤销没有得到回执，请先回读结果。', ''],
]);

function noticeLabel(text) {
  if (typeof text !== 'string') return '';
  if (text.startsWith('Network unavailable:') || /^豆包 ACP 连接已结束 \([^)]+\)。$/.test(text)) return '豆包连接中断。';
  if (/^豆包 (?:initialize|session\/(?:new|load|set_config_option)) 超时；不会自动重发任务。$/.test(text)) {
    return '连接豆包超时，请稍后重试。';
  }
  return noticeLabels.get(text) ?? text;
}

// Ordinary links keep their URL. A malformed Figma node link must stay plain text.
export function replyLink(href) {
  let url;
  try { url = new URL(href); }
  catch { return { href }; }
  if (!figmaHosts.has(url.hostname) || !url.searchParams.has('node-id')) return { href };
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const fileKey = url.pathname.match(/^\/(?:design|file|proto|board|slides|make)\/([\w-]{1,160})(?:\/|$)/)?.[1];
  const id = url.searchParams.get('node-id');
  if (!fileKey || !id || id.length > 160 || !/^I?\d+[:-]\d+(?:;I?\d+[:-]\d+)*$/.test(id)) return null;
  return { href, target: { fileKey, nodeId: id.replace(/(\d)-(?=\d)/g, '$1:') } };
}

function standaloneFigmaLink(text) {
  const link = text.trim();
  const markdown = link.match(/^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/);
  const href = markdown?.[2] || link.match(/^<(https?:\/\/[^\s>]+)>$/)?.[1] || link;
  if (!/^https?:\/\//i.test(href) || /\s/.test(href)) return null;
  const target = replyLink(href)?.target;
  if (!target) return null;
  return { ...target, name: markdown?.[1], href };
}

// A native reply can declare a file on its own or as a separate paragraph.
const filePathLine = /^\s*Path:\s*((?:\/(?!\/)|[A-Za-z]:[\\/])[^\r\n]{0,4095})\s*$/i;
const fileNameLine = /^(?:\x60([^\x60]+)\x60|\*\*([^*]+)\*\*|([^<>]+))$/;

function replyText(text, { imagePaths, imageNames, deliverables, layers, links, references, published, listed }) {
  if (!imagePaths.size && !deliverables?.size && !/path:/i.test(text)) return text.replace(/\r\n/g, '\n').trim();
  const lines = text.split(/\r?\n/);
  const removed = new Set();
  let fence = '';
  for (let i = 0; i < lines.length; i++) {
    const marker = lines[i].match(/^\s*(`{3,}|~{3,})/)?.[1][0];
    if (marker) {
      if (!fence) fence = marker;
      else if (fence === marker) fence = '';
      continue;
    }
    if (fence) continue;
    const value = lines[i].trim();
    const imagePreview = value.match(/^!\[[^\]]*\]\((.*)\)$/)?.[1];
    const path = value.match(filePathLine)?.[1].trim();
    if (imagePaths.has(value) || imagePaths.has(imagePreview) || imagePaths.has(path)) {
      if (path && !lines[i - 1]?.trim() && imageNames.has(lines[i - 2]?.trim())) removed.add(i - 2);
      removed.add(i);
      continue;
    }
    const standalone = !lines[i - 1]?.trim() && !lines[i + 1]?.trim();
    const target = standalone && deliverables?.size && standaloneFigmaLink(value);
    const output = target && deliverables.get(nodeKey(target));
    if (output) {
      if (!output.linked) {
        layers.push({ ...output.item, name: target.name || output.item.name });
        links.push(target.href);
        output.linked = true;
      }
      removed.add(i);
      continue;
    }
    if (!path || i < 2 || !standalone || lines[i - 3]?.trim()) continue;
    const match = lines[i - 2].trim().match(fileNameLine);
    const name = match && (match[1] || match[2] || match[3])?.trim();
    if (!name || name !== path.split(/[\\/]/).at(-1) || name.length > 160) continue;
    removed.add(i);
    if (!references) continue;
    // Number by occurrence for older records. Only the first mention owns a publication.
    const file = published.get(path);
    if (file && !file.reference) file.reference = references.push(file);
    else references.push({ name, path });
    if (file || listed.get(references.length) === name) {
      removed.add(i - 1);
      removed.add(i - 2);
    }
  }
  return lines.filter((_, index) => !removed.has(index)).join('\n').trim();
}

function makeTurn(requestId) {
  return {
    requestId, users: [], notices: [], steps: [], tools: new Map(), calls: new Map(),
    permissions: new Map(), questions: new Map(), answers: new Map(), images: [], exports: new Map(), published: new Map(), lastWork: 0, done: false,
  };
}

function insertCanvasCall(turn, data, seq) {
  const binding = data.binding;
  if (binding?.requestId !== turn.requestId || !binding.fileKey || !binding.pageId
    || typeof data.callId !== 'string' || !data.callId || turn.calls.has(data.callId)) return;
  const activeTools = [...turn.tools.values()].filter(inProgress);
  const ownStep = activeTools.length !== 1;
  const step = ownStep
    ? { id: 'canvas:' + seq, role: 'tool', text: data.description || (data.writes ? '操作 Figma 画布' : '查看 Figma 画布'), seq, status: 'in_progress' }
    : activeTools[0];
  if (ownStep) turn.steps.push(step);
  const { fileKey, pageId } = binding;
  turn.calls.set(data.callId, { fileKey, pageId, writes: data.writes === true, seq, step, ownStep,
    images: Array.isArray(data.images) ? data.images : [] });
  turn.promptActivity = true;
  turn.lastWork = seq;
}

function finishCanvasCall(turn, data, seq) {
  const call = turn.calls.get(data.callId);
  if (!call || call.result) return;
  const bound = data.result?.fileKey === call.fileKey && data.result?.pageId === call.pageId;
  const result = bound && data.state === 'done' && !data.error ? data.result : undefined;
  const partial = bound && data.state === 'partial' && call.writes;
  // Older failed writes without explicit proof can still have changed the canvas.
  const notApplied = data.state === 'failed' && data.notApplied === true && !call.partial && !data.result;
  if (call.finished && !result && !partial && !notApplied) return;
  if (notApplied) call.writes = false;
  if(partial)call.partial=data.result;
  // A recovered receipt updates the original call, not the reply's text boundary.
  if (!data.reconciled && !turn.done && !call.finished) turn.lastWork = seq;
  call.finished ??= seq;
  call.result = result;
  if (call.ownStep) {
    call.step.status = result ? 'completed' : data.state === 'failed' && !call.writes ? 'failed' : 'unknown';
  }
}

function updateAnswer(turn, id, seq, { text, delta, phase }) {
  const answer = turn.answers.get(id) || { id: 'answer:' + seq, role: 'assistant', seq, text: '' };
  // A completed Codex item carries the authoritative text, including corrections.
  answer.text = text ?? answer.text + delta;
  if (phase) answer.phase = phase;
  answer.updated = seq;
  turn.answers.set(id, answer);
}

function updateTool(turn, id, seq, status, label) {
  let tool = turn.tools.get(id);
  if (!tool) {
    tool = { id: 'tool:' + seq, role: 'tool', seq, status: 'pending' };
    turn.tools.set(id, tool);
    turn.steps.push(tool);
  }
  if (label) {
    tool.detail = label.detail ?? (label.text === tool.text ? tool.detail : undefined);
    tool.text = label.text;
  }
  if (status) tool.status = status;
  turn.lastWork = seq;
}

function updateNative(turn, data, seq) {
  if (data.sessionUpdate === 'agent_message_chunk' && data.content?.type === 'text' && typeof data.content.text === 'string') {
    updateAnswer(turn, data.messageId ?? 'unidentified:' + turn.lastWork, seq, { delta: data.content.text });
  } else if (toolUpdate(data) && data.toolCallId) {
    const label = data.title || !turn.tools.has(data.toolCallId) ? doubaoToolLabel(data) : undefined;
    updateTool(turn, data.toolCallId, seq, data.status, label);
  } else if (data.sessionUpdate === 'plan' && !turn.lastWork && Array.isArray(data.entries)) {
    turn.planning = data.entries.some(inProgress);
  }
}

function collectTurns(history, currentState) {
  const turns = new Map(), provisional = new Map();
  let latest;
  for (const [index, event] of history.entries()) {
    if (!event?.data) continue;
    const seq = event.seq ?? index + 1;
    const requestId = event.requestId || 'system';
    const turn = turns.get(requestId) || makeTurn(requestId);
    turns.set(requestId, turn);
    const { kind, data } = event;
    if (kind === 'user') {
      if (latest && latest !== turn) latest.done = true;
      latest = turn;
      turn.sentAt = event.at;
      turn.users.push({ ...data, id: 'user:' + seq });
    } else if (kind === 'started') {
      turn.started = data;
      const [user] = turn.users;
      if (user && data.attachments?.length) user.attachments = data.attachments;
    } else if (kind === 'codex') {
      turn.promptActivity = true;
      if (data.type === 'agentMessage') updateAnswer(turn, data.id, seq, data);
      else updateTool(turn, data.id, seq, data.status, data);
    } else if (kind === 'native') {
      turn.promptActivity = true;
      updateNative(turn, data, seq);
    } else if (kind === 'history_progress') {
      turn.backgroundRunning = data.running === true;
    } else if (kind === 'native_pending' && data.sessionUpdate === 'agent_message_chunk') {
      (turn.pendingChunks ??= []).push(event);
    } else if (kind === 'history_checked') {
      turn.checkingReplyUntil = undefined;
    } else if (kind === 'native_history' && turn.started?.sessionId && turn.started.sessionId === data.sessionId) {
      if (turn.liveReplyId) turn.answers.delete(turn.liveReplyId);
      // A partial replay can supply missing text and complete an existing
      // message. It cannot erase confirmed output, files or canvas evidence.
      for (const { toolCallId, status } of data.tools) {
        const step = turn.tools.get(toolCallId);
        if (step) step.status = status;
      }
      turn.checkingReplyUntil = undefined;
      for (const [i, item] of data.answers.entries()) {
        const live = provisional.get(item.messageId);
        if (live && live !== turn && live.started?.sessionId === data.sessionId &&
            live.answers.get(item.messageId)?.text === item.text) live.answers.delete(item.messageId);
        const previous = turn.answers.get(item.messageId);
        if (previous) {
          if (item.text.startsWith(previous.text) && item.text.length > previous.text.length) {
            previous.text = item.text;
            previous.updated = seq;
          }
          continue;
        }
        if ([...turn.answers.values()].some(row => row.text === item.text)) continue;
        const row = { id: 'history:' + seq + ':' + i, role: item.final ? 'assistant' : 'progress',
          text: item.text, seq, updated: seq };
        if (item.final) turn.answers.set(item.messageId, row);
        else turn.steps.push(row);
      }
    } else if (kind === 'canvas_started') {
      insertCanvasCall(turn, data, seq);
    } else if (kind === 'canvas_finished') {
      finishCanvasCall(turn, data, seq);
    } else if (kind === 'image' && typeof data.id === 'string') {
      turn.promptActivity = true;
      turn.images.push({ seq, asset: data });
    } else if (kind === 'export' && typeof data.id === 'string' && typeof data.name === 'string') {
      turn.promptActivity = true;
      turn.exports.set(data.id,data);
    } else if (kind === 'file' && typeof data.name === 'string' && typeof data.path === 'string') {
      turn.promptActivity = true;
      turn.published.set(data.path, { path: data.path, name: data.name, version: data.version, published: true });
    } else if (kind === 'permission') {
      turn.promptActivity = true;
      const step = { ...data, role: 'permission', seq };
      turn.steps.push(step);
      turn.permissions.set(data.id, step);
      turn.lastWork = seq;
    } else if (kind === 'permission_resolved') {
      const step = turn.permissions.get(data.id);
      turn.permissions.delete(data.id);
      // Closing a turn expires outstanding prompts after the final text.
      if (data.outcome === 'cancelled') continue;
      turn.lastWork = seq;
      if (step) {
        const selected = step.options?.find(option => option.optionId === data.optionId);
        step.resolution = decisions.get(selected?.kind || selected?.optionId) || '已处理';
        const summary = permissionSummary(step.tool, turn.users[0]?.selection);
        step.text = [summary.text, summary.detail].filter(Boolean).join(' · ');
      }
    } else if (kind === 'question') {
      turn.promptActivity = true;
      turn.questions.set(data.id, { ...data });
      turn.lastWork = seq;
    } else if (kind === 'question_resolved') {
      const question = turn.questions.get(data.id);
      if (question) question.resolution = data;
      // Legacy journals recorded an explicit close only through the following state.
      const next = history[index + 1];
      if (data.action !== 'cancel' || data.closedByUser === true ||
          (next?.kind === 'state' && next.requestId === event.requestId)) turn.lastWork = seq;
    } else if (kind === 'finished' || kind === 'state') {
      if (kind === 'finished' || terminalStates.has(data.state) && !turn.finished) {
        turn.done = true;
        turn.terminalState = data.state;
        if (kind === 'finished') {
          if (data.liveReplyId && data.state === 'done' && data.stopReason === 'end_turn') {
            turn.liveReplyId = data.liveReplyId;
            provisional.set(data.liveReplyId, turn);
            for (const chunk of turn.pendingChunks || []) {
              if (chunk.data.messageId === data.liveReplyId) updateNative(turn, chunk.data, chunk.seq);
            }
          }
          turn.finished = true;
          turn.finishedAt = event.at;
          turn.stopReason = data.stopReason;
          turn.rejected = data.rejected === true;
          turn.timedOut = data.timedOut === true;
          turn.checkingReplyUntil = data.checkingReplyUntil > Date.now() ? data.checkingReplyUntil : undefined;
        }
      }
      // The revocation warning also fires for reads and cannot override a recovered receipt.
      const warning = data.canvasOutcome === 'unknown' ? '' : noticeLabel(data.warning);
      if (!turn.timedOut && (data.error || warning)) {
        const setupTimedOut = kind === 'finished' && data.state === 'failed' && !turn.started && !turn.promptActivity
          && data.mcpRegistration?.reason === 'timeout' && data.mcpRegistration.transport === null;
        const error = setupTimedOut ? '连接豆包超时，请稍后重试。' : noticeLabel(data.error);
        const text = [error, warning].filter(Boolean).join(' ');
        if (text && !turn.notices.includes(text)) turn.notices.push(text);
      }
    }
  }
  if (terminalStates.has(currentState)) {
    latest ||= [...turns.values()].findLast(turn => turn.requestId !== 'system');
    if (latest && !latest.done) {
      latest.done = true;
      latest.terminalState = currentState;
    }
  }
  return turns;
}

function replyStatus(turn, answers) {
  const { terminalState, stopReason, users: [user] } = turn;
  if (!turn.done) return null;
  if (turn.timedOut) return 'timeout';
  if (terminalState === 'cancelled') return 'cancelled';
  if (turn.rejected && user) return 'not_sent';
  if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') return 'incomplete';
  if (stopReason === 'refusal') return 'refused';
  const missing = turn.checkingReplyUntil ? null : 'missing_reply';
  if (terminalState === 'done' && stopReason === 'end_turn') {
    const output = turn.published.size || turn.exports.size
      || turn.images.some(({ asset }) => asset.source === 'published');
    return output || answers.some(row => row.text.trim()) ? 'done' : missing;
  }
  if (terminalState === 'done' && !stopReason) return 'done'; // Older history lacked the native stop reason.
  // A start marker alone does not establish a failure before dispatch.
  if (turn.started || turn.promptActivity) return missing;
  return turn.finished && terminalState === 'failed' && user ? 'not_sent' : 'unknown';
}

// Reopening, replaying or streaming a chat does not change its list order.
export const lastActivity = events => events.findLast(event => event.kind === 'user' || event.kind === 'finished')?.at;

function presentTurn(turn, files) {
  const { requestId, done, users, notices, steps, calls, lastWork, published } = turn;
  const answerRows = [];
  for (const row of turn.answers.values()) {
    if (row.phase !== 'commentary') answerRows.push(row);
    else if (row.text.trim()) steps.push({ ...row, role: 'progress' });
  }
  const status = replyStatus(turn, answerRows);
  const body = [], filesToCheck = [], layers = [], links = [], images = new Map(), deliverables = new Map();
  const placed = new Set(), pending = new Set();
  const legacy = turn.images.some(({ asset }) => !['published', 'prepared', 'canvas'].includes(asset.source));
  const byAsset = legacy ? new Map() : null;
  const imagePaths = new Set(), imageNames = new Set();
  let hasWrite = false;
  for (const call of calls.values()) {
    if (call.writes) {
      hasWrite = true;
      const evidence = call.result || call.partial;
      const outputs = evidence?.deliverables;
      for (const {index,assetId} of call.images) {
        if (!evidence || (call.partial && index === evidence.completedOperations)) pending.add(assetId);
        const placement = evidence?.placements?.find?.(item => item.index === index && item.assetId === assetId);
        if (placement && outputs?.some?.(item => item.fileKey === call.fileKey && item.nodeId === placement.outputId)) {
          placed.add(assetId);
        }
      }
      for (const item of Array.isArray(outputs) ? outputs : []) {
        if (item?.fileKey === call.fileKey && typeof item.nodeId === 'string' && item.nodeId && typeof item.name === 'string') {
          deliverables.set(nodeKey(item), { item, seq: call.seq });
        }
      }
    }
    if (!byAsset || !Array.isArray(call.result?.results)) continue;
    for (const result of call.result.results) {
      const id = result?.asset?.id;
      if (!id) continue;
      if (!byAsset.has(id)) byAsset.set(id, []);
      byAsset.get(id).push(call);
    }
  }
  for (const { seq, asset } of turn.images) {
    if (asset.path) {
      imagePaths.add(asset.path);
      imageNames.add(asset.path.split(/[\\/]/).at(-1));
    }
    if (asset.name) imageNames.add(asset.name);
    if (asset.source === 'published' || asset.source === 'prepared') {
      if (!placed.has(asset.id)) {
        const pendingPlacement = pending.has(asset.id) || (!done && asset.source === 'prepared');
        images.set(asset.id, pendingPlacement ? { ...asset, pendingPlacement: true } : asset);
      }
      continue;
    }
    const call = asset.source === 'canvas' ? calls.get(asset.canvasCallId)
      : byAsset.get(asset.id)?.find(item => item.seq < seq && item.finished > seq);
    const exported = call?.result?.results?.find?.(result => result?.asset?.id === asset.id && result.fillIndex === undefined);
    const output = exported && deliverables.get(nodeKey({ fileKey: call.fileKey, nodeId: exported.nodeId }));
    if (output && call.seq >= output.seq) {
      // Inspecting a source layer also exports screenshots. Only promote a preview
      // captured for this turn's confirmed output, after the corresponding edit.
      const ext = asset.name?.match(/\.(?:png|jpe?g|webp)$/i)?.[0] || '';
      const { name } = output.item;
      if (!images.has(asset.id)) images.set(asset.id, {
        ...asset, name: name.toLowerCase().endsWith(ext.toLowerCase()) ? name : name + ext,
      });
    } else if (call) {
      call.step.images ||= [];
      if (!call.step.images.some(image => image.id === asset.id)) call.step.images.push(asset);
    } else if (!asset.source && done) {
      images.set(asset.id, asset);
    }
  }
  const permissions = done ? [] : [...turn.permissions.values()];
  const questions = [...turn.questions.values()];
  const workInProgress = !done && (steps.some(step => step.role === 'tool' && inProgress(step))
    || permissions.length || questions.some(question => !question.resolution) || !lastWork && turn.planning);
  const listed = new Map(files.map(file => [file.reference, file.name]));
  const previews = { imagePaths, imageNames };
  const outputs = { ...previews, deliverables, layers, links, references: done ? filesToCheck : null, published, listed };
  for (const row of answerRows) {
    // Tool ordering does not determine which native text the user may see.
    // A stopped turn remains copyable without granting new file references.
    const final = row.phase === 'final_answer' || done && turn.terminalState === 'done' || !workInProgress && row.updated > lastWork;
    const text = replyText(row.text, final ? outputs : previews);
    if (!text) continue;
    if (final || status === 'cancelled') body.push({ ...row, text });
    else steps.push({ ...row, role: 'progress', text });
  }
  if (done) for (const file of published.values()) {
    if (!file.reference) file.reference = filesToCheck.push(file);
  }
  const unavailable = filesToCheck.filter(file => file.published && !listed.has(file.reference));
  steps.sort((a, b) => a.seq - b.seq);
  // Preserve the last contiguous group of received messages on failure. Earlier
  // progress stays in the history and none of this constitutes a completed reply.
  let interruptedText;
  if (['failed', 'interrupted'].includes(turn.terminalState) && ['missing_reply','timeout'].includes(status) && !body.length) {
    const end = steps.findLastIndex(step => step.role === 'progress');
    if (end >= 0) {
      let first = end;
      while (first && steps[first - 1].role === 'progress') first--;
      interruptedText = steps.slice(first, end + 1).map(step => step.text).join('\n\n');
    }
  }
  // A tool update resets lastWork. Only newer progress can replace the collapsed title.
  let progress;
  if (!done) for (const step of steps) {
    if (step.role === 'progress' && step.updated > (progress?.updated ?? lastWork)) progress = step;
  }
  for (const { item, linked } of deliverables.values()) if (!linked) layers.push(item);
  const copies = new Map();
  const downloads = files.filter(file => {
    // A separately published copy can still be retrieved if the retained asset disappears.
    if (!copies.has(file.assetId) && (images.has(file.assetId) || turn.exports.has(file.assetId))) {
      copies.set(file.assetId, file);
      return false;
    }
    const ref = filesToCheck[file.reference - 1];
    if (ref?.published && ref.name === file.name) ref.download = file;
    return true;
  });
  function withCopy(asset) {
    const file = copies.get(asset.id);
    return file ? { ...asset, name: file.name, fallback: requestId + '/' + file.id } : asset;
  }
  return {
    requestId, done, status, checkingReplyUntil: turn.checkingReplyUntil, users, model: turn.started?.modelName,
    notices, body, progress: progress?.text, permissions, interruptedText,
    steps: steps.filter(step => step.role !== 'permission' || step.resolution),
    backgroundRunning: !!(turn.checkingReplyUntil && turn.backgroundRunning),
    sentAt: turn.sentAt, finishedAt: turn.finishedAt,
    questions,
    // Even a write with no named output still needs the original file link.
    canvas: layers.length || (done && hasWrite) ? layers : null,
    links, unavailable, published: done ? published : undefined,
    images: [...images.values()].map(withCopy),
    files: done ? downloads : [],
    exports: [...turn.exports.values()].filter(asset => !images.has(asset.id)).map(withCopy),
    fileReferences: filesToCheck,
  };
}

export function doubaoReplies(history, currentState, files = {}) {
  const replies = collectTurns(history, currentState);
  for (const turn of replies.values()) {
    const reply = presentTurn(turn, files[turn.requestId] || []);
    // Only a successful, explicitly linked retry can supersede a failure.
    // Identical text, a start event, or a lost response is insufficient.
    if (turn.finished && turn.started && reply.status === 'done') {
      let previous = turn.users[0]?.retryOf;
      while (previous && replies.get(previous)?.status === 'not_sent') {
        const prior = replies.get(previous);
        replies.delete(previous);
        previous = prior.users[0]?.retryOf;
      }
    }
    replies.set(turn.requestId, reply);
  }
  return [...replies.values()];
}
