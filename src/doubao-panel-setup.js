import { setupChallenge, claimSetup, validSetup } from './doubao-onboarding.js';

const helper = 'http://localhost:4324';
const options = { credentials:'omit', redirect:'error' };

export async function setupRoute(service) {
  if (service?.product === 'vizzie-deskmate' && service.panelSetup === 1) return 'connector';
  try {
    const response = await fetch(helper + '/health',{...options,signal:AbortSignal.timeout(1800)});
    const info = await response.json();
    if (response.ok && info.product === 'vizzie-setup' && info.protocol === 1) return 'helper';
  } catch { /* No installation yet. */ }
}

// Stay with the original approver even when installation starts a new service.
// Only the connector receives the one-time verifier.
export function watchPanel(base, setup, progress, connected, pairing) {
  const endpoint = setup.panel === 'connector' ? base : helper;
  const paired = endpoint === base && pairing;
  const challenge = setupChallenge(setup);
  const headers = paired ? {Authorization:'Bearer ' + pairing, 'X-Vizzie-Setup':challenge} : {Authorization:'Panel ' + challenge};
  let stopped = false, request;
  const assistant = setup.panel === 'assistant';
  const slowAfter = Date.now() + 300000;
  let timer, started = false, ready = assistant, misses = 0;
  const current = () => !stopped && validSetup(setup);
  const command = (action,signal) => fetch(endpoint + '/setup/panel/' + action, {
    ...options,method:'POST',headers,signal,
  });
  async function poll() {
    if (!current()) return progress({phase:'expired'});
    request = new AbortController();
    const timeout = setTimeout(() => request.abort(),3500);
    try {
      if (!ready) {
        const response = await command(started ? 'status' : 'start',request.signal);
        const result = await response.json();
        if (stopped) return;
        if (!current()) return progress({phase:'expired'});
        if (response.status === 409) return progress({phase:'busy'});
        if (!response.ok) return progress({phase:'failed'});
        started = true;
        if (paired && result.phase === 'connected') return connected(pairing);
        if (result.phase === 'ready') {
          ready = true;
          progress({phase:'preparing'});
        } else if (result.phase === 'confirm' && /^[0-9]{6}$/.test(result.number) ||
                   result.phase === 'scan' && typeof result.image === 'string' && result.image.length < 6000000 ||
                   result.phase === 'preparing') progress(result);
        else return progress({phase:['expired','cancelled'].includes(result.phase) ? result.phase : 'failed'});
      }
      if (ready) {
        const token = await claimSetup(base,setup,request.signal);
        if (token && current()) return connected(token);
      }
      misses = 0;
    } catch {
      if (!stopped && !assistant && (started || setup.panel !== 'install') && ++misses >= 4) return progress({phase:'failed'});
    } finally {
      clearTimeout(timeout);
      request = undefined;
    }
    if (!stopped) {
      const interval = started ? 900 : assistant && Date.now() > slowAfter ? 30000 : 2000;
      timer = setTimeout(poll,interval);
    }
  }
  void poll();
  return (cancel = false) => {
    clearTimeout(timer);
    stopped = true;
    request?.abort();
    if (cancel && !assistant) void command('cancel',AbortSignal.timeout(1500)).catch(() => {});
  };
}
