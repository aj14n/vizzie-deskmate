import path from 'node:path';
import { account } from '../../bridge/doubao-command.js';
import { isActiveTaskState } from '../../bridge/doubao-operation-contract.js';
import { updateFailure } from '../../bridge/doubao-update-issues.js';
import { pairedRequest } from '../doubao-service.js';
import { readRecord, sha256 } from '../doubao-files.mjs';

const origins = new Set(['null', 'https://www.figma.com', 'https://figma.com']);
const id = (value) => typeof value === 'string' && /^[a-f0-9-]{36}$/i.test(value);
const changed = () => updateFailure('active_tasks');

export function checkSetupExpiry(setup) {
  if (setup && !(setup.expiresAt > Date.now())) throw updateFailure('authorization');
}

// The former connector cannot atomically cancel a specific turn. Bind the
// displayed user event to the original account's on-disk request before asking
// it to cancel. A late response must never authorize stopping the next turn.
export function migrationControl(
  record,
  setup,
  { request = pairedRequest, identity = account } = {}
) {
  const { challenge, expiresAt } = setup;
  let approved,
    accepting = false;
  const user = async () => sha256(await identity(record.binary)).slice(0, 24);
  async function verify(tasks, owner) {
    const rows = (await request(record, '/chats')).filter((row) => isActiveTaskState(row.state));
    const verified = [];
    for (const row of rows) {
      const displayed = tasks.find((task) => task.id === row.id);
      if (!displayed || !id(row.id)) throw changed();
      const snapshot = await readRecord(path.join(record.data, 'chats', owner, row.id + '.json'));
      const turn = snapshot?.events?.findLast((event) => event.kind === 'user');
      if (
        !turn ||
        !id(turn.requestId) ||
        turn.requestId !== snapshot.requestId ||
        (row.requestId && row.requestId !== turn.requestId) ||
        (displayed.requestId && displayed.requestId !== turn.requestId) ||
        !Number.isSafeInteger(turn.seq) ||
        turn.seq > displayed.seq ||
        displayed.seq > snapshot.seq
      )
        throw changed();
      verified.push({ id: row.id, requestId: turn.requestId, seq: displayed.seq });
    }
    return verified;
  }

  async function recheck({ owner, tasks }) {
    // Account discovery can be slow. Bind the last snapshot after it to the
    // exact turns we observed before it, including on pre-requestId panels.
    if (owner !== (await user())) throw updateFailure('account_changed');
    const remaining = await verify(tasks, owner);
    checkSetupExpiry(setup);
    return remaining.length;
  }

  async function handle(req, res) {
    if (!origins.has(req.headers.origin)) return res.writeHead(403).end();
    res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      res.setHeader('Access-Control-Allow-Private-Network', 'true');
      return res.writeHead(204).end();
    }
    const verifier = /^Setup ([a-f0-9]{64})$/.exec(req.headers.authorization || '')?.[1];
    if (!verifier || sha256(verifier) !== challenge || !(expiresAt > Date.now())) {
      return res.writeHead(401).end();
    }
    if (req.method === 'GET' && req.url === '/migration/status') {
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"active":true}');
    }
    if (req.method !== 'POST' || req.url !== '/migration/stop') return res.writeHead(405).end();
    if (accepting || approved) return res.writeHead(409).end();
    accepting = true;
    try {
      let size = 0;
      const chunks = [];
      for await (const bytes of req) {
        size += bytes.length;
        if (size > 128 * 1024) return res.writeHead(413).end();
        chunks.push(bytes);
      }
      const { tasks } = JSON.parse(Buffer.concat(chunks));
      if (
        !Array.isArray(tasks) ||
        !tasks.length ||
        tasks.length > 500 ||
        tasks.some(
          (task) =>
            !id(task?.id) ||
            !Number.isSafeInteger(task.seq) ||
            task.seq < 1 ||
            (task.requestId !== undefined && !id(task.requestId))
        )
      )
        return res.writeHead(400).end();
      const owner = await user();
      const verified = await verify(tasks, owner);
      const approval = { owner, tasks: verified };
      if (verified.length !== tasks.length || (await recheck(approval)) !== tasks.length)
        throw changed();
      // 0.2.25 has no requestId check. Refuse any change to the task set,
      // then finish by shutting down only the verified legacy service.
      await Promise.all(
        verified.map((task) =>
          request(
            record,
            '/chats/' + task.id + '/cancel',
            { requestId: task.requestId },
            1200
          ).catch(() => {})
        )
      );
      approved = approval;
      res.writeHead(202, { 'Content-Type': 'application/json' }).end('{"accepted":true}');
    } finally {
      accepting = false;
    }
  }
  async function stopAllowed() {
    checkSetupExpiry(setup);
    if (!approved || accepting) return false;
    return (await recheck(approved)) > 0;
  }
  return { handle, stopAllowed };
}
