const terminalStates = new Set(['done', 'failed', 'cancelled', 'interrupted']);
const runningToolStates = new Set(['pending', 'in_progress']);
const toolUpdates = new Set(['tool_call', 'tool_call_update']);
const figmaHosts = new Set(['figma.com', 'www.figma.com']);
const nodeKey = ({ fileKey, nodeId }) => fileKey + '/' + nodeId;

const toolNames = new Map(Object.entries({
  bash: '运行命令', shell: '运行命令',
  read: '读取文件', read_file: '读取文件', read_text_file: '读取文件',
  write: '写入文件', write_file: '写入文件', edit: '编辑文件',
  glob: '查找文件', grep: '搜索文件内容',
  figma_context: '读取 Figma 选区', figma_operations: '操作 Figma 画布', figma_delivery: '查看画布作品',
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
  const { name, ...label } = toolInfo(tool, fallback);
  return label;
}

const deliveryActions = new Map(Object.entries({
  plan: '保存作品清单', status: '查看作品清单', verify: '检查画布作品',
}));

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
    const id = operation?.nodeId;
    const name = operation?.op === 'create' ? operation.props?.name : id && nodes.get(id);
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
  if (name === 'figma_delivery') return { text: deliveryActions.get(input?.action) || tool.title, detail: scope };
  if (name === 'figma_operations' && Array.isArray(input?.operations) && input.operations.length) {
    const description = canvasDescription(tool.description) || canvasDescription(input.description) || canvasDescription(detail);
    return { text: canvasPermission(input.operations, selection, description), detail: scope };
  }
  const path = input?.path || input?.file_path;
  return { text, detail: typeof path === 'string' ? path.split(/[\\/]/).at(-1) : detail || tool?.description };
}

const noticeLabels = new Map([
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
  if (text.startsWith('Network unavailable:')) return '豆包连接中断。';
  if (text === 'Internal error: Execution could not be confirmed stopped. This session is history-only.')
    return '豆包连接中断。此对话只能查看历史记录。';
  if (text === 'Internal error: MCP server startup failed.') return 'Figma 工具暂不可用，请稍后重试。';
  if (/^豆包 ACP 连接已结束 \([^)]+\)。$/.test(text)) return '豆包连接中断。';
  if (/^豆包 (?:initialize|session\/(?:new|load|set_config_option)) 超时；不会自动重发任务。$/.test(text)) {
    return '连接豆包超时，请稍后重试。';
  }
  return noticeLabels.get(text) ?? text;
}

function getFigmaNodeUrl(href) {
  try {
    const url = new URL(href);
    return figmaHosts.has(url.hostname) && url.searchParams.has('node-id') ? url : null;
  } catch {
    return null;
  }
}

export const isFigmaNodeLink = href => !!getFigmaNodeUrl(href);

export function figmaNodeTarget(href) {
  const url = getFigmaNodeUrl(href);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  const fileKey = url.pathname.match(/^\/(?:design|file|proto|board|slides|make)\/([\w-]{1,160})(?:\/|$)/)?.[1];
  const id = url.searchParams.get('node-id');
  if (!fileKey || !id || id.length > 160 || !/^I?\d+[:-]\d+(?:;I?\d+[:-]\d+)*$/.test(id)) return null;
  return { fileKey, nodeId: id.replace(/(\d)-(?=\d)/g, '$1:') };
}

function standaloneFigmaLink(text) {
  const link = text.trim();
  const markdown = link.match(/^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/);
  const href = markdown?.[2] || link.match(/^<(https?:\/\/[^\s>]+)>$/)?.[1] || link;
  if (!/^https?:\/\//i.test(href) || /\s/.test(href)) return null;
  const target = figmaNodeTarget(href);
  if (!target) return null;
  return { ...target, name: markdown?.[1], href };
}

// A native reply can declare a file on its own or as a separate paragraph.
const filePathLine = /^\s*Path:\s*((?:\/(?!\/)|[A-Za-z]:[\\/])[^\r\n]{0,4095})\s*$/i;
const fileNameLine = /^(?:\x60([^\x60]+)\x60|\*\*([^*]+)\*\*|([^<>]+))$/;

function replyText(text, { verified = [], collect = false, published, deliverables, imagePaths, imageNames } = {}) {
  const lines = text.split(/\r?\n/);
  const references = [];
  const targets = [];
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
    if (imagePaths?.has(value) || imagePaths?.has(imagePreview) || imagePaths?.has(path)) {
      if (path && !lines[i - 1]?.trim() && imageNames?.has(lines[i - 2]?.trim())) removed.add(i - 2);
      removed.add(i);
      continue;
    }
    const standalone = !lines[i - 1]?.trim() && !lines[i + 1]?.trim();
    const target = standalone && deliverables && standaloneFigmaLink(value);
    if (target && deliverables.has(nodeKey(target))) {
      removed.add(i);
      targets.push(target);
      continue;
    }
    if (!path) continue;
    if (i < 2 || lines[i - 1].trim()) continue;
    const match = lines[i - 2].trim().match(fileNameLine);
    const name = match && (match[1] || match[2] || match[3])?.trim();
    if (!name || name !== path.split(/[\\/]/).at(-1) || name.length > 160) continue;
    if (i > 2 && lines[i - 3].trim() || i + 1 < lines.length && lines[i + 1].trim()) continue;
    removed.add(i);
    if (collect) references.push({ name, path });
    if (collect && (published?.has(path) || verified.some(file => file.name === name && file.reference === references.length))) {
      removed.add(i - 1);
      removed.add(i - 2);
    }
  }
  return { text: lines.filter((_, index) => !removed.has(index)).join('\n').trim(), references, targets };
}

function makeTurn(requestId) {
  return {
    requestId, headers: [], notices: [], steps: [], tools: new Map(), calls: new Map(),
    permissions: new Map(), questions: new Map(), answers: new Map(), images: [], exports: new Map(), publishedFiles: [], lastStart: 0, lastWork: 0, done: false,
  };
}

function boundResult(call, data) {
  return data.state === 'done' && !data.error
    && data.result?.fileKey === call.fileKey && data.result?.pageId === call.pageId;
}

function insertCanvasCall(turn, data, seq) {
  const binding = data.binding;
  if (binding?.requestId !== turn.requestId || !binding.fileKey || !binding.pageId
    || typeof data.callId !== 'string' || !data.callId || turn.calls.has(data.callId)) return;
  const activeTools = [...turn.tools.values()].filter(tool => runningToolStates.has(tool.status));
  const ownStep = activeTools.length !== 1;
  const step = ownStep
    ? { id: 'canvas:' + seq, role: 'tool', text: data.description || (data.writes ? '操作 Figma 画布' : '查看 Figma 画布'), seq, updated: seq, status: 'in_progress' }
    : activeTools[0];
  if (ownStep) turn.steps.push(step);
  const { fileKey, pageId } = binding;
  turn.calls.set(data.callId, { fileKey, pageId, writes: data.writes === true, description: canvasDescription(data.description), seq, step, ownStep });
  turn.promptActivity = true;
  turn.lastStart = turn.lastWork = seq;
}

function finishCanvasCall(turn, data, seq) {
  const call = turn.calls.get(data.callId);
  if (!call || call.result) return;
  const result = boundResult(call, data) ? data.result : undefined;
  const partial=data.state==='partial' && call.writes && data.result?.fileKey===call.fileKey && data.result?.pageId===call.pageId;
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
    call.step.updated = seq;
  }
}

function updateNative(turn, data, seq) {
  if (data.sessionUpdate === 'agent_message_chunk' && data.content?.type === 'text' && typeof data.content.text === 'string') {
    const id = data.messageId ?? 'unidentified:' + turn.lastWork;
    const answer = turn.answers.get(id) || { id: 'answer:' + seq, role: 'assistant', seq, text: '' };
    answer.text += data.content.text;
    answer.updated = seq;
    turn.answers.set(id, answer);
  } else if (toolUpdates.has(data.sessionUpdate) && data.toolCallId) {
    const previous = turn.tools.get(data.toolCallId);
    const tool = previous || {
      id: 'tool:' + seq, role: 'tool', seq, status: 'pending',
    };
    if (!previous) {
      turn.steps.push(tool);
      turn.lastStart = seq;
    }
    if (!previous || data.title) {
      const { text, detail } = doubaoToolLabel(data);
      tool.detail = detail ?? (text === tool.text ? tool.detail : undefined);
      tool.text = text;
    }
    if (data.status) tool.status = data.status;
    tool.updated = seq;
    turn.tools.set(data.toolCallId, tool);
    turn.lastWork = seq;
  } else if (data.sessionUpdate === 'plan' && !turn.lastWork && Array.isArray(data.entries)) {
    turn.planning = data.entries.some(entry => runningToolStates.has(entry.status));
  }
}

function collectTurns(history, currentState) {
  const turns = new Map();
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
      turn.hasUser = true;
      turn.sentAt = event.at;
      turn.headers.push({ id: 'user:' + seq, role: 'user', text: data.text, selection: data.selection, skill: data.skill,
        ...(Number.isSafeInteger(data.skillOffset) ? { skillOffset:data.skillOffset } : {}),
        ...(data.retryOf ? { retryOf:data.retryOf } : {}),
        ...(data.attachments?.length ? { attachments: data.attachments } : {}) });
    } else if (kind === 'started') {
      turn.started = true;
      turn.sessionId = data.sessionId;
      const user = turn.headers.find(header => header.role === 'user');
      if (user && data.attachments?.length) user.attachments = data.attachments;
      turn.headers.push({ id: 'started:' + seq, role: 'status', model: data.modelName, effort: data.effort });
    } else if (kind === 'native') {
      turn.promptActivity = true;
      updateNative(turn, data, seq);
    } else if (kind === 'history_checked') {
      turn.checkingReply = false;
    } else if (kind === 'native_history' && turn.sessionId && turn.sessionId === data.sessionId) {
      // Keep canvas receipts, authorizations and assets intact. Replace only
      // the native text projection, without replaying any tool call.
      const statuses = new Map(data.tools.map(tool => [tool.toolCallId, tool.status]));
      const attached = new Set([...turn.calls.values()].map(call => call.step));
      for (const [id, step] of turn.tools) {
        if (statuses.has(id)) step.status = statuses.get(id);
        else if (!attached.has(step)) {
          turn.steps = turn.steps.filter(item => item !== step);
          turn.tools.delete(id);
        }
      }
      turn.checkingReply = false;
      turn.answers.clear();
      for (const [i, item] of data.answers.entries()) {
        const row = { id: 'history:' + seq + ':' + i, role: item.final ? 'assistant' : 'progress',
          text: item.text, seq, updated: seq };
        if (item.final) turn.answers.set(item.messageId, row);
        else turn.steps.push(row);
      }
    } else if (kind === 'delivery') {
      turn.delivery = data;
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
      turn.publishedFiles.push(data);
    } else if (kind === 'permission') {
      turn.promptActivity = true;
      const step = { ...data, role: 'permission', seq, updated: seq };
      turn.steps.push(step);
      turn.permissions.set(data.id, step);
      turn.lastStart = turn.lastWork = seq;
    } else if (kind === 'permission_resolved') {
      const step = turn.permissions.get(data.id);
      if (step) {
        const selected = step.options?.find(option => option.optionId === data.optionId);
        const kind = selected?.kind || selected?.optionId;
        const decisions = new Map([
          ['allow_once', '已允许本次操作'], ['allow_always', '已设为始终允许'],
          ['reject_once', '已拒绝'], ['reject_always', '已设为始终拒绝'],
        ]);
        step.withdrawn = data.outcome === 'cancelled';
        step.resolution = step.withdrawn ? '确认已失效' : decisions.get(kind) || '已处理';
        if (!step.withdrawn) {
          const summary = permissionSummary(step.tool, turn.headers.find(row => row.role === 'user')?.selection);
          step.text = [summary.text, summary.detail].filter(Boolean).join(' · ');
        }
      }
      // Closing a turn expires outstanding prompts after the final text.
      if (data.outcome !== 'cancelled') turn.lastWork = seq;
    } else if (kind === 'question') {
      turn.promptActivity = true;
      turn.questions.set(data.id, { ...data });
      turn.lastStart = turn.lastWork = seq;
    } else if (kind === 'question_resolved') {
      const question = turn.questions.get(data.id);
      if (question) question.resolution = data;
      // An explicit user cancellation resumes the turn. Automatic cleanup
      // doesn't, and must not turn the final answer into a progress message.
      const next = history[index + 1];
      if (data.action !== 'cancel' || (next?.requestId === event.requestId && next?.kind === 'state')) turn.lastWork = seq;
    } else if (kind === 'finished' || kind === 'state') {
      if (kind === 'finished' || terminalStates.has(data.state) && !turn.finished) {
        turn.done = true;
        turn.terminalState = data.state;
        if (kind === 'finished') {
          turn.finished = true;
          turn.finishedAt = event.at;
          turn.stopReason = data.stopReason;
          turn.rejected = data.rejected === true;
          turn.checkingReply = data.checkingReplyUntil > Date.now();
        }
      }
      // The revocation warning also fires for reads and cannot override a recovered receipt.
      const warning = data.canvasOutcome === 'unknown' ? '' : noticeLabel(data.warning);
      if (data.error || warning) {
        const setupTimedOut = kind === 'finished' && data.state === 'failed' && !turn.started && !turn.promptActivity
          && data.mcpRegistration?.reason === 'timeout' && data.mcpRegistration.transport === null;
        const error = setupTimedOut ? '连接豆包超时，请稍后重试。' : noticeLabel(data.error);
        const text = [error, warning].filter(Boolean).join(' ');
        if (text && !turn.notices.some(notice => notice.text === text)) {
          turn.notices.push({ id: 'notice:' + seq, role: 'error', text });
        }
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

function replyBoundary(turn, answers) {
  const { lastStart, lastWork } = turn;
  if (turn.terminalState === 'done' && [...turn.tools.values()].some(tool => runningToolStates.has(tool.status))) return Infinity;
  if (turn.terminalState !== 'done' || answers.some(row => row.updated > lastWork)) return lastWork;
  // A successful tool can report completion just after the final reply starts.
  // Failed or unconfirmed work cannot promote earlier progress to a final reply.
  const tools = [...turn.tools.values()].filter(tool => tool.updated >= lastStart);
  const calls = [...turn.calls.values()].filter(call => (call.finished ?? call.seq) >= lastStart);
  if (tools.some(tool => tool.status !== 'completed') || calls.some(call => !call.result)) return lastWork;
  return tools.some(tool => tool.updated === lastWork) || calls.some(call => call.finished === lastWork)
    ? lastStart : lastWork;
}

function turnOutcome(turn) {
  const { requestId, done, terminalState, stopReason, finished, hasUser, started, promptActivity, calls } = turn;
  const progress=turn.delivery ? {delivery:turn.delivery} : {};
  if (!done) return { requestId, reply: null, canvas: null, ...progress };
  let reply;
  if (terminalState === 'cancelled') reply = terminalState;
  else if (turn.rejected && hasUser) reply = 'not_sent';
  else if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') reply = 'incomplete';
  else if (stopReason === 'refusal') reply = 'refused';
  else if (terminalState === 'done' && stopReason === 'end_turn') {
    const answers = [...turn.answers.values()];
    const boundary = replyBoundary(turn, answers);
    const output = turn.publishedFiles.length || turn.exports.size
      || turn.images.some(({ asset }) => asset.source === 'published');
    reply = output || answers.some(row => row.updated > boundary && row.text.trim()) ? 'done' : 'missing_reply';
  } else if (terminalState === 'done' && !stopReason) reply = 'done'; // Older history lacked the native stop reason.
  else if (started || promptActivity) reply = 'missing_reply';
  // The connector records `started` before dispatch. A restart snapshot alone
  // is not evidence of a confirmed failure in session preparation.
  else if (finished && terminalState === 'failed' && hasUser) reply = 'not_sent';
  else reply = 'unknown';

  if (turn.checkingReply && reply === 'missing_reply') reply = null;
  let verified = false, uncertain = false;
  for (const call of calls.values()) {
    if (!call.writes) continue;
    if (call.result) verified = true;
    else uncertain = true;
  }
  const canvas = uncertain ? verified ? 'mixed' : 'uncertain' : verified ? 'verified' : null;
  return { requestId, reply, canvas, ...progress };
}

export function latestTurnOutcome(history, currentState) {
  const index = history.findLastIndex(event => event?.kind === 'user' && event.data);
  if (index < 0) return null;
  const requestId = history[index].requestId || 'system';
  const events = history.slice(index).filter(event => (event?.requestId || 'system') === requestId);
  return turnOutcome(collectTurns(events, currentState).get(requestId));
}

function presentTurn(turn, files) {
  const { requestId, done, headers, notices, steps, calls, lastWork } = turn;
  const outcome = turnOutcome(turn);
  const body = [], filesToCheck = [], inlineTargets = [], images = new Map(), deliverables = new Map();
  const uncertain = new Set();
  const byAsset = new Map(), writtenAt = new Map();
  const imagePaths = new Set(), imageNames = new Set();
  for (const call of calls.values()) {
    if (call.writes) {
      if (!call.result) uncertain.add(call.description);
      const outputs=(call.result || call.partial)?.deliverables;
      for (const item of Array.isArray(outputs) ? outputs : []) {
        if (item?.fileKey === call.fileKey && typeof item.nodeId === 'string' && item.nodeId && typeof item.name === 'string') {
          deliverables.set(nodeKey(item), item);
          writtenAt.set(nodeKey(item), call.seq);
        }
      }
    }
    for (const result of Array.isArray(call.result?.results) ? call.result.results : []) {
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
    const call = asset.source === 'canvas' ? calls.get(asset.canvasCallId)
      : asset.source === 'published' ? undefined
      : byAsset.get(asset.id)?.find(item => item.seq < seq && item.finished > seq);
    const exported = call?.result?.results?.find?.(result => result?.asset?.id === asset.id && result.fillIndex === undefined);
    const target = exported && nodeKey({ fileKey: call.fileKey, nodeId: exported.nodeId });
    const owner = target && call.seq >= writtenAt.get(target) && deliverables.get(target);
    if (asset.source === 'published') {
      images.set(asset.id, asset);
    } else if (owner) {
      // Inspecting a source layer also exports screenshots. Only promote a preview
      // captured for this turn's confirmed output, after the corresponding edit.
      const ext = asset.name?.match(/\.(?:png|jpe?g|webp)$/i)?.[0] || '';
      if (!images.has(asset.id)) images.set(asset.id, {
        ...asset, name: owner.name.toLowerCase().endsWith(ext.toLowerCase()) ? owner.name : owner.name + ext,
      });
    } else if (call) {
      call.step.images ||= [];
      if (!call.step.images.some(image => image.id === asset.id)) call.step.images.push(asset);
    } else if (!asset.source && done) {
      images.set(asset.id, asset);
    }
  }
  const answerRows = [...turn.answers.values()];
  const published = new Set(turn.publishedFiles.map(file => file.path));
  const workInProgress = !done && (steps.some(step => step.role === 'tool' && runningToolStates.has(step.status))
    || [...turn.permissions.values()].some(step => !step.resolution)
    || [...turn.questions.values()].some(question => !question.resolution) || !lastWork && turn.planning);
  const boundary = replyBoundary(turn, answerRows);
  for (const row of answerRows) {
    if (workInProgress || row.updated <= boundary) {
      const { text } = replyText(row.text, { imagePaths, imageNames });
      // A stop can arrive after an answer and before the next tool finishes.
      // Keep the original message copyable without turning it into file authorization.
      if (text && outcome.reply === 'cancelled') body.push({ ...row, text });
      else if (text) steps.push({ ...row, role: 'progress', text });
      continue;
    }
    const shiftedFiles = files.filter(file => file.reference > filesToCheck.length)
      .map(file => ({ ...file, reference: file.reference - filesToCheck.length }));
    const parsed = replyText(row.text, { verified: shiftedFiles, collect: done, published, deliverables, imagePaths, imageNames });
    filesToCheck.push(...parsed.references);
    inlineTargets.push(...parsed.targets);
    if (parsed.text) body.push({ ...row, text: parsed.text });
  }
  if (done) {
    // Existing records are numbered by occurrence. Keep those numbers and attach publication
    // to the first reference, the one indexed by referencesFor in doubao-reply-files.
    const refs = new Map();
    for (const ref of filesToCheck) if (!refs.has(ref.path)) refs.set(ref.path, ref);
    for (const file of turn.publishedFiles) {
      const ref = refs.get(file.path);
      if (ref) ref.published = true;
      else {
        const item = { name: file.name, path: file.path, published: true };
        refs.set(item.path, item);
        filesToCheck.push(item);
      }
    }
  }
  steps.sort((a, b) => a.seq - b.seq);
  const permissions = done ? [] : [...turn.permissions.values()].filter(step => !step.resolution);
  const history = steps.filter(step => !permissions.includes(step));
  // Preserve the last contiguous group of received messages on failure. Earlier
  // progress stays in the history and none of this constitutes a completed reply.
  let interruptedText;
  if (['failed', 'interrupted'].includes(turn.terminalState) && outcome.reply === 'missing_reply' && !body.length) {
    const end = history.findLastIndex(step => step.role === 'progress');
    if (end >= 0) {
      let first = end;
      while (first && history[first - 1].role === 'progress') first--;
      interruptedText = history.slice(first, end + 1).map(step => step.text).join('\n\n');
    }
  }
  const current = done ? undefined : history.filter(step =>
    step.role === 'tool' && runningToolStates.has(step.status) || step.role === 'progress' && step.updated > lastWork
  ).sort((a, b) => b.updated - a.updated)[0];
  const primary = new Map(), links = [];
  for (const target of inlineTargets) {
    const key = nodeKey(target);
    const verified = deliverables.get(key);
    if (!verified) continue;
    primary.set(key, { ...verified, name: target.name || verified.name });
    links.push(target.href);
    deliverables.delete(key);
  }
  if (!primary.size && deliverables.size) {
    const [key, item] = deliverables.entries().next().value;
    primary.set(key, item);
    deliverables.delete(key);
  }
  const listed = new Set(files.map(file => file.reference));
  const unavailable = filesToCheck.flatMap((file, index) => file.published && !listed.has(index + 1)
    ? [{ name: file.name, reference: index + 1 }] : []);
  const copies = new Map();
  const downloads = files.filter(file => {
    if (copies.has(file.assetId) || !images.has(file.assetId) && !turn.exports.has(file.assetId)) return true;
    // A separately published copy can still be retrieved if the retained asset disappears.
    copies.set(file.assetId, file);
    return false;
  });
  function withCopy(asset) {
    const file = copies.get(asset.id);
    return file ? { ...asset, name: file.name, fallback: requestId + '/' + file.id } : asset;
  }
  return {
    requestId, done, outcome, checkingReply: turn.checkingReply, headers, notices, body, steps: history, current, permissions, interruptedText,
    uncertainWork: uncertain.has('') ? '' : canvasDescription([...uncertain].join('、')),
    delivery:turn.delivery,
    sentAt: turn.sentAt, finishedAt: turn.finishedAt,
    questions: [...turn.questions.values()],
    canvas: outcome.canvas || primary.size ? {
      primary: [...primary.values()], more: [...deliverables.values()], needsReadback: !!outcome.canvas && outcome.canvas !== 'verified',
    } : null,
    links, unavailable,
    images: [...images.values()].map(withCopy),
    files: done ? downloads : [],
    exports: [...turn.exports.values()].filter(asset => !images.has(asset.id)).map(withCopy),
    fileReferences: filesToCheck,
  };
}

export function doubaoReplies(history, currentState, files = {}) {
  const replies = new Map();
  for (const turn of collectTurns(history, currentState).values()) {
    const reply = presentTurn(turn, files[turn.requestId] || []);
    // Only a successful, explicitly linked retry can supersede a failure.
    // Identical text, a start event, or a lost response is insufficient.
    if (turn.finished && turn.started && reply.outcome.reply === 'done') {
      let previous = reply.headers.find(header => header.role === 'user')?.retryOf;
      while (previous && replies.get(previous)?.outcome.reply === 'not_sent') {
        const prior = replies.get(previous);
        replies.delete(previous);
        previous = prior.headers.find(header => header.role === 'user')?.retryOf;
      }
    }
    replies.set(turn.requestId, reply);
  }
  return [...replies.values()];
}
