import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import svelte from 'rollup-plugin-svelte';
import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import image from '@rollup/plugin-image';
import terser from '@rollup/plugin-terser';
import typescript from '@rollup/plugin-typescript';
import postcss from 'rollup-plugin-postcss';
import cssnano from 'cssnano';
import autoprefixer from 'autoprefixer';
import htmlBundle from 'rollup-plugin-html-bundle';
import { migrationPlugin } from './scripts/migration/resources.mjs';
import { resolvePluginId, resolvePrivatePluginApi } from './src/doubao-plugin-config.js';
import { releaseFeed } from './src/doubao-updates.js';

const outputDir = 'public-doubao';
const pluginId = resolvePluginId();
const enablePrivatePluginApi = resolvePrivatePluginApi();
const pluginConfigModule = path.resolve('src/doubao-plugin-config.js');
const pluginConfigPlugin = () => ({
  name: 'vizzie-plugin-config',
  load(id) {
    if (path.resolve(id) === pluginConfigModule) {
      return `export const PLUGIN_ID = ${JSON.stringify(pluginId)};\n`;
    }
    return null;
  },
});
const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'));
manifest.id = pluginId;
if (enablePrivatePluginApi) manifest.enablePrivatePluginApi = true;
else delete manifest.enablePrivatePluginApi;
const feedOrigin = new URL(releaseFeed).origin;
if (!manifest.networkAccess.allowedDomains.includes(feedOrigin)) manifest.networkAccess.allowedDomains.push(feedOrigin);
manifest.networkAccess.reasoning += ' Check the official connector release on GitHub.';
mkdirSync(outputDir, { recursive: true });
writeFileSync(outputDir + '/manifest.json', JSON.stringify(manifest, null, 2) + '\n');

export default [
  {
    input: 'src/doubao-main.js',
    output: {
      format: 'iife',
      name: 'ui',
      file: outputDir + '/build/bundle.js',
      // Figma distributes the inlined panel by itself. Keep its notices readable there.
      banner: () => '/*!\n' + readFileSync('THIRD_PARTY_NOTICES.md', 'utf8') + '*/',
    },
    plugins: [
      pluginConfigPlugin(),
      migrationPlugin(),
      image(),
      svelte({ compilerOptions: { dev: false } }),
      resolve({
        browser: true,
        dedupe: (id) => id === 'svelte' || id.startsWith('svelte/'),
        extensions: ['.svelte', '.mjs', '.js', '.ts', '.json', '.node'],
      }),
      commonjs(),
      typescript({ tsconfig: './tsconfig.json', declaration: false }),
      postcss({ extensions: ['.css'], plugins: [autoprefixer(), cssnano({ preset: ['default', { colormin: false, svgo: false }] })] }),
      htmlBundle({ template: 'src/template.html', target: outputDir + '/index.html', inline: true }),
      terser(),
    ],
  },
  {
    input: 'src/doubao-code.ts',
    output: {
      file: outputDir + '/code.js',
      format: 'cjs',
      name: 'code',
    },
    plugins: [
      typescript({ tsconfig: './tsconfig.json', sourceMap: false, declaration: false }),
      commonjs(),
      terser(),
    ],
  },
];
