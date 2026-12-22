const types = ['FRAME','GROUP','INSTANCE','COMPONENT','TEXT','TEXT_PATH'];
const field = (value, max = 160) => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

export const deliveryTool = {
  name:'figma_delivery',
  description: [
    'Track editable Figma batches. Use status for questions about prior work, even from another page. Give user-facing names and links, not internal counters. Unlinked or unchecked work is not proof of absence.',
    'A different plan starts an independent task and keeps the old one. status lists saved batches. Pass batchId to status for details. On explicit resumption, inspect prior outputs and unlinked receipts before creating anything. Do not resume work on a question or a request to stop.',
    'plan: send the full items list before production. Give each final output a distinct key, exact layer name, type and optional required native text fragment. Use separate keys for different variants with the same name. Exclude support layers and masters unless requested as outputs. Set requireText:false only for text-free vector designs.',
    'status: list saved items and unlinked write receipts. Inspect unlinked nodes before creating more. verify: send links [{key,nodeId,mainComponentId?}] after each batch of deliverable writes. For instances supply the intended main component ID. Use existing:true only for an inspected pre-existing node. Omit links to select a saved batch on its original page and refresh its nodes. Never overwrite changed nodes or duplicate verified keys.',
  ].join('\n'),
  inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['plan','status','verify']},
    batchId:{type:'integer',minimum:0},
    items:{type:'array',minItems:1,maxItems:500,items:{type:'object',additionalProperties:false,required:['key','name','type'],properties:{
      key:{type:'string',maxLength:120},name:{type:'string',maxLength:300},type:{type:'string',enum:types},
      text:{type:'string',maxLength:300},requireText:{type:'boolean'},
    }}},
    links:{type:'array',minItems:1,maxItems:100,items:{type:'object',additionalProperties:false,required:['key','nodeId'],properties:{
      key:{type:'string'},nodeId:{type:'string'},mainComponentId:{type:'string'},existing:{type:'boolean'},
    }}},
  }},
  annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
};

export function deliverySummary(plan) {
  const total=plan.items.length;
  const verified=plan.items.filter(item=>item.state==='verified').length;
  const review=plan.items.filter(item=>['changed','unverified'].includes(item.state)).length;
  return {total,verified,review,remaining:total-verified-review};
}

// A later mutation can change an already checked output, even indirectly
// through a component. A complete batch always needs a fresh final check.
export function invalidateDelivery(plan,operations,owners) {
  const complete=plan.items.every(item=>item.state==='verified');
  const targets=owners??new Set(operations.flatMap(op=>[op.nodeId,op.parentId,op.deliverable]));
  let changed=false;
  for(const item of plan.items)if(item.state==='verified' && (complete||targets.has(item.nodeId))){
    item.state='unverified';
    changed=true;
  }
  return changed;
}

// Reading a chat never consumes, activates or invalidates its previous batch.
// Legacy savedDeliveries used page keys. Index new entries by the event cursor,
// which also distinguishes multiple batches made on the same page.
const samePage=(a,b)=>a.fileKey===b.fileKey && a.pageId===b.pageId;
const batchId=plan=>plan.startSeq??0;
function batches(chat) {
  return [chat.delivery,...Object.values(chat.savedDeliveries??{})].filter(Boolean);
}
function pageDelivery(chat,binding) {
  if(chat.delivery && samePage(chat.delivery,binding))return chat.delivery;
  return batches(chat).filter(plan=>samePage(plan,binding)).sort((a,b)=>batchId(b)-batchId(a))[0];
}

export function selectDelivery(chat,plan) {
  if(chat.delivery && batchId(chat.delivery)!==batchId(plan)){
    chat.savedDeliveries??={};
    chat.savedDeliveries[batchId(chat.delivery)]=chat.delivery;
  }
  for(const [key,saved] of Object.entries(chat.savedDeliveries??{})){
    if(batchId(saved)===batchId(plan))delete chat.savedDeliveries[key];
  }
  chat.delivery=plan;
}

function makeItems(items) {
  if(!Array.isArray(items)||!items.length||items.length>500)throw Error('请列出 1–500 件画布成品。');
  const keys=new Set();
  return items.map(item=>{
    if(!field(item?.key,120)||!field(item.name,300)||!types.includes(item.type)||
      (item.text!==undefined&&!field(item.text,300))||
      (item.requireText!==undefined&&typeof item.requireText!=='boolean')||keys.has(item.key))throw Error('清单需要唯一编号、有效类型和预期图层名。');
    keys.add(item.key);
    return {key:item.key,name:item.name,type:item.type,...(item.text?{text:item.text}:{}),
      requireText:item.requireText!==false||!!item.text,state:'pending'};
  });
}

function writtenNodes(chat,plan) {
  const ids=new Map();
  const writes=new Set();
  for(const event of chat.events) {
    if(event.seq<=plan.startSeq)continue;
    const {data,kind,requestId}=event;
    if(kind==='canvas_started' && data.writes && (data.batchId===undefined || data.batchId===batchId(plan)) && data.binding && samePage(data.binding,plan))
      writes.add(requestId+'/'+data.callId);
    if(kind!=='canvas_finished'||!writes.has(requestId+'/'+data.callId)||(data.state!=='partial' && (data.state!=='done'||data.error))||
        !data.result||!samePage(data.result,plan))continue;
    for(const output of data.result.deliverables??[])if(output.fileKey===plan.fileKey)ids.set(output.nodeId,{nodeId:output.nodeId,name:output.name});
  }
  return ids;
}

function linkItems(chat,plan,links) {
  const {items}=plan;
  if(links===undefined)return items.filter(item=>item.nodeId);
  if(!Array.isArray(links)||!links.length||links.length>100)throw Error('每批核验 1–100 件成品。');
  const written=writtenNodes(chat,plan),keys=new Set();
  const linked=links.map(link=>{
    const item=items.find(i=>i.key===link?.key);
    if(!item||keys.has(item.key)||!field(link.nodeId)||link.nodeId.startsWith('@'))throw Error('编号或节点 ID 无效，不能重复登记。');
    keys.add(item.key);
    if(item.nodeId!==link.nodeId) {
      if(item.nodeId && item.state!=='missing')throw Error('该编号已有节点，请先核验原节点，不要重复制作。');
      if(!written.has(link.nodeId)&&link.existing!==true)throw Error('未找到成品写入回执。请先检查已有节点或用 deliverable 标记新成品。');
      delete item.signature;
    }
    if(item.type==='INSTANCE') {
      const master=link.mainComponentId??item.mainComponentId;
      if(!field(master)||master.startsWith('@')||(item.mainComponentId && master!==item.mainComponentId))
        throw Error('请提供该实例对应的母组件 ID，不能替换已记录的关联。');
      item.mainComponentId=master;
    }
    item.nodeId=link.nodeId;
    return item;
  });
  const ids=items.filter(i=>i.nodeId).map(i=>i.nodeId);
  if(new Set(ids).size!==ids.length)throw Error('一个图层不能重复计入多件成品。');
  return linked;
}

// Scope a write to nodes it can modify and the saved outputs it can recreate.
// A new batch can have the same display names, but cannot take ownership of a
// prior node or replay a write whose result is still waiting to be linked.
const producesNode=new Set(['create','clone','component_from_node','instance','image']);
async function includeOwners(binding,targets,pages,{read,active}){
  const known=new Set(pages.flatMap(plan=>plan.items.map(item=>item.nodeId).filter(Boolean)));
  if(!known.size)return;
  const seen=new Set([...known,binding.pageId,'page']);
  let next=[...targets].filter(id=>typeof id==='string' && !id.startsWith('@') && !seen.has(id));
  // Older panels expose only parentId. Batch every level and deduplicate paths.
  while(next.length){
    const ids=next.splice(0,100);
    ids.forEach(id=>seen.add(id));
    const result=await read(ids.map(nodeId=>({op:'inspect',nodeId,fields:['id'],ancestors:true})));
    active();
    if(!samePage(binding,result??{}) || result.results?.length!==ids.length)throw Error('无法确认图层所在的作品。');
    for(const [i,node] of result.results.entries()){
      if(node.id!==ids[i])throw Error('图层已变化，未修改。');
      if(Array.isArray(node.ancestorIds)){
        for(const id of node.ancestorIds)if(known.has(id))targets.add(id);
      } else if(typeof node.parentId==='string'){
        if(known.has(node.parentId))targets.add(node.parentId);
        else if(!seen.has(node.parentId) && !next.includes(node.parentId))next.push(node.parentId);
      } else throw Error('无法确认图层所在的作品。');
    }
  }
}

export async function deliveryWrite(chat,binding,operations,selectedId,checked,reader) {
  const pages=batches(chat).filter(plan=>samePage(plan,binding));
  const selected=pages.find(plan=>batchId(plan)===selectedId);
  const targets=new Set(),names=new Set(),plans=new Set(),checks=[];
  let unnamed=false;
  for(const op of operations){
    if(['inspect','find','text_ranges','fonts','main_component','export','export_image_fill'].includes(op.op))continue;
    if(op.nodeId && op.op!=='clone')targets.add(op.nodeId);
    if(op.parentId)targets.add(op.parentId);
    if(typeof op.deliverable==='string')targets.add(op.deliverable);
    if(!producesNode.has(op.op))continue;
    const name=op.props?.name || (op.as && operations.find(edit=>edit.op==='set' && edit.nodeId==='@'+op.as)?.props?.name);
    if(name)names.add(name);
    else if(op.deliverable===true)unnamed=true;
  }
  await includeOwners(binding,targets,pages,reader);
  for(const plan of pages){
    const sameTask=item=>!selected || selected===plan || selected.items.some(other=>other.key===item.key && other.name===item.name);
    const linked=new Set();
    let related=selected===plan;
    for(const item of plan.items){
      const creating=names.has(item.name) && sameTask(item);
      if(creating)related=true;
      if(!item.nodeId)continue;
      linked.add(item.nodeId);
      if(targets.has(item.nodeId))plans.add(plan);
      if(targets.has(item.nodeId)||creating)checks.push({item,creating});
    }
    if(related)plans.add(plan);
    if(!names.size && !unnamed || selected && !related)continue;
    const existing=[...writtenNodes(chat,plan).values()].find(output=>!linked.has(output.nodeId) &&
      (related || names.has(output.name) || unnamed));
    if(existing)throw Error('画布上已有「'+existing.name+'」的写入记录。先查看该图层（'+existing.nodeId+'），不要重复创建。');
  }
  const changed=await checkDeliveryWrite(binding,checks,checked,reader);
  return {plan:selected??plans.values().next().value,plans,targets,changed};
}

async function readProofs({fileKey,pageId},batch,read,active) {
  const result=await read(batch.map(item=>({op:'check_delivery',nodeId:item.nodeId,text:item.text})));
  active();
  if(result?.fileKey!==fileKey || result.pageId!==pageId ||
     result.results?.length!==batch.length)throw Error('无法核对原页面的回读结果。');
  return batch.map((item,index)=>{
    const proof=result.results[index];
    if(proof?.id!==item.nodeId)throw Error('回读结果与节点不匹配。');
    if(proof.missing===true)return {state:'missing'};
    if(!field(proof.signature))throw Error('未收到有效的图层核验信息，请检查插件版本。');
    if(proof.type!==item.type||proof.name!==item.name||!proof.native||
      (item.requireText && proof.editableText!==true)||(item.text && proof.matches!==true)||
      (item.type==='INSTANCE' && proof.mainComponentId!==item.mainComponentId)||
      (item.signature && item.signature!==proof.signature))return {state:'changed'};
    return {state:'verified',signature:proof.signature};
  });
}

// A failed read can never turn into permission to create or overwrite an item.
async function checkDeliveryWrite(binding,checks,checked,{read,active}) {
  const pending=checks.map(({item})=>item).filter(item=>!checked.has(item));
  for(let index=0;index<pending.length;index+=50){
    const batch=pending.slice(index,index+50);
    const proofs=await readProofs(binding,batch,read,active);
    batch.forEach((item,i)=>{Object.assign(item,proofs[i]);checked.add(item);});
  }
  const changed=[];
  for(const {item,creating} of checks){
    if(item.state==='changed')changed.push(item);
    if(item.state==='missing')throw Error('原图层「'+item.name+'」已找不到，未替换或重建。');
    if(creating)throw Error('画布上已有「'+item.name+'」（'+item.nodeId+'），未重复创建。');
  }
  return changed;
}

// Only the host can establish proof. A plan or a textual agent claim is never a receipt.
export async function trackDelivery(chat,binding,args,{read,save,active}) {
  const {fileKey,pageId}=binding;
  const saved=batches(chat);
  const current=args?.batchId===undefined ? (args?.action==='status'?saved[0]:pageDelivery(chat,binding))
    : saved.find(plan=>batchId(plan)===args.batchId);
  const describe=plan=>({batchId:batchId(plan),fileKey:plan.fileKey,pageId:plan.pageId,name:plan.items[0]?.name,
    summary:deliverySummary(plan)});
  const report=plan=>({...describe(plan),items:plan.items.map(({signature,...item})=>item)});
  if(args?.action==='plan'){
    const items=makeItems(args.items);
    const spec=({key,name,type,text,requireText})=>({key,name,type,text,requireText});
    const existing=saved.find(p=>samePage(p,binding) &&
      JSON.stringify(items.map(spec))===JSON.stringify(p.items.map(spec)));
    if(existing)return report(existing);
    const plan={fileKey,pageId,items,startSeq:chat.seq??chat.events.length};
    save(plan);
    return report(plan);
  }
  if(!current && args?.action==='status' && args.batchId===undefined)return {batches:[],items:[],unlinked:[]};
  if(!current)throw Error('尚未登记这项画布任务。');
  if(args?.action==='status'){
    const candidates=writtenNodes(chat,current);
    for(const item of current.items)candidates.delete(item.nodeId);
    return {...report(current),batches:saved.map(describe),unlinked:[...candidates.values()]};
  }
  if(args?.action!=='verify')throw Error('请使用 plan、status 或 verify。');
  if(!samePage(current,binding))throw Error('此任务在另一页，请回到原页面后继续。');
  if(current!==chat.delivery && args.links!==undefined)throw Error('请先在原页面用 verify（不带 links）检查已有作品。');
  const plan=structuredClone(current);
  let selected=linkItems(chat,plan,args.links);
  // Verify the whole set when the last link arrives. Earlier batches may have
  // been edited or deleted while the agent was making later ones.
  if(args.links && plan.items.every(item=>item.nodeId)) selected=plan.items;
  for(const item of selected)item.state='unverified';
  // Persist the mapping before checking. A lost read must never invite a second creation.
  save(plan);
  for(let i=0;i<selected.length;i+=50){
    const batch=selected.slice(i,i+50);
    const proofs=await readProofs(binding,batch,read,active);
    if(chat.delivery!==plan)throw Error('原任务已变化，未更新作品记录。');
    batch.forEach((item,index)=>Object.assign(item,proofs[index]));
    save(plan);
  }
  return report(plan);
}
