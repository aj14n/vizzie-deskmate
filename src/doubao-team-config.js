export const TEAM_CONFIG_SCRIPT_ID = 'vizzie-team-config';

export function parseTeamConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).length !== 2 || !Object.hasOwn(value, 'skillPackage') || !Object.hasOwn(value, 'installUrl')) return null;

  const { skillPackage, installUrl } = value;
  if (typeof skillPackage !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(skillPackage)
      || typeof installUrl !== 'string' || !/^https:\/\//i.test(installUrl)
      || /[\u0000-\u0020\u007f\\]/.test(installUrl)) return null;
  try {
    const url = new URL(installUrl);
    if (url.username || url.password) return null;
    return { skillPackage, installUrl: url.href };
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
