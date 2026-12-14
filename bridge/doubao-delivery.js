import { createHash } from 'node:crypto';

const types = ['FRAME','GROUP','INSTANCE','COMPONENT','TEXT','TEXT_PATH'];
const field = (value, max = 160) => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);

export const deliveryTool = {
  name:'figma_delivery',
  description: [
    'Track a batch of editable Figma outputs across turns. Never use for advice, file-only exports or image-only requests.',
    'plan: send the full items list before production. Give each final output a distinct key, exact layer name, type and optional required native text fragment. Use separate keys for different variants with the same name. Exclude support layers and masters unless requested as outputs. Set requireText:false only for text-free vector designs.',
    'status: list saved items and unlinked write receipts. Inspect unlinked nodes before creating more. verify: send links [{key,nodeId,mainComponentId?}] after each batch of deliverable writes. For instances supply the intended main component ID. Use existing:true only for an inspected pre-existing node. Omit links to recheck all saved nodes before resuming or reporting completion. Never overwrite changed nodes or duplicate verified keys.',
  ].join('\n'),
  inputSchema:{type:'object',additionalProperties:false,required:['action'],properties:{
    action:{type:'string',enum:['plan','status','verify']},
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
export function invalidateDelivery(plan,operations) {
  const complete=plan.items.every(item=>item.state==='verified');
  const targets=new Set(operations.flatMap(op=>[op.nodeId,op.parentId,op.deliverable]));
  let changed=false;
  for(const item of plan.items)if(item.state==='verified' && (complete||targets.has(item.nodeId))){
    item.state='unverified';
    changed=true;
  }
  return changed;
}

const continuation = prompt => /(继续|接着|续做|补齐|剩下|接上|按建议|已切回|已连接|\b(?:continue|resume|go on|carry on)\b)/i.test(prompt);

export function targetConflict(chat,selection,body) {
  const previous=chat.events.findLast(e=>e.kind==='user')?.data.selection;
  if(!previous || (selection.fileKey===previous.fileKey && selection.pageId===previous.pageId))return;
  const unfinished=chat.delivery && deliverySummary(chat.delivery).verified < chat.delivery.items.length;
  if(!unfinished && !continuation(body.prompt))return;
  const token=createHash('sha256').update(JSON.stringify([chat.id,chat.requestId,selection.fileKey,selection.pageId,body.prompt])).digest('hex');
  if(body.confirmTarget===token)return;
  const name=previous.pageName || previous.pageId;
  return {issue:'target_changed',confirmTarget:token,
    error:'上一轮在原文件的「'+name+'」。请切回后继续，或确认在当前页开始新任务。'};
}

// A chat may temporarily move to another page. Never transfer an unfinished
// checklist to that page or display an old completed batch on unrelated turns.
export function resumeDelivery(chat,selection,prompt) {
  const target=({fileKey,pageId})=>JSON.stringify([fileKey,pageId]);
  const key=target(selection);
  if(chat.delivery && target(chat.delivery)!==key){
    chat.savedDeliveries??={};
    chat.savedDeliveries[target(chat.delivery)]=chat.delivery;
    delete chat.delivery;
  }
  if(!chat.delivery && chat.savedDeliveries?.[key]){
    chat.delivery=chat.savedDeliveries[key];
    delete chat.savedDeliveries[key];
  }
  if(!chat.delivery)return false;
  if(!continuation(prompt) && chat.delivery.items.every(item=>item.state==='verified')){
    delete chat.delivery;
    return false;
  }
  let recheck=false;
  for(const item of chat.delivery.items)if(item.nodeId){
    item.state='unverified';
    recheck=true;
  }
  return recheck;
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

function writtenNodes(chat,binding) {
  const ids=new Map();
  const writes=new Set();
  for(const event of chat.events) {
    if(event.seq<=chat.delivery?.startSeq)continue;
    const {data,kind,requestId}=event;
    if(kind==='canvas_started' && data.writes && data.binding?.fileKey===binding.fileKey && data.binding.pageId===binding.pageId)
      writes.add(requestId+'/'+data.callId);
    if(kind!=='canvas_finished'||!writes.has(requestId+'/'+data.callId)||data.state!=='done'||data.error||
        data.result?.fileKey!==binding.fileKey||data.result?.pageId!==binding.pageId)continue;
    for(const output of data.result.deliverables??[])if(output.fileKey===binding.fileKey)ids.set(output.nodeId,{nodeId:output.nodeId,name:output.name});
  }
  return ids;
}

function linkItems(chat,binding,items,links) {
  if(links===undefined)return items.filter(item=>item.nodeId);
  if(!Array.isArray(links)||!links.length||links.length>100)throw Error('每批核验 1–100 件成品。');
  const written=writtenNodes(chat,binding),keys=new Set();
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

// Only the host can establish proof. A plan or a textual agent claim is never a receipt.
export async function trackDelivery(chat,binding,args,{read,save,active}) {
  const {fileKey,pageId}=binding;
  const current=chat.delivery;
  if(current && (current.fileKey!==fileKey||current.pageId!==pageId))throw Error('请先回到清单所在页面。');
  const report=plan=>({summary:deliverySummary(plan),items:plan.items.map(({signature,...item})=>item)});
  if(args?.action==='plan'){
    const items=makeItems(args.items);
    if(current){
      const spec=({key,name,type,text,requireText})=>({key,name,type,text,requireText});
      if(JSON.stringify(items.map(spec))===JSON.stringify(current.items.map(spec)))return report(current);
      if(current.items.some(i=>i.state!=='verified'))throw Error('当前清单尚未完成。请用 status 查看，独立任务请新建对话。');
    }
    const plan={fileKey,pageId,items,startSeq:chat.seq};
    save(plan);
    return report(plan);
  }
  if(!current)throw Error('尚未登记画布成品清单。');
  if(args?.action==='status'){
    const candidates=writtenNodes(chat,binding);
    for(const item of current.items)candidates.delete(item.nodeId);
    return {...report(current),unlinked:[...candidates.values()]};
  }
  if(args?.action!=='verify')throw Error('请使用 plan、status 或 verify。');
  const plan=structuredClone(current);
  let selected=linkItems(chat,binding,plan.items,args.links);
  // Verify the whole set when the last link arrives. Earlier batches may have
  // been edited or deleted while the agent was making later ones.
  if(args.links && plan.items.every(item=>item.nodeId)) selected=plan.items;
  for(const item of selected)item.state='unverified';
  // Persist the mapping before checking. A lost read must never invite a second creation.
  save(plan);
  for(let i=0;i<selected.length;i+=50){
    const batch=selected.slice(i,i+50);
    const result=await read(batch.map(item=>({op:'check_delivery',nodeId:item.nodeId,text:item.text})));
    active();
    if(chat.delivery!==plan || result?.fileKey!==fileKey || result.pageId!==pageId ||
       result.results?.length!==batch.length)throw Error('无法核对原页面的回读结果。');
    const proofs=batch.map((item,index)=>{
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
    batch.forEach((item,index)=>Object.assign(item,proofs[index]));
    save(plan);
  }
  return report(plan);
}
