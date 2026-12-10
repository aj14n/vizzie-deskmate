import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { MAX_EXPORT_BYTES } from './doubao-operation-contract.js';

export const MAX_ASSET_BYTES = 8 * 1024 * 1024;
export const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0);
const imageExtensions = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };

function assetMimeType(value) {
  return typeof value === 'string' && value.length <= 120 && /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/.test(value)
    ? value.toLowerCase() : 'application/octet-stream';
}

export async function readBoundedAsset(handle, before, maxBytes = MAX_ASSET_BYTES) {
  if (!before.isFile() || !before.size || before.size > maxBytes) return null;
  const bytes = Buffer.alloc(before.size);
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
    if (!bytesRead) return null;
    offset += bytesRead;
  }
  const after = await handle.stat();
  return after.size === before.size && after.mtimeMs === before.mtimeMs && after.ctimeMs === before.ctimeMs ? bytes : null;
}
export function imageType(bytes){
  if(bytes.length>=24&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return'image/png';
  if(bytes.length>3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return'image/jpeg';
  if(bytes.length>12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return'image/webp';
  throw Error('图片需要有效的 PNG、JPEG 或 WebP 文件。');
}
export async function saveAsset(chat,bytes,{name='image.png',imageOnly=true,mimeType}={}){
  if(!Buffer.isBuffer(bytes)||!bytes.length||bytes.length>MAX_ASSET_BYTES)throw Error('单个附件需要在 8 MB 以内。');
  const type=imageOnly?imageType(bytes):assetMimeType(mimeType);
  const id=createHash('sha256').update(bytes).digest('hex');
  chat.assets ||= {};
  if(chat.assets[id])return chat.assets[id];
  if(Object.values(chat.assets).reduce((n,a)=>n+a.bytes,0)+bytes.length>256*1024*1024)throw Error('此会话附件超过 256 MB，请新建会话。');
  const ext=imageExtensions[type]||path.extname(name).replace(/[^a-zA-Z0-9.]/g,'').slice(0,12)||'.bin';
  const folder=path.join(chat.cwd,'assets');await fs.mkdir(folder,{recursive:true,mode:0o700});const file=path.join(folder,id+ext);
  await fs.writeFile(file,bytes,{mode:0o600});
  const asset={id,name:String(name).slice(0,160),mimeType:type,bytes:bytes.length,path:file};chat.assets[id]=asset;return asset;
}
export async function publishImage(chat,file){
  if(typeof file!=='string')throw Error('缺少图片路径。');
  const cwd=await fs.realpath(chat.cwd),real=await fs.realpath(path.resolve(chat.cwd,file));
  if(!real.startsWith(cwd+path.sep))throw Error('请先把生成图片保存到本会话工作目录，再发布。');
  const bytes=await readAssetPath(real);
  if(!bytes)throw Error('图片文件无效或超过 8 MB。');
  const name=path.basename(real).slice(0,160);
  const asset=await saveAsset(chat,bytes,{name});
  return {...asset,name};
}
export async function assetBytes(chat,id){
  const asset=chat.assets?.[id];if(!asset||!(/^[a-f0-9]{64}$/.test(id)))throw Error('此会话中未找到图片。');
  const bytes=await readAssetPath(asset.path,asset.exported?MAX_EXPORT_BYTES:MAX_ASSET_BYTES);
  if(!bytes||createHash('sha256').update(bytes).digest('hex')!==id)throw Error('本地附件已变化，请重新上传。');
  return{asset,bytes};
}
async function readAssetPath(file,maxBytes=MAX_ASSET_BYTES){
  const handle=await fs.open(file,readFlags);
  try{return await readBoundedAsset(handle,await handle.stat(),maxBytes);}
  finally{await handle.close();}
}
export async function captureInputs(chat,body){
  const attachments=[];const selectionImages=[];let total=0;
  for(const attachment of body.attachments||[]){
    if(typeof attachment?.data!=='string'||!/^[A-Za-z0-9+/=]+$/.test(attachment.data))throw Error('附件数据无效。');
    const bytes=Buffer.from(attachment.data,'base64');total+=bytes.length;
    if(total>16*1024*1024)throw Error('本轮附件总量超过 16 MB。');
    const name=typeof attachment.name==='string'&&attachment.name
      ? attachment.name.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,160) : 'attachment';
    let mimeType=assetMimeType(attachment.mimeType);
    if(imageExtensions[mimeType])mimeType=imageType(bytes);
    else try { mimeType=imageType(bytes); } catch { /* Other file formats remain ordinary attachments. */ }
    const asset=await saveAsset(chat,bytes,{name,mimeType,imageOnly:false});
    attachments.push({...asset,name,mimeType});
  }
  for(const node of body.selection.nodes){
    const match=typeof node.previewDataUrl==='string'?node.previewDataUrl.match(/^data:(image\/png);base64,([A-Za-z0-9+/=]+)$/):null;
    if(!match)continue;
    const bytes=Buffer.from(match[2],'base64');
    if(total+bytes.length>16*1024*1024)continue;
    total+=bytes.length;
    const asset=await saveAsset(chat,bytes,{name:node.name+'.png'});
    selectionImages.push({nodeId:node.id,assetId:asset.id,path:asset.path});
  }
  return {attachments,selectionImages};
}
