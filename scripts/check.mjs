import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const suites = {
  panel: ['doubao-panel', 'doubao-panel-flows', 'doubao-ui-race', 'doubao-connection',
    'doubao-onboarding', 'doubao-reply', 'doubao-session', 'doubao-image-preview',
    'panel-design', 'v7-catalog', 'v7-motion'],
  connector: ['doubao-server', 'doubao-server-history', 'doubao-acp', 'doubao-history', 'doubao-login', 'doubao-store',
    'doubao-discovery', 'doubao-assets', 'doubao-mcp-stdio', 'doubao-connection'],
  canvas: ['doubao-canvas', 'doubao-delivery', 'doubao-export', 'doubao-assets', 'doubao-mcp-stdio'],
  codex: ['codex', 'doubao-session', 'doubao-connection'],
  skills: ['v7-catalog', 'v7-motion', 'doubao-discovery', 'doubao-ui-race'],
  install: ['doubao-bootstrap', 'doubao-cli', 'doubao-connector-update', 'doubao-installation',
    'doubao-prepared-runtime', 'doubao-release-download', 'doubao-onboarding'],
  release: ['release-tooling', 'figma-prepare', 'figma-dev', 'doubao-notices', 'doubao-release-download'],
};
const fast = ['doubao-connection', 'doubao-session', 'doubao-reply', 'doubao-image-preview',
  'doubao-onboarding', 'panel-design', 'v7-catalog', 'v7-motion', 'doubao-acp'];
const needsPanel = ['doubao-panel', 'doubao-panel-flows', 'figma-prepare'];

function run(...args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

const args = process.argv.slice(2);
const full = args.length === 0;
const quick = args[0] === '--fast';
const names = args[0]?.match(/^--suite=(.+)$/)?.[1].split(',');
if (args.length > 1 || (!full && !quick && !names?.every(name => Object.hasOwn(suites, name)))) {
  console.error('Usage: npm run check | npm run check:fast | npm run check -- --suite=panel,skills');
  console.error('Suites:', Object.keys(suites).join(', '));
  process.exit(1);
}

// Full checks discover new files even before they are assigned to a suite.
const files = full ? readdirSync('test').filter(file => file.endsWith('.test.js'))
  : [...new Set(quick ? fast : names.flatMap(name => suites[name]))].map(name => name + '.test.js');
if (full || needsPanel.some(name => files.includes(name + '.test.js'))) run('scripts/build.js');
if (full || quick || names.includes('panel')) {
  run('node_modules/typescript/bin/tsc', '--noEmit');
  run('scripts/check-panel-design.mjs');
}
run('--test', ...files.sort().map(file => 'test/' + file));
