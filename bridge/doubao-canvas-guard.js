import { validNodeId, modifiesCanvas, proofVersion, writeTargets } from './doubao-operation-contract.js';

export const samePage = (result, binding) => result && result.fileKey === binding.fileKey && result.pageId === binding.pageId;
const key = ({ fileKey, pageId }, nodeId) => JSON.stringify([fileKey, pageId, nodeId]);

// Reading another file cannot transfer write consent. Use the last actual
// write, or its legacy proof if the original event is no longer present.
export function writeScope(chat, fileKey) {
  const previous = chat.events.findLast(e => e.kind === 'canvas_started' && e.data.writes)?.data.binding
    ?? chat.delivery ?? Object.values(chat.canvasProofs ?? {}).at(-1);
  importCanvasProofs(chat);
  return { file: previous && previous.fileKey !== fileKey ? 'ask' : 'allowed', decisions: new Map(), created: new Set() };
}

// Keep only evidence of actual nodes. An unlinked checklist entry never grants
// permission to create, replace or claim ownership of a layer.
function importCanvasProofs(chat) {
  if (!chat.delivery && !chat.savedDeliveries) return;
  const records = [...Object.values(chat.savedDeliveries ?? {}), chat.delivery]
    .filter(Boolean).sort((a, b) => (a.startSeq ?? 0) - (b.startSeq ?? 0));
  for (const { fileKey, pageId, items } of records) {
    if (!fileKey || !pageId || !Array.isArray(items)) continue;
    for (const item of items) {
      const { nodeId, name, type, signature, mainComponentId } = item ?? {};
      if (!validNodeId(nodeId) || typeof signature !== 'string' || !signature) continue;
      const proof = { fileKey, pageId, nodeId, name, type, signature, mainComponentId };
      (chat.canvasProofs ??= {})[key(proof, nodeId)] = proof;
    }
  }
  delete chat.delivery;
  delete chat.savedDeliveries;
}

export function rememberCanvasProofs(chat, binding, proofs, liveDeliverables) {
  if (!Array.isArray(proofs)) return;
  importCanvasProofs(chat);
  const { fileKey, pageId } = binding;
  for (const { id: nodeId, name, type, signature, mainComponentId } of proofs) {
    if (!validNodeId(nodeId) || !signature || typeof signature !== 'string') continue;
    const proof = { fileKey, pageId, nodeId, name, type, signature, mainComponentId };
    const id = key(binding, nodeId), prior = chat.canvasProofs?.[id];
    if (prior && name === undefined && type === undefined) {
      // A live prefix can advance an existing proof. A late lookup cannot
      // establish ordering or replace metadata with a compact receipt.
      const output = liveDeliverables?.find(item => item.nodeId === nodeId);
      if (output) {
        prior.signature = signature;
        if (prior.name !== undefined) prior.name = output.name;
      }
      continue;
    }
    (chat.canvasProofs ??= {})[id] = proof;
  }
}

function changed(item, proof) {
  if (proof?.id !== item.nodeId) throw Error('回读结果与节点不匹配。');
  if (proof.missing) throw Error('原图层' + (item.name ? '「' + item.name + '」' : '') + '已找不到，未替换或重建。');
  const valid = value => typeof value === 'string' && value.trim();
  if (!valid(proof.signature) || (proof.guardSignature !== undefined && !valid(proof.guardSignature))) {
    throw Error('未收到有效的图层核验信息，请检查插件版本。');
  }
  if (item.name === undefined && item.type === undefined && item.signature?.startsWith('v3:')) {
    // v3 signs both the layer type and name. A copy still needs a real live name.
    if (!valid(proof.name) || !valid(proof.type)) throw Error('未收到有效的图层核验信息，请检查插件版本。');
    return proof.signature !== item.signature;
  }
  return proof.type !== item.type || proof.name !== item.name || proof.signature !== item.signature ||
    (item.mainComponentId && item.mainComponentId !== proof.mainComponentId);
}

// Check only the affected artwork and its owners, never the entire document.
export async function checkOriginals(chat, binding, operations, { read, active, recheck = new Set() }) {
  const proofFor = nodeId => chat.canvasProofs?.[key(binding, nodeId)];
  const targets = new Set(writeTargets(operations).map(target => target.id));
  for (const op of operations) {
    if (typeof op.deliverable === 'string') targets.add(op.deliverable);
  }

  const next = [...targets].filter(id => id !== binding.pageId && id !== 'page' && !id.startsWith('@') && !proofFor(id));
  // A direct edit needs just its own proof. Multiple copies and approval
  // names follow the original artwork order, including recovered edits.
  const saved = next.length || targets.size > 1 || recheck.size
    ? Object.values(chat.canvasProofs ?? {}).filter(item => samePage(item, binding))
    : [...targets].map(proofFor).filter(Boolean);
  let ownerChecks;
  while (saved.length && next.length) {
    const ids = next.splice(0, 100);
    const reads = ids.map(nodeId => ({ op: 'inspect', nodeId, fields: ['id'], ancestors: true }));
    // Ask for fresh proofs of matching ancestors in the same trip. Old
    // panels ignore this hint and still get the normal check_delivery batch.
    if (targets.size === 1 && !recheck.size && saved.length <= 50 &&
        saved.every(item => item.signature && proofVersion(item.signature) === 3)) {
      reads[0].checkOwners = saved.map(item => item.nodeId);
    }
    const result = await read(reads);
    active();
    if (!samePage(result, binding) || result.results?.length !== ids.length) throw Error('无法确认图层所在的作品。');
    for (const [i, node] of result.results.entries()) {
      if (node.id !== ids[i]) throw Error('图层已变化，未修改。');
      if (!Array.isArray(node.ancestorIds)) throw Error('无法确认图层所在的作品。');
      for (const id of node.ancestorIds) if (proofFor(id)) targets.add(id);
    }
    if (reads[0].checkOwners) ownerChecks = result.results[0].ownerChecks;
  }

  const checks = saved.filter(item => targets.has(item.nodeId) || recheck.has(item.nodeId));
  // Lock an untracked partial target without treating it as a prior delivery.
  for (const nodeId of recheck) {
    if (!validNodeId(nodeId)) throw Error('无法核对上次修改的图层。');
    if (!checks.some(item => item.nodeId === nodeId)) checks.push(proofFor(nodeId) ?? {nodeId});
  }
  const changes = [], originals = [];
  for (let i = 0; i < checks.length; i += 50) {
    const batch = checks.slice(i, i + 50);
    let proofs = ownerChecks;
    if (!Array.isArray(proofs) || proofs.length !== batch.length ||
        batch.some((item, index) => proofs[index]?.id !== item.nodeId)) {
      const result = await read(batch.map(({ nodeId, signature }) => {
        const version = signature ? proofVersion(signature) : 2;
        return {op:'check_delivery',nodeId,...(version > 1 && {version})};
      }));
      active();
      if (!samePage(result, binding) || result.results?.length !== batch.length) throw Error('无法核对原页面的回读结果。');
      proofs = result.results;
    }
    batch.forEach((item, index) => {
      const current = proofs[index];
      const differs = changed(item, current);
      // A legacy comparison must not weaken this turn's approval or write guard.
      const signature = current.guardSignature ?? current.signature;
      if (differs && item.signature) changes.push({ ...item, current:{...current,signature} });
      originals.push({ id:item.nodeId, signature });
    });
  }
  return { changes, originals };
}

// The model chooses the user's intended action. Never infer it from a word list
// or let a flag that is absent from the approved input override a changed draft.
export function checkWriteIntent(operations, prompt) {
  for (const op of operations) {
    const { targetName, overwrite } = op;
    if (targetName !== undefined && (typeof targetName !== 'string' || !targetName.trim() || !prompt.includes(targetName)))
      throw Error('未能核对本次消息中指定的原稿，未修改。请查看发送时的目标。');
    // A fragment can omit the negation or another instruction about the same layer.
    if (overwrite !== undefined && (typeof overwrite !== 'string' || !overwrite.trim() || overwrite.trim() !== prompt.trim()))
      throw Error('覆盖手改原稿需要本次完整原话，未修改。用户要求保留原稿时请省略 overwrite。');
  }
}

// Editing children on a new clone requires their real post-clone IDs. Never
// guess them, copy data between documents or replay the original mutation.
export function protectOriginals(changes, operations) {
  const edits = operations.filter(modifiesCanvas);
  if (!changes.length || edits.every(op => op.overwrite)) return { ask:[] };
  // A shared component in the same batch cannot turn approval for that
  // component into permission to overwrite an independently copyable work.
  const independent = changes.filter(({ current }) => current.canCopy);
  if (!independent.length) return { ask:changes };
  const copies = independent.map(({ nodeId, current, copyId }) => {
    if (copyId) throw Error('已保留原稿，请读取已有副本 ' + copyId + ' 的实际图层后继续，不要重建或修改原图层。');
    const { name } = current;
    const source = edits.find(op => op.nodeId === nodeId || op.targetName === name);
    return { op:'clone', nodeId, props:{ name:name.slice(0,292) + ' 副本' },
      ...(source?.targetName && { targetName:source.targetName }), deliverable:true };
  });
  // A single root edit needs no descendant ID remapping. Keep it in the same
  // native undo step. Complex edits must inspect the new subtree first.
  const direct = edits.length === 1 && operations.length === 1 && copies.length === 1 &&
    edits[0].nodeId === copies[0].nodeId && edits[0].op === 'set';
  if (direct) {
    // Both readbacks see the final name, even when the edit renames the copy.
    copies[0].props.name = edits[0].props?.name ?? copies[0].props.name;
    copies[0].as = 'preserved';
    copies.push({ ...edits[0], nodeId:'@preserved', deliverable:true });
  }
  return { ask:[], operations:copies, sources:independent.map(item => item.nodeId),
    targets:writeTargets(edits), pending:!direct };
}

export function recordCopies(chat, binding, copy, result) {
  if (!copy?.sources) return;
  const ids = [];
  for (const [index, nodeId] of copy.sources.entries()) {
    const copyId = result.results?.[index]?.id ?? result.created?.[index] ?? result.deliverables?.[index]?.nodeId;
    if (!validNodeId(copyId)) continue;
    const source = chat.canvasProofs[key(binding, nodeId)];
    if (source) source.copyId = copyId;
    ids.push(copyId);
  }
  result.protectedCopies = ids;
  if (copy.pending) {
    result.requiresReadback = true;
    result.pendingEdits = '已保留手改并复制现稿，原修改尚未执行。请读取副本的实际子图层 ID，只在副本上继续。';
  }
}

// A follow-up may refer to the last *single verified output* on this page.
// Reuse receipts, including across a connector restart. Never search by name
// or silently fall back to an older output after a failed or ambiguous batch.
export function lastVerifiedOutput(chat, binding) {
  let requestId, last;
  for (const receipt of Object.values(chat.toolReceipts ?? {}).reverse()) {
    if (!receipt.write) continue;
    requestId ??= receipt.requestId;
    if (receipt.requestId !== requestId) break;
    const { result } = receipt;
    if (requestId === binding.requestId || receipt.state !== 'done' || receipt.stopped || receipt.reconciled ||
        !result || result.requiresReadback || !samePage(result,binding) || result.deliverables?.length !== 1) return;
    const [{nodeId}] = result.deliverables;
    const actual = result.verified?.find(item => item.id === nodeId);
    if (!actual || (last && last.id !== nodeId)) return;
    last ??= actual;
  }
  return last;
}

export function bindShapeTarget(chat, binding, operations) {
  const short = operations.find(op => op.nodeId === 'last' || op.nodeId === 'selected');
  if (!short) return;
  const reject = () => { throw Error('无法核对唯一的纯色图层，未修改。请用 figma_context 查看本轮目标。'); };
  const selected = short.nodeId === 'selected';
  const {fills, ...rest} = short.props ?? {};
  if (operations.length !== 1 || short.op !== 'set' ||
      Object.keys(rest).some(key => key !== 'name')) reject();
  // Only the pinned selection has a full send-time shape snapshot. Keep
  // the unselected "last" shortcut limited to its original color edit.
  const resize = short.width !== undefined || short.height !== undefined;
  if (fills !== undefined && (fills.length !== 1 || fills[0].type !== 'SOLID')) reject();
  if (!selected && (resize || !fills)) reject();
  const last = !selected && binding.nodes.length === 0 && lastVerifiedOutput(chat, binding);
  const nodeId = selected ? binding.nodes.length === 1 && binding.nodes[0].id : last?.id;
  if (!validNodeId(nodeId)) reject();
  const proof = chat.canvasProofs?.[key(binding, nodeId)];
  if (!selected && !proof) reject();
  short.nodeId = nodeId;
  return { nodeId, selected, signature:proof?.signature, ...(last && {x:last.x,y:last.y}) };
}
