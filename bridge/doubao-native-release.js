import { createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { validateNativeCatalog } from '../src/doubao-team-config.js';
import { hasNewerRelease } from '../src/doubao-updates.js';

export const releaseIndex = 'vd/release.json';

export function previewDirectory(root, port) {
  if (port !== 4332) return;
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA : path.join(os.homedir(), 'Library', 'Application Support');
  if (base && path.resolve(root) === path.join(base, 'Vizzie Deskmate Dev', '4332', 'data')) {
    return path.join(root, 'skill-preview');
  }
}

async function readIndex(root, file) {
  const stat = await fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return;
  if (!stat.isFile() || stat.size > 64 * 1024 ||
      await fs.realpath(file) !== path.join(await fs.realpath(root), path.relative(root, file))) {
    throw Error('技能清单路径无效。');
  }
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

export async function localPreview(directory, name) {
  if (!directory) return;
  const preview = await readIndex(directory, path.join(directory, 'active.json'));
  if (preview === undefined) return;
  if (!/^local-[a-zA-Z0-9_-]{1,64}$/.test(preview?.snapshot)) throw Error('开发预览目录无效。');
  validateNativeCatalog(preview.catalog, name);
  return preview;
}

// Only the installer can supply the trust root. The signed document travels
// inside one enterprise skill because the CLI does not install plugin.json.
export async function nativeRelease(directory, baseline) {
  const updates = baseline.updates;
  if (!updates) return baseline;
  const document = await readIndex(directory, path.join(directory, updates.anchor, releaseIndex));
  if (document === undefined) return baseline;
  const { catalog, signature } = document;
  validateNativeCatalog(catalog, baseline.name);
  const key = createPublicKey({
    key: Buffer.from('302a300506032b6570032100' + updates.publicKey, 'hex'), format: 'der', type: 'spki',
  });
  if (!Object.hasOwn(catalog.skills, updates.anchor) || !hasNewerRelease(baseline.version, catalog.version) ||
      !/^[a-f0-9]{128}$/.test(signature) ||
      !verify(null, Buffer.from(JSON.stringify(catalog)), key, Buffer.from(signature, 'hex'))) {
    throw Error('团队技能发布信息校验失败。');
  }
  return catalog;
}
