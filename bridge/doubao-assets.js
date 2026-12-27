import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { isUtf8 } from 'node:buffer';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { MAX_ASSET_BYTES, MAX_INPUT_BYTES, MAX_EXPORT_BYTES } from './doubao-operation-contract.js';

const MAX_CHAT_BYTES = 256 * 1024 * 1024;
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
export function imageType(bytes, fallback){
  if(bytes.length>=24&&bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))return'image/png';
  if(bytes.length>3&&bytes[0]===255&&bytes[1]===216&&bytes[2]===255)return'image/jpeg';
  if(bytes.length>12&&bytes.toString('ascii',0,4)==='RIFF'&&bytes.toString('ascii',8,12)==='WEBP')return'image/webp';
  if (fallback && !imageExtensions[fallback]) return fallback;
  throw Error('图片需要有效的 PNG、JPEG 或 WebP 文件。');
}
function prepareAsset(bytes, { name = 'image.png', imageOnly = true, mimeType } = {}) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_ASSET_BYTES) throw Error('单个附件需要在 8 MB 以内。');
  const type = imageType(bytes, imageOnly ? undefined : assetMimeType(mimeType));
  const id = createHash('sha256').update(bytes).digest('hex');
  return { id, bytes, name: String(name).slice(0, 160), mimeType: type };
}

// Canvas exports stream in while other files may be published in the same chat.
const reservations = new WeakMap();
function checkCapacity(chat, bytes) {
  if (!bytes) return;
  const used = Object.values(chat.assets || {}).reduce((n, asset) => n + asset.bytes, 0);
  if (used + (reservations.get(chat) || 0) + bytes > MAX_CHAT_BYTES) throw Error('此会话附件超过 256 MB，请新建会话。');
}

export function reserveAssetBytes(chat, bytes) {
  checkCapacity(chat, bytes);
  reservations.set(chat, (reservations.get(chat) || 0) + bytes);
  return () => reservations.set(chat, reservations.get(chat) - bytes);
}

export async function assetFolder(chat, create = false) {
  const folder = path.join(chat.cwd, 'assets');
  if (create) await fs.mkdir(folder, { recursive: true, mode: 0o700 });
  if ((await fs.realpath(folder)) !== path.join(await fs.realpath(chat.cwd), 'assets')) {
    throw Error('附件目录不可用。');
  }
  return folder;
}

// The bytes have one owner per chat. An upload can promote a retained reply
// to an attachment, but a download must never downgrade an existing image.
async function storeAsset(chat, { id, name, mimeType, bytes, replyOnly }, transfer) {
  const previous = chat.assets?.[id] && (await readStoredAsset(chat, id).catch(() => null))?.asset;
  const asset = { id, name, mimeType, bytes: transfer?.total ?? bytes.length };
  if (replyOnly) asset.replyOnly = true;
  if (transfer) asset.exported = true;
  if (previous) {
    if (!transfer && (!previous.replyOnly || replyOnly)) return previous;
    if (transfer) await fs.rm(transfer.temporary, { force: true });
    return { ...asset, path: previous.path };
  }

  const extension = path.extname(name);
  const ext = imageExtensions[mimeType] || (/^\.[a-zA-Z0-9]{1,12}$/.test(extension) ? extension : '.bin');
  const folder = await assetFolder(chat, true);
  const temporary = transfer?.temporary ?? path.join(folder, '.' + randomUUID());
  const file = path.join(folder, id + (transfer ? '-' + randomUUID() : '') + ext);
  try {
    if (!transfer) await fs.writeFile(temporary, bytes, { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
    // A revoked stream may discard only its own unpublished directory entry.
    if (transfer) transfer.temporary = file;
    return { ...asset, path: file };
  } catch (error) {
    await fs.rm(temporary, { force: true });
    throw error;
  }
}

// Only publication is serialized. It takes over any outstanding stream reservation.
const publishing = new WeakMap();
export function publishAsset(chat, file, transfer) {
  const write = (publishing.get(chat) || Promise.resolve()).then(async () => {
    const release = transfer?.release ?? reserveAssetBytes(chat, chat.assets?.[file.id] ? 0 : file.bytes.length);
    if (transfer) transfer.release = null;
    try {
      const asset = await storeAsset(chat, file, transfer);
      transfer?.check();
      (chat.assets ??= {})[file.id] = asset;
      return asset;
    } finally {
      release();
    }
  });
  publishing.set(chat, write.catch(() => {}));
  return write;
}

export async function saveAsset(chat, bytes, options) {
  return publishAsset(chat, prepareAsset(bytes, options));
}

// Ordinary downloads are not eligible as prompt attachments or canvas images.
export async function saveReplyAsset(chat, name, bytes) {
  if (!bytes?.length || bytes.length > MAX_EXPORT_BYTES) throw Error('请提供本会话工作目录内有效的成品文件，单个文件不超过 64 MB。');
  const id = createHash('sha256').update(bytes).digest('hex');
  return publishAsset(chat, { id, name, mimeType: 'application/octet-stream', bytes, replyOnly: true });
}
async function registerImage(chat, file, relativeOnly) {
  if (typeof file !== 'string' || !file.trim()) throw Error('缺少图片路径。');
  const invalid = '请先把生成图片保存到本会话工作目录，使用相对路径，不要使用外部链接。';
  if (relativeOnly && (path.isAbsolute(file) || /[\\:\0]/.test(file) || file.split('/').includes('..'))) {
    throw Error(invalid);
  }
  let bytes, real;
  try {
    const cwd = await fs.realpath(chat.cwd);
    const target = path.resolve(cwd,file);
    real = await fs.realpath(target);
    if (!real.startsWith(cwd + path.sep) || (relativeOnly && real !== target)) throw Error(invalid);
    bytes = await readAssetPath(real, MAX_ASSET_BYTES, relativeOnly);
  } catch { throw Error(invalid); }
  if(!bytes)throw Error('图片文件无效或超过 8 MB。');
  const name=path.basename(real).slice(0,160);
  const asset=await saveAsset(chat,bytes,{name});
  return {asset:{...asset,name},bytes};
}

export async function publishImage(chat, file) {
  return (await registerImage(chat, file, false)).asset;
}

export async function canvasImage(chat, { path, assetId }) {
  if (path !== undefined) return registerImage(chat, path, true);
  const image = await assetBytes(chat, assetId);
  if (image.bytes.length > MAX_ASSET_BYTES) throw Error('放入画布的图片不能超过 8 MB，请先用本地工具缩小图片。');
  imageType(image.bytes);
  return image;
}
export async function assetBytes(chat,id){
  const asset = chat.assets?.[id];
  if (!asset || asset.replyOnly) throw Error('此会话中未找到图片。');
  return readStoredAsset(chat,id);
}

export function storedAsset(chat, id, folder) {
  const asset=chat.assets?.[id];if(!asset||!(/^[a-f0-9]{64}$/.test(id)))throw Error('此会话中未找到图片。');
  const filename=path.basename(asset.path);
  if(asset.path!==path.join(folder,filename)||!filename.startsWith(id)||
      !/^(?:-[a-f0-9-]{36})?\.[a-zA-Z0-9]{1,12}$/.test(filename.slice(id.length)))throw Error('本地附件已变化，请重新上传。');
  return asset;
}

export async function readStoredAsset(chat,id){
  const asset = storedAsset(chat, id, await assetFolder(chat));
  const bytes=await readAssetPath(asset.path,asset.exported||asset.replyOnly?MAX_EXPORT_BYTES:MAX_ASSET_BYTES);
  if(!bytes||createHash('sha256').update(bytes).digest('hex')!==id)throw Error('本地附件已变化，请重新上传。');
  return{asset,bytes};
}
export async function readAssetPath(file, maxBytes = MAX_ASSET_BYTES, requireSingleLink = false) {
  const handle = await fs.open(file,readFlags);
  try {
    const stat = await handle.stat();
    if (requireSingleLink && stat.nlink !== 1) return null;
    return await readBoundedAsset(handle,stat,maxBytes);
  } finally { await handle.close(); }
}
// Validate the whole batch before accepting a turn. Only storage deduplicates bytes.
export function prepareInputs(chat, body) {
  const files = [];
  let total = 0;
  for (const attachment of body.attachments || []) {
    const data = attachment?.data;
    if (typeof data !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
        data.length % 4 === 1 || (data.endsWith('=') && data.length % 4)) throw Error('附件数据无效。');
    const bytes = Buffer.from(data, 'base64');
    total += bytes.length;
    if (total > MAX_INPUT_BYTES) throw Error('本轮附件总量超过 16 MB。');
    const name = typeof attachment.name === 'string' && attachment.name
      ? attachment.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 160) : 'attachment';
    files.push(prepareAsset(bytes, { name, mimeType: attachment.mimeType, imageOnly: false }));
  }
  for (const node of body.selection.nodes) {
    const match = typeof node.previewDataUrl === 'string' && node.previewDataUrl.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    if (!match) continue;
    const bytes = Buffer.from(match[1], 'base64');
    if (total + bytes.length > MAX_INPUT_BYTES) continue;
    total += bytes.length;
    files.push({ ...prepareAsset(bytes, { name: node.name + '.png' }), nodeId: node.id });
  }
  const added = new Map();
  for (const { id, bytes } of files) if (!chat.assets?.[id]) added.set(id, bytes.length);
  checkCapacity(chat, Array.from(added.values()).reduce((sum, size) => sum + size, 0));
  return files;
}

export async function saveInputs(chat, files) {
  const attachments = [], selectionImages = [];
  const saved = {};
  for (const file of files) {
    const { id, name, mimeType, nodeId } = file;
    const asset = saved[id] ??= await storeAsset(chat, file);
    if (nodeId !== undefined) selectionImages.push({ nodeId, assetId: id, path: asset.path });
    else attachments.push({ ...asset, name, mimeType });
  }
  if (files.length) Object.assign(chat.assets ??= {}, saved);
  return { attachments, selectionImages };
}

// Native file references are decoded as UTF-8 in one shared 64 KiB budget.
// Other formats are links to the actual bytes in this session, never prompt text.
export async function attachmentBlocks(chat, attachments, resources) {
  const blocks = [];
  let remaining = 65536;
  for (const { id, name, mimeType } of attachments) {
    const { asset, bytes } = await assetBytes(chat, id);
    const textual = mimeType.startsWith('text/') || mimeType === 'application/json' ||
      mimeType === 'application/octet-stream' && /\.(?:txt|md|csv|tsv|json)$/i.test(name);
    let uri = 'attachment:assets/' + path.basename(asset.path);
    if (textual && bytes.length <= remaining && !bytes.includes(0) && isUtf8(bytes)) {
      remaining -= bytes.length;
      resources.set(asset.path, id);
      resources.set(await fs.realpath(asset.path), id);
      uri = pathToFileURL(asset.path).href;
    }
    // Some hosts render names as Markdown link labels. Keep the original in history.
    const label = name.replace(/[^\p{L}\p{M}\p{N} ._-]/gu, ' ').replace(/\.{2,}/g, ' ').trim();
    blocks.push({ type: 'resource_link', uri, name: label || 'attachment', mimeType });
  }
  return blocks;
}
