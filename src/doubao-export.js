import { EXPORT_FORMATS, MAX_EXPORT_BYTES } from '../bridge/doubao-operation-contract.js';

export function exportSettings(node, op) {
  const format = op.format ?? 'PNG';
  if (!Object.hasOwn(EXPORT_FORMATS, format)) throw Error('导出格式需要是 PNG、JPG、SVG 或 PDF。');
  const raster = format === 'PNG' || format === 'JPG';
  const settings = { format };
  if (op.scale !== undefined && op.constraint !== undefined) throw Error('导出倍率和指定尺寸不能同时设置。');
  if (!raster && (op.scale !== undefined || op.constraint !== undefined)) throw Error('SVG 和 PDF 不接受位图尺寸参数。');
  if (raster) {
    const constraint = op.constraint ?? { type: 'SCALE', value: op.scale ?? 1 };
    if (!constraint || !['SCALE', 'WIDTH', 'HEIGHT'].includes(constraint.type) ||
      typeof constraint.value !== 'number' || !Number.isFinite(constraint.value) || constraint.value <= 0 ||
      Object.keys(constraint).some(key => !['type', 'value'].includes(key))) throw Error('导出尺寸参数无效。');
    const bounds = node.absoluteRenderBounds;
    const width = Math.max(node.width, bounds?.width ?? 0), height = Math.max(node.height, bounds?.height ?? 0);
    const scale = constraint.type === 'SCALE' ? constraint.value : constraint.value / (constraint.type === 'WIDTH' ? width : height);
    const w = Math.ceil(width * scale), h = Math.ceil(height * scale);
    if (![width, height, w, h].every(n => Number.isFinite(n) && n > 0) || Math.max(w, h) > 16384 || w * h > 64 * 1024 * 1024) {
      throw Error('位图导出长边最多 16384 像素，总像素最多 64 MiPixels；请缩小尺寸或分开导出。');
    }
    settings.constraint = constraint;
  }
  for (const key of ['contentsOnly', 'useAbsoluteBounds', 'svgOutlineText', 'svgIdAttribute', 'svgSimplifyStroke']) {
    if (op[key] === undefined) continue;
    if (typeof op[key] !== 'boolean' || key.startsWith('svg') && format !== 'SVG') throw Error('导出选项无效：' + key);
    settings[key] = op[key];
  }
  if (op.colorProfile !== undefined) {
    if (!['DOCUMENT', 'SRGB', 'DISPLAY_P3_V4'].includes(op.colorProfile)) throw Error('导出色彩配置无效。');
    settings.colorProfile = op.colorProfile;
  }
  return settings;
}

export function exportFile(node, settings, bytes) {
  if (!bytes.length || bytes.length > MAX_EXPORT_BYTES) throw Error('单个导出文件需要在 64 MB 以内。');
  const [mimeType, extension] = EXPORT_FORMATS[settings.format];
  // Stable, portable filenames; the harness can rename or organize delivered files.
  return { nodeId: node.id, format: settings.format, name: 'Figma-' + node.id.replace(/[^\w-]/g, '-') + extension, mimeType, bytes };
}
