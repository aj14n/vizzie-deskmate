import { createHash, randomUUID } from 'node:crypto';
import { canvasSummary, unresolvedReceipt, validId } from './doubao-store.js';
import {
  checkOriginals,
  samePage,
  writeScope,
  rememberCanvasProofs,
  checkWriteIntent,
  protectOriginals,
  recordCopies,
  bindShapeTarget,
  lastVerifiedOutput,
} from './doubao-canvas-guard.js';
import { appendReadback, acceptReadback, bindSelectionReads, createsNode, createsOutput, toolResult } from './doubao-canvas-tools.js';
import { ownsWorkspace } from './doubao-workspace.js';
import {
  AXIS_SIZING_FIELDS,
  READABLE_FIELDS,
  CANVAS_PROTOCOL,
  modifiesCanvas,
  validateOperations,
  validNodeId,
  receiptEvidence,
} from './doubao-operation-contract.js';
import { saveAsset, canvasImage, imageType } from './doubao-assets.js';
import { CanvasExports } from './doubao-canvas-exports.js';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const jsonDigest = (value) => sha256(JSON.stringify(value));
// Semantically identical MCP inputs can arrive with different JSON key order.
function operationDigest(value) {
  return sha256(JSON.stringify(value, (_, item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]]));
  }));
}
const short = (s, n) => (typeof s === 'string' ? s.slice(0, n) : '');
const canvasAddress = ({ fileKey, pageId }) => ({ fileKey:short(fileKey, 160), pageId:short(pageId, 120) });
const receiptLookupLimit = 128; // The executor retains at most this many journal entries.
const receiptLookupTimeoutMs = 5000;
export const canvasTargetKey = ({ fileKey, pageId }) => JSON.stringify([fileKey, pageId]);

const parentId = (op, binding) => !op.parentId || op.parentId === 'page' ? binding.pageId : op.parentId;
// Batch-local references are resolved only with actual creation IDs.
const outputTarget = (parent, name, source) => Number.isSafeInteger(parent) || Number.isSafeInteger(source)
  ? [parent, name, source]
  : jsonDigest(source ? ['output', parent, name, source] : ['output', parent, name]);
const outputName = (op, operations, source = op.nodeId) => op.props?.name ||
  (op.as && operations.find(edit => edit.op === 'set' && edit.nodeId === '@' + op.as)?.props?.name) ||
  [op.op, op.type, source, op.assetId];

// The same creation can return alone or mixed with new work. Match each
// output by destination and content, independent of labels, reads and aliases.
function canvasWriteIdentity(binding, operations) {
  const aliases = new Map();
  const creations = operations.some(createsOutput) ? {} : null;
  const resolve = id => id?.startsWith?.('@') ? aliases.get(id) : id;
  let count = 0;
  const targets = operations.map((op, index) => {
    if (!modifiesCanvas(op)) return null;
    const output = createsOutput(op);
    const parent = resolve(parentId(op, binding)), node = resolve(op.nodeId);
    if (createsNode(op)) {
      if (op.as && !aliases.has('@' + op.as)) aliases.set('@' + op.as, count);
      count++;
      // Components occupy a creation slot but change the existing node.
      if (creations) creations[index] = output
        ? operationDigest([op.op, op.type, op.assetId, op.width, op.height, op.props])
        : null;
    }
    if (output) return outputTarget(parent, jsonDigest(outputName(op, operations, null)), node);
    return Number.isSafeInteger(node) ? node : node && jsonDigest(['node', node]);
  });
  return { page: canvasTargetKey(binding), batch: operationDigest(operations), targets, creations };
}

// Old target hashes used the literal name, and either spelling of the page.
function legacyOutputs(binding, operations) {
  return operations.flatMap(op => {
    if (!createsOutput(op) || op.parentId?.startsWith?.('@')) return [];
    const parent = parentId(op, binding), name = outputName(op, operations);
    const shape = { width: op.width, height: op.height, x: op.props?.x, y: op.props?.y };
    return (parent === binding.pageId ? [parent, 'page'] : [parent])
      .map(id => ({ target: outputTarget(id, name), shape }));
  });
}

// A recovered legacy receipt may have only the name and ID. Allow a
// same-name creation when a recorded size or position distinguishes it.
function matchesLegacyOutput(outputs, target, node) {
  return outputs.some(output => {
    if (target !== output.target) return false;
    if (!validNodeId(node?.id)) return true;
    return !Object.entries(output.shape).some(([field, value]) =>
      Number.isFinite(value) && Number.isFinite(node[field]) && Math.abs(value - node[field]) > 0.0001);
  });
}

// A shortened retry can change the batch ID or label without changing the edit.
function editDigest(op) {
  switch (op.op) {
    case 'set': return operationDigest([op.op, op.props, op.width, op.height]);
    case 'text_edit': return operationDigest([op.op, op.text, op.start, op.end ?? op.start, op.fontName]);
    case 'replace_image_fill': return operationDigest([op.op, op.assetId, op.fillIndex]);
    case 'instance_properties': return operationDigest([op.op, op.values]);
  }
}

// The failing operation may itself have changed the target. Only a different
// edit of a completed prefix can proceed, after checking the node again.
function changedPrefix(receipt, binding, identity, operations, recheck) {
  const { result, write } = receipt;
  if (!validId(receipt.requestId) || receipt.requestId === binding.requestId ||
      !samePage(result, binding) ||
      !Number.isSafeInteger(receipt.operationCount) || !Number.isSafeInteger(result.completedOperations) ||
      result.completedOperations < 1 || result.completedOperations >= receipt.operationCount) return false;
  for (const [i, target] of identity.targets.entries()) {
    if (typeof target !== 'string') continue;
    for (const [j, earlier] of write.targets.entries()) {
      if (earlier !== target) continue;
      if (j >= result.completedOperations) return false;
      if (identity.creations?.[i] && write.creations?.[j] && identity.creations[i] !== write.creations[j]) continue;
      const op = operations[i], edit = editDigest(op);
      if (!edit || !validNodeId(op.nodeId)) return false;
      const previous = receipt.editDigests?.[j];
      if (previous) {
        if (!/^[a-f0-9]{64}$/.test(previous) || previous === edit) return false;
      } else {
        // Only a single explicit set can be compared to a legacy batch digest.
        if (op.op !== 'set' || operations.length !== 1 || receipt.inputCount !== 1 ||
            !/^[a-f0-9]{64}$/.test(write.batch)) return false;
        recheck.legacy = op;
      }
      recheck.nodes.add(op.nodeId);
    }
  }
  return true;
}

// A stopped or reconciled creation remains a write even if an older connector
// recorded a batch ID. Only a fresh edit or different creation can be dispatched.
function assertFreshCanvasWrite(chat, binding, identity, operations) {
  const recheck = { nodes: new Set(), settled: [] };
  const targets = new Set(identity.targets.filter(target => typeof target === 'string'));
  const outputs = new Set();
  for (const [index, content] of Object.entries(identity.creations ?? {})) {
    const target = identity.targets[index];
    if (content && typeof target === 'string') outputs.add(target + content);
  }
  let oldBatch, oldOutputs;
  for (const [key, receipt] of Object.entries(chat.toolReceipts ?? {})) {
    if (receipt.state === 'failed') continue;
    const done = receipt.state === 'done';
    if (done) {
      const state = chat.requests[receipt.requestId]?.state;
      if (!receipt.stopped && !receipt.reconciled && !receipt.result?.requiresReadback &&
          !['cancelled', 'interrupted', 'failed'].includes(state)) {
        if (state === 'done' && receipt.write && receipt.result) recheck.settled.push(key);
        continue;
      }
      if (!identity.creations) continue;
    }
    const previous = receipt.write;
    if (!previous && !receipt.legacyBinding) continue;
    const page = previous?.page ?? canvasTargetKey(receipt.legacyBinding);
    if (page !== identity.page) continue;
    const prior = Array.isArray(previous?.targets) ? previous.targets : [];
    let repeated;
    if (!previous) {
      repeated = receipt.digest === jsonDigest({ binding: receipt.legacyBinding, operations });
    } else if ('creations' in previous) {
      repeated = previous.batch === identity.batch || (done && previous.creations &&
        prior.some((target, i) => previous.creations[i] && outputs.has(target + previous.creations[i])));
    } else {
      repeated = previous.batch === identity.batch || previous.batch === (oldBatch ??= jsonDigest(operations));
      if (!repeated && identity.creations && prior.length) {
        oldOutputs ??= legacyOutputs(binding, operations);
        const { result } = receipt;
        const nodes = done && samePage(result, binding) && result.results;
        repeated = prior.some((target, i) => matchesLegacyOutput(oldOutputs, target, nodes?.[i]));
      }
    }
    if (done) {
      if (!repeated) continue;
      const ids = receipt.result?.deliverables?.map((item) => item.nodeId) ?? [];
      throw Error('已有相同的创建记录，未再次创建。请先查看已有图层。' + ids.join('、'));
    }
    if (!repeated && !prior.some(target => targets.has(target))) continue;
    if (receipt.state === 'partial') {
      if (!repeated && changedPrefix(receipt, binding, identity, operations, recheck)) continue;
      const created = receipt.result.created;
      throw Error('部分修改已保留，未重复执行。' + (created.length ? '已创建 ' + created.join('、') + '。' : ''));
    }
    throw Error('上次修改仍在等待画布回执，未重复发送。');
  }
  return recheck;
}

// The caller checks operation identity first. A plain error, an empty partial
// or a response carrying contradictory evidence cannot release an earlier write.
function rejectedBeforeWrite(msg, binding) {
  const proof = msg.notApplied;
  return (
    msg.result === undefined &&
    msg.partial === undefined &&
    samePage(proof, binding) &&
    Object.keys(proof).length === 2
  );
}

function matchesCanvasCall(call, msg) {
  return msg.requestId === call.requestId && msg.chatId === call.chatId &&
    msg.callId === call.callId && msg.digest === call.digest;
}

// Validate the route chosen after any reconnect. Only the original panel
// can attest to the send-time selection on a different page.
function checkCanvasTarget({ peer, pinned, error }, operations, color, nodes, viewport) {
  if (!peer) throw Error(error + ' 本批未发送。恢复后先用 figma_operations 只读检查。');
  const { canvasChecks, pagedReads } = peer.target;
  if (color && (!canvasChecks || (color.selected && !pinned)))
    throw Error('无法核对发送时的图层，请读取现稿并使用实际节点 ID。');
  if (!pagedReads && operations.some(op => op.offset !== undefined ||
      (Array.isArray(op.fields) && op.fields.some(field => AXIS_SIZING_FIELDS.includes(field)))))
    throw Error('当前面板不支持分页或布局轴读取，整批未发送。请更新面板，或缩小检索范围并仅使用基础字段。');

  // Keep explicit placement and multi-root layouts untouched.
  const first = operations[0];
  if (canvasChecks && !nodes.length && first.op === 'create' && (!first.parentId || first.parentId === 'page') &&
      first.width && first.height && first.props?.x === undefined && first.props?.y === undefined &&
      viewport && !operations.slice(1).some(op => op.op === 'create' && !op.parentId))
    return viewport.center;
}

export function panelId(value) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
}

// Own the paths from an approved invocation to the executor and back.
// A late receipt can settle an old write, but cannot dispatch another one.
export function createCanvasBroker({
  store,
  userId,
  peers,
  turns,
  turnActive,
  publish,
  ask,
  trace,
  alias,
  canvasReconnectMs,
  isClosing,
}) {
  const unresolvedCanvasWrites = new Map();
  const waitingForCanvas = new Set();
  const operationKey = (binding, callId) => `${userId}/${binding.chatId}/${binding.requestId}/${callId}`;

  function showImage(chat, asset, requestId, source, canvasCallId) {
    const sent = chat.events.findLast(({ kind, requestId:id, data }) =>
      kind === 'image' && id === requestId && data.source === source &&
      data.canvasCallId === canvasCallId && data.id === asset.id);
    if (!sent) publish(chat, 'image', { ...asset, source, ...(canvasCallId ? { canvasCallId } : {}) }, requestId);
    else if (asset.exported) store.save(chat); // A deduplicated preview may have a new retained path.
    return asset;
  }
  async function retainCanvasImages(chat, result, requestId, callId) {
    for (const item of result?.results || [])
      if (item.image?.base64) {
        const bytes = Buffer.from(item.image.base64, 'base64');
        const name =
          item.fillIndex === undefined
            ? `Figma-${item.nodeId}.png`
            : `Figma-${item.nodeId}-fill-${item.fillIndex}.${imageType(bytes).split('/')[1]}`;
        const asset = await saveAsset(chat, bytes, { name });
        delete item.image;
        item.asset = showImage(chat, { ...asset, name }, requestId, 'canvas', callId);
      }
  }
  function rememberCanvasWrite(chat, binding, callId, at) {
    const { chatId, requestId, fileKey, pageId } = binding ?? {};
    if (chatId !== chat.id || !validId(requestId) || !validId(callId)) return;
    const key = operationKey(binding, callId);
    const receipt = chat.toolReceipts?.[key];
    if (!unresolvedReceipt(receipt) || receipt.requestId !== requestId) return;
    if (!chat.requests || !Object.hasOwn(chat.requests, requestId)) return;
    if (!fileKey || !pageId || !samePage(canvasAddress(binding), binding)) return;
    if (typeof receipt.digest !== 'string' || !/^[a-f0-9]{64}$/.test(receipt.digest)) return;
    if (!receipt.write) receipt.legacyBinding = binding;
    const identity = {
      operationKey:key, tenantId:userId, chatId, requestId, callId,
      digest:receipt.digest, fileKey, pageId,
    };
    const candidate = { chat, receipt, identity, target:canvasTargetKey(binding), at };
    unresolvedCanvasWrites.set(key, candidate);
    return candidate;
  }
  // Only pending calls found on disk at startup are orphaned. A new pending call is still live.
  for (const chat of store.chats.values()) {
    if (!Object.values(chat.toolReceipts ?? {}).some(unresolvedReceipt)) continue;
    for (const { kind, data, requestId, at } of chat.events) {
      if (kind === 'canvas_started' && data?.writes === true && data.binding?.requestId === requestId) {
        rememberCanvasWrite(chat, data.binding, data.callId, at);
      }
    }
  }
  const canLookUp = (peer, candidate) =>
    !isClosing() &&
    peer.authenticated &&
    peer.readyState === 1 &&
    peer.target?.receiptLookup === 1 &&
    peer.target.key === candidate.target;
  const stillUnresolved = ({ chat, receipt, identity }) =>
    store.chats.get(chat.id) === chat &&
    chat.toolReceipts?.[identity.operationKey] === receipt &&
    unresolvedReceipt(receipt);
  function clearReceiptLookup(peer) {
    if (peer.receiptLookup) clearTimeout(peer.receiptLookup.timer);
    peer.receiptLookup = null;
  }
  function nextReceiptLookup(peer) {
    if (peer.receiptLookup) return;
    while (peer.receiptBudget > 0 && peer.receiptQueue.length) {
      const candidate = peer.receiptQueue.shift();
      if (!canLookUp(peer, candidate) || !stillUnresolved(candidate)) continue;
      const lookupId = randomUUID();
      peer.receiptBudget--;
      const timer = setTimeout(() => {
        clearReceiptLookup(peer);
        nextReceiptLookup(peer);
      }, receiptLookupTimeoutMs);
      peer.receiptLookup = { lookupId, candidate, timer };
      const lookupIds = candidate.receipt.write?.targets?.some(Array.isArray);
      peer.send(JSON.stringify({ type: 'canvas_receipt_lookup', lookupId, ...candidate.identity,
        ...(lookupIds && { lookupIds }) }));
      return;
    }
  }
  function queueReceiptLookup(peer, candidate) {
    if (peer.receiptQueue.includes(candidate)) return;
    peer.receiptQueue.unshift(candidate);
    if (peer.receiptQueue.length > peer.receiptBudget) peer.receiptQueue.pop();
    nextReceiptLookup(peer);
  }
  function hintCanvasReceipt(peer, msg) {
    const candidate = unresolvedCanvasWrites.get(msg.operationKey);
    if (!candidate || !canLookUp(peer, candidate) || !stillUnresolved(candidate) || peer.receiptBudget <= 0) return;
    if (!matchesCanvasCall(candidate.identity, msg) ||
        peer.receiptHints.has(msg.operationKey) || peer.receiptHints.size >= receiptLookupLimit) return;
    const evidence =
      msg.error === undefined
        ? msg.result
        : rejectedBeforeWrite(msg, candidate.identity)
          ? msg.notApplied
          : receiptEvidence(msg.partial, candidate.identity, 'partial', candidate.receipt.operationCount);
    if (!samePage(evidence, candidate.identity)) return;
    peer.receiptHints.add(msg.operationKey);
    // An in-flight lookup may have read "started"; a queued lookup has not read yet.
    queueReceiptLookup(peer, candidate);
  }
  function registerCanvasTarget(peer, msg) {
    const target = canvasAddress(msg);
    target.protocol = msg.protocol;
    target.panelId = panelId(msg.panelId);
    target.pagedReads = msg.pagedReads === 1;
    target.canvasChecks = msg.canvasChecks === 1;
    target.key = canvasTargetKey(target);
    target.receiptLookup = msg.receiptLookup === 1 && samePage(target, msg) ? 1 : 0;
    const changed = target.key !== peer.target?.key || target.receiptLookup !== peer.target?.receiptLookup;
    peer.target = target;
    peer.receiptHints ??= new Set();
    if (changed) trace('target', undefined, { connection: alias(peer.connectionId), page: alias(target.key) });
    for (const wait of waitingForCanvas) wait.check();
    if (!changed) return;
    clearReceiptLookup(peer);
    peer.receiptBudget = receiptLookupLimit;
    peer.receiptQueue =
      target.receiptLookup !== 1
        ? []
        : [...unresolvedCanvasWrites.values()]
            .filter(candidate => candidate.target === target.key && stillUnresolved(candidate))
            .sort((a, b) => b.at - a.at)
            .slice(0, receiptLookupLimit);
    nextReceiptLookup(peer);
  }
  function resolveTargets(receipt, result, partial = false) {
    const write = receipt.write;
    if (!Array.isArray(write?.targets) || (!partial && !write.targets.some(Array.isArray))) return;
    const created = partial ? result.created : Object.keys(write.creations ?? {}).map(index =>
      result.results?.[index]?.id ?? result.nodeIds?.[index]);
    const resolve = ref => Number.isSafeInteger(ref) && validNodeId(created[ref]) ? created[ref] : ref;
    // Include the failing operation, which may itself have changed the target.
    const prior = partial ? write.targets.slice(0, result.completedOperations + 1) : write.targets;
    const targets = prior.map(target => {
      if (Array.isArray(target)) return outputTarget(resolve(target[0]), target[1], resolve(target[2]));
      const id = resolve(target);
      return id !== target ? jsonDigest(['node', id]) : target;
    });
    receipt.write = { ...write, targets };
  }
  // A live reply and a later journal lookup settle the same write. A compact
  // lookup may identify the artwork but cannot attest to its current properties.
  function commitWrite({ chat, receipt, binding, callId }, output, { partial, error, recovered }) {
    const { requestId } = binding;
    const prior = { ...receipt };
    if (recovered) receipt.reconciled = true;
    if (output) {
      if (output.proofs) {
        rememberCanvasProofs(chat, binding, output.proofs, !recovered && partial ? output.deliverables : undefined);
        delete output.proofs;
      }
      recordCopies(chat, binding, receipt.copy, output);
      resolveTargets(receipt, recovered && !partial ? recovered : output, !!partial);
      receipt.result = output;
      if (partial) {
        receipt.editDigests = receipt.editDigests?.slice(0, output.completedOperations);
      } else if (recovered) {
        delete output.completedOperations;
        if (receipt.inputCount !== undefined) output.requiresReadback = true;
      } else {
        receipt.result = canvasSummary(output, true);
        if (!turnActive(chat, requestId)) receipt.stopped = true;
      }
    }
    if (!partial) delete receipt.editDigests;
    receipt.state = partial ? 'partial' : output ? 'done' : 'failed';
    try {
      publish(chat, 'canvas_finished', {
        callId, state:receipt.state, ...(output ? { result:receipt.result } : { notApplied:true }),
        ...(recovered ? { reconciled:true } : { error }),
      }, requestId);
    } catch (failure) {
      // A lost commit must still block a retry, including across a restart.
      for (const key in receipt) if (!Object.hasOwn(prior, key)) delete receipt[key];
      Object.assign(receipt, prior);
      throw failure;
    }
  }
  function receiveCanvasReceipt(peer, msg) {
    const lookup = peer.receiptLookup;
    if (!lookup || msg.lookupId !== lookup.lookupId) return;
    const { candidate } = lookup;
    const { chat, receipt, identity } = candidate;
    if (!canLookUp(peer, candidate) || !Object.entries(identity).every(([key, value]) => msg[key] === value)) return;
    clearReceiptLookup(peer);
    if (!msg.error && stillUnresolved(candidate)) {
      const notApplied = msg.state === 'rejected' && rejectedBeforeWrite(msg, identity);
      const result = receiptEvidence(msg.result, identity, msg.state, receipt.operationCount);
      if (notApplied || result) {
        commitWrite({ chat, receipt, binding:identity, callId:identity.callId }, result, {
          recovered:msg.result ?? msg.notApplied, partial:msg.state === 'partial',
        });
        unresolvedCanvasWrites.delete(identity.operationKey);
      }
    }
    nextReceiptLookup(peer);
  }
  function canvasRouteFor(binding) {
    const turn = turns.get(binding.chatId);
    const panel = turn?.requestId === binding.requestId && turn.panelId;
    const online = [...peers].filter((p) => p.authenticated && p.readyState === 1);
    const file = online.filter((p) => p.target?.fileKey === binding.fileKey);
    // Off-page access is limited to the very panel that took the snapshot.
    // A reopened or older panel can only serve its exact visible page.
    const owner = panel && file.find((p) => p.target.panelId === panel && p.target.protocol === CANVAS_PROTOCOL);
    if (owner) return { peer: owner, pinned: true, state: 'ready' };
    const page = file.filter((p) => p.target.pageId === binding.pageId);
    const peer = page.find((p) => p.target.protocol === CANVAS_PROTOCOL);
    if (peer) return { peer, state: 'ready' };
    if (page.length) return { state: 'incompatible', error: 'Figma 插件执行协议不匹配。请更新后关闭并重新打开插件。' };
    if (file.length)
      return { state: 'wrong_page', error: '插件在线，但当前面板未绑定本轮原页面。请切回发送时的原页面。' };
    if (online.some((p) => p.target?.fileKey))
      return { state: 'wrong_file', error: '其他文件的插件在线。请在原文件的原页面打开设计同桌。' };
    return { state: 'offline', error: '目标文件的 Figma 插件尚未连接。请在原页面打开设计同桌。' };
  }
  function waitForCanvas(turn, binding, res, expiresAt) {
    return new Promise((resolve, reject) => {
      function finish(error) {
        waitingForCanvas.delete(wait);
        clearTimeout(timer);
        res.off('close', wait.cancel);
        if (error) reject(error);
        else resolve();
      }
      const wait = {
        turn,
        cancel: () => finish(Error('本轮画布等待已取消，未发送操作。')),
        check: () => {
          const route = canvasRouteFor(binding);
          if (route.peer || route.state === 'incompatible') finish();
        },
      };
      const timer = setTimeout(finish, Math.min(canvasReconnectMs, expiresAt - Date.now()));
      waitingForCanvas.add(wait);
      res.once('close', wait.cancel);
    });
  }
  // Ask only at a real change of write target. A read-only follow-up in
  // another file does not change the last write target.
  async function confirmWriteTarget(turn, res, peer, changed) {
    const { selection, scope } = turn;
    if (scope.file === 'denied' || changed.some(item => scope.decisions.get(item.nodeId) === false)) return false;
    const move = scope.file === 'ask';
    const edits = changed.filter(item => scope.decisions.get(item.nodeId) !== item.current.signature);
    if (!move && !edits.length) return true;
    const options = [
      { optionId: 'reject_once', kind: 'reject_once', name: edits.length ? '保留现稿' : '取消' },
      { optionId: 'allow_once', kind: 'allow_once', name: edits.length ? '继续修改' : '在这里修改' },
    ];
    const target = [selection.fileName, selection.pageName].filter(Boolean).join(' / ') || '当前页';
    const names =
      edits
        .slice(0, 3)
        .map((item) => '「' + (item.current?.name || item.name) + '」')
        .join('、') + (edits.length > 3 ? '等作品' : '');
    const title = edits.length
      ? names + '已有改动。' + (move ? '在「' + target + '」' : '') + '基于现稿继续修改？'
      : '改到「' + target + '」制作？';
    const decision = await new Promise((resolve) => {
      const expire = ask(turn, 'permission', { tool: { title }, options }, outcome => {
        res.off('close', expire);
        peer.off('close', expire);
        resolve(outcome.optionId === 'allow_once');
      }, true);
      res.once('close', expire);
      peer.once('close', expire);
    });
    if (move) scope.file = decision ? 'allowed' : 'denied';
    for (const item of edits) scope.decisions.set(item.nodeId, decision && item.current.signature);
    return decision;
  }
  async function executeCanvas(chat, binding, args, callId, res, claimWrite) {
    if (!turnActive(chat, binding.requestId)) throw Error('本轮任务已结束或终止。');
    if (!args || !validId(callId) || typeof args.description !== 'string' || args.description.length > 300)
      throw Error('画布调用参数无效。');
    args = { ...args, operations: validateOperations(args.operations) };
    const detail = { batch: alias(callId), page: alias(canvasTargetKey(binding)) };
    const key = operationKey(binding, callId);
    const digest = operationDigest({ binding, operations: args.operations });
    // Read replies are replayable only while this turn owns the MCP route.
    // Keep full results off chat snapshots, even during an interleaved write.
    const turn = turns.get(chat.id);
    const writes = args.operations.some(modifiesCanvas);
    const live = turn.canvas ??= new Map();
    const prior = () => live.get(key)?.receipt ?? chat.toolReceipts?.[key];
    function replay(previous) {
      if (previous.digest !== digest || previous.requestId !== binding.requestId)
        throw Error('画布调用 ID 已绑定其他操作。');
      if (previous.state === 'done') {
        const result = live.get(key)?.result;
        if (!result)
          throw Error('此操作已有写入回执，未保留完整输出。请只读核对原节点，勿重复写入。');
        return result;
      }
      throw Error('此操作结果尚未确认或已失败；请先用新的只读调用回读目标，不要重复写入。');
    }
    if (prior()) return replay(prior());
    if (writes && turn.selection.detached) throw Error('这条消息没有附带画布，不能修改图层。');
    const checkWrite = writes && claimWrite();
    let expiresAt = Date.now() + 45000;
    let operations = bindSelectionReads(args.operations, binding.nodes, writes);
    const guard = {};
    let protection;
    if (writes) {
      checkWriteIntent(args.operations, turn.prompt);
      turn.scope ??= writeScope(chat, binding.fileKey);
      guard.created = [...turn.scope.created];
      // Protocol 6 calls the solid-shape snapshot guard "color".
      guard.color = bindShapeTarget(chat, binding, args.operations);
    }
    for (const [index, operation] of args.operations.entries()) {
      if (operation.op !== 'image' && operation.op !== 'replace_image_fill') continue;
      const inline = operation.path !== undefined;
      if (inline === (operation.assetId !== undefined)) throw Error('图片请仅提供 assetId 或本会话相对路径 path。');
      if (inline && !ownsWorkspace(store, chat)) throw Error('无法确认图片所在的会话目录。');
      const {asset, bytes} = await canvasImage(chat, operation);
      if (inline) {
        checkWrite();
        if (!turnActive(chat, binding.requestId)) throw Error('本轮任务已结束或终止。');
        showImage(chat, asset, binding.requestId, 'prepared', callId);
        operation.assetId = asset.id;
        delete operation.path;
      }
      delete operation._imageBase64;
      operations[index] = { ...operation, _imageBase64: bytes.toString('base64') };
    }
    if (!turnActive(chat, binding.requestId)) throw Error('本轮任务已结束或终止。');
    if (prior()) return replay(prior());
    if (Date.now() >= expiresAt) throw Error('画布请求准备超时，未发送操作。');
    let route = canvasRouteFor(binding);
    trace('route', binding.requestId, { ...detail, status: route.state });
    if (!route.peer && route.state !== 'incompatible' && !res.destroyed) {
      await waitForCanvas(turn, binding, res, expiresAt);
      route = canvasRouteFor(binding);
      trace('reconnect', binding.requestId, { ...detail, status: route.state });
    }
    if (res.destroyed || !turnActive(chat, binding.requestId) || Date.now() >= expiresAt)
      throw Error('画布请求已失效，未发送操作。');
    if (prior()) return replay(prior());
    const { peer, pinned } = route;
    const center = checkCanvasTarget(route, operations, guard.color, binding.nodes, turn.selection.viewport);
    if (center) guard.center = center;
    if (writes && turn.checkingOriginal) throw Error('正在读取原稿，未重复写入。');
    const identity = writes && canvasWriteIdentity(binding, args.operations);
    const recheck = identity && assertFreshCanvasWrite(chat, binding, identity, args.operations);
    if (
      writes &&
      (recheck.nodes.size || (!guard.color && chat.canvasProofs) || turn.scope.file !== 'allowed')
    ) {
      turn.checkingOriginal = true;
      const active = () => {
        checkWrite();
        if (
          res.destroyed ||
          !turnActive(chat, binding.requestId) ||
          Date.now() >= expiresAt ||
          canvasRouteFor(binding).peer !== peer
        )
          throw Error('页面已断开或操作已停止，未修改原稿。');
      };
      try {
        if (recheck.nodes.size && !peer.target.canvasChecks) throw Error('无法核对部分修改后的原稿，未再次修改。');
        const read = (operations) =>
          executeCanvas(chat, binding, { operations, description: '查看原稿' }, randomUUID(), res);
        const { changes, originals } = await checkOriginals(chat, binding, operations, {
          active, read, recheck: recheck.nodes,
        });
        active();
        if (recheck.legacy) {
          // A changed label also changes the old batch hash. Require an
          // observable edit, under the signature locked by checkOriginals.
          const { nodeId, props } = recheck.legacy;
          const fields = READABLE_FIELDS.filter(field => ['boolean', 'string', 'number'].includes(typeof props?.[field]));
          const current = fields.length ? await read([{ op: 'inspect', nodeId, fields }]) : {};
          active();
          const node = current.results?.[0];
          if (!samePage(current, binding) ||
              node?.id !== nodeId || node.textTruncated ||
              !fields.some(field => typeof node[field] === typeof props[field] && node[field] !== props[field]))
            throw Error('无法确认是新的编辑，未重复执行。');
        }
        // Waiting for the user is not canvas execution time. A cancelled or
        // disconnected request still cannot dispatch after the decision.
        const waitingSince = Date.now();
        protection = protectOriginals(changes, operations);
        if (!(await confirmWriteTarget(turn, res, peer, protection.ask))) throw Error('未获准修改，已保留现稿。');
        guard.originals = originals;
        if (protection.operations) {
          operations = protection.operations;
          guard.copyTargets = protection.targets;
        }
        expiresAt += Date.now() - waitingSince;
        active();
        if (prior()) return replay(prior());
        assertFreshCanvasWrite(chat, binding, identity, args.operations);
      } finally {
        turn.checkingOriginal = false;
      }
    }
    if (writes) checkWrite();
    // An edit to the same verified output can keep its link. Only add
    // readback metadata after authorization, target checks and copy decisions.
    const [edit] = operations;
    if (writes && peer.target.canvasChecks && operations.length === 1 &&
        edit.op === 'set' && edit.deliverable === undefined && validNodeId(edit.nodeId) &&
        lastVerifiedOutput(chat, binding)?.id === edit.nodeId) {
      operations[0] = { ...edit, deliverable:true };
    }
    const plan = writes && peer.target.canvasChecks ? appendReadback(operations) : undefined;
    const editDigests = writes && args.operations.map(editDigest);
    const receipt = {
      requestId: binding.requestId,
      digest,
      state: 'pending',
      operationCount: operations.length,
      ...(identity && { write: identity }),
      ...(editDigests && editDigests.some(Boolean) && { editDigests }),
      ...(plan && { inputCount: plan.count }),
      ...(protection?.sources && { copy: { sources: protection.sources, pending: protection.pending } }),
    };
    const images = operations.flatMap((op, index) =>
      op.op === 'image' || op.op === 'replace_image_fill' ? [{ index, assetId: op.assetId }] : []
    );
    if (writes) (chat.toolReceipts ??= {})[key] = receipt;
    // The full send-time selection belongs to the turn, not each history step.
    const {chatId, requestId, fileKey, pageId} = binding;
    try {
      publish(chat, 'canvas_started', {
        callId, description:args.description, binding:{chatId,requestId,fileKey,pageId}, writes, ...(images.length && { images }),
      }, requestId);
    } catch (error) {
      if (writes) delete chat.toolReceipts[key];
      throw error;
    }
    // Only a committed write supersedes the previous "last" target. Its
    // artwork and edit proofs remain in the journal and canvasProofs.
    if (writes) for (const old of recheck.settled) delete chat.toolReceipts[old];
    const entry = { peer, receipt };
    live.set(key, entry);
    const request = {
      type:'canvas_call', operationKey:key, callId, digest, operations, binding, expiresAt, pinned,
      ...(writes && { guard }),
    };
    trace('dispatch', binding.requestId, { ...detail, connection: alias(peer.connectionId), writes });
    return dispatch(chat, entry, request, plan, !!claimWrite);
  }

  // Only the current turn can replay a full tool result. Durable receipts
  // describe the mutations and their evidence, never a reusable invocation.
  async function dispatch(chat, entry, request, plan, replayable) {
    const { peer, receipt } = entry;
    const { binding, callId, digest, operations, expiresAt, operationKey:key } = request;
    const { requestId, chatId } = binding;
    const writes = !!receipt.write;
    const startedAt = Date.now();
    // A live response belongs to the exact socket that received the call,
    // even while a stopped turn drains. Other panels can only look up receipts.
    const calls = peer.canvasCalls ??= new Map();
    const exports = operations.some(op=>op.op==='export') && new CanvasExports(chat, operations, () =>
      calls.has(key) && turnActive(chat, requestId) && Date.now() < expiresAt);
    const call = { chatId, requestId, callId, digest, exports };
    const msg = await new Promise(resolve => {
      // Leave room within the MCP client's 60 s deadline, including reconnect time.
      const timer = setTimeout(() => call.finish({ error:'画布回执超时，结果不确定。请先回读。' }),
        expiresAt - startedAt + 12000);
      call.finish = reply => {
        clearTimeout(timer);
        calls.delete(key);
        resolve(reply);
      };
      calls.set(key, call);
      try { peer.send(JSON.stringify(request)); }
      catch (error) { call.finish({error:error.message}); }
    });
    const detail = { batch:alias(callId), ms:Date.now()-startedAt };
    const { result, error } = msg;
    if (msg.operationKey) trace('receipt', requestId, { ...detail, status:error ? 'failed' : 'received' });

    function unknown(message) {
      receipt.state = 'unknown';
      trace('receipt_unknown', requestId, detail);
      try {
        publish(chat, 'canvas_finished', {callId, state:'unknown', error:message, writes}, requestId);
      } catch { /* The durable pending receipt still blocks replay after restart. */ }
      const candidate = writes && rememberCanvasWrite(chat, binding, callId, Date.now());
      if (candidate) for (const panel of peers) {
        if (canLookUp(panel, candidate) && panel.receiptBudget > 0) queueReceiptLookup(panel, candidate);
      }
      throw Error(message);
    }

    const closed = exports && exports.close();
    if (!msg.operationKey && (writes || !msg.cancelled)) return unknown(error);
    const partial = writes && error && receiptEvidence(msg.partial, binding, 'partial', operations.length);
    if (writes && error && !partial && !(typeof error === 'string' && rejectedBeforeWrite(msg, binding)))
      return unknown(error);
    const confirmed = samePage(result, binding);
    if (writes && !error && (!confirmed || !Array.isArray(result.results) || result.results.length !== operations.length))
      return unknown('未收到本次修改的完整画布结果。');
    if (closed) await closed;
    let failure = error;
    if (!error) {
      try {
        for (const [index, op] of operations.entries()) {
          if (op.op !== 'export') continue;
          const asset = exports.files.get(index);
          if (!asset || !result?.results?.[index]) throw Error('未收到完整导出文件。');
          result.results[index] = { nodeId:result.results[index].nodeId, asset };
        }
        acceptReadback(result, plan);
        await retainCanvasImages(chat, result, requestId, callId);
      } catch (cause) {
        if (writes) return unknown(cause.message);
        failure = cause.message;
      }
    }
    try {
      if (writes) {
        commitWrite({chat, receipt, binding, callId}, error ? partial : result, {partial:!!partial, error});
        const turn = turns.get(chat.id);
        if (!error && turn?.requestId === requestId) operations.forEach((op, index) => {
          const id = result.results[index]?.id;
          if (createsNode(op) && validNodeId(id)) turn.scope.created.add(id);
        });
      } else {
        receipt.state = failure ? 'failed' : 'done';
        publish(chat, 'canvas_finished', {
          callId, state:receipt.state, writes:false, error:failure,
          ...(!failure && confirmed && { result:canvasSummary(result) }),
        }, requestId);
      }
    } catch {
      return unknown('画布回执未能保存。请先核对原图层，不要重复操作。');
    }
    if (failure) throw Error(failure);
    // Internal reads bind a call ID too, but only MCP operations can replay it.
    const reply = toolResult(result, plan);
    if (replayable) entry.result = reply;
    return reply;
  }

  function revoke(turn) {
    const { chat, requestId } = turn;
    for (const wait of waitingForCanvas) if (wait.turn === turn) wait.cancel();
    if (turn.revoked) return turn.revoked;
    // Only this turn can have pending work on its live peers. Never scan
    // historical receipts or persist connection IDs to cancel a request.
    const targets = new Set();
    for (const [key, { receipt, peer }] of turn.canvas ?? []) {
      const call = peer.canvasCalls.get(key);
      if (call?.exports) void call.exports.close();
      if (unresolvedReceipt(receipt)) targets.add(peer);
      // Only writes need to drain late receipts after cancellation.
      if (call && !receipt.write) call.finish({ cancelled:true, error:'本轮画布读取已取消。' });
    }
    turn.revoked = Promise.all([...targets].map(peer => {
      if (peer.readyState !== 1) return false;
      const id = randomUUID();
      return new Promise(resolve => {
        const finish = confirmed => {
          clearTimeout(timer);
          peer.revocations.delete(id);
          resolve(confirmed);
        };
        const timer = setTimeout(finish, 5000, false);
        (peer.revocations ??= new Map()).set(id, finish);
        peer.send(JSON.stringify({ type:'revoke_request', revokeId:id, chatId:chat.id, requestId }));
      });
    })).then(results => results.every(Boolean));
    return turn.revoked;
  }

  async function receiveExport(peer, msg) {
    const call = peer.canvasCalls?.get(msg.operationKey);
    const ack = { type: 'canvas_export_ack', key: msg.key, digest: msg.digest };
    try {
      if (!call?.exports || !matchesCanvasCall(call, msg) ||
          msg.key !== msg.operationKey + '/' + msg.index + '/' + msg.offset)
        throw Error('导出请求绑定无效或已结束。');
      const result = await call.exports.receive(msg);
      if (result.asset) {
        const asset = result.asset;
        if (['image/png', 'image/jpeg'].includes(asset.mimeType) && asset.bytes <= 4 * 1024 * 1024)
          showImage(call.exports.chat, asset, call.requestId, 'canvas', call.callId);
        else publish(call.exports.chat, 'export', asset, call.requestId);
      }
      if (peer.readyState === 1) peer.send(JSON.stringify({ ...ack, ...result }));
    } catch (error) {
      if (peer.readyState === 1) peer.send(JSON.stringify({ ...ack, error: error.message }));
    }
  }
  function receive(peer, msg) {
    switch (msg.type) {
      case 'target':
        return registerCanvasTarget(peer, msg);
      case 'canvas_receipt_result':
        return receiveCanvasReceipt(peer, msg);
      case 'canvas_export_chunk':
        return receiveExport(peer, msg);
      case 'canvas_result': {
        const call = peer.canvasCalls?.get(msg.operationKey);
        if (!call) return hintCanvasReceipt(peer, msg);
        if (matchesCanvasCall(call, msg)) call.finish(msg);
        return;
      }
      case 'request_revoked':
        return peer.revocations?.get(msg.revokeId)?.(true);
    }
  }

  function disconnect(peer) {
    clearReceiptLookup(peer);
    for (const call of peer.canvasCalls?.values() ?? []) {
      call.finish({ error:'Figma 连接中断，画布结果不确定，请先回读。' });
    }
    for (const finish of peer.revocations?.values() ?? []) finish(false);
  }

  return { route: canvasRouteFor, execute: executeCanvas, receive, disconnect, revoke, showImage };
}
