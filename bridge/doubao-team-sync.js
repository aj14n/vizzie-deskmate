import { setTimeout as delay } from 'node:timers/promises';

const greetingDelayMs = 5_000;
const syncWindowMs = 40_000;

function unsettled(team) {
  return team.nativeUpdates && !team.packages.length &&
    (team.status === 'missing' && !team.issue ||
      team.status === 'unavailable' && (!team.issue || team.issue === 'syncing'));
}

// Only an explicitly approved compatibility retry may start a prompt. The CLI can persist enterprise
// records several seconds after session/new, independently of its text response.
export async function syncTeamSkills({ client, cwd, readTeam, checkAccount, signal, allowGreeting = false, wait = delay }) {
  let activeSession, disconnected = false, closing;
  function close() {
    if (closing) return closing;
    if (activeSession) {
      try { client.cancel(activeSession); } catch { /* Already disconnected. */ }
    }
    closing = Promise.resolve(client.close());
    return closing;
  }
  client.on('request', message => {
    if (message.method === 'session/request_permission') return client.respond(message.id, { outcome: { outcome:'cancelled' } });
    client.reject(message.id, '此 ACP 方法不可用。');
  });
  client.once('disconnect', () => { disconnected = true; });
  signal.addEventListener('abort', close, { once:true });
  try {
    signal.throwIfAborted();
    await client.start();
    signal.throwIfAborted();
    const session = await client.create(cwd);
    const pause = ms => wait(ms, undefined, { signal });
    let sawInstall = false;
    for (let elapsed = 0; elapsed < greetingDelayMs; elapsed += 1000) {
      const snapshot = await readTeam();
      if (!unsettled(snapshot)) return;
      if (snapshot.status !== 'missing') sawInstall = true;
      await pause(1000);
    }
    await checkAccount();
    const team = await readTeam();
    if (!unsettled(team)) return;
    signal.throwIfAborted();
    if (disconnected) throw Error('同步会话已断开。');
    // A download may briefly disappear while the CLI replaces its files.
    if (!sawInstall && team.status === 'missing') {
      if (!allowGreeting) return {canRetryTeamSync:true};
      activeSession = session.sessionId;
      client.prompt(activeSession, '你好').then(
        () => { activeSession = undefined; },
        () => { activeSession = undefined; disconnected = true; },
      );
    }
    for (let remaining = syncWindowMs - greetingDelayMs; remaining > 0; remaining -= 2000) {
      await pause(Math.min(2000, remaining));
      if (!unsettled(await readTeam())) return;
      if (disconnected) throw Error('同步会话已断开。');
    }
  } finally {
    signal.removeEventListener('abort', close);
    await close();
  }
}
