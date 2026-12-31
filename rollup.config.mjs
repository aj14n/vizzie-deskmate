import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import svelte from 'rollup-plugin-svelte';
import resolve from '@rollup/plugin-node-resolve';
import terser from '@rollup/plugin-terser';
import typescript from '@rollup/plugin-typescript';
import postcss from 'postcss';
import cssnano from 'cssnano';
import autoprefixer from 'autoprefixer';
import htmlBundle from 'rollup-plugin-html-bundle';
import { CONNECTOR_PORT, resolvePluginId, resolvePrivatePluginApi } from './src/doubao-plugin-config.js';

export default function buildConfigs({ development, outputDir = development?.staging ?? 'public-doubao' } = {}) {
  const pluginId = development?.pluginId ?? resolvePluginId();
  const enablePrivatePluginApi = !!development || resolvePrivatePluginApi();
  const pluginConfigModule = path.resolve('src/doubao-plugin-config.js');
  const pluginConfigPlugin = {
    name: 'vizzie-plugin-config',
    load(id) {
      if (path.resolve(id) === pluginConfigModule) {
        return `export const PLUGIN_ID = ${JSON.stringify(pluginId)};
                export const CONNECTOR_PORT = ${development?.port ?? CONNECTOR_PORT};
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
      .map(domain => domain.replace('localhost:' + CONNECTOR_PORT, 'localhost:' + development.port)
        .replace('localhost:' + (CONNECTOR_PORT + 1), 'localhost:' + (development.port + 1)));
  }
  if (enablePrivatePluginApi) manifest.enablePrivatePluginApi = true;
  else delete manifest.enablePrivatePluginApi;
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(outputDir + '/manifest.json', JSON.stringify(manifest, null, 2) + '\n');

  return bundles(outputDir, pluginConfigPlugin);
}

// Both Svelte and the panel stylesheet emit plain CSS, in import order.
function panelStyles() {
  const styles = postcss([autoprefixer(), cssnano({ preset: ['default', { colormin: false, svgo: false }] })]);
  return {
    name: 'panel-styles',
    async transform(source, id) {
      if (!id.endsWith('.css')) return null;
      const { css } = await styles.process(source, { from: id, map: false });
      return `import inject from 'style-inject'; inject(${JSON.stringify(css)});`;
    },
  };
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
        svelte({ compilerOptions: { dev: false } }),
        resolve({
          browser: true,
          dedupe: (id) => id === 'svelte' || id.startsWith('svelte/'),
          extensions: ['.svelte', '.mjs', '.js', '.ts', '.json', '.node'],
        }),
        typescript({ tsconfig: './tsconfig.json', declaration: false }),
        panelStyles(),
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
        terser(),
      ],
    },
  ];
}
