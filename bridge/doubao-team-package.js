import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import JSZip from 'jszip';
import { hasNewerRelease } from '../src/doubao-updates.js';
import { skillVisuals } from './doubao-skill-visuals.js';

const versionPattern = /^(0|[1-9]\d{0,8})(\.(0|[1-9]\d{0,8})){2}$/;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const activePhases = new Set(['downloading','waiting','activating','authenticating']);
const maxSize = 16 * 1024 * 1024;
const messages = {
  login: '请登录团队知识服务后重试。', permission: '当前账号没有知识包下载权限。',
  network: '暂时无法连接知识包服务，请稍后重试。', invalid: '知识包校验未通过，当前版本已保留。',
  conflict: '知识包目录中有其他内容，请先处理目录冲突。',
  changed: '推荐版本已变化，请刷新后重试。',
  interrupted: '上次更新未完成，请重试。', unavailable: '新知识包未被豆包加载，已恢复原版。',
};
function failure(issue) { return Object.assign(new Error(messages[issue] || '知识包更新未完成，请重试。'), {issue}); }
export function teamPaths(root, home = os.homedir(), name) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name || '')) throw failure('invalid');
  return { name, store: path.join(root,'team-package',name), link: path.join(home,'Doubao','skills',name) };
}
async function json(file) {
  try { return JSON.parse(await fs.readFile(file,'utf8')); }
  catch(e) { if(e.code==='ENOENT') return null; throw e; }
}
async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file),{recursive:true,mode:0o700});
  const tmp=file+'.'+randomUUID();
  try { await fs.writeFile(tmp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});await fs.rename(tmp,file); }
  finally { await fs.rm(tmp,{force:true}).catch(()=>{}); }
}

export async function unpackTeamPackage(bytes, destination, expectedVersion, expectedName) {
  if(bytes.length>maxSize)throw failure('invalid');
  let zip;try{zip=await JSZip.loadAsync(bytes);}catch{throw failure('invalid');}
  const files=Object.values(zip.files).filter(f=>!f.dir);
  if(!files.length || files.length>1024 || files.some(f=>f._data?.uncompressedSize>2*1024*1024)
      || files.reduce((sum,f)=>sum+(f._data?.uncompressedSize||0),0)>maxSize)throw failure('invalid');
  try{await JSZip.loadAsync(bytes,{checkCRC32:true});}catch{throw failure('invalid');}
  const roots=files.filter(f=>/^(?:[^/]+\/)?plugin\.json$/.test(f.name));
  if(roots.length!==1)throw failure('invalid');
  const prefix=roots[0].name.slice(0,-'plugin.json'.length);
  let total=0;const contents=new Map();
  for(const file of files){
    const raw=file.unsafeOriginalName || file.name;
    if(raw!==file.name || !file.name.startsWith(prefix) || (Number(file.unixPermissions)&0o170000)===0o120000)throw failure('invalid');
    const name=file.name.slice(prefix.length);
    if(!name || /^[\\/]/.test(name) || /[\\:\x00-\x1f]/.test(name) || name.split('/').some(p=>!p || p==='.' || p==='..'))throw failure('invalid');
    if(name.split('/').includes('__pycache__') || /\.(?:pyc|pyo)$/.test(name) || path.basename(name)==='.DS_Store')continue;
    if(file._data?.uncompressedSize>2*1024*1024)throw failure('invalid');
    const value=await file.async('nodebuffer');total+=value.length;
    if(value.length>2*1024*1024 || total>maxSize)throw failure('invalid');
    contents.set(name,{bytes:value,mode:Number(file.unixPermissions)&0o111?0o755:0o644});
  }
  let manifest;try{manifest=JSON.parse(contents.get('plugin.json').bytes);}catch{throw failure('invalid');}
  if(manifest.name!==expectedName || manifest.version!==expectedVersion || !versionPattern.test(manifest.version))throw failure('invalid');
  const skills=[...contents.keys()].filter(n=>/^skills\/[a-z0-9-]+\/SKILL\.md$/.test(n)).map(n=>n.split('/')[1]).sort();
  if(!skills.length || skills.length>50)throw failure('invalid');
  const hashes={};
  for(const [name,file]of contents){
    const target=path.join(destination,name);await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,file.bytes,{mode:file.mode,flag:'wx'});hashes[name]=hash(file.bytes);
  }
  return {name:expectedName,version:manifest.version,skills,archiveSha256:hash(bytes),files:hashes};
}
export async function verifyTeamDirectory(directory, record, expectedName = record?.name) {
  if(!record || record.name!==expectedName || !versionPattern.test(record.version) || !record.files?.['plugin.json'] || !Array.isArray(record.skills) || !record.skills.length)return false;
  try {
    const actual=[];
    async function walk(dir,prefix=''){
      for(const entry of await fs.readdir(dir,{withFileTypes:true})){
        if(entry.name==='__pycache__'||entry.name==='.DS_Store'||/\.(?:pyc|pyo)$/.test(entry.name))continue;
        if(entry.isSymbolicLink())throw failure('invalid');
        if(entry.isDirectory())await walk(path.join(dir,entry.name),prefix+entry.name+'/');
        else if(entry.isFile())actual.push(prefix+entry.name);
        else throw failure('invalid');
        if(actual.length>1024)throw failure('invalid');
      }
    }
    await walk(directory);
    if(actual.length!==Object.keys(record.files).length || actual.some(name=>!Object.hasOwn(record.files,name)))return false;
    if(record.skills.some(name=>!record.files[`skills/${name}/SKILL.md`]))return false;
    for(const [name,digest]of Object.entries(record.files)){
      if(/^[\\/]/.test(name)||/[\\:\x00-\x1f]/.test(name)||name.split('/').some(x=>!x||x==='.'||x==='..')||!/^[a-f0-9]{64}$/.test(digest))return false;
      const file=path.join(directory,name),info=await fs.lstat(file);
      if(!info.isFile() || info.size>2*1024*1024 || hash(await fs.readFile(file))!==digest)return false;
    }
    return true;
  }catch{return false;}
}
export async function installedTeamPackage(paths, verify=true) {
  const link=await fs.lstat(paths.link).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(!link)return null;
  if(!link.isSymbolicLink())throw failure('conflict');
  const directory=await fs.realpath(paths.link);
  if(path.dirname(directory)!==path.join(paths.store,'versions'))throw failure('conflict');
  const record=await json(directory+'.json');
  if(!record)throw failure('invalid');
  if(!/^[a-f0-9]{64}$/.test(record.archiveSha256) || !versionPattern.test(record.version))throw failure('invalid');
  if(!path.basename(directory).startsWith(`${record.version}-${record.archiveSha256}-`))throw failure('invalid');
  if(verify&&!await verifyTeamDirectory(directory,record,paths.name))throw failure('invalid');
  return {...record,directory};
}
async function replaceLink(link, target, allowedPrevious) {
  await fs.mkdir(path.dirname(link),{recursive:true});
  const previous=await fs.lstat(link).catch(e=>{if(e.code==='ENOENT')return null;throw e;});
  if(previous && (!previous.isSymbolicLink() || await fs.realpath(link)!==allowedPrevious))throw failure('conflict');
  const temporary=link+'.'+randomUUID();
  await fs.symlink(target,temporary,process.platform==='win32'?'junction':'dir');
  try {
    await fs.rename(temporary,link);
  }finally {await fs.rm(temporary,{force:true});}
}

// Workspace bindings pin the full package, including shared framework files, for this task.
export async function bindTeamWorkspace(workspace, installed, paths) {
  const link=path.join(workspace,'.agents','skills',paths.name);
  const current=await fs.realpath(link).catch(()=>null);
  if(!installed){
    if(current && paths && current.startsWith(path.join(paths.store,'versions')+path.sep))await fs.unlink(link);
    return;
  }
  if(current===installed.directory)return;
  if(current && !current.startsWith(path.dirname(installed.directory)+path.sep))throw failure('conflict');
  await replaceLink(link,installed.directory,current);
}
export async function discoverManagedTeam(paths, commands) {
  let installed;try{installed=await installedTeamPackage(paths);}catch(e){return {status:'version_mismatch',message:e.message,packages:[]};}
  if(!installed)return null;
  const skills=[];
  const packageHash=hash(JSON.stringify(installed.files));
  for(const name of installed.skills){
    const file=`skills/${name}/SKILL.md`;
    const text=await fs.readFile(path.join(installed.directory,file),'utf8');
    const command=commands.find(c=>c.name===name),available=!!command;
    const visuals=await skillVisuals(path.join(installed.directory,'skills',name),name,text,command);
    skills.push({name,...visuals,available,verified:available,packageHash,
      ...(available?{}:{reason:'豆包尚未加载此技能，请刷新连接。'})});
  }
  const ready=skills.filter(s=>s.available).length;
  return {status:ready===skills.length?'ready':ready?'partial':'unavailable',
    message:ready===skills.length?'':'部分团队技能尚未加载，请刷新连接。',
    packages:[{name:paths.name,version:installed.version,source:'managed',skills}]};
}

export function teamPackageManager({root,home,name,paths=teamPaths(root,home,name),busy=()=>false,reload=async()=>true,
  release,download,now=Date.now}={}) {
  let state={phase:'idle'},running=null,checking=null,closing=false;
  const status=()=>({...state});
  async function check(login=false){
    if(running)return status();
    if(checking)return checking;
    checking=(async()=>{
      try{
        let current;
        try{current=await installedTeamPackage(paths);}
        catch(e){
          if(e.issue!=='invalid')throw e;
          current=await installedTeamPackage(paths,false);
          state={...state,phase:'failed',issue:'invalid',error:messages.invalid};
        }
        state={...state,installedVersion:current?.version||''};
        const latest=await release(paths.store,{login});
        if(!versionPattern.test(latest?.version))throw failure('invalid');
        state={...state,installedVersion:current?.version||'',latestVersion:latest.version,checkedAt:now(),checkIssue:undefined};
      }catch(e){state={...state,checkedAt:now(),checkIssue:Object.hasOwn(messages,e.issue)?e.issue:'network'};}
      return status();
    })().finally(()=>{checking=null;});return checking;
  }
  async function run(version,login){
    if(checking)await checking;
    await fs.mkdir(paths.store,{recursive:true,mode:0o700});
    const lock=path.join(paths.store,'update.lock');let handle;
    try{handle=await fs.open(lock,'wx',0o600);}catch{
      const stale=await json(lock).catch(()=>null);
      if(!Number.isSafeInteger(stale?.pid)||stale.pid<=0)throw failure('conflict');
      try{process.kill(stale.pid,0);throw failure('conflict');}catch(e){if(e.code!=='ESRCH')throw failure('conflict');}
      await fs.rm(lock);handle=await fs.open(lock,'wx',0o600);
    }
    let previous,stage,activated=false;
    try{
      await handle.writeFile(JSON.stringify({pid:process.pid,version}));
      previous=await installedTeamPackage(paths,false);
      const latest=await release(paths.store,{login});
        if(!versionPattern.test(latest?.version))throw failure('invalid');
      if(latest.version!==version)throw failure('changed');
      if(previous && hasNewerRelease(version,previous.version))throw failure('changed');
      if(previous && !hasNewerRelease(previous.version,version) && await verifyTeamDirectory(previous.directory,previous)){state={...state,phase:'done',installedVersion:previous.version};return;}
      state={...state,phase:'downloading',latestVersion:version};
      const bytes=await download(paths.store,version,{login});
      stage=await fs.mkdtemp(path.join(paths.store,'.download-'));
      const record=await unpackTeamPackage(bytes,stage,version,paths.name);
      const target=path.join(paths.store,'versions',`${version}-${record.archiveSha256}-${randomUUID()}`);
      await fs.mkdir(path.dirname(target),{recursive:true});
      await fs.rename(stage,target);stage=null;
      await writeJson(target+'.json',record);
      const deadline=now()+30*60*1000;
      while(busy()){
        if(closing)throw failure('interrupted');
        state={...state,phase:'waiting'};if(now()>deadline)throw failure('interrupted');
        await new Promise(resolve=>setTimeout(resolve,250));
      }
      if(closing)throw failure('interrupted');
      state={...state,phase:'activating'};
      await replaceLink(paths.link,target,previous?.directory||null);activated=true;
      if(!await reload({...record,directory:target}))throw failure('unavailable');
      state={...state,phase:'done',installedVersion:version,latestVersion:version,issue:undefined,error:undefined};
    }catch(e){
      if(activated){
        if(previous)await replaceLink(paths.link,previous.directory,await fs.realpath(paths.link));
        else await fs.unlink(paths.link);
        await reload(previous).catch(()=>{});
      }
      const issue=Object.hasOwn(messages,e.issue)?e.issue:'invalid';state={...state,phase:'failed',issue,error:messages[issue]||messages.invalid};
    }finally{if(stage)await fs.rm(stage,{recursive:true,force:true});await handle.close();await fs.rm(lock,{force:true});}
  }
  function start(version,{login=false}={}){
    if(closing)throw failure('interrupted');
    if(!versionPattern.test(version))throw failure('invalid');
    if(running)return status();
    state={...state,phase:login?'authenticating':'downloading',targetVersion:version,issue:undefined,error:undefined};
    running=run(version,login).catch(e=>{state={...state,phase:'failed',issue:Object.hasOwn(messages,e.issue)?e.issue:'invalid',error:messages[e.issue]||messages.invalid};}).finally(()=>{running=null;});
    return status();
  }
  return {paths,status,check,start,wait:()=>running||Promise.resolve(),switching:()=>state.phase==='activating',
    stop:()=>{closing=true;},updating:()=>activePhases.has(state.phase),installed:()=>installedTeamPackage(paths)};
}
