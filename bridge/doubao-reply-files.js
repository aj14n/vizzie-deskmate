import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { assetFolder, storedAsset, readStoredAsset, readFlags, readBoundedAsset, saveReplyAsset } from './doubao-assets.js';
import { MAX_EXPORT_BYTES } from './doubao-operation-contract.js';
import { doubaoReplies, nativeEvent } from './doubao-reply.js';
import { requestEvents, validId } from './doubao-store.js';
import { workspaceDirectory } from './doubao-workspace.js';

// Keep the bound on paths inferred from model prose. Explicitly published files have already been checked.
const legacyPathLimit = 8;
const privateName = /^(?:[.$~]|assets$|node_modules$)|(?:^|[._ -])(?:auth|credentials?|secrets?|pairing|tokens?|passwd|passwords?|keychain|cookies?|id_rsa|id_dsa|id_ecdsa|id_ed25519|(?:api|private)[-_ ]?keys?)(?=$|[._ -])|\.(?:pem|key|p12|pfx|kdbx)$/i;
const digest = value => createHash('sha256').update(value).digest('hex');
const pathKey = value => process.platform === 'win32' ? value.toLowerCase() : value;

function candidateTurns(events, state) {
  // A Path: marker can span stream chunks, but its colon cannot. Most turns
  // have no file evidence and need no reply, tool or image projection here.
  if (!events.some(({ kind, data }) => kind === 'file' || kind === 'native_history' ||
      nativeEvent(kind) && typeof data.content?.text === 'string' && data.content.text.includes(':'))) return [];
  return doubaoReplies(events, state).filter(turn =>
    turn.done && validId(turn.requestId) && turn.users.length && turn.fileReferences.length);
}

function* fileCandidates(chat, requested) {
  // A saved version is bound to its own turn. Legacy names need the latest
  // owner, and a provisional reply may still be reassigned by a later replay.
  let events = chat.events;
  if (requested && chat.replyFiles?.[requested]) {
    const own = requestEvents(events, requested);
    if (own.some(e => e.kind === 'finished' && e.data.state === 'done' && !e.data.liveReplyId)) events = own;
  }
  const turns = candidateTurns(events, chat.state);
  const latest = new Map();
  for (const turn of turns) {
    for (const ref of turn.fileReferences) latest.set(pathKey(ref.path), turn.requestId);
  }
  for (const turn of turns) {
    if (!requested || requested === turn.requestId) yield* referencesFor(chat, turn, latest);
  }
}

function* referencesFor(chat, turn, latest) {
  const paths = new Set();
  const saved = chat.replyFiles?.[turn.requestId];
  const records = new Map(saved?.map(file => [file.reference, file]));
  const assets = new Set([...turn.images, ...turn.exports].map(asset => asset.id));
  for (const [index, reference] of turn.fileReferences.entries()) {
    if (index >= legacyPathLimit && !reference.published) continue;
    const key = pathKey(reference.path);
    if (paths.has(key)) continue;
    paths.add(key);
    const recorded = records.get(index + 1);
    if (recorded?.retainedPath && recorded.retainedPath !== reference.path) continue;
    if (saved && !recorded || !saved && latest && latest.get(key) !== turn.requestId) continue;
    // Legacy records authorize a retained copy only for media published in this turn.
    const assetId = recorded && assets.has(recorded.digest) ? recorded.digest : undefined;
    const copy = recorded?.digest && recorded.name === reference.name &&
      (recorded.retainedPath || reference.published && assetId) ? recorded : null;
    yield { requestId:turn.requestId, index, reference, recorded, assetId, copy };
  }
}

// Check and optionally read the same file descriptor. Never keep it while publishing a copy.
async function originalFile(chat, workspace, requestId, { reference, index, recorded }, { metadataOnly, requestedId } = {}) {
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
    if (recorded && recorded.id !== id || requestedId && requestedId !== id) return null;
    const file = { id, name, bytes: info.size, reference: index + 1 };
    const bytes = metadataOnly ? undefined : await readBoundedAsset(handle, info, MAX_EXPORT_BYTES);
    return { file, bytes };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

// Keep the original identity when retention fails, so a later edit cannot be
// served in its place. An explicit publication must succeed before acknowledging it.
async function capture(chat, workspace, requestId, candidate, required = false) {
  const source = await originalFile(chat, workspace, requestId, candidate);
  if (!source?.bytes) return null;
  const { file, bytes } = source;
  try {
    const asset = await saveReplyAsset(chat, file.name, bytes);
    return { ...file, digest: asset.id, retainedPath: candidate.reference.path };
  } catch (error) {
    if (required) throw error;
    return { ...file, digest: digest(bytes) };
  }
}

export async function verifyReplyFile(root, chat, requestId, file) {
  if (typeof file !== 'string' || !file || file.length > 4096) throw Error('请提供成品文件路径。');
  const absolute = path.resolve(chat.cwd, file);
  const reference = { name: path.basename(absolute), path: absolute };
  const directory = reference.name.length <= 160 && workspaceDirectory(root, chat);
  const version = directory && await capture(chat, directory, requestId, { reference, index: 0 }, true);
  if (!version) throw Error('请提供本会话工作目录内有效的成品文件，单个文件不超过 64 MB。');
  return { ...reference, version };
}

export async function recordReplyFiles(root, chat, requestId, terminalState) {
  const events = requestEvents(chat.events, requestId);
  const [turn] = candidateTurns(events, terminalState);
  const directory = turn && workspaceDirectory(root, chat);
  const files = [];
  if (!directory) return files;
  for (const candidate of referencesFor(chat, turn)) {
    // publish_file is acknowledged before the text (and its final ordering)
    // is complete. Native Path references are confirmed only when the turn ends.
    const { version } = candidate.reference;
    const file = version ? { ...version, reference: candidate.index + 1 }
      : await capture(chat, directory, requestId, candidate);
    if (file) files.push(file);
  }
  return files;
}

export async function listReplyFiles(root, chat) {
  const files = {};
  const directory = workspaceDirectory(root, chat);
  if (!directory) return files;
  // Check the assets directory once for the listing. Downloads recheck the path and contents.
  let folder;
  for (const candidate of fileCandidates(chat)) {
    const { requestId, copy, assetId } = candidate;
    let file;
    if (copy) try {
      folder ??= assetFolder(chat);
      const asset = storedAsset(chat, copy.digest, await folder);
      const info = await fs.lstat(asset.path);
      if (info.isFile() && info.size === copy.bytes && asset.bytes === copy.bytes) file = copy;
    } catch { /* The original may still be available. */ }
    file ??= (await originalFile(chat, directory, requestId, candidate, { metadataOnly: true }))?.file;
    if (!file) continue;
    const { id, name, bytes, reference } = file;
    (files[requestId] ||= []).push({ id, name, bytes, reference, ...(assetId && { assetId }) });
  }
  return files;
}

export async function readReplyFile(root, chat, requestId, id) {
  if (!id || !validId(requestId)) return null;
  const directory = workspaceDirectory(root, chat);
  if (!directory) return null;
  for (const candidate of fileCandidates(chat, requestId)) {
    const { recorded, copy } = candidate;
    if (recorded && recorded.id !== id) continue;
    if (copy) {
      try { return (await readStoredAsset(chat, copy.digest)).bytes; }
      catch { /* A matching original may still be available. */ }
    }
    const original = await originalFile(chat, directory, requestId, candidate, { requestedId: id });
    if (!original) continue;
    if (!original.bytes || recorded && digest(original.bytes) !== recorded.digest) return null;
    return original.bytes;
  }
  return null;
}
