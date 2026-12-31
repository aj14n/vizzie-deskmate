import { READABLE_FIELDS, validNodeId } from './doubao-operation-contract.js';

export const createsOutput = op => ['create', 'clone', 'instance', 'image'].includes(op.op);
export const createsNode = op => createsOutput(op) || op.op === 'component_from_node';

// Resolve only read-only batches against the immutable send-time selection.
// A flat selection query keeps one result per layer, in selection order.
export function bindSelectionReads(operations, nodes, writes) {
  const query = operations.find(op => op.nodeId === 'selection');
  if (query) {
    if (operations.length !== 1 || query.op !== 'inspect' || query.children || !nodes.length ||
        nodes.some(node => !validNodeId(node.id))) {
      throw Error('selection 仅用于单项 inspect 读取非空选区本身。请用 figma_context 确认目标。');
    }
    return nodes.map(({id}) => ({op:'inspect', nodeId:id, fields:query.fields}));
  }
  if (writes) return [...operations];
  for (const op of operations) {
    if (op.nodeId !== 'selected') continue;
    if (nodes.length !== 1 || !validNodeId(nodes[0].id) ||
        !['inspect','find','text_ranges','main_component','export','export_image_fill'].includes(op.op)) {
      throw Error('需要唯一选中图层。请用 figma_context 确认目标。');
    }
    op.nodeId = nodes[0].id;
  }
  return operations;
}

const contextFields = ['name','x','y','width','height','characters','fontName','fontSize',
  'textAutoResize','fills','layoutMode','visible','locked','cornerRadius'];

function summary(node) {
  const { children, ...item } = node;
  if (item.characters?.length > 160) {
    item.characters = item.characters.slice(0,160);
    item.textTruncated = true;
  }
  if (children) {
    item.children = children.slice(0,14).map(summary);
    item.total = node.total ?? children.length;
    if (item.total > item.children.length) item.truncated = true;
  }
  return item;
}

export async function liveContext(target, read) {
  const ids = target.node ? [target.node.id] : target.nodes.length ? target.nodes.map(node => node.id) : ['page'];
  try {
    const result = await read(ids.slice(0,3).map(nodeId => ({op:'inspect',nodeId,children:true,fields:contextFields,preview:true})));
    if (result.pageId !== target.pageId || result.fileKey !== target.fileKey ||
        result.results.length !== Math.min(ids.length,3) ||
        result.results.some((node,i) => node.id !== (ids[i] === 'page' ? target.pageId : ids[i]))) {
      throw Error('未能核对发送时的目标。');
    }
    const live = result.results.map(summary);
    for (const [i,node] of live.entries()) {
      const sent = target.node ?? target.nodes[i];
      if (!sent) continue;
      for (const key of ['name','x','y','width','height']) {
        if (node[key] === sent[key]) delete node[key];
      }
    }
    const partial = ids.length > live.length || live.some(node =>
      node.truncated || node.textTruncated || node.children?.some(child => child.textTruncated));
    return { ...target, live, livePartial:partial };
  } catch (error) {
    return { ...target, livePartial:true, liveError:error.message };
  }
}

// The journal counts the exact operations dispatched. Only the MCP response
// separates the appended reads from the original write results.
export function appendReadback(operations) {
  const count = operations.length;
  // All protocol 6 executors read nodes by ID or @alias. Never give a
  // previously unresolved reference in the input a target.
  const reserved = new Set(operations.flatMap(op => ['@' + op.as, op.nodeId, op.parentId, op.deliverable]));
  let next = 0;
  const readbacks = [], gaps = [];
  for (let index = 0; index < count; index++) {
    const op = operations[index];
    if (!op.deliverable) continue;
    if (operations.length >= 100 || readbacks.length >= 24) {
      gaps.push({index,reason:'limit'});
      continue;
    }
    const properties = Object.keys(op.props ?? {});
    const fields = new Set(['name','x','y','width','height']);
    if (op.op === 'image' || op.op === 'replace_image_fill') fields.add('fills');
    if (op.op === 'text_edit') fields.add('characters');
    if (op.op === 'instance_properties') fields.add('componentProperties');
    for (const field of properties) {
      if (READABLE_FIELDS.includes(field)) fields.add(field);
      else gaps.push({index,field,reason:'unsupported'});
    }
    const expected = { ...op.props };
    if (op.width !== undefined) expected.width = op.width;
    if (op.height !== undefined) expected.height = op.height;
    if (op.op === 'instance_properties') {
      expected.componentProperties = Object.fromEntries(Object.entries(op.values ?? {}).map(([key, value]) => [key, {value}]));
    }
    let nodeId = op.nodeId;
    if (createsNode(op)) {
      let alias = op.as;
      if (alias === undefined) {
        do { alias = 'vdCheck' + next++; } while (reserved.has('@' + alias));
        operations[index] = { ...op, as:alias };
      }
      nodeId = '@' + alias;
    }
    const inspect = {op:'inspect',nodeId,fields:[...fields]};
    readbacks.push({index, fields:inspect.fields, expected, kind:op.op, assetId:op.assetId});
    operations.push(inspect);
  }
  return {count,readbacks,gaps};
}

// Native paints contain defaults and floating point values not present in the
// request. Compare only the requested structure, preserving the actual values.
function contains(actual, expected) {
  if (actual === expected) return true;
  if (typeof expected === 'number' && typeof actual === 'number') return Math.abs(actual - expected) < 0.0001;
  if (!expected || !actual || typeof expected !== 'object' || typeof actual !== 'object') return false;
  if (Array.isArray(expected) && (!Array.isArray(actual) || expected.length !== actual.length)) return false;
  return Object.keys(expected).every(key => contains(actual[key],expected[key]));
}

export function acceptReadback(result, plan) {
  if (!plan || !(plan.gaps.length || plan.readbacks.length)) return;
  const gaps = [...plan.gaps], verified = [];
  for (const [offset,{index,fields,expected,kind,assetId}] of plan.readbacks.entries()) {
    const node = result.results[plan.count + offset], written = result.results[index];
    if (!validNodeId(node?.id) || node.id !== written?.id) {
      gaps.push({index,reason:'unconfirmed'});
      continue;
    }
    // The host checks the actual image hash and output ancestry after all writes.
    if ((kind === 'image' || kind === 'replace_image_fill') && !result.placements?.some(item =>
      item.index === index && item.nodeId === node.id && item.assetId === assetId && item.outputId)) {
      gaps.push({index,field:'fills',reason:'mismatch'});
    }
    if (kind === 'text_edit') expected.characters = written.characters;
    for (const field of fields) {
      if (node[field] === undefined) gaps.push({index,field,reason:'unavailable'});
      else if (Object.hasOwn(expected,field) && !contains(node[field],expected[field])) {
        gaps.push({index,field,reason:'mismatch'});
      }
    }
    const item = summary(node);
    if (item.textTruncated) gaps.push({index,field:'characters',reason:'truncated'});
    verified.push(item);
  }
  result.verified = verified;
  if (gaps.length) {
    result.unverified = gaps;
    result.requiresReadback = true;
  }
}

export function toolResult(result, plan) {
  if (!result?.verified || !plan) return result;
  const results = result.results.slice(0,plan.count);
  // Only successful readbacks correspond one-to-one with the plan. Keep
  // intermediate values that differ, explicit reads, IDs and asset metadata.
  if (!result.requiresReadback) {
    for (const [offset,{index}] of plan.readbacks.entries()) {
      const verified = result.verified[offset];
      const item = {...results[index]};
      for (const key of Object.keys(item)) {
        if (key !== 'id' && item[key] === verified[key]) delete item[key];
      }
      results[index] = item;
    }
  }
  return {...result, results};
}
