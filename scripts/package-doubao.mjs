import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VERSION } from '../bridge/doubao-version.js';
import { assertGenericPanel, readPanel } from './figma-prepare.mjs';
import { json, sha256, zipFiles } from './release-archive.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = name => fs.readFile(path.join(root, name));
export const connectorArchiveName = 'vizzie-deskmate-doubao-' + VERSION + '.zip';

const runtimeFiles = [
  'bridge/doubao-acp.js', 'bridge/doubao-assets.js', 'bridge/doubao-canvas-exports.js', 'bridge/doubao-command.js',
  'bridge/doubao-connector-update.js', 'bridge/doubao-delivery.js', 'bridge/doubao-discovery.js', 'bridge/doubao-elicitation.js',
  'bridge/doubao-history.js', 'bridge/doubao-mcp-connection.js', 'bridge/doubao-mcp-stdio.js',
  'bridge/doubao-mcp.js', 'bridge/doubao-operation-contract.js', 'bridge/doubao-panel-setup.js', 'bridge/doubao-python.js',
  'bridge/doubao-release-download.js', 'bridge/doubao-reply-files.js', 'bridge/doubao-reply.js',
  'bridge/doubao-native-release.js', 'bridge/doubao-skill-visuals.js',
  'bridge/doubao-team-package.js', 'bridge/doubao-team-provider.js', 'bridge/doubao-team-sync.js', 'bridge/doubao-server.js', 'bridge/doubao-store.js', 'bridge/doubao-update-desktop.js',
  'bridge/doubao-update-issues.js', 'bridge/doubao-update-login.js', 'bridge/doubao-update-proof.js',
  'bridge/doubao-version.js', 'scripts/connector-install-client.mjs', 'scripts/doubao-activation.mjs',
  'scripts/doubao-service.js', 'scripts/doubao-service-env.cjs', 'scripts/install-doubao.mjs', 'scripts/run-connector-update.mjs',
  'scripts/install-team-package.mjs', 'scripts/setup/first-install.mjs', 'scripts/setup/panel-agent.mjs', 'scripts/setup/prepared-runtime.mjs', 'scripts/setup/restore-service.mjs', 'scripts/migration/dialogs.mjs', 'scripts/doubao-python-requirements.txt',
  'scripts/agent-runtime/package.json', 'scripts/agent-runtime/package-lock.json',
  'src/doubao-team-config.js', 'src/doubao-updates.js', 'src/doubao-update-help.js', 'src/doubao-update-links.js',
  'docs/guide.md', 'LICENSE', 'NOTICE.md', 'THIRD_PARTY_NOTICES.md',
];

export async function connectorArchive(panel) {
  assertGenericPanel(panel);
  // The same npm lock that built and tested the application supplies its production graph.
  const sourcePackage = JSON.parse(await read('package.json'));
  const sourceLock = JSON.parse(await read('package-lock.json'));
  const pkg = {
    name: 'vizzie-deskmate-connector', version: VERSION, private: true, type: 'module',
    engines: { node: '>=20' }, dependencies: sourcePackage.dependencies,
  };
  const production = Object.fromEntries(Object.entries(sourceLock.packages).filter(([name, entry]) => name && !entry.dev));
  const packages = { '': { name: pkg.name, version: pkg.version, engines: pkg.engines, dependencies: pkg.dependencies }, ...production };
  const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, requires: true, packages };
  const contents = Object.fromEntries(await Promise.all(runtimeFiles.map(async name => [name, await read(name)])));
  for (const [name, content] of Object.entries(panel)) contents['public-doubao/' + name] = content;
  contents['Install.command'] = await read('scripts/setup/Install.command');
  contents['Install.cmd'] = (await read('scripts/setup/Install.cmd')).toString().replace(/\r?\n/g, '\r\n');
  contents['package.json'] = json(pkg);
  contents['package-lock.json'] = json(lock);
  const files = Object.fromEntries(Object.entries(contents).map(([name, bytes]) => [name, sha256(bytes)]));
  contents['release.json'] = json({ product: 'vizzie-deskmate-doubao', version: VERSION, files });
  return zipFiles(contents);
}

async function main() {
  const bytes = await connectorArchive(await readPanel(path.join(root, 'public-doubao')));
  const out = path.join(root, 'dist-doubao');
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, connectorArchiveName), bytes);
  await fs.writeFile(path.join(out, 'SHA256SUMS'), sha256(bytes) + '  ' + connectorArchiveName + '\n');
  console.log(JSON.stringify({ version: VERSION, name: connectorArchiveName, sha256: sha256(bytes), bytes: bytes.length }));
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
