// Optional build-time observer, scoped to a single panel. The default bundle
// has no listener. Never forward a journal, draft or connector payload.
export const panelObserver = null;

export function observeJournal(journal, requestId) {
  if (!journal) return;
  if (Array.isArray(journal.refreshed)) journal.refreshed.forEach(observeReceipt);
  if (Array.isArray(journal.events)) journal.events.forEach(observeReceipt);
  const receipt = requestId && journal.requests?.[requestId];
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt) || !panelObserver?.owns(requestId)) return;
  if (Array.isArray(receipt.events)) receipt.events.forEach(observeReceipt);
  // A restart can settle an interrupted request without a finished event.
  // Only the request's own receipt is authoritative, never the chat status.
  panelObserver.accept(requestId);
  panelObserver.finish(requestId, receipt.state);
}

export function observeReceipt(event) {
  if (!event || !panelObserver?.owns(event.requestId)) return;
  const { requestId, kind, data } = event;
  if (kind === 'user' || kind === 'started') panelObserver.accept(requestId);
  if (kind === 'canvas_started' && data?.writes === true) panelObserver.writeStarted(requestId, data.callId);
  if (kind === 'canvas_finished' && data?.state === 'done' && data.result && !data.notApplied && !data.error && data.writes !== false) {
    panelObserver.writeConfirmed(requestId, data.callId);
  }
  if (kind === 'finished') {
    panelObserver.finish(requestId, data?.state, data?.timedOut === true, data?.rejected === true);
  }
}
