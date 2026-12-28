import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { compile } from 'svelte/compiler';
import { render } from 'svelte/server';
import { readElicitation, validateElicitationAnswer } from '../bridge/doubao-elicitation.js';
import { doubaoReplies, doubaoToolLabel, permissionSummary, replyLink } from '../bridge/doubao-reply.js';
import { listReplyFiles, readReplyFile, recordReplyFiles, verifyReplyFile } from '../bridge/doubao-reply-files.js';
import { publishImage } from '../bridge/doubao-assets.js';

const components = registerHooks({
  load(url, context, next) {
    if (!url.endsWith('.svelte')) return next(url, context);
    const source = readFileSync(new URL(url), 'utf8');
    const { js } = compile(source, { generate: 'server', filename: new URL(url).pathname });
    return { format: 'module', shortCircuit: true, source: js.code };
  },
});
const { default: Messages } = await import('../src/components/DoubaoMessages.svelte');
components.deregister();

const page = { fileKey: 'designA', pageId: '1:1', fileName: 'Campaign', pageName: 'Launch' };
const { fileKey } = page;
const layer = { fileKey, nodeId: '2:3', name: 'Poster' };
const summary = ({ requestId, status, canvas }) => ({ requestId, status, canvas });
const texts = rows => rows.map(row => row.text);

function transcript(user = { text: 'Design', selection: page }, requestId = 'turn-a') {
  const events = [];
  const add = (kind, data) => events.push({ kind, data, seq: events.length + 1, requestId });
  function next(id, input) {
    requestId = id;
    if (input) add('user', typeof input === 'string' ? { text: input, selection: page } : input);
  }
  const start = (callId, writes = true, description) => add('canvas_started', { callId, writes, description, binding: { requestId, ...page } });
  const finish = (callId, output) => add('canvas_finished', { callId, state: output ? 'done' : 'unknown',
    result: output && { ...page, ...output } });
  function canvas(callId, result, writes = true) {
    start(callId, writes);
    finish(callId, result);
  }
  const end = (state = 'done') => add('finished', { state, stopReason: state === 'done' ? 'end_turn' : state });
  const text = (value, messageId) => add('native', { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: value } });
  const tool = (toolCallId, title, status) => add('native', {
    sessionUpdate: title ? 'tool_call' : 'tool_call_update', toolCallId, title, status,
  });
  const replies = (state = 'running', files) => doubaoReplies(events, state, files);
  const view = (props = {}, files) => {
    const state = events.findLast(event => event.requestId === requestId && event.kind === 'finished')?.data.state ?? 'running';
    const messages = replies(state, files);
    const { body } = render(Messages, { props: { messages, skills: [], chatId: 'demo', executionOpen: {}, state, ...page,
      retryFiles: () => {}, fileIndexReady: true, ...props } });
    return { reply: messages[0], html: body.replace(/<!--[\s\S]*?-->/g, '') };
  };
  next(requestId, user);
  return { events, get requestId() { return requestId; }, add, next, start, finish, canvas, text, tool, end, replies, view };
}

test('stored session registration timeouts explain the request was never submitted', () => {
  const t = transcript('检查选区');
  t.add('finished', { state: 'failed', error: '豆包 session/new 超时；不会自动重发任务。',
    mcpRegistration: { transport: null, reason: 'timeout', durationMs: 60567 } });
  const [registration] = t.replies('failed');
  assert.deepEqual(registration.notices, ['连接豆包超时，请稍后重试。']);
  assert.deepEqual(summary(registration), { requestId: 'turn-a', status: 'not_sent', canvas: null });

  t.next('next', '继续');
  t.add('started', { sessionId: 'active' });
  t.add('finished', { state: 'interrupted', error: '连接中断，请核对本轮结果。' });
  const [, interrupted] = t.replies('interrupted');
  assert.deepEqual(interrupted.notices, ['连接中断。']);
  assert.deepEqual(summary(interrupted), { requestId: 'next', status: 'missing_reply', canvas: null });
});

test('known connector notices are concise and never rewrite user and assistant messages', () => {
  const rawNotice = '此对话已达事件保存上限，已请求终止本轮。请核对已有结果后新建对话。';
  const t = transcript(rawNotice);
  t.text('请先核对原稿。示例命令：Bash: echo "hi"', 'reply');
  t.add('state', { state: 'cancelling', error: rawNotice });
  t.add('finished', { state: 'cancelled', error: rawNotice, warning: '画布撤销没有得到回执，请先回读结果。' });
  const [turn] = t.replies('cancelled');
  assert.deepEqual(turn.notices, ['对话已达到长度上限，请新建对话。']);
  assert.equal(turn.users[0].text, rawNotice);
  assert.deepEqual(texts(turn.body), ['请先核对原稿。示例命令：Bash: echo "hi"']);
});

test('tool labels explain known actions without losing command text or descriptive titles', () => {
  const command = 'cat "设计 说明.md"';
  assert.deepEqual(doubaoToolLabel({ title: 'Bash' }), { text: '运行命令', detail: undefined });
  assert.equal(doubaoToolLabel({ title: 'mcp__vizzie-figma__figma_context' }).text, '读取 Figma 选区');
  assert.equal(doubaoToolLabel({ title: '正在使用mcp__acp_123abc__figma_context获取设计信息' }).text, '读取 Figma 选区');
  assert.equal(doubaoToolLabel({ title: 'mcp__acp_123abc__figma_operations' }).text, '操作 Figma 画布');
  assert.equal(doubaoToolLabel({ kind: 'delete' }).text, '删除内容');

  const t = transcript('检查设计');
  t.tool('command', 'Bash: ' + command, 'in_progress');
  assert.equal(t.replies()[0].steps[0].text, '运行命令');
  t.tool('command', 'Bash', 'completed');
  t.tool('named', 'Read the design brief (README.md)', 'in_progress');
  const [turn] = t.replies();
  assert.equal(turn.steps[0].detail, command);
  assert.equal(turn.steps[1].text, 'Read the design brief (README.md)');
});

test('terminal evidence distinguishes pre-prompt failure, cancellation, and a legacy restart', () => {
  const t = transcript('Edit the canvas');
  assert.equal(t.replies('interrupted')[0].status, 'unknown');
  assert.equal(t.replies('failed')[0].status, 'unknown');
  t.add('finished', { state: 'failed', error: 'Model is no longer available' });
  assert.equal(t.replies('failed')[0].status, 'not_sent');

  t.next('turn-b', 'Try again');
  t.add('started', {});
  t.add('state', { state: 'cancelling' });
  assert.equal(t.replies('cancelling')[1].status, null);
  assert.equal(t.replies('interrupted')[1].status, 'missing_reply');
  t.add('finished', { state: 'cancelled', stopReason: 'cancelled' });
  assert.equal(t.replies('cancelled')[1].status, 'cancelled');

  t.next('turn-c', 'Try a different request');
  t.add('finished', { state: 'cancelled', error: 'Cancelled in preparation before sending' });
  const cancelled = t.replies('cancelled')[2];
  assert.equal(cancelled.status, 'cancelled');
  assert.deepEqual(cancelled.notices, ['Cancelled in preparation before sending']);
});

test('a verified batch without named deliverables survives loss of the final reply', () => {
  const t = transcript('Remove a layer');
  t.add('started', {});
  t.canvas('delete', { results: [{ removed: '1:2' }], deliverables: [] });
  t.text('Partial reply', 'reply');
  t.add('finished', { state: 'failed', error: 'Connection closed during the prompt' });

  const { reply: turn, html } = t.view();
  assert.doesNotMatch(html, /0 个图层|已写入/);
  assert.deepEqual(summary(turn), { requestId: 'turn-a', status: 'missing_reply', canvas: [] });
  assert.equal(turn.steps[0].status, 'completed');
  assert.deepEqual(texts(turn.body), ['Partial reply']);
});

test('refusal, missing reply and truncated output have distinct terminal states', () => {
  const t = transcript('Inspect this file');
  t.add('started', {});
  t.add('finished', { state: 'failed', stopReason: 'refusal' });
  assert.equal(t.replies()[0].status, 'refused');
  t.next('empty', 'Inspect again');
  t.add('started', {});
  t.text('  ', 'empty');
  t.end();
  assert.equal(t.replies()[1].status, 'missing_reply');

  t.next('turn-b', 'Create a layer and export a file');
  t.add('started', {});
  t.canvas('write', { deliverables: [{ fileKey: 'file', nodeId: '1:2', name: 'Created layer' }] });
  t.add('file', { path: '/tmp/report.md', name: 'report.md' });
  t.text('Partial answer', 'partial');
  t.add('finished', { state: 'failed', stopReason: 'max_tokens' });
  const truncated = t.replies().at(-1);
  assert.deepEqual(summary(truncated), { requestId: 'turn-b', status: 'incomplete', canvas: [] });
  assert.equal(truncated.steps[0].status, 'completed'); // The layer itself belongs to a different file.
  assert.deepEqual(texts(truncated.body), ['Partial answer']);
  assert.equal(truncated.fileReferences[0]?.name, 'report.md');
});

test('native text survives a failed or unconfirmed trailing tool, independently of canvas evidence', () => {
  for (const canvasUnconfirmed of [false, true]) {
    const deliverable = { fileKey, nodeId: '1:2', name: 'Button' };
    const t = transcript('创建并更新 Button 组件');
    t.canvas('create', { deliverables: [deliverable] });
    t.tool('update', '更新组件', 'in_progress');
    if (canvasUnconfirmed) t.start('canvas-update');
    t.text('正在更新，请稍等。', 'progress');
    if (canvasUnconfirmed) t.finish('canvas-update');
    t.tool('update', '', canvasUnconfirmed ? 'completed' : 'failed');
    t.end();

    const [turn] = t.replies('done');
    assert.equal(turn.status, 'done');
    assert.deepEqual(texts(turn.body), ['正在更新，请稍等。']);
    assert.deepEqual(turn.canvas, [deliverable]);
    assert.equal(turn.steps.at(-1).status, canvasUnconfirmed ? 'completed' : 'failed');
  }
});

test('read-only receipts do not claim a write or hide earlier text when the last read fails', () => {
  const t = transcript('Inspect the canvas');
  t.canvas('read', { deliverables: [layer] }, false);
  t.text('第二版更适合。');
  t.canvas('lost-read', undefined, false);
  t.add('finished', { state: 'done', stopReason: 'end_turn', canvasOutcome: 'unknown', warning: 'Missing revocation receipt' });
  const { html, reply } = t.view();
  assert.deepEqual(summary(reply), { requestId: 'turn-a', status: 'done', canvas: null });
  assert.deepEqual(reply.notices, []);
  assert.equal(reply.steps[1].status, 'unknown');
  assert.deepEqual(texts(reply.body), ['第二版更适合。']);
  assert.match(html, /第二版更适合。.*复制回复内容/s);
});

test('a missing receipt keeps the source only for a closed turn with a write', () => {
  for (const [writes, state] of [[true, 'done'], [false, 'done'], [true, 'interrupted']]) {
    const t = transcript(state === 'interrupted' ? 'Design a variant' : null);
    if (state === 'interrupted') {
      t.text('[Image](https://p5-flow-imagex-sign.byteimg.com/result)');
      assert.equal(t.replies()[0].canvas, null);
    }
    t.start('pending', writes);
    assert.equal(t.replies()[0].canvas, null);
    t.add('finished', { state });
    assert.deepEqual(t.replies()[0].canvas, writes ? [] : null);
  }
});

test('late receipts update only the original write without replacing reply text or terminal status', () => {
  const verified = { fileKey, nodeId: '2:1', name: 'Already verified' };
  const recovered = { fileKey, nodeId: '2:2', name: 'Recovered' };
  const t = transcript('Create two nodes and remove a third');
  t.canvas('verified', { deliverables: [verified] });
  t.canvas('lost');
  t.start('missing');
  t.text('The first node is ready.', 'reply');
  t.add('finished', { state: 'interrupted', canvasOutcome: 'unknown', warning: 'Missing revocation receipt' });

  const [mixed] = t.replies('interrupted');
  assert.deepEqual(summary(mixed), { requestId: 'turn-a', status: 'missing_reply', canvas: [verified] });
  assert.equal(mixed.steps[1].status, 'unknown');

  t.next('turn-b', 'Inspect a new selection');
  t.canvas('lost', { deliverables: [recovered] }, false); // Same call ID, different request and a read.
  t.add('finished', { state: 'done' });
  t.next('turn-a');
  t.finish('lost', { pageId: 'wrong-page', deliverables: [recovered] });
  t.finish('lost', { fileKey: 'wrong-file', deliverables: [recovered] });
  t.finish('unbound', { deliverables: [recovered] });
  assert.deepEqual(summary(t.replies('done')[0]), summary(mixed));
  t.finish('lost', { deliverables: [recovered] });
  t.finish('lost', { deliverables: [{ ...recovered, nodeId: '2:9' }] }); // Duplicate cannot override the first bound success.
  t.finish('missing', { deliverables: [] });

  const [original, next] = t.replies('done');
  assert.deepEqual(summary(original), { ...summary(mixed), canvas: [verified, recovered] });
  assert.deepEqual(texts(original.body), texts(mixed.body));
  assert.deepEqual(original.notices, []);
  assert.deepEqual(original.steps.map(step => step.status), ['completed', 'completed', 'completed']);
  assert.deepEqual(summary(next), { requestId: 'turn-b', status: 'done', canvas: null });
});

test('unconfirmed and failed writes stay unknown until a verified late receipt arrives', () => {
  for (const state of ['unknown', 'failed']) {
    const t = transcript('Update two layers');
    t.start('pending', true, '调整主标题');
    t.add('canvas_finished', { callId: 'pending', state, error: state === 'failed' ? 'One operation was already applied' : undefined });
    if (state === 'unknown') t.end();
    else t.add('finished', { state: 'done' });
    const { html, reply } = t.view();
    assert.deepEqual(summary(reply), { requestId: 'turn-a', status: state === 'unknown' ? 'missing_reply' : 'done', canvas: [] });
    assert.equal(reply.steps[0].status, 'unknown');
    assert.doesNotMatch(html, /暂时无法确认|在画布定位/);
    t.add('canvas_finished', { callId: 'pending', state: 'done', reconciled: true, result: { ...page, deliverables: [layer] } });
    assert.match(t.view().html, /在画布定位「Poster」/);
  }
});

test('the latest running work replaces progress in place and final prose streams before completion', () => {
  const t = transcript({ text: 'Check these layers', selection: { nodes: [{ name: 'Selected' }] } });
  t.add('native', { sessionUpdate: 'plan', entries: [{ status: 'in_progress' }] });
  t.text('I will inspect the selected layers.', 'progress');
  const { reply: progress, html } = t.view();
  assert.match(html, /vd-exec-label[^>]*>I will inspect the selected layers\./);
  assert.deepEqual(progress.body, []);

  t.tool('a', 'Read text', 'in_progress');
  t.tool('b', 'Check layout', 'in_progress');
  const expanded = { executionOpen: { 'demo/turn-a/active': true } };
  assert.match(t.view().html, /vd-exec-label[^>]*>Check layout/);
  assert.match(t.view(expanded).html, /Check layout.*?处理中/s);
  t.tool('b', '', 'completed');
  assert.match(t.view().html, /vd-exec-label[^>]*>Read text/);
  assert.match(t.view(expanded).html, /Read text.*?处理中.*?Check layout.*?完成/s);
  t.tool('a', '', 'completed');
  t.text('The result is', 'reply');
  t.text(' ready.', 'reply');
  t.add('native', { sessionUpdate: 'plan', entries: [{ status: 'in_progress' }] });
  const live = t.replies()[0];
  assert.equal(live.done, false);
  assert.deepEqual(texts(live.body), ['The result is ready.']);
  assert.deepEqual(texts(live.steps), ['I will inspect the selected layers.', 'Read text', 'Check layout']);
  assert.equal(live.users[0].selection.nodes[0].name, 'Selected');

  t.add('finished', { state: 'done' });
  const done = t.replies('done')[0];
  assert.equal(done.done, true);
  assert.deepEqual(texts(done.body), ['I will inspect the selected layers.', ...texts(live.body)]);
});

test('plain text streams across multiple segments and remains available across turns', () => {
  const t = transcript('Explain this');
  t.text('First ', 'same');
  t.text('point', 'same');
  t.text('Second point', 'second');
  const [first] = t.replies();
  assert.deepEqual(texts(first.body), ['First point', 'Second point']);
  assert.deepEqual(first.steps, []);
  t.add('finished', { state: 'done' });
  t.next('turn-b', 'Please continue');
  t.text('New ', undefined);
  t.text('reply', undefined);
  assert.deepEqual(t.replies().map(turn => [turn.done, ...texts(turn.body)]), [
    [true, 'First point', 'Second point'], [false, 'New reply'],
  ]);
});

test('a trailing tool result does not remove final text and failed or interrupted work stays inspectable', () => {
  const t = transcript('Inspect the canvas');
  t.tool('a', 'Read canvas', 'in_progress');
  t.text('The inspection is complete.', 'final');
  t.tool('a', '', 'completed');
  t.end();
  const [completed] = t.replies('done');
  assert.equal(completed.status, 'done');
  assert.deepEqual(texts(completed.body), ['The inspection is complete.']);

  t.next('turn-b', 'Update the canvas');
  t.start('update');
  t.text('The file changed before I could write.', 'progress');
  assert.equal(t.replies()[1].done, false);
  t.add('state', { state: 'interrupted', error: 'Connection interrupted' });
  const failed = t.replies('interrupted')[1];
  assert.equal(failed.done, true);
  assert.deepEqual(failed.canvas, []);
  assert.deepEqual(failed.notices, ['Connection interrupted']);
  assert.deepEqual(texts(failed.body), ['The file changed before I could write.']);
});

test('each pending permission stays actionable until a decision or cancellation', () => {
  const t = transcript('Review versions');
  t.tool('check', 'Check layout', 'in_progress');
  t.add('permission', { id: 'a', tool: { title: 'Allow read' }, options: [{ optionId: 'allow' }] });
  t.add('permission', { id: 'b', tool: { title: 'Allow export' }, options: [{ optionId: 'allow' }] });
  assert.deepEqual(t.replies()[0].permissions.map(item => item.id), ['a', 'b']);
  t.add('permission_resolved', { id: 'a', outcome: 'selected' });
  const [partial] = t.replies();
  assert.deepEqual(partial.permissions.map(item => item.id), ['b']);
  assert.equal(partial.steps.find(item => item.id === 'a').resolution, '已处理');
  t.add('finished', { state: 'cancelled' });
  const [cancelled] = t.replies('cancelled');
  assert.deepEqual(cancelled.permissions, []);
  assert.deepEqual(texts(cancelled.steps), ['Check layout', 'Allow read']);
  assert.equal(cancelled.status, 'cancelled');
});

test('standalone canvas links prioritize and deduplicate confirmed outputs without consuming inline sources', () => {
  const overview = { fileKey, nodeId: '2:1', name: 'Master section' };
  const child = { fileKey, nodeId: '2:2', name: 'Component A' };
  const unrelated = { fileKey, nodeId: '9:1', name: 'Original' };
  const overviewUrl = 'https://www.figma.com/design/designA/screen?node-id=2-1';
  const childUrl = 'https://www.figma.com/file/designA?node-id=2%3A2';
  const t = transcript('Create design options');
  t.canvas('read', { deliverables: [unrelated] }, false);
  t.canvas('write', { deliverables: [child, overview, { ...overview, fileKey: 'wrong-file' }] });
  t.canvas('repeat', { deliverables: [child] });
  t.canvas('missing', { pageId: 'wrong-page', deliverables: [unrelated] });
  t.text('[Overview](' + overviewUrl + ')', 'overview');
  t.text(overviewUrl, 'duplicate');
  t.text('[Unconfirmed](https://www.figma.com/design/designA?node-id=12-1)', 'unconfirmed');
  t.text('See the [component](' + childUrl + ') and [brief](https://example.test/brief).', 'reply');
  t.add('finished', { state: 'done' });

  t.next('turn-b');
  t.finish('write', { deliverables: [overview] }); // Same call ID, no matching write in this turn.
  const [result, other] = t.replies('done');
  assert.equal(other.canvas, null);
  assert.deepEqual(result.canvas, [{ ...overview, name: 'Overview' }, child]);
  assert.deepEqual(result.body.map(row => row.role), ['assistant', 'assistant']);
  assert.match(result.body[0].text, /Unconfirmed/);
  assert.match(result.body[1].text, /\[component\].*\[brief\]/);
  assert.deepEqual(replyLink(childUrl).target, { fileKey, nodeId: '2:2' });
  for (const href of ['https://figma.com.example.test/design/designA?node-id=2-2', 'https://figma.com/design/designA']) {
    assert.deepEqual(replyLink(href), { href });
  }
  assert.equal(replyLink('https://figma.com/design/designA?node-id=bad'), null);
});

test('canvas export evidence classifies old images and preserves separately published images for the same hash', () => {
  const attachment = 'figma.png';
  const old = { id: 'old', name: attachment };
  const output = { id: 'unknown', name: attachment };
  const both = { id: 'new', name: 'delivered.png' };
  const t = transcript('Deliver the image');
  t.tool('export', 'Check the artwork', 'in_progress');
  t.start('legacy', false);
  t.add('image', old);
  t.finish('legacy', { results: [{ asset: old }] });
  t.start('modern', false);
  t.add('image', { ...both, source: 'canvas', canvasCallId: 'modern' });
  t.finish('modern', { results: [{ asset: both }] });
  t.tool('export', '', 'completed');
  t.add('image', output);
  t.add('image', { ...both, source: 'published' });
  t.text('Art ready.', 'reply');
  t.add('finished', { state: 'done' });

  const result = t.replies('done')[0];
  assert.deepEqual(result.steps[0].images.map(item => item.id), [old.id, both.id]);
  assert.deepEqual(result.images.map(item => item.id), [output.id, both.id]);
});

test('old path records require exact assistant evidence and show no local path even without a file', () => {
  const t = transcript('offer.md\n\nPath: /somewhere/offer.md');
  t.text('private.md\n\nPath: /different/place/private.md', 'missing');
  t.text('ready.md\n\nPath: /working/ready.md', 'attachment');
  t.text('A mention of another.md and [a source](https://example.test).', 'reply');
  t.add('finished', { state: 'done' });
  const files = { 'turn-a': [{ id: 'a', name: 'ready.md', reference: 2 }] };
  const turn = t.replies('done', files)[0];
  assert.deepEqual(turn.fileReferences.map(item => item.name), ['private.md', 'ready.md']);
  assert.deepEqual(texts(turn.body), ['private.md', 'A mention of another.md and [a source](https://example.test).']);
  assert.deepEqual(turn.files, files['turn-a']);
});

test('legacy image references are removed only for the current turn and preserve ordinary paths', () => {
  const id = 'b'.repeat(64);
  const asset = { id, name: 'original.png', path: '/work/assets/' + id + '.png' };
  const t = transcript('Deliver the image');
  t.add('image', asset);
  t.text(id + '.png\n\nPath: ' + asset.path + '\n\n![Preview](' + asset.path + ')', 'legacy');
  t.text('To verify another implementation:\nPath: /tools/check.png\n\nOriginal details remain.', 'reply');
  t.add('finished', { state: 'done' });
  t.next('turn-b', 'What is this filename?');
  t.text(id + '.png', 'filename');
  t.add('finished', { state: 'done' });

  const [a, b] = t.replies('done');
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
  assert.deepEqual(reply.users[0].attachments, [attachment]);
  assert.deepEqual(reply.steps.map(step => step.resolution), ['已允许本次操作', '已拒绝']);
  assert.equal(reply.canvas, null);
  assert.equal(reply.finishedAt - reply.sentAt, 10000);
});

test('closing pending questions and permissions preserves the final reply and canvas proof',()=>{
  const t = transcript('Continue');
  t.add('question', { id: 'input', fields: [{ key: 'choice', title: 'Name' }] });
  t.add('permission', { id: 'access', options: [] });
  t.canvas('write', { deliverables: [] });
  t.text('Four instances saved.','answer');
  t.add('permission_resolved',{id:'access',outcome:'cancelled'});
  assert.deepEqual(t.replies()[0].permissions, []);
  t.add('question_resolved',{id:'input',action:'cancel'});
  t.end();
  const { reply: turn, html } = t.view();
  assert.deepEqual(texts(turn.body),['Four instances saved.']);
  assert.equal(turn.status,'done');
  assert.deepEqual(turn.canvas, []);
  assert.equal(turn.steps.find(step => step.role === 'tool').status, 'completed');
  assert.doesNotMatch(html, /0 个图层|已写入/);
  assert.equal(turn.questions[0].resolution.action,'cancel');
});

test('native transport errors do not expose endpoints or suggest repeating writes', () => {
  for (const message of ['Network unavailable: error sending request for url (https://example.test/agent)',
    'Internal error: Execution could not be confirmed stopped. This session is history-only.',
    'Internal error: MCP server startup failed.']) {
    const t = transcript('移动矩形');
    t.add('finished',{state:'failed',error:message});
    const notices=t.replies('failed')[0].notices;
    assert.equal(notices.length,1);
    assert.doesNotMatch(notices[0],/example.test|MCP|Internal error|Network unavailable|重新发送/);
  }
});

test('the transcript preserves skill position and collapses only linked, successfully retried non-dispatches', () => {
  const draft = {text:'a  b',skill:'example',skillOffset:2};
  const t = transcript(draft);
  t.add('started', {});
  t.add('finished', {state:'failed', rejected:true});
  assert.equal(t.replies()[0].status,'not_sent');
  t.next('independent', draft);
  t.add('started', {});
  t.add('finished', { state: 'done' });
  t.next('second', {...draft,retryOf:'turn-a'});
  t.add('finished', { state: 'failed' });
  t.next('third', {...draft,retryOf:'second'});
  t.add('started', {});
  assert.equal(t.replies().length,4);
  t.add('finished', { state: 'done' });
  const restored = doubaoReplies(JSON.parse(JSON.stringify(t.events)), 'done');
  assert.deepEqual(restored.map(row=>row.requestId),['independent','third']);
  assert.equal(restored[1].users[0].skillOffset,2);
  assert.equal(restored[1].users[0].retryOf,'second');
});

test('stopping does not publish an apparent file path from a progress message', () => {
  const t = transcript('Show the draft');
  t.text('draft.txt\n\nPath: /sample/draft.txt');
  t.start('other', false);
  t.add('finished', { state: 'cancelled' });
  assert.deepEqual(t.replies('cancelled')[0].fileReferences, []);
});

test('an unconfirmed delivery cannot be hidden by a later successful request', () => {
  const t = transcript('same');
  t.add('started',{});
  t.add('finished', { state: 'interrupted' });
  t.next('retry', {text:'same',retryOf:'turn-a'});
  t.add('started',{});
  t.add('finished', { state: 'done' });
  assert.deepEqual(t.replies().map(row=>row.status),['missing_reply','done']);
});

test('partial native history can fill gaps without erasing or duplicating visible answers', () => {
  const t = transcript('Continue');
  t.add('started', { sessionId: 'bound' });
  t.text('Already visible', 'first');
  t.text('Part', 'next');
  t.add('finished', { state: 'done' });
  const recover = answers => t.add('native_history', { sessionId: 'bound', tools: [],
    answers: answers.map(([messageId, text]) => ({ messageId, text, final: true })) });
  recover([['first', 'Already'], ['next', 'Part two'], ['third', 'Late']]);
  recover([['different-id', 'Already visible'], ['next', 'Other'], ['third', 'Late']]);
  assert.deepEqual(texts(t.replies('done')[0].body), ['Already visible', 'Part two', 'Late']);
});

test('a question presents the original reply with a separate step count and no invented checklist totals', () => {
  for (const answer of ['甲、乙、丙', '甲、乙、丙。6/8 已核对。']) {
    const t = transcript({ text: '哪三张' });
    t.tool('file', 'local_runtime', 'in_progress');
    assert.match(t.view().html, /vd-exec-count">1 步/);
    assert.doesNotMatch(t.view().html, /核验/);
    t.tool('file', '', 'completed');
    t.text(answer);
    t.end();
    const { html } = t.view();
    assert.ok(html.includes(answer));
    assert.match(html, /vd-exec-count">已完成 1 步/);
    assert.doesNotMatch(html.replace(answer, ''), /6\/8|核验|核对|任务完成|已写入|Campaign/);
  }
});

test('interrupted writes retain confirmed links and use the standard reply status', () => {
  const t = transcript();
  t.canvas('write', { deliverables: [layer] });
  t.canvas('lost');
  t.end();
  const { html } = t.view({ fileKey: 'another' });
  assert.match(html, /Campaign \/ Launch/);
  assert.match(html, /www.figma.com\/design\/designA\/\?node-id=2%3A3/);
  assert.match(html, /Poster/);
  assert.doesNotMatch(html, /改动暂时无法确认/);
  assert.match(html, /已写入画布.*?1 个图层/s);
  assert.doesNotMatch(html, /已完成|未收到最终回复/);
  const stop = transcript();
  stop.canvas('write');
  stop.end('cancelled');
  const { html: stopped } = stop.view();
  assert.doesNotMatch(stopped, /暂时无法确认画布/);
  assert.match(stopped, /已停止/);
});

test('a standalone link remains copyable and its actual export preview is visible outside the tool log', () => {
  const t = transcript();
  t.canvas('write', { deliverables: [layer] });
  t.start('read', false);
  const asset = { id: 'img', name: 'preview.png', source: 'canvas', canvasCallId: 'read', exported: true };
  t.add('image', asset);
  t.finish('read', { results: [{ asset, nodeId: layer.nodeId }] });
  const href = 'https://www.figma.com/design/designA/demo?node-id=2-3';
  t.text('[Poster A](' + href + ')');
  const { html: live } = t.view();
  assert.match(live, /在画布定位「Poster A」/);
  assert.match(live, /<figure/);
  assert.doesNotMatch(live, /暂时无法确认/);
  t.end();
  const { html, reply } = t.view();
  assert.match(html, /Poster A/);
  assert.match(html, /复制回复内容/);
  assert.match(html, /<figure/);
  assert.match(html, /已写入画布.*?<\/details>.*?<figure/s);
  assert.doesNotMatch(html, /未收到最终回复|放入并定位/);
  assert.deepEqual(reply.links, [href]);
});

test('reference images and previews from before an edit stay in the process, not the delivery', () => {
  for (const edit of [false, true]) {
    const t = transcript();
    const asset = { id: 'original', source: 'canvas', canvasCallId: 'read', exported: true, name: 'ref.png' };
    t.start('read', false);
    t.add('image', asset);
    t.finish('read', { results: [{ asset, nodeId: layer.nodeId }] });
    if (edit) {
      t.canvas('edit', { deliverables: [layer] });
    }
    t.text('标题位于左上方。');
    t.end();
    const { html, reply } = t.view();
    assert.equal(reply.images.length, 0);
    assert.equal(reply.steps.flatMap(step => step.images || []).length, 1);
    assert.doesNotMatch(html, /<figure|ref.png/);
  }
});

test('published images appear on arrival exactly once, without requiring a closing message', () => {
  const t = transcript();
  const asset = { id: 'out', name: 'first.png', source: 'published', mimeType: 'image/png' };
  t.add('image', asset);
  assert.match(t.view().html, /first.png/);
  t.add('image', asset);
  t.end();
  const { html } = t.view();
  assert.equal(html.match(/放入并定位/g)?.length, 1);
  assert.doesNotMatch(html, /未收到最终回复/);
});

test('bold and table links replace result buttons while code examples retain the button', () => {
  const url = 'https://www.figma.com/design/designA/demo?node-id=';
  for (const icon of ['', '✅', '⚠️']) {
    const label = icon ? '封面' : 'Poster';
    const text = icon ? '| 成品 | 版本 |\n|---|---|\n| ' + icon + ' [封面](' + url + '2-3) | A |'
      : 'See **[Poster](' + url + '2-3)**';
    const t = transcript();
    t.canvas('write', { deliverables: [layer, { ...layer, nodeId: '2:4', name: 'Cover' }] });
    t.text(text + '\n\nExample: `' + url + '2-4`.');
    t.end();
    const { html } = t.view();
    assert.equal(html.split('在画布定位「' + label + '」').length, 2);
    assert.equal(html.match(/在画布定位「Cover」/g)?.length, 1);
    if (icon) {
      assert.ok(html.includes(icon));
      assert.doesNotMatch(html, /\[封面\]|在画布定位「Poster」/);
    }
    const { html: otherFile } = t.view({ fileKey: 'another' });
    assert.equal(otherFile.split('href="' + url + '2-3"').length, 2);
    assert.doesNotMatch(otherFile, /在 Figma 打开「Poster」/);
    assert.match(otherFile, /在 Figma 打开「Cover」/);
  }
});

async function fileTurn(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'vd-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const turn = transcript(undefined, randomUUID());
  const { events, requestId } = turn;
  const id = randomUUID();
  const chat = { id, cwd: path.join(root, 'workspaces', id), events, state: 'done', replyFiles: {} };
  await mkdir(chat.cwd, { recursive: true });
  async function publish(name, content) {
    await writeFile(path.join(chat.cwd, name), content);
    turn.add('file', await verifyReplyFile(root, chat, requestId, name));
  }
  async function finishTurn() {
    turn.end();
    chat.replyFiles[requestId] = await recordReplyFiles(root, chat, requestId, chat.state);
    return chat.replyFiles[requestId];
  }
  return { root, chat, requestId, turn, publish, finishTurn };
}

test('a canvas export republished as an image or file has one download and retains its separate copy', async t => {
  const { root, chat, turn, publish, finishTurn } = await fileTurn(t);
  const digest = text => createHash('sha256').update(text).digest('hex');
  const image = { id: digest('image'), name: 'export.png', exported: true };
  turn.add('export', image);
  turn.add('image', { ...image, source: 'published' });
  assert.match(turn.view().html, /放入并定位/);
  turn.add('export', { id: digest('drawing'), name: 'export.svg', exported: true });
  for (const [name, content] of [['Poster.png', 'image'], ['Poster.svg', 'drawing'], ['export.png', 'different']]) {
    await publish(name, content);
  }
  await finishTurn();
  const index = await listReplyFiles(root, chat);
  const { html, reply } = turn.view({}, index);
  assert.deepEqual(reply.images.map(asset => asset.name), ['Poster.png']);
  assert.deepEqual(reply.exports.map(asset => asset.name), ['Poster.svg']);
  assert.deepEqual(reply.files.map(file => file.name), ['export.png']);
  assert.deepEqual(reply.unavailable, []);
  for (const asset of [...reply.images, ...reply.exports]) {
    const [request, file] = asset.fallback.split('/');
    assert.equal(digest(await readReplyFile(root, chat, request, file)), asset.id);
  }
  assert.equal(html.match(/title="下载文件"/g)?.length, 2);
  assert.equal(html.match(/放入并定位/g)?.length, 1);
  assert.doesNotMatch(html, /重新查找/);
});

test('a failed or disconnected turn keeps the last group of messages without declaring a final answer', () => {
  for (const state of ['failed', 'interrupted']) {
    const t = transcript();
    t.text('早先的进度。');
    t.canvas('read', {}, false);
    for (const text of ['第一个建议。', '第二个建议。', '另一个说明。']) {
      t.text(text, randomUUID());
    }
    t.canvas('lost', undefined, false);
    t.end(state);
    const { html, reply } = t.view();
    assert.equal(reply.status, 'missing_reply');
    assert.deepEqual(reply.body, []);
    assert.doesNotMatch(html, /早先的进度/);
    assert.equal(reply.interruptedText, '第一个建议。\n\n第二个建议。\n\n另一个说明。');
    assert.match(html, /第一个建议。.*第二个建议。.*另一个说明。/s);
    assert.match(html, /复制回复内容/);
  }
});

test('all published files can be retrieved, missing historical artifacts retain names only', async t => {
  const { root, chat, requestId, turn, publish, finishTurn } = await fileTurn(t);
  for (let i = 1; i <= 9; i++) await publish('poster-' + i + '.txt', 'Version ' + i);
  await finishTurn();
  const index = await listReplyFiles(root, chat);
  const files = index[requestId];
  assert.equal(files.length, 9);
  for (const file of files) {
    const bytes = await readReplyFile(root, chat, requestId, file.id);
    assert.equal(bytes.toString(), 'Version ' + file.reference);
  }
  assert.doesNotMatch(turn.view({}, index).html, /未收到最终回复|重新查找/);
  await unlink(path.join(chat.cwd, files[8].name));
  assert.equal((await readReplyFile(root, chat, requestId, files[8].id)).toString(), 'Version 9');
  await unlink(chat.assets[chat.replyFiles[requestId][8].digest].path);
  assert.equal(await readReplyFile(root, chat, requestId, files[8].id), null);
  const { html: missing } = turn.view({}, await listReplyFiles(root, chat));
  assert.match(missing, /poster-9.txt/);
  assert.match(missing, /重新查找/);
  assert.ok(!missing.includes(root));
  assert.match(turn.view({ fileIndexFailed: true }).html, /重新加载文件/);
});

test('native files keep only the verified original when retention is unavailable', async t => {
  for (const failure of ['quota', 'storage']) await t.test(failure, async t => {
    const { root, chat, requestId, turn, finishTurn } = await fileTurn(t);
    const file = path.join(chat.cwd, 'weekly.csv');
    await writeFile(file, 'week one');
    if (failure === 'quota') chat.assets = { prior: { bytes: 256 * 1024 * 1024 } };
    else await writeFile(path.join(chat.cwd, 'assets'), 'storage unavailable');
    await assert.rejects(verifyReplyFile(root, chat, requestId, file));
    turn.text('weekly.csv\n\nPa', 'reply');
    turn.text('th: ' + file, 'reply');
    const [record] = await finishTurn();
    assert.equal(record.retainedPath, undefined);
    assert.equal((await listReplyFiles(root, chat))[requestId][0].id, record.id);
    assert.equal((await readReplyFile(root, chat, requestId, record.id)).toString(), 'week one');
    await writeFile(file, 'week two');
    assert.equal(await readReplyFile(root, chat, requestId, record.id), null);
  });
});

test('a stored reply never follows another path or substitutes modified bytes', async t => {
  const { root, chat, requestId, turn, finishTurn } = await fileTurn(t);
  const file = path.join(chat.cwd, 'weekly.csv');
  await writeFile(file, 'week one');
  turn.text('weekly.csv\n\nPath: ' + file);
  const [record] = await finishTurn();
  const copy = chat.assets[record.digest];
  const content = chat.events.find(e => e.kind === 'native').data.content;
  content.text = 'weekly.csv\n\nPath: ' + path.join(chat.cwd, 'other', 'weekly.csv');
  assert.equal(await readReplyFile(root, chat, requestId, record.id), null);
  content.text = 'weekly.csv\n\nPath: ' + file;
  await writeFile(copy.path, 'altered!');
  assert.equal((await readReplyFile(root, chat, requestId, record.id)).toString(), 'week one');
  await writeFile(file, 'week two');
  assert.equal(await readReplyFile(root, chat, requestId, record.id), null);
  await writeFile(copy.path, 'week one');
  assert.equal((await readReplyFile(root, chat, requestId, record.id)).toString(), 'week one');
  // An older fingerprint alone does not authorize a matching asset.
  delete record.retainedPath;
  assert.equal(await readReplyFile(root, chat, requestId, record.id), null);
});

test('repeated file declarations use the original reference without shifting later downloads', async t => {
  const { root, chat, requestId, turn, publish, finishTurn } = await fileTurn(t);
  await publish('next.txt', 'next.txt');
  await publish('first.txt', 'draft');
  await publish('first.txt', 'first.txt');
  for (const [index, name] of ['first.txt', 'first.txt', 'next.txt'].entries()) {
    turn.text(name + '\n\nPath: ' + path.join(chat.cwd, name), 'm' + index);
  }
  await finishTurn();
  const index = await listReplyFiles(root, chat);
  assert.deepEqual(index[requestId].map(f => f.reference), [1, 3]);
  assert.deepEqual(turn.view().reply.unavailable.map(f => f.name), ['first.txt', 'next.txt']);
  const { html, reply } = turn.view({}, index);
  assert.deepEqual(reply.body, []);
  assert.deepEqual(reply.unavailable, []);
  assert.equal(html.match(/title="下载文件"/g)?.length, 2);
  assert.doesNotMatch(html, /重新查找/);
  for (const file of index[requestId]) {
    assert.equal((await readReplyFile(root, chat, requestId, file.id)).toString(), file.name);
  }
});

test('local Markdown links use only the explicitly published exact path for this turn', () => {
  const t = transcript();
  const file = { name: 'cover.txt', path: '/sample/cover.txt' };
  const prose = '查看 [设计稿](' + file.path + ')，原始示例 [其他](/other/cover.txt)。';
  t.add('file', file);
  t.text(prose);
  t.end();
  const index = { [t.requestId]: [{ name: file.name, reference: 1, id: 'this-version' }] };
  const { html, reply } = t.view({}, index);
  assert.equal(reply.body[0].text, prose);
  assert.match(html, /title="下载 cover.txt"[^>]*>\s*设计稿/);
  assert.doesNotMatch(html, /\/sample\/cover.txt|title="下载文件"/);
  assert.match(html, /\[其他\]\(\/other\/cover.txt\)/);
  const { html: missing } = t.view();
  assert.doesNotMatch(missing, /title="下载 cover.txt"/);
  assert.match(missing, /重新查找/);
});

test('a matching retained image remains downloadable after only its working copy is removed', async t => {
  const { root, chat, requestId, turn, finishTurn } = await fileTurn(t);
  const file = path.join(chat.cwd, 'poster.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await writeFile(file, png);
  turn.add('file', await verifyReplyFile(root, chat, requestId, file));
  const image = await publishImage(chat, file);
  turn.add('image', { ...image, source: 'published' });
  const [{ id: fileId }] = await finishTurn();
  await unlink(file);
  const index = await listReplyFiles(root, chat);
  assert.deepEqual(await readReplyFile(root, chat, requestId, fileId), png);
  const { html } = turn.view({}, index);
  assert.doesNotMatch(html, /重新查找|下载文件/);
  assert.match(html, /放入并定位/);
  await writeFile(image.path, 'changed');
  assert.equal(await readReplyFile(root, chat, requestId, fileId), null);
  assert.match(turn.view({}, await listReplyFiles(root, chat)).html, /重新查找/);
});

test('history pairs only submitted fields and never assigns old flattened answers to guessed questions', () => {
  const form = readElicitation('Choose', { type: 'object', properties: {
    style: { type: 'string', title: 'Style' },
    color: { type: 'string', title: 'Color', minLength: 3 },
  }, required: ['color'] });
  assert.throws(() => validateElicitationAnswer(form, {}), /Color/);
  assert.throws(() => validateElicitationAnswer(form, { color: 'a' }), /Color.*3/);
  const answer = validateElicitationAnswer(form, { color: 'Blue' });
  assert.deepEqual(answer.answerPairs, [{ title: 'Color', answer: 'Blue' }]);
  function history(resolution) {
    const t = transcript();
    t.add('question', { id: 'q', ...form });
    t.add('question_resolved', { id: 'q', ...resolution });
    t.end();
    return t.view().html.replace(/<[^>]+>/g, ' ');
  }
  const accepted = history({ action: 'accept', ...answer });
  assert.match(accepted, /Color.*Blue/s);
  assert.doesNotMatch(accepted, /Style/);
  const legacy = history({ action: 'accept', answers: ['Blue'] });
  assert.match(legacy, /Blue/);
  assert.doesNotMatch(legacy, /Style|Color/);
  assert.match(history({ action: 'cancel', closedByUser: true }), /已关闭/);
  assert.match(history({ action: 'cancel' }), /已失效/);
});

test('permissions distinguish reads from removals and preserve commands without inferring safety', () => {
  const summary = operations => permissionSummary({ title: 'figma_operations', rawInput: { operations } }, page);
  assert.deepEqual(summary([{ op: 'inspect' }, { op: 'remove' }]), { text: '查看图层、删除图层', detail: 'Campaign / Launch' });
  const command = 'example-tool --input demo.txt';
  assert.equal(permissionSummary({ title: 'Bash', rawInput: { command } }).command, command);
});

test('canvas permissions identify the exact layer, keeping descriptions only when consistent with the operation', () => {
  const selection = { ...page, nodes: [{ id: '1:2', name: '主标题' }, { id: '2:3', name: '副标题' }] };
  const tool = { title: 'figma_operations', description: '更改标题', rawInput: { operations: [{ op: 'text_edit', nodeId: '1:2' }] } };
  assert.deepEqual(permissionSummary(tool, selection), { text: '修改「主标题」的文字', detail: 'Campaign / Launch' });
  const t = transcript({ text: '改字', selection });
  t.add('permission', { id: 'title', tool, options: [] });
  const { html } = t.view();
  assert.match(html, /修改「主标题」的文字/);
  assert.doesNotMatch(html, /更改标题/);
  assert.match(html, /<details>[\s\S]*1:2[\s\S]*<\/details>/);
  assert.deepEqual(permissionSummary(tool, page), { text: '更改标题', detail: 'Campaign / Launch' });
  const remove = { op: 'remove', nodeId: '2:3' };
  const deletion = { ...tool, rawInput: { operations: [remove] } };
  assert.equal(permissionSummary(deletion, selection).text, '删除「副标题」');
  assert.equal(permissionSummary(deletion, page).text, '删除图层');
  const batch = { ...tool, rawInput: { operations: [...tool.rawInput.operations, remove] } };
  assert.equal(permissionSummary(batch, selection).text, '修改「主标题」的文字、删除「副标题」');
  assert.equal(permissionSummary({ ...tool, description: '修改文字 1:2' }, page).text, '修改文字');
});

test('permission labels preserve custom scope in the rendered confirmation', () => {
  const t = transcript();
  t.add('permission', { id: 'read', tool: { title: 'Read' }, options: [
    { kind: 'allow_once', optionId: 'once', name: 'Allow once' },
    { kind: 'allow_always', optionId: 'always', name: '仅允许在当前文件夹中读取' },
  ] });
  const { html } = t.view();
  assert.match(html, /允许本次/);
  assert.match(html, /仅允许在当前文件夹中读取/);
  assert.doesNotMatch(html, /Allow once|始终允许/);
});

test('native slash-separated operation titles use the actual action, target and scope', () => {
  const selection = { ...page, nodes: [{ id: '2:3', name: '封面' }] };
  const tool = { title: 'vizzie-figma / figma_operations', description: '读取选区',
    rawInput: { operations: [{ op: 'remove', nodeId: '2:3' }, { op: 'create', props: { name: '新封面' } }] } };
  assert.deepEqual(permissionSummary(tool, selection), { text: '删除「封面」、创建「新封面」', detail: 'Campaign / Launch' });
  assert.equal(permissionSummary({ title: 'vizzie-figma / figma_context' }, selection).text, '读取 Figma 选区');
  assert.equal(permissionSummary({...tool,rawInput:{operations:[
    {op:'set',nodeId:'selected',fill:'#FF0000'}, {op:'create',name:'红色矩形'},
  ]}},selection).text,'修改「封面」、创建「红色矩形」');
  assert.equal(permissionSummary({ ...tool, title: 'other / figma_operations' }, selection).text, 'other / figma_operations');
  const t = transcript({ text: '改稿', selection });
  t.add('permission', { id: 'change', tool, options: [{ kind: 'allow_once', optionId: 'allow' }] });
  assert.match(t.view().html, /删除「封面」、创建「新封面」/);
  t.add('permission_resolved', { id: 'change', outcome: 'selected', optionId: 'allow' });
  assert.doesNotMatch(t.view().html, /已允许本次操作|等待授权|figma_operations/);
  assert.match(t.view({ executionOpen: { ['demo/' + t.requestId + '/active']: true } }).html, /已允许本次操作.*删除「封面」/);
});

test('stopping withdraws pending prompts without hiding earlier answers or decisions', () => {
  const t = transcript();
  const prompt = (id, command) => t.add('permission', { id, tool: { title: 'Bash', rawInput: { command } },
    options: [{ optionId: 'once', kind: 'allow_once' }] });
  const ask = (id, title) => t.add('question', { id, fields: [{ key: 'choice', title }] });
  prompt('yes', 'first-command');
  t.add('permission_resolved', { id: 'yes', outcome: 'selected', optionId: 'once' });
  ask('picked', 'Color');
  t.add('question_resolved', { id: 'picked', action: 'accept', answerPairs: [{ title: 'Color', answer: 'Blue' }] });
  prompt('pending', 'second-command');
  ask('pending-question', 'Style');
  const assertStopped = html => {
    assert.match(html, /已允许本次操作/);
    assert.match(html, /first-command/);
    assert.match(html, /Color.*Blue/s);
    assert.doesNotMatch(html, /second-command|Style|失效/);
  };
  const expanded = state => ({ executionOpen: { ['demo/' + t.requestId + '/' + state]: true } });
  assertStopped(t.view({ stopping: true, ...expanded('active') }).html);
  t.add('permission_resolved', { id: 'pending', outcome: 'cancelled' });
  t.add('question_resolved', { id: 'pending-question', action: 'cancel' });
  t.end('cancelled');
  assert.doesNotMatch(t.view().html, /已允许本次操作|first-command|second-command|失效/);
  assertStopped(t.view(expanded('done')).html);
});

test('stopping during a later tool leaves already received messages readable and copyable', () => {
  const t = transcript();
  t.text('保留蓝色', 'first');
  t.text('标题。', 'first');
  t.add('native', { sessionUpdate: 'agent_thought_chunk', messageId: 'private', content: { type: 'text', text: 'internal reasoning' } });
  t.text('正文左对齐。', 'second');
  t.tool('read', 'Read', 'in_progress');
  t.add('permission', { id: 'pending', tool: { title: 'read_file' }, options: [] });
  t.end('cancelled');
  const { html, reply } = t.view();
  assert.equal(reply.status, 'cancelled');
  assert.deepEqual(reply.body.map(row => row.text), ['保留蓝色标题。', '正文左对齐。']);
  assert.match(html, /保留蓝色标题。.*正文左对齐。/s);
  assert.match(html, /复制回复内容/);
  assert.doesNotMatch(html, /internal reasoning|失效|等待授权/);
});

test('attachment-only requests keep the original file name on setup failure', () => {
  const t = transcript({ text: '', attachments: [{ name: 'brief.md', mimeType: 'text/plain', bytes: 10, unsaved: true }] });
  t.end('failed');
  assert.match(t.view().html, /brief.md/);
});
