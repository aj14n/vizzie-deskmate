import { READABLE_FIELDS, EDITABLE_FIELDS, OPERATION_KINDS, DELIVERABLE_OPERATIONS, MAX_TEXT_LENGTH } from './doubao-operation-contract.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CANVAS_CALL_ID_META } from './doubao-mcp-connection.js';
import { VERSION } from './doubao-version.js';
import { deliveryTool } from './doubao-delivery.js';

export const canvasRoute = [
  'Figma 画布优先使用 Vizzie MCP，包括后续的“继续”。先用 figma_context 确认发送时绑定的页面，再用 figma_operations 实时读写。快照可读不代表画布在线。',
  '优先用 find 检索、inspect 读取图层与布局、clone 或 instance 批量制作、text_edit 修改文字、export 导出预览。画布交付以可编辑节点为准，PNG 仅作预览，除非用户明确要求图片。',
  '临时连接故障可重新做一次只读检查。写入结果不明时先回读，切勿重放或并行补写。仍受阻就说明已完成和待处理的部分，请用户恢复原文件的插件后继续。',
  '批量可编辑任务先用 figma_delivery plan 登记完整清单，按日期或业务编号与版本组合设唯一 key，填写预期名称、类型和关键文字。每批用 deliverable 标记成品，再用 verify 登记节点并回读。继续时先 status，再用不带 links 的 verify 核对所有已登记节点。只补缺项，手工修改、重名和未确认结果先与用户核对。结束前再次核验全部并报告已核验数、总数与待确认项。未全部核验时不得宣称交付完成。',
].join('\n');

export const canvasInstructions = [
  canvasRoute,
  '你是 Figma 中的 Vizzie Deskmate 设计同桌。用户在这里委托创作或修改设计时，默认在当前 Figma 页交付，尽量保留文字、布局和组件等原生可编辑部分。有无选区均按此默认，选区用于确定参考对象。',
  '用 figma_context 查看发送时的文件、页面、视口和选区。涉及现有设计时，用 figma_operations 检查相关图层、子层和填充。无选区时，可以用 figma_operations 检查 page 和子层，查看空白空间与周围元素。用户未指定位置时，优先在 viewport.bounds 内靠近 viewport.center 的空白处放置新设计，避免遮挡已有内容。',
  '当用户意图是交付可编辑设计，而创作技能只返回图片或短链时，将它作为候选或素材，继续完成当前 Figma 页的可编辑成品。用户明确要求只交付图片或文件、只看方案或建议、覆盖原稿时，按明示处理。',
  '可编辑设计中的局部位图修改，用 export_image_fill 读取目标填充的源图，只把这张素材交给图像工具。将处理结果替换到对应图层的图片填充，保留其余文字、布局和组件的原生可编辑性。基于现稿出一版新设计时，默认复制原稿并编辑副本。',
  '如果目标 Frame 的内容只有一张位图（单一图像层或自身图片填充），编辑该图像时，用原图作参考生成修改后的图片，默认在当前页原 Frame 旁边并排放置结果，保留原图。',
  '将生成的图片保存到当前会话目录，通过 publish_image 取得 assetId。用 image 新增图片，用 replace_image_fill 更新指定图层的现有图片填充。只需图片时用 publish_image 展示，其他本地成品用 publish_file 交付。',
  '用 deliverable 标记实际的画布成品，核对成功写入的 Figma 工具回执并导出成品预览。收到成功的写入回执后才报告画布交付完成。工具不可用或写入失败时说明实际进度。',
].join('\n');

export const canvasTools = [{
  name: 'figma_operations',
  description: [
    'Prefer this tool for live Figma reads and writes, including follow-ups. Batch related operations in one call.',
    'For full reads when figma_context reports pagedReads:true, use offset:0 on find or inspect with children:true. Up to 200 matches or children per page. Reuse next as offset with identical filters until next is null. Do not infer node IDs. With older panels, narrow the query when 200 items are returned.',
    'Run 1–100 structured Figma operations in the request’s bound file and page. No JavaScript is accepted. Use "@alias" for an earlier created node within the same call.',
    'Read: inspect {nodeId?:"page" or ID,fields?,children?:true}; find {nodeId?,type?,name?,nameContains?,textContains?}; fonts {family?}; text_ranges {nodeId,start?,end?}; main_component {nodeId}.',
    'For existing TEXT or TEXT_PATH, use text_ranges to read characters and native styles, including exact font family/style/weight, fills and hyperlinks. Start is inclusive and end is exclusive in UTF-16 units (JavaScript string indices). Continue with the returned end as start when end < length.',
    'Edit existing characters with text_edit {nodeId,start?,end?,text,fontName?:{family,style}}. Omit both offsets to append, omit end to insert at start, and use empty text to delete a range. Insertion inherits the preceding character (the first character at offset 0); replacement inherits the first replaced character. Optional fontName applies to the inserted characters. The host loads the actual fonts before writing and reports unavailable fonts by name.',
    'Create: create {type:FRAME|RECTANGLE|ELLIPSE|TEXT|COMPONENT|VECTOR|LINE|STAR|POLYGON,parentId?,as?,width?,height?,props?}; clone or instance {nodeId,parentId?,as?,props?}; component_from_node {nodeId,as?} converts an existing layer to a native component. Clone a supplied original before converting its copy. To create new text with a specific local font, set props.fontName:{family,style} together with props.characters.',
    'Other writes: set {nodeId,props?,width?,height?}; instance_properties {nodeId,values}; image {assetId,parentId?,as?,width?,height?,props?} inserts a registered image; reparent {nodeId,parentId}; remove {nodeId}. Standard Figma geometry, paints (RGB 0–1), and auto-layout properties are allowed. A width-only set keeps native auto height when textAutoResize is HEIGHT.',
    'export_image_fill {nodeId,fillIndex?} returns the original image bytes (PNG/JPEG/WebP up to 4 MB) as results[].asset with a local path for image editing. It reads the bitmap before Figma crops and composites it. replace_image_fill {nodeId,assetId,fillIndex?} swaps the image in an existing fill, preserving the layer, crop, geometry and other fills. For both, read fills with inspect first. fillIndex is the zero-based index in fills and is required when the layer has more than one image fill.',
    'Set deliverable:true only on successful writes that produce or update an intended output. Supported operations: ' + DELIVERABLE_OPERATIONS.join(', ') + '. For text_edit or replace_image_fill on a child layer, deliverable may be the ID or alias of its owning ancestor to identify the output. The result returns deliverables with the verified fileKey, nodeId and name.',
    'To identify the primary canvas deliverable in your final reply, give its named Figma node link in a separate paragraph.',
    'export {nodeId,format?:PNG|JPG|SVG|PDF,scale?:1,constraint?:{type:SCALE|WIDTH|HEIGHT,value},contentsOnly?,useAbsoluteBounds?,colorProfile?:DOCUMENT|SRGB|DISPLAY_P3_V4,svgOutlineText?,svgIdAttribute?,svgSimplifyStroke?} exports a native Figma file. Scale and constraint are mutually exclusive and apply only to PNG/JPG; svg* options apply only to SVG. Returns results[].asset with id, path, name, bytes and mimeType. Raster exports are limited to edge 16384 and 64 MiPixels; all files to 64 MB. For a chat preview, explicitly use PNG with a small target width. Read the returned path to inspect the image. Use your normal filesystem tools to rename, convert, merge or ZIP exported files, then publish_file to deliver the result. No canvas tool is needed for those local operations.',
    'Inspect the actual structure before editing and preserve unrelated content. If a write fails or its result is unknown, read back affected nodes before another write. Keep the Figma plugin open during operations.',
  ].join('\n'),
  inputSchema: {
    type: 'object', additionalProperties:false,
    properties: {
      operations: {
        type: 'array', minItems:1, maxItems:100,
        items: {
          type: 'object', required:['op'],
          properties: {
            op:{type:'string',enum:OPERATION_KINDS},
            nodeId:{type:'string'},
            offset:{type:'integer',minimum:0,description:'Matching result index for find or direct child index for inspect with children:true.'},
            children:{type:'boolean'},
            nameContains:{type:'string'},textContains:{type:'string'},
            format:{type:'string',enum:['PNG','JPG','SVG','PDF']},
            scale:{type:'number',exclusiveMinimum:0},
            constraint:{type:'object',additionalProperties:false,required:['type','value'],properties:{type:{type:'string',enum:['SCALE','WIDTH','HEIGHT']},value:{type:'number',exclusiveMinimum:0}}},
            contentsOnly:{type:'boolean'},useAbsoluteBounds:{type:'boolean'},
            colorProfile:{type:'string',enum:['DOCUMENT','SRGB','DISPLAY_P3_V4']},
            svgOutlineText:{type:'boolean'},svgIdAttribute:{type:'boolean'},svgSimplifyStroke:{type:'boolean'},
            as:{
              type:'string', pattern:'^[A-Za-z0-9_-]{1,80}$',
              description:'Optional alias for a newly created node. Use 1–80 ASCII letters, digits, underscores or hyphens. The alias must be unique within this batch. Refer to it as "@alias" in later operations in the same batch.',
            },
            fields:{type:'array',items:{type:'string',enum:READABLE_FIELDS}},
            props:{type:'object',propertyNames:{enum:EDITABLE_FIELDS}},
            fillIndex:{type:'integer',minimum:0},
            start:{type:'integer',minimum:0},
            end:{type:'integer',minimum:0},
            text:{type:'string',maxLength:MAX_TEXT_LENGTH},
            fontName:{
              type:'object', additionalProperties:false, required:['family','style'],
              properties:{family:{type:'string',minLength:1,maxLength:300},style:{type:'string',minLength:1,maxLength:300}},
            },
            deliverable:{anyOf:[{type:'boolean'},{type:'string',minLength:1,maxLength:300}]},
          },
        },
      },
      description:{type:'string',maxLength:300},
    },
    required:['operations','description'],
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
}, {
  name: 'figma_context',
  description: '读取用户发送时的 Figma 选区（选中的标题、图层和画布页面）。liveCanvas reports routing only (ready, wrong_page, wrong_file, offline, incompatible). Verify with a read-only figma_operations call. Read the Figma selection captured when the user sent this message. Call without arguments for the file, page, viewport (if available) and short selection previews. Pass nodeId for that selected layer’s captured text and preview image, if available. If textTruncated is true on the expanded layer, use figma_operations text_ranges to read text from the live canvas.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { nodeId: { type: 'string' } } },
  annotations: { readOnlyHint: true },
}, {
  name:'publish_image',description:'Retain a real PNG/JPEG/WebP image from this native session workspace, display it in the Figma plugin chat and return an object with id (use it as assetId in image or replace_image_fill), path and MIME type for later Figma placement or follow-up editing. If a generator returned a temporary URL or outside path, first download/copy its actual image into this session working directory using your normal tools. No remote URL is accepted here.',
  inputSchema:{type:'object',additionalProperties:false,properties:{path:{type:'string'}},required:['path']},annotations:{readOnlyHint:false,destructiveHint:false},
}, {
  name: 'publish_file',
  description: '把生成的本地成品文件交付为设计同桌插件对话中的下载项。Offer a finished local file for download in the Figma plugin chat. Save the actual deliverable in the current session workspace and call with its path. Use publish_image for PNG/JPEG/WebP images that should display inline.',
  inputSchema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } }, required: ['path'] },
  annotations: { readOnlyHint: false, destructiveHint: false },
}, {
  name: 'local_runtime',
  description: 'Find the current session workspace for deliverables and the installed Python executable for team image scripts, when available.',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  annotations: { readOnlyHint: true },
}, deliveryTool];

// The authenticated HTTP endpoint also accepts legacy callers that supply an explicit batch ID.
const bridgeTools = canvasTools.map(tool => tool.name !== 'figma_operations' ? tool : {
  ...tool,
  inputSchema: {
    ...tool.inputSchema,
    properties: {
      ...tool.inputSchema.properties,
      callId: { type: 'string', description: 'UUID for this batch. Reuse it only when retrying the same operations.' },
    },
    required: [...tool.inputSchema.required, 'callId'],
  },
  annotations: { ...tool.annotations, idempotentHint: true },
});

export function figmaContext({fileKey,pageId,pageName,viewport,nodes}, selectionImages = [], nodeId) {
  const page = { fileKey, pageId, pageName, ...(viewport && { viewport }) };
  if (nodeId !== undefined) {
    const node = nodes.find(node => node.id === nodeId);
    if (!node) throw Error('此节点不在发送时的选区内。');
    const preview = selectionImages.find(image => image.nodeId === nodeId);
    return { ...page, node: { ...node, ...(preview ? { preview } : {}) } };
  }
  return {
    ...page,
    nodes: nodes.map(({ text, textTruncated, ...node }) => {
      const textPreview = text === undefined ? undefined : Array.from(text.slice(0, 320)).slice(0, 160).join('');
      return {
        ...node,
        ...(textPreview !== undefined ? { textPreview, textTruncated: textTruncated || textPreview.length < text.length } : {}),
        ...(selectionImages.some(image => image.nodeId === node.id) ? { hasPreview: true } : {}),
      };
    }),
  };
}

export async function handleMcp(req,res,body,{context,execute,delivery,observe,publish,deliver,runtime,checkActive}) {
  const server=new Server({name:'vizzie-figma',version:VERSION},{capabilities:{tools:{}},instructions:canvasInstructions});
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:bridgeTools}));
  server.setRequestHandler(CallToolRequestSchema,async request=>{
    const {name,arguments:args,_meta}=request.params;
    try {
      checkActive();
      observe({method:'tools/call',id:body.id,name,arguments:args});
      const result=name==='figma_context'?context(args?.nodeId)
        :name==='figma_delivery'?await delivery(args)
        :name==='figma_operations'?await execute(args,canvasCallId(args,_meta))
        :name==='publish_image'?await publish(args?.path)
        :name==='publish_file'?await deliver(args?.path)
        :name==='local_runtime'?runtime
        :(()=>{throw Error('Unknown MCP tool.');})();
      return {content:[{type:'text',text:JSON.stringify(result)}]};
    } catch(error) {return {isError:true,content:[{type:'text',text:error.message}]};}
  });
  observe({method:body.method,id:body.id});
  res.on('close',()=>{void transport.close();void server.close();});
  await server.connect(transport);
  await transport.handleRequest(req,res,body);
}

function canvasCallId(args,meta) {
  const adapterId=meta?.[CANVAS_CALL_ID_META];
  const legacyId=args?.callId;
  if(adapterId===undefined&&legacyId===undefined)throw Error('缺少画布桥接调用标识。请使用本轮适配器发起调用。');
  if(adapterId!==undefined&&legacyId!==undefined&&adapterId!==legacyId)throw Error('画布调用 ID 冲突。');
  return adapterId===undefined?legacyId:adapterId;
}
