import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { configureTeamSource, installTeamKnowledge, requestConnector } from '../install-team-package.mjs';
import { inspectInstallation } from '../install-doubao.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CANVAS_PROTOCOL } from '../../bridge/doubao-operation-contract.js';
import { VERSION } from '../../bridge/doubao-version.js';
import { applySkillMinimum, parseTeamConfig, stricterMinimum, validateNativeCatalog } from '../../src/doubao-team-config.js';
import { hasNewerRelease, isVersion } from '../../src/doubao-updates.js';
import { ask } from '../migration/dialogs.mjs';
import { loginForUpdate } from '../../bridge/doubao-update-login.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const base = process.env.VIZZIE_INSTALL_ROOT || (process.platform === 'darwin'
  ? path.join(os.homedir(), 'Library', 'Application Support', 'Vizzie Deskmate')
  : path.join(process.env.LOCALAPPDATA || os.homedir(), 'Vizzie Deskmate'));

export async function install(action = 'setup', progress, {node = process.execPath, env = process.env} = {}) {
  const child = spawn(node, [path.join(root, 'scripts/install-doubao.mjs'), action, ...(progress ? ['--agent'] : [])], {
    cwd: root, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
    env: { ...env, VIZZIE_SETUP_DIALOG: '1' },
  });
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
  const receipt = async () => {
    let result;
    for await (const line of createInterface({ input: child.stdout })) {
      try {
        const reply = JSON.parse(line);
        if (reply?.setupPhase === 'login') progress?.('login');
        if (reply?.pairingFile || reply?.needsLogin || reply?.verificationFailed || reply?.setupError) result = reply;
      } catch { /* Ignore progress from dependencies. */ }
    }
    return result;
  };
  const [code, result] = await Promise.all([completion, receipt()]);
  if ((code === 0 && result?.pairingFile) || (code === 4 && result?.needsLogin)) return result;
  throw Object.assign(Error(result?.setupError || (result?.verificationFailed ? '暂时无法验证豆包登录。请检查网络后重试。' : '安装未完成，请检查网络与可用磁盘空间，然后重新打开安装器。')), {
    issue: result?.loginFailed ? 'login' : result?.verificationFailed ? 'verification' : 'installation',
  });
}

async function readOptional(file) {
  try { return await fs.readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

const installationFile = path.join(base, 'installation.json');
const failure = issue => ({ phase: 'failed', issue });

export async function verifiedConnector() {
  const installation = JSON.parse(await readOptional(installationFile));
  if (!installation || !(await inspectInstallation(installation)).connected) return null;
  const token = (await fs.readFile(path.join(installation.data, 'pairing-token'), 'utf8')).trim();
  if (!/^[a-f0-9]{64}$/.test(token)) return null;
  const capabilities = await requestConnector(installation.port, token, '/capabilities');
  if (capabilities.version !== installation.version || !capabilities.connected) return null;
  return { installation, token, capabilities };
}

function discoveredKnowledge(capabilities, skillPackage, minimumVersion) {
  const team = applySkillMinimum(capabilities.team, minimumVersion);
  const pkg = team?.packages?.[0];
  if (capabilities.teamSkillProtocol !== 1 || team?.packages?.length !== 1 || pkg.name !== skillPackage) return;
  const source = pkg.source === 'preview' ? 'preview' : pkg.source === 'managed' ? 'managed' : 'native';
  if (team.status === 'outdated') {
    return { ...failure('outdated'), source, version: pkg.version, minimumVersion: team.minimumSkillVersion };
  }
  if (team.status === 'ready' && isVersion(pkg.version) && pkg.skills?.length && pkg.skills.every(skill => skill.available && skill.verified)) {
    return { phase: 'ready', source, version: pkg.version };
  }
}

async function connectorKnowledge({ installation, token }, skillPackage) {
  const options = { skillPackage };
  const capabilities = await requestConnector(installation.port, token, '/capabilities', options);
  if (capabilities.teamSkillProtocol !== 1 || capabilities.team?.issue
      || !['partial', 'unavailable', 'version_mismatch'].includes(capabilities.team?.status)) return capabilities;
  // The desktop app may have installed or enabled the plugin since this connector started.
  return requestConnector(installation.port, token, '/refresh', { ...options, body: {}, timeout: 20000 });
}

async function prepareTeamSource(installation, source, reload) {
  const { service, withServiceLock } = await import(pathToFileURL(path.join(installation.release, 'scripts/doubao-service.js')).href);
  await withServiceLock(installation.port, async maintenanceGuard => {
    if (JSON.stringify(JSON.parse(await readOptional(installationFile))) !== JSON.stringify(installation)) {
      throw Object.assign(Error('连接器安装已变化，请重试。'), { issue: 'connector' });
    }
    const config = path.join(installation.data, 'team-provider.json');
    const previous = await readOptional(config);
    const changed = await configureTeamSource(installation.data, source).catch(error => {
      throw Object.assign(Error('无法配置团队知识服务。', { cause: error }), { issue: 'configuration' });
    });
    if (!changed && !reload) return;
    const options = { root: installation.data, binary: installation.binary, port: installation.port, label: installation.label,
      releaseDirectory: installation.release, expectedVersion: installation.version, maintenanceGuard };
    try {
      await service('restart', options);
    } catch (error) {
      if (changed) {
        try {
          if (previous === null) await fs.unlink(config);
          else {
            const temporary = config + '.' + randomUUID();
            try { await fs.writeFile(temporary, previous, { mode: 0o600, flag: 'wx' }); await fs.rename(temporary, config); }
            finally { await fs.rm(temporary, { force: true }).catch(() => {}); }
          }
          if (!(await inspectInstallation(installation)).connected) await service('restart', options);
        } catch (rollbackError) {
          throw Object.assign(Error('恢复原连接器服务失败。', { cause: rollbackError }), { issue: 'restart_recovery' });
        }
      }
      throw Object.assign(Error('团队知识服务未能启动。', { cause: error }), { issue: 'restart' });
    }
  });
}

async function readTeamSource(source, required = false) {
  const content = await readOptional(path.join(source, 'team.json'));
  if (content === null && !required) return null;
  const team = parseTeamConfig(JSON.parse(content));
  if (!team) throw Error('团队安装配置无效。');
  return team;
}

async function prepareKnowledge(connector, { source, skillPackage, minimumVersion, required, progress }) {
  let team, configured, invalidConfig;
  try {
    team = await readTeamSource(source, required);
    const stored = team?.enterpriseOnly ? null : JSON.parse(await readOptional(path.join(connector.installation.data, 'team-provider.json')));
    configured = parseTeamConfig(stored?.team);
    if (stored && !configured) invalidConfig = true;
  } catch { invalidConfig = true; }
  const name = skillPackage || team?.skillPackage || configured?.skillPackage;
  if (!name) return invalidConfig ? failure('configuration') : { phase: 'unconfigured' };
  const teamMinimum = team?.skillPackage === name ? team.minimumSkillVersion
    : configured?.skillPackage === name ? configured.minimumSkillVersion : undefined;
  minimumVersion = stricterMinimum(minimumVersion, teamMinimum);
  progress('knowledge');
  // The native desktop/CLI runtime manages downloads. Keep the private digest
  // list outside the generic connector so an update retains the team's scope.
  if (team && !invalidConfig && team.skillPackage === name) {
    const native = await readOptional(path.join(source, 'native-skills.json'));
    if (team.enterpriseOnly && native === null) return failure('configuration');
    if (native !== null) {
      try {
        const catalog = JSON.parse(native);
        validateNativeCatalog(catalog, name);
        if (team.enterpriseOnly && !catalog.updates) return failure('configuration');
        const minimum = stricterMinimum(catalog.minimumSkillVersion, teamMinimum);
        const contents = minimum === catalog.minimumSkillVersion ? native : JSON.stringify({ ...catalog, minimumSkillVersion: minimum });
        minimumVersion = stricterMinimum(minimumVersion, minimum);
        const target = path.join(connector.installation.data, 'native-skills.json');
        const old = await readOptional(target);
        if (old) {
          const previous = JSON.parse(old);
          if (previous.configRevision || previous.name !== name || (previous.updates && !catalog.updates)) return failure('configuration');
        }
        if (old !== contents) {
          const temporary = target + '.' + randomUUID();
          try {
            await fs.writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
            await fs.rename(temporary, target);
          } finally { await fs.rm(temporary, { force: true }); }
        }
      } catch { return failure('configuration'); }
      // The CLI can persist its enterprise install records ~10s after session/new.
      const deadline = Date.now() + 15000;
      let caps, result;
      do {
        caps = await requestConnector(connector.installation.port, connector.token, '/capabilities', { skillPackage: name });
        if (team.enterpriseOnly && !caps.team?.nativeUpdates && !caps.team?.issue) return failure('configuration');
        result = discoveredKnowledge(caps, name, minimumVersion);
        if (result || (caps.team?.issue && caps.team.issue !== 'syncing')) break;
        await new Promise(resolve => setTimeout(resolve, 400));
      } while (Date.now() < deadline);
      return result || failure(caps.team?.issue || caps.team?.status || 'unavailable');
    }
  }
  if (team?.enterpriseOnly || await readOptional(path.join(connector.installation.data, 'native-skills.json')) !== null) {
    if (invalidConfig || team?.enterpriseOnly) return failure('configuration');
    const caps = await connectorKnowledge(connector, name);
    return discoveredKnowledge(caps, name, minimumVersion) || failure('unavailable');
  }
  // Local development must never install a fallback into the user's global skill directory.
  if (connector.installation.port === 4332) return failure('configuration');
  let capabilities = await connectorKnowledge(connector, name);
  if (capabilities.team?.issue) return failure(capabilities.team.issue);
  const discovered = discoveredKnowledge(capabilities, name, minimumVersion);
  if (discovered?.phase === 'ready') return discovered;
  if (capabilities.team?.status === 'ambiguous') return failure('ambiguous');
  if (invalidConfig) return failure('configuration');
  if (!team && configured?.skillPackage !== name) return discovered || failure(capabilities.team?.status || 'missing');
  if (team && team.skillPackage !== name) return failure('configuration');
  if (capabilities.teamUpdateProtocol !== 1 && hasNewerRelease(connector.installation.version, VERSION)) {
    return failure('connector_update');
  }
  if (team) {
    await prepareTeamSource(connector.installation, source, capabilities.teamUpdateProtocol !== 1);
    capabilities = await requestConnector(connector.installation.port, connector.token, '/capabilities', { skillPackage: name });
  }
  if (capabilities.teamUpdateProtocol !== 1) return failure('configuration');
  const state = await installTeamKnowledge(connector.installation.data, connector.installation.port, { minimumVersion });
  if (state.phase !== 'done') return { ...discovered, ...state, issue: state.issue || 'installation' };
  const checked = await requestConnector(connector.installation.port, connector.token, '/capabilities', { skillPackage: name });
  return discoveredKnowledge(checked, name, minimumVersion) || failure('unavailable');
}

async function installForAgent(action, progress) {
  progress('connector');
  let result = await install(action, progress);
  if (result.needsLogin) {
    progress('login');
    try { await loginForUpdate(result.command[0]); }
    catch (error) { throw Object.assign(Error('豆包登录未完成。', { cause: error }), { issue: 'login' }); }
    result = await install(action);
  }
  if (!result.pairingFile) throw Object.assign(Error('豆包登录未完成。'), { issue: 'login' });
  const verified = await verifiedConnector();
  if (!verified) throw Object.assign(Error('未能验证本机连接器。'), { issue: 'verification' });
  return verified;
}

function available(connector) {
  return connector?.capabilities.canvas?.protocol === CANVAS_PROTOCOL;
}

function verifiedAgent(connector) {
  return connector?.capabilities.models?.length ? { phase: 'ready' } : failure('verification');
}

async function setupAgent({ values }) {
  const challenge = values['setup-challenge'];
  if (!/^[a-f0-9]{64}$/.test(challenge)) throw Error('请从设计同桌重新复制完整准备指令。');
  const skillPackage = values['skill-package'];
  const minimumVersion = values['skill-version'];
  if (skillPackage !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skillPackage)) {
    throw new Error('团队技能包名称无效。');
  }
  if (minimumVersion !== undefined && !isVersion(minimumVersion)) {
    throw new Error('最低知识包版本无效。');
  }
  const source = path.resolve(values['team-source'] || path.join(root, 'team-source'));
  const progress = phase => console.error({ connector: '正在准备本机连接器…',
    login: '请用飞书或豆包 App 扫码，在手机上确认登录后将自动继续安装。', knowledge: '正在检查团队知识包…' }[phase]);
  let active = await verifiedConnector().catch(() => null);
  const previous = active;
  let connectorError, attemptedUpdate = false;
  try {
    if (!active) active = await installForAgent('setup', progress);
    if (hasNewerRelease(active.installation.version, VERSION)) {
      attemptedUpdate = true;
      active = await installForAgent('update', progress);
    }
  } catch (error) {
    connectorError = error.issue || 'installation';
    active = await verifiedConnector().catch(() => null);
  }
  let knowledge = failure('connector');
  if (available(active) && !hasNewerRelease(active.installation.version, VERSION) && verifiedAgent(active).phase === 'ready') {
    try {
      knowledge = values['panel-config'] ? { phase: 'pending', source: 'panel' } : await prepareKnowledge(active, { source, skillPackage, minimumVersion,
        required: values['team-source'] !== undefined, progress });
    } catch (error) {
      knowledge = failure(error.name === 'TimeoutError' ? 'timeout' : error.issue || 'network');
    }
    active = await verifiedConnector().catch(() => null);
  }
  const agent = ['account_unavailable', 'account_changed'].includes(knowledge.issue)
    ? failure(knowledge.issue) : active ? verifiedAgent(active) : failure(connectorError || 'connector');
  const updateFailed = (!active && attemptedUpdate) || hasNewerRelease(active?.installation.version, VERSION);
  const connector = updateFailed
    ? { ...failure('update'), ...(active ? { version: active.installation.version } : {}), requiredVersion: VERSION }
    : available(active)
    ? { phase: 'ready', version: active.installation.version, existing: previous?.installation.release === active.installation.release }
    : { ...failure(connectorError || (active ? 'incompatible' : knowledge.issue === 'restart_recovery' ? 'restart_recovery' : 'verification')),
      ...(active ? { version: active.installation.version } : {}) };
  const result = { connector, agent, knowledge };
  if (connector.phase === 'ready' && agent.phase === 'ready') {
    try {
      const receipt = await requestConnector(active.installation.port, active.token, '/setup/approve', { body: { challenge } });
      if (receipt.approved !== true) throw Error('未能授权本机连接。');
      result.approved = true;
    } catch {
      result.connector = failure('authorization');
    }
  }
  if (!result.approved && connectorError === 'login') {
    result.next = '登录未完成。请在原对话中重试安装命令，用飞书或豆包 App 扫描新二维码并在手机上确认。';
  }
  console.log(JSON.stringify(result));
  process.exitCode = result.approved ? 0 : 1;
}

async function setup() {
  console.log('正在检查本机连接器，安装可能需要几分钟。');
  const source = path.join(root, 'team-source');
  const hasTeam = await fs.stat(path.join(source, 'team.json')).then(s=>s.isFile()).catch(()=>false);
  const previous = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8').catch(e=>{if(e.code!=='ENOENT')throw e;return 'null';}));
  const action = hasTeam && previous && hasNewerRelease(previous.version, VERSION) ? 'update' : 'setup';
  let result = await install(action);
  if (result.needsLogin) {
    if (ask('请用飞书或豆包 App 扫码，在手机上确认登录后将自动继续安装。', '打开登录二维码') !== '打开登录二维码') return;
    const pending = JSON.parse(await fs.readFile(path.join(base, 'pending-installation.json'), 'utf8'));
    await loginForUpdate(pending.binary);
    result = await install(action);
  }
  if (!result.pairingFile) throw Error('豆包登录尚未完成，请重新打开安装器。');
  const installation = JSON.parse(await fs.readFile(path.join(base, 'installation.json'), 'utf8'));
  let knowledge;
  try {
    const token = (await fs.readFile(result.pairingFile, 'utf8')).trim();
    knowledge = await prepareKnowledge({ installation, token }, { source, progress() {} });
  } catch (error) { knowledge = failure(error.issue || 'configuration'); }
  console.log(JSON.stringify({ knowledge }));
  const message = (result.existing ? '这台电脑已经安装了设计同桌。' : '安装完成。') +
    '请回到 Figma 设计同桌，将「复制准备指令」得到的内容发送给豆包工作，完成自动连接。';
  console.log(message);
  ask(message, '知道了');
}

const agentMode = process.argv.includes('--agent', 2);
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) try {
  if (agentMode) await setupAgent(parseArgs({ options: {
    agent: { type: 'boolean' }, 'panel-config': { type: 'boolean' }, 'setup-challenge': { type: 'string' }, 'skill-package': { type: 'string' }, 'skill-version': { type: 'string' }, 'team-source': { type: 'string' },
  } }));
  else await setup();
} catch (error) {
  if (agentMode) console.log(JSON.stringify({ connector: failure('configuration'), agent: failure('configuration'), knowledge: failure('configuration') }));
  else {
    const message = error.userMessage || error.message || '安装未完成，请重新打开安装器。';
    console.error(message);
    ask(message, '关闭');
  }
  process.exitCode = 1;
}
