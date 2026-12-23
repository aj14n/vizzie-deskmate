import { isVersion } from './doubao-updates.js';

export const TEAM_CONFIG_SCRIPT_ID = 'vizzie-team-config';

export function parseTeamConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).some(key => !['skillPackage', 'installUrl', 'setupUrl', 'setupSha256', 'minimumSkillVersion', 'enterpriseOnly'].includes(key))
      || !Object.hasOwn(value, 'skillPackage')) return null;

  const { skillPackage, installUrl, enterpriseOnly } = value;
  if (typeof skillPackage !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skillPackage)) return null;
  if (Object.hasOwn(value, 'enterpriseOnly') && enterpriseOnly !== true) return null;
  try {
    const result = { skillPackage };
    if (enterpriseOnly) {
      if (Object.hasOwn(value, 'installUrl')) return null;
      result.enterpriseOnly = true;
    } else {
      if (typeof installUrl !== 'string' || !/^https:\/\//i.test(installUrl)
          || /[\u0000-\u0020\u007f\\]/.test(installUrl)) return null;
      const url = new URL(installUrl);
      if (url.username || url.password) return null;
      result.installUrl = url.href;
    }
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
