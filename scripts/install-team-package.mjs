import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parseTeamConfig } from '../src/doubao-team-config.js';
import { hasNewerRelease } from '../src/doubao-updates.js';

// A team distribution places this trusted, executable directory beside Install.command.
// Public connector releases never include it. Preserve it across connector upgrades.
export async function configureTeamSource(root, source) {
  const team = parseTeamConfig(JSON.parse(await fs.readFile(path.join(source, 'team.json'), 'utf8')));
  if (!team) throw Error('团队安装配置无效。');
  const files = new Map(); let size = 0;
  async function walk(directory, prefix = '') {
    for (const entry of (await fs.readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!/^[A-Za-z0-9._-]+$/.test(entry.name) || entry.isSymbolicLink()) throw Error('团队安装文件无效。');
      const name = prefix + entry.name, file = path.join(directory, entry.name);
      if (entry.isDirectory()) await walk(file, name + '/');
      else if (entry.isFile()) {
        if ((await fs.stat(file)).size > 1024 * 1024) throw Error('团队安装文件过大。');
        const bytes = await fs.readFile(file); size += bytes.length;
        if (files.size >= 100 || size > 16 * 1024 * 1024) throw Error('团队安装文件过大。');
        files.set(name, bytes);
      } else throw Error('团队安装文件无效。');
    }
  }
  await walk(source);
  if (!files.has('provider.mjs')) throw Error('团队安装包缺少知识服务。');
  const hash = createHash('sha256');
  for (const [name, bytes] of files) hash.update(name + '\0').update(bytes);
  const relative = 'team-providers/' + hash.digest('hex');
  const directory = path.join(root, relative), configFile = path.join(root, 'team-provider.json');
  const config = JSON.stringify({ team, provider: relative + '/provider.mjs' });
  const previous = await fs.readFile(configFile, 'utf8').catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
  if (previous === config) return false;
  if (previous && JSON.parse(previous).team?.skillPackage !== team.skillPackage) throw Error('本机已配置另一团队知识包，请先确认安装范围。');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [name, bytes] of files) {
    const file = path.join(directory, name);
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try { await fs.writeFile(file, bytes, { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST' || !(await fs.readFile(file)).equals(bytes)) throw error; }
  }
  const temporary = configFile + '.' + randomUUID();
  try { await fs.writeFile(temporary, config, { mode: 0o600, flag: 'wx' }); await fs.rename(temporary, configFile); }
  finally { await fs.rm(temporary, { force: true }); }
  return true;
}

export async function requestConnector(port, token, route, { skillPackage, body, timeout = 5000 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(timeout),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json',
      ...(skillPackage ? { 'X-Vizzie-Skill-Package': skillPackage } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(Error('本机连接器操作未完成。'), {
    issue: result?.issue === 'account_changed' ? 'account_changed' : response.status === 401 ? 'pairing' : 'connector',
  });
  return result;
}

export async function installTeamKnowledge(root, port, { login = true, timeout = 180000, minimumVersion } = {}) {
  const config = JSON.parse(await fs.readFile(path.join(root, 'team-provider.json'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error; return 'null';
  }));
  if (!config) return { phase: 'unconfigured' };
  const token = (await fs.readFile(path.join(root, 'pairing-token'), 'utf8')).trim();
  const deadline = Date.now() + timeout;
  const request = (route, body) => requestConnector(port, token, route, {
    body, skillPackage: config.team.skillPackage, timeout: Math.max(1, deadline - Date.now()),
  });
  const updating = state => ['downloading', 'waiting', 'activating', 'authenticating'].includes(state.phase);
  try {
    let state = await request('/team-plugin/check', { login });
    if (!updating(state)) {
      if (state.checkIssue) return { phase: 'failed', issue: state.checkIssue };
      if (hasNewerRelease(state.latestVersion, minimumVersion)) {
        return { phase: 'failed', issue: 'outdated', latestVersion: state.latestVersion, minimumVersion };
      }
      state = await request('/team-plugin/update', { version: state.latestVersion, login });
    }
    while (updating(state)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { phase: 'pending', issue: 'timeout' };
      await delay(Math.min(500, remaining));
      if (Date.now() >= deadline) return { phase: 'pending', issue: 'timeout' };
      state = await request('/team-plugin/update');
    }
    return { phase: state.phase, version: state.installedVersion, issue: state.issue };
  } catch (error) {
    return { phase: 'failed', issue: error.name === 'TimeoutError' ? 'timeout' : error.issue || 'network' };
  }
}
