import test from 'node:test';
import assert from 'node:assert/strict';
import { doubaoCommand } from '../bridge/doubao-command.js';
import { installedPython, preparePythonRuntime, stagePythonRuntime } from '../bridge/doubao-python.js';
import { macPlist,windowsTask,withServiceLock } from '../scripts/doubao-service.js';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

test('installer retains stable manifest and pairing paths and explains the next step', async () => {
  const installer = await fs.readFile(new URL('../scripts/install-doubao.mjs', import.meta.url), 'utf8');
  assert.ok(installer.includes("pluginManifest:path.join(figmaDirectory,'manifest.json')"));
  assert.ok(installer.includes("pairingFile:path.join(data,'pairing-token')"));
  assert.ok(installer.includes('将准备指令发送给豆包工作后自动连接'));
});

test('Windows global and local official npm shims use Node without a shell',()=>{
  const launcher='C:\\Users\\A B\\npm\\node_modules\\@bytedance\\doubao-cli\\scripts\\run.cjs';
  const command=doubaoCommand('C:\\Users\\A B\\npm\\doubao.cmd',['acp','serve'],{platform:'win32',node:'C:\\node\\node.exe',exists:p=>p===launcher});
  assert.deepEqual(command,{file:'C:\\node\\node.exe',args:[launcher,'acp','serve']});
  assert.throws(()=>doubaoCommand('C:\\other\\doubao.cmd',[],{platform:'win32',exists:()=>false}),/官方/);
});
test('service manifests quote user paths and request only per-user startup',()=>{
  const cfg={label:'com.vizzie.deskmate.doubao',node:'/path with space/node',entry:'/app/bridge.js',root:'/data/A&B',binary:'/cli/doubao',port:4322,environmentPath:'/node:/usr/bin'};
  const plist=macPlist(cfg);assert.match(plist,/A&amp;B/);assert.match(plist,/<key>Umask<\/key><integer>63/);assert.match(plist,/<key>KeepAlive<\/key><true/);
  const windows = windowsTask({
    node: 'C:\\Program Files\\nodejs\\node.exe',
    entry: 'C:\\Application & Tool\\桥\\bridge.js',
    bootstrap: "C:\\O'Neil\\Data\\start-bridge.cjs",
    root: "C:\\O'Neil\\Data",
  });
  assert.ok(windows.includes('<Command>C:\\Program Files\\nodejs\\node.exe</Command>'));
  assert.ok(windows.includes('--require &quot;C:\\O&apos;Neil\\Data\\start-bridge.cjs&quot; &quot;C:\\Application &amp; Tool\\桥\\bridge.js&quot;'));
  assert.ok(windows.includes("<WorkingDirectory>C:\\O&apos;Neil\\Data</WorkingDirectory>"));
  assert.match(windows, /InteractiveToken.*LeastPrivilege/);
  assert.match(windows, /RestartOnFailure/);
  assert.match(windows, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
});

test('service generated startup ignores obsolete skill selection while preserving data and executable paths', async t => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "vd 本机技能 O'Neil & tools ")));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bootstrap = path.join(root, 'start-bridge.cjs');
  const entry = path.join(root, '桥 进程.cjs');
  const cfg = { root, label: 'com.vizzie.deskmate.doubao', node: process.execPath, entry,
    binary: process.execPath, port: 4322, environmentPath: '' };
  await fs.copyFile(new URL('../scripts/doubao-service-env.cjs', import.meta.url), bootstrap);
  await fs.writeFile(entry, `
    const { VIZZIE_SKILL_PACKAGE, VIZZIE_DOUBAO_DATA, VIZZIE_DOUBAO_BIN, VIZZIE_DOUBAO_PORT } = process.env;
    console.log('fixture bridge started');
    process.stdout.write(JSON.stringify([VIZZIE_SKILL_PACKAGE, VIZZIE_DOUBAO_DATA, VIZZIE_DOUBAO_BIN, VIZZIE_DOUBAO_PORT]));
  `);
  const stale = { ...cfg, skillPackage: 'old-local-setting' };
  assert.doesNotMatch(macPlist(stale), /VIZZIE_SKILL_PACKAGE|old-local-setting/);
  await fs.writeFile(path.join(root, 'start-bridge.json'), JSON.stringify(stale));
  const result = await run(cfg.node, ['--require', bootstrap, cfg.entry], {
    cwd: root, env: { ...process.env, VIZZIE_SKILL_PACKAGE: 'unrelated-ambient' },
  });
  assert.deepEqual(JSON.parse(result.stdout), [null, root, cfg.binary, String(cfg.port)]);
  assert.match(await fs.readFile(path.join(root, 'service.log'), 'utf8'), /fixture bridge started/);
});

test('opening the packaged installer reinstalls an unregistered service and retains the original data', async t => {
  const { execFile } = await import('node:child_process');
  const { createHash } = await import('node:crypto');
  const { pathToFileURL } = await import('node:url');
  const { promisify } = await import('node:util');
  const { default: JSZip } = await import('jszip');
  const { connectorArchive } = await import('../scripts/package-doubao.mjs');
  const run = promisify(execFile);
  const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'vd reinstall ')));
  t.after(() => fs.rm(temp, { recursive: true, force: true }));
  const base = path.join(temp, 'original installation');
  const data = path.join(base, 'existing data');
  const registration = path.join(data, 'service-installation.json');
  const installRecord = path.join(base, 'installation.json');
  const source = path.join(temp, 'extracted package');
  const activity = path.join(temp, 'service activity');
  const clipboard = path.join(temp, 'clipboard fixture');
  const token = 'a'.repeat(64);
  await fs.mkdir(data, { recursive: true });
  await fs.writeFile(path.join(data, 'pairing-token'), token);
  await fs.writeFile(path.join(data, 'task-fixture'), 'retained');

  const panel = { 'manifest.json': 'manifest', 'index.html': 'panel', 'code.js': 'canvas' };
  const archive = await JSZip.loadAsync(await connectorArchive(panel));
  const files = Object.fromEntries(await Promise.all(Object.entries(archive.files).map(async ([name, file]) =>
    [name, await file.async('nodebuffer')]
  )));
  const mocks = {
    'bridge/doubao-python.js': 'export async function stagePythonRuntime() { return {}; }',
    'scripts/doubao-service.js': `
      import fs from 'node:fs/promises';
      import path from 'node:path';
      const live = process.env.TEST_ACTIVITY + '.health';
      export async function health() { return fs.readFile(live, 'utf8').then(JSON.parse).catch(() => null); }
      export async function withServiceLock(port, work) { return work({ port }); }
      export async function service(action, options) {
        await fs.appendFile(process.env.TEST_ACTIVITY, action + '\\n');
        await options.onSwitch?.();
        const registration = path.join(options.root, 'service-installation.json');
        if (action === 'stop' || action === 'uninstall') {
          await fs.rm(live, { force: true });
          if (action === 'uninstall') await fs.rm(registration, { force: true });
          return {};
        }
        if (action === 'restart' && (process.env.TEST_TEAM_RESTART_FAILURE === 'rollback' ||
            process.env.TEST_TEAM_RESTART_FAILURE && await fs.stat(path.join(options.root, 'team-provider.json')).then(() => true, () => false))) {
          await fs.rm(live, { force: true });
          throw Error('simulated team service start failure');
        }
        const state = { product: 'vizzie-deskmate', connected: true, version: options.expectedVersion };
        await fs.writeFile(registration, JSON.stringify({ root: options.root, port: options.port,
          label: options.label, entry: path.join(options.releaseDirectory, 'bridge', 'doubao-server.js') }));
        await fs.writeFile(live, JSON.stringify(state));
        if (process.env.TEST_UPDATE_FAILURE_VERSION && options.expectedVersion === process.env.TEST_UPDATE_FAILURE_VERSION) {
          throw Error('simulated connector upgrade failure');
        }
        if (process.env.TEST_REINSTALL_FAILURE) throw Error('simulated service start failure');
        return { installed: true, health: state };
      }
    `,
  };
  const manifest = JSON.parse(files['release.json']);
  for (const [name, fixture] of Object.entries(mocks)) {
    files[name] = Buffer.from(fixture);
    manifest.files[name] = createHash('sha256').update(fixture).digest('hex');
  }
  files['release.json'] = Buffer.from(JSON.stringify(manifest));
  for (const [name, contents] of Object.entries(files)) {
    const file = path.join(source, name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, contents);
  }

  const native = path.join(temp, 'native-fixture.mjs');
  await fs.writeFile(native, `
    import cp from 'node:child_process';
    import fs from 'node:fs';
    import promises from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    if (process.platform !== 'win32') {
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      Object.defineProperty(process, 'arch', { value: 'arm64' });
    }
    const stat = promises.stat;
    promises.stat = (file, ...args) => String(file).endsWith('npm-cli.js')
      ? Promise.resolve({ isFile: () => true }) : stat(file, ...args);
    cp.execFileSync = () => Buffer.alloc(0);
    cp.spawnSync = (file, args, options) => {
      if (file === '/usr/bin/osascript') return { status: 0, stdout: args.at(-1) };
      if (options?.env?.VIZZIE_UPDATE_DIALOG)
        return { status: 0, stdout: JSON.parse(options.env.VIZZIE_UPDATE_DIALOG).buttons.at(-1) };
      if (file === '/usr/bin/pbcopy' || (file === 'powershell.exe' && options?.input)) {
        fs.writeFileSync(process.env.TEST_CLIPBOARD, options.input);
        return { status: 0 };
      }
      if (args[0] === '--version') return { status: 0, stdout: 'doubao 2.41.1' };
      if (args[0] === '--help') return { status: 0, stdout: 'acp serve model list --export --permission-mode' };
      if (args[0] === 'auth') return { status: 0, stdout: '' };
      throw Error('unexpected native action');
    };
    syncBuiltinESMExports();
  `);
  let nativeReady = true, managed = false, knowledgeIssue = 'permission', managedReady = false;
  const { CANVAS_PROTOCOL } = await import('../bridge/doubao-operation-contract.js');
  const skillPackage = 'fixture-team';
  const challenge = 'c'.repeat(64);
  const connector = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ' + token);
    const scoped = req.headers['x-vizzie-skill-package'] === skillPackage;
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/setup/approve') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      assert.deepEqual(JSON.parse(raw), { challenge });
      return res.end(JSON.stringify({ approved: true }));
    }
    if (req.url === '/team-plugin/check') {
      assert.equal(scoped, true);
      return res.end(JSON.stringify(knowledgeIssue ? { checkIssue: knowledgeIssue } : { latestVersion: '0.3.3' }));
    }
    if (req.url === '/team-plugin/update') {
      assert.equal(scoped, true);
      managedReady = true;
      return res.end(JSON.stringify({ phase: 'done', installedVersion: '0.3.3' }));
    }
    assert.equal(req.url, '/capabilities');
    const pkg = { name: skillPackage, version: managedReady ? '0.3.3' : '0.3.2',
      ...(managedReady ? { source: 'managed' } : {}), skills: [{ available: true, verified: true }] };
    const team = nativeReady || managedReady ? { status: 'ready', packages: [pkg] } : { status: 'missing', packages: [] };
    const health = JSON.parse(await fs.readFile(activity + '.health', 'utf8'));
    return res.end(JSON.stringify({ connected: health.connected, version: health.version, canvas: { protocol: CANVAS_PROTOCOL }, models: [{ id: 'fixture' }],
      teamSkillProtocol: 1, ...(scoped ? { team, ...(managed ? { teamUpdateProtocol: 1 } : {}) } : {}) }));
  });
  await new Promise(resolve => connector.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => connector.close(resolve)));
  const env = { ...process.env, NODE_OPTIONS: '--import=' + pathToFileURL(native).href,
    VIZZIE_INSTALL_ROOT: base, VIZZIE_DOUBAO_DATA: data, VIZZIE_DOUBAO_BIN: process.execPath,
    VIZZIE_DOUBAO_PORT: String(connector.address().port),
    TEST_ACTIVITY: activity, TEST_CLIPBOARD: clipboard };
  const setup = extra => run(process.execPath, [path.join(source, 'scripts/setup/first-install.mjs')],
    { env: { ...env, ...extra }, timeout: 10000 });
  const uninstall = () => run(process.execPath, [path.join(source, 'scripts/install-doubao.mjs'), 'uninstall'], { env, timeout: 10000 });

  assert.match((await setup()).stdout, /安装完成/);
  const before = await fs.readFile(installRecord, 'utf8');
  const actions = await fs.readFile(activity, 'utf8');
  assert.match((await setup()).stdout, /已经安装/);
  assert.equal(await fs.readFile(activity, 'utf8'), actions);
  const originalRegistration = await fs.readFile(registration, 'utf8');
  await fs.writeFile(registration, JSON.stringify({ ...JSON.parse(originalRegistration), root: temp }));
  await assert.rejects(setup(), { stderr: /服务注册与原安装位置不一致/ });
  assert.equal(await fs.readFile(activity, 'utf8'), actions);
  await fs.writeFile(registration, originalRegistration);

  await uninstall();
  await assert.rejects(fs.stat(registration), { code: 'ENOENT' });
  assert.equal(await fs.readFile(installRecord, 'utf8'), before);
  await assert.rejects(setup({ TEST_REINSTALL_FAILURE: 'yes' }), { stderr: /simulated service start failure/ });
  await assert.rejects(fs.stat(clipboard), { code: 'ENOENT' });
  await assert.rejects(fs.stat(registration), { code: 'ENOENT' });
  assert.equal(await fs.readFile(installRecord, 'utf8'), before);

  const again = await setup({ VIZZIE_DOUBAO_DATA: path.join(temp, 'different default') });
  assert.match(again.stdout, /安装完成/);
  await assert.rejects(fs.stat(clipboard), { code: 'ENOENT' });
  const repaired = JSON.parse(await fs.readFile(installRecord, 'utf8'));
  assert.equal(repaired.data, data);
  assert.equal(JSON.parse(await fs.readFile(registration, 'utf8')).root, data);
  assert.equal(await fs.readFile(path.join(data, 'task-fixture'), 'utf8'), 'retained');

  const setupAgent = async (extra, expectedExitCode = 0, args = []) => {
    const result = await run(process.execPath, [path.join(source, 'scripts/setup/first-install.mjs'),
      '--agent', '--setup-challenge', challenge, '--skill-package', skillPackage, ...args], { env: { ...env, ...extra }, timeout: 10000 }).catch(error => error);
    assert.equal(result.code || 0, expectedExitCode);
    const { stdout, stderr } = result;
    assert.equal(stdout.trim().split('\n').length, 1);
    assert.doesNotMatch(stdout + stderr, new RegExp(token));
    return JSON.parse(stdout);
  };
  const requireUpdatedSkills = ['--skill-version', '0.3.3'];
  const outdated = await setupAgent(undefined, 0, requireUpdatedSkills);
  assert.deepEqual(outdated.knowledge, { phase: 'failed', issue: 'outdated', source: 'native', version: '0.3.2', minimumVersion: '0.3.3' });
  assert.equal(outdated.approved, true);
  const teamSource = path.join(source, 'team-source');
  const providerConfig = path.join(data, 'team-provider.json');
  await fs.mkdir(teamSource);
  await t.test('a native team distribution retains its minimum skill version after setup', async () => {
    const catalog = { name: skillPackage, version: '0.3.2', skills: { check: 'a'.repeat(64) } };
    const file = path.join(teamSource, 'native-skills.json');
    await fs.writeFile(file, JSON.stringify(catalog));
    await fs.writeFile(path.join(teamSource, 'team.json'), JSON.stringify({
      skillPackage, installUrl: 'https://example.test/install', minimumSkillVersion: '0.3.3',
    }));
    const result = await setupAgent(undefined, 0, ['--skill-version', '0.3.1']);
    assert.equal(result.approved, true);
    assert.deepEqual(result.knowledge, outdated.knowledge);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(data, 'native-skills.json'), 'utf8')),
      { ...catalog, minimumSkillVersion: '0.3.3' });
    await fs.unlink(file);
    await fs.unlink(path.join(data, 'native-skills.json'));
  });
  await fs.writeFile(path.join(teamSource, 'team.json'), JSON.stringify({ skillPackage, installUrl: 'https://example.test/install' }));
  await fs.writeFile(path.join(teamSource, 'provider.mjs'), 'export const release = () => {}; export const download = () => {};');
  const activityBefore = await fs.readFile(activity, 'utf8');
  const reused = await setupAgent();
  assert.deepEqual(reused, { connector: { phase: 'ready', version: manifest.version, existing: true }, agent: { phase: 'ready' },
    knowledge: { phase: 'ready', source: 'native', version: '0.3.2' }, approved: true });
  assert.equal(await fs.readFile(activity, 'utf8'), activityBefore);
  await assert.rejects(fs.stat(providerConfig), { code: 'ENOENT' });
  await assert.rejects(fs.stat(clipboard), { code: 'ENOENT' });

  await t.test('Agent setup upgrades protocol-compatible older connectors and preserves a newer installed version', async () => {
    const setInstalledVersion = async (version, release = repaired.release) => {
      await fs.writeFile(installRecord, JSON.stringify({ ...repaired, version, release }));
      await fs.writeFile(registration, JSON.stringify({ root: data, port: repaired.port, label: repaired.label,
        entry: path.join(release, 'bridge', 'doubao-server.js') }));
      await fs.writeFile(activity + '.health', JSON.stringify({ product: 'vizzie-deskmate', connected: true, version }));
    };
    const laterVersion = '9.9.9';
    await setInstalledVersion(laterVersion);
    const newer = await setupAgent();
    assert.deepEqual(newer.connector, { phase: 'ready', version: laterVersion, existing: true });
    await assert.rejects(run(process.execPath, [path.join(source, 'scripts/install-doubao.mjs'), 'update'],
      { env, timeout: 10000 }), { stderr: /本机已是更新版本/ });
    assert.equal(await fs.readFile(activity, 'utf8'), activityBefore);

    const earlierVersion = '0.1.0';
    const earlierRelease = path.join(path.dirname(repaired.release), earlierVersion + '-fixture');
    await fs.cp(repaired.release, earlierRelease, { recursive: true });
    const current = path.join(base, 'current');
    await fs.unlink(current);
    await fs.symlink(earlierRelease, current, process.platform === 'win32' ? 'junction' : 'dir');
    await setInstalledVersion(earlierVersion, earlierRelease);
    const failedUpdate = await setupAgent({ TEST_UPDATE_FAILURE_VERSION: manifest.version }, 1);
    assert.deepEqual(failedUpdate.connector, { phase: 'failed', issue: 'update', version: earlierVersion, requiredVersion: manifest.version });
    assert.deepEqual(failedUpdate.agent, { phase: 'ready' });
    assert.equal(failedUpdate.approved, undefined);
    const restored = JSON.parse(await fs.readFile(installRecord, 'utf8'));
    assert.equal(restored.version, earlierVersion);
    assert.equal(restored.release, earlierRelease);

    const updated = await setupAgent();
    assert.deepEqual(updated.connector, { phase: 'ready', version: manifest.version, existing: false });
    assert.equal(updated.approved, true);
    assert.deepEqual(updated.knowledge, reused.knowledge);
    const afterUpdate = await fs.readFile(activity, 'utf8');
    assert.deepEqual(await setupAgent(), reused);
    assert.equal(await fs.readFile(activity, 'utf8'), afterUpdate);
    assert.equal(await fs.readFile(path.join(data, 'task-fixture'), 'utf8'), 'retained');
  });

  nativeReady = false;
  const rollback = await setupAgent({ TEST_TEAM_RESTART_FAILURE: 'yes' });
  assert.equal(rollback.approved, true);
  assert.equal(rollback.connector.phase, 'ready');
  assert.deepEqual(rollback.knowledge, { phase: 'failed', issue: 'restart' });
  await assert.rejects(fs.stat(providerConfig), { code: 'ENOENT' });

  const unrecovered = await setupAgent({ TEST_TEAM_RESTART_FAILURE: 'rollback' }, 1);
  assert.equal(unrecovered.approved, undefined);
  assert.deepEqual(unrecovered.connector, { phase: 'failed', issue: 'restart_recovery' });
  assert.deepEqual(unrecovered.knowledge, { phase: 'failed', issue: 'restart_recovery' });
  await assert.rejects(fs.stat(providerConfig), { code: 'ENOENT' });
  await fs.writeFile(activity + '.health', JSON.stringify({ product: 'vizzie-deskmate', connected: true, version: manifest.version }));

  managed = true;
  const restricted = await setupAgent();
  assert.equal(restricted.approved, true);
  assert.equal(restricted.connector.phase, 'ready');
  assert.deepEqual(restricted.knowledge, { phase: 'failed', issue: 'permission' });
  knowledgeIssue = 'login';
  const login = await setupAgent();
  assert.equal(login.approved, true);
  assert.deepEqual(login.knowledge, { phase: 'failed', issue: 'login' });
  knowledgeIssue = null;
  nativeReady = true;
  const unavailableVersion = await setupAgent(undefined, 0, ['--skill-version', '0.3.4']);
  assert.deepEqual(unavailableVersion.knowledge, { phase: 'failed', issue: 'outdated', source: 'native', version: '0.3.2',
    latestVersion: '0.3.3', minimumVersion: '0.3.4' });
  const installed = await setupAgent(undefined, 0, requireUpdatedSkills);
  assert.deepEqual(installed.knowledge, { phase: 'ready', source: 'managed', version: '0.3.3' });
  const activityAfter = await fs.readFile(activity, 'utf8');
  assert.deepEqual(await setupAgent(), installed);
  assert.equal(await fs.readFile(activity, 'utf8'), activityAfter);
  await assert.rejects(fs.stat(clipboard), { code: 'ENOENT' });
});

test('only one service mutation can hold the OS lock and failure releases it',async()=>{
  const reservation=net.createServer();await new Promise(r=>reservation.listen(0,'127.0.0.1',r));const port=reservation.address().port-1;await new Promise(r=>reservation.close(r));
  let release,ready;const entered=new Promise(r=>ready=r);const first=withServiceLock(port,async()=>{ready();await new Promise(r=>release=r);throw Error('installation failed');});
  await entered;let mutated=false;await assert.rejects(withServiceLock(port,()=>{mutated=true;}),/已有维护操作/);assert.equal(mutated,false);
  release();await assert.rejects(first,/installation failed/);await withServiceLock(port,()=>{mutated=true;});assert.equal(mutated,true);
});

test('only a completed per-user Python runtime is exposed to the agent', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'VD Python fixture '));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runtime = path.join(root, 'python');
  const venv = path.join(runtime, 'environments', 'env-Abc123', 'venv');
  const binary = path.join(venv, ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  await fs.mkdir(path.dirname(binary), { recursive: true });
  await fs.writeFile(binary, '', { mode: 0o700 });
  assert.equal(await installedPython(root), null);

  const marker = path.join(runtime, 'current.json');
  const record = environment => JSON.stringify({ environment, requirementsHash: 'a'.repeat(64) });
  await fs.writeFile(marker, record('../external'));
  assert.equal(await installedPython(root), null);
  await fs.writeFile(marker, record('env-Abc123'));
  assert.equal(await installedPython(root), binary);
  await fs.rm(binary);
  assert.equal(await installedPython(root), null);
});

test('prepared Python becomes visible only after activation, and the existing immediate API still reuses it', {
  skip:process.platform === 'win32',
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'vd-python-stage-'));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const systemPython = path.join(root,'python-fixture');
  const requirements = path.join(root,'requirements.txt');
  await fs.writeFile(requirements,'Pillow==1.2.3\nnumpy==2.3.4\n');
  await fs.writeFile(systemPython,`#!${process.execPath}
    const fs = require('node:fs'), path = require('node:path');
    const args = process.argv.slice(2);
    if (args.includes('venv')) {
      const bin = path.join(args.at(-1),'bin');
      fs.mkdirSync(bin,{recursive:true});
      fs.copyFileSync(__filename,path.join(bin,'python'));
    } else if (args.some(arg => arg.includes('sys.implementation.name'))) {
      console.log(JSON.stringify(['cpython',3,13,process.arch === 'arm64' ? 'arm64' : 'x86_64',false]));
    }
  `,{mode:0o700});
  const staged = await stagePythonRuntime(root,requirements,{candidates:[systemPython]});
  assert.equal(await installedPython(root),null);
  await staged.activate();
  assert.equal(await installedPython(root),staged.binary);
  assert.equal(await preparePythonRuntime(root,requirements,{candidates:[]}),staged.binary);
});

test('one-click update waits for old and new busy replies, but refuses other maintenance owners', async t => {
  const { createServer } = await import('node:http');
  const { acquireMaintenance } = await import('../scripts/doubao-service.js');
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-wait-'));
  t.after(() => fs.rm(data, {recursive:true, force:true}));
  await fs.writeFile(path.join(data,'pairing-token'), 'local-test-token');
  let count = 0, foreign = false, waits = 0, releases = 0;
  const server = createServer(async (req,res) => {
    const json = (status, body) => { res.writeHead(status, {'content-type':'application/json'}); res.end(JSON.stringify(body)); };
    if (req.url === '/health') return json(200,{product:'vizzie-deskmate'});
    assert.equal(req.headers.authorization, 'Bearer local-test-token');
    let text = ''; for await (const bytes of req) text += bytes;
    const body = JSON.parse(text);
    if (body.active === false) { releases++; return json(200,{maintenance:false}); }
    if (foreign) return json(409,{error:'另一个维护操作正在进行，请稍后重试。'});
    count++;
    if (count === 1) return json(409,{error:'仍有豆包任务运行，请完成或在 VD 终止后重试。'});
    if (count === 2) return json(409,{code:'active_tasks',error:'有任务等待授权'});
    json(200,{maintenance:true,instanceId:'test'});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const release = await acquireMaintenance(data, server.address().port, {onWaiting:() => waits++});
  assert.equal(waits,1); assert.equal(count,3);
  await release(); assert.equal(releases,1);
  foreign = true;
  await assert.rejects(acquireMaintenance(data, server.address().port, {onWaiting:() => waits++}), /另一个维护操作/);
  assert.equal(waits,1);
});

test('first upgrade from a legacy service releases maintenance during the grace period and rechecks', async t => {
  const { createServer } = await import('node:http');
  const { acquireMaintenance } = await import('../scripts/doubao-service.js');
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-idle-'));
  t.after(() => fs.rm(data, {recursive:true, force:true}));
  await fs.writeFile(path.join(data,'pairing-token'), 'fixture');
  let reads = 0, releases = 0, waits = 0;
  const server = createServer(async (req,res) => {
    const send = value => res.end(JSON.stringify(value));
    if (req.url === '/health') return send({product:'vizzie-deskmate'});
    assert.equal(req.headers.authorization, 'Bearer fixture');
    if (req.url === '/chats') {
      assert.equal(releases, reads);
      reads++;
      return send([{state:'idle', updatedAt:Date.now()}, {state:'done', updatedAt:Date.now() - (reads < 3 ? 29900 : 30000)}]);
    }
    let text = ''; for await (const bytes of req) text += bytes;
    if (JSON.parse(text).active === false) { releases++; return send({maintenance:false}); }
    send({maintenance:true,instanceId:'legacy'});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const release = await acquireMaintenance(data, server.address().port, {update:true, onWaiting:() => waits++});
  assert.deepEqual([reads, releases, waits], [3, 2, 1]);
  await release();
  assert.equal(releases, 3);
});

async function registerFixture(record) {
  await fs.mkdir(record.data,{recursive:true});
  await fs.writeFile(path.join(record.data,'service-installation.json'),JSON.stringify({
    root:record.data,port:record.port,label:record.label,entry:path.join(record.release,'bridge','doubao-server.js'),
  }));
}

test('a failed first start unregisters the service before removing its entry point', async t => {
  const { activateInstallation } = await import('../scripts/doubao-activation.mjs');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-first-start-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const next = { release: path.join(base, 'new'), data: path.join(base, 'data'), port: 41234,
    label: 'com.vizzie.deskmate.doubao.test', binary: path.join(base, 'cli'), version: '0.2.20' };
  const panel = path.join(next.release, 'public-doubao');
  await fs.mkdir(panel, { recursive: true });
  for (const file of ['code.js', 'index.html', 'manifest.json']) await fs.writeFile(path.join(panel, file), file);
  const actions = [];
  const marker = path.join(base, 'installation.json');
  const service = async (action, opts) => {
    actions.push(action);
    await opts.onSwitch?.();
    if (action === 'install') throw Error('health check failed');
    if (action === 'uninstall') {
      assert.equal(opts.label, next.label);
      assert.equal(JSON.parse(await fs.readFile(marker)).release, next.release);
    }
  };
  const options = { base, previous: null, next, prepareRuntime: async () => {} };
  await assert.rejects(activateInstallation(options, service), /health check failed/);
  assert.deepEqual(actions, ['stop', 'install', 'uninstall']);
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
  actions.length = 0;
  await assert.rejects(activateInstallation({ ...options, prepareRuntime: async () => ({
    activate() { throw Error('runtime failed'); },
  }) }, service), /runtime failed/);
  assert.deepEqual(actions, ['stop']);
});

test('a failed connector activation restores the previous service, pointers, development panel and Python marker', async t => {
  const { activateInstallation } = await import('../scripts/doubao-activation.mjs');
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-switch-'));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const data = path.join(base,'custom-data');
  const original = {release:path.join(base,'old'),binary:path.join(base,'old-cli'),data,port:41234,label:'com.vizzie.deskmate.doubao.test',version:'0.2.14'};
  const next = {...original,release:path.join(base,'new'),version:'0.2.15'};
  const pointer = path.join(base,'current');
  const marker = path.join(base,'installation.json');
  const runtime = path.join(data,'python','current.json');
  const files = ['code.js','index.html','manifest.json'];
  for (const dir of [original.release,path.join(next.release,'public-doubao'),path.join(base,'figma'),path.dirname(runtime)]) {
    await fs.mkdir(dir,{recursive:true});
  }
  for (const name of files) {
    await fs.writeFile(path.join(base,'figma',name), 'old ' + name);
    await fs.writeFile(path.join(next.release,'public-doubao',name), 'new ' + name);
  }
  await fs.writeFile(runtime,'existing runtime');
  await fs.writeFile(marker,JSON.stringify(original));
  await fs.symlink(original.release,pointer,process.platform === 'win32' ? 'junction' : 'dir');
  await registerFixture(original);
  const state = [];
  const options = {base,previous:original,next,repair:false,waitForTasks:true,
    onPhase:phase => state.push(phase), prepareRuntime:async () => ({activate:() => fs.writeFile(runtime,'new runtime')})};
  let discarded = false, stopped = false;
  await assert.rejects(activateInstallation({...options,
    prepareRuntime:async () => ({
      activate:() => assert.fail('a withdrawn release must never activate the runtime'),
      discard:async () => { discarded = true; },
    }),
    confirmRelease:async () => {
      assert.equal(await fs.readFile(runtime,'utf8'),'existing runtime');
      throw Object.assign(Error('withdrawn'),{updateError:'release_changed'});
    },
  }, async (action,opts) => {
    assert.equal(action,'stop');
    opts.onWaiting();
    await opts.onSwitch();
    stopped = true;
  }),{updateError:'release_changed'});
  assert.deepEqual(state,['waiting']); state.length = 0;
  assert.equal(stopped,false); assert.equal(discarded,true);
  await assert.rejects(fs.stat(path.join(base,'pending-activation.json')),{code:'ENOENT'});
  assert.deepEqual(JSON.parse(await fs.readFile(marker)),original);
  const operations = [];
  const service = async (action,opts) => {
    operations.push([action,opts.expectedVersion]);
    if (action === 'stop') { opts.onWaiting(); await opts.onSwitch(); return; }
    if (opts.releaseDirectory === next.release) {
      assert.equal(opts.expectedVersion,next.version);
      assert.equal(await fs.realpath(pointer),await fs.realpath(next.release));
      throw Error('service failed its version check');
    }
    assert.equal(opts.releaseDirectory,original.release); assert.equal(opts.expectedVersion,original.version);
    assert.equal(await fs.realpath(pointer),await fs.realpath(original.release));
    assert.deepEqual(JSON.parse(await fs.readFile(marker)),original);
    assert.equal(await fs.readFile(runtime,'utf8'),'existing runtime');
    for (const name of files) assert.equal(await fs.readFile(path.join(base,'figma',name),'utf8'), 'old ' + name);
    return {health:{product:'vizzie-deskmate',connected:true,version:original.version}};
  };
  await assert.rejects(activateInstallation(options,service), {updateError:'restored'});
  assert.deepEqual(state,['waiting','installing']);
  assert.deepEqual(operations,[['stop',undefined],['install',next.version],['install',original.version]]);
  state.length = 0;
  const healthy = await activateInstallation(options, async (action,opts) => {
    if (action === 'stop') { await opts.onSwitch(); return; }
    return {health:{product:'vizzie-deskmate',connected:true,version:opts.expectedVersion}};
  });
  assert.equal(healthy.health.version,next.version);
  assert.deepEqual(state,['installing']);
  assert.deepEqual(JSON.parse(await fs.readFile(marker)),next);
  assert.equal(await fs.realpath(pointer),await fs.realpath(next.release));
  await assert.rejects(activateInstallation(options, () => assert.fail('stale installer must not touch the service')), /另一项安装/);
  await assert.rejects(activateInstallation({...options,previous:next,next:original}, () => assert.fail('downgrade')), /本机已是更新版本/);
});

test('a delayed update cannot recreate an uninstalled service or replace a different registration', async t => {
  const { activateInstallation } = await import('../scripts/doubao-activation.mjs');
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'vd-uninstalled-'));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const previous = {version:'0.2.14',label:'com.vizzie.deskmate.doubao.test',data:path.join(base,'data'),
    release:path.join(base,'versions','old'),port:41234,binary:process.execPath};
  await fs.writeFile(path.join(base,'installation.json'),JSON.stringify(previous));
  const next = {...previous,version:'0.2.15',release:path.join(base,'versions','new')};
  const attempt = () => activateInstallation({base,previous,next,waitForTasks:true,
    prepareRuntime:() => assert.fail('no changes after uninstall')}, () => assert.fail('must not restart a service'));
  await assert.rejects(attempt(),{updateError:'uninstalled'});
  await registerFixture({...previous,release:path.join(base,'another-install')});
  await assert.rejects(attempt(),/另一份安装/);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(base,'installation.json'))),previous);
});

test('an interrupted update recovers the old registration and installation on the next launch', async t => {
  const { execFileSync } = await import('node:child_process');
  const { recoverPendingActivation } = await import('../scripts/doubao-activation.mjs');
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'vd-interrupted-install-'));
  t.after(() => fs.rm(base,{recursive:true,force:true}));
  const previous = {release:path.join(base,'old'),binary:process.execPath,data:path.join(base,'data'),port:44400,
    label:'com.vizzie.deskmate.doubao.test',version:'0.2.14'};
  const next = {...previous,release:path.join(base,'new'),version:'0.2.15'};
  await fs.mkdir(previous.release);
  await fs.mkdir(path.join(next.release,'public-doubao'),{recursive:true});
  await fs.mkdir(path.join(base,'figma'));
  for (const name of ['manifest.json','code.js','index.html']) {
    await fs.writeFile(path.join(next.release,'public-doubao',name),'new panel');
    await fs.writeFile(path.join(base,'figma',name),'old panel');
  }
  await fs.symlink(previous.release,path.join(base,'current'),process.platform === 'win32' ? 'junction' : 'dir');
  await fs.writeFile(path.join(base,'installation.json'),JSON.stringify(previous));
  await registerFixture(previous);
  const child = `
    import { activateInstallation } from ${JSON.stringify(new URL('../scripts/doubao-activation.mjs', import.meta.url).href)};
    const options = JSON.parse(process.argv[1]);
    await activateInstallation({...options,waitForTasks:true,prepareRuntime:async()=>{},onPhase:()=>{}}, async (action,opts) => {
      if (action === 'stop') await opts.onSwitch();
      else process.exit(23);
    });
  `;
  assert.throws(() => execFileSync(process.execPath,['--input-type=module','-e',child,JSON.stringify({base,previous,next})]),{status:23});
  assert.equal(JSON.parse(await fs.readFile(path.join(base,'installation.json'))).version,next.version);
  // A user can explicitly uninstall after a worker crash, before repair
  // of its activation journal. Recovering must not register that service again.
  await fs.unlink(path.join(previous.data,'service-installation.json'));
  const guarded = {withServiceLock:(_port,work) => work({}), service:() => assert.fail('must stay uninstalled')};
  await assert.rejects(recoverPendingActivation(base,guarded,{automatic:true}),{updateError:'uninstalled'});
  await registerFixture(previous);
  let restored = false;
  await recoverPendingActivation(base, {
    withServiceLock: (port, work) => { assert.equal(port,previous.port); return work({port}); },
    service: async (action, opts) => {
      if (action === 'stop') return;
      assert.equal(opts.releaseDirectory,previous.release);
      assert.equal(opts.expectedVersion,previous.version);
      assert.equal(await fs.readFile(path.join(base,'figma','code.js'),'utf8'),'old panel');
      assert.equal(JSON.parse(await fs.readFile(path.join(base,'installation.json'))).version,previous.version);
      assert.equal(await fs.realpath(path.join(base,'current')),await fs.realpath(previous.release));
      restored = true;
    },
  });
  assert.equal(restored,true);
  await assert.rejects(fs.stat(path.join(base,'pending-activation.json')),{code:'ENOENT'});
});

test('isolated OS service rolls back a wrong version, then accepts the retried update', {
  skip: process.env.VIZZIE_TEST_UPDATER_OS !== '1' || !['darwin','win32'].includes(process.platform),
}, async t => {
  const { randomUUID, randomInt } = await import('node:crypto');
  const { service } = await import('../scripts/doubao-service.js');
  const { activateInstallation } = await import('../scripts/doubao-activation.mjs');
  // The OS service needs consecutive ports. Probe both below the usual
  // ephemeral range so other tests' outbound connections do not take the lock.
  let port;
  for (let attempt = 0; attempt < 24; attempt++) {
    const candidate = randomInt(20000,40000);
    const probes = [net.createServer(),net.createServer()];
    try {
      for (const [index,probe] of probes.entries()) {
        await new Promise((resolve,reject) => {
          probe.once('error',reject);
          probe.listen(candidate + index,'127.0.0.1',resolve);
        });
      }
      port = candidate;
      break;
    } catch (error) { if (error.code !== 'EADDRINUSE') throw error; }
    finally {
      await Promise.all(probes.filter(probe => probe.listening).map(probe => new Promise(resolve => probe.close(resolve))));
    }
  }
  assert.ok(port,'a free loopback port pair is required for this fixture');
  const base = await fs.mkdtemp(path.join(os.tmpdir(),'vd-os-update-'));
  const data = path.join(base,'data');
  const label = 'com.vizzie.deskmate.doubao.audit-' + randomUUID();
  const opts = {root:data,port,label,binary:process.execPath};
  t.after(async () => {
    await service('uninstall',opts);
    await fs.rm(base,{recursive:true,force:true});
  });
  await fs.mkdir(data,{recursive:true});
  await fs.writeFile(path.join(data,'pairing-token'),'fixture',{mode:0o600});
  const localSkillPackage = path.join(data, 'skill-package');
  await fs.writeFile(localSkillPackage, 'obsolete\nmalformed\n', { mode: 0o600 });
  const before = {release:path.join(base,'old'),binary:process.execPath,data,port,label,version:'0.2.14'};
  const after = {...before,release:path.join(base,'new'),version:'0.2.15'};
  async function makeRelease(record,reported) {
    const bridge = path.join(record.release,'bridge');
    const panel = path.join(record.release,'public-doubao');
    await fs.mkdir(bridge,{recursive:true});
    await fs.mkdir(panel,{recursive:true});
    for (const name of ['manifest.json','code.js','index.html']) await fs.writeFile(path.join(panel,name),record.version);
    await fs.writeFile(path.join(bridge,'doubao-server.js'), `
      const http = require('node:http'), fs = require('node:fs'), path = require('node:path');
      const root = process.env.VIZZIE_DOUBAO_DATA;
      http.createServer(async (req,res) => {
        function send(status, body) { res.writeHead(status,{'content-type':'application/json'}); res.end(JSON.stringify(body)); }
        if (req.url === '/health') return send(200,{product:'vizzie-deskmate',connected:true,version:${JSON.stringify(reported)}});
        if (req.headers.authorization !== 'Bearer fixture') return send(401,{});
        if (req.url === '/chats') return send(200,[]);
        let input = ''; for await (const chunk of req) input += chunk;
        if (JSON.parse(input).active === false) return send(200,{maintenance:false});
        if (fs.existsSync(path.join(root,'busy'))) return send(409,{code:'active_tasks'});
        send(200,{maintenance:true,instanceId:'fixture'});
      }).listen(Number(process.env.VIZZIE_DOUBAO_PORT),'127.0.0.1');
    `);
  }
  const activate = (previous,next,onPhase=()=>{}) => withServiceLock(port,maintenanceGuard => activateInstallation({
    base,previous,next,maintenanceGuard,waitForTasks:!!previous,onPhase,prepareRuntime:async()=>{},
  },service));
  await makeRelease(before,before.version);
  assert.equal((await activate(null,before)).health.version,before.version);
  await makeRelease(after,'0.0.0');
  const busy = path.join(data,'busy');
  await fs.writeFile(busy,'waiting_permission');
  const phases = [];
  await assert.rejects(activate(before,after,phase => {
    phases.push(phase);
    if (phase === 'waiting') void fs.unlink(busy);
  }),/已恢复原版本/);
  assert.deepEqual(phases,['waiting','installing']);
  assert.equal((await service('status',opts)).health.version,before.version);
  assert.equal(JSON.parse(await fs.readFile(path.join(base,'installation.json'))).version,before.version);
  await makeRelease(after,after.version);
  assert.equal((await activate(before,after)).health.version,after.version);
  assert.equal(await fs.readFile(localSkillPackage, 'utf8'), 'obsolete\nmalformed\n');
});

test('the installer frees an unpublished candidate on disk or npm failure and preserves recorded or uncertain candidates', {
  skip: !((process.platform==='darwin'&&process.arch==='arm64')||(process.platform==='win32'&&process.arch==='x64')),
},async t=>{
  const {createHash}=await import('node:crypto');
  const {spawnSync}=await import('node:child_process');
  const fixture=await fs.mkdtemp(path.join(os.tmpdir(),'vd-clean-candidate-'));
  t.after(()=>fs.rm(fixture,{recursive:true,force:true}));
  const source=path.join(fixture,'package'),base=path.join(fixture,'installed'),versions=path.join(base,'versions');
  for(const relative of ['scripts/install-doubao.mjs','scripts/setup/prepared-runtime.mjs','scripts/doubao-activation.mjs','scripts/doubao-service.js','bridge/doubao-command.js',
    'bridge/doubao-python.js','bridge/doubao-update-login.js','bridge/doubao-update-issues.js','bridge/doubao-update-proof.js','src/doubao-updates.js']){
    const target=path.join(source,relative);await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.copyFile(new URL('../'+relative,import.meta.url),target);
  }
  await fs.writeFile(path.join(source,'package.json'),'{"type":"module"}');
  const payload='private-fixture',file='input.txt';
  await fs.writeFile(path.join(source,file),payload);
  await fs.writeFile(path.join(source,'release.json'),JSON.stringify({product:'vizzie-deskmate-doubao',version:'9.1.2',
    files:{[file]:createHash('sha256').update(payload).digest('hex')}}));
  for(const name of ['old','pending'])await fs.mkdir(path.join(versions,name),{recursive:true});
  const marker=path.join(base,'installation.json'),pending=path.join(base,'pending-installation.json');
  const original=JSON.stringify({release:path.join(versions,'old'),version:'9.1.1',data:path.join(base,'data')});
  const saved=JSON.stringify({release:path.join(versions,'pending')});
  await fs.writeFile(marker,original);await fs.writeFile(pending,saved);
  const preload=path.join(fixture,'inject.mjs');
  await fs.writeFile(preload,`
    import fs from 'node:fs/promises'; import path from 'node:path';
    import cp from 'node:child_process'; import {syncBuiltinESMExports} from 'node:module';
    const mode=process.env.VD_FIXTURE_FAILURE;
    if(mode==='npm') {
      cp.execFileSync=()=>{throw Object.assign(Error('private npm output'),{stderr:'npm error code ENOSPC\\n'});};
      syncBuiltinESMExports();
    } else fs.copyFile=async(from,to)=>{
      const pending=path.join(process.env.VIZZIE_INSTALL_ROOT,'pending-installation.json');
      if(mode==='published') await fs.writeFile(pending,JSON.stringify({release:path.dirname(to)}));
      if(mode==='unknown') await fs.writeFile(pending,'partial');
      throw Object.assign(Error('private errno detail'),{code:'ENOSPC'});
    };
  `);
  const env={...process.env,npm_config_cache:path.join(fixture,'npm-cache'),VIZZIE_DOUBAO_DATA:path.join(base,'data'),VIZZIE_INSTALL_ROOT:base,
    VIZZIE_UPDATE_WAIT:'1',VIZZIE_DOUBAO_SERVICE_LABEL:'com.vizzie.deskmate.candidate-test'};
  for(const mode of ['copy','npm','published','unknown']){
    await fs.writeFile(pending,saved);
    const before=await fs.readdir(versions);
    const result=spawnSync(process.execPath,['--import',preload,path.join(source,'scripts','install-doubao.mjs'),'update'],{
      env:{...env,VD_FIXTURE_FAILURE:mode},encoding:'utf8',timeout:10000,
    });
    assert.equal(result.status,1);
    assert.deepEqual(JSON.parse(result.stdout),{updateError:'disk_full'});
    assert.doesNotMatch(result.stderr,/private/);
    assert.equal(await fs.readFile(marker,'utf8'),original);
    const added=(await fs.readdir(versions)).filter(file=>!before.includes(file));
    if(mode==='copy'||mode==='npm')assert.deepEqual(added,[]);
    else {
      assert.equal(added.length,1);
      if(mode==='published')assert.equal(JSON.parse(await fs.readFile(pending)).release,path.join(versions,added[0]));
    }
  }
});

test('a missing shell launcher reuses the verified user runtime without reinstalling a running CLI', async t => {
  const { ensureCliRuntime } = await import('../scripts/install-doubao.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'vd-cli-'));
  t.after(() => fs.rm(root, {recursive:true,force:true}));
  let installs = 0, checked = 0;
  const runtime = { appRoot: () => root, checkCurrent(dir) { assert.equal(dir, root); checked++; } };
  const install = () => { installs++; };
  await ensureCliRuntime(runtime, install);
  assert.equal(installs, 1);
  await fs.mkdir(path.join(root, 'current'));
  await ensureCliRuntime(runtime, install);
  assert.equal(checked, 1);
  runtime.checkCurrent = () => { throw Error('invalid runtime'); };
  await assert.rejects(ensureCliRuntime(runtime, install), /invalid runtime/);
  assert.equal(installs, 1);
});

test('first login overlaps staging and releases the candidate only after account verification', async () => {
  const { prepareDuringLogin } = await import('../scripts/install-doubao.mjs');
  let finish, started = false, discarded = 0;
  const runtime = { discard: async () => { discarded++; } };
  const stage = () => new Promise(resolve => { started = true; finish = () => resolve(runtime); });
  const login = async () => { assert.equal(started, true); finish(); };
  assert.equal(await prepareDuringLogin(stage, login, () => true), runtime);
  assert.equal(discarded, 0);
  await assert.rejects(prepareDuringLogin(stage, login, () => false), { loginFailed: true });
  await assert.rejects(prepareDuringLogin(stage, async () => { finish(); throw Error('cancelled'); },
    () => assert.fail('cancelled login was accepted')), { loginFailed: true });
  assert.equal(discarded, 2);
  await assert.rejects(prepareDuringLogin(async () => { throw Error('stage failed'); }, async () => {}, () => true), /stage failed/);
});

test('the macOS installer and the live ACP handshake use the same CLI baseline', async ()=>{
  const {macCliBaseline,requireCompatibleCli}=await import('../bridge/doubao-command.js');
  const runtime=JSON.parse(await fs.readFile(new URL('../scripts/agent-runtime/package.json',import.meta.url)));
  assert.equal(runtime.dependencies['@bytedance/doubao-cli'],macCliBaseline);
  assert.equal(macCliBaseline,'2.41.1');
  for(const v of ['2.39.2','2.41.0',undefined,'2.41.1-beta'])
    assert.throws(()=>requireCompatibleCli(v,'darwin'),{issue:'doubao_upgrade'});
  for(const v of ['2.41.1','2.41.10','2.100.0','3.0.0'])requireCompatibleCli(v,'darwin');
  requireCompatibleCli('2.39.2','win32');
});
