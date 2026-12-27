import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { cliBaseline, doubaoCommand, requireCompatibleCli } from '../bridge/doubao-command.js';
import { prepareCli, waitForCli } from '../scripts/doubao-cli.mjs';

test('Windows shims, direct launchers and macOS npm links use managed Node without a shell', () => {
  const win = 'C:\\Users\\A B\\npm\\node_modules\\@bytedance\\doubao-cli\\scripts\\run.cjs';
  const mac = '/fixture/node_modules/@bytedance/doubao-cli/scripts/run.cjs';
  const binary = '/fixture/bin/doubao';
  const args = ['acp', 'serve'];
  for (const [platform, file, launcher] of [
    ['win32', 'C:\\Users\\A B\\npm\\doubao.cmd', win],
    ['win32', win, win],
    ['darwin', binary, mac],
  ]) {
    const node = platform === 'win32' ? 'C:\\managed\\node.exe' : '/fixture/managed/node';
    const options = { platform, node, exists: p => p === launcher || p === binary, realpath: () => launcher };
    assert.deepEqual(doubaoCommand(file, args, options), { file: node, args: [launcher, ...args] });
  }
  const other = { platform: 'darwin', exists: () => true, realpath: () => '/other/file' };
  assert.deepEqual(doubaoCommand(binary, args, other), { file: binary, args });
  assert.throws(() => doubaoCommand('C:\\other\\doubao.cmd', [], { platform: 'win32', exists: () => false }), /官方/);
});

function fixture() {
  const state = { now: 0, version: '2.39.2', calls: [] };
  const clock = { now: () => state.now, sleep: ms => { state.now += ms; } };
  const runtime = {
    binary: 'fixture',
    current: () => state.version,
    busy: () => false,
    stage: () => state.calls.push('stage'),
    install() {
      state.calls.push('install');
      state.version = cliBaseline;
    },
  };
  const prepare = (options = {}) => prepareCli(path.resolve('.'), null, {
    clock,
    launcher: () => runtime,
    version: () => state.version,
    features: () => state.calls.push('features'),
    connect: () => state.calls.push('handshake'),
    ...options,
  });
  return { state, clock, runtime, prepare };
}

test('upgrade older runtimes and reuse the pinned version or newer', async () => {
  for (const [version, upgrade] of [
    ['2.39.2', true], ['2.41.1', true], ['2.42.0', true], ['2.42.1', false], ['2.42.2', false],
  ]) {
    const { state, prepare } = fixture();
    state.version = version;
    const cli = await prepare();
    assert.equal(cli.needsInstall, upgrade, version);
    await cli.activate({ cwd: '.' });
    assert.equal(state.version, upgrade ? '2.42.1' : version);
    assert.deepEqual(state.calls, [...(upgrade ? ['stage', 'install'] : []), 'features', 'handshake']);
  }
});

test('an unreadable runtime never grants the installer access, and contention is bounded', async () => {
  const { runtime, clock, state } = fixture();
  const wait = () => waitForCli(runtime, clock);
  runtime.busy = () => true;
  await assert.rejects(wait(), { issue: 'cli_busy' });
  assert.equal(state.now, 10000);
  runtime.busy = () => { state.version = '9.9.9'; return true; };
  assert.equal(await wait(), false);
  assert.equal(state.now, 10250);
  state.version = '2.39.2';
  runtime.busy = () => null;
  await assert.rejects(wait(), { issue: 'cli_unknown' });
  const unreadable = () => { throw Error('unreadable'); };
  runtime.busy = unreadable;
  await assert.rejects(wait(), { issue: 'cli_unknown' });
  runtime.busy = () => false;
  runtime.current = unreadable;
  await assert.rejects(wait(), { issue: 'cli_unknown' });
});

test('prepare once, wait for natural release, then verify the live ACP without reinstalling', async () => {
  const { state, runtime, prepare } = fixture();
  runtime.busy = () => state.now < 5025;
  const cli = await prepare();
  assert.deepEqual(state.calls, ['stage']);
  await cli.activate({ cwd: '.', beforeInstall: () => state.calls.push('idle') });
  assert.equal(state.now, 5250);
  assert.deepEqual(state.calls, ['stage', 'idle', 'install', 'features', 'handshake']);
  for (const [reported, issue] of [['2.41.1', 'cli_busy'], [undefined, 'cli_unknown']]) {
    state.calls.length = 0;
    const retry = await prepare({ connect: () => requireCompatibleCli(reported) });
    await assert.rejects(retry.activate({ cwd: '.' }), { issue });
    assert.deepEqual(state.calls, ['features']);
  }
});

test('a CLI that changed or disappeared during the idle check cannot be replaced', async () => {
  for (const version of ['9.9.9', undefined]) {
    const { state, prepare } = fixture();
    const cli = await prepare();
    const activation = cli.activate({ beforeInstall: () => { state.version = version; } });
    if (version) await activation;
    else await assert.rejects(activation, { issue: 'cli_unknown' });
    assert.deepEqual(state.calls, version ? ['stage', 'features', 'handshake'] : ['stage']);
  }
});

test('an unreadable lock after a failed install remains unknown', async () => {
  const { runtime, prepare } = fixture();
  runtime.install = () => {
    runtime.busy = () => null;
    throw Error('installation failed');
  };
  const cli = await prepare({ version: assert.fail, features: assert.fail });
  await assert.rejects(cli.activate({}), { issue: 'cli_unknown' });
});

test('revalidate managed launchers under the durable candidate Node before execution', async () => {
  const base = path.resolve('fixture');
  const node = path.join(base, 'runtimes', 'candidate', 'node');
  const launcher = version => path.join(base, 'cli-launchers', version, 'package', 'scripts', 'run.cjs');
  const binary = launcher('new');
  const verify = value => assert.equal(value, binary);
  const cli = await prepareCli(base, launcher('prior'), {
    node,
    launcher(root, runtime) {
      assert.equal(root, base);
      assert.equal(runtime, node);
      return { binary, current: () => cliBaseline };
    },
    features: verify,
    version(value) {
      verify(value);
      return cliBaseline;
    },
    connect: verify,
  });
  await cli.activate({ cwd: base });
  assert.equal(cli.needsInstall, false);
});
