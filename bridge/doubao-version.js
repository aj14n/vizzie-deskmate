export const VERSION = '0.2.29';
export const releasesPage = 'https://github.com/aj14n/vizzie-deskmate/releases';
export const stableFeed =
  'https://raw.githubusercontent.com/aj14n/vizzie-deskmate/connector-stable/vizzie-stable.json';

// Unknown versions cannot establish an incompatibility or authorize a downgrade.
export const isVersion = (value) =>
  typeof value === 'string' && /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/.test(value);

export function hasNewerRelease(installed, released) {
  if (!isVersion(installed) || !isVersion(released)) return false;
  const current = installed.split('.').map(Number);
  const next = released.split('.').map(Number);
  const index = current.findIndex((part, i) => part !== next[i]);
  return index !== -1 && next[index] > current[index];
}
