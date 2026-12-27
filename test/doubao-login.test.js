import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { panelLogin, scanLogin } from '../bridge/doubao-login.js';

const panelId = '1'.repeat(32);
const other = '2'.repeat(32);
const signedOut = () => Object.assign(Error('signed out'),{accountIssue:'login_required'});
const png = Buffer.from('89504e470d0a1a0a','hex');

function requests(login) {
  return (route,body) => {
    let result;
    const url = new URL('/login/'+route,'http://localhost');
    login.handle({method:body?'POST':'GET'},url,body,(status,value)=>{result={status,...value};});
    return result;
  };
}

test('only the initiating panel can see or cancel an active sign-in, and a refresh revokes the old image',async t=>{
  let scans = 0, ready = 0, authenticated = false, rejectScan, finishScan, signal;
  const session = panelLogin('fixture',{
    verify:async()=>{if (!authenticated) throw signedOut();return '123';},
    scan:async(binary,options)=>{
      signal = options.signal;
      options.onImage('data:image/png;base64,'+ ++scans);
      await new Promise((resolve,reject)=>{rejectScan=reject;finishScan=resolve;});
    },
    ready:()=>ready++,
  });
  t.after(session.cancel);
  const request = requests(session);
  const status = (id,owner=panelId) => request('status?id='+id+'&panelId='+owner);
  const first = request('start',{panelId});
  await delay(0);
  assert.equal(status(first.id).state,'waiting');
  assert.equal(request('start',{panelId}).id,first.id);
  assert.equal(request('start',{panelId:other}).status,409);
  assert.equal(status(first.id,other).image,undefined);
  assert.equal(request('cancel',{panelId:other,id:first.id}).status,404);
  assert.equal(signal.aborted,false);
  assert.equal(request('cancel',{panelId,id:first.id}).state,'cancelled');
  assert.equal(status(first.id).image,undefined);
  assert.equal(signal.aborted,true);
  finishScan();
  const second = request('start',{panelId});
  await delay(0);
  assert.equal(status(first.id).status,404);
  assert.equal(status(second.id).state,'waiting');
  rejectScan(Error('temporary code expired'));
  await delay(0);
  assert.equal(status(second.id).state,'expired');
  assert.equal(status(second.id).image,undefined);
  assert.equal(ready,0);
  const third = request('start',{panelId});
  await delay(0);
  authenticated = true;
  finishScan();
  await delay(0);
  assert.equal(status(third.id).state,'done');
  assert.equal(status(third.id).image,undefined);
  assert.equal(ready,1);
  request('start',{panelId});
  await delay(0);
  assert.equal(scans,3,'a working login is reused');
});

test('a transient identity failure never opens a QR flow or shows the native diagnostic',async()=>{
  let scans=0;
  const login=panelLogin('fixture',{verify:async()=>{throw Error('private native detail');},scan:()=>{scans++;},ready:()=>{}});
  const request=requests(login);
  const {id}=request('start',{panelId});
  await delay(0);
  assert.deepEqual(request('status?panelId='+panelId+'&id='+id),{id,status:200,state:'failed'});
  assert.equal(scans,0);
});

test('the CLI supplies a temporary PNG on either desktop launcher and invalid images never leave the host',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'vd-login-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const binary=path.join(root,'login.cjs'), image=path.join(root,'scan.png');
  await fs.writeFile(binary,`
    if (process.argv.slice(2).join(' ') !== 'login --qr=png') process.exit(1);
    console.error('private native diagnostic');
    console.log('QR_IMAGE='+require('node:path').join(__dirname,'scan.png'));
    setTimeout(()=>process.exit(0),150);
  `);
  const shown=[];
  const run=()=>scanLogin(binary,{signal:AbortSignal.timeout(4000),onImage:value=>shown.push(value)});
  await fs.writeFile(image,png);
  await run();
  assert.deepEqual(shown,['data:image/png;base64,'+png.toString('base64')]);
  await fs.writeFile(image,'private test fixture');
  await assert.rejects(run(),error=>!/(private|scan.png)/.test(error.message));
  assert.equal(shown.length,1);
});
