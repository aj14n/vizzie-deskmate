import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setImmediate as tick } from 'node:timers/promises';
import { createSetupAgent } from '../scripts/setup/panel-agent.mjs';
import { panelSetup } from '../bridge/doubao-panel-setup.js';
import { createSetup, setupChallenge } from '../src/doubao-onboarding.js';
import { watchPanel } from '../src/doubao-panel-setup.js';

test('the setup agent gates login on a local decision and never returns the grant or accepts a different request',async t => {
  let allow, scanned, number, approved;
  const server = createSetupAgent({
    confirm: code => new Promise(resolve => {number=code; allow=resolve;}),
    prepare: login => login('fixture'),
    login: (_, {onImage}) => new Promise(resolve => {onImage(Buffer.from('png')); scanned=resolve;}),
    approve: challenge => { approved=challenge; },
  });
  t.after(() => server.close());
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const challenge = setupChallenge(createSetup()), another = setupChallenge(createSetup());
  const post = (action,key=challenge,Origin='null') => fetch('http://127.0.0.1:'+server.address().port+'/setup/panel/'+action,{
    method:'POST',headers:{Origin,Authorization:'Panel '+key},
  });
  assert.equal((await post('start',challenge,'https://example.org')).status,403);
  assert.equal((await post('start','bad')).status,401);
  assert.equal(allow,undefined);
  const prompt = await (await post('start')).json();
  assert.match(number,/^\d{6}$/);
  assert.deepEqual(prompt,{phase:'confirm',number});
  assert.equal((await post('start',another)).status,409);
  allow(true);
  assert.deepEqual(await (await post('status')).json(),{phase:'scan',image:'cG5n'});
  assert.equal((await post('status',another)).status,404);
  assert.equal(approved,undefined);
  scanned();
  assert.deepEqual(await (await post('status')).json(),{phase:'ready'});
  assert.equal(approved,challenge);
});

test('cancel prevents a delayed installation from approving the next panel',async t => {
  let finish, now=0, calls=0;
  const panel=panelSetup({now:()=>now,confirm:async()=>true,prepare:()=>new Promise(resolve=>finish=resolve),approve:()=>calls++});
  t.after(panel.cancel);
  const send=(action,key)=>panel.handle({method:'POST',url:'/setup/panel/'+action,headers:{authorization:'Panel '+key.repeat(64)}},(code,body)=>body);
  send('start','a');
  await tick();
  send('cancel','a');
  now+=6000;
  send('start','b');
  finish();
  await tick();
  assert.equal(send('status','b').phase,'preparing');
  assert.equal(calls,0);
});

test('paired login needs no new prompt or grant and an old response cannot replace a cancelled connection',async t=>{
  const panel=panelSetup({confirm:assert.fail,prepare:async()=>{},approve:assert.fail});
  t.after(panel.cancel);
  const setup={...createSetup(),panel:'connector'}, token='b'.repeat(64);
  const send=action=>panel.handle({method:'POST',url:'/setup/panel/'+action,headers:{'x-vizzie-setup':setupChallenge(setup)}},(_,body)=>body,true);
  send('start');
  await tick();
  assert.deepEqual(send('status'),{phase:'connected'});

  let resolve;
  t.mock.method(globalThis,'fetch',async (url,{headers})=>{
    assert.equal(headers.Authorization,'Bearer '+token);
    assert.equal(headers['X-Vizzie-Setup'],setupChallenge(setup));
    assert.ok(!url.includes(token));
    return new Promise(done=>resolve=done);
  });
  const stop=watchPanel('http://localhost:9999',setup,()=>{},assert.fail,token);
  stop();
  resolve(Response.json({phase:'connected'}));
  await tick();
});
