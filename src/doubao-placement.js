import { makeId } from './utils';

// Acknowledgements are routed here only after the panel authenticates its host.
const pending = new Map();

export function receivePlacement(message) {
  const entry = pending.get(message.requestId);
  if (!entry) return;
  pending.delete(message.requestId);
  clearTimeout(entry.timer);
  if (message.error) entry.reject(Error(message.error));
  else entry.resolve(message);
}

export function requestPlacement(sendNative, request) {
  const requestId = makeId();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(requestId);
      reject(Error('未收到画布回执，请检查画布后重试。'));
    }, 15000);
    pending.set(requestId, { resolve, reject, timer });
    try {
      sendNative({ ...request, type: 'place-image', requestId });
    } catch (error) {
      pending.delete(requestId);
      clearTimeout(timer);
      reject(error);
    }
  });
}
