import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DoubaoStore } from '../bridge/doubao-store.js';
import { doubaoReplies } from '../bridge/doubao-reply.js';

test('history lists the latest reply outcome and sequence, including recovery after a legacy restart', t => {
  const root = mkdtempSync(join(tmpdir(), 'vd-outcome-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new DoubaoStore(root, 'employee');
  const chat = store.create();
  assert.equal(store.list()[0].latestOutcome, null);
  assert.equal(store.list()[0].seq, 0);

  chat.requestId = randomUUID();
  chat.state = 'connecting';
  store.event(chat, 'user', { text: 'Update the canvas' });
  const requestId = chat.requestId;
  const prepared = new DoubaoStore(root, 'employee');
  assert.deepEqual(prepared.list()[0].latestOutcome, { requestId, reply: 'unknown', canvas: null });

  chat.state = 'running';
  store.event(chat, 'started', {});
  const binding = { requestId, fileKey: 'file-a', pageId: '1:1' };
  store.event(chat, 'canvas_started', { callId: 'write', writes: true, binding });
  store.event(chat, 'native', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Partial reply' } });
  const restarted = new DoubaoStore(root, 'employee');
  const loaded = restarted.get(chat.id);
  assert.equal(restarted.list()[0].seq, 4);
  assert.deepEqual(restarted.list()[0].latestOutcome, { requestId, reply: 'missing_reply', canvas: 'uncertain' });
  restarted.event(loaded, 'canvas_finished', {
    callId: 'write', state: 'done', reconciled: true, result: { fileKey: binding.fileKey, pageId: binding.pageId, deliverables: [] },
  }, requestId);

  const [row] = restarted.list();
  const [reply] = doubaoReplies(loaded.events, loaded.state);
  assert.equal(row.seq, 5);
  assert.equal(row.state, 'interrupted');
  assert.equal(row.events, undefined);
  assert.deepEqual(row.latestOutcome, { requestId, reply: 'missing_reply', canvas: 'verified' });
  assert.deepEqual(row.latestOutcome, reply.outcome);
  assert.equal(reply.body[0].text, 'Partial reply');
});

test('empty draft IDs survive a restart without using conversation capacity', t => {
  const root = mkdtempSync(join(tmpdir(), 'vd-drafts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = new DoubaoStore(root, 'employee');
  const drafts=Array.from({length:501},()=>store.create());
  const restored=new DoubaoStore(root,'employee');
  assert.deepEqual(restored.get(drafts.at(-1).id),drafts.at(-1));
  assert.doesNotThrow(()=>restored.create());
  for(const draft of drafts.slice(0,499))restored.get(draft.id).seq=1;
  assert.doesNotThrow(()=>restored.checkHistoryCapacity());
  restored.get(drafts[499].id).renamed=true;
  assert.throws(()=>restored.create(),{code:'history_full'});
});
