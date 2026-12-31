import { assetBytes } from './doubao-assets.js';
import { listReplyFiles, readReplyFile } from './doubao-reply-files.js';

export async function readChat({ store, history, chat, resource, params, res, send }) {
  if (!resource || resource === 'events') {
    const older = resource && params.has('before');
    const cursor = Number(params.get(older ? 'before' : 'after'));
    if (!Number.isSafeInteger(cursor) || cursor < 0) return send(400, { error: '消息位置无效。' });
    if (older) return send(200, store.page(chat, cursor));
    const from = Number(params.get('from')), through = Number(params.get('through'));
    const loaded = Number.isSafeInteger(from) && from > 0 && Number.isSafeInteger(through) && through >= from
      ? { from, through } : undefined;
    if (!resource || !cursor) history.schedule(chat);
    return send(200, resource
      ? store.updates(chat, cursor, loaded)
      : store.snapshot(chat, params.get('requestId'), cursor, loaded));
  }
  if (resource === 'files') return send(200, await listReplyFiles(store.root, chat));
  const file = resource.match(/^(?:assets|files\/([a-f0-9-]{36}))\/([a-f0-9]{64})$/i);
  if (!file) return send(404, { error: '入口不存在。' });
  const [, requestId, digest] = file;
  const { asset, bytes } = requestId
    ? { bytes: await readReplyFile(store.root, chat, requestId, digest) }
    : await assetBytes(chat, digest);
  if (!bytes) return send(404, { error: '本轮交付文件已变化或无法读取。' });
  res.writeHead(200, {
    'Content-Type': asset?.mimeType || 'application/octet-stream',
    'Content-Length': bytes.length,
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(!asset || asset.exported ? { 'Content-Disposition': 'attachment' } : {}),
  });
  res.end(bytes);
}
