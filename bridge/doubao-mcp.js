import { READABLE_FIELDS, EDITABLE_FIELDS, OPERATION_KINDS, MAX_TEXT_LENGTH } from './doubao-operation-contract.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { CANVAS_CALL_ID_META } from './doubao-mcp-connection.js';
import { VERSION } from './doubao-version.js';

export const canvasInstructions =
  'Figma 操作绑定发送时的文件、页面和选区。figma_context 可读当前结构，figma_operations 可批量读写。写入结果不明时只读核对原节点，禁止重放或并行补写。';

const dimension = {type:'number',exclusiveMinimum:0,maximum:100000};
export const canvasTools = [{
  name: 'figma_operations',
  description: [
    '只读批次：唯一选中层用 selected，直接 inspect、find、text_ranges、main_component 或导出。查全部选中层属性仅发一项 inspect，nodeId:selection，指定 fields，不含子层，按选区顺序返回。',
    '同批用 as 定义 @别名，parentId 指容器。单件直接 create，填 type、width、height、name、fill，空页省略坐标居中。按用途命名，不写颜色。选中单个顶层纯色图形，直接单项 set（selected）改 fill、width、height 或 name，保留用户命名。',
    '成品标 deliverable:true。results 省略与批末 verified 相同的写入属性；核对足够不再查。requiresReadback 需补查，pendingEdits 先读副本再改。text_edit、replace_image_fill 可标祖先为成品。',
    'create: FRAME/RECTANGLE/ELLIPSE/TEXT/COMPONENT/VECTOR/LINE/STAR/POLYGON。props 原生属性，RGB 0–1。',
    'inspect 用 fields、children；find 用 type/name/nameContains/textContains。offset 从 0 按 next 续查。fonts 用 family，instance 创建实例，instance_properties 用 values。',
    'text_ranges 按 end 续读。text_edit 用 text 替换 UTF-16 [start,end)，缺 end 插入，均缺则追加。可填 fontName。',
    'image 新增，replace_image_fill 保留裁切，用 path 或 assetId。多图填 fillIndex（从 0 起）。export_image_fill 导原图。export 位图选 scale 或 constraint，边≤16384、≤64 MiPixels。results[].asset 限 64 MB。',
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
            nodeId:{type:'string',description:'图层 ID、page 或 @别名。selected 指发送时唯一选中；last 仅限无选区续改上一件已核实且未变化的纯色图形颜色。'},
            type:{type:'string'},name:{type:'string'},family:{type:'string'},
            width:dimension,height:dimension,parentId:{type:'string'},values:{type:'object'},
            fill:{type:'string',pattern:'^#[0-9a-fA-F]{6}$',description:'纯色 #RRGGBB，与 props.fills 互斥。'},
            assetId:{type:'string',pattern:'^[0-9a-f]{64}$'},
            path:{type:'string',description:'当前会话目录内的图片相对路径，如 cover.png。'},
            targetName:{type:'string',description:'仅当用户本次明确点名选区外的作品时，填原话中的完整图层名。'},
            overwrite:{type:'string',description:'仅当用户明确要求覆盖手改原稿时，填本次完整用户原文，不截取片段。'},
            offset:{type:'integer',minimum:0,description:'查找结果或直接子层的起始下标。'},
            children:{type:'boolean'},
            nameContains:{type:'string'},textContains:{type:'string'},
            format:{type:'string',enum:['PNG','JPG','SVG','PDF']},
            scale:{type:'number',exclusiveMinimum:0},
            constraint:{type:'object',additionalProperties:false,required:['type','value'],properties:{type:{type:'string',enum:['SCALE','WIDTH','HEIGHT']},value:{type:'number',exclusiveMinimum:0}}},
            contentsOnly:{type:'boolean'},useAbsoluteBounds:{type:'boolean'},
            colorProfile:{type:'string',enum:['DOCUMENT','SRGB','DISPLAY_P3_V4']},
            svgOutlineText:{type:'boolean'},svgIdAttribute:{type:'boolean'},svgSimplifyStroke:{type:'boolean'},
            as:{type:'string',pattern:'^[A-Za-z0-9_-]{1,80}$'},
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
  description: '发送时的页面、视口、选区；live 为当前图层及子层摘要，与发送时相同的选中层名称、位置和尺寸省略，信息足够直接按 ID 改稿。livePartial 表示不全，liveCanvas 仅连接状态。传 nodeId 取选中层文字与预览，截断用 text_ranges 续读。',
  inputSchema: { type: 'object', additionalProperties: false, properties: { nodeId: { type: 'string' } } },
  annotations: { readOnlyHint: true },
}, {
  name:'publish_image',description:'将本会话目录内的 PNG、JPEG 或 WebP 图片保留为对话预览，返回 id、路径和类型。单独使用不会写入画布。',
  inputSchema:{type:'object',additionalProperties:false,properties:{path:{type:'string'}},required:['path']},annotations:{readOnlyHint:false,destructiveHint:false},
}, {
  name: 'publish_file',
  description: '将本会话目录内的本地成品作为对话下载项交付。',
  inputSchema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } }, required: ['path'] },
  annotations: { readOnlyHint: false, destructiveHint: false },
}, {
  name: 'local_runtime',
  description: '查询本会话工作目录。',
  inputSchema: { type: 'object', additionalProperties: false, properties: {} },
  annotations: { readOnlyHint: true },
}];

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

export function figmaContext({fileKey,fileName,pageId,pageName,viewport,nodes,detached}, selectionImages = [], nodeId) {
  const page = { fileKey, ...(fileName && {fileName}), pageId, pageName, ...(detached && {readOnly:true}), ...(viewport && { viewport }) };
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

export async function handleMcp(req,res,body,{context,execute,publish,deliver,runtime,checkActive}) {
  const server=new Server({name:'vizzie-figma',version:VERSION},{capabilities:{tools:{}},instructions:canvasInstructions});
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
  server.setRequestHandler(ListToolsRequestSchema,async()=>({tools:bridgeTools}));
  server.setRequestHandler(CallToolRequestSchema,async request=>{
    const {name,arguments:args,_meta}=request.params;
    try {
      checkActive();
      // The host also understands private requests used to protect changed artwork.
      if (name === 'figma_operations' && Array.isArray(args?.operations) &&
          args.operations.some(op => !OPERATION_KINDS.includes(op?.op) || op.checkOwners !== undefined)) {
        throw Error('不支持的画布操作，请检查操作名称。');
      }
      const result=name==='figma_context'?await context(args?.nodeId)
        :name==='figma_operations'?await execute(args,canvasCallId(args,_meta))
        :name==='publish_image'?await publish(args?.path)
        :name==='publish_file'?await deliver(args?.path)
        :name==='local_runtime'?runtime
        :(()=>{throw Error('Unknown MCP tool.');})();
      return {content:[{type:'text',text:JSON.stringify(result)}]};
    } catch(error) {return {isError:true,content:[{type:'text',text:error.message}]};}
  });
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
