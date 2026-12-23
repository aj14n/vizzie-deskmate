import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildPreparedArchive } from './package-prepared.mjs';
import { assertPublicBuildEnvironment, assertPublicPanel, readPanel } from './figma-prepare.mjs';
import { VERSION } from '../bridge/doubao-version.js';

if (process.platform !== 'darwin') throw Error('请在 Mac 上构建安装包。');
const { VIZZIE_APP_SIGN: app, VIZZIE_INSTALLER_SIGN: installer } = process.env;
if (!!app !== !!installer) throw Error('需要同时指定应用和安装包签名。');
if (installer) assertPublicBuildEnvironment();
const git = (...args) => execFileSync('git',args,{encoding:'utf8'}).trim();
if (installer && git('status','--porcelain','--untracked-files=all')) throw Error('签名打包需要干净的工作树。');
const commit = installer && git('rev-parse','HEAD');
const dist = path.resolve('dist-doubao');
await fs.mkdir(dist,{recursive:true});
const output = path.join(dist,'vizzie-deskmate-' + VERSION + '-darwin-arm64' + (installer ? '' : '-local') + '.pkg');
const id = 'com.vizzie.deskmate.setup';
const scratch = await fs.mkdtemp(path.join(os.tmpdir(),'vd-pkg-'));
const root = path.join(scratch,'payload');
const run = (command,...args) => execFileSync(command,args,{stdio:'inherit'});
try {
  // Never sign a pre-existing panel from the ignored build directory.
  const panelDir = path.join(scratch,'panel');
  run(process.execPath,'scripts/build.js','--output',panelDir);
  const panel = await readPanel(panelDir);
  if (installer) assertPublicPanel(panel);
  const zip = path.join(scratch,'prepared.zip');
  await fs.writeFile(zip,await buildPreparedArchive('darwin-arm64',panel));
  run('ditto','-x','-k',zip,root);
  if (installer) {
    await fs.writeFile(path.join(root,'release-source.json'),JSON.stringify({version:VERSION,commit}));
  }
  const node = path.join(root,'prepared/node/bin/node');
  await fs.chmod(node,0o755);
  run('codesign','--verify',node);
  const launcher = path.join(root,'activate');
  run('xcrun','clang','-arch','arm64','-Wall','-Werror','-Os','scripts/setup/mac/activate.c','-o',launcher);
  if (app) run('codesign','--force','--timestamp','--options','runtime','--sign',app,launcher);
  await fs.copyFile('scripts/setup/mac/register.cjs',path.join(root,'register.cjs'));
  const scripts = path.join(scratch,'scripts');
  await fs.mkdir(scripts);
  await fs.copyFile('scripts/setup/mac/postinstall',path.join(scripts,'postinstall'));
  await fs.chmod(path.join(scripts,'postinstall'),0o755);
  run('pkgbuild','--root',root,'--identifier',id,'--version',VERSION,'--scripts',scripts,
    '--install-location','/Library/Application Support/Vizzie Deskmate/Setup',path.join(scratch,'Setup.pkg'));
  // currentUserHome relocates the payload into ~/Library and runs scripts as the user.
  const distribution = path.join(scratch,'Distribution');
  await fs.writeFile(distribution,`<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>设计同桌</title>
  <options customize="never" require-scripts="false" hostArchitectures="arm64"/>
  <domains enable_anywhere="false" enable_currentUserHome="true" enable_localSystem="false"/>
  <choices-outline><line choice="setup"/></choices-outline>
  <choice id="setup" visible="false" title="设计同桌"><pkg-ref id="${id}"/></choice>
  <pkg-ref id="${id}" version="${VERSION}" auth="none">Setup.pkg</pkg-ref>
</installer-gui-script>`);
  run('productbuild','--distribution',distribution,'--package-path',scratch,
    ...(installer ? ['--sign',installer,'--timestamp'] : []),output);
  if (installer) run('pkgutil','--check-signature',output);
  console.log(output);
} finally {
  await fs.rm(scratch,{recursive:true,force:true});
}
