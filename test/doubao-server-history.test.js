import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { doubaoReplies } from '../bridge/doubao-reply.js';
import { body, fixture, runningTurn, waitForState, startedRegistration, historyText, emitNative, until, cancelTurn } from './doubao-server-fixture.js';

const replayTool = (toolCallId, status = 'completed') =>
  ({ sessionUpdate: 'tool_call', toolCallId, title: 'Design task', kind: 'other', status });
const failedTool = toolCallId => ({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
const firstQuestion = 'Give me a name and a tagline.';
const draft = historyText('notice', 'Draft in progress');
const firstResult = 'Bright Day\nMorning starts here';
const firstAnswer = historyText('answer-a', firstResult);
const secondAnswer = historyText('answer-b', '13');
const question = historyText('user-a', firstQuestion, 'user_message_chunk');
const activeHistory = [question, replayTool('work', 'in_progress'), draft];
const draftHistory = [question, replayTool('work'), draft];
const pendingDelivery = [...draftHistory, replayTool('delivery', 'in_progress'), firstAnswer];
const completeHistory = [...draftHistory, replayTool('delivery'), firstAnswer];
const replyBodies = ({events, state}) => doubaoReplies(events, state).map(turn => turn.body.map(row => row.text));

async function delayedAnswer(t, prewarm = false) {
  const bridge = await runningTurn(t, { prewarm, historyDelays: [0, 0] }, { ...body(), prompt: firstQuestion });
  const { fake, chat } = bridge;
  // Hold each read-only load until the test supplies the native transcript.
  const reads = [];
  fake.onRegister = async ({ method, process, sessionId, mcpServers }) => {
    if (method !== 'load' || mcpServers.length) return;
    const { promise, resolve } = Promise.withResolvers();
    reads.push({ process, resolve });
    for (const update of await promise) emitNative(process, sessionId, update);
  };
  const nextRead = async () => {
    await until(() => reads.length);
    return reads.shift();
  };
  for (const update of [replayTool('work', 'in_progress'), historyText('notice', 'Dra'),
    historyText('notice', 'ft in progress'), failedTool('work')])
    emitNative(fake.prompts[0].process, chat.sessionId, update);
  await fake.finish(chat);
  return { ...bridge, reads, nextRead, replies: () => doubaoReplies(chat.events, chat.state) };
}

test('native history recovers a delayed answer without tools, private text or other sessions', async t => {
  const { chat, fake, replies, nextRead } = await delayedAnswer(t);
  (await nextRead()).resolve(activeHistory);
  const { process, resolve } = await nextRead();
  assert.equal(replies()[0].backgroundRunning,true);
  assert.equal(process.options.readTextFile, false);
  assert.equal(process.options.formElicitation, false);
  const requests = ['session/request_permission', 'fs/read_text_file', 'elicitation/create'];
  for (const method of requests) process.emit('request', { method, id: method, params: { sessionId: chat.sessionId } });
  assert.deepEqual(fake.responses.filter(r => r.error && !r.result).map(r => r.id).sort(), requests.sort());
  assert.equal(fake.responses.length, requests.length);
  for (const update of completeHistory) emitNative(process, chat.sessionId, update);
  emitNative(process, 'another-session', historyText('unknown', 'outside'));
  emitNative(process, chat.sessionId, historyText('private', 'reasoning', 'agent_thought_chunk'));
  resolve([]);
  await until(() => !replies()[0].checkingReplyUntil);
  assert.equal(replies()[0].backgroundRunning,false);
  assert.deepEqual(replyBodies(chat), [['Draft in progress', firstResult]]);
  assert.doesNotMatch(JSON.stringify(chat.events), /outside|reasoning|history must not duplicate/);
  assert.deepEqual(fake.prompts.map(item => item.text), [firstQuestion]);
});

const interleaved = (...answers) => [replayTool('work', 'in_progress'), replayTool('delivery', 'in_progress'),
  ...answers, failedTool('work'), failedTool('delivery')];

for (const { name, prompt = '9 + 4?', stream = interleaved(firstAnswer, secondAnswer), prewarm = true, reopen } of [
  { name: 'prewarmed connection and restart', reopen: true },
  { name: 'reverse order', stream: interleaved(secondAnswer, firstAnswer) },
  { name: 'cold connection', prewarm: false, stream: [historyText('child-a', 'Morning starts here'),
    replayTool('child-work'), replayTool('child-wait'), historyText('child-result', firstResult),
    historyText('child-b', 'Bright Day'), secondAnswer] },
  { name: 'repeated prompt', prompt: firstQuestion },
  { name: 'attachment only', prompt: '' },
]) {
  test('native history owns the delayed answer across ' + name, async t => {
    const { request, route, submit, fake, chat, root, close, replies, reads, nextRead } = await delayedAnswer(t, prewarm);
    const first = await nextRead();
    assert.deepEqual(replyBodies(chat), [['Draft in progress']]);
    const attachments = prompt ? [] : [{ name: 'example.txt', mimeType: 'text/plain', data: 'YQ==' }];
    // A stalled previous reader cannot hold up the newly accepted prompt.
    await submit({ ...body(), prompt, attachments });
    first.resolve(activeHistory);
    assert.equal(startedRegistration(chat).prewarmHit, prewarm);
    const prior = ['Draft in progress'];
    assert.deepEqual(replyBodies(chat), [prior, []]);
    for (const update of stream) {
      emitNative(fake.prompts[1].process, chat.sessionId, update);
      const second = replies()[1];
      assert.deepEqual(second.body, []);
      assert.deepEqual(second.steps, []);
    }
    assert.equal(reads.length, 0);
    fake.pending.get(chat.sessionId)({ stopReason: 'end_turn' });
    (await nextRead()).resolve(pendingDelivery);
    const check = await nextRead();
    assert.deepEqual(replyBodies(chat), [prior, []]);
    assert.equal(replies()[1].status, null);
    const user = prompt || '[example.txt](<' + fake.prompts[1].blocks[0].uri + '>)';
    check.resolve([...completeHistory, historyText('user-b', user, 'user_message_chunk'), secondAnswer]);
    await until(() => !replies()[1].checkingReplyUntil);
    const owners = kind => chat.events.filter(e => e.kind === kind).map(e => e.requestId).sort();
    assert.deepEqual(owners('native_history'), owners('user'));
    const expected = [['Draft in progress', firstResult], ['13']];
    assert.deepEqual(replyBodies(chat), expected);
    assert.deepEqual(replies().map(turn => turn.status), ['done', 'done']);
    assert.doesNotMatch(JSON.stringify(chat.events), /history must not duplicate/);
    if (reopen) {
      assert.deepEqual(replyBodies(await request.json(route + '/events?after=0')), expected);
      await close();
      const reopened = await fixture(t, { root, fake, historyDelays: [0] });
      assert.deepEqual(replyBodies(await reopened.request.json(route)), expected);
      await delay(0);
    }
    assert.equal(reads.length, 0);
    assert.deepEqual(fake.prompts.map(item => item.text), [firstQuestion, prompt]);
  });
}

test('a single completed live follow-up stays visible when background replay is unavailable', async t => {
  const { submit, fake, chat, nextRead } = await delayedAnswer(t);
  const previous = await nextRead();
  await submit({ ...body(), prompt: '9 + 4?' });
  previous.resolve([]);
  for (const digit of ['1', '3']) emitNative(fake.prompts[1].process, chat.sessionId, historyText('answer-b', digit));
  await fake.finish(chat);
  assert.deepEqual(replyBodies(chat), [['Draft in progress'], ['13']]);
  for (let i = 0; i < 2; i++) (await nextRead()).resolve([]);
  await until(() => chat.events.some(e => e.kind === 'history_checked'));
  assert.deepEqual(replyBodies(chat), [['Draft in progress'], ['13']]);
  assert.equal(fake.prompts.length, 2);
});

test('a restart after dispatch preserves the request key and recovers only the original answer without resubmission', async t => {
  const prior = await runningTurn(t, {}, { ...body(), prompt: firstQuestion });
  const saved = structuredClone(prior.chat);
  assert.deepEqual(saved.events.map(e => e.kind), ['user', 'started']);
  await prior.close();
  prior.b.store.save(saved);
  const { b, request, fake } = await fixture(t, { root: prior.root, historyDelays: [0] });
  const chat = b.store.get(saved.id);
  fake.onRegister = ({ process, method, sessionId, mcpServers }) => {
    assert.equal(method, 'load');
    assert.equal(sessionId, saved.sessionId);
    assert.deepEqual(mcpServers, []);
    for (const update of [question, firstAnswer]) emitNative(process, sessionId, update);
  };
  const route = prior.route + '/turn';
  const repeated = await request(route, prior.input);
  assert.equal(repeated.status, 200);
  assert.equal((await repeated.json()).state, 'interrupted');
  await request.expect(409, route, { ...prior.input, prompt: 'different' });
  await request.expect(200, prior.route);
  await until(() => chat.events.some(e => e.kind === 'native_history'));
  assert.deepEqual(replyBodies(chat), [[firstResult]]);
  assert.equal(chat.state, 'interrupted');
  assert.deepEqual(fake.registrations.filter(r => r.cwd === saved.cwd).map(r => r.method), ['load']);
  assert.equal(fake.prompts.length, 0);
});

test('ordinary complete streams never schedule a history read', async t => {
  const { request, fake, chat, route } = await runningTurn(t, { historyDelays: [0] });
  const emit = update => emitNative(fake.prompts[0].process, chat.sessionId, update);
  emit(replayTool('read'));
  emit(historyText('answer', 'Hello'));
  assert.equal(doubaoReplies(chat.events, chat.state)[0].body[0].text, 'Hello');
  await fake.finish(chat);
  await request(route + '/events?after=0');
  await delay(0);
  assert.equal(fake.registrations.filter(r => r.method === 'load').length, 0);
});

test('an interrupted stream without tools does not quarantine a new reply', async t => {
  const { submit, fake, chat } = await runningTurn(t, { historyDelays: [1] });
  fake.prompts[0].process.emit('disconnect', Error('disconnected'));
  await waitForState(chat, 'interrupted');
  await submit();
  emitNative(fake.prompts[1].process, chat.sessionId, historyText('answer', 'Hello'));
  assert.equal(doubaoReplies(chat.events, chat.state)[1].body[0].text, 'Hello');
  await fake.finish(chat);
});

test('a stopped follow-up frees a foreground slot without cancelling the previous reply', async t => {
  const { b, request, submit, route, chat, fake, nextRead } = await delayedAnswer(t);
  const pending = await nextRead();
  const followUp = body();
  await submit(followUp);
  pending.resolve([]);
  for (let i = 0; i < 4; i++) {
    const other = b.store.create();
    assert.equal((await request('/chats/' + other.id + '/turn', body())).status, i === 3 ? 429 : 202);
  }
  await cancelTurn(request, chat, followUp.requestId);
  (await nextRead()).resolve(completeHistory);
  await until(() => chat.events.some(e => e.kind === 'native_history'));
  const turns = doubaoReplies(chat.events, chat.state);
  assert.equal(turns[0].body.at(-1).text, firstResult);
  assert.equal(turns[1].status, 'cancelled');
  assert.equal(fake.prompts.filter(prompt => prompt.id === chat.sessionId).length, 2);
});

test('an incomplete or conflicting replay expires without guessing a successful answer', async t => {
  const { chat, fake, replies, nextRead } = await delayedAnswer(t);
  (await nextRead()).resolve(draftHistory);
  (await nextRead()).resolve([...draftHistory, historyText('other', firstQuestion, 'user_message_chunk'),
    replayTool('work'), historyText('foreign', 'Wrong')]);
  await until(() => chat.events.some(e => e.kind === 'history_checked'));
  const [turn] = replies();
  assert.deepEqual(turn.body.map(row=>row.text), ['Draft in progress']);
  assert.ok(!chat.events.some(e=>e.kind==='native_history'));
  assert.equal(fake.prompts.length, 1);
});

test('a long stream reconnects from a compact snapshot, finishes and continues the same session once', async t => {
  const { chat, fake, request, route, input, submit } = await runningTurn(t);
  const original = chat.sessionId;
  const emit = () => emitNative(fake.prompts[0].process, original, historyText('same', '绿色方块'));
  const start = chat.seq;
  for (let i = 0; i < 40001; i++) emit();
  const replay = await request.json(route + '/events?after=' + (start + 50));
  assert.ok(replay.reset);
  assert.equal(replay.seq, start + 40001);
  assert.deepEqual(replyBodies(replay), [['绿色方块'.repeat(40001)]]);
  await request.expect(409, route + '/turn', body());
  await fake.finish(chat);
  await request.expect(200, route + '/turn', input);
  await submit();
  assert.equal(fake.prompts[1].id, original);
  assert.equal(fake.registrations.at(-1).method, 'load');
});
