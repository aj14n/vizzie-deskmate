import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../../', import.meta.url);
const read = file => readFileSync(new URL(file, root), 'utf8');
export function migrationResources() {
  const migrationFiles = { 'package.json': '{"type":"module","private":true}' };
  for (const file of ['scripts/migration/migrate.mjs', 'scripts/setup/restore-service.mjs', 'scripts/migration/dialogs.mjs', 'scripts/connector-install-client.mjs',
    'scripts/doubao-activation.mjs', 'scripts/doubao-service.js', 'scripts/doubao-service-env.cjs', 'bridge/doubao-release-download.js', 'bridge/doubao-update-proof.js', 'bridge/doubao-update-issues.js', 'src/doubao-update-links.js', 'src/doubao-update-help.js',
    'bridge/doubao-update-login.js', 'bridge/doubao-command.js', 'bridge/doubao-update-desktop.js',
    'src/doubao-updates.js', 'LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md']) migrationFiles[file] = read(file);
  migrationFiles['node_modules/jszip/package.json'] = '{"main":"./index.cjs"}';
  migrationFiles['node_modules/jszip/index.cjs'] = read('node_modules/jszip/dist/jszip.min.js');
  migrationFiles['node_modules/jszip/LICENSE.markdown'] = read('node_modules/jszip/LICENSE.markdown');
  return { migrationFiles, launchers: { mac: read('scripts/migration/macos.command'), windows: read('scripts/migration/windows.cmd') } };
}
export function migrationPlugin() {
  const id = 'virtual:doubao-migration-files';
  return {
    name: 'doubao-migration-files',
    resolveId(source) { return source === id ? '\0' + id : null; },
    load(source) {
      if (source !== '\0' + id) return null;
      const { migrationFiles, launchers } = migrationResources();
      for (const file of Object.keys(migrationFiles)) if (!file.startsWith('node_modules') && file !== 'package.json') this.addWatchFile(fileURLToPath(new URL(file, root)));
      return 'export const migrationFiles = ' + JSON.stringify(migrationFiles) + '; export const launchers = ' + JSON.stringify(launchers) + ';';
    },
  };
}
