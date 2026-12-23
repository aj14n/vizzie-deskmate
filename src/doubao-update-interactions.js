import { doubaoReplies } from '../bridge/doubao-reply.js';

const waiting = state => state === 'waiting_permission' || state === 'waiting_input';

const stoppable = state => waiting(state) || state === 'running' || state === 'connecting';

// Protocol 5 accepts cancel without checking requestId. Recheck the displayed
// turn before sending, and include its ID for bridges that enforce it.
export async function stopUpdateTask(api, task, signal) {
  const route = '/chats/' + encodeURIComponent(task.id);
  const snapshot = await api(route + '/events?after=0', undefined, signal);
  const turn = snapshot.events.findLast(event => event.kind === 'user');
  if (!stoppable(snapshot.state) || !turn?.requestId || !Number.isSafeInteger(turn.seq) || turn.seq > task.seq) return;
  await api(route + '/cancel', {requestId:turn.requestId}, signal);
}

// Older bridges omit seq from the summary, but still expose updatedAt and the authenticated event history.
export async function readUpdateInteractions(api, previous, signal, showActive = false) {
  const rows = await api('/chats', undefined, signal);
  const tasks = await Promise.all(rows.filter(row => showActive ? stoppable(row.state) : waiting(row.state)).map(async row => {
    if (!waiting(row.state)) return {id:row.id, title:row.title, seq:row.seq, state:row.state, permissions:[], questions:[]};
    const known = previous.find(task => task.id === row.id);
    if (known && known.updatedAt === row.updatedAt && known.seq === row.seq && known.state === row.state) return known;
    const snapshot = await api('/chats/' + encodeURIComponent(row.id) + '/events?after=0', undefined, signal);
    if (!waiting(snapshot.state)) return undefined;
    const turn = doubaoReplies(snapshot.events, snapshot.state).findLast(reply => !reply.done);
    if (!turn) return undefined;
    const questions = turn.questions.filter(question => !question.resolution);
    if (!turn.permissions.length && !questions.length) return undefined;
    return { id: row.id, title: row.title, seq: row.seq, updatedAt: row.updatedAt, state: snapshot.state,
      permissions: turn.permissions, questions };
  }));
  return tasks.filter(Boolean);
}
