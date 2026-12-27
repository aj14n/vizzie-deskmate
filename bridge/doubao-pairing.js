import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, randomUUID } from 'node:crypto';

const hex = /^[0-9a-f]{64}$/;
const lifetime = 24 * 60 * 60 * 1000;

// Only the installer holds the bearer credential before first pairing. It
// approves a digest, and the initiating panel alone holds the verifier.
export function localPairing(root) {
  const tokenFile = path.join(root,'pairing-token');
  let token;
  try { token = fs.readFileSync(tokenFile,'utf8').trim(); }
  catch (error) {
    if (error.code !== 'ENOENT') throw Error('无法读取本机连接授权，请检查数据目录权限。');
    token = randomBytes(32).toString('hex');
    fs.writeFileSync(tokenFile,token,{mode:0o600,flag:'wx'});
  }
  if (!hex.test(token)) throw Error('本地配对数据损坏。');

  const file = path.join(root,'setup-approvals.json');
  const approvals = new Map();
  try {
    const entries = JSON.parse(fs.readFileSync(file,'utf8'));
    for (const entry of entries) {
      if (hex.test(entry?.challenge) && validDeadline(entry.expiresAt) && typeof entry.claimed === 'boolean')
        approvals.set(entry.challenge,entry);
    }
  } catch { /* No trustworthy pending approvals. Preserve the existing pairing. */ }
  function validDeadline(expiresAt) {
    const now = Date.now();
    return Number.isSafeInteger(expiresAt) && expiresAt > now && expiresAt <= now + lifetime;
  }
  function persist(entry) {
    const next = [...approvals.values()].filter(item => validDeadline(item.expiresAt) && item.challenge !== entry.challenge);
    next.push(entry);
    const temp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(next), {flag:'wx',mode:0o600});
      fs.renameSync(temp,file);
    } finally { fs.rmSync(temp,{force:true}); }
    approvals.clear();
    for (const item of next) approvals.set(item.challenge,item);
  }
  function approve({challenge,expiresAt} = {}) {
    if (typeof challenge !== 'string' || !hex.test(challenge) || !validDeadline(expiresAt)) return false;
    const prior = approvals.get(challenge);
    if (prior) return !prior.claimed && prior.expiresAt === expiresAt;
    persist({challenge,expiresAt,claimed:false});
    return true;
  }
  function claim(verifier) {
    if (typeof verifier !== 'string' || !hex.test(verifier)) return {pending:true};
    const challenge = createHash('sha256').update(verifier).digest('hex');
    const entry = approvals.get(challenge);
    if (!entry || !validDeadline(entry.expiresAt)) return {pending:true};
    if (entry.claimed) return {pending:false};
    // Consume before sending. A lost response can never issue a second token.
    persist({...entry,claimed:true});
    return {token};
  }
  return {token,approve,claim};
}
