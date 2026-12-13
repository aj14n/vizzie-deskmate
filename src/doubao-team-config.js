import { hasNewerRelease, isVersion } from './doubao-updates.js';

export const TEAM_CONFIG_SCRIPT_ID = 'vizzie-team-config';

export function parseTeamConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['skillPackage', 'installUrl', 'setupUrl', 'setupSha256', 'minimumSkillVersion'].includes(key))
      || !Object.hasOwn(value, 'skillPackage') || !Object.hasOwn(value, 'installUrl')) return null;

  const { skillPackage, installUrl } = value;
  if (typeof skillPackage !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skillPackage)
      || typeof installUrl !== 'string' || !/^https:\/\//i.test(installUrl)
      || /[\u0000-\u0020\u007f\\]/.test(installUrl)) return null;
  try {
    const url = new URL(installUrl);
    if (url.username || url.password) return null;
    const result = { skillPackage, installUrl: url.href };
    if (Object.hasOwn(value, 'setupUrl')) {
      if (typeof value.setupUrl !== 'string' || !/^https:\/\//i.test(value.setupUrl)
        || /[\u0000-\u0020\u007f\\]/.test(value.setupUrl)) return null;
      const setup = new URL(value.setupUrl);
      if (setup.username || setup.password) return null;
      result.setupUrl = setup.href;
    }
    if (Object.hasOwn(value, 'setupSha256')) {
      if (!result.setupUrl || typeof value.setupSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.setupSha256)) return null;
      result.setupSha256 = value.setupSha256;
    }
    if (Object.hasOwn(value, 'minimumSkillVersion')) {
      if (!isVersion(value.minimumSkillVersion)) return null;
      result.minimumSkillVersion = value.minimumSkillVersion;
    }
    return result;
  } catch {
    return null;
  }
}

export function readTeamConfig(document) {
  const script = document.getElementById(TEAM_CONFIG_SCRIPT_ID);
  if (script?.tagName !== 'SCRIPT' || script.type !== 'application/json') return null;
  try {
    return parseTeamConfig(JSON.parse(script.textContent));
  } catch {
    return null;
  }
}

export function stricterMinimum(first, second) {
  return first === undefined || hasNewerRelease(first, second) ? second : first;
}

export function applySkillMinimum(team, minimum) {
  if (minimum === undefined || !['ready', 'partial', 'outdated'].includes(team?.status)) return team;
  minimum = stricterMinimum(minimum, team.minimumSkillVersion);
  const version = team.packages?.length === 1 ? team.packages[0].version : undefined;
  if (isVersion(version) && !hasNewerRelease(version, minimum)) return team;
  return { ...team, status: 'outdated', minimumSkillVersion: minimum,
    message: `请将团队技能包更新到 ${minimum} 或更高版本，再点「刷新」。` };
}

export function validateNativeCatalog(catalog, name) {
  if (catalog?.name !== name || !isVersion(catalog.version)
      || (catalog.minimumSkillVersion !== undefined && !isVersion(catalog.minimumSkillVersion))
      || !catalog.skills || typeof catalog.skills !== 'object' || Array.isArray(catalog.skills)
      || !Object.keys(catalog.skills).length || Object.keys(catalog.skills).length > 128
      || Object.entries(catalog.skills).some(([key, value]) => !/^[a-z0-9-]{1,128}$/.test(key)
        || typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value))) throw Error('团队技能校验清单无效。');
}
