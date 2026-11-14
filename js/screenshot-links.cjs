'use strict';

const fsp=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');

const MANIFEST='.bgm-res-screenshot-links.json';
const normalized=value=>path.resolve(String(value||'')).replace(/\\/g,'/').toLocaleLowerCase();
function validateRoot(value){const root=path.resolve(String(value||''));if(!path.isAbsolute(root)||root===path.parse(root).root)throw Error('整理链接目录不能是磁盘根目录');return root;}
function safePart(value,fallback='未知'){let result=String(value||fallback).normalize('NFKC').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[. ]+$/g,'').trim();if(!result)result=fallback;if(/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(result))result='_'+result;return result.slice(0,120);}
function positionLabel(value){if(!Number.isFinite(Number(value)))return '时间未知';let total=Math.max(0,Math.round(Number(value))),milliseconds=total%1000;total=Math.floor(total/1000);const seconds=total%60,minutes=Math.floor(total/60)%60,hours=Math.floor(total/3600);return [hours,minutes,seconds].map(value=>String(value).padStart(2,'0')).join('.')+'.'+String(milliseconds).padStart(3,'0');}
function episodeLabel(row){const value=Number(row.episodeNumber);return Number.isFinite(value)&&value>0?'EP'+String(value).padStart(value<100?2:3,'0'):'EP未知';}
function plannedLink(row,subject){const title=safePart(subject?.name||subject?.Name||'未知作品'),episode=episodeLabel(row),version=safePart(row.videoVersionLabel||'历史版本'),extension=path.extname(row.path).toLowerCase()||'.jpg',filename=safePart(`${title} ${episode} [${version}] @ ${positionLabel(row.positionMs)}`)+extension;return {directory:path.join(title,episode),filename};}
async function readManifest(root){try{const value=JSON.parse(await fsp.readFile(path.join(root,MANIFEST),'utf8'));return Array.isArray(value.links)?value:{links:[]};}catch(error){if(error.code==='ENOENT')return {links:[]};throw Error('无法读取旧链接清单：'+error.message);}}
function inside(root,target){const relative=path.relative(root,target);return relative&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);}
async function removePrevious(root,manifest){
  let removed=0;const directories=new Set();
  for(const item of manifest.links||[]){const target=path.resolve(root,item.relativePath);if(!inside(root,target))continue;directories.add(path.dirname(target));try{const stat=await fsp.lstat(target);let owned=false;if(stat.isSymbolicLink()){const link=await fsp.readlink(target),resolved=path.resolve(path.dirname(target),link);owned=normalized(resolved)===normalized(item.source);}else if(item.type==='hardlink'){const source=await fsp.stat(item.source);owned=source.dev===stat.dev&&source.ino===stat.ino;}if(owned){await fsp.unlink(target);removed++;}}catch(error){if(error.code!=='ENOENT')throw error;}}
  for(const directory of [...directories].sort((a,b)=>b.length-a.length)){if(!inside(root,directory))continue;try{await fsp.rmdir(directory);}catch(error){if(!['ENOENT','ENOTEMPTY'].includes(error.code))throw error;}}
  return removed;
}
async function atomicJson(filename,value){const temporary=filename+'.tmp';await fsp.writeFile(temporary,JSON.stringify(value,null,2),'utf8');await fsp.rename(temporary,filename);}
async function createLink(source,target){
  try{await fsp.symlink(source,target,'file');return 'symlink';}
  catch(error){
    if(!['EPERM','EACCES','ENOSYS','ENOTSUP'].includes(error.code))throw error;
    await fsp.link(source,target);return 'hardlink';
  }
}
async function existingLink(source,target,sourceStat){
  const stat=await fsp.lstat(target);
  if(stat.isSymbolicLink()){
    const link=await fsp.readlink(target);
    return normalized(path.resolve(path.dirname(target),link))===normalized(source)?'symlink':null;
  }
  return stat.isFile()&&stat.ino&&stat.dev===sourceStat.dev&&stat.ino===sourceStat.ino?'hardlink':null;
}
const rebuilding=new Set();
async function rebuild({root,rows,subjectFor}){
  root=validateRoot(root);
  const key=normalized(root);
  if(rebuilding.has(key))throw Error('截图链接库正在重建');
  rebuilding.add(key);
  try{
    await fsp.mkdir(root,{recursive:true});
    if((await fsp.lstat(root)).isSymbolicLink())throw Error('整理链接根目录不能是目录链接');
    const previous=await readManifest(root),links=[],errors=[],used=new Set(),directories=new Map(),groups=new Map();
    for(const row of rows){
      if(row.status!=='matched'||row.missing===true||!row.path)continue;
      const subject=subjectFor(row);
      if(!subject){errors.push({source:row.path,error:'找不到截图所属作品'});continue;}
      const plan=plannedLink(row,subject),directory=path.join(root,plan.directory),groupKey=normalized(directory);
      if(!groups.has(groupKey))groups.set(groupKey,{directory,items:[]});
      groups.get(groupKey).items.push({source:path.resolve(row.path),filename:plan.filename});
    }
    async function ensureDirectory(directory){
      if(directory===root)return;
      const directoryKey=normalized(directory);
      if(!directories.has(directoryKey))directories.set(directoryKey,(async()=>{
        await ensureDirectory(path.dirname(directory));
        await fsp.mkdir(directory).catch(error=>{if(error.code!=='EEXIST')throw error;});
        const stat=await fsp.lstat(directory);
        if(!stat.isDirectory()||stat.isSymbolicLink())throw Error('整理链接路径不是普通目录');
      })());
      await directories.get(directoryKey);
    }
    let reused=0;
    const pending=groups.values();
    await Promise.all(Array.from({length:8},async()=>{
      for(const {directory,items} of pending){
        for(const {source,filename} of items)try{
          await ensureDirectory(directory);
          const sourceStat=await fsp.stat(source);
          if(!sourceStat.isFile())throw Error('截图源不是文件');
          const extension=path.extname(filename),stem=filename.slice(0,-extension.length);
          const suffix=crypto.createHash('sha256').update(normalized(source)).digest('hex').slice(0,8);
          for(let attempt=0;;attempt++){
            const target=path.join(directory,attempt===0?filename:`${stem} ${suffix}${attempt===1?'':'-'+attempt}${extension}`);
            const targetKey=normalized(target);
            if(used.has(targetKey))continue;
            let type=await existingLink(source,target,sourceStat).catch(error=>{if(error.code!=='ENOENT')throw error;return undefined;});
            if(type===null)continue;
            if(type)reused++;
            else try{type=await createLink(source,target);}catch(error){if(error.code==='EEXIST')continue;throw error;}
            used.add(targetKey);
            links.push({relativePath:path.relative(root,target),source,type});
            break;
          }
        }catch(error){errors.push({source,error:error.message});}
      }
    }));
    const stale=[];
    const safeParents=new Map();
    async function isSafeParent(directory){
      if(directory===root)return true;
      if(!inside(root,directory))return false;
      if(!safeParents.has(directory))safeParents.set(directory,(async()=>{
        if(!await isSafeParent(path.dirname(directory)))return false;
        const stat=await fsp.lstat(directory).catch(()=>null);
        return stat?.isDirectory()&&!stat.isSymbolicLink();
      })());
      return safeParents.get(directory);
    }
    for(const item of previous.links){
      const target=path.resolve(root,item.relativePath);
      if(inside(root,target)&&!used.has(normalized(target))&&await isSafeParent(path.dirname(target)))stale.push(item);
    }
    const removed=await removePrevious(root,{links:stale});
    const manifest={version:1,generatedAt:new Date().toISOString(),links,errors};
    await atomicJson(path.join(root,MANIFEST),manifest);
    return {root,created:links.length,reused,removed,failed:errors.length,errors:errors.slice(0,20)};
  }finally{rebuilding.delete(key);}
}

module.exports={MANIFEST,validateRoot,safePart,positionLabel,episodeLabel,plannedLink,readManifest,removePrevious,createLink,rebuild};
