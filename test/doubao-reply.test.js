import test from 'node:test';
import assert from 'node:assert/strict';
import { doubaoReplies, doubaoToolLabel, figmaNodeTarget, isFigmaNodeLink, latestTurnOutcome } from '../bridge/doubao-reply.js';

const fileKey = 'designA';
const pageId = '0:1';
const attachment = 'figma.png';

function transcript() {
  const history = [];
  let requestId = 'turn-a';
  const append = (kind, data) => history.push({ seq: history.length + 1, kind, data, requestId });
  const view = (state = 'running', files) => doubaoReplies(history, state, files);
  return {
    append, view, history,
    user: text => append('user', { text, selection: { nodes: [{ name: 'Selected' }] } }),
    answer: (text, messageId) => append('native', {
      sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text },
    }),
    tool: (toolCallId, title, status) => append('native', {
      sessionUpdate: title ? 'tool_call' : 'tool_call_update', toolCallId, title, status,
    }),
    start: (callId, writes = false) => append('canvas_started', {
      callId, writes, description: 'Inspect ' + callId, binding: { requestId, fileKey, pageId },
    }),
    end: (callId, result, state = 'done') => append('canvas_finished', {
      callId, state, result: { fileKey, pageId, ...result },
    }),
    finish: state => append('finished', { state }),
    next: id => requestId = id,
  };
}

const texts = rows => rows.map(row => row.text);

test('stored session registration timeouts explain the request was never submitted', () => {
  const t = transcript();
  t.user('检查选区');
  t.append('finished', { state: 'failed', error: '豆包 session/new 超时；不会自动重发任务。',
    mcpRegistration: { transport: null, reason: 'timeout', durationMs: 60567 } });
  assert.deepEqual(texts(t.view('failed')[0].notices), ['连接豆包超时，请稍后重试。']);
  assert.deepEqual(latestTurnOutcome(t.history, 'failed'), { requestId: 'turn-a', reply: 'not_sent', canvas: null });

  t.next('next'); t.user('继续');
  t.append('started', { sessionId: 'active' });
  t.append('finished', { state: 'interrupted', error: '连接中断，请核对本轮结果。' });
  assert.deepEqual(texts(t.view('interrupted')[1].notices), ['连接中断。']);
  assert.deepEqual(latestTurnOutcome(t.history, 'interrupted'), { requestId: 'next', reply: 'missing_reply', canvas: null });
});

test('known connector notices are concise and never rewrite user and assistant messages', () => {
  const t = transcript();
  const rawNotice = '此对话已达事件保存上限，已请求终止本轮。请核对已有结果后新建对话。';
  t.user(rawNotice);
  t.answer('请先核对原稿。示例命令：Bash: echo "hi"', 'reply');
  t.append('state', { state: 'cancelling', error: rawNotice });
  t.append('finished', { state: 'cancelled', error: rawNotice, warning: '画布撤销没有得到回执，请先回读结果。' });
  const [turn] = t.view('cancelled');
  assert.deepEqual(texts(turn.notices), ['对话已达到长度上限，请新建对话。']);
  assert.equal(turn.headers[0].text, rawNotice);
  assert.deepEqual(texts(turn.body), ['请先核对原稿。示例命令：Bash: echo "hi"']);
});

test('tool labels explain known actions without losing command text or descriptive titles', () => {
  const command = 'cat "设计 说明.md"';
  assert.deepEqual(doubaoToolLabel({ title: 'Bash' }), { text: '运行命令', detail: undefined });
  assert.equal(doubaoToolLabel({ title: 'mcp__vizzie-figma__figma_context' }).text, '读取 Figma 选区');
  assert.equal(doubaoToolLabel({ kind: 'delete' }).text, '删除内容');

  const t = transcript();
  t.user('检查设计');
  t.tool('command', 'Bash: ' + command, 'in_progress');
  assert.equal(t.view()[0].current.text, '运行命令');
  t.tool('command', 'Bash', 'completed');
  t.tool('named', 'Read the design brief (README.md)', 'in_progress');
  const [turn] = t.view();
  assert.equal(turn.steps[0].detail, command);
  assert.equal(turn.current.text, 'Read the design brief (README.md)');
});

test('terminal evidence distinguishes pre-prompt failure, cancellation, and a legacy restart', () => {
  const t = transcript();
  t.user('Edit the canvas');
  assert.equal(t.view('interrupted')[0].outcome.reply, 'unknown');
  assert.equal(t.view('failed')[0].outcome.reply, 'unknown');
  t.append('finished', { state: 'failed', error: 'Model is no longer available' });
  assert.equal(t.view('failed')[0].outcome.reply, 'not_sent');

  t.next('turn-b'); t.user('Try again');
  t.append('started', {});
  t.append('state', { state: 'cancelling' });
  assert.equal(t.view('cancelling')[1].outcome.reply, null);
  assert.equal(t.view('interrupted')[1].outcome.reply, 'missing_reply');
  t.append('finished', { state: 'cancelled', stopReason: 'cancelled' });
  assert.equal(t.view('cancelled')[1].outcome.reply, 'cancelled');

  t.next('turn-c'); t.user('Try a different request');
  t.append('finished', { state: 'cancelled', error: 'Cancelled in preparation before sending' });
  assert.equal(t.view('cancelled')[2].outcome.reply, 'cancelled');
  assert.deepEqual(texts(t.view('cancelled')[2].notices), ['Cancelled in preparation before sending']);
});

test('a verified batch without named deliverables survives loss of the final reply', () => {
  const t = transcript();
  t.user('Remove a layer');
  t.append('started', {});
  t.start('delete', true);
  t.end('delete', { results: [{ removed: '1:2' }], deliverables: [] });
  t.answer('Partial reply', 'reply');
  t.append('finished', { state: 'failed', error: 'Connection closed during the prompt' });

  const [turn] = t.view('failed');
  assert.deepEqual(turn.outcome, { requestId: 'turn-a', reply: 'missing_reply', canvas: 'verified' });
  assert.deepEqual(turn.canvas, { primary: [], more: [], needsReadback: false });
  assert.deepEqual(texts(turn.body), ['Partial reply']);
  assert.deepEqual(latestTurnOutcome(t.history, 'failed'), turn.outcome);
});

test('a refusal is distinct from a missing final answer or a response limit', () => {
  const t = transcript();
  t.user('Inspect this file');
  t.append('started', {});
  t.append('finished', { state: 'failed', stopReason: 'refusal' });
  assert.equal(latestTurnOutcome(t.history, 'failed').reply, 'refused');
  assert.equal(t.view('failed')[0].outcome.reply, 'refused');
});

test('an empty native end and an explicitly truncated reply do not claim completion', () => {
  const t = transcript();
  t.user('Inspect this file');
  t.append('started', {});
  t.answer('  ', 'empty');
  t.append('finished', { state: 'done', stopReason: 'end_turn' });
  assert.equal(t.view('done')[0].outcome.reply, 'missing_reply');

  t.next('turn-b');
  t.user('Create a layer and export a file');
  t.append('started', {});
  t.start('write', true);
  t.end('write', { deliverables: [{ fileKey: 'file', nodeId: '1:2', name: 'Created layer' }] });
  t.append('file', { path: '/tmp/report.md', name: 'report.md' });
  t.answer('Partial answer', 'partial');
  t.append('finished', { state: 'failed', stopReason: 'max_tokens' });
  const [, truncated] = t.view('failed');
  assert.deepEqual(truncated.outcome, { requestId: 'turn-b', reply: 'incomplete', canvas: 'verified' });
  assert.deepEqual(texts(truncated.body), ['Partial answer']);
  assert.equal(truncated.fileReferences[0]?.name, 'report.md');
  assert.deepEqual(latestTurnOutcome(t.history, 'failed'), truncated.outcome);
});

test('a failed or unconfirmed trailing tool keeps early text in progress and retains verified outputs', () => {
  for (const canvasUnconfirmed of [false, true]) {
    const t = transcript();
    const deliverable = { fileKey, nodeId: '1:2', name: 'Button' };
    t.user('创建并更新 Button 组件');
    t.start('create', true);
    t.end('create', { deliverables: [deliverable] });
    t.tool('update', '更新组件', 'in_progress');
    if (canvasUnconfirmed) t.start('canvas-update', true);
    t.answer('正在更新，请稍等。', 'progress');
    if (canvasUnconfirmed) t.append('canvas_finished', { callId: 'canvas-update', state: 'unknown' });
    t.tool('update', '', canvasUnconfirmed ? 'completed' : 'failed');
    t.append('finished', { state: 'done', stopReason: 'end_turn' });

    const [turn] = t.view('done');
    assert.equal(turn.outcome.reply, 'missing_reply');
    assert.deepEqual(latestTurnOutcome(t.history, 'done'), turn.outcome);
    assert.deepEqual(turn.body, []);
    assert.deepEqual(texts(turn.steps.filter(step => step.role === 'progress')), ['正在更新，请稍等。']);
    assert.deepEqual(turn.canvas.primary, [deliverable]);
    assert.equal(turn.outcome.canvas, canvasUnconfirmed ? 'mixed' : 'verified');
  }
});

test('readonly receipts, including lost receipts, do not imply or verify a canvas write', () => {
  const t = transcript();
  const apparentOutput = { fileKey, nodeId: '1:2', name: 'Read only' };
  t.user('Inspect the canvas');
  t.start('read');
  t.end('read', { deliverables: [apparentOutput] });
  t.start('lost-read');
  t.append('canvas_finished', { callId: 'lost-read', state: 'unknown' });
  t.answer('Inspection complete.', 'reply');
  t.append('finished', { state: 'done', canvasOutcome: 'unknown', warning: 'Missing revocation receipt' });
  const [turn] = t.view('done');
  assert.deepEqual(turn.outcome, { requestId: 'turn-a', reply: 'done', canvas: null });
  assert.equal(turn.canvas, null);
  assert.deepEqual(turn.notices, []);
  assert.equal(turn.steps[1].status, 'unknown');
  assert.deepEqual(latestTurnOutcome(t.history, 'done'), turn.outcome);
});

test('a missing receipt prompts readback only for a completed write', () => {
  for (const writes of [true, false]) {
    const t = transcript();
    t.start('pending', writes);
    assert.equal(t.view()[0].canvas, null);
    t.finish('done');
    const [turn] = t.view('done');
    if (writes) assert.equal(turn.canvas.needsReadback, true);
    else assert.equal(turn.canvas, null);
  }
});

test('late receipts update only the original write without replacing reply text or terminal status', () => {
  const t = transcript();
  const verified = { fileKey, nodeId: '2:1', name: 'Already verified' };
  const recovered = { fileKey, nodeId: '2:2', name: 'Recovered' };
  t.user('Create two nodes and remove a third');
  t.start('verified', true);
  t.end('verified', { deliverables: [verified] });
  t.start('lost', true);
  t.append('canvas_finished', { callId: 'lost', state: 'unknown' });
  t.start('missing', true);
  t.answer('The first node is ready.', 'reply');
  t.append('finished', { state: 'interrupted', canvasOutcome: 'unknown', warning: 'Missing revocation receipt' });

  const [mixed] = t.view('interrupted');
  assert.deepEqual(mixed.outcome, { requestId: 'turn-a', reply: 'missing_reply', canvas: 'mixed' });
  assert.deepEqual(mixed.canvas.primary, [verified]);
  assert.equal(mixed.canvas.needsReadback, true);
  assert.equal(mixed.steps[1].status, 'unknown');

  t.next('turn-b'); t.user('Inspect a new selection');
  t.start('lost'); t.end('lost', { deliverables: [recovered] }); // Same call ID, different request and a read.
  t.finish('done');
  t.next('turn-a');
  t.end('lost', { pageId: 'wrong-page', deliverables: [recovered] });
  t.end('lost', { fileKey: 'wrong-file', deliverables: [recovered] });
  t.end('unbound', { deliverables: [recovered] });
  assert.deepEqual(t.view('done')[0].outcome, mixed.outcome);
  t.end('lost', { deliverables: [recovered] });
  t.end('lost', { deliverables: [{ ...recovered, nodeId: '2:9' }] }); // Duplicate cannot override the first bound success.
  t.end('missing', { deliverables: [] });

  const [original, next] = t.view('done');
  assert.deepEqual(original.outcome, { ...mixed.outcome, canvas: 'verified' });
  assert.deepEqual(original.canvas, { primary: [verified], more: [recovered], needsReadback: false });
  assert.deepEqual(texts(original.body), texts(mixed.body));
  assert.deepEqual(original.notices, []);
  assert.deepEqual(original.steps.map(step => step.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(next.outcome, { requestId: 'turn-b', reply: 'done', canvas: null });
  assert.deepEqual(latestTurnOutcome(t.history, 'done'), next.outcome);
});

test('a failed write batch can have side effects and is not a verified write or a confirmed no-op', () => {
  const t = transcript();
  t.user('Update two layers');
  t.start('partial', true);
  t.append('canvas_finished', { callId: 'partial', state: 'failed', error: 'One operation was already applied' });
  t.finish('done');
  const [turn] = t.view('done');
  assert.deepEqual(turn.outcome, { requestId: 'turn-a', reply: 'done', canvas: 'uncertain' });
  assert.equal(turn.steps[0].status, 'unknown');
});

test('image-only turns can be distinguished from an attempted canvas write without a receipt', () => {
  const t = transcript();
  t.user('基于这张海报设计一个变体');
  t.answer('[Image](https://p5-flow-imagex-sign.byteimg.com/result)', 'reply');
  assert.equal(t.view()[0].outcome.canvas, null);
  t.start('write', true);
  t.finish('interrupted');
  assert.equal(t.view('interrupted')[0].outcome.canvas, 'uncertain');
  assert.equal(t.view('interrupted')[0].canvas.needsReadback, true);
});

test('the latest running work replaces progress in place and final prose streams before completion', () => {
  const t = transcript();
  t.user('Check these layers');
  t.append('native', { sessionUpdate: 'plan', entries: [{ status: 'in_progress' }] });
  t.answer('I will inspect the selected layers.', 'progress');
  assert.equal(t.view()[0].current.text, 'I will inspect the selected layers.');
  assert.deepEqual(t.view()[0].body, []);

  t.tool('a', 'Read text', 'in_progress');
  t.tool('b', 'Check layout', 'in_progress');
  assert.equal(t.view()[0].current.text, 'Check layout');
  t.tool('b', '', 'completed');
  assert.equal(t.view()[0].current.text, 'Read text');
  t.tool('a', '', 'completed');
  t.answer('The result is', 'reply');
  t.answer(' ready.', 'reply');
  t.append('native', { sessionUpdate: 'plan', entries: [{ status: 'in_progress' }] });
  const live = t.view()[0];
  assert.equal(live.done, false);
  assert.deepEqual(texts(live.body), ['The result is ready.']);
  assert.deepEqual(texts(live.steps), ['I will inspect the selected layers.', 'Read text', 'Check layout']);
  assert.equal(live.headers[0].selection.nodes[0].name, 'Selected');

  t.finish('done');
  const done = t.view('done')[0];
  assert.equal(done.done, true);
  assert.deepEqual(texts(done.body), texts(live.body));
});

test('plain text streams across multiple segments and remains available across turns', () => {
  const t = transcript();
  t.user('Explain this');
  t.answer('First ', 'same');
  t.answer('point', 'same');
  t.answer('Second point', 'second');
  assert.deepEqual(texts(t.view()[0].body), ['First point', 'Second point']);
  assert.deepEqual(t.view()[0].steps, []);
  t.finish('done');
  t.next('turn-b');
  t.user('Please continue');
  t.answer('New ', undefined);
  t.answer('reply', undefined);
  assert.deepEqual(t.view().map(turn => [turn.done, ...texts(turn.body)]), [
    [true, 'First point', 'Second point'], [false, 'New reply'],
  ]);
});

test('a trailing tool result does not remove final text and failed or interrupted work stays inspectable', () => {
  const t = transcript();
  t.user('Inspect the canvas');
  t.tool('a', 'Read canvas', 'in_progress');
  t.answer('The inspection is complete.', 'final');
  t.tool('a', '', 'completed');
  t.append('finished', { state: 'done', stopReason: 'end_turn' });
  assert.equal(t.view('done')[0].outcome.reply, 'done');
  assert.deepEqual(texts(t.view('done')[0].body), ['The inspection is complete.']);

  t.next('turn-b');
  t.user('Update the canvas');
  t.start('update', true);
  t.answer('The file changed before I could write.', 'progress');
  assert.equal(t.view()[1].done, false);
  t.append('state', { state: 'interrupted', error: 'Connection interrupted' });
  const failed = t.view('interrupted')[1];
  assert.equal(failed.done, true);
  assert.equal(failed.canvas.needsReadback, true);
  assert.deepEqual(texts(failed.notices), ['Connection interrupted']);
  assert.deepEqual(texts(failed.body), ['The file changed before I could write.']);
});

test('every unresolved permission remains actionable and resolved and cancelled prompts are retained', () => {
  const t = transcript();
  t.user('Review versions');
  t.tool('check', 'Check layout', 'in_progress');
  t.append('permission', { id: 'a', tool: { title: 'Allow read' }, options: [{ optionId: 'allow' }] });
  t.append('permission', { id: 'b', tool: { title: 'Allow export' }, options: [{ optionId: 'allow' }] });
  assert.deepEqual(t.view()[0].permissions.map(item => item.id), ['a', 'b']);
  t.append('permission_resolved', { id: 'a', outcome: 'selected' });
  assert.deepEqual(t.view()[0].permissions.map(item => item.id), ['b']);
  assert.equal(t.view()[0].steps.find(item => item.id === 'a').resolution, '已处理');
  t.finish('cancelled');
  assert.deepEqual(t.view('cancelled')[0].permissions, []);
  assert.equal(t.view('cancelled')[0].steps.find(item => item.id === 'b').role, 'permission');
  assert.equal(t.view('cancelled')[0].outcome.reply, 'cancelled');
});

test('standalone canvas links prioritize and deduplicate confirmed outputs without consuming inline sources', () => {
  const t = transcript();
  const overview = { fileKey, nodeId: '2:1', name: 'Master section' };
  const child = { fileKey, nodeId: '2:2', name: 'Component A' };
  const unrelated = { fileKey, nodeId: '9:1', name: 'Original' };
  const overviewUrl = 'https://www.figma.com/design/designA/screen?node-id=2-1';
  const childUrl = 'https://www.figma.com/file/designA?node-id=2%3A2';
  t.user('Create design options');
  t.start('read');
  t.end('read', { deliverables: [unrelated] });
  t.start('write', true);
  t.end('write', { deliverables: [child, overview, { ...overview, fileKey: 'wrong-file' }] });
  t.start('repeat', true);
  t.end('repeat', { deliverables: [child] });
  t.start('missing', true);
  t.end('missing', { pageId: 'wrong-page', deliverables: [unrelated] });
  t.answer('[Overview](' + overviewUrl + ')', 'overview');
  t.answer(overviewUrl, 'duplicate');
  t.answer('[Unconfirmed](https://www.figma.com/design/designA?node-id=12-1)', 'unconfirmed');
  t.answer('See the [component](' + childUrl + ') and [brief](https://example.test/brief).', 'reply');
  t.finish('done');

  t.next('turn-b');
  t.end('write', { deliverables: [overview] }); // Same call ID, no matching write in this turn.
  const [result, other] = t.view('done');
  assert.equal(other.canvas, null);
  assert.deepEqual(result.canvas, { primary: [{ ...overview, name: 'Overview' }], more: [child], needsReadback: true });
  assert.deepEqual(result.body.map(row => row.role), ['assistant', 'assistant']);
  assert.match(result.body[0].text, /Unconfirmed/);
  assert.match(result.body[1].text, /\[component\].*\[brief\]/);
  assert.deepEqual(figmaNodeTarget(childUrl), { fileKey, nodeId: '2:2' });
  assert.equal(figmaNodeTarget('https://figma.com.example.test/design/designA?node-id=2-2'), null);
  assert.equal(figmaNodeTarget('https://figma.com/design/designA'), null);
  const malformed = 'https://figma.com/design/designA?node-id=bad';
  assert.equal(isFigmaNodeLink(malformed), true);
  assert.equal(figmaNodeTarget(malformed), null);
});

test('canvas export evidence classifies old images and preserves separately published images for the same hash', () => {
  const t = transcript();
  const old = { id: 'old', name: attachment };
  const output = { id: 'unknown', name: attachment };
  const both = { id: 'new', name: 'delivered.png' };
  t.user('Deliver the image');
  t.tool('export', 'Check the artwork', 'in_progress');
  t.start('legacy');
  t.append('image', old);
  t.end('legacy', { results: [{ asset: old }] });
  t.start('modern');
  t.append('image', { ...both, source: 'canvas', canvasCallId: 'modern' });
  t.end('modern', { results: [{ asset: both }] });
  t.tool('export', '', 'completed');
  t.append('image', output);
  t.append('image', { ...both, source: 'published' });
  t.answer('Art ready.', 'reply');
  t.finish('done');

  const result = t.view('done')[0];
  assert.deepEqual(result.steps[0].images.map(item => item.id), [old.id, both.id]);
  assert.deepEqual(result.images.map(item => item.id), [output.id, both.id]);
});

test('old path records require exact assistant evidence and show no local path even without a file', () => {
  const t = transcript();
  t.user('offer.md\n\nPath: /somewhere/offer.md');
  t.answer('private.md\n\nPath: /different/place/private.md', 'missing');
  t.answer('ready.md\n\nPath: /working/ready.md', 'attachment');
  t.answer('A mention of another.md and [a source](https://example.test).', 'reply');
  t.finish('done');
  const files = { 'turn-a': [{ id: 'a', name: 'ready.md', reference: 2 }] };
  const turn = t.view('done', files)[0];
  assert.deepEqual(turn.fileReferences.map(item => item.name), ['private.md', 'ready.md']);
  assert.deepEqual(texts(turn.body), ['private.md', 'A mention of another.md and [a source](https://example.test).']);
  assert.deepEqual(turn.files, files['turn-a']);
});

test('legacy image references are removed only for the current turn and preserve ordinary paths', () => {
  const t = transcript();
  const id = 'b'.repeat(64);
  const asset = { id, name: 'original.png', path: '/work/assets/' + id + '.png' };
  t.user('Deliver the image');
  t.append('image', asset);
  t.answer(id + '.png\n\nPath: ' + asset.path + '\n\n![Preview](' + asset.path + ')', 'legacy');
  t.answer('To verify another implementation:\nPath: /tools/check.png\n\nOriginal details remain.', 'reply');
  t.finish('done');
  t.next('turn-b');
  t.user('What is this filename?');
  t.answer(id + '.png', 'filename');
  t.finish('done');

  const [a, b] = t.view('done');
  assert.deepEqual(texts(a.body), ['To verify another implementation:\nPath: /tools/check.png\n\nOriginal details remain.']);
  assert.deepEqual(a.images, [asset]);
  assert.deepEqual(texts(b.body), [id + '.png']);
});

test('message history retains attachment metadata and only reports explicit permission decisions', () => {
  const requestId = 'turn';
  const attachment = { id: 'a'.repeat(64), name: 'brief.txt', bytes: 36, mimeType: 'text/plain' };
  const options = [
    { kind: 'allow_once', optionId: 'yes' },
    { kind: 'reject_once', optionId: 'no' },
  ];
  const history = [
    { kind: 'user', at: 1000, requestId, data: { text: 'Review' } },
    { kind: 'started', requestId, data: { attachments: [attachment] } },
    { kind: 'permission', requestId, data: { id: 'a', options } },
    { kind: 'permission', requestId, data: { id: 'b', options } },
    { kind: 'permission_resolved', requestId, data: { id: 'b', outcome: 'selected', optionId: 'no' } },
    { kind: 'permission_resolved', requestId, data: { id: 'a', outcome: 'selected', optionId: 'yes' } },
    { kind: 'finished', requestId, at: 11000, data: { state: 'done' } },
  ];
  const [reply] = doubaoReplies(history, 'done');
  assert.deepEqual(reply.headers[0].attachments, [attachment]);
  assert.deepEqual(reply.steps.map(step => step.resolution), ['已允许本次操作', '已拒绝']);
  assert.equal(reply.outcome.canvas, null);
  assert.equal(reply.finishedAt - reply.sentAt, 10000);
});

test('closing pending questions and permissions preserves the final reply and canvas proof',()=>{
  const t=transcript();
  t.user('Continue');
  t.append('question',{id:'input'});
  t.append('permission',{id:'access',options:[]});
  t.start('write',true);
  t.end('write',{deliverables:[]});
  t.answer('Four instances saved.','answer');
  t.append('permission_resolved',{id:'access',outcome:'cancelled'});
  assert.deepEqual(t.view()[0].permissions, []);
  t.append('question_resolved',{id:'input',action:'cancel'});
  t.append('finished',{state:'done',stopReason:'end_turn'});
  const [turn]=t.view('done');
  assert.deepEqual(texts(turn.body),['Four instances saved.']);
  assert.equal(turn.outcome.reply,'done');
  assert.equal(turn.outcome.canvas,'verified');
  assert.deepEqual(latestTurnOutcome(t.history,'done'),turn.outcome);
  assert.equal(turn.questions[0].resolution.action,'cancel');
});

test('a normal end does not turn a partially verified checklist into a full delivery',()=>{
  const t=transcript(),delivery={total:3,verified:1,review:1,remaining:1};
  t.user('Three items');
  t.append('delivery',delivery);
  assert.deepEqual(latestTurnOutcome(t.history,'running').delivery,delivery);
  t.answer('Some items are ready.','answer');
  t.append('finished',{state:'done',stopReason:'end_turn'});
  assert.equal(t.view('done')[0].outcome.reply,'done');
  assert.deepEqual(t.view('done')[0].delivery,delivery);
  assert.deepEqual(latestTurnOutcome(t.history,'done').delivery,delivery);
});

test('native transport errors do not expose endpoints or suggest repeating writes', () => {
  for (const message of ['Network unavailable: error sending request for url (https://example.test/agent)',
    'Internal error: Execution could not be confirmed stopped. This session is history-only.',
    'Internal error: MCP server startup failed.']) {
    const t=transcript();
    t.user('移动矩形');
    t.append('finished',{state:'failed',error:message});
    const notices=texts(t.view('failed')[0].notices);
    assert.equal(notices.length,1);
    assert.doesNotMatch(notices[0],/example.test|MCP|Internal error|Network unavailable|重新发送/);
  }
});

test('the transcript preserves skill position and collapses only linked, successfully retried non-dispatches', () => {
  const t = transcript();
  const draft = {text:'a  b',skill:'example',skillOffset:2};
  t.append('user', draft);
  t.append('started', {});
  t.append('finished', {state:'failed', rejected:true});
  assert.equal(t.view()[0].outcome.reply,'not_sent');
  t.next('independent');
  t.append('user', draft);
  t.append('started', {});
  t.finish('done');
  t.next('second');
  t.append('user', {...draft,retryOf:'turn-a'});
  t.finish('failed');
  t.next('third');
  t.append('user', {...draft,retryOf:'second'});
  t.append('started', {});
  assert.equal(t.view().length,4);
  t.finish('done');
  const restored = doubaoReplies(JSON.parse(JSON.stringify(t.history)), 'done');
  assert.deepEqual(restored.map(row=>row.requestId),['independent','third']);
  assert.equal(restored[1].headers[0].skillOffset,2);
  assert.equal(restored[1].headers[0].retryOf,'second');
});

test('stopping does not publish an apparent file path from a progress message', () => {
  const t = transcript();
  t.user('Show the draft');
  t.answer('draft.txt\n\nPath: /sample/draft.txt');
  t.start('other', false);
  t.finish('cancelled');
  assert.deepEqual(t.view('cancelled')[0].fileReferences, []);
});

test('an unconfirmed delivery cannot be hidden by a later successful request', () => {
  const t = transcript();
  t.user('same');
  t.append('started',{});
  t.finish('interrupted');
  t.next('retry');
  t.append('user',{text:'same',retryOf:'turn-a'});
  t.append('started',{});
  t.finish('done');
  assert.deepEqual(t.view().map(row=>row.outcome.reply),['missing_reply','done']);
});
