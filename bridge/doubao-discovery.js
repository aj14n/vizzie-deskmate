import { localPreview, nativeRelease, releaseIndex } from './doubao-native-release.js';
import { validateNativeCatalog } from '../src/doubao-team-config.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { doubaoCommand } from './doubao-command.js';
import { skillVisuals } from './doubao-skill-visuals.js';

const exec = promisify(execFile);
export function doubaoDataRoot() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'doubao_cli');
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'doubao_cli');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'doubao_cli');
}
export async function account(binary = 'doubao', verify = false, signal) {
  const command=doubaoCommand(binary,['auth', 'status', ...(verify ? ['--verify'] : [])]);
  const { stdout } = await exec(command.file, command.args, { timeout: 30000, maxBuffer: 16384, signal });
  const userId = stdout.match(/(?:用户 ID|User ID)\s*[:：]\s*(\d+)/i)?.[1];
  if (!userId) throw Error('无法确认豆包当前登录身份，请运行 doubao auth status --verify。');
  return userId;
}

export async function nativeSessionForWorkspace(binary, cwd) {
  const command=doubaoCommand(binary,['--list','--limit','30','--json']);
  const { stdout } = await exec(command.file, command.args, { timeout: 30000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  const matches = (result.result?.sessions || []).filter(s => s.cwd && path.resolve(s.cwd) === path.resolve(cwd));
  if (matches.length !== 1 || !/^\d+$/.test(matches[0].session_id)) return null;
  return matches[0].session_id;
}

/** Inspect metadata from the native runtime's installed plugin cache; never load rules into prompts. */
export function compatibleTeamVersion(version){
  const m=/^(\d+)\.(\d+)\.(\d+)$/.exec(version||'');if(!m)return false;
  const [major,minor,patch]=m.slice(1).map(Number);return major===0&&(minor>2||minor===2&&patch>=2);
}
async function skillDigest(directory, flat = false, excluded){
  const files = [];
  const hash=createHash('sha256');let bytes=0,count=0;
  async function walk(dir,prefix=''){
    for(const entry of (await fs.readdir(dir,{withFileTypes:true})).sort((a,b)=>a.name.localeCompare(b.name))){
      if(entry.name==='__pycache__'||entry.name==='.DS_Store')continue;
      const relative=prefix+entry.name,file=path.join(dir,entry.name);
      if (relative === excluded && entry.isFile()) continue;
      if(entry.isDirectory())await walk(file,relative+'/');
      else if(entry.isFile()){const stat=await fs.stat(file);bytes+=stat.size;if(++count>1024||stat.size>2*1024*1024||bytes>16*1024*1024)throw Error('包内容超过核验上限');files.push([relative, createHash('sha256').update(await fs.readFile(file)).digest()]);}
      else throw Error('无法核验链接文件');
    }
  }
  if (!(await fs.lstat(directory)).isDirectory()) throw Error('技能目录无效。');
  await walk(directory);
  if (flat) files.sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  for (const [relative, digest] of files) hash.update(relative+'\0').update(digest);
  return hash.digest('hex');
}
// ACP lists user-facing slash commands. Embedded plugin skills can have none,
// and a same-name command can belong to an unrelated personal installation.
async function enterpriseInstalls(root, workspace) {
  const file = path.join(root, 'sandbox_envs_dir', '.state', 'Preferences');
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return [];
    const { saman } = JSON.parse(await fs.readFile(file, 'utf8'));
    const records = saman?.user_agent_workspace?.remote_skill_install_info_v2?.[workspace]?.skills;
    return Array.isArray(records) ? records : [];
  } catch (error) {
    // Never infer activation from leftover files when the registry is unreadable.
    if (accessDenied(error)) throw error;
    return [];
  }
}

const accessDenied = error => error.code === 'EACCES' || error.code === 'EPERM';

function installIssue(matches, id) {
  if (!matches.length) return 'unknown';
  const [record] = matches;
  if (matches.length !== 1 || record.skill_source_type !== 'ENTERPRISE' || (id && record.id !== id)) return 'source_conflict';
  switch (record.status) {
    case 'READY': return;
    case 'DISABLED': return 'disabled';
    case 'PERMISSION_DENIED':
    case 'ACCESS_DENIED': return 'permission';
    case 'INSTALLING':
    case 'DOWNLOADING': return 'syncing';
    default: return 'unknown';
  }
}

async function discoverNativeSkills(root, workspace, baseline, previewRoot) {
  const preview = await localPreview(previewRoot, baseline.name);
  const directory = preview ? path.join(previewRoot, preview.snapshot, 'skills') : path.join(workspace, '.skills');
  const stat = await fs.lstat(directory).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (stat && (!stat.isDirectory() || await fs.realpath(directory) !== path.join(await fs.realpath(preview ? previewRoot : root),
      path.relative(preview ? previewRoot : root, directory)))) return null;
  const installs = preview ? [] : await enterpriseInstalls(root, workspace);
  const catalog = preview ? preview.catalog : stat ? await nativeRelease(directory, baseline) : baseline;
  const skills = [];
  for (const [name, packageHash] of Object.entries(catalog.skills)) {
    const issue = preview ? undefined : installIssue(installs.filter(entry => entry?.name === name), baseline.updates?.ids[name]);
    // The registry can distinguish a disabled or blocked install even before files arrive.
    if (baseline.updates && issue && issue !== 'unknown') return { issue };
    if (!stat) continue;
    const folder = path.join(directory, name);
    const excluded = !preview && catalog !== baseline && name === baseline.updates.anchor ? releaseIndex : undefined;
    const runtimeHash = await skillDigest(folder, true, excluded).catch(error => {
      if (accessDenied(error)) throw error;
      return null;
    });
    const available = !issue;
    const verified = runtimeHash === packageHash;
    const text = verified ? await fs.readFile(path.join(folder, 'SKILL.md'), 'utf8').catch(() => '') : '';
    const visuals = text ? await skillVisuals(folder, name, text) : {};
    skills.push({ name, ...visuals, available, verified: !!text, packageHash, runtimeHash,
      ...(!text ? { reason: '技能尚未同步，请在豆包工作中新建任务，再刷新连接。' }
        : !available ? { reason: '尚未确认企业技能已就绪，请在豆包工作中确认插件已启用，再刷新连接。' } : {}) });
  }
  if (skills.every(skill => !skill.runtimeHash)) return null;
  return { name: catalog.name, version: catalog.version, skills,
    ...(preview ? { source: 'preview', snapshot: preview.snapshot } : { source: 'native' }) };
}

async function discoverLegacyPlugins(directory, commands, packageName) {
  const installed = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory()) continue;
    const packageRoot = path.join(directory, entry.name);
    let manifest;
    try { manifest = JSON.parse(await fs.readFile(path.join(packageRoot, 'plugin.json'), 'utf8')); } catch { continue; }
    if (manifest.name !== packageName) continue;
    const skills = [];
    for (const dir of await fs.readdir(path.join(packageRoot, 'skills'), { withFileTypes: true }).catch(() => [])) {
      if (!dir.isDirectory() || !/^[a-z0-9-]+$/.test(dir.name)) continue;
      const file = path.join(packageRoot, 'skills', dir.name, 'SKILL.md');
      const text = await fs.lstat(file).then(stat => {
        if (stat.isFile() && stat.size <= 2 * 1024 * 1024) return fs.readFile(file, 'utf8');
      }).catch(() => undefined);
      const command = commands.find(c => c.name === dir.name);
      const [cached, loaded] = await Promise.allSettled([
        skillDigest(path.dirname(file)), skillDigest(path.join(directory, '..', '.user_skills', dir.name)),
      ]);
      const packageHash = cached.value, runtimeHash = loaded.value;
      const available = Boolean(command), verified = Boolean(text && packageHash && packageHash === runtimeHash);
      const reason = !text ? '技能文件无法读取，请在豆包工作中更新团队插件。'
        : !available ? '豆包尚未加载此技能。请启用团队插件，在豆包中新建对话，再回到设计同桌插件刷新。'
        : !verified ? '技能暂不可用。请在豆包工作中更新团队插件并新建对话，再回到设计同桌插件刷新。' : '';
      const visuals = await skillVisuals(path.dirname(file), dir.name, text, command);
      skills.push({ name: dir.name, ...visuals,
        available, verified, packageHash, runtimeHash, ...(reason ? { reason } : {}),
        hash: text ? createHash('sha256').update(text).digest('hex') : undefined });
      // Keep the verified source private to this process, out of the panel catalog.
      if(verified)Object.defineProperty(skills.at(-1),'entryFile',{value:file});
    }
    installed.push({ name: manifest.name, version: manifest.version, skills });
  }
  return installed;
}

export async function discoverAccountSkills(userId, commands = [], root = doubaoDataRoot(), excludedNames = new Set()) {
  if (!/^\d+$/.test(userId)) throw Error('豆包账号标识无效。');
  const excluded = excludedNames instanceof Set ? excludedNames : new Set(excludedNames || []);
  const canonicalRoot = await fs.realpath(root).catch(() => null);
  if (!canonicalRoot) return [];
  const workspace = path.join(root, 'agent_mode', userId, 'workspace');
  const installs = await enterpriseInstalls(root, workspace).catch(error => {
    if (accessDenied(error)) throw error;
    return [];
  });
  const validName = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
  const sourceMap = { SYSTEM: 'system', STORE: 'store', ENTERPRISE: 'enterprise' };
  const nonReadyNames = new Set();
  const readyRecords = new Map();
  for (const record of installs) {
    const name = record?.name;
    if (!validName(name)) continue;
    if (record.status !== 'READY') {
      nonReadyNames.add(name);
      continue;
    }
    if (excluded.has(name) || readyRecords.has(name)) continue;
    const sourceType = sourceMap[record.skill_source_type];
    if (!sourceType) continue;
    readyRecords.set(name, {
      name,
      sourceType,
      sourceId: typeof record.id === 'string' && record.id.trim() ? record.id.trim() : name,
      order: Number.isFinite(Number(record.order)) ? Number(record.order) : 99999,
      directory: path.join(workspace, '.skills', name),
    });
  }
  const candidates = [...readyRecords.values()];
  const userSkillsDir = path.join(workspace, '.user_skills');
  for (const entry of await fs.readdir(userSkillsDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !validName(entry.name)) continue;
    if (excluded.has(entry.name) || nonReadyNames.has(entry.name) || readyRecords.has(entry.name)) continue;
    candidates.push({
      name: entry.name,
      sourceType: 'personal',
      sourceId: entry.name,
      order: 100000,
      directory: path.join(userSkillsDir, entry.name),
    });
  }
  const canonicalPrefix = canonicalRoot.endsWith(path.sep) ? canonicalRoot : canonicalRoot + path.sep;
  const resolved = await Promise.all(candidates.map(async candidate => {
    try {
      const realDir = await fs.realpath(candidate.directory);
      if (realDir !== canonicalRoot && !realDir.startsWith(canonicalPrefix)) return null;
      const stat = await fs.lstat(realDir);
      if (!stat.isDirectory()) return null;
      const file = path.join(realDir, 'SKILL.md');
      const realFile = await fs.realpath(file);
      if (!realFile.startsWith(realDir + path.sep)) return null;
      const fileStat = await fs.lstat(realFile);
      if (!fileStat.isFile() || fileStat.size > 2 * 1024 * 1024) return null;
      const text = await fs.readFile(realFile, 'utf8');
      const command = commands.find(c => c?.name === candidate.name);
      const visuals = await skillVisuals(realDir, candidate.name, text, command, 'other');
      return {
        order: candidate.order,
        item: {
          name: candidate.name,
          key: `${candidate.sourceType}:${candidate.sourceId}`,
          sourceType: candidate.sourceType,
          sourceId: candidate.sourceId,
          ...visuals,
          scope: 'other',
          available: true,
          verified: true,
        },
      };
    } catch {
      return null;
    }
  }));
  return resolved
    .filter(Boolean)
    .sort((a, b) => a.order - b.order || a.item.displayName.localeCompare(b.item.displayName) || a.item.name.localeCompare(b.item.name))
    .map(entry => entry.item);
}

export async function discoverTeamPackage(userId, commands, root = doubaoDataRoot(), packageName, nativeCatalog, previewRoot) {
  if (!packageName) return { status: 'unconfigured', packages: [], message: '' };
  if (!/^\d+$/.test(userId)) throw Error('豆包账号标识无效。');
  const workspace = path.join(root, 'agent_mode', userId, 'workspace');
  let installed;
  if (nativeCatalog?.name === packageName) {
    // A missing or unsynced native skill must never select a same-name cached plugin.
    validateNativeCatalog(nativeCatalog, packageName);
    let pkg;
    try {
      pkg = await discoverNativeSkills(root, workspace, nativeCatalog, previewRoot);
    } catch (error) {
      if (accessDenied(error)) return { status: 'unavailable', issue: 'local_access', packages: [], message: '无法读取本机技能目录，请检查读取权限。' };
      return { status: 'version_mismatch', packages: [], message: '技能发布信息无法核验，请等待同步完成再刷新。' };
    }
    if (pkg?.issue) return { status: 'unavailable', issue: pkg.issue, packages: [], message: '请在豆包工作中检查团队插件状态，再刷新连接。' };
    // A release is one set. Never combine an old entry with new dependencies.
    if (pkg && nativeCatalog.updates && pkg.skills.some(skill => !skill.verified || !skill.available)) {
      return { status: pkg.skills.some(skill => !skill.available) ? 'unavailable' : 'version_mismatch',
        packages: [], message: '企业技能尚未全部同步，请稍后刷新。' };
    }
    installed = pkg ? [pkg] : [];
  } else {
    installed = await discoverLegacyPlugins(path.join(workspace, 'plugins'), commands, packageName);
  }
  if (!installed.length) return { status: 'missing', message: '未找到已选择的技能包。请在豆包工作中安装或启用它，再刷新连接。', packages: [] };
  if (installed.length > 1) return { status: 'ambiguous', message: '发现多个团队插件版本，请在豆包工作的插件管理中只保留一个版本。', packages: installed };
  if(!compatibleTeamVersion(installed[0].version))return {status:'incompatible',packages:installed,message:'当前团队插件与设计同桌插件不兼容。请安装 0.2.2 或更高的 0.x 版本，再回到设计同桌插件刷新。'};
  const { skills } = installed[0];
  const readyCount = skills.filter(skill => skill.available && skill.verified).length;
  if (readyCount && readyCount < skills.length) return { status: 'partial', packages: installed,
    message: '部分团队技能暂不可用。' };
  if (!readyCount) {
    if (!skills.length || skills.some(skill => !skill.available)) return { status: 'unavailable', packages: installed,
      message: '要使用团队技能，请在豆包工作中启用或更新团队插件并新建对话，再回到设计同桌插件刷新。' };
    return { status: 'version_mismatch', packages: installed,
      message: '团队技能暂不可用。请在豆包工作中更新团队插件并新建对话，再回到设计同桌插件刷新。' };
  }
  return {status:'ready',packages:installed,message:''};
}
