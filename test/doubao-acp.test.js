import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DoubaoACP, defaultModel } from '../bridge/doubao-acp.js';
import { cliBaseline } from '../bridge/doubao-command.js';
import { verifyCliConnection } from '../scripts/doubao-cli.mjs';

test('model selection uses the account default and a supported effort', () => {
  const first = { id: 'model-a', efforts: ['medium', 'high'], default_effort: 'high' };
  const selected = { id: 'model-b', is_default: true, efforts: ['low'], default_effort: 'low' };
  assert.deepEqual(defaultModel([first, selected]), { model: 'model-b', effort: 'low' });
  assert.equal(defaultModel([first]).effort, 'high');
  assert.equal(defaultModel([{ ...first, default_effort: 'unavailable' }]).effort, 'medium');
  assert.throws(() => defaultModel([]), /没有可用模型/);
});

test('interleaved native responses retain session identity across UTF-8 byte boundaries', async t => {
  const { client, child, sent } = await fakeACP(t);
  const updates = [];
  client.on('notification', e => updates.push(e.params));
  const a = client.request('session/prompt', { sessionId: 'a' });
  const b = client.request('session/prompt', { sessionId: 'b' });
  const wire = [
    { method: 'session/update', params: { sessionId: 'b', text: '小猫与环境' } },
    { id: sent[1].id, result: { stopReason: 'end_turn' } },
    { method: 'session/update', params: { sessionId: 'a' } },
    { id: sent[0].id, result: { stopReason: 'cancelled' } },
  ].map(x => JSON.stringify(x) + '\n').join('');
  const bytes = Buffer.from(wire), split = bytes.indexOf(10);
  for (const byte of bytes.subarray(0, split)) child.stdout.write(Buffer.from([byte]));
  child.stdout.write(bytes.subarray(split));
  assert.deepEqual(updates, [{ sessionId: 'b', text: '小猫与环境' }, { sessionId: 'a' }]);
  assert.equal((await a).stopReason, 'cancelled'); assert.equal((await b).stopReason, 'end_turn');
});

test('ACP registers the provided STDIO server when creating and restoring a session', async t => {
  const { client, sent, receive } = await fakeACP(t);
  const cwd = '/session';
  const mcpServers = [{ name: 'vizzie-figma', command: process.execPath, args: ['/bridge/doubao-mcp-stdio.js'], env: [] }];
  const created = client.create(cwd, mcpServers);
  const loaded = client.load('original-session', cwd, mcpServers);
  assert.deepEqual(sent.map(({ method, params }) => ({ method, params })), [
    { method: 'session/new', params: { cwd, mcpServers } },
    { method: 'session/load', params: { sessionId: 'original-session', cwd, mcpServers } },
  ]);
  for (const { id } of sent) receive({ id, result: {} });
  await Promise.all([created, loaded]);
});

test('silent setup expires while a matching, active native replay can still finish', async t => {
  t.mock.timers.enable({ apis: ['Date','setTimeout'] });
  const { client, sent, receive } = await fakeACP(t);
  const results = Promise.allSettled([
    client.create('/new'), client.load('existing', '/existing'), client.create('/stalled'),
    client.configure('existing', 'effort', 'medium'), client.load('silent','/silent'),
  ]);
  const respond = index => receive({ id:sent[index].id, result:{sessionId:'ok'} });
  respond(0);
  for (let i=0; i<23; i++) {
    t.mock.timers.tick(10000);
    receive({method:'session/update',params:{sessionId:'existing',update:{sessionUpdate:'user_message_chunk'}}});
    receive({method:'session/update',params:{sessionId:'silent',update:{sessionUpdate:'available_commands_update'}}});
    if (i === 1) assert.deepEqual([...client.pending.keys()], [sent[1].id]);
  }
  respond(1);
  respond(2);
  const outcomes = await results;
  assert.deepEqual(outcomes.map(r => r.reason?.code ?? r.status),
    ['fulfilled','fulfilled','ACP_TIMEOUT','ACP_TIMEOUT','ACP_TIMEOUT']);
  assert.equal(client.pending.size, 0);
});

test('ACP sends exact user text with only the provided attachment blocks', async t => {
  const { client, sent, receive } = await fakeACP(t);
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
  for (const { id } of sent) receive({ id, result: { stopReason:'end_turn' } });
  await Promise.all([first,second,third,fourth]);
});

function fakeProcess(t) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
  });
  const sent = [];
  child.stdin.on('data', bytes => sent.push(JSON.parse(bytes)));
  const receive = message => child.stdout.write(JSON.stringify(message) + '\n');
  const exit = () => {
    if (child.exitCode !== null) return;
    child.exitCode = 0;
    child.emit('exit', 0, null);
  };
  t.after(exit);
  return { child, sent, receive, exit };
}

async function fakeACP(t) {
  const { child, sent, receive, exit } = fakeProcess(t);
  const client = new DoubaoACP({ binary: 'fixture.cjs', spawnProcess: () => child });
  const disconnected = [];
  client.on('disconnect', error => disconnected.push(error));
  const ready = client.start();
  receive({ id: sent[0].id, result: { agentInfo: { name: 'doubao', version: cliBaseline }, agentCapabilities: { loadSession: true } } });
  await ready;
  sent.length = 0;
  return { child, client, sent, disconnected, receive, exit };
}

for (const [stream, event] of [['stdout', 'end'], ['stdout', 'close'], ['stdout', 'error'], ['stderr', 'error'], ['child', 'error']]) {
  test(`ACP rejects all pending requests on ${stream} ${event} before the process exits`, async t => {
    const { child, client, disconnected, exit } = await fakeACP(t);
    const pending = Promise.allSettled([client.prompt('a', 'input'), client.configure('a', 'effort', 'high')]);
    (stream === 'child' ? child : child[stream]).emit(event, Error('fixture failure'));
    assert.equal(client.pending.size, 0);
    assert.equal(disconnected.length, 1);
    assert.equal(child.stdin.writableEnded, true);
    for (const result of await pending) {
      assert.equal(result.status, 'rejected');
      assert.equal(result.reason, disconnected[0]);
    }
    child.stdout.emit('close');
    exit();
    assert.equal(await client.close(), true);
    assert.equal(disconnected.length, 1);
  });
}

test('ACP ignores buffered requests and notifications after process exit', async t => {
  const { client, disconnected, exit, receive } = await fakeACP(t);
  client.on('request', message => client.respond(message.id, {}));
  client.on('notification', () => assert.fail('late notification'));
  const pending = assert.rejects(client.prompt('a', 'input'));
  exit();
  receive({ id: 42, method: 'session/request_permission' });
  receive({ method: 'session/update' });
  await pending;
  assert.equal(disconnected.length, 1);
});

test('ACP accepts a cancellation reply, then ignores buffered input during normal close', async t => {
  const { client, disconnected, sent, receive, exit } = await fakeACP(t);
  const result = client.prompt('a', 'input');
  const { id } = sent.at(-1);
  client.cancel('a');
  assert.deepEqual(sent.at(-1), { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: 'a' } });
  receive({ id, result: { stopReason: 'cancelled' } });
  assert.equal((await result).stopReason, 'cancelled');
  client.on('request', () => assert.fail('request during close'));
  const closed = client.close();
  receive({ id: 42, method: 'session/request_permission' });
  exit();
  assert.equal(await closed, true);
  assert.equal(disconnected.length, 1);
});

test('installer preflight uses the live ACP version and session restore checks, then closes the child', async t => {
  const check = (agentInfo, loadSession = true) => {
    const { child, sent, receive, exit } = fakeProcess(t);
    child.stdin.once('finish', exit);
    const ready = verifyCliConnection('fixture.cjs', '.', () => child);
    receive({ id: sent[0].id, result: { agentInfo, agentCapabilities: { loadSession } } });
    return ready.finally(() => assert.equal(child.stdin.writableEnded, true));
  };
  for (const agentInfo of [undefined, {name:'doubao'}, {name:'other',version:cliBaseline}, {name:'doubao',version:'unknown'}]) {
    await assert.rejects(check(agentInfo), { issue:'cli_unknown' });
  }
  for (const version of ['2.39.2', '2.41.1', '2.42.0']) {
    await assert.rejects(check({ name: 'doubao', version }), { issue: 'doubao_upgrade' });
  }
  await check({ name: 'doubao', version: cliBaseline });
  const supported = { name:'doubao', version:'9.9.9' };
  await assert.rejects(check(supported, false), /不支持原生会话恢复/);
  await check(supported);
});

test('closing ACP terminates an owned process that ignores EOF and graceful exit',{timeout:6500},async()=>{
  const code=`
    const readline = require('node:readline');
    process.on('SIGTERM',()=>{});
    setInterval(()=>{},1000);
    readline.createInterface({input:process.stdin}).on('line',line=>{
      const {id}=JSON.parse(line);
      process.stdout.write(JSON.stringify({id,result:{agentInfo:{name:'doubao',version:'${cliBaseline}'},agentCapabilities:{loadSession:true}}})+'\\n');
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

test('only the native stop marker survives error metadata filtering', async t => {
  const { client, sent, receive } = await fakeACP(t);
  for (const reason of ['stop_unconfirmed', 'unrelated']) {
    const response = client.prompt('test', 'input');
    receive({ id: sent.at(-1).id, error: { message:'Error', code:-32603, data:{reason,other:'private'} } });
    await assert.rejects(response,error=>{
      assert.equal(error.code,-32603);
      assert.deepEqual(error.data,reason==='stop_unconfirmed'?{reason}:undefined);
      return true;
    });
  }
});

test('only a complete scoped native listing can corroborate a missing session', async () => {
  const client = new DoubaoACP();
  const cwd = '/example/workspace';
  for (const [result, expected] of [
    [{ sessions: [] }, true],
    [{ sessions: [{ sessionId: 'other', cwd }] }, true],
    [{ sessions: [{ sessionId: 'bound', cwd }] }, false],
    [{ sessions: [{ sessionId: 'other', cwd: '/another' }] }, false],
    [{ sessions: [], nextCursor: 'later' }, false],
    [{ sessions: [{}] }, false],
    [{}, false], [null, false],
  ]) {
    client.request = async (method, params) => {
      assert.equal(method, 'session/list');
      assert.deepEqual(params, { cwd });
      if (!result) throw Error('offline');
      return result;
    };
    assert.equal(await client.confirmsMissingSession('bound', cwd), expected);
  }
});

test('a large ACP replay enforces the size bound per individual line', async t => {
  const { child, client } = await fakeACP(t);
  let received = 0;
  client.on('notification', () => received++);
  const chunk = JSON.stringify({ method: 'session/update', params: { data: 'x'.repeat(1024 * 1024) } }) + '\n';
  child.stdout.write(chunk.repeat(16));
  assert.equal(received, 16);
  assert.equal(client.ended, false);
  child.stdout.write('x'.repeat(16 * 1024 * 1024 + 1));
  assert.equal(client.ended, true);
});
