import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { hasStoredAsset, readStoredAsset, readFlags, readBoundedAsset, saveReplyAsset } from './doubao-assets.js';
import { MAX_EXPORT_BYTES } from './doubao-operation-contract.js';
import { doubaoReplies } from './doubao-reply.js';
import { validId } from './doubao-store.js';

// Keep the bound on paths inferred from model prose. Explicitly published files have already been checked.
const legacyPathLimit = 8;
const privateName = /^(?:[.$~]|assets$|node_modules$)|(?:^|[._ -])(?:auth|credentials?|secrets?|pairing|tokens?|passwd|passwords?|keychain|cookies?|id_rsa|id_dsa|id_ecdsa|id_ed25519|(?:api|private)[-_ ]?keys?)(?=$|[._ -])|\.(?:pem|key|p12|pfx|kdbx)$/i;
const digest = value => createHash('sha256').update(value).digest('hex');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

function candidateTurns(events, state) {
  return doubaoReplies(events, state).filter(turn =>
    turn.done && validId(turn.requestId) && turn.headers.some(row => row.role === 'user') && turn.fileReferences.length);
}

function latestReferences(turns) {
  const latest = new Map();
  for (const turn of turns) {
    for (const ref of turn.fileReferences) latest.set(pathKey(ref.path), turn.requestId);
  }
  return latest;
}

function* referencesFor(chat, turn, latest) {
  const paths = new Set();
  const saved = chat.replyFiles?.[turn.requestId];
  const records = new Map(saved?.map(file => [file.reference, file]));
  for (const [index, reference] of turn.fileReferences.entries()) {
    if (index >= legacyPathLimit && !reference.published) continue;
    const key = pathKey(reference.path);
    if (paths.has(key)) continue;
    paths.add(key);
    const recorded = records.get(index + 1);
    if (recorded?.retainedPath && recorded.retainedPath !== reference.path) continue;
    if (saved && !recorded || !saved && latest && latest.get(key) !== turn.requestId) continue;
    yield { index, reference, recorded };
  }
}

async function replyWorkspace(root, chat) {
  const expected = path.join(root, 'workspaces', chat.id);
  if (chat.cwd !== expected) return null;
  try {
    const resolved = path.join(await fs.realpath(root), 'workspaces', chat.id);
    return await fs.realpath(expected) === resolved ? resolved : null;
  } catch {
    return null;
  }
}

async function openReplyFile(chat, workspace, requestId, { reference, index, recorded }) {
  const name = reference.name;
  const relative = path.relative(chat.cwd, reference.path);
  if (!path.isAbsolute(reference.path) || path.resolve(chat.cwd, relative) !== reference.path
    || path.isAbsolute(relative) || relative.split(path.sep).some(part =>
      !part || part === '..' || privateName.test(part) || /[\\:\x00-\x1f\x7f]/.test(part))
    || path.basename(relative) !== name) return null;

  const target = path.join(workspace, relative);
  let handle;
  try {
    if (await fs.realpath(target) !== target) return null;
    handle = await fs.open(target, readFlags);
    const info = await handle.stat();
    const entry = await fs.lstat(target);
    if (!info.isFile() || info.nlink !== 1 || !info.size || info.size > MAX_EXPORT_BYTES || !entry.isFile()
      || info.dev !== entry.dev || info.ino !== entry.ino || await fs.realpath(target) !== target) return null;
    // Explicit files are captured before their position in the final reply is known.
    const position = recorded?.retainedPath && reference.published ? 0 : index;
    const id = digest(JSON.stringify([
      chat.id, requestId, position, relative, info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs,
    ]));
    if (recorded && recorded.id !== id) return null;
    const file = { id, name, bytes: info.size, reference: index + 1 };
    const opened = handle;
    handle = undefined;
    return { file, handle: opened, info };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

// Keep the original identity when retention fails, so a later edit cannot be
// served in its place. An explicit publication must succeed before acknowledging it.
async function capture(chat, opened, reference, required) {
  try {
    const bytes = await readBoundedAsset(opened.handle, opened.info, MAX_EXPORT_BYTES);
    if (!bytes) return null;
    try {
      const asset = await saveReplyAsset(chat, reference.name, bytes);
      return { ...opened.file, digest: asset.id, retainedPath: reference.path };
    } catch (error) {
      if (required) throw error;
      return { ...opened.file, digest: digest(bytes) };
    }
  } finally {
    await opened.handle.close();
  }
}

export async function verifyReplyFile(root, chat, requestId, file) {
  if (typeof file !== 'string' || !file || file.length > 4096) throw Error('请提供成品文件路径。');
  const absolute = path.resolve(chat.cwd, file);
  const reference = { name: path.basename(absolute), path: absolute };
  const directory = reference.name.length <= 160 && await replyWorkspace(root, chat);
  const opened = directory && await openReplyFile(chat, directory, requestId, { reference, index: 0 });
  const version = opened && await capture(chat, opened, reference, true);
  if (!version) throw Error('请提供本会话工作目录内有效的成品文件，单个文件不超过 64 MB。');
  return { ...reference, version };
}

export async function recordReplyFiles(root, chat, requestId, terminalState) {
  const events = chat.events.filter(event => event.requestId === requestId);
  const [turn] = candidateTurns(events, terminalState);
  const directory = turn && await replyWorkspace(root, chat);
  const files = [];
  if (!directory) return files;
  const published = new Map(events.filter(e => e.kind === 'file').map(e => [e.data.path, e.data.version]));
  for (const candidate of referencesFor(chat, turn)) {
    // publish_file is acknowledged before the text (and its final ordering)
    // is complete. Native Path references are confirmed only when the turn ends.
    const version = published.get(candidate.reference.path);
    if (version) {
      files.push({ ...version, reference: candidate.index + 1 });
      continue;
    }
    const opened = await openReplyFile(chat, directory, requestId, candidate);
    if (!opened) continue;
    try {
      const file = await capture(chat, opened, candidate.reference, false);
      if (file) files.push(file);
    } catch {
      // A missing or unreadable file does not affect other deliverables.
    }
  }
  return files;
}

export async function listReplyFiles(root, chat) {
  const turns = candidateTurns(chat.events, chat.state);
  const directory = turns.length && await replyWorkspace(root, chat);
  const files = {};
  if (!directory) return files;
  const latest = latestReferences(turns);
  for (const turn of turns) {
    const assets = new Set([...turn.images, ...turn.exports].map(asset => asset.id));
    for (const candidate of referencesFor(chat, turn, latest)) {
      const copy = retainedVersion(turn, candidate);
      let file;
      if (copy && await hasStoredAsset(chat, copy.digest, copy.bytes)) {
        const { id, name, bytes, reference } = copy;
        file = { id, name, bytes, reference };
      } else {
        const opened = await openReplyFile(chat, directory, turn.requestId, candidate);
        if (!opened) continue;
        await opened.handle.close();
        file = opened.file;
      }
      // Canvas exports and published images use the same content digest as recorded files.
      const digest = candidate.recorded?.digest;
      if (assets.has(digest)) file.assetId = digest;
      (files[turn.requestId] ||= []).push(file);
    }
  }
  return files;
}

// Never substitute a namesake or an image belonging only to another request.
function retainedVersion(turn, { reference, recorded }) {
  if (!recorded?.digest || recorded.name !== reference.name) return null;
  if (!recorded.retainedPath && !(reference.published &&
    [...turn.images, ...turn.exports].some(asset => asset.id === recorded.digest))) return null;
  return recorded;
}

export async function readReplyFile(root, chat, requestId, id) {
  const turns = candidateTurns(chat.events, chat.state);
  const turn = turns.find(turn => turn.requestId === requestId);
  const directory = turn && await replyWorkspace(root, chat);
  if (!directory) return null;
  for (const candidate of referencesFor(chat, turn, latestReferences(turns))) {
    if (candidate.recorded && candidate.recorded.id !== id) continue;
    const copy = retainedVersion(turn, candidate);
    if (copy) {
      try { return (await readStoredAsset(chat, copy.digest)).bytes; }
      catch { /* A matching original may still be available. */ }
    }
    const opened = await openReplyFile(chat, directory, requestId, candidate);
    if (!opened) continue;
    const { file, handle, info } = opened;
    try {
      if (file.id !== id) continue;
      const bytes = await readBoundedAsset(handle, info, MAX_EXPORT_BYTES);
      if (!bytes || candidate.recorded && digest(bytes) !== candidate.recorded.digest) return null;
      return bytes;
    } catch {
      return null;
    } finally {
      await handle.close();
    }
  }
  return null;
}
