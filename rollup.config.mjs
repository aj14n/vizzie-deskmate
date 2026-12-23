import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import svelte from 'rollup-plugin-svelte';
import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import terser from '@rollup/plugin-terser';
import typescript from '@rollup/plugin-typescript';
import postcss from 'rollup-plugin-postcss';
import cssnano from 'cssnano';
import autoprefixer from 'autoprefixer';
import htmlBundle from 'rollup-plugin-html-bundle';
import { VERSION } from './bridge/doubao-version.js';
import { releasesPage } from './src/doubao-updates.js';
import { migrationPlugin } from './scripts/migration/resources.mjs';
import { CONNECTOR_PORT, resolvePluginId, resolvePrivatePluginApi } from './src/doubao-plugin-config.js';

export default function buildConfigs({ development } = {}) {
  const outputDir = development?.staging ?? 'public-doubao';
  const pluginId = development?.pluginId ?? resolvePluginId();
  const enablePrivatePluginApi = !!development || resolvePrivatePluginApi();
  const installer = !development && process.env.VIZZIE_MAC_INSTALLER === '1'
    ? releasesPage + '/download/v' + VERSION + '/vizzie-deskmate-' + VERSION + '-darwin-arm64.pkg' : '';
  const pluginConfigModule = path.resolve('src/doubao-plugin-config.js');
  const pluginConfigPlugin = {
    name: 'vizzie-plugin-config',
    load(id) {
      if (path.resolve(id) === pluginConfigModule) {
        return `export const PLUGIN_ID = ${JSON.stringify(pluginId)};
                export const CONNECTOR_PORT = ${development?.port ?? CONNECTOR_PORT};
                export const MAC_INSTALLER = ${JSON.stringify(installer)};
                export const DEV_SETUP = ${JSON.stringify(development?.setup ?? null)};`;
      }
      return null;
    },
  };
  const manifest = JSON.parse(readFileSync('public/manifest.json', 'utf8'));
  manifest.id = pluginId;
  if (development) {
    manifest.name = development.name;
    manifest.networkAccess.allowedDomains = manifest.networkAccess.allowedDomains
      .filter(domain => domain !== 'http://localhost:4324')
      .map(domain => domain.replace('localhost:' + CONNECTOR_PORT, 'localhost:' + development.port));
  }
  if (enablePrivatePluginApi) manifest.enablePrivatePluginApi = true;
  else delete manifest.enablePrivatePluginApi;
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputDir + '/manifest.json', JSON.stringify(manifest, null, 2) + '\n');

  return bundles(outputDir, pluginConfigPlugin);
}

function bundles(outputDir, pluginConfigPlugin) {
  return [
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
        pluginConfigPlugin,
        migrationPlugin(),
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
        pluginConfigPlugin,
        typescript({ tsconfig: './tsconfig.json', sourceMap: false, declaration: false }),
        commonjs(),
        terser(),
      ],
    },
  ];
}
