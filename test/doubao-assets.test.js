import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { saveAsset, publishImage, assetBytes, prepareInputs, saveInputs } from '../bridge/doubao-assets.js';

async function captureInputs(chat, body) {
  return saveInputs(chat, prepareInputs(chat, body));
}

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=','base64');
test('selected image is retained independently of source and can be read after metadata restore',async()=>{
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'vd-assets-'));try{const chat={cwd};const input={selection:{nodes:[{id:'1:2',name:'reference',previewDataUrl:'data:image/png;base64,'+png.toString('base64')}]}};const captured=await captureInputs(chat,input);assert.equal(captured.selectionImages[0].nodeId,'1:2');assert.deepEqual((await assetBytes(JSON.parse(JSON.stringify(chat)),captured.selectionImages[0].assetId)).bytes,png);assert.equal((await saveAsset(chat,png)).id,captured.selectionImages[0].assetId);await assert.rejects(assetBytes({cwd,assets:{}},captured.selectionImages[0].assetId));}finally{await fs.rm(cwd,{recursive:true,force:true});}
});
test('output publishing rejects outside/symlink paths and detects altered retained data',async()=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'vd-asset-scope-'));try{const cwd=path.join(root,'workspace');await fs.mkdir(cwd);const outside=path.join(root,'outside.png');await fs.writeFile(outside,png);const link=path.join(cwd,'link.png');await fs.symlink(outside,link);const chat={cwd};await assert.rejects(publishImage(chat,link),/会话工作目录/);const asset=await saveAsset(chat,png);await fs.writeFile(asset.path,'damaged');await assert.rejects(assetBytes(chat,asset.id),/已变化/);await assert.rejects(saveAsset(chat,Buffer.from('not an image')),/有效/);}finally{await fs.rm(root,{recursive:true,force:true});}
});

test('an invalid PNG claim is rejected without rejecting other explicit file formats',async()=>{
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'vd-attachment-formats-'));
  try{
    const chat={cwd};
    const selection={nodes:[]};
    const format=(name,mimeType,value)=>({name,mimeType,data:Buffer.from(value).toString('base64')});
    await assert.rejects(captureInputs(chat,{selection,attachments:[format('invalid.png','image/png','arbitrary bytes')]}),/有效/);
    const attachments=[
      format('drawing.svg','image/svg+xml','<svg/>'),
      format('notes.txt','text/plain','<svg/>'),
    ];
    const captured=await captureInputs(chat,{selection,attachments});
    assert.deepEqual(captured.attachments.map(({name,mimeType})=>({name,mimeType})),attachments.map(({name,mimeType})=>({name,mimeType})));
    assert.deepEqual(Object.keys(chat.assets),[captured.attachments[0].id]);
  }finally{
    await fs.rm(cwd,{recursive:true,force:true});
  }
});

test('resubmitting an attachment or preview repairs a missing or changed asset at full quota', async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-repair-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  const chat = { cwd };
  const data = png.toString('base64');
  const attachment = { attachments: [{ name: 'input.png', data }], selection: { nodes: [] } };
  const preview = { selection: { nodes: [{ id: '1:1', name: 'Frame', previewDataUrl: 'data:image/png;base64,' + data }] } };
  const [original] = (await captureInputs(chat, attachment)).attachments;
  chat.assets.prior = { bytes: 256 * 1024 * 1024 - png.length };
  await fs.unlink(original.path);
  const [restored] = (await captureInputs(chat, attachment)).attachments;
  assert.deepEqual(await fs.readFile(restored.path), png);
  await fs.writeFile(restored.path, Buffer.alloc(png.length));
  const [repaired] = (await captureInputs(chat, preview)).selectionImages;
  assert.equal(repaired.assetId, original.id);
  assert.deepEqual(await fs.readFile(repaired.path), png);
  assert.equal((await assetBytes(chat, original.id)).asset.path, repaired.path);
  assert.equal(Object.keys(chat.assets).length, 2);
});
