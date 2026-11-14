'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const video=/\.(mkv|mp4|avi|m2ts|ts|mov|webm|m4v|wmv)$/i;
const subtitle=/\.(ass|ssa|srt|vtt|sub|sup|idx)$/i;
const key=value=>path.resolve(value).replace(/\\/g,'/').toLowerCase();
const clone=value=>JSON.parse(JSON.stringify(value));
const unique=values=>[...new Map(values.map(value=>[key(value),value])).values()];
function pathsOf(work,catalog={}){
  const outputs=[],sources=[],subtitles=[];
  const add=(rows,value)=>{if(typeof value==='string'&&path.isAbsolute(value))rows.push(value);};
  const bindings=[...(work.RenameBinding?.files||[]),...(work.RenameBinding?.resources||[]),...(work.RenameBinding?.invalidResources||[])];
  for(const file of bindings){if(video.test(file.path||''))add(outputs,file.path);if(video.test(file.source||''))add(sources,file.source);}
  for(const kind of ['EPDetails','SPDetails'])for(const slot of Object.values(work[kind]||{}))for(const file of slot.Versions||[{path:slot.AbsolutePath}]){
    if(video.test(file.path||''))add(outputs,file.path);if(video.test(file.source||''))add(sources,file.source);
  }
  for(const asset of catalog.videoAssets||[]){if(video.test(asset.path||''))add(outputs,asset.path);if(video.test(asset.source||''))add(sources,asset.source);}
  for(const resource of catalog.subtitleResources||[])if(resource.kind==='external'&&subtitle.test(resource.path||''))add(subtitles,resource.path);
  return {outputs:unique(outputs),sources:unique(sources),subtitles:unique(subtitles)};
}
function contains(root,filename){const relative=path.relative(root,filename);return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));}
function cleanupScopes(work,catalog={},includeSources=false){
  const found=pathsOf(work,catalog),scopes=[],libraryRoot=typeof work.URL==='string'&&path.isAbsolute(work.URL)?path.resolve(work.URL):null;
  const add=(filename,root)=>{if(!path.isAbsolute(filename)||!root||!path.isAbsolute(root))return;root=path.resolve(root);if(path.dirname(root)===root||!contains(root,filename))return;scopes.push({path:filename,root});};
  for(const filename of [...found.outputs,...found.subtitles])add(filename,libraryRoot&&contains(libraryRoot,filename)?libraryRoot:path.dirname(filename));
  if(includeSources){const {sourceRoot}=require('./media-catalog.cjs');for(const filename of found.sources)add(filename,sourceRoot({source:filename},work));}
  const byPath=new Map();for(const scope of scopes){const current=byPath.get(key(scope.path));if(!current||scope.root.length>current.root.length)byPath.set(key(scope.path),scope);}return [...byPath.values()];
}
async function pruneEmptyDirectories(removedFiles,scopes,{lstat=fs.lstat,rmdir=fs.rmdir}={}){
  const scopeMap=new Map(scopes.map(scope=>[key(scope.path),scope])),removed=[],errors=[],handled=new Set();
  const files=unique(removedFiles).sort((a,b)=>b.split(/[\\/]/).length-a.split(/[\\/]/).length);
  for(const filename of files){const scope=scopeMap.get(key(filename));if(!scope)continue;const root=path.resolve(scope.root);if(path.dirname(root)===root||!contains(root,filename))continue;
    let current=path.dirname(path.resolve(filename));
    while(contains(root,current)){
      const currentKey=key(current);if(handled.has(currentKey)){current=path.dirname(current);continue;}
      try{
        const info=await lstat(current);if(!info.isDirectory()||info.isSymbolicLink())break;
        await rmdir(current);handled.add(currentKey);removed.push(current);
      }catch(error){
        if(['ENOENT','ENOTDIR'].includes(error.code)){handled.add(currentKey);}
        else if(['ENOTEMPTY','EEXIST'].includes(error.code))break;
        else{errors.push({path:current,error:error.message});break;}
      }
      if(currentKey===key(root))break;current=path.dirname(current);
    }
  }
  return {removed,errors};
}
async function preview(work,catalog,{includeSources=false,protectedPaths=[],stat=fs.lstat}={}){
  const found=pathsOf(work,catalog),sourceSet=new Set(found.sources.map(key)),outputSet=new Set(found.outputs.map(key)),protectedSet=new Set(protectedPaths.map(key)),rows=[];
  const candidates=new Map();
  const offer=(filename,kind)=>{
    const normalized=key(filename),current=candidates.get(normalized);
    if(!current)candidates.set(normalized,{path:filename,kind});
    else if(current.kind!==kind)current.kind='source_output';
  };
  for(const filename of found.outputs){
    if(protectedSet.has(key(filename)))rows.push({path:filename,kind:sourceSet.has(key(filename))?'source_output':'output',action:'keep',reason:'其他作品仍在引用'});
    else if(sourceSet.has(key(filename))&&!includeSources)rows.push({path:filename,kind:'source_output',action:'keep',reason:'同时是原文件；未勾选删除原文件'});
    else offer(filename,sourceSet.has(key(filename))?'source_output':'output');
  }
  for(const filename of found.subtitles)offer(filename,'subtitle');
  if(includeSources)for(const filename of found.sources){
    if(protectedSet.has(key(filename))){if(!rows.some(row=>key(row.path)===key(filename)))rows.push({path:filename,kind:outputSet.has(key(filename))?'source_output':'source',action:'keep',reason:'其他作品仍在引用'});}
    else offer(filename,outputSet.has(key(filename))?'source_output':'source');
  }
  for(const row of candidates.values()){
    try{
      const info=await stat(row.path);
      if(!info.isFile()){rows.push({...row,action:'keep',reason:'不是普通文件'});continue;}
      rows.push({...row,action:'trash',size:info.size,signature:[info.dev,info.ino,info.size,info.mtimeMs].join(':')});
    }catch(error){if(['ENOENT','ENOTDIR'].includes(error.code))rows.push({...row,action:'keep',reason:'文件已不存在'});else throw error;}
  }
  rows.sort((a,b)=>a.action.localeCompare(b.action)||a.kind.localeCompare(b.kind)||a.path.localeCompare(b.path,'zh-CN'));
  const token=crypto.createHash('sha256').update(JSON.stringify({workId:work.WorkSaveNo,includeSources,rows})).digest('hex');
  return {token,includeSources,rows,trashCount:rows.filter(row=>row.action==='trash').length,sourceCount:rows.filter(row=>row.action==='trash'&&/source/.test(row.kind)).length};
}
function apply(work,removedPaths){
  const removed=new Set(removedPaths.map(key)),next=clone(work),mark=file=>file?.path&&removed.has(key(file.path))?{...file,availability:'cleaned'}:file;
  if(next.RenameBinding){
    for(const name of ['files','resources','invalidResources'])next.RenameBinding[name]=(next.RenameBinding[name]||[]).map(mark);
  }
  for(const kind of ['EPDetails','SPDetails'])for(const slot of Object.values(next[kind]||{})){
    slot.Versions=(slot.Versions||[]).map(mark);
    if(slot.AbsolutePath&&removed.has(key(slot.AbsolutePath)))slot.availability='cleaned';
  }
  return next;
}
module.exports={pathsOf,cleanupScopes,pruneEmptyDirectories,preview,apply,key};
