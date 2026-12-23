import fs from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import sax from 'sax';
import { imageType, readBoundedAsset, readFlags } from './doubao-assets.js';

const fields = [
  'display_name', 'display_description', 'vd_scope', 'vd_tier', 'vd_visibility',
  'vd_order', 'vd_author', 'vd_icon', 'vd_artwork',
];
const textField = value => typeof value === 'string' ? value.trim() : '';

function frontmatter(text) {
  const header = text?.slice(0, 65536).match(/^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)?.[1];
  if (!header) return {};
  try {
    // Preserve the exact digits of vd_order and keep aliases out of display data.
    return YAML.parse(header, { schema: 'failsafe', maxAliasCount: 0 }) || {};
  } catch { return {}; }
}

// Only static SVG geometry and local gradient references are needed for list icons.
const elements = new Set(['svg', 'g', 'title', 'desc', 'path', 'circle', 'ellipse', 'rect', 'line', 'polygon',
  'polyline', 'defs', 'linearGradient', 'radialGradient', 'stop']);
const attributes = new Set([
  'xmlns', 'viewBox', 'id', 'width', 'height', 'x', 'y', 'x1', 'x2', 'y1', 'y2', 'rx', 'ry', 'cx', 'cy',
  'r', 'd', 'points', 'opacity', 'fill', 'fill-rule', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-opacity',
  'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'transform', 'shape-rendering', 'preserveAspectRatio',
  'gradientUnits', 'gradientTransform', 'offset', 'stop-color', 'stop-opacity',
]);

function validSvg(bytes) {
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const parser = sax.parser(true, { strictEntities: true });
  let count = 0;
  const reject = () => { throw Error('Unsupported SVG'); };
  parser.onerror = parser.ondoctype = parser.onsgmldeclaration = reject;
  parser.onprocessinginstruction = instruction => {
    if (instruction.name !== 'xml' || count || /encoding\s*=\s*["'](?!utf-8["'])/i.test(instruction.body)) reject();
  };
  parser.onopentag = ({ name, attributes: attrs }) => {
    if (!elements.has(name) || ++count > 1024 || (count === 1) !== (name === 'svg')) reject();
    for (const [key, value] of Object.entries(attrs)) {
      if (!attributes.has(key) || /[\\]|\/\*/.test(value)) reject();
      if (key === 'xmlns' && value !== 'http://www.w3.org/2000/svg') reject();
      if (/url\s*\(/i.test(value) && !/^url\(#[\w.-]+\)$/.test(value)) reject();
      if (count === 1 && (key === 'width' || key === 'height')
          && (!/^\d+(?:\.\d+)?(?:px|%)?$/.test(value) || parseFloat(value) > 512)) reject();
    }
  };
  parser.write(xml).close();
  return count > 0;
}

function validPng(bytes, maxEdge) {
  if (imageType(bytes) !== 'image/png' || bytes.length < 57
      || bytes.readUInt32BE(8) !== 13 || bytes.toString('ascii', 12, 16) !== 'IHDR') return false;
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  if (!width || !height || width > maxEdge || height > maxEdge) return false;
  let data = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8);
    offset += 12 + length;
    if (type === 'acTL' || type === 'IHDR') return false;
    if (type === 'IDAT' && length) data = true;
    if (type === 'IEND') return data && length === 0 && offset === bytes.length;
  }
  return false;
}

async function packagedImage(directory, relative, artwork) {
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(relative) || relative.split('/').some(p => p === '.' || p === '..')) return;
  const ext = path.extname(relative).toLowerCase();
  if (ext !== '.png' && (artwork || ext !== '.svg')) return;
  const file = path.join(directory, relative);
  if (await fs.realpath(file) !== path.join(await fs.realpath(directory), relative)) return;
  const handle = await fs.open(file, readFlags);
  try {
    const bytes = await readBoundedAsset(handle, await handle.stat(), (artwork ? 512 : 64) * 1024);
    if (!bytes || !(ext === '.svg' ? validSvg(bytes) : validPng(bytes, artwork ? 2048 : 512))) return;
    return 'data:image/' + (ext === '.svg' ? 'svg+xml' : 'png') + ';base64,' + bytes.toString('base64');
  } finally { await handle.close(); }
}

export async function skillVisuals(directory, name, text, command, scope = 'plugin') {
  const header = frontmatter(text);
  const metadata = {};
  for (const field of fields) {
    const value = textField(header.metadata?.[field]);
    if (value) metadata[field] = value;
  }
  const assets = {};
  for (const field of ['vd_icon', 'vd_artwork']) {
    const relative = metadata[field];
    if (!relative) continue;
    const image = await packagedImage(directory, relative, field === 'vd_artwork').catch(() => undefined);
    if (image) assets[relative] = image;
    else delete metadata[field];
  }
  return {
    ...(Object.entries(header.metadata || {}).some(([k,v])=>k.endsWith('_role') && v==='support') ? {isSupport:true} : {}),
    scope, displayName: metadata.display_name || name,
    description: textField(header.description) || textField(command?.description), metadata, assets,
  };
}
