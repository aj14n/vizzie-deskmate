export const AXIS_SIZING_FIELDS = ['primaryAxisSizingMode','counterAxisSizingMode'];
export const READABLE_FIELDS = [...AXIS_SIZING_FIELDS,'id','name','type','x','y','width','height','rotation','visible','locked','opacity','fills','strokes','strokeWeight','strokeAlign','cornerRadius','characters','fontName','fontSize','fontWeight','hasMissingFont','textAutoResize','textAlignHorizontal','textAlignVertical','lineHeight','letterSpacing','effects','clipsContent','layoutMode','layoutSizingHorizontal','layoutSizingVertical','itemSpacing','paddingTop','paddingRight','paddingBottom','paddingLeft','absoluteBoundingBox','absoluteRenderBounds','relativeTransform','absoluteTransform','componentPropertyDefinitions','componentProperties','overrides'];
export const EDITABLE_FIELDS = ['name','x','y','rotation','visible','locked','opacity','blendMode','fills','strokes','strokeWeight','strokeAlign','dashPattern','cornerRadius','topLeftRadius','topRightRadius','bottomLeftRadius','bottomRightRadius','effects','clipsContent','layoutMode','primaryAxisSizingMode','counterAxisSizingMode','primaryAxisAlignItems','counterAxisAlignItems','itemSpacing','counterAxisSpacing','paddingTop','paddingBottom','paddingLeft','paddingRight','layoutAlign','layoutGrow','layoutPositioning','layoutSizingHorizontal','layoutSizingVertical','layoutWrap','minWidth','maxWidth','minHeight','maxHeight','characters','fontName','fontSize','textAutoResize','textAlignHorizontal','textAlignVertical','letterSpacing','lineHeight','paragraphSpacing','textCase','textDecoration','constraints','isMask','maskType','description','arcData','vectorPaths','vectorNetwork'];
export const OPERATION_KINDS = ['inspect','find','fonts','text_ranges','text_edit','create','set','clone','component_from_node','instance','instance_properties','main_component','image','replace_image_fill','reparent','remove','export','export_image_fill'];
export const DELIVERABLE_OPERATIONS = ['create','set','clone','component_from_node','instance','instance_properties','image','replace_image_fill','reparent','text_edit'];
export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const MAX_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_TEXT_LENGTH = 12000;
export const CANVAS_PROTOCOL = 6;
export const ACTIVE_TASK_STATES = ['connecting', 'running', 'waiting_permission', 'waiting_input', 'cancelling', 'finishing'];
const activeTaskStateSet = new Set(ACTIVE_TASK_STATES);
export const isActiveTaskState = state => activeTaskStateSet.has(state);
export const EXPORT_FORMATS = { PNG: ['image/png', '.png'], JPG: ['image/jpeg', '.jpg'], SVG: ['image/svg+xml', '.svg'], PDF: ['application/pdf', '.pdf'] };
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;
export const EXPORT_CHUNK_BYTES = 384 * 1024;

export const validNodeId = id => typeof id === 'string' && id.length <= 160 && /^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(id);

// Both ends of receipt recovery expose only references on the requested file.
export function receiptDeliverables(items, fileKey) {
  return items.slice(0, 100).flatMap(item =>
    item?.fileKey === fileKey && validNodeId(item.nodeId) && typeof item.name === 'string'
      ? [{ fileKey, nodeId: item.nodeId, name: item.name.slice(0, 300).replace(/[\x00-\x1f\x7f]/g, ' ') }] : []);
}

const editable = new Set(EDITABLE_FIELDS);
const readable = new Set(READABLE_FIELDS);
const deliverableOperations = new Set(DELIVERABLE_OPERATIONS);

function safeValue(value,depth=0) {
  if(depth>12)throw Error('属性嵌套过深。');
  if(value&&typeof value==='object')for(const key of Object.keys(value)){if(['__proto__','prototype','constructor'].includes(key))throw Error('不允许的属性键。');safeValue(value[key],depth+1);}
}

// Validate the entire batch before the bridge reserves any writes, and again at the host.
export function validateOperations(operations) {
  if(!Array.isArray(operations)||operations.length<1||operations.length>100)throw Error('每次调用需要 1–100 项操作。');
  safeValue(operations);
  // A misspelled field in a later operation must not leave earlier creations behind.
  for (const op of operations) {
    if (!op || typeof op.op !== 'string') throw Error('画布操作无效。');
    if (op.op !== 'check_delivery' && !OPERATION_KINDS.includes(op.op)) throw Error('不支持的画布操作 ' + op.op);
    if (op.props !== undefined) {
      if (!op.props || typeof op.props !== 'object' || Array.isArray(op.props)) throw Error('props 必须是对象。');
      for (const key of Object.keys(op.props)) {
        if (!editable.has(key)) throw Error('不支持修改属性 ' + key + (key === 'character' ? '，文字内容请用 characters。' : ''));
      }
    }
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
  }
}
