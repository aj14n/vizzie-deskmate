export const AXIS_SIZING_FIELDS = ['primaryAxisSizingMode','counterAxisSizingMode'];
export const READABLE_FIELDS = [...AXIS_SIZING_FIELDS,'id','name','type','x','y','width','height','rotation','visible','locked','opacity','fills','strokes','strokeWeight','strokeAlign','cornerRadius','characters','fontName','fontSize','fontWeight','hasMissingFont','textAutoResize','textAlignHorizontal','textAlignVertical','lineHeight','letterSpacing','effects','clipsContent','layoutMode','layoutSizingHorizontal','layoutSizingVertical','itemSpacing','paddingTop','paddingRight','paddingBottom','paddingLeft','absoluteBoundingBox','absoluteRenderBounds','relativeTransform','absoluteTransform','componentPropertyDefinitions','componentProperties','overrides'];
export const EDITABLE_FIELDS = ['name','x','y','rotation','visible','locked','opacity','blendMode','fills','strokes','strokeWeight','strokeAlign','dashPattern','cornerRadius','topLeftRadius','topRightRadius','bottomLeftRadius','bottomRightRadius','effects','clipsContent','layoutMode','primaryAxisSizingMode','counterAxisSizingMode','primaryAxisAlignItems','counterAxisAlignItems','itemSpacing','counterAxisSpacing','paddingTop','paddingBottom','paddingLeft','paddingRight','layoutAlign','layoutGrow','layoutPositioning','layoutSizingHorizontal','layoutSizingVertical','layoutWrap','minWidth','maxWidth','minHeight','maxHeight','characters','fontName','fontSize','textAutoResize','textAlignHorizontal','textAlignVertical','letterSpacing','lineHeight','paragraphSpacing','textCase','textDecoration','constraints','isMask','maskType','description','arcData','vectorPaths','vectorNetwork'];
export const OPERATION_KINDS = ['inspect','find','fonts','text_ranges','text_edit','create','set','clone','component_from_node','instance','instance_properties','main_component','image','replace_image_fill','reparent','remove','export','export_image_fill'];
export const DELIVERABLE_OPERATIONS = ['create','set','clone','component_from_node','instance','instance_properties','image','replace_image_fill','reparent','text_edit'];
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_TEXT_LENGTH = 12000;
export const MAX_SELECTION = 100;
// Share a bounded text budget without dropping any selected IDs.
export const selectionTextLimit = count => Math.min(MAX_TEXT_LENGTH, Math.floor(48000 / Math.max(1, count)));
export const CANVAS_PROTOCOL = 6;
export const ACTIVE_TASK_STATES = ['connecting', 'running', 'waiting_permission', 'waiting_input', 'cancelling', 'finishing'];
const activeTaskStateSet = new Set(ACTIVE_TASK_STATES);
export const isActiveTaskState = state => activeTaskStateSet.has(state);

export function initialPermission(options, existing) {
  const offered = value => options?.some(option => option.value === value);
  // A missing mode on an old conversation must not increase its permissions.
  if (existing && offered(existing)) return existing;
  if (existing === 'ask_always') return '';
  if (!existing && offered('always_allow')) return 'always_allow';
  return ['ask_always', 'ask_risky'].find(offered) || '';
}
export const EXPORT_FORMATS = { PNG: ['image/png', '.png'], JPG: ['image/jpeg', '.jpg'], SVG: ['image/svg+xml', '.svg'], PDF: ['application/pdf', '.pdf'] };
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
export const EXPORT_CHUNK_BYTES = 384 * 1024;

export const validNodeId = id => typeof id === 'string' && id.length <= 160 && /^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(id);

// A live partial and an interrupted journal lookup carry the same evidence.
// Keep the actual completed prefix, never arbitrary inspector output or paths.
export function receiptEvidence(result, { fileKey, pageId }, state, operationCount) {
  if (result?.fileKey !== fileKey || result.pageId !== pageId || !Array.isArray(result.deliverables)) return;
  const { completedOperations: count, created } = result;
  if (!Number.isSafeInteger(count) || count < 0 || count > 100) return;
  if (state === 'partial') {
    // The failing operation itself may have created a node.
    if (!Number.isSafeInteger(operationCount) || count >= operationCount ||
        !Array.isArray(created) || created.length > count + 1 || !created.every(validNodeId) ||
        result.deliverables.length > count) return;
  } else if (state !== 'done' || !count || (operationCount !== undefined && count !== operationCount)) return;
  const deliverables = result.deliverables.slice(0, 100).flatMap(item =>
    item?.fileKey === fileKey && validNodeId(item.nodeId) && typeof item.name === 'string'
      ? [{ fileKey, nodeId: item.nodeId, name: item.name.slice(0, 300).replace(/[\x00-\x1f\x7f]/g, ' ') }] : []);
  return {
    fileKey, pageId, completedOperations: count, deliverables,
    ...(state === 'partial' ? { created } : result.requiresReadback && { requiresReadback:true }),
    ...receiptProofs(result, deliverables),
    ...receiptPlacements({ deliverables, placements: result.placements }, count),
  };
}

// A receipt can attest only to its own completed outputs. A linked child
// does not establish a different root's identity.
export function receiptProofs(result, deliverables) {
  const count = result?.completedOperations ?? result?.results?.length;
  if (!Array.isArray(result?.proofs) || !Number.isSafeInteger(count) || count < deliverables.length) return {};
  const outputs = new Set(deliverables.map(item => item.nodeId));
  const proofs = result.proofs.slice(0, 100).flatMap(item => {
    const { id, signature } = item ?? {};
    if (typeof signature !== 'string' || !/^v3:[0-9a-f]{1,8}$/.test(signature) || !outputs.delete(id)) return [];
    return [{ id, signature }];
  });
  return proofs.length ? { proofs } : {};
}

// Keep image references bound to a completed operation and its actual output.
// No inspector data, source paths or bytes are accepted during recovery.
export function receiptPlacements(result, count) {
  if (!Array.isArray(result?.placements)) return {};
  const outputs = new Set(result.deliverables.map(item => item?.nodeId));
  const placements = result.placements.slice(0, 100).flatMap(item => {
    if (!Number.isSafeInteger(item?.index) || item.index < 0 || item.index >= count ||
        !validNodeId(item.nodeId) || typeof item.assetId !== 'string' || !/^[a-f0-9]{64}$/.test(item.assetId)) return [];
    const {index, assetId, nodeId, outputId} = item;
    return [{index, assetId, nodeId, ...(validNodeId(outputId) && outputs.has(outputId) && {outputId})}];
  });
  return placements.length ? { placements } : {};
}

const editable = new Set(EDITABLE_FIELDS);
const readable = new Set(READABLE_FIELDS);
const deliverableOperations = new Set(DELIVERABLE_OPERATIONS);

function safeValue(value,depth=0) {
  if(depth>12)throw Error('属性嵌套过深。');
  if(value&&typeof value==='object')for(const key of Object.keys(value)){if(['__proto__','prototype','constructor'].includes(key))throw Error('不允许的属性键。');safeValue(value[key],depth+1);}
}

// ACP permission events arrive before the server validates or expands shortcuts.
// Treat a malformed input conservatively. An empty set is a read of the target.
export function modifiesCanvas(op) {
  if (!op || typeof op.op !== 'string') return true;
  if (op.op === 'set') return op.width !== undefined || op.height !== undefined ||
    op.fill !== undefined || op.name !== undefined || Object.keys(op.props ?? {}).length > 0;
  return op.op === 'remove' || deliverableOperations.has(op.op);
}

// Copies and instances read their source. Only their destination is changed.
export function writeTargets(operations) {
  return operations.flatMap(op => {
    if (!modifiesCanvas(op)) return [];
    const ids = ['clone','instance'].includes(op.op) ? [op.parentId] : [op.nodeId,op.parentId];
    return ids.filter(id => typeof id === 'string' && id !== 'page' && !id.startsWith('@'))
      .map(id => ({id, ...(op.targetName && {targetName:op.targetName})}));
  });
}

const unit = n => Number.isFinite(n) && n >= 0 && n <= 1;
function validatePaint(paint) {
  if (!paint || typeof paint.type !== 'string') throw Error('请提供有效的填充或描边。');
  if (!paint.type.startsWith('GRADIENT_')) return;
  const { gradientStops, gradientTransform } = paint;
  if (!['LINEAR','RADIAL','ANGULAR','DIAMOND'].includes(paint.type.slice(9)) ||
      paint.gradientHandlePositions !== undefined ||
      !Array.isArray(gradientTransform) || gradientTransform.length !== 2 ||
      !gradientTransform.every(row => Array.isArray(row) && row.length === 3 && row.every(Number.isFinite)) ||
      !Array.isArray(gradientStops) || gradientStops.length < 2 ||
      !gradientStops.every(({position, color} = {}) => unit(position) && color && [color.r,color.g,color.b,color.a].every(unit))) {
    throw Error('渐变需要 2 × 3 的 gradientTransform 和至少两个含 position、RGBA color 的 gradientStops。');
  }
}

function normalizeOperation(input) {
  if (!input || typeof input.op !== 'string') throw Error('画布操作无效。');
  if (input.props !== undefined && (!input.props || typeof input.props !== 'object' || Array.isArray(input.props))) {
    throw Error('props 必须是对象。');
  }
  const op = { ...input };
  const props = { ...op.props };
  for (const key of ['width','height']) {
    if (props[key] !== undefined) {
      if (op[key] !== undefined) throw Error('尺寸冲突，请仅在操作顶层指定宽高。');
      op[key] = props[key];
      delete props[key];
    }
    if (op[key] !== undefined && (!['create','image','set'].includes(op.op) ||
        !Number.isFinite(op[key]) || op[key] <= 0 || op[key] > 100000)) {
      throw Error('宽高须为大于 0 且不超过 100000 的数值，用于 create、image 或 set。');
    }
  }
  if (op.name !== undefined && op.op !== 'find') {
    if (!['create','set','clone','image','instance'].includes(op.op) || typeof op.name !== 'string' ||
        (props.name !== undefined && props.name !== op.name)) throw Error('名称冲突或不支持修改名称。');
    props.name = op.name;
    delete op.name;
  }
  if (op.fill !== undefined) {
    if (!['create','set'].includes(op.op) || typeof op.fill !== 'string' ||
        !/^#[0-9a-fA-F]{6}$/.test(op.fill) || props.fills !== undefined) {
      throw Error('纯色请使用 #RRGGBB，不可与 props.fills 并用。');
    }
    const [r,g,b] = op.fill.slice(1).match(/../g).map(hex => parseInt(hex,16)/255);
    props.fills = [{type:'SOLID',color:{r,g,b}}];
    delete op.fill;
  }
  for (const paints of [props.fills,props.strokes]) {
    if (paints === undefined) continue;
    if (!Array.isArray(paints)) throw Error('填充和描边须为数组。');
    for (const paint of paints) validatePaint(paint);
  }
  if (op.op !== 'check_delivery' && !OPERATION_KINDS.includes(op.op)) throw Error('不支持的画布操作 ' + op.op);
  const keys = Object.keys(props);
  for (const key of keys) {
    if (!editable.has(key)) throw Error('不支持修改属性 ' + key + (key === 'character' ? '，文字内容请用 characters。' : ''));
  }
  if (keys.length) op.props = props;
  else delete op.props;
  if (op.op === 'inspect' && op.fields !== undefined &&
      (!Array.isArray(op.fields) || op.fields.length > readable.size || op.fields.some(f => !readable.has(f)))) {
    throw Error('读取字段不在允许范围。可用字段：' + [...readable].join(', '));
  }
  if (op.offset !== undefined && (!Number.isSafeInteger(op.offset) || op.offset < 0 ||
      !(op.op === 'find' || op.op === 'inspect' && op.children === true))) {
    throw Error('offset 只能用于 find 或 inspect children，且须为非负整数。');
  }
  if (op.deliverable !== undefined) {
    const ancestor = (op.op === 'text_edit' || op.op === 'replace_image_fill') && typeof op.deliverable === 'string' && op.deliverable.length > 0 && op.deliverable.length <= 300;
    if (typeof op.deliverable !== 'boolean' && !ancestor) throw Error('交付节点标记无效。');
    if (op.deliverable && !deliverableOperations.has(op.op)) throw Error('只有成功写入的节点可以标记为交付物。');
  }
  return op;
}

// Validate the entire batch before the bridge reserves any writes, and again at the host.
// A misspelled field in a later operation must not leave earlier creations behind.
export function validateOperations(operations) {
  if(!Array.isArray(operations)||operations.length<1||operations.length>100)throw Error('每次调用需要 1–100 项操作。');
  safeValue(operations);
  return Array.from(operations, normalizeOperation);
}

export function proofVersion(signature) {
  return signature.startsWith('v3:') ? 3 : signature.startsWith('v2:') ? 2 : 1;
}

// Both the send-time shortcut and the artwork proof use the same writable
// properties. Do not enumerate the host node or include absolute geometry.
export function editableState(node, includePosition = true) {
  const state = {id:node.id, type:node.type, width:node.width, height:node.height};
  function read(key) {
    // A host may expose an inapplicable getter. Never discard the whole proof.
    try { return node[key]; } catch { return undefined; }
  }
  for (const key of EDITABLE_FIELDS) {
    if (!includePosition && (key === 'x' || key === 'y')) continue;
    if (!(key in node)) continue;
    const value = read(key);
    if (key === 'strokeWeight' && typeof value === 'symbol') {
      state[key] = ['strokeTopWeight','strokeRightWeight','strokeBottomWeight','strokeLeftWeight'].map(read);
    } else if (value !== undefined && typeof value !== 'function') {
      state[key] = value;
    }
  }
  if (node.type === 'INSTANCE') state.componentProperties = read('componentProperties');
  return state;
}

// This comparison stays in the plugin. A selection preview is not evidence
// that the layer was unchanged while the user waited for the first tool call.
export function solidShapeState(node) {
  if (!node || node.removed || !['RECTANGLE','ELLIPSE','POLYGON','STAR'].includes(node.type) ||
      node.parent?.type !== 'PAGE' || node.locked || node.visible === false ||
      !Array.isArray(node.fills) || node.fills.length !== 1 || node.fills[0].type !== 'SOLID') return;
  return JSON.stringify(editableState(node));
}
