import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { EXPORT_FORMATS, EXPORT_CHUNK_BYTES, MAX_EXPORT_BYTES } from './doubao-operation-contract.js';
import { assetBytes } from './doubao-assets.js';
const reservations = new WeakMap();

// One sequential transfer per canvas call. No paths or filenames supplied by the model.
export class CanvasExports {
  constructor(chat, operations, active) {
    this.chat=chat;this.operations=operations;this.active=active;
    this.files=new Map();this.pending=null;this.closed=false;
    this.queue=Promise.resolve();
  }
  check() { if(this.closed||!this.active())throw Error('导出请求已结束或撤销。'); }
  receive(message) {
    const result=this.queue.then(()=>this.append(message));
    this.queue=result.catch(async()=>{await this.discard();});
    return result;
  }
  async append({index,offset,total,nodeId,format,data}) {
    this.check();
    const op=this.operations[index];
    if(!Number.isSafeInteger(index)||op?.op!=='export'||format!==(op.format??'PNG')||!Object.hasOwn(EXPORT_FORMATS,format)||
      typeof nodeId!=='string'||!/^I?\d+:\d+(?:;I?\d+:\d+)*$/.test(nodeId)||nodeId.length>160||
      typeof op.nodeId!=='string'||!op.nodeId.startsWith('@')&&op.nodeId!==nodeId||
      !Number.isSafeInteger(total)||total<1||total>MAX_EXPORT_BYTES||!Number.isSafeInteger(offset)||offset<0||
      typeof data!=='string'||data.length>Math.ceil(EXPORT_CHUNK_BYTES/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(data))throw Error('导出文件分块无效。');
    const bytes=Buffer.from(data,'base64');
    if(bytes.toString('base64')!==data||bytes.length!==Math.min(EXPORT_CHUNK_BYTES,total-offset))throw Error('导出文件分块长度无效。');
    if(this.files.has(index))throw Error('此导出文件已完成。');
    if(!this.pending){
      if(offset!==0)throw Error('导出文件缺少起始分块。');
      const signature=format==='PNG'?bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
        :format==='JPG'?bytes[0]===255&&bytes[1]===216&&bytes[2]===255
        :format==='PDF'?bytes.subarray(0,5).toString()==='%PDF-':/<svg[\s/>]/.test(bytes.subarray(0,65536).toString('utf8'));
      if(!signature)throw Error('导出文件内容与格式不一致。');
      const folder=path.join(this.chat.cwd,'assets');
      await fs.mkdir(folder,{recursive:true,mode:0o700});
      const temporary=path.join(folder,'.export-'+randomUUID());
      const handle=await fs.open(temporary,'wx',0o600);
      this.pending={index,total,nodeId,format,temporary,handle,offset:0,hash:createHash('sha256')};
      this.check();
      const used=Object.values(this.chat.assets||{}).reduce((n,a)=>n+a.bytes,0)+(reservations.get(this.chat)||0);
      if(used+total>256*1024*1024)throw Error('此会话附件超过 256 MB，请新建会话。');
      reservations.set(this.chat,(reservations.get(this.chat)||0)+total);this.pending.reserved=true;
    }
    const p=this.pending;
    if(index!==p.index||total!==p.total||nodeId!==p.nodeId||format!==p.format||offset!==p.offset)throw Error('导出文件分块顺序或身份不一致。');
    this.check();
    for(let written=0;written<bytes.length;){
      this.check();
      const result=await p.handle.write(bytes,written,bytes.length-written);
      if(!result.bytesWritten)throw Error('无法写入导出文件。');
      written+=result.bytesWritten;
    }
    p.hash.update(bytes);p.offset+=bytes.length;
    if(p.offset!==p.total)return {};
    await p.handle.close();p.handle=null;
    this.check();
    const id=p.hash.digest('hex'),[mimeType,ext]=EXPORT_FORMATS[format];
    let existing;
    if(this.chat.assets?.[id])try{existing=(await assetBytes(this.chat,id)).asset;}catch{/* Replace a changed or missing retained file. */}
    this.check();
    const file=existing?.path??path.join(this.chat.cwd,'assets',id+'-'+randomUUID()+ext);
    if(existing)await fs.rm(p.temporary,{force:true});
    else {await fs.rename(p.temporary,file);p.temporary=file;}
    this.check();
    reservations.set(this.chat,(reservations.get(this.chat)||0)-p.total);p.reserved=false;
    this.pending=null;
    const asset={id,name:'Figma-'+nodeId.replace(/[^\w-]/g,'-')+ext,mimeType,bytes:total,path:file,exported:true};
    this.chat.assets||={};this.chat.assets[id]=asset;this.files.set(index,asset);
    return {asset};
  }
  async discard(){
    const p=this.pending;this.pending=null;
    if(p){
      if(p.reserved)reservations.set(this.chat,(reservations.get(this.chat)||0)-p.total);
      await p.handle?.close().catch(()=>{});await fs.rm(p.temporary,{force:true}).catch(()=>{});
    }
  }
  close(){this.closed=true;return this.queue.then(()=>this.discard());}
}
