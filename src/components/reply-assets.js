import { CONNECTOR_PORT } from '../doubao-plugin-config.js';

export function fileExtension(name) {
  return name.includes('.') ? name.split('.').at(-1).toUpperCase().slice(0, 4) : 'FILE';
}

export function formatBytes(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB';
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// Only try the separately published copy when the original asset is unavailable.
export async function fetchReplyAsset(chatId, token, route, fallback, signal = undefined) {
  const base = `http://localhost:${CONNECTOR_PORT}/chats/${chatId}/`;
  const options = { headers: { Authorization: 'Bearer ' + token }, signal };
  const response = await fetch(base + route, options);
  if (fallback && [400, 404].includes(response.status)) return fetch(base + 'files/' + fallback, options);
  return response;
}
