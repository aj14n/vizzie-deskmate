import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { saveReplyAsset, readStoredAsset, saveAsset, publishImage, assetBytes, prepareInputs, saveInputs } from '../bridge/doubao-assets.js';

async function captureInputs(chat, body) {
  return saveInputs(chat, prepareInputs(chat, body));
}

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3ioAAAAASUVORK5CYII=','base64');

async function fileChat(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-assets-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true }));
  return { cwd };
}

test('selected image is retained independently of source and can be read after metadata restore', async t => {
  const chat = await fileChat(t);
  const node = { id: '1:2', name: 'reference', previewDataUrl: 'data:image/png;base64,' + png.toString('base64') };
  const { selectionImages: [image] } = await captureInputs(chat, { selection: { nodes: [node] } });
  assert.equal(image.nodeId, node.id);
  assert.deepEqual((await assetBytes(JSON.parse(JSON.stringify(chat)), image.assetId)).bytes, png);
  assert.equal((await saveAsset(chat, png)).id, image.assetId);
  await assert.rejects(assetBytes({ cwd: chat.cwd, assets: {} }, image.assetId), /未找到/);
});

test('output publishing rejects outside paths and symlinks and detects altered retained data', async t => {
  const chat = await fileChat(t), other = await fileChat(t);
  const outside = path.join(other.cwd, 'outside.png');
  const link = path.join(chat.cwd, 'link.png');
  await fs.writeFile(outside, png);
  await fs.symlink(outside, link);
  for (const file of [outside, link]) await assert.rejects(publishImage(chat, file), /会话工作目录/);
  await fs.writeFile(path.join(chat.cwd, 'poster.png'), png);
  const asset = await publishImage(chat, 'poster.png');
  await fs.writeFile(asset.path, 'damaged');
  await assert.rejects(assetBytes(chat, asset.id), /已变化/);
  await assert.rejects(saveAsset(chat, Buffer.from('not an image')), /有效/);
});

test('an invalid PNG claim is rejected without rejecting other explicit file formats', async t => {
  const chat = await fileChat(t);
  const selection = { nodes: [] };
  const format = (name, mimeType, value) => ({ name, mimeType, data: Buffer.from(value).toString('base64') });
  const invalid = format('invalid.png', 'image/png', 'arbitrary bytes');
  await assert.rejects(captureInputs(chat, { selection, attachments: [invalid] }), /有效/);
  const attachments = [format('drawing.svg', 'image/svg+xml', '<svg/>'), format('notes.txt', 'text/plain', '<svg/>')];
  const captured = await captureInputs(chat, { selection, attachments });
  assert.deepEqual(captured.attachments.map(({ name, mimeType }) => [name, mimeType]), [
    ['drawing.svg', 'image/svg+xml'], ['notes.txt', 'text/plain'],
  ]);
  assert.deepEqual(Object.keys(chat.assets), [captured.attachments[0].id]);
});

test('resubmitting an attachment or preview repairs a missing or changed asset at full quota', async t => {
  const chat = await fileChat(t);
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

test('only an explicit upload makes retained reply bytes eligible as input', async t => {
  const chat = await fileChat(t);
  const [first, second] = await Promise.all(['example.txt', 'copy.csv'].map(name => saveReplyAsset(chat, name, png)));
  assert.equal(first.path, second.path);
  assert.equal((await fs.readdir(path.join(chat.cwd, 'assets'))).length, 1);
  await assert.rejects(assetBytes(chat, first.id));
  const [uploaded] = (await captureInputs(chat, {
    attachments: [{ name: 'poster.png', data: png.toString('base64') }], selection: { nodes: [] },
  })).attachments;
  assert.equal(uploaded.name, 'poster.png');
  assert.equal(uploaded.mimeType, 'image/png');
  assert.equal(uploaded.id, first.id);
  assert.equal((await assetBytes(chat, first.id)).asset.mimeType, 'image/png');
  assert.equal(Object.keys(chat.assets).length, 1);
});

test('file downloads retain the export size allowance and share the per-chat quota', async t => {
  const chat = await fileChat(t);
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 1, 41);
  chat.assets = { prior: { bytes: 256 * 1024 * 1024 - bytes.length } };
  const [first, duplicate] = await Promise.all(['report.bin', 'duplicate.bin'].map(name => saveReplyAsset(chat, name, bytes)));
  assert.equal(first.id, duplicate.id);
  assert.deepEqual((await readStoredAsset(chat, first.id)).bytes, bytes);
  await assert.rejects(saveReplyAsset(chat, 'overflow.txt', Buffer.from('x')), /256 MB/);
});
