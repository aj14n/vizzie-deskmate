import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { skillVisuals } from './doubao-skill-visuals.js';

export function doubaoDataRoot() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'doubao_cli');
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'doubao_cli');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'doubao_cli');
}

async function installedSkillRecords(file, workspace) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return [];
    const { saman } = JSON.parse(await fs.readFile(file, 'utf8'));
    const installs = saman?.user_agent_workspace?.remote_skill_install_info_v2;
    if (!installs) return [];
    // Doubao can store Windows workspace keys with forward slashes. Prefer an exact match.
    const key = process.platform === 'win32' && !Object.hasOwn(installs, workspace)
      ? workspace.replaceAll('\\', '/') : workspace;
    const records = installs[key]?.skills;
    return Array.isArray(records) ? records : [];
  } catch (error) {
    if (error.code === 'EACCES' || error.code === 'EPERM') throw error;
    return [];
  }
}

const validSkillName = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
const sourceMap = { SYSTEM: 'system', STORE: 'store', ENTERPRISE: 'enterprise' };
const CACHE_TTL_MS = 10_000;
const skillCache = new Map();

export function clearAccountSkillCache() {
  skillCache.clear();
}

export function skillAccountScope(userId) {
  // Pairing can rotate without changing who owns a skill or a favorite.
  return createHash('sha256').update('vd-account\0').update(userId).digest('hex').slice(0, 24);
}

async function stamp(file) {
  try {
    const stat = await fs.stat(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch { return '-'; }
}

function installId(id) {
  if (Number.isSafeInteger(id) && id > 0) return String(id);
  return typeof id === 'string' && id.length <= 256 && !/[\x00-\x1f]/.test(id) ? id.trim() : '';
}

async function candidatesFor(workspace, preferences, selection) {
  const personalOnly = selection && selection.key === `personal:${selection.name}`;
  const installs = personalOnly ? [] : await installedSkillRecords(preferences, workspace);
  // All remote sources share one directory per name. If two installs claim
  // the same directory, neither can prove which entry point was installed.
  const records = new Map(), counts = new Map(), ids = new Set(), conflicts = new Set();
  for (const record of installs) {
    const name = record?.name;
    if (!validSkillName(name)) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
    if (record.status !== 'READY') continue;
    const sourceType = Object.hasOwn(sourceMap, record.skill_source_type) && sourceMap[record.skill_source_type];
    const sourceId = installId(record.id);
    if (!sourceType || !sourceId) { conflicts.add(name); continue; }
    const key = `${sourceType}:${sourceId}`;
    if (records.has(name) && records.get(name).key !== key) conflicts.add(name);
    if (ids.has(key) && records.get(name)?.key !== key) conflicts.add(key);
    ids.add(key);
    records.set(name, { name, key, sourceType, sourceId, order: record.order, folder: '.skills' });
  }
  const candidates = [...records.values()].filter(item => !conflicts.has(item.key) && !conflicts.has(item.name));
  if (selection && !personalOnly) return candidates;
  const personal = await fs.readdir(path.join(workspace, '.user_skills'), { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const entry of personal) {
    const name = entry.name;
    if (!entry.isDirectory() || !validSkillName(name)) continue;
    counts.set(name, (counts.get(name) || 0) + 1);
    candidates.push({ name, key: `personal:${name}`, sourceType: 'personal', sourceId: name, folder: '.user_skills' });
  }
  return candidates.map(item => ({ ...item, ambiguousName: counts.get(item.name) > 1 }));
}

// A selection always bypasses the display cache. The entry point stays on the
// connector and is never supplied by the panel or inferred from a slash command.
export async function discoverAccountSkills(userId, commands = [], root = doubaoDataRoot(), selection) {
  if (!/^\d+$/.test(userId)) throw Error('豆包账号标识无效。');
  const canonicalRoot = await fs.realpath(root).catch(() => null);
  if (!canonicalRoot) return [];
  const workspace = path.join(root, 'agent_mode', userId, 'workspace');
  const expected = path.join(canonicalRoot, 'agent_mode', userId, 'workspace');
  const preferences = path.join(root, 'sandbox_envs_dir', '.state', 'Preferences');
  const cacheKey = `${canonicalRoot}\0${userId}`;
  let version;
  if (!selection) {
    version = (await Promise.all([
      stamp(preferences),
      stamp(path.join(workspace, '.skills')),
      stamp(path.join(workspace, '.user_skills')),
    ])).join('|');
    const cached = skillCache.get(cacheKey);
    if (cached && cached.version === version && Date.now() - cached.at < CACHE_TTL_MS) return cached.skills;
  }

  const candidates = await candidatesFor(workspace, preferences, selection);
  const resolved = await Promise.all(candidates.map(async candidate => {
    const { name, key, sourceType, sourceId, folder, order, ambiguousName } = candidate;
    if (selection && (name !== selection.name || key !== selection.key)) return;
    const directory = path.join(expected, folder, name);
    const file = path.join(directory, 'SKILL.md');
    try {
      // Reject redirects even between folders within this same account.
      if (await fs.realpath(file) !== file) return;
      const stat = await fs.lstat(file);
      if (!stat.isFile() || !stat.size || stat.size > 2 * 1024 * 1024) return;
      const item = { name, key, sourceType, sourceId, available: true, verified: true };
      if (selection) {
        await fs.access(file, fs.constants.R_OK);
        return { ...item, file };
      }
      const text = await fs.readFile(file, 'utf8');
      const command = ambiguousName ? undefined : commands.find(c => c?.name === name);
      const visuals = await skillVisuals(directory, name, text, command);
      return { ...item, ...visuals, order, ambiguousName };
    } catch { return; }
  }));
  const skills = resolved.filter(Boolean);
  if (!selection) skillCache.set(cacheKey, { version, at: Date.now(), skills });
  return skills;
}

export async function resolveAccountSkill(userId, body, discoverSkills = discoverAccountSkills) {
  const { skill: name, expectedSkillKey: key, expectedSkillAccount } = body;
  const invalid = () => Error('所选技能已变化或已停用，请刷新后重新选择。');
  if (expectedSkillAccount !== skillAccountScope(userId) || !validSkillName(name) || !key) throw invalid();
  const matches = (await discoverSkills(userId, [], undefined, { name, key }))
    .filter(item => item.name === name && item.key === key && item.available && item.verified);
  if (matches.length !== 1 || !matches[0].file) throw invalid();
  return matches[0].file;
}

export function skillPrompt({ prompt, skillOffset = 0 }, file) {
  if (!file) return prompt;
  // ACP has no source-qualified slash token. Preserve the user text around the
  // explicit selection, and resolve relative resources from the selected entry.
  const token = `【所选技能入口为 ${JSON.stringify(file)}。先读取该文件，按其目录解析引用。读取失败请停止，不使用同名副本。】`;
  return prompt.slice(0, skillOffset) + token + prompt.slice(skillOffset);
}
