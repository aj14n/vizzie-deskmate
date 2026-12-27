import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { account, doubaoCommand } from './doubao-command.js';
import {randomUUID} from 'node:crypto';

const png = Buffer.from('89504e470d0a1a0a', 'hex');

async function readLoginImage(filename) {
  if (!path.isAbsolute(filename) || path.extname(filename).toLowerCase() !== '.png') throw Error('无法读取登录二维码。');
  const info = await fs.lstat(filename);
  if (!info.isFile() || info.size < png.length || info.size > 4 * 1024 * 1024 ||
      (process.getuid && info.uid !== process.getuid())) throw Error('无法读取登录二维码。');
  const file = await fs.open(filename, 'r');
  try {
    const opened = await file.stat();
    if (opened.ino !== info.ino || opened.dev !== info.dev) throw Error('无法读取登录二维码。');
    const bytes = await file.readFile();
    if (bytes.length !== info.size || !bytes.subarray(0,png.length).equals(png)) throw Error('无法读取登录二维码。');
    return bytes;
  } finally { await file.close(); }
}

// The CLI owns the credentials and the PNG. Only a paired panel may hold
// the rendered image, for the lifetime of its own login attempt.
export async function scanLogin(binary, {signal,onImage,launch=spawn}) {
  const command = doubaoCommand(binary,['login','--qr=png']);
  await new Promise((resolve,reject) => {
    const child = launch(command.file,command.args,{signal,windowsHide:true,timeout:300000,
      env:{...process.env,DOUBAO_CLI_NO_UPDATE_CHECK:'1'},stdio:['ignore','pipe','pipe']});
    let reading = Promise.resolve(), finished = false;
    const failed = () => reject(Error('登录未完成。'));
    const onLine = line => {
      if (!line.startsWith('QR_IMAGE=')) return;
      reading = reading.then(async () => {
        const bytes = await readLoginImage(line.slice('QR_IMAGE='.length).trim());
        if (!finished && !signal.aborted) onImage('data:image/png;base64,' + bytes.toString('base64'));
      });
      reading.catch(() => { child.kill(); failed(); });
    };
    for (const stream of [child.stdout,child.stderr]) createInterface({input:stream}).on('line',onLine);
    child.once('error', failed);
    child.once('close', code => {
      finished = true;
      reading.then(() => code === 0 ? resolve() : failed(),failed);
    });
  });
}

export function panelLogin(binary, {ready, verify=account, scan=scanLogin}) {
  let current;
  function finish(job,state) {
    if (job !== current || job.controller.signal.aborted) return;
    clearTimeout(job.timer);
    job.status = {id:job.id,state};
    job.controller.abort();
  }
  async function run(job) {
    const {signal} = job.controller;
    const check = () => verify(binary,true,signal);
    const onImage = image => {
      if (job === current && !signal.aborted) job.status = {id:job.id,state:'waiting',image};
    };
    try {
      // The user may already have completed login in another window.
      try { await check(); }
      catch (error) {
        if (error.accountIssue !== 'login_required') throw error;
        signal.throwIfAborted();
        await scan(binary,{signal,onImage});
        signal.throwIfAborted();
        await check();
      }
      signal.throwIfAborted();
      finish(job,'done');
      ready();
    } catch {
      finish(job,job.status.state === 'waiting' ? 'expired' : 'failed');
    }
  }
  function cancel() { if (current) finish(current,'cancelled'); }
  function handle(req,url,body,send) {
    const {pathname,searchParams} = url;
    const get = req.method === 'GET';
    const panelId = get ? searchParams.get('panelId') : body.panelId;
    const id = get ? searchParams.get('id') : body.id;
    if (typeof panelId !== 'string' || !/^[a-f0-9]{32}$/.test(panelId)) return send(400,{error:'面板标识无效。'});
    if (pathname === '/login/start' && req.method === 'POST') {
      if (current && !current.controller.signal.aborted) {
        if (current.panelId !== panelId) return send(409,{error:'请在发起登录的面板继续。'});
        return send(200,current.status);
      }
      const job = current = {id:randomUUID(),panelId,controller:new AbortController()};
      job.status = {id:job.id,state:'starting'};
      job.timer = setTimeout(() => finish(job,'expired'),300000);
      job.timer.unref();
      void run(job);
    } else {
      if (!current || current.id !== id || current.panelId !== panelId) return send(404,{error:'没有正在进行的登录。'});
      if (pathname === '/login/cancel' && req.method === 'POST') cancel();
      else if (pathname !== '/login/status' || !get) return send(405,{});
    }
    send(200,current.status);
  }
  return {handle,cancel};
}
