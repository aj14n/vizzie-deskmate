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
import * as client from 'svelte/internal/client';
import { readElicitation, validateElicitationAnswer } from '../bridge/doubao-elicitation.js';
import { doubaoReplies, permissionSummary } from '../bridge/doubao-reply.js';
import { listReplyFiles, readReplyFile, recordReplyFiles, verifyReplyFile } from '../bridge/doubao-reply-files.js';
import { publishImage } from '../bridge/doubao-assets.js';

const components = registerHooks({
  resolve(id, context, next) {
    return next(id === './utils' && context.parentURL?.endsWith('/src/doubao-placement.js') ? './utils.ts' : id, context);
  },
  load(url, context, next) {
    if (url.endsWith('/DoubaoImage.svelte?effects')) {
      const source = readFileSync(new URL(url), 'utf8');
      // Exercise the real reactive resource lifecycle without a browser or network.
      const scripts = source.slice(0, source.lastIndexOf('</script>') + '</script>'.length);
      return { format: 'module', shortCircuit: true, source: compile(scripts, { generate: 'client' }).js.code };
    }
    if (!url.endsWith('.svelte')) return next(url, context);
    const source = readFileSync(new URL(url), 'utf8');
    const { js } = compile(source, { generate: 'server', filename: new URL(url).pathname });
    return { format: 'module', shortCircuit: true, source: js.code };
  },
});
const { default: Messages } = await import('../src/components/DoubaoMessages.svelte');
const { default: ImageEffects } = await import('../src/components/DoubaoImage.svelte?effects');
components.deregister();

const page = { fileKey: 'designA', pageId: '1:1', fileName: 'Campaign', pageName: 'Launch' };
const layer = { fileKey: page.fileKey, nodeId: '2:3', name: 'Poster' };
function transcript(user = { text: 'Design', selection: page }) {
  const events = [], requestId = randomUUID();
  const add = (kind, data) => events.push({ kind, data, seq: events.length + 1, requestId });
  const start = (callId, writes = true, description) => add('canvas_started', { callId, writes, description, binding: { requestId, ...page } });
  const finish = (callId, output) => add('canvas_finished', { callId, state: output ? 'done' : 'unknown',
    result: output && { ...page, ...output } });
  const end = (state = 'done') => add('finished', { state, stopReason: state === 'done' ? 'end_turn' : state });
  const text = value => add('native', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: value } });
  const view = (props = {}, files) => {
    const state = events.at(-1).data.state || 'running';
    const messages = doubaoReplies(events, state, files);
    const { body } = render(Messages, { props: { messages, skills: [], chatId: 'demo', executionOpen: {}, state, ...page,
      replyStatusLabel: ({ reply }) => reply, retryFiles: () => {}, fileIndexReady: true, ...props } });
    return body.replace(/<!--[\s\S]*?-->/g, '');
  };
  add('user', user);
  return { events, requestId, add, start, finish, text, end, view };
}

test('a question presents only the reply, never checklist totals or tool counts', () => {
  const t = transcript({ text: '哪三张' });
  t.add('delivery', { verified: 0, review: 6, remaining: 2, total: 8 });
  t.add('native', { sessionUpdate: 'tool_call', title: 'local_runtime', toolCallId: 'file', status: 'in_progress' });
  assert.doesNotMatch(t.view(), /工作目录|核验|\d+ 步/);
  t.add('native', { sessionUpdate: 'tool_call_update', toolCallId: 'file', status: 'completed' });
  t.text('甲、乙、丙');
  t.end();
  const html = t.view();
  assert.match(html, /甲、乙、丙/);
  assert.doesNotMatch(html, /核验|核对|\d+ 步|已完成|任务完成|已写入|Campaign/);
});

test('lost writes remain visible alongside confirmed links or cancellation, without fabricated counts', () => {
  const t = transcript();
  t.start('write');
  t.finish('write', { deliverables: [layer] });
  t.start('lost');
  t.finish('lost');
  t.end();
  const html = t.view({ fileKey: 'another' });
  assert.match(html, /Campaign \/ Launch/);
  assert.match(html, /www.figma.com\/design\/designA\/\?node-id=2%3A3/);
  assert.match(html, /Poster/);
  assert.match(html, /改动暂时无法确认/);
  assert.doesNotMatch(html, /已写入|完成|missing_reply/);
  const stop = transcript();
  stop.start('write');
  stop.finish('write');
  stop.end('cancelled');
  assert.match(stop.view(), /暂时无法确认画布/);
  assert.match(stop.view(), /cancelled/);
  const edit = transcript();
  edit.start('edit');
  edit.finish('edit', { deliverables: [] });
  edit.text('已改标题');
  edit.end();
  assert.doesNotMatch(edit.view(), /0 个图层|已写入/);
});

test('a standalone link remains copyable and its actual export preview is visible outside the tool log', () => {
  const t = transcript();
  t.start('write');
  t.finish('write', { deliverables: [layer] });
  t.start('read', false);
  const asset = { id: 'img', name: 'preview.png', source: 'canvas', canvasCallId: 'read', exported: true };
  t.add('image', asset);
  t.finish('read', { results: [{ asset, nodeId: layer.nodeId }] });
  const href = 'https://www.figma.com/design/designA/demo?node-id=2-3';
  t.text('[Poster A](' + href + ')');
  assert.match(t.view(), /在画布定位「Poster A」/);
  assert.match(t.view(), /<figure/);
  assert.doesNotMatch(t.view(), /暂时无法确认/);
  t.end();
  const html = t.view();
  assert.match(html, /Poster A/);
  assert.match(html, /复制回复内容/);
  assert.match(html, /<figure/);
  assert.doesNotMatch(html, /<details|missing_reply|放入并定位/);
  assert.deepEqual(doubaoReplies(t.events, 'done')[0].links, [href]);
});

test('reference images and previews from before an edit stay in the process, not the delivery', () => {
  for (const edit of [false, true]) {
    const t = transcript();
    const asset = { id: 'original', source: 'canvas', canvasCallId: 'read', exported: true, name: 'ref.png' };
    t.start('read', false);
    t.add('image', asset);
    t.finish('read', { results: [{ asset, nodeId: layer.nodeId }] });
    if (edit) {
      t.start('edit');
      t.finish('edit', { deliverables: [layer] });
    }
    t.text('标题位于左上方。');
    t.end();
    const [reply] = doubaoReplies(t.events, 'done');
    assert.equal(reply.images.length, 0);
    assert.equal(reply.steps.flatMap(step => step.images || []).length, 1);
    assert.doesNotMatch(t.view(), /<figure|ref.png/);
  }
});

test('new descriptors for the same asset keep the loaded image across later text updates', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    requests.push({ url, signal });
    return new Response('fixture');
  });
  const value = client.state({ id: 'cover', mimeType: 'image/png' });
  const unmount = client.effect_root(() => ImageEffects(null, {
    chatId: 'fixture', token: 'fixture', get asset() { return client.get(value); },
  }));
  t.after(unmount);
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await settle();
  for (let i = 0; i < 10; i++) {
    client.set(value, { ...client.get(value), name: 'Cover ' + i });
    await settle();
  }
  assert.equal(requests.length, 1);
  assert.equal(requests[0].signal.aborted, false);
  client.set(value, { ...client.get(value), id: 'new-version' });
  await settle();
  assert.equal(requests.length, 2);
  assert.ok(requests[0].signal.aborted);
  assert.match(requests[1].url, /assets\/new-version$/);
});

test('uncertain writes name only the affected operation until the original result arrives', () => {
  const t = transcript();
  t.start('saved', true, '创建封面');
  t.finish('saved', { deliverables: [layer] });
  t.start('read', false, '读取边框');
  t.finish('read');
  t.start('pending', true, '调整主标题');
  t.finish('pending');
  t.end();
  const html = t.view();
  assert.match(html, /调整主标题的结果暂时无法确认/);
  assert.doesNotMatch(html, /其余画布改动|创建封面|读取边框/);
  t.add('canvas_finished', { callId: 'pending', state: 'done', reconciled: true, result: page });
  assert.doesNotMatch(t.view(), /暂时无法确认/);

  for (const description of ['figma_operations text_edit nodeId=1:2', '请回读画布再核对', 'python run.py']) {
    const unknown = transcript();
    unknown.start('write', true, description);
    unknown.finish('write');
    unknown.end('cancelled');
    assert.match(unknown.view(), /暂时无法确认画布/);
    assert.ok(!unknown.view().includes(description));
  }
});

test('published images appear on arrival exactly once, without requiring a closing message', () => {
  const t = transcript();
  const asset = { id: 'out', name: 'first.png', source: 'published', mimeType: 'image/png' };
  t.add('image', asset);
  assert.match(t.view(), /first.png/);
  t.add('image', asset);
  t.end();
  assert.equal(t.view().match(/放入并定位/g)?.length, 1);
  assert.doesNotMatch(t.view(), /missing_reply/);
});

test('inline canvas links replace duplicate result buttons, while code examples do not', () => {
  const t = transcript();
  t.start('write');
  t.finish('write', { deliverables: [layer, { ...layer, nodeId: '2:4', name: 'Cover' }] });
  const url = 'https://www.figma.com/design/designA/demo?node-id=';
  t.text('See **[Poster](' + url + '2-3)** and the example `' + url + '2-4`.');
  t.end();
  assert.equal(t.view().match(/在画布定位「Poster」/g)?.length, 1);
  assert.equal(t.view().match(/在画布定位「Cover」/g)?.length, 1);
  const otherFile = t.view({ fileKey: 'another' });
  assert.equal(otherFile.match(/href="https:\/\/www.figma.com\/design\/designA\/demo\?node-id=2-3"/g)?.length, 1);
  assert.doesNotMatch(otherFile, /在 Figma 打开「Poster」/);
  assert.match(otherFile, /在 Figma 打开「Cover」/);
});

test('a canvas export republished as an image or file has one download and retains its separate copy', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vd-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const turn = transcript();
  const { events, requestId } = turn;
  const id = randomUUID();
  const chat = { id, cwd: path.join(root, 'workspaces', id), events, state: 'done', replyFiles: {} };
  await mkdir(chat.cwd, { recursive: true });
  const digest = text => createHash('sha256').update(text).digest('hex');
  const image = { id: digest('image'), name: 'export.png', exported: true };
  turn.add('export', image);
  turn.add('image', { ...image, source: 'published' });
  assert.match(turn.view(), /放入并定位/);
  turn.add('export', { id: digest('drawing'), name: 'export.svg', exported: true });
  for (const [name, content] of [['Poster.png', 'image'], ['Poster.svg', 'drawing'], ['export.png', 'different']]) {
    await writeFile(path.join(chat.cwd, name), content);
    turn.add('file', await verifyReplyFile(root, chat, requestId, name));
  }
  turn.end();
  chat.replyFiles[requestId] = await recordReplyFiles(root, chat, requestId, chat.state);
  const index = await listReplyFiles(root, chat);
  const [reply] = doubaoReplies(events, 'done', index);
  assert.deepEqual(reply.images.map(asset => asset.name), ['Poster.png']);
  assert.deepEqual(reply.exports.map(asset => asset.name), ['Poster.svg']);
  assert.deepEqual(reply.files.map(file => file.name), ['export.png']);
  assert.deepEqual(reply.unavailable, []);
  for (const asset of [...reply.images, ...reply.exports]) {
    const [request, file] = asset.fallback.split('/');
    assert.equal(digest(await readReplyFile(root, chat, request, file)), asset.id);
  }
  const html = turn.view({}, index);
  assert.equal(html.match(/title="下载文件"/g)?.length, 2);
  assert.equal(html.match(/放入并定位/g)?.length, 1);
  assert.doesNotMatch(html, /重新查找/);
});

test('prior assistant text remains readable if a trailing read fails', () => {
  const t = transcript();
  t.text('第二版更适合。');
  t.start('read', false);
  t.finish('read');
  t.end();
  assert.match(t.view(), /第二版更适合/);
  assert.deepEqual(doubaoReplies(t.events, 'done')[0].body, []);
});

test('a failed or disconnected turn keeps the last group of messages without declaring a final answer', () => {
  for (const state of ['failed', 'interrupted', 'done']) {
    const t = transcript();
    t.text('早先的进度。');
    t.start('read', false);
    t.finish('read', {});
    for (const text of ['第一个建议。', '第二个建议。', '另一个说明。']) {
      t.add('native', { sessionUpdate: 'agent_message_chunk', messageId: randomUUID(), content: { type: 'text', text } });
    }
    t.start('lost', false);
    t.finish('lost');
    t.end(state);
    const [reply] = doubaoReplies(t.events, state);
    const html = t.view();
    assert.equal(reply.outcome.reply, 'missing_reply');
    assert.deepEqual(reply.body, []);
    assert.doesNotMatch(html, /早先的进度/);
    if (state === 'done') {
      assert.equal(reply.interruptedText, undefined);
      assert.doesNotMatch(html, /复制回复内容/);
    } else {
      assert.equal(reply.interruptedText, '第一个建议。\n\n第二个建议。\n\n另一个说明。');
      assert.match(html, /第一个建议。.*第二个建议。.*另一个说明。/s);
      assert.match(html, /复制回复内容/);
    }
  }
});

test('all published files can be retrieved, missing historical artifacts retain names only', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vd-reply-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const turn = transcript();
  const { events, requestId } = turn;
  const id = randomUUID();
  const chat = { id, cwd: path.join(root, 'workspaces', id), events, state: 'done', replyFiles: {} };
  await mkdir(chat.cwd, { recursive: true });
  for (let i = 1; i <= 9; i++) {
    const name = 'poster-' + i + '.txt';
    await writeFile(path.join(chat.cwd, name), 'Version ' + i);
    turn.add('file', await verifyReplyFile(root, chat, requestId, name));
  }
  turn.end();
  chat.replyFiles[requestId] = await recordReplyFiles(root, chat, requestId, chat.state);
  const index = await listReplyFiles(root, chat);
  const files = index[requestId];
  assert.equal(files.length, 9);
  for (const file of files) {
    const bytes = await readReplyFile(root, chat, requestId, file.id);
    assert.equal(bytes.toString(), 'Version ' + file.reference);
  }
  assert.doesNotMatch(turn.view({}, index), /missing_reply|重新查找/);
  await unlink(path.join(chat.cwd, files[8].name));
  assert.equal((await readReplyFile(root, chat, requestId, files[8].id)).toString(), 'Version 9');
  await unlink(chat.assets[chat.replyFiles[requestId][8].digest].path);
  assert.equal(await readReplyFile(root, chat, requestId, files[8].id), null);
  const missing = turn.view({}, await listReplyFiles(root, chat));
  assert.match(missing, /poster-9.txt/);
  assert.match(missing, /重新查找/);
  assert.ok(!missing.includes(root));
  assert.match(turn.view({ fileIndexFailed: true }), /重新加载文件/);
});

test('native files keep only the verified original when retention is unavailable', async t => {
  for (const failure of ['quota', 'storage']) await t.test(failure, async t => {
    const root = await mkdtemp(path.join(tmpdir(), 'vd-volatile-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const { events, requestId, text, end } = transcript();
    const id = randomUUID();
    const chat = { id, cwd: path.join(root, 'workspaces', id), events, state: 'done', replyFiles: {} };
    await mkdir(chat.cwd, { recursive: true });
    const file = path.join(chat.cwd, 'weekly.csv');
    await writeFile(file, 'week one');
    if (failure === 'quota') chat.assets = { prior: { bytes: 256 * 1024 * 1024 } };
    else await writeFile(path.join(chat.cwd, 'assets'), 'storage unavailable');
    await assert.rejects(verifyReplyFile(root, chat, requestId, file));
    text('weekly.csv\n\nPath: ' + file);
    end();
    const [record] = await recordReplyFiles(root, chat, requestId, chat.state);
    chat.replyFiles[requestId] = [record];
    assert.equal(record.retainedPath, undefined);
    assert.equal((await listReplyFiles(root, chat))[requestId][0].id, record.id);
    assert.equal((await readReplyFile(root, chat, requestId, record.id)).toString(), 'week one');
    await writeFile(file, 'week two');
    assert.equal(await readReplyFile(root, chat, requestId, record.id), null);
  });
});

test('a stored reply never follows another path or substitutes modified bytes', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vd-versions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { events, requestId, text, end } = transcript();
  const id = randomUUID();
  const chat = { id, cwd: path.join(root, 'workspaces', id), events, state: 'done', replyFiles: {} };
  await mkdir(chat.cwd, { recursive: true });
  const file = path.join(chat.cwd, 'weekly.csv');
  await writeFile(file, 'week one');
  text('weekly.csv\n\nPath: ' + file);
  end();
  const [record] = await recordReplyFiles(root, chat, requestId, chat.state);
  chat.replyFiles[requestId] = [record];
  const copy = chat.assets[record.digest];
  const content = events.find(e => e.kind === 'native').data.content;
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
  const root = await mkdtemp(path.join(tmpdir(), 'vd-repeated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const turn = transcript();
  const { events, requestId } = turn;
  const id = randomUUID();
  const chat = { id, cwd: path.join(root, 'workspaces', id), events, state: 'done', replyFiles: {} };
  await mkdir(chat.cwd, { recursive: true });
  for (const name of ['first.txt', 'next.txt']) {
    await writeFile(path.join(chat.cwd, name), name);
    turn.add('file', await verifyReplyFile(root, chat, requestId, name));
  }
  for (const [index, name] of ['first.txt', 'first.txt', 'next.txt'].entries()) {
    turn.add('native', { sessionUpdate: 'agent_message_chunk', messageId: 'm' + index,
      content: { type: 'text', text: name + '\n\nPath: ' + path.join(chat.cwd, name) } });
  }
  turn.end();
  chat.replyFiles[requestId] = await recordReplyFiles(root, chat, requestId, chat.state);
  const index = await listReplyFiles(root, chat);
  assert.deepEqual(index[requestId].map(f => f.reference), [1, 3]);
  const [reply] = doubaoReplies(events, 'done', index);
  assert.deepEqual(reply.body, []);
  assert.deepEqual(reply.unavailable, []);
  assert.equal(turn.view({}, index).match(/title="下载文件"/g)?.length, 2);
  assert.doesNotMatch(turn.view({}, index), /重新查找/);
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
  const html = t.view({}, index);
  assert.equal(doubaoReplies(t.events, 'done', index)[0].body[0].text, prose);
  assert.match(html, /title="下载 cover.txt"[^>]*>\s*设计稿/);
  assert.doesNotMatch(html, /\/sample\/cover.txt|title="下载文件"/);
  assert.match(html, /\[其他\]\(\/other\/cover.txt\)/);
  assert.doesNotMatch(t.view(), /title="下载 cover.txt"/);
  assert.match(t.view(), /重新查找/);
});

test('a matching retained image remains downloadable after only its working copy is removed', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'vd-retained-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const turn = transcript();
  const { events, requestId } = turn;
  const id = randomUUID();
  const chat = { id, cwd: path.join(root, 'workspaces', id), events, state: 'done', replyFiles: {} };
  await mkdir(chat.cwd, { recursive: true });
  const file = path.join(chat.cwd, 'poster.png');
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await writeFile(file, png);
  turn.add('file', await verifyReplyFile(root, chat, requestId, file));
  const image = await publishImage(chat, file);
  turn.add('image', { ...image, source: 'published' });
  turn.end();
  chat.replyFiles[requestId] = await recordReplyFiles(root, chat, requestId, chat.state);
  const [{ id: fileId }] = chat.replyFiles[requestId];
  await unlink(file);
  const index = await listReplyFiles(root, chat);
  assert.deepEqual(await readReplyFile(root, chat, requestId, fileId), png);
  assert.doesNotMatch(turn.view({}, index), /重新查找|下载文件/);
  assert.match(turn.view({}, index), /放入并定位/);
  await writeFile(image.path, 'changed');
  assert.equal(await readReplyFile(root, chat, requestId, fileId), null);
  assert.match(turn.view({}, await listReplyFiles(root, chat)), /重新查找/);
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
    return t.view().replace(/<[^>]+>/g, ' ');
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
  const html = t.view();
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
  const html = t.view();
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
  assert.equal(permissionSummary({ title: 'vizzie-figma / figma_delivery', rawInput: { action: 'plan' } }, selection).text, '保存作品清单');
  assert.equal(permissionSummary({ ...tool, title: 'other / figma_operations' }, selection).text, 'other / figma_operations');
  const t = transcript({ text: '改稿', selection });
  t.add('permission', { id: 'change', tool, options: [{ kind: 'allow_once', optionId: 'allow' }] });
  assert.match(t.view(), /删除「封面」、创建「新封面」/);
  t.add('permission_resolved', { id: 'change', outcome: 'selected', optionId: 'allow' });
  assert.doesNotMatch(t.view(), /已允许本次操作|等待授权|figma_operations/);
  assert.match(t.view({ executionOpen: { ['demo/' + t.requestId + '/active']: true } }), /已允许本次操作.*删除「封面」/);
});

test('status icons do not consume links in table cells or hide the only navigation target', () => {
  for (const icon of ['✅', '⚠️']) {
    const t = transcript();
    t.start('write');
    t.finish('write', { deliverables: [layer] });
    const href = 'https://www.figma.com/design/designA/demo?node-id=2-3';
    t.text('| 成品 | 版本 |\n|---|---|\n| ' + icon + ' [封面](' + href + ') | A |');
    t.end();
    assert.equal(t.view().match(/在画布定位「封面」/g)?.length, 1);
    assert.ok(t.view().includes(icon));
    assert.equal(t.view({ fileKey: 'elsewhere' }).split('href="' + href + '"').length, 2);
    assert.doesNotMatch(t.view(), /\[封面\]|在画布定位「Poster」/);
  }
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
  assertStopped(t.view({ stopping: true, ...expanded('active') }));
  t.add('permission_resolved', { id: 'pending', outcome: 'cancelled' });
  t.add('question_resolved', { id: 'pending-question', action: 'cancel' });
  t.end('cancelled');
  assert.doesNotMatch(t.view(), /已允许本次操作|确认已失效|second-command/);
  assertStopped(t.view(expanded('done')));
});

test('stopping during a later tool leaves already received messages readable and copyable', () => {
  const t = transcript();
  const emit = (sessionUpdate, messageId, text) => t.add('native', {
    sessionUpdate, messageId, content: { type: 'text', text },
  });
  emit('agent_message_chunk', 'first', '保留蓝色');
  emit('agent_message_chunk', 'first', '标题。');
  emit('agent_thought_chunk', 'private', 'internal reasoning');
  emit('agent_message_chunk', 'second', '正文左对齐。');
  t.add('native', { sessionUpdate: 'tool_call', toolCallId: 'read', title: 'Read', status: 'in_progress' });
  t.add('permission', { id: 'pending', tool: { title: 'read_file' }, options: [] });
  t.end('cancelled');
  const [reply] = doubaoReplies(t.events, 'cancelled');
  assert.equal(reply.outcome.reply, 'cancelled');
  assert.deepEqual(reply.body.map(row => row.text), ['保留蓝色标题。', '正文左对齐。']);
  const html = t.view();
  assert.match(html, /保留蓝色标题。.*正文左对齐。/s);
  assert.match(html, /复制回复内容/);
  assert.doesNotMatch(html, /internal reasoning|确认已失效|等待授权/);

  const legacy = transcript();
  legacy.text('draft.txt\n\nPath: /sample/draft.txt');
  legacy.start('other', false);
  legacy.end('cancelled');
  assert.deepEqual(doubaoReplies(legacy.events, 'cancelled')[0].fileReferences, []);
});

test('attachment-only requests keep the original file name on setup failure', () => {
  const t = transcript({ text: '', attachments: [{ name: 'brief.md', mimeType: 'text/plain', bytes: 10, unsaved: true }] });
  t.end('failed');
  assert.match(t.view(), /brief.md/);
});
