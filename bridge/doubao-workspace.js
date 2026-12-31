import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Recognize only exact copies of earlier managed files.
const previousWorkspaceInstructionDigests = new Map([
  [2875, '04f6cca57722156af5d747f86470920de2bfbb22ec0dd5a726926873ee8aa19c'],
  [3220, '9e5830039026200b37db182ee7d508d73880e373ca6b6c4e71b16c4c3b79fff2'],
  [3248, '782ae57ad9756f71567c386b3f46bf1dffb606da09a60884fdafdeb0d5d23d5c'],
  [2060, '05d23be42d1fbe8efcf11001c7af5454b63c1af362e311d417b43d44f601b918'],
  [378, '9c413d37d97b1bb4727247136428cd068fb05910064f1d3b6d02ac75f9d69a7e'],
  [1091, '5ae95467314da37c2b92c65df84efc4e2bf49f00ebdaa9eb1e17d88e94fc011b'],
  [1455, 'bfa67279c6d4541d230b29328c89f635137e8e5538e8be59b3a8e11a0ed62959'],
  [574, 'd3f5c9bfee1a21326cc60ca781a5a1a85769bbc301707611837244d5c7aae82c'],
  [701, '65ee857a123203f9eae603186adf2863bb7b3b650a7807ed63396934f61dea72'],
  [901, '9f013a0a2b42236092b81ba301fe44c7dfb083286b1d28427e8112185d377564'],
]);

// Doubao reads this rule from its own cwd. The user's prompt stays unchanged.
const rule = [
  '操作画布仅用本面板的 MCP，不使用电脑操作、浏览器或命令行访问画布。',
  '用 figma_operations 批量操作本轮发送时的目标。明确读取或导出唯一选中层用 selected；多选查属性用 inspect + selection，按需填 fields。无需先查 ID。',
  '独立新建单件直接 create，默认省略坐标，按用途命名。选中单个顶层纯色图形改色、尺寸或名称，直接 set + selected；无选区续改刚交付单件的颜色用 last + fill。目标不明、简写未命中或其他改稿先用 figma_context 确认，不沿用旧选区。',
  '按用户意图改稿或另做，文字用原生 TEXT，单图也用 image 放入目标，可编辑设计中图片只是素材。成品标 deliverable:true，verified 足够就简短告知，写入不明只读核对，不重做。',
  '只讨论、仅预览、只要文件时不写画布。讨论直接说设计，不复述工具和节点编号。',
].join('\n');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const current = digest(rule);

// One unprompted registration may be in flight at home. A process crash
// must not turn an unused reservation into evidence of a missing draft.
export function discardPreparation(store, expectedId) {
  const marker = path.join(store.root, '.preparing');
  try {
    const id = fs.readFileSync(marker, 'utf8');
    if (!/^[a-f0-9-]{36}$/.test(id) || expectedId && id !== expectedId) return;
    const cwd = path.join(store.root, 'workspaces', id);
    const untouched = !store.index.has(id) && !store.chats.get(id)?.seq &&
      ![store.file(id),path.join(store.dir,id+'.retired')].some(file => fs.lstatSync(file,{throwIfNoEntry:false}));
    if (untouched && workspaceRule(store, {id,cwd}) === current && fs.readdirSync(cwd).length === 1) {
      fs.unlinkSync(path.join(cwd, 'AGENTS.md'));
      fs.rmdirSync(cwd);
    }
    fs.unlinkSync(marker);
    if (untouched) fs.rmdirSync(path.join(store.root, 'mcp', id));
  } catch { /* Never remove an unrecognized or modified workspace. */ }
}

export function prepareWorkspace(store) {
  const id = randomUUID();
  const cwd = path.join(store.root, 'workspaces', id);
  try {
    fs.writeFileSync(path.join(store.root, '.preparing'), id, {flag:'wx', mode:0o600});
    fs.mkdirSync(cwd, {recursive:true,mode:0o700});
    if (workspaceRule(store, {id,cwd}, true) === current) return {id,cwd,rule:current};
  } catch { /* Ordinary first sends still work without prewarming. */ }
  discardPreparation(store, id);
}

// Reply files need their original directory. Prompt setup and managed rules
// also require exclusive ownership, including any legacy aliases.
export function workspaceDirectory(root, chat, index = []) {
  const parent = path.join(root, 'workspaces');
  if (chat.cwd !== path.join(parent, chat.id)) return;
  try {
    const physical = path.join(fs.realpathSync.native(root), 'workspaces', chat.id);
    if (fs.realpathSync.native(chat.cwd) !== physical) return;
    // One directory listing covers ordinary siblings. Resolve only distinct
    // legacy paths and links, which can point back to this very workspace.
    const checked = new Set();
    let siblings;
    for (const [id,{cwd}] of index) {
      if (id === chat.id || !cwd || checked.has(cwd)) continue;
      if (cwd === chat.cwd) return;
      checked.add(cwd);
      if (cwd === path.join(parent,id)) {
        siblings ??= new Set(fs.readdirSync(parent,{withFileTypes:true}).filter(e => e.isDirectory()).map(e => e.name));
        if (siblings.has(id)) continue;
      }
      try { if (fs.realpathSync.native(cwd) === physical) return; }
      catch (error) { if (error.code !== 'ENOENT') return; }
    }
    return physical;
  } catch { /* Missing or unreachable workspace. */ }
}

export const ownsWorkspace = (store, chat) => !!workspaceDirectory(store.root, chat, store.index);

// Use the actual file digest for prewarm reuse, including user edits of the
// same size. Never reuse a connection when ownership or contents are unknown.
export function workspaceRule(store, chat, install = false) {
  try {
    if (!ownsWorkspace(store,chat)) return;
    const file = path.join(chat.cwd,'AGENTS.md');
    const info = fs.lstatSync(file,{throwIfNoEntry:false});
    if (!info) {
      if (!install) return;
      fs.writeFileSync(file,rule,{flag:'wx',mode:0o600});
      return current;
    }
    if (!info.isFile() || info.nlink !== 1 || info.size > 65536) return;
    const previous = digest(fs.readFileSync(file));
    if (!install || previous !== previousWorkspaceInstructionDigests.get(info.size)) return previous;

    // Prepare first so a full disk cannot erase a working rule. Check again
    // immediately before replacing the known file.
    const temp = path.join(chat.cwd,'.vd-rule-' + randomUUID());
    fs.writeFileSync(temp,rule,{flag:'wx',mode:0o600});
    try {
      const check = fs.lstatSync(file);
      if (!check.isFile() || check.nlink !== 1 || check.ino !== info.ino || check.size !== info.size ||
          digest(fs.readFileSync(file)) !== previous) return;
      fs.renameSync(temp,file);
      return current;
    } finally { fs.rmSync(temp,{force:true}); }
  } catch {
    // A conflict or read-only workspace must not block the original message.
  }
}
