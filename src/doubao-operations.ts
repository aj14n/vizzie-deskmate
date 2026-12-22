import { OPERATION_KINDS, READABLE_FIELDS, EDITABLE_FIELDS, DELIVERABLE_OPERATIONS, MAX_TEXT_LENGTH } from '../bridge/doubao-operation-contract.js';
import { exportSettings, exportFile, type SaveExport } from './doubao-export.js';
type Binding = { fileKey: string; pageId: string; requestId: string; chatId: string; nodes: {id:string}[] };
type Operation = {op:string;[key:string]:any};
type NativeText = TextNode | TextPathNode;
const editable = new Set(EDITABLE_FIELDS);
const readable = new Set(READABLE_FIELDS);
const deliverableOperations = new Set(DELIVERABLE_OPERATIONS);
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

function requestedFont(value: unknown): FontName {
  const font = value as Partial<FontName> | null;
  if (!font || typeof font.family !== 'string' || typeof font.style !== 'string' ||
    !font.family.trim() || !font.style.trim() || font.family.length > 300 || font.style.length > 300) {
    throw Error('请指定完整的字体族 family 和字重 style。');
  }
  return font as FontName;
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

function safeValue(value:any,depth=0):void {
  if(depth>12)throw Error('属性嵌套过深。');
  if(value&&typeof value==='object')for(const key of Object.keys(value)){if(['__proto__','prototype','constructor'].includes(key))throw Error('不允许的属性键。');safeValue(value[key],depth+1);}
}

/** Structured host operations only. No eval, Function, source strings or native objects cross this boundary. */
export async function executeOperations(host:PluginAPI,binding:Binding,operations:Operation[],isRevoked:()=>boolean,limits:{waitMs?:number;totalMs?:number;expiresAt?:number;boundPage?:PageNode}={},saveExport?:SaveExport) {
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
        (!Array.isArray(op.fields) || op.fields.length > readable.size || op.fields.some((f:any) => !readable.has(f)))) {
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
  const deadline=Math.min(Date.now()+(limits.totalMs??45000),limits.expiresAt??Infinity);
  const page = limits.boundPage ?? host.currentPage;
  const check=()=>{
    if(isRevoked())throw Error('本轮请求已撤销，剩余操作未执行。');
    if(Date.now()>=deadline)throw Error('本批画布操作超时，剩余操作未执行。');
    if(host.fileKey!==binding.fileKey || page.removed || page.id!==binding.pageId ||
      (!limits.boundPage && host.currentPage.id!==binding.pageId))throw Error('文件或页面已改变，剩余操作未执行。');
  };
  async function wait<T>(operation:Promise<T>,label:string,waitMs=10000):Promise<T>{
    check();let timer:ReturnType<typeof setTimeout>;
    try{const result=await Promise.race([operation,new Promise<T>((_,reject)=>{timer=setTimeout(()=>reject(Error(label+'超时，请检查 Figma 状态后先回读已有结果。')),Math.max(1,Math.min(limits.waitMs??waitMs,deadline-Date.now())));})]);check();return result;}finally{clearTimeout(timer!);}
  }
  const fontLoads=new Map<string,Promise<void>>();
  async function fontReady(font: FontName) {
    check();
    const label = font.family + ' / ' + font.style;
    const key = JSON.stringify(font);
    let promise = fontLoads.get(key);
    if (!promise) {
      async function load() {
        try { await host.loadFontAsync(font); }
        catch { throw Error('字体不可用（' + label + '）。'); }
      }
      promise = wait(load(), '字体加载（' + label + '）');
      fontLoads.set(key, promise);
    }
    await promise;
    check();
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
  const aliases=new Map<string,SceneNode>(),created:string[]=[];
  const deliverables = new Map<string, SceneNode>();
  function inScope(node:BaseNode){let p:BaseNode|null=node;while(p&&p.type!=='PAGE')p=p.parent;if(p?.id!==binding.pageId)throw Error('节点不属于本轮目标页面。');return node;}
  async function get(id:any):Promise<any>{check();if(id==='page')return page;if(typeof id!=='string')throw Error('缺少节点 ID。');const n=id.startsWith('@')?aliases.get(id.slice(1)):await wait(host.getNodeByIdAsync(id),'节点读取');check();if(!n||n.removed)throw Error('目标节点不存在。');return inScope(n);}
  function checkAlias(op: Operation) {
    if (op.as !== undefined && (typeof op.as !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(op.as) || aliases.has(op.as))) {
      throw Error('节点别名无效或重复。');
    }
  }
  function remember(op:Operation,node:SceneNode){created.push(node.id);if(op.as)aliases.set(op.as,node);return node;}
  function snapshot(node:any,fields?:string[]){
    const list=fields||['id','name','type','x','y','width','height','characters'];
    const data:Record<string,any>={id:node.id,type:node.type,parentId:node.parent?.type==='PAGE'?node.parent.id:node.parent?.type==='DOCUMENT'?undefined:node.parent?.id};
    for(const key of list){
      if(!(key in node)) continue;
      const value=node[key];
      if(key==='characters'&&typeof value==='string'&&value.length>MAX_TEXT_LENGTH){
        data.characters=value.slice(0,boundedEnd(value,0));
        data.textLength=value.length;
        data.textTruncated=true;
      } else if(value!==undefined&&typeof value!=='symbol'&&typeof value!=='function'){
        data[key]=JSON.parse(JSON.stringify(value));
      }
    }
    return data;
  }
  async function properties(node: any, props: any, resizeText = false) {
    const entries = Object.entries(props ?? {});
    for (const [key] of entries) {
      if (!(key in node)) throw Error('不支持修改属性 ' + key);
    }
    if (isText(node)) {
      if (props?.characters !== undefined && (typeof props.characters !== 'string' || props.characters.length > MAX_TEXT_LENGTH)) {
        throw Error('一次最多写入 12000 个 UTF-16 文字单位。');
      }
      if (props?.fontName !== undefined) {
        const font = requestedFont(props.fontName);
        await fontReady(font);
        check();
        inScope(node);
        node.fontName = font;
      } else if (resizeText || entries.some(([key]) => textLayoutProps.has(key))) {
        await loadTextFonts(node);
        inScope(node);
      }
    }
    for (const [key, value] of entries) {
      check();
      if (key !== 'fontName' || !isText(node)) node[key] = value;
    }
  }
  function outputNode(node: SceneNode, op: Operation) {
    if (typeof op.deliverable !== 'string') return node;
    const id = op.deliverable.startsWith('@') ? aliases.get(op.deliverable.slice(1))?.id : op.deliverable;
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
    const font = op.fontName === undefined ? undefined : requestedFont(op.fontName);
    if (font) {
      if (!text.length) throw Error('删除文字时不能指定新字体。');
      await fontReady(font);
    }
    await loadTextFonts(node);
    check();
    inScope(node);
    if (node.removed || node.characters !== original) throw Error('目标文字已改变，请重新读取后再编辑。');
    const deliverable = outputNode(node, op);
    // Insert before deleting the old range so the first replaced character can supply its style.
    if (text.length) node.insertCharacters(start, text, start === 0 || start < end ? 'AFTER' : 'BEFORE');
    const inserted = node.characters.length - original.length;
    try {
      if (font && inserted) node.setRangeFontName(start, start + inserted, font);
      if (end > start) node.deleteCharacters(start + inserted, end + inserted);
    } catch (error) {
      if (inserted) node.deleteCharacters(start, start + inserted);
      throw error;
    }
    return { deliverable, range:{start,end:start+inserted} };
  }
  function resize(node: SceneNode, op: Operation) {
    check();
    if (!('resize' in node)) throw Error('该图层无法调整尺寸。');
    const autoHeight = node.type === 'TEXT' && op.width !== undefined && op.height === undefined && node.textAutoResize === 'HEIGHT';
    node.resize(op.width ?? node.width, op.height ?? node.height);
    if (autoHeight && node.type === 'TEXT' && node.textAutoResize !== 'HEIGHT') node.textAutoResize = 'HEIGHT';
  }
  function recordWrite(op: Operation, node: SceneNode, result = snapshot(node), deliverable = node) {
    results.push(result);
    if (op.deliverable) deliverables.set(deliverable.id, deliverable);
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
  function insert(op: Operation, target: any, create: () => SceneNode) {
    check();
    inScope(target);
    const node=create();
    try { target.appendChild(node); }
    catch (error) { node.remove(); throw error; }
    return remember(op,node);
  }
  async function checkDelivery(op:Operation) {
    if(typeof op.nodeId!=='string'||!op.nodeId)throw Error('缺少核验节点。');
    const root=await wait(host.getNodeByIdAsync(op.nodeId),'成品回读');
    if(!root||root.removed)return {id:op.nodeId,missing:true};
    inScope(root);
    if(root.type==='PAGE'||root.type==='DOCUMENT')throw Error('请指定实际成品图层。');
    const main=root.type==='INSTANCE'?await wait(root.getMainComponentAsync(),'母组件回读'):null;
    check();inScope(root);
    let native=false, editableText=false, matches=false, count=0;
    // A compact change detector for resuming work, not an authentication token.
    let hash=2166136261;
    function visit(node:SceneNode) {
      if(++count>5000)throw Error('成品层级过大，请拆分后核验。');
      check();
      const text=isText(node)?node.characters:'';
      const value=JSON.stringify([node.id,node.type,node.name,node.visible,node.width,node.height,
        node.x,node.y,text,'fills' in node?node.fills:null]);
      for(let i=0;i<value.length;i++)hash=Math.imul(hash^value.charCodeAt(i),16777619);
      if(node.visible===false||('opacity' in node && node.opacity===0))return;
      if(text.trim()) {
        editableText=true;
        native=true;
        if(op.text && text.includes(op.text))matches=true;
      }
      if(['VECTOR','LINE','ELLIPSE','STAR','POLYGON','BOOLEAN_OPERATION'].includes(node.type))native=true;
      if('children' in node)for(const child of node.children)visit(child);
    }
    visit(root);
    return {id:root.id,type:root.type,name:root.name,mainComponentId:main?.id,
      native,editableText,matches,signature:(hash>>>0).toString(16)};
  }
  if(!operations.every(op=>op?.op==='check_delivery'))for(const n of binding.nodes||[])await get(n.id);
  const outputs=()=>Array.from(deliverables.values())
    .filter(node => !node.removed)
    .map(node => ({ fileKey:binding.fileKey, nodeId:node.id, name:node.name.slice(0,300) }));
  const results:any[]=[];
  try { for(const op of operations){
    check();
    const offset = op.offset ?? 0;
    if(op.op==='check_delivery')results.push(await checkDelivery(op));
    else if (op.op === 'inspect') {
      const n = await get(op.nodeId || 'page');
      const result: any = snapshot(n, op.fields);
      // Internal preflight for edits to descendants of a saved output. Return
      // just the chain on this page, never scan siblings or the rest of the file.
      if (op.ancestors === true) {
        result.ancestorIds = [];
        for (let parent=n.parent; parent && parent.type!=='PAGE' && parent.type!=='DOCUMENT'; parent=parent.parent) {
          result.ancestorIds.push(parent.id);
        }
      }
      if (op.children && 'children' in n) {
        const children = n.children;
        result.children = children.slice(offset, offset + 200).map((c:SceneNode) => snapshot(c, op.fields));
        if (op.offset !== undefined || children.length > 200) {
          result.total = children.length;
          result.next = offset + result.children.length < result.total ? offset + result.children.length : null;
        }
      }
      results.push(result);
    } else if (op.op === 'find') {
      const root = await get(op.nodeId || 'page');
      if (!('children' in root)) throw Error('查找根节点没有子层。');
      const nodes: ReturnType<typeof snapshot>[] = [];
      let visited = 0, total = 0;
      const visit = (n: SceneNode) => {
        if (visited % 100 === 0) check();
        if (++visited > 5000) throw Error('查找超过 5000 个节点，请缩小范围。');
        const match = (!op.type || n.type === op.type) && (!op.name || n.name === op.name) &&
          (!op.nameContains || n.name.includes(op.nameContains)) &&
          (!op.textContains || isText(n) && n.characters.includes(op.textContains));
        if (match) {
          if (total >= offset && nodes.length < 200) nodes.push(snapshot(n));
          total++;
        }
        if ('children' in n) for (const child of n.children) visit(child);
      };
      for (const child of root.children) visit(child);
      const next = offset + nodes.length < total ? offset + nodes.length : null;
      results.push(op.offset !== undefined || total > 200 ? {nodes, total, next} : {nodes});
    }else if(op.op==='fonts'){const fonts=await wait(host.listAvailableFontsAsync(),'字体目录读取');check();results.push({fonts:fonts.filter(f=>!op.family||f.fontName.family===op.family).slice(0,300).map(f=>f.fontName)});}
    else if (op.op === 'text_ranges' || op.op === 'text_edit') {
      const n = await get(op.nodeId);
      if (!isText(n)) throw Error('目标不是原生文字节点。');
      if (op.op === 'text_ranges') results.push(textRanges(n, op));
      else {
        const { deliverable, range } = await editText(n, op);
        recordWrite(op, n, { ...snapshot(n), range }, deliverable);
      }
    }
    else if(op.op==='create'){
      const creators:Record<string,()=>SceneNode>={FRAME:()=>host.createFrame(),RECTANGLE:()=>host.createRectangle(),ELLIPSE:()=>host.createEllipse(),TEXT:()=>host.createText(),COMPONENT:()=>host.createComponent(),VECTOR:()=>host.createVector(),LINE:()=>host.createLine(),STAR:()=>host.createStar(),POLYGON:()=>host.createPolygon()};
      if(!Object.prototype.hasOwnProperty.call(creators,op.type))throw Error('不支持的节点类型。');
      checkAlias(op);
      if(op.type==='TEXT'&&op.props?.fontName!==undefined)await fontReady(requestedFont(op.props.fontName));
      check();
      const n=insert(op,await destination(op.parentId),creators[op.type]);
      if(op.width!==undefined||op.height!==undefined)resize(n,op);
      await properties(n,op.props);
      recordWrite(op,n);
    } else if (op.op === 'set') {
      const n = await get(op.nodeId);
      if (n.type === 'PAGE') throw Error('不能修改页面属性。');
      const hasSize = op.width !== undefined || op.height !== undefined;
      if (op.deliverable && !hasSize && !Object.keys(op.props ?? {}).length) throw Error('请提供要写入的属性或尺寸。');
      await properties(n, op.props, hasSize);
      if (hasSize) resize(n, op);
      recordWrite(op, n);
    } else if (op.op === 'component_from_node') {
      const source = await get(op.nodeId);
      if (source.type === 'PAGE' || source.type === 'COMPONENT' || source.type === 'COMPONENT_SET') throw Error('不能转换该节点为组件。');
      checkAlias(op);
      check();
      const component = remember(op, host.createComponentFromNode(source));
      recordWrite(op, component);
    } else if (op.op === 'clone' || op.op === 'instance') {
      const source = await get(op.nodeId);
      if (op.op === 'clone' && source.type === 'PAGE') throw Error('不能复制整个页面。');
      if (op.op === 'instance' && source.type !== 'COMPONENT') throw Error('实例需要主组件。');
      checkAlias(op);
      check();
      const target = await destination(op.parentId);
      inScope(source);
      const n = insert(op, target, () => op.op === 'clone' ? source.clone() : source.createInstance());
      await properties(n, op.props);
      recordWrite(op, n);
    }
    else if (op.op === 'image') {
      checkAlias(op);
      const { image, size } = await registeredImage(op);
      check();
      const n = insert(op, await destination(op.parentId), () => host.createRectangle()) as RectangleNode;
      check();
      n.resize(op.width || size.width, op.height || size.height);
      await properties(n, op.props);
      check();
      n.fills = [{ type:'IMAGE', imageHash:image.hash, scaleMode:'FILL' }];
      recordWrite(op, n, { ...snapshot(n), assetId:op.assetId, imageWidth:size.width, imageHeight:size.height });
    } else if (op.op === 'replace_image_fill') {
      const { image } = await registeredImage(op);
      const { node, fills, index, paint } = imageFill(await get(op.nodeId), op.fillIndex);
      const deliverable = outputNode(node, op);
      check();
      node.fills = fills.map((fill, position) => position === index ? { ...paint, imageHash:image.hash } : fill);
      recordWrite(op, node, { ...snapshot(node, ['name','fills']), assetId:op.assetId, fillIndex:index }, deliverable);
    } else if (op.op === 'export_image_fill') {
      const { node, index, paint } = imageFill(await get(op.nodeId), op.fillIndex);
      const image = paint.imageHash && host.getImageByHash(paint.imageHash);
      if (!image) throw Error('无法读取图片填充的源图。');
      const bytes = await wait(image.getBytesAsync(), '图片填充源图读取');
      if (bytes.length > 4 * 1024 * 1024) throw Error('图片填充源图超过 4 MB。');
      results.push({ nodeId:node.id, fillIndex:index, image:{ base64:host.base64Encode(bytes) } });
    }
    else if(op.op==='instance_properties'){const n=await get(op.nodeId);if(n.type!=='INSTANCE')throw Error('节点不是实例。');if(!op.values||typeof op.values!=='object'||Array.isArray(op.values)||!Object.keys(op.values).length)throw Error('请提供要写入的实例属性。');check();n.setProperties(op.values);recordWrite(op,n,snapshot(n,['componentProperties']));}
    else if(op.op==='main_component'){const n=await get(op.nodeId);if(n.type!=='INSTANCE')throw Error('节点不是实例。');const main=await wait<ComponentNode|null>(n.getMainComponentAsync(),'主组件读取');check();results.push({nodeId:n.id,mainComponentId:main?.id||null});}
    else if(op.op==='reparent'){
      const n=await get(op.nodeId);
      if(n.type==='PAGE')throw Error('不能移动页面。');
      const target=await destination(op.parentId);
      check();inScope(n);inScope(target);target.appendChild(n);recordWrite(op,n);
    }
    else if(op.op==='remove'){const n=await get(op.nodeId);if(n.type==='PAGE')throw Error('不能删除页面。');check();n.remove();results.push({removed:op.nodeId});}
    else if(op.op==='export'){
      const n=await get(op.nodeId);
      if(!('exportAsync'in n)||n.type==='PAGE')throw Error('不能导出该节点。');
      if(!saveExport)throw Error('导出文件传输不可用，请更新插件和连接器。');
      const settings=exportSettings(n,op);
      const bytes=await wait<Uint8Array>(n.exportAsync(settings),'文件导出',30000);
      check();
      const asset=await saveExport(exportFile(n,settings,bytes),results.length);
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
      fileKey:binding.fileKey,pageId:binding.pageId,completedOperations:results.length,created,deliverables:outputs(),
    }});
    throw failure;
  }
  return {fileKey:binding.fileKey,pageId:binding.pageId,results,deliverables:outputs()};
}
