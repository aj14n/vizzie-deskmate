import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runtime } from './doubao-canvas-fixture.js';
import { exportSettings } from '../src/doubao-export.js';
import { CanvasExports } from '../bridge/doubao-canvas-exports.js';
import { EXPORT_CHUNK_BYTES, MAX_EXPORT_BYTES } from '../bridge/doubao-operation-contract.js';
import { assetBytes, saveReplyAsset } from '../bridge/doubao-assets.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';

const node={id:'1:3',width:3000,height:2000};

test('native exports preserve format, sizing, color and SVG options',()=>{
  assert.deepEqual(exportSettings(node,{}),{format:'PNG',constraint:{type:'SCALE',value:1}});
  assert.deepEqual(exportSettings(node,{format:'JPG',scale:2,colorProfile:'SRGB',contentsOnly:false}),
    {format:'JPG',constraint:{type:'SCALE',value:2},colorProfile:'SRGB',contentsOnly:false});
  for(const type of ['WIDTH','HEIGHT'])assert.deepEqual(exportSettings(node,{constraint:{type,value:4096}}),{format:'PNG',constraint:{type,value:4096}});
  assert.deepEqual(exportSettings(node,{format:'SVG',svgOutlineText:false,svgIdAttribute:true,svgSimplifyStroke:false}),
    {format:'SVG',svgOutlineText:false,svgIdAttribute:true,svgSimplifyStroke:false});
  assert.deepEqual(exportSettings(node,{format:'PDF',useAbsoluteBounds:true}),{format:'PDF',useAbsoluteBounds:true});
});

test('unsupported formats and unsafe or contradictory settings fail before calling Figma',()=>{
  for(const op of [{format:'constructor'},{format:'WEBP'},{scale:0},{scale:NaN},{scale:Infinity},{scale:'2'},
    {scale:2,constraint:{type:'WIDTH',value:100}},{constraint:{type:'HEIGHT',value:-1}},
    {constraint:{type:'SCALE',value:1,extra:true}},{format:'PDF',scale:1},{format:'SVG',constraint:{type:'WIDTH',value:100}},
    {format:'JPG',svgOutlineText:true},{contentsOnly:'false'},{colorProfile:'CMYK'},
    {constraint:{type:'WIDTH',value:20000}},{scale:4}])assert.throws(()=>exportSettings(node,op));
});

async function fixture(t,format='PDF',nodeId=node.id){
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'vd-export-'));
  const chat={cwd};let active=true;
  const transfer=new CanvasExports(chat,[{op:'export',nodeId,format}],()=>active);
  t.after(async()=>{await transfer.close();await fs.rm(cwd,{recursive:true,force:true});});
  return {chat,transfer,cancel:()=>{active=false;},message:(bytes,offset=0,total=bytes.length)=>({index:0,offset,total,nodeId,format,data:bytes.toString('base64')})};
}

test('a native export over 8 MB streams in bounded chunks and survives metadata restore',async t=>{
  const r=runtime({async receive(chunk) {
    const ack=await transfer.receive(chunk);
    if (chunk.offset+EXPORT_CHUNK_BYTES<chunk.total) assert.deepEqual(ack,{});
    return ack;
  }});
  const frame=Object.assign(r.create('FRAME'),{width:3000,height:2000});
  const {chat,transfer}=await fixture(t,'JPG',frame.id);
  const data=Buffer.alloc(9*1024*1024+17,65);
  data.set([255,216,255]);
  const settings={format:'JPG',constraint:{type:'WIDTH',value:6000},colorProfile:'SRGB'};
  const exportFrame=()=>r.host.ui.onmessage(r.message([{op:'export',nodeId:frame.id,...settings}]));
  frame.exportAsync=async options=>{assert.deepEqual(options,settings);return data;};
  await exportFrame();
  const chunks=r.sent.filter(m=>m.type==='canvas_export_chunk'), reply=r.sent.at(-1);
  assert.ok(chunks.length>1 && chunks.every(m=>Buffer.from(m.data,'base64').length<=EXPORT_CHUNK_BYTES));
  assert.deepEqual(Buffer.concat(chunks.map(m=>Buffer.from(m.data,'base64'))),data);
  assert.equal(reply.error,undefined);
  assert.ok(JSON.stringify(reply).length<1024);
  const {asset}=reply.result.results[0];
  assert.equal(asset.name,'Figma-'+frame.id.replace(':','-')+'.jpg');
  assert.equal(asset.id,createHash('sha256').update(data).digest('hex'));
  assert.equal(asset.mimeType,'image/jpeg');
  assert.equal(asset.bytes,data.length);
  assert.deepEqual(await fs.readFile(asset.path),data);
  assert.deepEqual((await assetBytes(JSON.parse(JSON.stringify(chat)),asset.id)).bytes,data);
  await fs.writeFile(asset.path,'changed');
  await assert.rejects(assetBytes(chat,asset.id),/已变化/);
  for (const length of [0,MAX_EXPORT_BYTES+1]) {
    frame.exportAsync=async()=>({length});
    await exportFrame();
    assert.match(r.sent.at(-1).error,/64 MB/);
  }
});

test('all native formats retain their actual bytes and MIME types',async t=>{
  for(const [format,content,mimeType] of [
    ['PNG',Buffer.from([137,80,78,71,13,10,26,10,0]),'image/png'],
    ['PDF',Buffer.from('%PDF-1.7'),'application/pdf'],
    ['SVG',Buffer.from('<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"><text>设计</text></svg>'),'image/svg+xml'],
  ])await t.test(format,async t=>{
    const {transfer,message}=await fixture(t,format);
    const {asset}=await transfer.receive(message(content));
    assert.equal(asset.mimeType,mimeType);
    assert.equal(asset.name,'Figma-1-3.'+format.toLowerCase());
    assert.deepEqual(await fs.readFile(asset.path),content);
  });
});

const pdfChunk=Buffer.alloc(EXPORT_CHUNK_BYTES,65);
pdfChunk.write('%PDF-1.7');

test('cancel, invalid offsets and swapped identities remove partial files without registering an artifact',async t=>{
  // Two full chunks keep the byte length valid even if the offset or total is wrong.
  const total=2*pdfChunk.length;
  for(const [fault,change] of Object.entries({
    cancel:{},offset:{offset:0},node:{nodeId:'1:4'},format:{format:'SVG'},size:{total:total+1},
    length:{data:pdfChunk.subarray(0,-1).toString('base64')},
  }))await t.test(fault,async t=>{
    const {chat,transfer,message,cancel}=await fixture(t);
    await transfer.receive(message(pdfChunk,0,total));
    if(fault==='cancel')cancel();
    const tail={...message(pdfChunk,pdfChunk.length,total),...change};
    await assert.rejects(transfer.receive(tail));
    await transfer.close();
    assert.deepEqual(await fs.readdir(path.join(chat.cwd,'assets')),[]);
    assert.equal(chat.assets,undefined);
  });
});

test('concurrent transfers reserve the conversation quota and release it on cancellation',async t=>{
  const {chat,transfer,message}=await fixture(t);
  chat.assets={prior:{bytes:256*1024*1024-MAX_EXPORT_BYTES}};
  const other=new CanvasExports(chat,[{op:'export',nodeId:'1:3',format:'PDF'}],()=>true);
  t.after(()=>other.close());
  await transfer.receive(message(pdfChunk,0,MAX_EXPORT_BYTES));
  await assert.rejects(other.receive(message(pdfChunk,0,MAX_EXPORT_BYTES)),/256 MB/);
  await assert.rejects(saveReplyAsset(chat,'brief.txt',Buffer.from('sample')),/256 MB/);
  await transfer.close();
  await other.receive(message(pdfChunk,0,MAX_EXPORT_BYTES));
});

test('incomplete and oversized exports cannot be published as completed files',async t=>{
  const {chat,transfer,message}=await fixture(t);
  await assert.rejects(transfer.receive(message(pdfChunk,0,MAX_EXPORT_BYTES+1)),/无效/);
  await assert.rejects(transfer.receive(message(Buffer.from('<svg/>'))),/格式不一致/);
  assert.equal(chat.assets,undefined);
});

test('export downloads survive terminal replies without being mistaken for image previews or local file declarations',()=>{
  const asset={id:'a'.repeat(64),name:'Figma-1-3.svg',path:'/workspace/assets/file.svg',mimeType:'image/svg+xml'};
  const events=[{kind:'user',data:{text:'Export'},requestId:'turn'},
    {kind:'export',data:asset,requestId:'turn'},{kind:'finished',data:{state:'done'},requestId:'turn'}];
  const [reply]=doubaoReplies(events,'done');
  assert.deepEqual(reply.exports,[asset]);assert.deepEqual(reply.images,[]);assert.deepEqual(reply.fileReferences,[]);
});
