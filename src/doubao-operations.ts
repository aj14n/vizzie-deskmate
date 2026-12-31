import { MAX_EXPORT_BYTES, MAX_TEXT_LENGTH, editableState, proofVersion, solidShapeState, validateOperations, writeTargets } from '../bridge/doubao-operation-contract.js';
import { exportSettings, type SaveExport } from './doubao-export.js';
type Binding = { fileKey: string; pageId: string; requestId: string; chatId: string; nodes: {id:string}[] };
export type CanvasTarget = { page: PageNode; nodes: ReadonlyMap<string,SceneNode>; shape?: string };
type Operation = {op:string;[key:string]:any};
type Guard = {
  created?: string[];
  color?: {nodeId:string;selected:boolean;signature?:string;x?:number;y?:number};
  center?: {x:number;y:number};
  copyTargets?: {id:string;targetName?:string}[];
  originals?: { id: string; signature: string }[];
};
type NativeText = TextNode | TextPathNode;
const textLayoutProps = new Set([
  'characters', 'fontSize', 'lineHeight', 'letterSpacing', 'paragraphSpacing',
  'textCase', 'textDecoration', 'textAutoResize', 'layoutSizingHorizontal', 'layoutSizingVertical',
]);
const rangeFields = [
  'fontName', 'fontWeight', 'fontSize', 'lineHeight', 'letterSpacing', 'fills',
  'hyperlink', 'textDecoration', 'textStyleId', 'fillStyleId',
] as const;
const maxTextSegments = 200;

function isText(node: BaseNode): node is NativeText {
  return node.type === 'TEXT' || node.type === 'TEXT_PATH';
}

function canCopyArtwork(node: SceneNode) {
  return node.parent?.type === 'PAGE' && node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET' && !node.locked;
}

// Only automatic protection chooses a position. Use the live page just before
// cloning, including copies placed earlier in this batch and rotated bounds.
function copyPosition(page: PageNode, source: SceneNode) {
  if (!canCopyArtwork(source)) throw Error('无法安全复制当前原稿，请重新查看现稿。');
  const gap = 40;
  const box = source.absoluteBoundingBox ?? source;
  let left = box.x + box.width + gap;
  const row = page.children.map(node => node.absoluteBoundingBox ?? node)
    .filter(rect => rect.y < box.y + box.height && rect.y + rect.height > box.y)
    .sort((a,b) => a.x - b.x);
  for (const rect of row) {
    if (rect.x >= left + box.width + gap) break;
    left = Math.max(left, rect.x + rect.width + gap);
  }
  const x = source.x + left - box.x;
  if (!Number.isFinite(x) || !Number.isFinite(source.y)) throw Error('无法确认原稿的位置，未修改。');
  return { x, y:source.y };
}

function splitsSurrogate(text: string, offset: number) {
  const previous = text.charCodeAt(offset - 1);
  const next = text.charCodeAt(offset);
  return previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
}

function boundedEnd(text: string, start: number) {
  const end = Math.min(text.length, start + MAX_TEXT_LENGTH);
  return splitsSurrogate(text, end) ? end - 1 : end;
}

function validRange(text: string, start: number, end: number) {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
    start < 0 || start > end || end > text.length ||
    splitsSurrogate(text, start) || splitsSurrogate(text, end)) {
    throw Error('文字区间无效。请使用不分割字符的 UTF-16 起止位置。');
  }
}

function changesLayout(op: Operation) {
  return (op.op === 'set' && (op.width !== undefined || op.height !== undefined)) ||
    Object.keys(op.props ?? {}).some(key => textLayoutProps.has(key));
}

function textRanges(node: NativeText, op: Operation) {
  const text = node.characters;
  const start = op.start === undefined ? 0 : op.start;
  const end = op.end === undefined ? boundedEnd(text, start) : op.end;
  validRange(text, start, end);
  if (end - start > MAX_TEXT_LENGTH) throw Error('每次最多读取 12000 个 UTF-16 文字单位。');
  const segments = start === end ? [] : node.getStyledTextSegments([...rangeFields], start, end).slice(0, maxTextSegments + 1);
  if (segments.length > maxTextSegments && !splitsSurrogate(text, segments[maxTextSegments - 1].end)) segments.pop();
  const lastEnd = segments[segments.length - 1]?.end ?? end;
  return {
    nodeId:node.id, start, end:lastEnd, length:text.length,
    characters:text.slice(start, lastEnd), segments, hasMissingFont:node.hasMissingFont,
    ...(text.length === 0 && typeof node.fontName !== 'symbol' ? { fontName:node.fontName, fontWeight:node.fontWeight } : {}),
  };
}

export async function withTimeout<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    const timeout = new Promise<never>((_,reject) => { timer = setTimeout(() => reject(Error(message)), Math.max(1,ms)); });
    return await Promise.race([operation,timeout]);
  } finally { clearTimeout(timer!); }
}

/** Structured host operations only. No eval, Function, source strings or native objects cross this boundary. */
export async function executeOperations(host:PluginAPI,binding:Binding,operations:Operation[],isRevoked:()=>boolean,limits:{waitMs?:number;totalMs?:number;expiresAt?:number;target?:CanvasTarget;guard?:Guard;beforeWrite?:()=>void}={},saveExport?:SaveExport) {
  operations = validateOperations(operations);
  const deadline=Math.min(Date.now()+(limits.totalMs??45000),limits.expiresAt??Infinity);
  const page = limits.target?.page ?? host.currentPage;
  const check=()=>{
    if(isRevoked())throw Error('本轮请求已撤销，剩余操作未执行。');
    if(Date.now()>=deadline)throw Error('本批画布操作超时，剩余操作未执行。');
    if(host.fileKey!==binding.fileKey || page.removed || page.id!==binding.pageId ||
      (!limits.target && host.currentPage.id!==binding.pageId))throw Error('文件或页面已改变，剩余操作未执行。');
  };
  type Proof = {name:string; signature:string};
  const originals = new Map<SceneNode, Proof | undefined>();
  // Start with the original selection. Aliases and other lookups stay local
  // to this batch. Always read live properties and check current ancestry.
  const nodes = new Map<string, BaseNode>(limits.target?.nodes);
  nodes.set('page',page);
  const selected = (binding.nodes ?? []).map(node => node.id);
  const allowed = new Set([...selected, ...limits.guard?.created ?? []]);
  const targets = limits.guard?.copyTargets ?? writeTargets(operations);
  const targetIds = new Set(targets.map(({id}) => id));
  const scoped = selected.length && limits.guard ? targets.filter(({id}) => !allowed.has(id)) : [];
  const color = limits.guard?.color;
  const parents = new Map<string,string>();
  function checkTarget(node: BaseNode, affected?: Set<string>, scope?: { targetName?: string }) {
    if (node.removed) throw Error('原图层已删除，未修改。');
    // Resolve the selection on the same live path that we pin for writes.
    // Even after a match, a move within the page must still be detected.
    while (node.type !== 'PAGE') {
      const parent = node.parent;
      if (!parent) break;
      if (scope && (allowed.has(node.id) || scope.targetName === node.name)) scope = undefined;
      affected?.add(node.id);
      const parentId = parents.get(node.id);
      if (parentId && parentId !== parent.id) throw Error('图层归属已改变，可能超出发送时的选区。请重新查看现稿。');
      parents.set(node.id,parent.id);
      node = parent;
    }
    if (node.id !== page.id) throw Error('节点不属于本轮目标页面。');
    if (scope) throw Error('修改对象超出发送时的选区，未执行。请查看本轮目标：' + selected.join('、'));
  }
  function checkScope(current?: BaseNode) {
    for (const target of scoped) {
      if (!current || target.id === current.id) checkTarget(nodes.get(target.id)!, undefined, target);
    }
  }
  let mutated = false;
  // Only synchronous mutations belong inside this boundary. Check again after
  // every host wait and seal our own changes before yielding to the editor.
  function write<T>(target: BaseNode, apply: () => T, other?: BaseNode): T {
    check();
    const affected = new Set<string>();
    checkTarget(target,affected);
    if (other) checkTarget(other,affected);
    if (mutated) {
      checkScope(target);
      if (other) checkScope(other);
    } else {
      checkScope();
      if (color) {
        const node = nodes.get(color.nodeId) as SceneNode;
        const shape = solidShapeState(node);
        if (!shape || (color.selected ? shape !== limits.target?.shape : node.x !== color.x || node.y !== color.y)) {
          throw Error('图层已变化或不适合快捷修改，请重新读取现稿。');
        }
      }
      if (limits.guard?.center && page.children.length) throw Error('页面已有设计，请先查看现稿并指定空白位置。');
    }
    for (const [node, proof] of originals) {
      if (mutated && !affected.has(node.id)) continue;
      checkTarget(node);
      const expected = proof?.signature;
      if (!expected || signature(node, proofVersion(expected)) !== expected) {
        throw Error('核对后现稿再次变化，未写入。请重新查看现稿。');
      }
    }
    // A native setter can change a node and then throw.
    if (!mutated) limits.beforeWrite?.();
    mutated = true;
    const value = apply();
    for (const node of originals.keys()) {
      if (node.removed) originals.delete(node);
      else if (affected.has(node.id)) capture(node);
    }
    return value;
  }
  async function wait<T>(operation:Promise<T>, label:string, waitMs=10000) {
    check();
    const ms = Math.min(limits.waitMs ?? waitMs, deadline - Date.now());
    const result = await withTimeout(operation, ms, label + '超时，请检查 Figma 状态后先回读已有结果。');
    check();
    return result;
  }
  const loaded = new Set<string>();
  async function fontReady(font: FontName) {
    if (![font?.family,font?.style].every(part => typeof part === 'string' && part.trim() && part.length <= 300)) {
      throw Error('请指定完整的字体族 family 和字重 style。');
    }
    check();
    const key = JSON.stringify(font);
    if (loaded.has(key)) return;
    const label = font.family + ' / ' + font.style;
    await wait(host.loadFontAsync(font).catch(() => { throw Error('字体不可用（' + label + '）。'); }),
      '字体加载（' + label + '）');
    loaded.add(key);
  }
  async function loadTextFonts(node: NativeText) {
    const font = node.fontName;
    const fonts = typeof font === 'symbol'
      ? node.getRangeAllFontNames(0, node.characters.length)
      : [font];
    for (const current of fonts) await fontReady(current);
    if (node.hasMissingFont) {
      const labels = fonts.map(current => current.family + ' / ' + current.style).join('、');
      throw Error('文本节点仍报告字体缺失（' + labels + '）。');
    }
  }
  check();
  if (page.id !== host.currentPage.id) await wait(page.loadAsync(), '读取发送时的页面');
  const created:string[]=[];
  const deliverables = new Map<string, {node:SceneNode; name:string; proof?:Proof}>();
  const placed: { index:number; node:SceneNode; assetId:string; fillIndex:number; hash:string }[] = [];
  function inScope(node:BaseNode){let p:BaseNode|null=node;while(p&&p.type!=='PAGE')p=p.parent;if(p?.id!==binding.pageId)throw Error('节点不属于本轮目标页面。');return node;}
  async function get(id: string, mode?: 'receipt'): Promise<any> {
    check();
    if (typeof id !== 'string') throw Error('缺少节点 ID。');
    let node: BaseNode | null | undefined = nodes.get(id);
    if ((!node || node.removed) && !id.startsWith('@')) {
      node = await wait(host.getNodeByIdAsync(id), mode === 'receipt' ? '成品回读' : '节点读取');
    }
    if (!node || node.removed) {
      if (mode === 'receipt') return;
      throw Error('目标节点不存在。');
    }
    nodes.set(id,node);
    return inScope(node);
  }
  function checkAlias(op: Operation) {
    if (op.as !== undefined && (typeof op.as !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(op.as) || nodes.has('@'+op.as))) {
      throw Error('节点别名无效或重复。');
    }
  }
  function remember(op:Operation,node:SceneNode){
    created.push(node.id);
    if (op.as) nodes.set('@'+op.as,node);
    checkTarget(node);
    return node;
  }
  function snapshot(node:any,fields?:string[],textLimit=MAX_TEXT_LENGTH): Record<string,any> {
    const list=fields||['name','x','y','width','height','characters'];
    const data:Record<string,any>={id:node.id,type:node.type,parentId:node.parent?.type==='DOCUMENT'?undefined:node.parent?.id};
    for (const key of list) if (key in node) data[key]=node[key];
    const text = data.characters;
    if (typeof text === 'string' && text.length > textLimit) {
      data.characters=text.slice(0,splitsSurrogate(text,textLimit) ? textLimit-1 : textLimit);
      data.textLength=text.length;
      data.textTruncated=true;
    }
    // Detach the approved fields together. JSON omits Figma's mixed symbol.
    return JSON.parse(JSON.stringify(data));
  }
  function pageOf(items: readonly SceneNode[], op: Operation, key: 'children' | 'nodes', limit = 200) {
    const offset = op.offset ?? 0;
    const total = items.length;
    const batch = items.slice(offset, offset + limit).map(node =>
      key === 'children' ? snapshot(node, op.fields, op.preview ? 160 : MAX_TEXT_LENGTH) : snapshot(node));
    const next = offset + batch.length;
    return { [key]:batch, ...((op.offset !== undefined || total > limit) && {total, next:next < total ? next : null}) };
  }
  function checkProperties(node: SceneNode, props: any) {
    for (const key of Object.keys(props ?? {})) {
      if (!(key in node)) throw Error('不支持修改属性 ' + key);
    }
  }
  async function setProperties(node: SceneNode, op: Operation, resizeNode = false) {
    const props = op.props;
    checkProperties(node,props);
    if (isText(node)) {
      if (props?.characters !== undefined && (typeof props.characters !== 'string' || props.characters.length > MAX_TEXT_LENGTH)) {
        throw Error('一次最多写入 12000 个 UTF-16 文字单位。');
      }
      // Explicit fonts were loaded in preflight. A clone or an earlier
      // operation may have changed the fonts currently used by this node.
      if (!props?.fontName && changesLayout(op)) await loadTextFonts(node);
    }
    if (props || resizeNode) write(node, () => {
      // Figma needs the requested font before any layout-affecting setter.
      Object.assign(node, props?.fontName && isText(node) ? {fontName:props.fontName,...props} : props);
      if (resizeNode) resize(node,op);
    });
    recordWrite(op,node);
  }
  function outputNode(node: SceneNode, op: Operation) {
    if (typeof op.deliverable !== 'string') return node;
    const id = op.deliverable.startsWith('@') ? nodes.get(op.deliverable)?.id : op.deliverable;
    let ancestor: BaseNode | null = node;
    while (ancestor && ancestor.type !== 'PAGE' && ancestor.id !== id) ancestor = ancestor.parent;
    if (!ancestor || ancestor.type === 'PAGE') {
      throw Error(op.op === 'text_edit' ? '文字交付节点必须是修改的文字或其祖先图层。' : '图片交付节点必须是修改的图层或其祖先图层。');
    }
    return ancestor as SceneNode;
  }
  async function editText(node: NativeText, op: Operation) {
    const original = node.characters;
    const start = op.start === undefined ? original.length : op.start;
    const end = op.end === undefined ? start : op.end;
    if (op.start === undefined && op.end !== undefined) throw Error('请为文字区间指定起始位置。');
    validRange(original, start, end);
    const text = op.text;
    if (typeof text !== 'string' || text.length > MAX_TEXT_LENGTH) throw Error('一次最多写入 12000 个 UTF-16 文字单位。');
    if (start === end && !text.length) throw Error('没有需要修改的文字。');
    const font = op.fontName;
    if (font && !text.length) throw Error('删除文字时不能指定新字体。');
    await loadTextFonts(node);
    check();
    inScope(node);
    if (node.removed || node.characters !== original) throw Error('目标文字已改变，请重新读取后再编辑。');
    const deliverable = outputNode(node, op);
    // Insert before deleting the old range so the first replaced character can supply its style.
    const range = write(node, () => {
      if (text.length) node.insertCharacters(start, text, start === 0 || start < end ? 'AFTER' : 'BEFORE');
      const inserted = node.characters.length - original.length;
      try {
        if (font && inserted) node.setRangeFontName(start, start + inserted, font);
        if (end > start) node.deleteCharacters(start + inserted, end + inserted);
      } catch (error) {
        if (inserted) node.deleteCharacters(start, start + inserted);
        throw error;
      }
      return {start,end:start+inserted};
    });
    recordWrite(op, node, { ...snapshot(node), range }, deliverable);
  }
  function resize(node: SceneNode, op: Operation) {
    if (!('resize' in node)) throw Error('该图层无法调整尺寸。');
    const autoHeight = node.type === 'TEXT' && op.width !== undefined && op.height === undefined && node.textAutoResize === 'HEIGHT';
    node.resize(op.width ?? node.width, op.height ?? node.height);
    if (autoHeight && node.type === 'TEXT' && node.textAutoResize !== 'HEIGHT') node.textAutoResize = 'HEIGHT';
  }
  function capture(node: SceneNode) {
    // A missing signature cannot erase a completed write or authorize the next one.
    try { originals.set(node, {name:node.name, signature:signature(node)}); }
    catch { originals.set(node,undefined); }
  }
  function trackDelivery(node: SceneNode) {
    while (node.parent && node.parent.type !== 'PAGE' && node.parent.type !== 'DOCUMENT') node = node.parent;
    if (!originals.has(node)) capture(node);
  }
  function completeWrite(result: unknown) {
    results.push(result);
    // Only a completed operation can advance the evidence for a partial batch.
    // A later export may yield to the user, or the next setter may throw.
    for (const item of deliverables.values()) item.proof = originals.get(item.node);
  }
  function recordWrite(op: Operation, node: SceneNode, result = snapshot(node), deliverable = node) {
    if (op.deliverable) {
      deliverables.set(deliverable.id, {node:deliverable, name:deliverable.name});
      trackDelivery(deliverable);
    }
    const prior = deliverables.get(node.id);
    if (prior && !originals.has(node)) prior.name = node.name;
    completeWrite(result);
  }
  async function registeredImage(op: Operation) {
    if (typeof op._imageBase64 !== 'string' || op._imageBase64.length > 12 * 1024 * 1024) {
      throw Error('缺少本轮已登记的图片数据。');
    }
    const image = host.createImage(host.base64Decode(op._imageBase64));
    const size = await wait(image.getSizeAsync(), '图片尺寸读取');
    if (size.width > 8192 || size.height > 8192 || size.width * size.height > 40000000) throw Error('图片尺寸过大。');
    return { image, size };
  }
  function imageFill(node: SceneNode | PageNode, fillIndex: unknown) {
    if (!('fills' in node)) throw Error('图层没有可单独访问的图片填充。');
    const fills = node.fills;
    if (typeof fills === 'symbol') throw Error('图层没有可单独访问的图片填充。');
    const indices = fills.flatMap((fill, index) => fill.type === 'IMAGE' ? [index] : []);
    if (fillIndex === undefined && indices.length > 1) throw Error('有多个图片填充，请指定 fillIndex。');
    const index = fillIndex === undefined ? indices[0] : fillIndex;
    const paint = typeof index === 'number' && Number.isSafeInteger(index) ? fills[index] : undefined;
    if (typeof index !== 'number' || paint?.type !== 'IMAGE') throw Error('指定位置没有图片填充。');
    return { node, fills, index, paint };
  }
  async function destination(id:any){
    const p=await get(id||'page');
    if(!('appendChild'in p)||p.type==='INSTANCE')throw Error('目标不能承载新图层。');
    return p;
  }
  // Figma creates nodes on the visible page. Resolve the parent before creation
  // and move the fresh node synchronously, even if another page is visible.
  function insert(op: Operation, target: any, create: () => SceneNode, source?: SceneNode) {
    const fresh = write(target, () => {
      const node = create();
      try { target.appendChild(node); }
      catch (error) { node.remove(); throw error; }
      remember(op,node);
      if (op.width !== undefined || op.height !== undefined) resize(node,op);
      const center = limits.guard?.center;
      if (center && node.parent?.id === page.id) {
        node.x = Math.round(center.x - node.width/2);
        node.y = Math.round(center.y - node.height/2);
      }
      if (!isText(node)) {
        checkProperties(node,op.props);
        Object.assign(node,op.props);
      }
      return node;
    },source);
    // A text node may still need an asynchronous font load after insertion.
    if (op.deliverable && isText(fresh)) trackDelivery(fresh);
    return fresh;
  }
  // Old receipts still need their original field order and visibility rules.
  function oldState(node: SceneNode, includePosition: boolean, v1: boolean) {
    const styles = v1 ? [] : [
      'rotation' in node && node.rotation, 'opacity' in node && node.opacity, 'effects' in node && node.effects,
      'strokes' in node && node.strokes, 'cornerRadius' in node && node.cornerRadius,
      isText(node) && [node.fontName, node.fontSize, 'lineHeight' in node && node.lineHeight, node.letterSpacing],
    ];
    return [node.id,node.type,node.name,node.visible,node.width,node.height,
      ...(includePosition ? [node.x,node.y] : []),isText(node) ? node.characters : '',
      'fills' in node ? node.fills : null,...styles];
  }
  function signature(root: SceneNode, version = 3) {
    let hash = 2166136261, count = 0;
    function visit(node: SceneNode) {
      if (++count > 5000) throw Error('成品层级过大，请拆分后核验。');
      check();
      // Pin later edits while visiting their artwork, without prefetching
      // unrelated operations that might legitimately fail after a write.
      if (targetIds.has(node.id)) checkTarget(node);
      // Moving the entire artwork is harmless. Moving a child is an edit.
      const state = version === 3 ? editableState(node, node !== root)
        : oldState(node, version === 1 || node !== root, version === 1);
      if (!Array.isArray(state) && isText(node) && Object.values(state).includes(host.mixed)) {
        state.ranges = node.getStyledTextSegments([...rangeFields,'textCase','paragraphSpacing']);
      }
      const value = JSON.stringify(state);
      for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i),16777619);
      if (version === 1 && (node.visible === false || ('opacity' in node && node.opacity === 0))) return;
      if ('children' in node) for (const child of node.children) visit(child);
    }
    visit(root);
    return (version === 1 ? '' : 'v' + version + ':') + (hash >>> 0).toString(16);
  }
  async function checkDelivery(op:Operation) {
    if (typeof op.nodeId !== 'string' || !op.nodeId) throw Error('缺少核验节点。');
    const root: BaseNode | undefined = await get(op.nodeId, 'receipt');
    if (!root || root.removed) return { id:op.nodeId, missing:true };
    if (root.type === 'PAGE' || root.type === 'DOCUMENT') throw Error('请指定实际成品图层。');
    const main = root.type === 'INSTANCE' ? await wait(root.getMainComponentAsync(), '母组件回读') : null;
    check();
    inScope(root);
    // Compare a legacy receipt in its old format. Guard the subsequent write
    // against everything the current host saw, even before the first upgrade.
    return { id:root.id, type:root.type, name:root.name, signature:signature(root, op.version ?? 1),
      mainComponentId:main?.id,
      ...(op.version !== 3 && {guardSignature:signature(root)}),
      canCopy:canCopyArtwork(root) };
  }

  // Resolve fonts across the entire batch before a prior frame or image can
  // be left behind by a later, unavailable typeface.
  async function preflightFonts() {
    const textBeforeLoad = new Map<NativeText, string>();
    const aliasFonts = new Map<string, FontName>();
    for (const op of operations) {
      const props = op.props ?? {};
      const requested = op.op === 'text_edit' ? op.fontName : props.fontName;
      if (requested !== undefined) await fontReady(requested);
      if (op.op === 'create' && op.type === 'TEXT') {
        const font = requested ?? {family:'Inter',style:'Regular'};
        if (op.as) aliasFonts.set('@' + op.as,font);
        if (!requested && changesLayout(op)) await fontReady(font);
      }
      if (op.op !== 'text_edit' && !(op.op === 'set' && !requested && changesLayout(op))) continue;
      if (aliasFonts.has(op.nodeId)) {
        await fontReady(aliasFonts.get(op.nodeId)!);
      } else if (typeof op.nodeId === 'string' && !op.nodeId.startsWith('@')) {
        const node = await get(op.nodeId);
        if (isText(node)) {
          if (!textBeforeLoad.has(node)) textBeforeLoad.set(node,node.characters);
          await loadTextFonts(node);
        }
      }
    }
    for (const [node,original] of textBeforeLoad) {
      if (node.removed || node.characters !== original) throw Error('目标文字已改变，未写入。请重新读取。');
      inScope(node);
    }
  }

  if (!operations.every(op => op?.op === 'check_delivery')) {
    await Promise.all(selected.map(async id => checkTarget(await get(id))));
  }
  for (const item of limits.guard?.originals ?? []) {
    const node = await get(item.id);
    originals.set(node,{name:node.name, signature:item.signature});
  }
  if (color) {
    const node = await get(color.nodeId);
    if (color.selected && (selected.length !== 1 || selected[0] !== node.id)) throw Error('发送时没有选中唯一目标。');
    if (color.signature) originals.set(node,{name:node.name,signature:color.signature});
  }
  // Check every existing mutation target before the first API write. An inspect
  // does not authorize editing a previous selection. Cloning is a read of its source.
  // Validate the user's original target even if protection substituted a
  // clone of its parent. A sibling of the selection is never implied.
  for (const {id} of scoped) await get(id);
  checkScope();
  await preflightFonts();
  function outputs(partial = false) {
    const active = Array.from(deliverables.values()).filter(item => !item.node.removed);
    const items = active.map(({node,name,proof}) => ({ fileKey:binding.fileKey, nodeId:node.id, name:(proof?.name ?? name).slice(0,300) }));
    const proofs = partial ? active.flatMap(({node,proof}) => proof ? [{id:node.id,signature:proof.signature}] : []) : [];
    const placements = placed.flatMap(({index, node, assetId, fillIndex, hash}) => {
      if (node.removed || !('fills' in node) || !Array.isArray(node.fills)) return [];
      const paint = node.fills[fillIndex];
      if (paint?.type !== 'IMAGE' || paint.imageHash !== hash) return [];
      let output: BaseNode | null = node;
      while (output && !deliverables.has(output.id)) output = output.parent;
      return [{ index, assetId, nodeId:node.id, ...(output && {outputId:output.id}) }];
    });
    return {deliverables:items, ...(placements.length && {placements}), ...(proofs.length && {proofs})};
  }
  const results:any[]=[];
  try { for(const op of operations){
    check();
    if(op.op==='check_delivery')results.push(await checkDelivery(op));
    else if (op.op === 'inspect') {
      const n = await get(op.nodeId || 'page');
      const result = snapshot(n, op.fields, op.preview ? 160 : MAX_TEXT_LENGTH);
      // Internal preflight for edits to descendants of a saved output. Return
      // just the chain on this page, never scan siblings or the rest of the file.
      if (op.ancestors === true) {
        result.ancestorIds = [];
        for (let parent=n.parent; parent && parent.type!=='PAGE' && parent.type!=='DOCUMENT'; parent=parent.parent) {
          result.ancestorIds.push(parent.id);
        }
        if (Array.isArray(op.checkOwners) && op.checkOwners.length <= 50) {
          result.ownerChecks = [];
          for (const nodeId of op.checkOwners) {
            if (result.ancestorIds.includes(nodeId)) {
              result.ownerChecks.push(await checkDelivery({op:'check_delivery',nodeId,version:3}));
            }
          }
        }
      }
      if (op.children && 'children' in n) Object.assign(result, pageOf(n.children, op, 'children', op.preview ? 14 : 200));
      results.push(result);
    } else if (op.op === 'find') {
      const root = await get(op.nodeId || 'page');
      if (!('findAll' in root)) throw Error('查找根节点没有子层。');
      let visited = 0;
      const matches = root.findAll((n: SceneNode) => {
        if (visited % 100 === 0) check();
        if (++visited > 5000) throw Error('查找超过 5000 个节点，请缩小范围。');
        return (!op.type || n.type === op.type) && (!op.name || n.name === op.name) &&
          (!op.nameContains || n.name.includes(op.nameContains)) &&
          (!op.textContains || isText(n) && n.characters.includes(op.textContains));
      });
      results.push(pageOf(matches, op, 'nodes'));
    }else if(op.op==='fonts'){const fonts=await wait(host.listAvailableFontsAsync(),'字体目录读取');check();results.push({fonts:fonts.filter(f=>!op.family||f.fontName.family===op.family).slice(0,300).map(f=>f.fontName)});}
    else if (op.op === 'text_ranges' || op.op === 'text_edit') {
      const n = await get(op.nodeId);
      if (!isText(n)) throw Error('目标不是原生文字节点。');
      if (op.op === 'text_ranges') results.push(textRanges(n, op));
      else await editText(n, op);
    }
    else if(op.op==='create'){
      const creators:Record<string,()=>SceneNode>={FRAME:()=>host.createFrame(),RECTANGLE:()=>host.createRectangle(),ELLIPSE:()=>host.createEllipse(),TEXT:()=>host.createText(),COMPONENT:()=>host.createComponent(),VECTOR:()=>host.createVector(),LINE:()=>host.createLine(),STAR:()=>host.createStar(),POLYGON:()=>host.createPolygon()};
      if(!Object.prototype.hasOwnProperty.call(creators,op.type))throw Error('不支持的节点类型。');
      checkAlias(op);
      const n=insert(op,await destination(op.parentId),creators[op.type]);
      if (isText(n)) await setProperties(n,op);
      else recordWrite(op,n);
    } else if (op.op === 'set') {
      const n = await get(op.nodeId);
      if (n.type === 'PAGE') throw Error('不能修改页面属性。');
      const hasSize = op.width !== undefined || op.height !== undefined;
      if (op.deliverable && !hasSize && !Object.keys(op.props ?? {}).length) throw Error('请提供要写入的属性或尺寸。');
      await setProperties(n,op,hasSize);
    } else if (op.op === 'component_from_node') {
      const source = await get(op.nodeId);
      if (source.type === 'PAGE' || source.type === 'COMPONENT' || source.type === 'COMPONENT_SET') throw Error('不能转换该节点为组件。');
      checkAlias(op);
      const component = write(source, () => remember(op, host.createComponentFromNode(source)));
      recordWrite(op, component);
    } else if (op.op === 'clone' || op.op === 'instance') {
      const source = await get(op.nodeId);
      if (op.op === 'clone' && source.type === 'PAGE') throw Error('不能复制整个页面。');
      if (op.op === 'instance' && source.type !== 'COMPONENT') throw Error('实例需要主组件。');
      checkAlias(op);
      const target = await destination(op.parentId);
      inScope(source);
      const props = limits.guard?.copyTargets ? { ...op.props, ...copyPosition(page,source) } : op.props;
      const copy = {...op,props};
      const n = insert(copy, target, () => op.op === 'clone' ? source.clone() : source.createInstance(), source);
      if (isText(n)) await setProperties(n,copy);
      else recordWrite(op,n);
    }
    else if (op.op === 'image') {
      checkAlias(op);
      const { image, size } = await registeredImage(op);
      check();
      const imageOp = {...op, width:op.width ?? size.width, height:op.height ?? size.height,
        props:{...op.props, fills:[{ type:'IMAGE', imageHash:image.hash, scaleMode:'FILL' }]}};
      const n = insert(imageOp, await destination(op.parentId), () => host.createRectangle());
      placed.push({index:results.length, node:n, assetId:op.assetId, fillIndex:0, hash:image.hash});
      recordWrite(op, n, { ...snapshot(n), assetId:op.assetId, imageWidth:size.width, imageHeight:size.height });
    } else if (op.op === 'replace_image_fill') {
      const { image } = await registeredImage(op);
      const { node, fills, index, paint } = imageFill(await get(op.nodeId), op.fillIndex);
      const deliverable = outputNode(node, op);
      write(node, () => {
        node.fills = fills.map((fill, position) => position === index ? { ...paint, imageHash:image.hash } : fill);
      });
      placed.push({index:results.length, node, assetId:op.assetId, fillIndex:index, hash:image.hash});
      recordWrite(op, node, { ...snapshot(node, ['name','fills']), assetId:op.assetId, fillIndex:index }, deliverable);
    } else if (op.op === 'export_image_fill') {
      const { node, index, paint } = imageFill(await get(op.nodeId), op.fillIndex);
      const image = paint.imageHash && host.getImageByHash(paint.imageHash);
      if (!image) throw Error('无法读取图片填充的源图。');
      const bytes = await wait(image.getBytesAsync(), '图片填充源图读取');
      if (bytes.length > 4 * 1024 * 1024) throw Error('图片填充源图超过 4 MB。');
      results.push({ nodeId:node.id, fillIndex:index, image:{ base64:host.base64Encode(bytes) } });
    }
    else if(op.op==='instance_properties'){const n=await get(op.nodeId);if(n.type!=='INSTANCE')throw Error('节点不是实例。');if(!op.values||typeof op.values!=='object'||Array.isArray(op.values)||!Object.keys(op.values).length)throw Error('请提供要写入的实例属性。');write(n,()=>n.setProperties(op.values));recordWrite(op,n,snapshot(n,['componentProperties']));}
    else if(op.op==='main_component'){const n=await get(op.nodeId);if(n.type!=='INSTANCE')throw Error('节点不是实例。');const main=await wait<ComponentNode|null>(n.getMainComponentAsync(),'主组件读取');check();results.push({nodeId:n.id,mainComponentId:main?.id||null});}
    else if(op.op==='reparent'){
      const n=await get(op.nodeId);
      if(n.type==='PAGE')throw Error('不能移动页面。');
      const target=await destination(op.parentId);
      write(n, () => {
        target.appendChild(n);
        parents.set(n.id,target.id);
      }, target);
      for (const {node} of deliverables.values()) if (!node.removed) trackDelivery(node);
      recordWrite(op,n);
    }
    else if(op.op==='remove'){const n=await get(op.nodeId);if(n.type==='PAGE')throw Error('不能删除页面。');write(n,()=>n.remove());completeWrite({removed:op.nodeId});}
    else if(op.op==='export'){
      const n=await get(op.nodeId);
      if(!('exportAsync'in n)||n.type==='PAGE')throw Error('不能导出该节点。');
      if(!saveExport)throw Error('导出文件传输不可用，请更新插件和连接器。');
      const settings=exportSettings(n,op);
      const bytes=await wait<Uint8Array>(n.exportAsync(settings),'文件导出',30000);
      if (!bytes.length || bytes.length > MAX_EXPORT_BYTES) throw Error('单个导出文件需要在 64 MB 以内。');
      const asset=await saveExport({nodeId:n.id,format:settings.format,bytes},results.length);
      check();results.push({nodeId:n.id,asset});
    }
    else throw Error('不支持的画布操作 '+op.op);
  }} catch(error) {
    const detail=error instanceof Error?error.message:String(error);
    const reason=/\bread[- ]?only\b|只读/i.test(detail)
      ? '当前内容只读，请确认文件编辑权限。' : detail;
    const failure=Error(reason+' 已完成 '+results.length+' 项操作。本批已创建节点 '+JSON.stringify(created)+'。请先回读，未执行剩余操作。');
    // Never include read results, exports or asset bytes in the partial receipt.
    if(created.length || results.length)Object.assign(failure,{partial:{
      fileKey:binding.fileKey,pageId:binding.pageId,completedOperations:results.length,created,...outputs(true),
    }});
    throw failure;
  } finally {
    // Close even a partial edit before waiting on receipt storage. A read,
    // replay or rejected preflight must not split the user's undo history.
    if (mutated) {
      try { host.commitUndo(); } catch { /* Never hide an applied write if native grouping is unavailable. */ }
    }
  }
  const proofs = [];
  if (mutated) {
    // A trailing read may have yielded to the user. Only sign our last write.
    // A protected copy must not acknowledge any changes to its source.
    for (const [node,proof] of originals) {
      if (!proof || node.removed || (limits.guard?.copyTargets && !deliverables.has(node.id))) continue;
      proofs.push({id:node.id, type:node.type, ...proof});
    }
  }
  return {fileKey:binding.fileKey,pageId:binding.pageId,results,...outputs(),...(proofs.length && { proofs })};
}
