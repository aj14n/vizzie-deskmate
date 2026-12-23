import { skillSeed } from './v7-motion.js';

const textField = value => typeof value === 'string' ? value.trim() : '';
export const skillSourceLabels = {
  system: '系统',
  store: '商店',
  enterprise: '企业',
  personal: '个人',
};

function packagedImage(assets, path, artwork = false) {
  if (typeof path !== 'string' || !/^[\w.-]+(?:\/[\w.-]+)*$/.test(path)
      || path.split('/').some(part => part === '.' || part === '..')) return '';
  const url = assets?.[path];
  if (typeof url !== 'string') return '';
  if (url.startsWith('data:image/png;base64,')) return url;
  return !artwork && url.startsWith('data:image/svg+xml;base64,') ? url : '';
}

export function skillKey(item) {
  if (typeof item?.key === 'string' && item.key.trim()) return item.key.trim();
  const name = textField(item?.name);
  if (!name) return '';
  const scope = item?.scope === 'plugin' ? 'plugin' : (textField(item?.sourceType) || 'other');
  return `${scope}:${name}`;
}

export function favoriteKey(item, accountScope = '') {
  const key = skillKey(item);
  if (!key) return '';
  return accountScope ? `account:${accountScope}:${key}` : key;
}

export function isSkillFavorited(item, favorites = [], accountScope = '') {
  if (!Array.isArray(favorites) || !favorites.length) return false;
  const scoped = favoriteKey(item, accountScope);
  if (scoped && favorites.includes(scoped)) return true;
  // Legacy bare-name favorites only match team skills so personal skills cannot hijack them.
  return item?.scope === 'plugin' && favorites.includes(item.name);
}

export function toggleSkillFavorite(item, favorites = [], accountScope = '') {
  const list = Array.isArray(favorites) ? favorites : [];
  const scoped = favoriteKey(item, accountScope);
  if (!scoped) return [...list];
  if (isSkillFavorited(item, list, accountScope)) {
    const remove = new Set([scoped]);
    if (item?.scope === 'plugin') {
      remove.add(item.name);
      remove.add(`plugin:${item.name}`);
      if (accountScope) remove.add(`account:${accountScope}:plugin:${item.name}`);
    }
    return list.filter(entry => !remove.has(entry));
  }
  return [...list, scoped];
}

export function featuredSkills(skills, favorites = [], accountScope = '') {
  const visible = skills.filter(s => s.ready && !s.isSupport && s.visibility !== 'hidden');
  const team = visible.filter(s => s.scope === 'plugin')
    .sort((a, b) => Number(b.visibility === 'featured') - Number(a.visibility === 'featured') || a.order - b.order);
  if (team.length) return team.slice(0, 4);
  if (!Array.isArray(favorites) || !favorites.length) return [];
  return visible.filter(s => isSkillFavorited(s, favorites, accountScope)).slice(0, 4);
}

export function panelSkills(records = []) {
  const result = new Map();
  for (const row of records) {
    const name = textField(row?.name);
    if (!name || result.has(name)) continue;
    const meta = row.metadata || {};
    const tier = meta.vd_tier || row.tier;
    const team = row.scope === 'plugin' || (!row.scope && (meta.vd_scope === 'plugin' || ['curated', 'community'].includes(tier)));
    const scope = team ? 'plugin' : 'other';
    const sourceType = team ? 'plugin' : (skillSourceLabels[row.sourceType] ? row.sourceType : '');
    const sourceId = textField(row.sourceId) || name;
    const order = meta.vd_order ?? row.order;
    const visibility = meta.vd_visibility || row.visibility;
    const item = {
      name, seed: skillSeed(name), isSupport: row.isSupport === true,
      icon: packagedImage(row.assets, meta.vd_icon),
      artwork: packagedImage(row.assets, meta.vd_artwork, true),
      displayName: textField(meta.display_name) || textField(row.displayName) || name,
      description: textField(meta.display_description) || textField(row.description),
      scope,
      sourceType,
      sourceId,
      sourceLabel: team ? '' : (skillSourceLabels[sourceType] || ''),
      tier: team && tier === 'curated' ? 'curated' : 'community',
      visibility: ['featured', 'hidden'].includes(visibility) ? visibility : 'normal',
      author: textField(meta.vd_author || row.author),
      order: /^\d{1,6}$/.test(order) ? Number(order) : 9999,
      available: row.available === true, verified: row.verified === true,
      ...(typeof row.ready === 'boolean' ? { ready: row.ready } : {}),
      packageHash: row.packageHash, reason: row.reason,
    };
    item.key = skillKey({ ...item, key: row.key });
    result.set(name, item);
  }
  return [...result.values()];
}
