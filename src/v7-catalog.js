import { skillSeed } from './v7-motion.js';

const textField = value => typeof value === 'string' ? value.trim() : '';

function packagedImage(assets, path, artwork = false) {
  if (typeof path !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path)
      || path.split('/').some(part => part === '.' || part === '..')) return '';
  const url = assets?.[path];
  if (typeof url !== 'string') return '';
  if (url.startsWith('data:image/png;base64,')) return url;
  return !artwork && url.startsWith('data:image/svg+xml;base64,') ? url : '';
}

export function featuredSkills(skills) {
  return skills.filter(s => s.ready && !s.isSupport && s.scope === 'plugin' && s.visibility !== 'hidden')
    .sort((a, b) => Number(b.visibility === 'featured') - Number(a.visibility === 'featured') || a.order - b.order)
    .slice(0, 4);
}

export function panelSkills(records = []) {
  const result = new Map();
  for (const row of records) {
    const name = textField(row?.name);
    if (!name || result.has(name)) continue;
    const meta = row.metadata || {};
    const tier = meta.vd_tier || row.tier;
    const team = (meta.vd_scope || row.scope) === 'plugin' || ['curated', 'community'].includes(tier);
    const order = meta.vd_order ?? row.order;
    const visibility = meta.vd_visibility || row.visibility;
    result.set(name, {
      name, seed: skillSeed(name), isSupport: row.isSupport === true,
      icon: packagedImage(row.assets, meta.vd_icon),
      artwork: packagedImage(row.assets, meta.vd_artwork, true),
      displayName: textField(meta.display_name) || textField(row.displayName) || name,
      description: textField(meta.display_description) || textField(row.description),
      scope: team ? 'plugin' : 'other',
      tier: team && tier === 'curated' ? 'curated' : 'community',
      visibility: ['featured', 'hidden'].includes(visibility) ? visibility : 'normal',
      author: textField(meta.vd_author || row.author),
      order: /^\d{1,6}$/.test(order) ? Number(order) : 9999,
      available: row.available === true, verified: row.verified === true,
      packageHash: row.packageHash, reason: row.reason,
    });
  }
  return [...result.values()];
}
