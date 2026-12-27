const textField = value => typeof value === 'string' ? value.trim() : '';
const sourceLabels = { system: '系统', store: '商店', enterprise: '企业', personal: '个人' };
const rank = { curated: 0, community: 1, other: 2 };

function packagedImage(assets, path) {
  const url = assets?.[path];
  const mime = path.endsWith('.svg') ? 'svg+xml' : 'png';
  return typeof url === 'string' && url.startsWith(`data:image/${mime};base64,`) ? url : '';
}

export function featuredSkills(skills, favoriteKeys) {
  // The catalog already puts curated skills first.
  return skills.filter(s => !s.isSupport && (s.tier === 'curated' || favoriteKeys.has(s.key))).slice(0, 4);
}

export function panelSkills(records = []) {
  const result = [], names = new Map();
  for (const row of records) {
    const name = textField(row?.name), key = textField(row?.key);
    const sourceType = row?.sourceType;
    if (!name || !key || !Object.hasOwn(sourceLabels, sourceType)) continue;
    const meta = row.metadata || {};
    const tier = ['curated', 'community'].includes(meta.vd_tier) ? meta.vd_tier : 'other';
    const item = {
      name, key, sourceType, sourceLabel: sourceLabels[sourceType],
      isSupport: row.isSupport === true,
      ambiguousName: row.ambiguousName === true,
      icon: packagedImage(row.assets, 'vd/icon.svg') || packagedImage(row.assets, 'vd/icon.png'),
      artwork: packagedImage(row.assets, 'vd/artwork.png'),
      displayName: textField(meta.display_name) || textField(row.displayName) || name,
      description: textField(meta.display_description) || textField(row.description),
      tier, author: textField(meta.vd_author),
      order: /^\d{1,6}$/.test(meta.vd_order) ? Number(meta.vd_order) : 1_000_000,
      nativeOrder: /^\d+$/.test(row.order) ? Number(row.order) : Infinity,
    };
    const previous = names.get(name);
    if (previous) previous.ambiguousName = item.ambiguousName = true;
    names.set(name, item);
    // Keep same-name evidence even when only one entry is selectable.
    if (row.available === true && row.verified === true) result.push(item);
  }
  return result.sort((a, b) => rank[a.tier] - rank[b.tier] || a.order - b.order ||
    a.nativeOrder - b.nativeOrder || a.displayName.localeCompare(b.displayName) || a.key.localeCompare(b.key));
}
