import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { createSetup, preparationInstruction } from '../src/doubao-onboarding.js';
import { bootstrapFiles } from '../src/doubao-bootstrap.js';
import { releasesPage, stableFeed, VERSION } from '../bridge/doubao-version.js';
import { sha256, zipFiles } from '../scripts/release-archive.mjs';
import { catalogFor } from './doubao-release-fixture.js';

const run = promisify(execFile);

test('a repair receipt identifies the failed step without leaking paths or the challenge', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-receipt-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const marker = path.join(root, 'installation.json');
  const previous = { port: 4322, data: path.join(root, 'original') };
  await fs.writeFile(marker, JSON.stringify(previous));
  const challenge = 'b'.repeat(64);
  const result = await run(process.execPath, [
    fileURLToPath(new URL('../scripts/setup/first-install.mjs', import.meta.url)),
    '--development', '--agent', '--mode', 'repair',
    '--setup-challenge', challenge, '--expires-at', String(Date.now() + 60000),
  ], { env: {
    ...process.env, VIZZIE_INSTALL_ROOT: root, VIZZIE_DOUBAO_PORT: '4332',
    VIZZIE_DOUBAO_SERVICE_LABEL: 'com.vizzie.deskmate.doubao.dev-4332',
  } }).then(assert.fail, error => error);
  assert.equal(result.code, 1);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    approved: false, version: VERSION, platform: process.platform,
    phase: 'repair', step: 'installation', issue: 'repair', error: '连接器需要修复。',
  });
  assert.deepEqual(JSON.parse(await fs.readFile(marker, 'utf8')), previous);
});

test(
  'Mac pasted command uses no global Node and rejects altered launchers, archives and executable bytes before running',
  {
    skip: process.platform !== 'darwin' || process.arch !== 'arm64',
  },
  async (t) => {
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd quick setup ')));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const home = path.join(dir, 'home');
    await fs.mkdir(home);
    const setup = createSetup();
    const url = releasesPage + '/download/v' + VERSION;
    const command = (mode) =>
      preparationInstruction({ setup, mode, platform: 'MacIntel' })
        .split('\n')
        .find((line) => line.includes(url + '/vizzie-setup.sh'));
    const script = 'printf "%s\\n" "$*" >> "$FIXTURE/calls"\n';
    const node = '#!/bin/bash\nset -eu\nentry=$1; shift\n/bin/bash "$entry" "$@"\n';
    const runtime = await zipFiles({ node, LICENSE: 'node fixture' });
    const connector = await zipFiles({
      'scripts/setup/first-install.mjs':
        '[[ -f app/node_modules/jszip/dist/jszip.js && ! -e app/node_modules/fixture ]] || exit 1\n' + script,
      'production.zip': await zipFiles({
        'node_modules/jszip/dist/jszip.js': 'bootstrap',
        'node_modules/fixture': 'dependency',
      }),
    });
    const manifest = catalogFor(VERSION, connector);
    const entry = manifest.platforms['darwin-arm64'];
    Object.assign(entry, {
      size: runtime.length,
      sha256: sha256(runtime),
      executableSha256: sha256(node),
    });
    const write = (name, bytes) => fs.writeFile(path.join(dir, name), bytes, { mode: 0o700 });
    const publish = (record) => write('stable.json', JSON.stringify(record));
    await write(
      'curl',
      `#!/bin/bash
set -eu
while [[ $# -gt 1 ]]; do
  if [[ $1 == -o ]]; then output=$2; fi
  shift
done
case "$1" in
  '${url}/vizzie-setup.sh') file=vizzie-setup.sh;;
  '${stableFeed}?check='*) file=stable.json; printf 200;;
  '${url}/${manifest.connector.name}') file=connector.zip;;
  '${url}/${entry.name}') file=runtime.zip;;
  *) exit 42;;
esac
echo "$file" >> "$FIXTURE/fetched"
cp "$FIXTURE/$file" "$output"
`
    );
    const execute = (mode = 'setup') =>
      run('/bin/zsh', ['-fc', command(mode)], {
        cwd: dir,
        timeout: 10000,
        env: { PATH: dir + ':/usr/bin:/bin:/usr/sbin', HOME: home, FIXTURE: dir, TMPDIR: dir },
      });
    await publish(manifest);
    await write('connector.zip', connector);
    await write('runtime.zip', runtime);
    await write('vizzie-setup.sh', 'echo unsafe > "$FIXTURE/calls"');
    await assert.rejects(execute());
    await write('vizzie-setup.sh', bootstrapFiles['vizzie-setup.sh']);
    for (const replacement of [
      { name: 'other' },
      { size: connector.length + 1 },
      { sha256: '0'.repeat(64) },
    ]) {
      await publish({ ...manifest, connector: { ...manifest.connector, ...replacement } });
      await assert.rejects(execute());
    }
    await publish({
      ...manifest,
      platforms: {
        ...manifest.platforms,
        'darwin-arm64': { ...entry, executableSha256: '0'.repeat(64) },
      },
    });
    await assert.rejects(execute());
    await publish(manifest);
    await assert.rejects(fs.stat(path.join(dir, 'calls')), { code: 'ENOENT' });
    await execute();
    const challenge = sha256(setup.verifier);
    const calls = () => fs.readFile(path.join(dir, 'calls'), 'utf8');
    assert.ok(
      (await calls()).includes(
        '--agent --setup-challenge ' +
          challenge +
          ' --expires-at ' +
          setup.expiresAt +
          ' --mode setup --node-archive'
      )
    );
    const base = path.join(home, 'Library', 'Application Support', 'Vizzie Deskmate');
    const runtimeDir = path.join(base, 'runtimes', 'darwin-arm64-' + entry.sha256);
    await fs.mkdir(runtimeDir, { recursive: true });
    const binary = path.join(runtimeDir, 'node');
    await fs.writeFile(binary, node, { mode: 0o700 });
    await write('fetched', '');
    await execute();
    assert.deepEqual((await fs.readFile(path.join(dir, 'fetched'), 'utf8')).trim().split('\n'), [
      'stable.json',
      'connector.zip',
    ]);

    const release = path.join(base, 'versions', 'original');
    await fs.mkdir(path.join(release, 'scripts', 'setup'), { recursive: true });
    await fs.writeFile(path.join(release, 'scripts', 'setup', 'first-install.mjs'), script);
    await fs.writeFile(
      path.join(base, 'installation.json'),
      JSON.stringify({
        managed: true,
        node: binary,
        release,
        nodeSha256: entry.executableSha256,
        setupSha256: sha256(script),
      })
    );
    await write('fetched', '');
    await execute('authorize');
    await execute('repair');
    assert.equal(await fs.readFile(path.join(dir, 'fetched'), 'utf8'), '');
    assert.ok((await calls()).includes('--mode authorize --local'));
    assert.ok((await calls()).includes('--mode repair --local'));
    assert.deepEqual(
      (await fs.readdir(dir)).filter((name) => /^(tmp|vd-setup)\./.test(name)),
      []
    );
  }
);

test('missing local modules request a clean repair while authorization stays local and reports no private path', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-damaged-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const entry = path.join(root, 'scripts', 'setup', 'first-install.mjs');
  await fs.mkdir(path.dirname(entry), { recursive: true });
  await fs.copyFile(new URL('../scripts/setup/first-install.mjs', import.meta.url), entry);
  const failure = (mode) =>
    run(process.execPath, [
      entry,
      '--local',
      '--agent',
      '--mode',
      mode,
      '--setup-challenge',
      'b'.repeat(64),
      '--expires-at',
      String(Date.now() + 60000),
    ]).then(assert.fail, (error) => error);
  const repair = await failure('repair');
  assert.equal(repair.code, 42);
  assert.equal(repair.stderr, '');
  const authorize = await failure('authorize');
  assert.equal(authorize.code, 1);
  assert.equal(authorize.stderr, '');
  assert.equal(JSON.parse(authorize.stdout).issue, 'package_invalid');
  assert.ok(!authorize.stdout.includes(root));
});
