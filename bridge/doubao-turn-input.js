import { createHash } from 'node:crypto';
import { validId } from './doubao-store.js';
import { MAX_SELECTION, selectionTextLimit } from './doubao-operation-contract.js';

const short = (s,n) => typeof s === 'string' ? s.slice(0,n) : '';

export function validateTurn(body) {
  if (!validId(body.requestId)) throw Error('这条消息格式有误，请重新打开插件。');
  if (body.skill && (typeof body.skill !== 'string' || !body.skill.trim())) throw Error('所选技能无效。');
  if (body.skill && body.skillOffset !== undefined &&
    (!Number.isSafeInteger(body.skillOffset) || body.skillOffset < 0 || body.skillOffset > body.prompt?.length)) throw Error('技能位置无效。');
  if (typeof body.prompt !== 'string' || (!body.prompt.trim() && !body.skill && !body.attachments?.length)) throw Error('请先输入消息。');
  if (body.prompt.length > 32000) throw Error('消息太长，请缩短到 32,000 字符以内。');
  const { fileKey, fileName, pageId, pageName, nodes, total, detached, viewport } = body.selection ?? {};
  if (!fileKey || !pageId || !Array.isArray(nodes)) throw Error('未能读取当前 Figma 页面，请在设计文件中重新打开插件。');
  if (nodes.length > MAX_SELECTION || total > MAX_SELECTION) {
    throw Error('最多可选 ' + MAX_SELECTION + ' 个图层。请减少选中的图层再发送。');
  }
  if (fileKey !== short(fileKey, 160) || pageId !== short(pageId, 120) ||
      (total !== undefined && total !== nodes.length) || nodes.some(n => !n?.id || n.id !== short(n.id, 160))) {
    throw Error('未能读取完整选区，请重新选择图层再发送。');
  }
  const limit = selectionTextLimit(nodes.length);
  const selection = {
    fileKey, ...(fileName ? { fileName: short(fileName, 300) } : {}),
    ...(detached === true ? { detached } : {}), pageId, pageName: short(pageName, 200),
    nodes: nodes.map(({ id, name, type, width, height, x, y, text, textTruncated }) => ({
      id, name: short(name, 300), type: short(type, 60), width, height, x, y,
      ...(typeof text === 'string' ? { text: text.slice(0, limit), textTruncated: textTruncated === true || text.length > limit } : {}),
    })),
  };
  if (viewport !== undefined) {
    const { center, bounds, zoom } = viewport ?? {};
    if (![center?.x, center?.y, bounds?.x, bounds?.y, bounds?.width, bounds?.height, zoom].every(Number.isFinite)
      || bounds.width <= 0 || bounds.height <= 0 || zoom <= 0) throw Error('未能读取当前 Figma 视口，请重新发送。');
    selection.viewport = { center: { x: center.x, y: center.y },
      bounds: { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height }, zoom };
  }
  if(body.attachments&&(!Array.isArray(body.attachments)||body.attachments.length>8))throw Error('每轮最多 8 个附件。');
  return selection;
}

export function turnFingerprint(body, selection) {
  const { prompt, retryOf, skill, skillOffset, expectedSkillAccount, expectedSkillKey } = body;
  // Keep field order stable for messages accepted before an upgrade.
  return createHash('sha256').update(JSON.stringify({
    prompt, selection, previews:body.selection.nodes.map(n => n.previewDataUrl || ''),
    attachments:body.attachments || [], model:body.model || '', effort:body.effort || '',
    permissionMode:body.permissionMode || '', skill:skill || '',
    ...(skill && skillOffset ? { skillOffset } : {}),
    ...(retryOf ? { retryOf } : {}),
    ...(expectedSkillAccount ? { expectedSkillAccount } : {}),
    ...(expectedSkillKey ? { expectedSkillKey } : {}),
  })).digest('hex');
}

export function turnRecord(body, selection, files) {
  const { prompt, skill, skillOffset, expectedSkillKey, retryOf } = body;
  const { nodes, ...target } = selection;
  const attachments = files.filter(file => file.nodeId === undefined)
    .map(({ id, name, mimeType, bytes }) => ({ id, name, mimeType, bytes:bytes.length, unsaved:true }));
  const header = {
    text:prompt, selection:{ ...target, nodes:nodes.map(({ id, name, type }) => ({ id, name, type })) },
    skill:skill || null,
    ...(skill && expectedSkillKey ? { skillKey:expectedSkillKey } : {}),
    ...(skill && skillOffset !== undefined ? { skillOffset } : {}),
    ...(retryOf ? { retryOf } : {}),
    ...(attachments.length ? { attachments } : {}),
  };
  const title = prompt.trim() || (skill && '/' + skill) || short(body.attachments?.[0]?.name, 36).trim() || '附件';
  return { header, title: title.slice(0, 36) };
}
