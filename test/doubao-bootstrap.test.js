import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createSetup, preparationInstruction } from '../src/doubao-onboarding.js';
import { releasesPage, setupFeed } from '../src/doubao-updates.js';
import { setupAssets } from '../scripts/prepare-release.mjs';
import { zipFiles } from '../scripts/release-archive.mjs';
import { VERSION } from '../bridge/doubao-version.js';

const run = promisify(execFile);

test('Mac runs the copied command once, rejecting a changed launcher, tag or package before install', {
  skip: process.platform !== 'darwin' || process.arch !== 'arm64',
}, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'vd quick setup '));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const setup = createSetup();
  const team = { skillPackage:'example', enterpriseOnly:true, configRevision:1,
    native:{ name:'example', version:'1.0.0', skills:{ example:'a'.repeat(64) },
      updates:{ anchor:'example', ids:{ example:'123456789' }, publicKey:'b'.repeat(64) } } };
  const url = releasesPage + '/download/v' + VERSION;
  const command = preparationInstruction({ setup, team, platform:'MacIntel' }).split('\n')
    .find(line => line.includes(url + '/vizzie-setup.sh'));
  const archive = await zipFiles({ 'Install.command':'echo "$@" >> "$FIXTURE/calls"\n' });
  const assets = setupAssets(archive, Buffer.from('windows'));
  const manifest = JSON.parse(assets['vizzie-setup.json']);
  const entry = manifest.platforms['darwin-arm64'];
  const write = (name, bytes) => fs.writeFile(path.join(dir, name), bytes, { mode:0o700 });
  for (const [name, bytes] of Object.entries(assets)) await write(name, bytes);
  await write('curl', `#!/bin/bash
set -eu
while [[ $# -gt 1 ]]; do
  if [[ $1 == -o ]]; then output=$2; fi
  shift
done
case "$1" in
  '${url}/vizzie-setup.sh') cp "$FIXTURE/vizzie-setup.sh" "$output";;
  '${setupFeed}') cp "$FIXTURE/vizzie-setup.json" "$output"; printf 'Location: %s/vizzie-setup.json\\r\\n' "$TAG" > headers;;
  '${url}/${entry.name}') cp "$FIXTURE/${entry.name}" "$output";;
  *) exit 42;;
esac
`);
  const execute = (tag=url) => run('/bin/zsh', ['-fc',command], { cwd:dir, timeout:10000,
    env:{ PATH:dir+':/usr/bin:/bin:/usr/sbin', FIXTURE:dir, TMPDIR:dir, TAG:tag } });
  await write('vizzie-setup.sh', 'echo unsafe > "$FIXTURE/calls"');
  await assert.rejects(execute());
  await write('vizzie-setup.sh', assets['vizzie-setup.sh']);
  await assert.rejects(execute(url + '0'));
  for (const override of [{name:'other'}, {size:archive.length+1}, {sha256:'0'.repeat(64)}]) {
    await write('vizzie-setup.json', JSON.stringify({ version:VERSION, platforms:{ 'darwin-arm64':{ ...entry,...override } } }));
    await assert.rejects(execute());
  }
  await write('vizzie-setup.json', assets['vizzie-setup.json']);
  await assert.rejects(fs.stat(path.join(dir,'calls')), {code:'ENOENT'});
  await execute();
  const challenge = createHash('sha256').update(setup.verifier).digest('hex');
  assert.equal(await fs.readFile(path.join(dir,'calls'),'utf8'), '--agent --setup-challenge '+challenge+' --panel-config\n');
  assert.deepEqual((await fs.readdir(dir)).filter(name => name.startsWith('tmp.')), []);
});
