import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseTeamConfig } from '../src/doubao-team-config.js';

// Executable providers are installed by the local team installer, never by panel input.
export async function loadTeamProvider(root) {
  let config;
  try { config = JSON.parse(await fs.readFile(path.join(root, 'team-provider.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const team = parseTeamConfig(config.team);
  if (!team || !/^team-providers\/[a-f0-9]{64}\/provider\.mjs$/.test(config.provider || '')) {
    throw Error('本机团队配置无效，请重新运行团队安装器。');
  }
  const file = path.join(root, config.provider);
  if (await fs.realpath(file) !== path.join(await fs.realpath(root), config.provider)) {
    throw Error('本机团队配置不能指向链接目录。');
  }
  const provider = await import(pathToFileURL(file).href);
  if (typeof provider.release !== 'function' || typeof provider.download !== 'function') {
    throw Error('团队知识服务不支持当前安装协议。');
  }
  return { name: team.skillPackage, minimumSkillVersion: team.minimumSkillVersion,
    release: provider.release, download: provider.download };
}
