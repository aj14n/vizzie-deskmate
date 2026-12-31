// Static V7 paths. Never interpolate catalog text into SVG markup.
function outline(content, weight = 1.4, size) {
  const dimensions = size ? ` width="${size}" height="${size}"` : '';
  return `<svg${dimensions} viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="${weight}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${content}</svg>`;
}

const heart = '<path d="M8 13.6S2.3 10.4 2.3 6.3A3 3 0 0 1 8 4.9a3 3 0 0 1 5.7 1.4C13.7 10.4 8 13.6 8 13.6Z"/>';
const tick = '<path d="M14.0342 4.57812L7.12305 11.5781L6.58984 12.1182L6.05566 11.5781L1.96582 7.43555L2.5 6.9082L3.03418 6.38184L6.58984 9.9834L12.9658 3.52344L14.0342 4.57812Z"/>';
const chevron = '<path d="M14.53 5.58 8 12.11 1.47 5.58l1.06-1.06L8 9.99l5.47-5.47 1.06 1.06Z"/>';

const icons = {
  'inspect': outline('<circle cx="6.7" cy="6.7" r="4.8"/><path d="m10.2 10.2 4 4M5 7.8V6.6m3 1.2V5.2"/>', 1.35),
  'buttons': outline('<rect x="1.5" y="2" width="13" height="5" rx="2"/><path d="M6.5 4.5h3M2 11.5h2m1 2h2m-4-4h2M9 9l5 2.5-2.1.6-.7 2.2z"/>', 1.3),
  'skill': `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"><path d="M8 1.75 13.5 4.9v6.2L8 14.25 2.5 11.1V4.9L8 1.75Z"/><path d="M2.6 5 8 8.1 13.4 5M8 8.1v6.05"/></svg>`,
  'mark': `<svg class="vd-mark" viewBox="0 0 32 32" aria-hidden="true"><rect class="mk-bg" width="32" height="32" rx="9"/><rect class="mk-frame" x="7.5" y="9" width="17" height="14" rx="1.5"/><g class="mk-eyes"><rect class="mk-eye" x="12" y="13.6" width="2.4" height="4.4" rx="1.2"/><rect class="mk-eye" x="17.6" y="13.6" width="2.4" height="4.4" rx="1.2"/></g><g class="mk-handles"><rect x="5.9" y="7.4" width="3.2" height="3.2" rx=".6"/><rect x="22.9" y="7.4" width="3.2" height="3.2" rx=".6"/><rect x="5.9" y="21.4" width="3.2" height="3.2" rx=".6"/><rect x="22.9" y="21.4" width="3.2" height="3.2" rx=".6"/></g></svg>`,
  'heart': `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true">${heart}</svg>`,
  'heart-fill': `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${heart}</svg>`,
  'chev-right': `<svg class="vd-chevron" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5 10.5 8 6 12.5"/></svg>`,
  'shield': outline('<path d="M8 1.8 13 3.6v4.1c0 3-2.1 5.4-5 6.5-2.9-1.1-5-3.5-5-6.5V3.6L8 1.8Z"/><path d="M5.8 8.1 7.3 9.6l3-3.2"/>', 1.4, 15),
  'question': outline('<path d="M2.5 3.5h11v7.5H8l-3 2.5V11H2.5z"/><path d="M6.6 6.1a1.45 1.45 0 1 1 2 1.35c-.4.18-.6.5-.6.9"/><path d="M8 9.7h.01"/>', 1.4, 15),
  'close': `<svg class="vd-close-icon" aria-hidden="true"><use href="#icon-close"/></svg>`,
  'refresh': outline('<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9"/><path d="M13.6 2.6v3h-3"/>', 1.5),
  'place-canvas': outline('<rect x="2" y="2.5" width="9.5" height="9.5" rx="1.8"/><path d="M10.5 13.5h3.5V10M8.5 8.5l5.2 5.2"/>', 1.4, 12),
  'layer': `<svg class="vd-layer-icon" aria-hidden="true"><use href="#icon-layer"/></svg>`,
  'layers': `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M8 1 15 5 8 9 1 5l7-4zm0 1.7L4 5l4 2.3L12 5 8 2.7zM1 8l1.5-.9L8 10.3l5.5-3.2L15 8l-7 4-7-4zm0 3 1.5-.9L8 13.3l5.5-3.2 1.5.9-7 4-7-4z"/></svg>`,
  'download': `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M14 14.25H2V12.75H14V14.25ZM8.75 9.74023L13.4697 5.02051L14.5303 6.08105L8 12.6113L1.46973 6.08105L2.53027 5.02051L7.25 9.74023V1.5H8.75V9.74023Z"/></svg>`,
  'copy': outline('<rect x="5.5" y="5.5" width="8" height="8" rx="1.6"/><path d="M10.5 5.5V3.9A1.4 1.4 0 0 0 9.1 2.5H3.9A1.4 1.4 0 0 0 2.5 3.9v5.2a1.4 1.4 0 0 0 1.4 1.4h1.6"/>', 1.35, 13),
  'tick': `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${tick}</svg>`,
  'pencil': outline('<path d="M11.4 2.6a1.4 1.4 0 0 1 2 2L5.5 12.5 2.5 13.5l1-3 7.9-7.9Z"/>', 1.4, 12),
  'run-check': `<svg class="vd-run-check" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${tick}</svg>`,
  'run-chev-9': `<svg width="9" height="9" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M14.5303 5.58105L8 12.1113L1.46973 5.58105L2.53027 4.52051L8 9.99023L13.4697 4.52051L14.5303 5.58105Z"/></svg>`,
  'effort-tick': `<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${tick}</svg>`,
  'topo-figma': `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="14" height="14" rx="3.5"/><path d="M7.2 7.5h5.6v5H7.2z"/><circle cx="7.2" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="12.8" cy="12.5" r="1" fill="currentColor" stroke="none"/></svg>`,
  'topo-hub': `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="4" width="14" height="7" rx="2"/><rect x="5" y="13" width="14" height="7" rx="2"/><circle cx="8.5" cy="7.5" r="1" fill="currentColor" stroke="none"/><circle cx="8.5" cy="16.5" r="1" fill="currentColor" stroke="none"/><path d="M12.5 7.5h3M12.5 16.5h3"/></svg>`,
  'topo-codex': `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.55" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><rect x="2.6" y="3.6" width="14.8" height="12.8" rx="3.5"/><path d="m6.2 7.4 2.6 2.6-2.6 2.6M10.8 12.6h2.9"/></svg>`,
  'topo-doubao': `<svg width="20" height="20" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 2.75c1.1 4.1 2.9 5.9 7.25 7.25-4.35 1.35-6.15 3.15-7.25 7.25-1.1-4.1-2.9-5.9-7.25-7.25 4.35-1.35 6.15-3.15 7.25-7.25z"/></svg>`,
  'mod-bridge': outline('<rect x="2.5" y="2.5" width="11" height="4.5" rx="1.3"/><rect x="2.5" y="9" width="11" height="4.5" rx="1.3"/><circle cx="5" cy="4.75" r=".7" fill="currentColor" stroke="none"/><circle cx="5" cy="11.25" r=".7" fill="currentColor" stroke="none"/>', 1.4, 15),
  'mod-shield': outline('<path d="M8 2.2 13 4.3v3.5c0 3.1-2.1 5.3-5 6-2.9-.7-5-2.9-5-6V4.3L8 2.2z"/><path d="m5.8 8.1 1.5 1.5 3-3.1"/>', 1.4, 15),
  'restore': outline('<path d="M8.5 2.5h5v5M13 3 9 7M7.5 13.5h-5v-5M3 13l4-4"/>', 1.5, 13),
  'history': outline('<rect x="1.75" y="2.5" width="12.5" height="11" rx="2.4"/><line x1="6" y1="2.75" x2="6" y2="13.25"/><path d="M3.4 5.4h1M3.4 7.4h1"/>', 1.35),
  'new': outline('<path d="M13.25 8.6v3.4a1.5 1.5 0 0 1-1.5 1.5h-7.5a1.5 1.5 0 0 1-1.5-1.5V4.25a1.5 1.5 0 0 1 1.5-1.5H7.6"/><path d="M11.7 2.35a1.25 1.25 0 0 1 1.95 1.95L8.7 9.25l-2.2.45.45-2.2 4.75-5.15Z"/>', 1.35),
  'settings': outline('<circle cx="8" cy="8" r="2.25"/><path d="M13.1 9.6a1.1 1.1 0 0 0 .22 1.21l.04.04a1.33 1.33 0 1 1-1.88 1.88l-.04-.04a1.1 1.1 0 0 0-1.21-.22 1.1 1.1 0 0 0-.67 1.01v.12a1.33 1.33 0 1 1-2.66 0v-.06a1.1 1.1 0 0 0-.72-1.01 1.1 1.1 0 0 0-1.21.22l-.04.04a1.33 1.33 0 1 1-1.88-1.88l.04-.04a1.1 1.1 0 0 0 .22-1.21 1.1 1.1 0 0 0-1.01-.67h-.12a1.33 1.33 0 1 1 0-2.66h.06a1.1 1.1 0 0 0 1.01-.72 1.1 1.1 0 0 0-.22-1.21l-.04-.04a1.33 1.33 0 1 1 1.88-1.88l.04.04a1.1 1.1 0 0 0 1.21.22h.05a1.1 1.1 0 0 0 .67-1.01v-.12a1.33 1.33 0 1 1 2.66 0v.06a1.1 1.1 0 0 0 .67 1.01 1.1 1.1 0 0 0 1.21-.22l.04-.04a1.33 1.33 0 1 1 1.88 1.88l-.04.04a1.1 1.1 0 0 0-.22 1.21v.05a1.1 1.1 0 0 0 1.01.67h.12a1.33 1.33 0 1 1 0 2.66h-.06a1.1 1.1 0 0 0-1.01.67z"/>', 1.3),
  'minimize': `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M3.5 8h9"/></svg>`,
  'page': `<svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" aria-hidden="true"><path d="M4 2.5h5l3 3v8H4z"/><path d="M9 2.5v3h3"/></svg>`,
  'attach': outline('<path d="M13.2 7.4 7.4 13.2a3.3 3.3 0 0 1-4.7-4.7l6.2-6.2a2.2 2.2 0 0 1 3.1 3.1L5.8 11.6a1.1 1.1 0 0 1-1.55-1.55l5.4-5.4"/>', 1.4, 16),
  'send': outline('<path d="M8 13V3.2M3.6 7.4 8 3l4.4 4.4"/>', 1.8, 15),
  'stop': `<svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor" aria-hidden="true"><rect width="10" height="10" rx="2.2"/></svg>`,
  'expand': `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9.2 6.8M2.5 13.5l4.3-4.3"/></svg>`,
  'plus': `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>`,
  'pill-chev': `<svg class="vd-pill-chev" width="9" height="9" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${chevron}</svg>`,
  'model-chev': `<svg class="vd-model-chev" width="9" height="9" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">${chevron}</svg>`,
};

export function icon(name, size) {
  const svg = icons[name] || '';
  if (!size) return svg;
  return svg.replace(/ (?:width|height)="[^"]*"/g, (value, offset) =>
    offset < svg.indexOf('>') ? '' : value).replace('<svg ', `<svg width="${size}" height="${size}" `);
}

export const mark = size => icon('mark', size);
