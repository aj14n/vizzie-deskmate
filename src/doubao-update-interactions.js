import { doubaoReplies } from '../bridge/doubao-reply.js';

const waiting = state => state === 'waiting_permission' || state === 'waiting_input';

// Older bridges omit seq from the summary, but still expose updatedAt and the authenticated event history.
export async function readUpdateInteractions(api, previous, signal) {
  const rows = await api('/chats', undefined, signal);
  const tasks = await Promise.all(rows.filter(row => waiting(row.state)).map(async row => {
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
