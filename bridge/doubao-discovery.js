import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { doubaoCommand } from './doubao-command.js';
import { skillVisuals } from './doubao-skill-visuals.js';

const exec = promisify(execFile);

export function doubaoDataRoot() {
  if (process.platform === 'darwin') return path.join(os.homedir(), 'Library', 'Application Support', 'doubao_cli');
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) return path.join(process.env.LOCALAPPDATA, 'doubao_cli');
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'doubao_cli');
}

export async function account(binary = 'doubao', verify = false, signal) {
  const command = doubaoCommand(binary, ['auth', 'status', ...(verify ? ['--verify'] : [])]);
  const { stdout } = await exec(command.file, command.args, { timeout: 30000, maxBuffer: 16384, signal });
  const userId = stdout.match(/(?:用户 ID|User ID)\s*[:：]\s*(\d+)/i)?.[1];
  if (!userId) throw Error('无法确认豆包当前登录身份，请运行 doubao auth status --verify。');
  return userId;
}

export async function nativeSessionForWorkspace(binary, cwd) {
  const command = doubaoCommand(binary, ['--list', '--limit', '30', '--json']);
  const { stdout } = await exec(command.file, command.args, { timeout: 30000, maxBuffer: 1024 * 1024 });
  const result = JSON.parse(stdout);
  const matches = (result.result?.sessions || []).filter(s => s.cwd && path.resolve(s.cwd) === path.resolve(cwd));
  if (matches.length !== 1 || !/^\d+$/.test(matches[0].session_id)) return null;
  return matches[0].session_id;
}

const accessDenied = error => error.code === 'EACCES' || error.code === 'EPERM';

async function installedSkillRecords(root, workspace) {
  const file = path.join(root, 'sandbox_envs_dir', '.state', 'Preferences');
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 8 * 1024 * 1024) return [];
    const { saman } = JSON.parse(await fs.readFile(file, 'utf8'));
    const records = saman?.user_agent_workspace?.remote_skill_install_info_v2?.[workspace]?.skills;
    return Array.isArray(records) ? records : [];
  } catch (error) {
    if (accessDenied(error)) throw error;
    return [];
  }
}

const validSkillName = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name);
const sourceMap = { SYSTEM: 'system', STORE: 'store', ENTERPRISE: 'enterprise' };
const recordSourceRank = { enterprise: 0, store: 1, system: 2 };
const CACHE_TTL_MS = 10_000;
const skillCache = new Map();

export function clearAccountSkillCache() {
  skillCache.clear();
}

function numericOrder(value, fallback = 9999) {
  return /^\d{1,6}$/.test(String(value ?? '')) ? Number(value) : fallback;
}

function recordOrder(value, fallback = 99999) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

async function statStamp(file, includeSize = false) {
  try {
    const stat = await fs.stat(file);
    return includeSize ? `${stat.mtimeMs}:${stat.size}` : String(stat.mtimeMs);
  } catch {
    return '-';
  }
}

export async function discoverAccountSkills(userId, commands = [], root = doubaoDataRoot()) {
  if (!/^\d+$/.test(userId)) throw Error('豆包账号标识无效。');
  const canonicalRoot = await fs.realpath(root).catch(() => null);
  if (!canonicalRoot) return [];
  const workspace = path.join(root, 'agent_mode', userId, 'workspace');
  const preferencesFile = path.join(root, 'sandbox_envs_dir', '.state', 'Preferences');
  const skillsDir = path.join(workspace, '.skills');
  const userSkillsDir = path.join(workspace, '.user_skills');
  const cacheKey = `${canonicalRoot}\0${userId}`;
  const stamp = (await Promise.all([
    statStamp(preferencesFile, true),
    statStamp(skillsDir),
    statStamp(userSkillsDir),
  ])).join('|');
  const cached = skillCache.get(cacheKey);
  if (cached && cached.stamp === stamp && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.skills;
  }

  const expectedWorkspace = path.join(canonicalRoot, 'agent_mode', userId, 'workspace');
  const [canonicalSkillsDir, canonicalUserSkillsDir] = await Promise.all([
    fs.realpath(skillsDir).catch(() => null),
    fs.realpath(userSkillsDir).catch(() => null),
  ]);
  const toPrefix = (actual, expected) => actual === expected ? actual + path.sep : null;
  const skillsPrefix = toPrefix(canonicalSkillsDir, path.join(expectedWorkspace, '.skills'));
  const userSkillsPrefix = toPrefix(canonicalUserSkillsDir, path.join(expectedWorkspace, '.user_skills'));

  const installs = await installedSkillRecords(root, workspace).catch(error => {
    if (accessDenied(error)) throw error;
    return [];
  });
  const nonReadyNames = new Set();
  const readyRecords = new Map();
  for (const record of installs) {
    const name = record?.name;
    if (!validSkillName(name)) continue;
    if (record.status !== 'READY') {
      nonReadyNames.add(name);
      continue;
    }
    const sourceType = sourceMap[record.skill_source_type];
    if (!sourceType) continue;
    const existing = readyRecords.get(name);
    if (existing && recordSourceRank[existing.sourceType] <= recordSourceRank[sourceType]) continue;
    readyRecords.set(name, {
      name,
      sourceType,
      sourceId: typeof record.id === 'string' && record.id.trim() ? record.id.trim() : name,
      order: recordOrder(record.order),
      directory: path.join(skillsDir, name),
      basePrefix: skillsPrefix,
    });
  }
  const candidates = [...readyRecords.values()];
  for (const entry of await fs.readdir(userSkillsDir, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !validSkillName(entry.name)) continue;
    if (nonReadyNames.has(entry.name)) continue;
    candidates.push({
      name: entry.name,
      sourceType: 'personal',
      sourceId: entry.name,
      order: 100000,
      directory: path.join(userSkillsDir, entry.name),
      basePrefix: userSkillsPrefix,
    });
  }
  const resolved = await Promise.all(candidates.map(async candidate => {
    try {
      const realDir = await fs.realpath(candidate.directory);
      if (!candidate.basePrefix || !realDir.startsWith(candidate.basePrefix)) return null;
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
      // Only ENTERPRISE skills marked vd_scope: plugin are promoted to team skills.
      const isTeam = candidate.sourceType === 'enterprise' && visuals.metadata?.vd_scope === 'plugin';
      const tierRank = isTeam ? 0 : candidate.sourceType === 'personal' ? 1 : 2;
      const scope = isTeam ? 'plugin' : 'other';
      return {
        tierRank,
        curated: isTeam && visuals.metadata?.vd_tier === 'curated',
        order: isTeam ? numericOrder(visuals.metadata?.vd_order) : candidate.order,
        item: {
          ...visuals,
          name: candidate.name,
          key: isTeam ? `plugin:${candidate.name}` : `${candidate.sourceType}:${candidate.sourceId}`,
          sourceType: isTeam ? 'plugin' : candidate.sourceType,
          sourceId: candidate.sourceId,
          scope,
          available: true,
          verified: true,
        },
      };
    } catch {
      return null;
    }
  }));

  // Deduplicate by name using strict priority: team (0) > personal (1) > other Doubao skills (2).
  const byName = new Map();
  for (const entry of resolved) {
    if (!entry) continue;
    const prev = byName.get(entry.item.name);
    if (!prev || entry.tierRank < prev.tierRank) {
      byName.set(entry.item.name, entry);
    }
  }
  const skills = [...byName.values()]
    .sort((a, b) =>
      a.tierRank - b.tierRank
      || Number(b.curated) - Number(a.curated)
      || a.order - b.order
      || a.item.displayName.localeCompare(b.item.displayName)
      || a.item.name.localeCompare(b.item.name))
    .map(entry => entry.item);

  skillCache.set(cacheKey, { stamp, at: Date.now(), skills });
  return skills;
}
