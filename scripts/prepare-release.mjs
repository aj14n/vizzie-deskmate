import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { VERSION, hasNewerRelease } from '../bridge/doubao-version.js';
import {
  platforms,
  runtimeName,
  scriptName,
  validateCatalog,
  releaseAssets,
  verifyAsset,
} from '../bridge/doubao-update-proof.js';
import { bootstrapFiles } from '../src/doubao-bootstrap.js';
import {
  assertPublicBuildEnvironment,
  checkBuild,
  git,
  readPanel,
  writeArtifactDirectory,
} from './figma-prepare.mjs';
import { connectorArchive, connectorArchiveName } from './package-doubao.mjs';
import { buildNodeArchive, nodeExecutableSha256, nodeVersion } from './package-node.mjs';
import { json, sha256 } from './release-archive.mjs';
import { catalogName } from './verify-release.mjs';

const root = path.resolve(import.meta.dirname, '..');
export { catalogName };

export function releaseFloor(previous, kind, version = VERSION) {
  if (!['ordinary', 'forced'].includes(kind)) throw Error('请指定普通或强制更新。');
  if (!previous) {
    if (version !== '0.2.27') throw Error('缺少上次核准清单，不能重置最低版本。');
    return version;
  }
  validateCatalog(previous);
  if (!hasNewerRelease(previous.version, version)) throw Error('只允许发布更高版本。');
  return kind === 'forced' ? version : previous.minSupportedVersion;
}

export async function releaseFiles(
  commit,
  { previous, kind = 'ordinary', connector = connectorArchive, runtime = buildNodeArchive } = {}
) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error('构建提交必须是完整的 40 位小写 Git 哈希。');
  const minSupportedVersion = releaseFloor(previous, kind);
  const files = {};
  function add(name, bytes) {
    files[name] = bytes;
    return { name, size: bytes.length, sha256: sha256(bytes) };
  }
  const record = {
    schema: 1,
    version: VERSION,
    minSupportedVersion,
    commit,
    connector: add(connectorArchiveName, await connector()),
    platforms: {},
    scripts: {},
  };
  for (const platform of platforms) {
    const { bytes, executableSha256 } = await runtime(platform);
    const archive = add(runtimeName(nodeVersion, platform), bytes);
    record.platforms[platform] = { ...archive, version: nodeVersion, executableSha256 };
    const script = scriptName(platform);
    record.scripts[platform] = add(script, Buffer.from(bootstrapFiles[script]));
  }
  files[catalogName] = json(validateCatalog(record));
  return files;
}

export function releaseChecksums(files, expected) {
  const record = JSON.parse(files[catalogName]);
  const assets = releaseAssets(record);
  const checksums = { [catalogName]: sha256(files[catalogName]) };
  if (
    record.version !== VERSION ||
    (expected &&
      (expected.commit !== record.commit ||
        releaseFloor(expected.previous, expected.kind) !== record.minSupportedVersion))
  )
    throw Error('标签、提交或最低版本与清单不匹配。');
  for (const platform of platforms) {
    const runtime = record.platforms[platform];
    if (
      runtime.version !== nodeVersion ||
      runtime.executableSha256 !== nodeExecutableSha256(platform)
    ) {
      throw Error('清单中的 Node 版本或执行文件摘要与锁定值不匹配。');
    }
  }
  for (const entry of assets) {
    const bytes = verifyAsset(entry, files[entry.name]);
    const script = bootstrapFiles[entry.name];
    if (script && !Buffer.from(script).equals(bytes)) throw Error('准备脚本不匹配：' + entry.name);
    checksums[entry.name] = entry.sha256;
  }
  if (Object.keys(files).some((name) => !Object.hasOwn(checksums, name)))
    throw Error('制品目录含清单之外的文件。');
  return checksums;
}

async function main(tag, kind = 'ordinary', prior) {
  assertPublicBuildEnvironment();
  if (tag !== 'v' + VERSION) throw Error('发布标签须为 v' + VERSION + '。');
  const commit = git('rev-parse', '--verify', '--end-of-options', 'refs/tags/' + tag + '^{commit}');
  if (
    git('rev-parse', 'HEAD') !== commit ||
    git('status', '--porcelain', '--untracked-files=all')
  ) {
    throw Error('请在与发布标签一致的干净工作树中准备制品。');
  }
  const previous = prior ? JSON.parse(await fs.readFile(prior, 'utf8')) : undefined;
  releaseFloor(previous, kind);
  // Release tags are tested locally. Build a fresh panel for the public artifact checks.
  if (process.env.GITHUB_ACTIONS === 'true') {
    execFileSync(process.execPath, ['scripts/build.js'], { cwd: root, stdio: 'inherit' });
  } else {
    checkBuild(root, { ...process.env, TZ: 'UTC' });
  }
  await readPanel(path.join(root, 'public-doubao'), { publicRelease: true });
  const files = await releaseFiles(commit, { previous, kind });
  const checksums = releaseChecksums(files, { commit, previous, kind });
  const dist = path.join(root, 'dist-doubao');
  await fs.mkdir(dist, { recursive: true });
  const directory = await writeArtifactDirectory(dist, tag, files);
  if (process.env.GITHUB_OUTPUT)
    await fs.appendFile(process.env.GITHUB_OUTPUT, 'checksums=' + JSON.stringify(checksums) + '\n');
  console.log(JSON.stringify({ tag, commit, directory, checksums }));
}

if (process.argv[1] === import.meta.filename) {
  main(...process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
