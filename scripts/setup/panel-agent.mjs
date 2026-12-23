// Launched on demand by the per-user macOS socket, independent of the bridge.
// No command, file path, URL or pairing token is accepted from a web request.
import fs from 'node:fs/promises';
import { restoreService } from './restore-service.mjs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { panelSetup, verifyPanelLogin } from '../../bridge/doubao-panel-setup.js';
import { inspectInstallation } from '../install-doubao.mjs';
import { requestConnector } from '../install-team-package.mjs';
import { stagePreparedNode } from './prepared-runtime.mjs';
import { install, verifiedConnector } from './first-install.mjs';

const source = fileURLToPath(new URL('../../',import.meta.url));
const base = process.env.VIZZIE_INSTALL_ROOT || path.join(os.homedir(),'Library','Application Support','Vizzie Deskmate');

async function prepare(login, signal) {
  const installed = await fs.readFile(path.join(base,'installation.json'),'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (installed) {
    if (installed.port !== 4322) throw Error('安装记录不匹配。');
    const status = await inspectInstallation(installed);
    if (!status.connected) {
      // Avoid waiting for a cold service that cannot start before login.
      if (path.isAbsolute(installed.binary) && await fs.access(installed.binary).then(() => true, () => false)) {
        await verifyPanelLogin(installed.binary,login,signal);
      }
      signal.throwIfAborted();
      await restoreService(base,installed).catch(() => {}); // Fall through to repair from the package.
    }
    signal.throwIfAborted();
  }
  const existing = await verifiedConnector();
  if (existing) return existing;
  const {node,digest} = await stagePreparedNode(source,base);
  const env = {...process.env, VIZZIE_PREPARED_RUNTIME:digest,
    PATH:[path.dirname(node),process.env.PATH].filter(Boolean).join(path.delimiter)};
  signal.throwIfAborted();
  const result = await install('setup', undefined, {node,env});
  if (result.needsLogin) {
    await login(result.command[0]);
    await install('setup', undefined, {node,env});
  }
  const active = await verifiedConnector();
  if (!active) throw Error('连接器尚未就绪。');
  return active;
}

async function approve(challenge, active) {
  const result = await requestConnector(active.installation.port,active.token,'/setup/approve',{body:{challenge}});
  if (!result.approved) throw Error('授权未完成。');
}

export function createSetupAgent(options = {prepare,approve}) {
  const panel = panelSetup(options);
  const server = http.createServer((req,res) => {
    const origin = req.headers.origin;
    const port = server.address()?.port;
    const send = (code,body) => {
      res.writeHead(code,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    if (!port || !['localhost:'+port,'127.0.0.1:'+port].includes(req.headers.host) ||
        !['null','https://www.figma.com','https://figma.com'].includes(origin)) return send(403,{});
    res.setHeader('Access-Control-Allow-Origin',origin);
    res.setHeader('Vary','Origin');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers','Authorization');
      res.setHeader('Access-Control-Allow-Private-Network','true');
      return send(200,{});
    }
    if (req.method === 'GET' && req.url === '/health') return send(200,{product:'vizzie-setup',protocol:1});
    panel.handle(req,send);
  });
  // launchd keeps the listening socket. Only keep Node alive during setup.
  let idle;
  const reset = () => {
    clearTimeout(idle);
    idle = setTimeout(() => panel.running ? reset() : server.close(), 60000);
    idle.unref();
  };
  server.on('request',reset);
  server.on('listening',reset);
  server.on('close',() => {clearTimeout(idle);panel.cancel();});
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.platform !== 'darwin' || process.getuid() === 0) throw Error('需要以当前用户运行。');
  createSetupAgent().listen({fd:3});
}
