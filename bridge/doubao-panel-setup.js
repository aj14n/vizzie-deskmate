import { execFile } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { promisify } from 'node:util';
import { loginForUpdate } from './doubao-update-login.js';

const exec = promisify(execFile);
const lifetime = 10 * 60_000;
const prompt = `on run argv
  tell current application to activate
  set resultDialog to display dialog (item 1 of argv) with title "设计同桌" buttons {"取消", "允许连接"} default button 1 cancel button 1 giving up after 90
  if gave up of resultDialog then return ""
  return button returned of resultDialog
end run`;

// A browser origin (including Figma's opaque sandbox origin) proves nothing.
// Approval is a local user decision bound to this request, never a filename.
async function confirmMac(number, signal) {
  const text = '允许 Figma 中的设计同桌连接豆包并访问对话？\n\n请确认面板也显示 ' + number +
    '。如果不是你发起的请求，或数字不一致，请取消。';
  const {stdout} = await exec('/usr/bin/osascript', ['-e',prompt,'--',text], {signal,timeout:95000});
  return stdout.trim() === '允许连接';
}

// The helper only learns the public challenge. The existing /setup/claim
// exchange on the actual connector remains the only way to receive a token.
export function panelSetup({prepare, approve, confirm = confirmMac, login = loginForUpdate, now = Date.now}) {
  let job, nextPrompt = 0;
  function cancel() {
    if (!job) return;
    clearTimeout(job.timer);
    job.abort.abort();
    job = undefined;
  }

  async function run(task, paired) {
    const signal = task.abort.signal;
    const show = value => { if (!signal.aborted) task.status = value; };
    try {
      if (!paired && !await confirm(task.status.number, signal)) return show({phase:'cancelled'});
      signal.throwIfAborted();
      show({phase:'preparing'});
      const ready = await prepare(async binary => {
        signal.throwIfAborted();
        await login(binary, {signal, onImage:bytes => show({phase:'scan', image:bytes.toString('base64')})});
        signal.throwIfAborted();
        show({phase:'preparing'});
      }, signal);
      signal.throwIfAborted();
      if (!paired) await approve(task.challenge, ready, signal);
      show({phase:paired ? 'connected' : 'ready'});
    } catch (error) {
      show({phase:task.status.phase === 'confirm' ? 'cancelled' :
        task.status.phase === 'scan' || error.issue === 'doubao_login' ? 'expired' : 'failed'});
    } finally { task.running = false; }
  }

  function handle(req, send, paired = false) {
    if (req.method !== 'POST') return send(405,{});
    const challenge = paired ? req.headers['x-vizzie-setup'] : /^Panel ([0-9a-f]{64})$/.exec(req.headers.authorization || '')?.[1];
    if (!/^[0-9a-f]{64}$/.test(challenge)) return send(401,{});
    if (req.url === '/setup/panel/start' && job?.challenge !== challenge) {
      if (job?.running || !paired && now() < nextPrompt) return send(409,{phase:'busy'});
      cancel();
      if (!paired) nextPrompt = now() + 5000;
      const status = paired ? {phase:'preparing'} : {phase:'confirm',number:String(randomInt(100000,1000000))};
      job = {challenge,paired,status,running:true,abort:new AbortController(),timer:setTimeout(cancel,lifetime)};
      job.timer.unref();
      void run(job, paired);
    }
    if (job?.challenge !== challenge || job.paired !== paired) return send(404,{});
    if (req.url === '/setup/panel/cancel') {
      cancel();
      return send(200,{phase:'cancelled'});
    }
    if (!['/setup/panel/start','/setup/panel/status'].includes(req.url)) return send(404,{});
    return send(200, job.status);
  }
  return {handle, cancel, get running() {return !!job?.running;}};
}

export async function verifyPanelLogin(binary, login, signal) {
  const check = () => exec(binary,['auth','status','--verify'],{signal,timeout:30000,env:{...process.env,DOUBAO_CLI_NO_UPDATE_CHECK:'1'}});
  try { await check(); }
  catch (error) {
    if (!/未登录|请[^\n]*登录|not logged in|login required|please log in/i.test([error.stdout,error.stderr].join('\n'))) throw error;
    await login(binary);
    await check();
  }
}
