import assert from 'node:assert/strict';
import test from 'node:test';
import { runtime } from './doubao-canvas-fixture.js';

test('collapse repositions the existing panel and leaves the canvas untouched', async () => {
  const { host, calls, sent } = runtime();
  const selection = host.currentPage.selection;
  await host.ui.onmessage({ type: 'set-panel-minimized', minimized: true });
  assert.equal(sent.at(-1).minimized, true);
  assert.deepEqual(calls, [['resize', 200, 38], ['reposition', 194, 56]]);
  host.viewport.bounds.x = 400;
  host.viewport.zoom = 1;
  await host.ui.onmessage({ type: 'set-panel-minimized', minimized: false });
  assert.equal(sent.at(-1).minimized, false);
  assert.deepEqual(calls.slice(2), [['resize', 400, 680], ['reposition', 440, 170]]);
  assert.equal(host.currentPage.selection, selection);
});

test('node navigation distinguishes another file, an invalid link and a deleted node', async () => {
  const { host, calls, sent, create } = runtime();
  const node = create('FRAME');
  const open = (fileKey, nodeId = node.id) => host.ui.onmessage({ type: 'open-node', fileKey, nodeId });
  await open('other-file');
  assert.deepEqual(calls, [['external', 'https://www.figma.com/design/other-file?node-id=4%3A21']]);
  await open('../invalid');
  assert.equal(sent.at(-1).type, 'error');
  await open(host.fileKey, 'deleted');
  assert.match(sent.at(-1).error, /已删除/);
  assert.equal(calls.length, 1);
  await open(host.fileKey);
  assert.equal(host.currentPage.selection[0], node);
  assert.deepEqual(calls.slice(1).map(call => call[0]), ['page', 'zoom']);
});

test('image placement is idempotent across navigation and a lost receipt', async () => {
  const { host, sent, calls, setPage, creations } = runtime();
  const page = host.currentPage;
  const request = {
    type: 'place-image', action: 'place', fileKey: host.fileKey, requestId: 'a'.repeat(36),
    chatId: 'b'.repeat(36), assetId: 'c'.repeat(64), name: 'preview.png', bytes: new Uint8Array([1, 2, 3]),
  };
  const send = async fields => {
    await host.ui.onmessage({ ...request, ...fields });
    return sent.at(-1);
  };
  assert.equal((await send({ action: 'lookup' })).existing, false);
  assert.equal(creations(), 0);
  await Promise.all([send({}), send({})]);
  assert.deepEqual(sent.slice(-2).map(response => response.existing), [false, true]);
  const original = page.children[0];
  assert.equal(creations(), 1);
  assert.equal(original.fills[0].imageHash, '010203');
  assert.deepEqual([original.x, original.y, original.width, original.height], [-150, 300, 100, 100]);
  setPage({ id: '2:1', type: 'PAGE' });
  assert.equal((await send({ action: 'locate', bytes: undefined })).existing, true);
  assert.equal(host.currentPage, page);
  assert.equal(page.selection[0], original);
  assert.equal(calls.at(-1)[1], original);
  original.remove();
  assert.equal((await send({ action: 'locate', bytes: undefined })).missing, true);
  assert.equal(creations(), 1);
  assert.equal((await send({})).existing, false);
  assert.equal((await send({ assetId: 'd'.repeat(64) })).existing, false);
  assert.equal((await send({ chatId: 'a'.repeat(36) })).existing, false);
  assert.equal(creations(), 4);
  assert.match((await send({ fileKey: 'other' })).error, /目标文件/);
  const denied = runtime({ readOnly:true });
  await denied.host.ui.onmessage(request);
  assert.match(denied.sent.at(-1).error, /画布权限/);
  await denied.host.ui.onmessage({ ...request, action: 'lookup' });
  assert.equal(denied.sent.at(-1).existing, false);
});

test('an oversized native result preserves named deliverables on replay', async () => {
  const { host, message, sent, creations, create } = runtime();
  const text = create('TEXT');
  text.characters = 'x'.repeat(10000);
  const call = message([
    { op:'create', type:'FRAME', as:'cover', props:{name:'Cover'}, deliverable:true },
    { op:'inspect', nodeId:text.id, fields:['characters'] },
  ]);
  await host.ui.onmessage(call);
  assert.equal(sent.at(-1).error, undefined);
  const first = sent.at(-1).result;
  await host.ui.onmessage(call);
  assert.equal(creations(), 2);
  assert.equal(sent.at(-1).result.requiresReadback, true);
  assert.ok(first.deliverables.length);
  assert.deepEqual(sent.at(-1).result.deliverables, first.deliverables);
});

test('the host restores pairing and favorites independently without saving chats or drafts', async () => {
  const { host, sent, storage } = runtime();
  const token = 'b'.repeat(64);
  const setup = { verifier: 'a'.repeat(64), expiresAt: Date.now() + 60000, mode:'repair', copied:true };
  const recent = 'vizzie_doubao_connection_v1/recent/file-a';
  storage.set(recent, 'legacy');
  await host.ui.onmessage({ type:'save-favorites', names:['poster','avatar'] });
  const upgrade = { ...setup, mode:'setup', upgrade:true };
  await host.ui.onmessage({ type:'save-config', setup:upgrade });
  const reopened = runtime();
  Object.assign(reopened.host.clientStorage, host.clientStorage);
  const init = await reopened.send({ type:'init', requestId:'reopened' });
  assert.deepEqual(init.config, { token:'', wasConnected:false, setup:upgrade });
  await host.ui.onmessage({ type:'save-config', token });
  await host.ui.onmessage({ type:'save-config', setup });
  await host.ui.onmessage({ type:'init', requestId:'waiting' });
  assert.deepEqual(structuredClone(sent.at(-1).config), { token, wasConnected:true, setup });
  assert.deepEqual([...sent.at(-1).favorites], ['poster','avatar']);
  await host.ui.onmessage({ type:'save-config', token });
  await host.ui.onmessage({ type:'read-pairing', requestId:22 });
  assert.deepEqual(structuredClone(sent.at(-1)), { type:'pairing', requestId:22, token, wasConnected:true, setup:undefined });
  await host.ui.onmessage({ type:'save-favorites', names:[] });
  await host.ui.onmessage({ type:'init', requestId:'connected' });
  assert.equal(sent.at(-1).config.setup, undefined);
  assert.equal(sent.at(-1).favorites.length, 0);

  await host.ui.onmessage({ type:'save-config', token, chatId:'chat-a', prompt:'private text',
    setup:{...setup,upgrade:true,prompt:'private text'} });
  await host.ui.onmessage({ type:'read-pairing', requestId:23 });
  assert.deepEqual(structuredClone(sent.at(-1)), { type:'pairing', requestId:23, token, wasConnected:true, setup });
  assert.equal(storage.get(recent), 'legacy');
  assert.doesNotMatch(JSON.stringify([...storage]), /private text|chat-a/);
});

function favoritePanels() {
  const a = runtime(), b = runtime(), reopened = runtime();
  for (const panel of [b,reopened]) Object.assign(panel.host.clientStorage,a.host.clientStorage);
  const init = async panel => {
    await panel.host.ui.onmessage({type:'init',requestId:'favorites'});
    return [...panel.sent.at(-1).favorites].sort();
  };
  const write = (panel, names, migrating = false) => panel.host.ui.onmessage({type:'save-favorites', names, migrating});
  return {a, b, reopened, init, write};
}

test('independent file panels update favorites without overwriting unseen identities', async () => {
  const {a, b, reopened, init, write} = favoritePanels();
  const original = 'account:first:enterprise:poster', other = 'account:second:personal:poster';
  const extra = 'account:first:personal:poster';
  a.storage.set('unrelated-image', 'untouched');
  a.setStorageRead(async key => { assert.notEqual(key,'unrelated-image'); return a.storage.get(key); });
  await Promise.all([init(a), init(b)]);
  await Promise.all([write(a,[original]), write(b,[other])]);
  assert.deepEqual(await init(reopened), [original,other].sort());
  await write(a,[original,extra]);
  await write(b,[]);
  assert.deepEqual(await init(reopened), [original,extra].sort(), 'a stale panel erased or revived an unrelated identity');
  await Promise.all([write(a,[extra]), write(a,[original,extra]), write(a,[original])]);
  assert.deepEqual(await init(reopened), [original], 'rapid clicks were applied out of order');
});

test('a delayed legacy migration cannot restore a removed favorite in another file', async () => {
  const {a, b, reopened, init, write} = favoritePanels();
  const old = 'vizzie_doubao_favorites_v1';
  a.storage.set(old,['poster','shared']);
  a.storage.set('vizzie_doubao_connection_v1',{token:'f'.repeat(64),chatId:'chat'});
  const migrate = async panel => {
    await write(panel, ['legacy:chat:poster','legacy:chat:shared'], true);
    await write(panel, ['account:A:enterprise:1'], true);
  };
  await Promise.all([init(a), init(b)]);
  assert.equal(a.sent.at(-1).config.chatId, 'chat', 'bare names need legacy ownership evidence');
  await migrate(a);
  assert.deepEqual(await init(reopened), ['account:A:enterprise:1']);
  assert.equal(reopened.sent.at(-1).config.chatId, undefined);
  assert.equal(JSON.stringify([...a.storage].filter(([key]) => key.startsWith(old))).includes('legacy:chat:'), false);
  await write(a, []);
  await migrate(b);
  assert.deepEqual(await init(reopened), [], 'late migration ignored explicit removal');
  assert.deepEqual(a.storage.get(old),['poster','shared'], 'legacy array was rewritten');
  assert.equal(reopened.sent.at(-1).config.chatId, undefined);
  await reopened.host.ui.onmessage({type:'save-config',token:'f'.repeat(64)});
  assert.equal(a.storage.get('vizzie_doubao_connection_v1').chatId,undefined);
});

test('a migration write in progress cannot undo a later explicit removal in another window', async () => {
  const {a, b, reopened, init, write} = favoritePanels();
  a.storage.set('vizzie_doubao_favorites_v1',['legacy:old:poster']);
  const migrate = panel => write(panel, ['account:A:enterprise:1'], true);
  await Promise.all([init(a), init(b)]);
  const delayed = Promise.withResolvers(), resume = Promise.withResolvers();
  const save = a.host.clientStorage.setAsync;
  a.host.clientStorage.setAsync = async (key,value) => {
    delayed.resolve();
    await resume.promise;
    return save(key,value);
  };
  const pending = migrate(a);
  await delayed.promise;
  await migrate(b);
  await write(b, []);
  resume.resolve();
  await pending;
  assert.deepEqual(await init(reopened), [], 'late storage write brought back the removed identity');
});
