const legacyName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

// Ver.14 stored only a name. Keep the last chat as migration evidence until
// the authenticated connector can prove ownership, never as a navigation target.
export function bindLegacyFavorites(names, chatId) {
  if (!Array.isArray(names)) return [];
  if (!chatId || !/^[\w-]{1,128}$/.test(chatId)) return names;
  if (!names.some(name => typeof name === 'string' && legacyName.test(name))) return names;
  return names.map(name => typeof name === 'string' && legacyName.test(name) ? `legacy:${chatId}:${name}` : name);
}

function favoriteKey(item, accountScope) {
  return accountScope && item?.key ? `account:${accountScope}:${item.key}` : '';
}

export function migrateSkillFavorites(favorites, skills, accountScope, previousAccountScope, ownedChats) {
  if (!accountScope || !skills.length || !favorites.length) return favorites;
  const oldPrefix = previousAccountScope && `account:${previousAccountScope}:`;
  const next = new Set();
  for (const entry of favorites) {
    if (typeof entry !== 'string') continue;
    const legacy = /^legacy:([\w-]+):([^:]+)$/.exec(entry);
    let item;
    if (legacy && ownedChats.some(chat => chat.id === legacy[1]) ||
        oldPrefix && entry.startsWith(oldPrefix + 'plugin:')) {
      const name = legacy?.[2] || entry.slice(oldPrefix.length + 'plugin:'.length);
      const matches = skills.filter(skill => skill.name === name);
      // A partial sync can omit this entry. A known collision, however, must
      // never become eligible just because one copy is later removed.
      if (matches.length > 1 || matches[0]?.ambiguousName) continue;
      if (matches[0]?.sourceType === 'enterprise') item = matches[0];
    } else if (oldPrefix && entry.startsWith(oldPrefix)) {
      const key = entry.slice(oldPrefix.length);
      item = skills.find(skill => skill.key === key);
    }
    next.add(item ? favoriteKey(item, accountScope) : entry);
  }
  return next.size === favorites.length && favorites.every(entry => next.has(entry)) ? favorites : [...next];
}

export function accountFavorites(favorites, accountScope) {
  if (!accountScope) return new Set();
  const prefix = `account:${accountScope}:`;
  return new Set(favorites.filter(entry => typeof entry === 'string' && entry.startsWith(prefix))
    .map(entry => entry.slice(prefix.length)));
}

export function toggleSkillFavorite(item, favorites = [], accountScope) {
  const key = favoriteKey(item, accountScope);
  if (!key) return favorites;
  return favorites.includes(key) ? favorites.filter(entry => entry !== key) : [...favorites, key];
}
