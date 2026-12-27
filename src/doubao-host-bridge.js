import { MAX_INPUT_BYTES } from '../bridge/doubao-operation-contract.js';
import { PLUGIN_ID } from './doubao-plugin-config.js';
import { makeId } from './utils.ts';

// The nonce authenticates the first host response. Every later message must
// come from the same parent frame and origin, including placement receipts.
export function createHostBridge(receive) {
  const panelId = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
  const pending = new Map();
  let sender;

  function send(message) {
    parent.postMessage({ pluginId: PLUGIN_ID, pluginMessage: message }, 'https://www.figma.com');
  }

  function handle(event) {
    const message = event.data?.pluginMessage;
    if (!message) return;
    if (message.type === 'init') {
      if (sender || message.requestId !== panelId) return;
      sender = { source: event.source, origin: event.origin };
    } else if (!sender || event.source !== sender.source || event.origin !== sender.origin) return;
    const request = pending.get(message.requestId);
    if (request && request.reply === message.type) request.resolve(message);
    else receive(message);
  }

  async function request(message, reply, signal) {
    const { requestId } = message;
    let expire;
    try {
      const result = await new Promise(resolve => {
        expire = () => resolve();
        const timer = signal ? undefined : setTimeout(expire, 15000);
        pending.set(requestId, { reply, resolve, timer });
        signal?.addEventListener('abort', expire);
        send(message);
      });
      if (result?.error) throw Error(result.error);
      return result;
    } finally {
      signal?.removeEventListener('abort', expire);
      clearTimeout(pending.get(requestId)?.timer);
      pending.delete(requestId);
    }
  }

  function readPairing(signal) {
    return request({ type: 'read-pairing', requestId: makeId() }, 'pairing', signal);
  }

  async function snapshot(previewBudget = MAX_INPUT_BYTES, requestId = makeId(), chatId, detached = false, linksOnly = false) {
    const result = await request({ type: 'snapshot', requestId, previewBudget, chatId, detached, ...(linksOnly && { linksOnly }) }, 'snapshot');
    if (!result) throw Error('未能读取 Figma 选区，消息未发送。请回到画布后再发送。');
    return result.selection;
  }

  async function requestPlacement(input) {
    const result = await request({ ...input, type: 'place-image', requestId: makeId() }, 'placement-result');
    if (result) return result;
    // A slow placement may already have reached the canvas. Locate the
    // indexed layer via the same queue, never resubmit the image.
    const { action, fileKey, chatId, assetId } = input;
    if (action !== 'place') throw Error('暂时无法定位图片，请重新连接画布。');
    return requestPlacement({ action:'locate', fileKey, chatId, assetId });
  }

  function mount() {
    window.addEventListener('message', handle);
    send({ type: 'init', requestId: panelId });
    return () => {
      window.removeEventListener('message', handle);
      for (const request of pending.values()) clearTimeout(request.timer);
      pending.clear();
    };
  }

  return { panelId, send, readPairing, snapshot, requestPlacement, mount };
}
