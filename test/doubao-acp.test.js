import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DoubaoACP, defaultModel } from '../bridge/doubao-acp.js';

test('model selection uses the account default and a supported effort', () => {
  const first = { id: 'model-a', efforts: ['medium', 'high'], default_effort: 'high' };
  const selected = { id: 'model-b', is_default: true, efforts: ['low'], default_effort: 'low' };
  assert.deepEqual(defaultModel([first, selected]), { model: 'model-b', effort: 'low', fallback: null });
  assert.equal(defaultModel([first]).effort, 'high');
  assert.equal(defaultModel([{ ...first, default_effort: 'unavailable' }]).effort, 'medium');
  assert.throws(() => defaultModel([]), /没有可用模型/);
});

test('native UTF-8 text survives arbitrary byte boundaries', () => {
  const client = new DoubaoACP(); let actual;
  client.on('notification', e => actual = e.params.text);
  const data = Buffer.from(JSON.stringify({ method: 'session/update', params: { text: '小猫与环境' } }) + '\n');
  for (const byte of data) client.consume(Buffer.from([byte]));
  assert.equal(actual, '小猫与环境');
});

test('interleaved native notifications and responses retain session identity', async () => {
  const client = new DoubaoACP(); const sent = []; const updates = [];
  client.send = data => sent.push(data);
  client.on('notification', e => updates.push(e.params.sessionId));
  const a = client.request('session/prompt', { sessionId: 'a' });
  const b = client.request('session/prompt', { sessionId: 'b' });
  const wire = [
    { method: 'session/update', params: { sessionId: 'b' } },
    { id: sent[1].id, result: { stopReason: 'end_turn' } },
    { method: 'session/update', params: { sessionId: 'a' } },
    { id: sent[0].id, result: { stopReason: 'cancelled' } },
  ].map(x => JSON.stringify(x) + '\n').join('');
  client.consume(Buffer.from(wire.slice(0, 17))); client.consume(Buffer.from(wire.slice(17)));
  assert.deepEqual(updates, ['b', 'a']);
  assert.equal((await a).stopReason, 'cancelled'); assert.equal((await b).stopReason, 'end_turn');
  client.cancel('a'); assert.deepEqual(sent.at(-1), { method: 'session/cancel', params: { sessionId: 'a' } });
});

test('ACP registers the provided STDIO server when creating and restoring a session', async () => {
  const client = new DoubaoACP();
  const sent = [];
  client.send = message => sent.push(message);
  const cwd = '/session';
  const mcpServers = [{ name: 'vizzie-figma', command: process.execPath, args: ['/bridge/doubao-mcp-stdio.js'], env: [] }];
  const created = client.create(cwd, mcpServers);
  const loaded = client.load('original-session', cwd, mcpServers);
  assert.deepEqual(sent.map(({ method, params }) => ({ method, params })), [
    { method: 'session/new', params: { cwd, mcpServers } },
    { method: 'session/load', params: { sessionId: 'original-session', cwd, mcpServers } },
  ]);
  client.consume(Buffer.from(sent.map(({ id }) => JSON.stringify({ id, result: {} })).join('\n') + '\n'));
  await Promise.all([created, loaded]);
});

test('native session setup waits through recovery, expires once, and ignores a late reply', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new DoubaoACP();
  const sent = [];
  client.send = data => sent.push(data);
  const results = Promise.allSettled([
    client.create('/new'), client.load('existing', '/existing'), client.create('/stalled'),
    client.configure('existing', 'effort', 'medium'),
  ]);
  t.mock.timers.tick(235_000);
  assert.equal(client.pending.size, 3);
  const respond = index => client.consume(Buffer.from(JSON.stringify({ id: sent[index].id, result: { sessionId: 'ok' } }) + '\n'));
  respond(0); respond(1);
  t.mock.timers.tick(65_000);
  respond(2);
  const outcomes = await results;
  assert.deepEqual(outcomes.map(r => r.status), ['fulfilled', 'fulfilled', 'rejected', 'rejected']);
  assert.equal(outcomes[2].reason.code, 'ACP_TIMEOUT');
  assert.equal(outcomes[3].reason.code, 'ACP_TIMEOUT');
  assert.equal(client.pending.size, 0);
  assert.deepEqual(sent.map(call => call.method), ['session/new', 'session/load', 'session/new', 'session/set_config_option']);
});

test('ACP sends exact user text with only the provided attachment blocks',async()=>{
  const client=new DoubaoACP();
  const sent=[];
  client.send=message=>sent.push(message);
  const text='  你好\n  ';
  const attachment={type:'resource_link',uri:'file:///workspace/brief.txt',name:'brief.txt',mimeType:'text/plain'};
  const first=client.prompt('native-session',text);
  const second=client.prompt('native-session',text,[attachment]);
  const third=client.prompt('native-session','',[attachment]);
  const notes={type:'resource_link',uri:'file:///workspace/notes.md',name:'notes.md',mimeType:'text/markdown'};
  const fourth=client.prompt('native-session','  ',[notes,attachment]);
  assert.deepEqual(sent.map(({params})=>params.prompt),[
    [{type:'text',text}],
    [{type:'text',text},attachment],
    [attachment],
    [{type:'text',text:'  '},notes,attachment],
  ]);
  client.consume(Buffer.from(sent.map(({id})=>JSON.stringify({id,result:{stopReason:'end_turn'}})).join('\n')+'\n'));
  await Promise.all([first,second,third,fourth]);
});

test('a live ACP with an outdated or unrecognized version cannot start a session', async () => {
  for (const agentInfo of [undefined, {name:'doubao'}, {name:'other',version:'2.41.1'}, {name:'doubao',version:'2.39.2'}]) {
    const client = new DoubaoACP({binary:process.execPath,
      spawnProcess:(_file,_args,options) => spawn(process.execPath,['-e','process.stdin.resume()'],options)});
    client.request = async () => ({agentInfo,agentCapabilities:{loadSession:true}});
    try { await assert.rejects(client.start(), {issue:'doubao_upgrade'}); }
    finally { await client.close(); }
  }
});

test('closing ACP terminates an owned process that ignores EOF and graceful exit',{timeout:6500},async()=>{
  const code=`
    const readline = require('node:readline');
    process.on('SIGTERM',()=>{});
    setInterval(()=>{},1000);
    readline.createInterface({input:process.stdin}).on('line',line=>{
      const {id}=JSON.parse(line);
      process.stdout.write(JSON.stringify({id,result:{agentInfo:{name:'doubao',version:'2.41.1'},agentCapabilities:{loadSession:true}}})+'\\n');
    });
  `;
  const client=new DoubaoACP({
    binary:process.execPath,
    spawnProcess:(_file,_args,options)=>spawn(process.execPath,['-e',code],options),
  });
  await client.start();
  assert.equal(await client.close(),true);
  assert.ok(client.child.exitCode!==null||client.child.signalCode!==null);
});

test('only the native stop marker survives error metadata filtering', async () => {
  const client = new DoubaoACP();
  let id;
  client.send = message => { id = message.id; };
  for (const reason of ['stop_unconfirmed', 'unrelated']) {
    const response = client.prompt('test', 'input');
    client.consume(Buffer.from(JSON.stringify({id, error:{message:'Error', code:-32603, data:{reason,other:'private'}}})+'\n'));
    await assert.rejects(response,error=>{
      assert.equal(error.code,-32603);
      assert.deepEqual(error.data,reason==='stop_unconfirmed'?{reason}:undefined);
      return true;
    });
  }
});
