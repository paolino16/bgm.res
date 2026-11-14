'use strict';

const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const core=require('./rename-binding-core.cjs');

const subtitleSuffix=/^\.(?:(?:[a-z0-9_-]+)\.)*(ass|ssa|srt|vtt|sub|idx|sup|smi|sami|ttml)$/i;
const sanitize=value=>String(value||'').replace(/[\\/:*?"<>|]/g,char=>({
  '/':'／','\\':'＼',':':'：','*':'＊','?':'？','"':'＂','<':'＜','>':'＞','|':'｜',
})[char]).replace(/[ .]+$/,'')||'_';
const key=value=>core.normalized(value||'');
const taskIdForSubscription=value=>'ani-rss-'+String(value||'unknown').replace(/[^\w-]/g,'-');

function episodeLabel(value){
  const text=String(value),match=text.match(/^(\d+)(\.\d+)?$/);
  if(!match)throw Error('ANI-RSS 章节编号无效：'+text);
  return match[1].padStart(2,'0')+(match[2]||'');
}

function subjectDirectory(root,work){
  const year=/^(?:19|20)\d{2}$/.test(String(work.Year||''))?' ('+work.Year+')':'';
  return path.join(root,sanitize(work.Name)+year);
}

function releaseGroup(row){
  const filename=String(row.filename||''),stem=path.basename(filename,path.extname(filename)),match=stem.match(/ \[([^\[\]]+)\]$/);
  return String(match?.[1]||row.subgroup||'').trim();
}

function targetFor(root,work,row){
  const suffix=path.extname(row.filename),group=releaseGroup(row);
  const name=sanitize(work.Name)+' EP'+episodeLabel(row.episode)+(group?' ['+sanitize(group)+']':'')+suffix;
  return path.join(subjectDirectory(root,work),name);
}

async function stat(file){try{return await fs.stat(file,{bigint:true});}catch(error){if(error.code==='ENOENT')return null;throw error;}}
const identity=info=>info&&({dev:String(info.dev),ino:String(info.ino),size:String(info.size)});
const sameIdentity=(a,b)=>Boolean(a&&b&&String(a.dev)===String(b.dev)&&String(a.ino)===String(b.ino)&&String(a.size)===String(b.size));
const inside=(root,file)=>{const relative=path.relative(root,file);return relative&&!relative.startsWith('..')&&!path.isAbsolute(relative);};

async function ensureLink(source,target){
  const sourceInfo=await stat(source);if(!sourceInfo)throw Error('ANI-RSS 文件不存在：'+source);
  const targetInfo=await stat(target);
  if(targetInfo){
    if(!sameIdentity(sourceInfo,targetInfo))throw Error('标准媒体路径已被其他文件占用：'+target);
    return identity(targetInfo);
  }
  await fs.mkdir(path.dirname(target),{recursive:true});
  try{await fs.link(source,target);}catch(error){
    if(error.code==='EXDEV')throw Error('ANI-RSS 源文件与媒体库不在同一磁盘，无法无损耗建立硬链接：'+source);
    throw error;
  }
  return identity(await fs.stat(target,{bigint:true}));
}

async function companions(source,target){
  const folder=path.dirname(source),stem=path.basename(source,path.extname(source)),targetStem=path.basename(target,path.extname(target));
  let names;try{names=await fs.readdir(folder);}catch(error){if(error.code==='ENOENT')return [];throw error;}
  const results=[];
  for(const name of names){
    if(!name.startsWith(stem+'.')||!subtitleSuffix.test(name.slice(stem.length)))continue;
    const from=path.join(folder,name),to=path.join(path.dirname(target),targetStem+name.slice(stem.length));
    results.push({source:from,path:to,identity:await ensureLink(from,to)});
  }
  return results;
}

async function removeManaged(entry,root){
  for(const item of [...(entry.companions||[]),entry]){
    if(!item?.path||!item.identity||!inside(root,item.path))continue;
    const current=await stat(item.path);
    if(current&&sameIdentity(current,item.identity))await fs.unlink(item.path);
  }
  const folder=entry.path&&path.dirname(entry.path);
  if(folder&&inside(root,folder))await fs.rmdir(folder).catch(error=>{if(!['ENOENT','ENOTEMPTY'].includes(error.code))throw error;});
}

async function atomicBytes(file,value){
  await fs.mkdir(path.dirname(file),{recursive:true});const temporary=file+'.'+crypto.randomUUID()+'.tmp';
  try{await fs.writeFile(temporary,value);await fs.rename(temporary,file);}finally{await fs.unlink(temporary).catch(()=>{});}
}
const atomicJson=(file,value)=>atomicBytes(file,JSON.stringify(value,null,2));

async function syncSubtitleRecords(dataDir,binding,rows,subjectId,workName='',promoted=false){
  for(const subscription of binding.subscriptions||[]){
    const taskId=taskIdForSubscription(subscription.id),file=path.join(dataDir,'record',taskId+'.json'),taskFile=path.join(dataDir,'task',taskId+'.json');let previous={};
    try{previous=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code!=='ENOENT')throw error;}
    // A historical subscription binding must never bring back a retired task.
    if(promoted||(previous.source==='ani-rss'&&previous.promotedTo))continue;
    const entries=Object.fromEntries(Object.entries(previous.entries||{}).filter(([,entry])=>!entry?.aniRssVideo));
    for(const row of rows.filter(item=>String(item.subscriptionId)===String(subscription.id)&&!item.skippedByConfirmedOwnership)){
      entries[String(row.source||row.filename)]={target:String(row.filename),aniRssVideo:true};
    }
    const subscriptionRows=rows.filter(item=>String(item.subscriptionId)===String(subscription.id)&&!item.skippedByConfirmedOwnership);
    const sources=subscriptionRows.map(row=>String(row.source||row.filename)).filter(Boolean);
    const status=binding.trackingStatus||previous.trackingStatus||'active';
    await atomicJson(file,{...previous,schema:1,source:'ani-rss',subjectId:String(subjectId),trackingStatus:status,entries});
    await atomicJson(taskFile,{schema_version:2,uuid:taskId,status:'completed',source:'ani-rss',metadata_source:'bangumi',
      subject_id:String(subjectId),bgm_id:String(subjectId),name:String(workName||subscription.title||'ANI-RSS 追番'),
      path:sources.length?path.dirname(sources[0]):'',source_files:sources,layout:'bangumi',review_state:'completed',
      is_anime:true,subtitle_group:String(subscription.subgroup||''),tracking_status:status});
  }
}

async function backfillRecords(dataDir,work){
  const binding=work?.AniRssBinding;if(!binding)return 0;
  const files=binding.files||[],subscriptions=[...(binding.subscriptions||[])],known=new Set(subscriptions.map(row=>String(row.id)));
  for(const file of files){
    const id=String(file.taskId||'').replace(/^ani-rss-/,'');
    if(id&&!known.has(id)){subscriptions.push({id,title:work.Name,subgroup:file.subtitleGroup||''});known.add(id);}
  }
  const rows=files.map(file=>({...file,filename:file.path,subscriptionId:String(file.taskId||'').replace(/^ani-rss-/,'')}));
  await syncSubtitleRecords(dataDir,{...binding,subscriptions,trackingStatus:work.TrackingStatus||binding.trackingStatus||'ended'},rows,work.bgmID,work.Name,work.AniRssPromoted);
  return subscriptions.length;
}

async function setTrackingStatus(dataDir,binding,status){
  for(const subscription of binding?.subscriptions||[]){
    const file=path.join(dataDir,'record',taskIdForSubscription(subscription.id)+'.json');let record;
    try{record=JSON.parse(await fs.readFile(file,'utf8'));}catch(error){if(error.code==='ENOENT')continue;throw error;}
    if(record?.source==='ani-rss')await atomicJson(file,{...record,trackingStatus:record.promotedTo?'promoted':status});
  }
}

function hasPromotedSources(work){
  if(work?.AniRssPromoted)return true;
  const sources=new Set((work?.AniRssBinding?.files||[]).map(file=>key(file.source)).filter(Boolean));
  return (work?.RenameBinding?.files||[]).some(file=>file.source&&sources.has(key(file.source))
    &&!file.aniRss&&!/^ani-rss[:-]/.test(String(file.taskId||'')));
}

function lightweightFiles(work){
  const files=work?.RenameBinding?.files||[],formalSources=new Set(files.filter(file=>!file.aniRss&&!/^ani-rss[:-]/.test(String(file.taskId||''))).map(file=>key(file.source)).filter(Boolean));
  return files.filter(file=>(file.aniRss||/^ani-rss[:-]/.test(String(file.taskId||'')))&&!formalSources.has(key(file.source||file.path)));
}

async function promote({dataDir,work,commit=async()=>{}}){
  if(hasPromotedSources(work))return {work,taskId:null,alreadyPromoted:true};
  const rows=(work?.AniRssBinding?.files||[]).filter(row=>!row.skippedByConfirmedOwnership&&row.source&&row.path);
  if(!rows.length)throw Error('当前没有可转正的 ANI-RSS 文件');
  if(rows.some(row=>!row.episodeId))throw Error('仍有文件没有绑定 Bangumi 章节，不能自动转正');
  const unique=new Map();
  for(const row of rows)unique.set(key(row.source),row);
  for(const row of unique.values()){
    const sourceInfo=await stat(row.source),targetInfo=await stat(row.path);
    if(!sourceInfo)throw Error('ANI-RSS 原文件不存在：'+row.source);
    if(!targetInfo)throw Error('媒体库文件不存在：'+row.path);
    if(!sameIdentity(sourceInfo,targetInfo))throw Error('原文件与媒体库文件已不是同一版本：'+row.path);
  }
  const lightIds=[...new Set((work.AniRssBinding.subscriptions||[]).map(row=>taskIdForSubscription(row.id)))];
  const lightFiles=lightIds.map(id=>path.join(dataDir,'record',id+'.json'));
  const snapshots=new Map(),lightRecords=[],lightTasks=[];
  for(const file of lightFiles){
    let raw;try{raw=await fs.readFile(file);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    const record=JSON.parse(raw.toString('utf8'));
    if(record?.source!=='ani-rss')throw Error('ANI-RSS 轻量记录格式无效：'+path.basename(file));
    snapshots.set(file,raw);lightRecords.push([file,record]);
  }
  for(const id of lightIds){
    const file=path.join(dataDir,'task',id+'.json');let raw;
    try{raw=await fs.readFile(file);}catch(error){if(error.code==='ENOENT')continue;throw error;}
    const task=JSON.parse(raw.toString('utf8'));
    if(task?.source!=='ani-rss')throw Error('ANI-RSS 轻量任务格式无效：'+path.basename(file));
    snapshots.set(file,raw);lightTasks.push(file);
  }
  const entries={};
  for(const [,record]of lightRecords)for(const [source,entry]of Object.entries(record.entries||{})){
    if(Object.hasOwn(entries,source)&&JSON.stringify(entries[source])!==JSON.stringify(entry))throw Error('ANI-RSS 记录存在冲突：'+source);
    entries[source]={...(typeof entry==='string'?{target:entry}:entry)};delete entries[source].aniRssVideo;
  }
  const videos=[...unique.values()].map(row=>({source:key(row.source),target:key(row.path),path:String(row.path)}));
  for(const [source,entry]of Object.entries(entries)){
    const target=String(entry.target||''),video=videos.find(row=>row.source===key(source)&&row.target===key(target));
    const companion=videos.some(row=>{
      const prefix=path.join(path.dirname(row.path),path.basename(row.path,path.extname(row.path)));
      return key(target).startsWith(key(prefix)+'.')&&subtitleSuffix.test(target.slice(prefix.length));
    });
    if(!video&&!companion)delete entries[source];
  }
  for(const row of unique.values()){
    const entry=entries[row.source];
    if(!entry||key(entry.target)!==key(row.path))throw Error('轻量记录与当前媒体不一致：'+row.source);
  }
  const taskId='ani-final-'+crypto.randomUUID(),now=new Date().toISOString();
  const bindings=[...unique.values()].map(row=>({source:String(row.source),subject_id:String(work.bgmID),
    episode_id:String(row.episodeId),episode:row.number,episode_type:0,category:'episode'}));
  const task={schema_version:2,uuid:taskId,status:'completed',source:'ani-rss-finalized',metadata_source:'bangumi',
    subject_id:String(work.bgmID),bgm_id:String(work.bgmID),name:work.Name,bangumi_name:work.Name,year:work.Year,
    path:path.dirname(String(rows[0].source)),source_files:[...unique.values()].map(row=>String(row.source)),
    layout:'bangumi',review_state:'completed',is_anime:true,
    subtitle_group:work.DefaultSubtitleGroup||rows.find(row=>row.subtitleGroup)?.subtitleGroup||'',episode_bindings:bindings,
    finalized_at:now};
  const record={schema:1,status:'completed',source:'ani-rss-finalized',subject_id:String(work.bgmID),entries,
    episode_bindings:bindings,finalized_at:now};
  const taskFile=path.join(dataDir,'task',taskId+'.json'),recordFile=path.join(dataDir,'record',taskId+'.json');
  snapshots.set(taskFile,null);snapshots.set(recordFile,null);
  const formalFiles=[...unique.values()].map(row=>({path:String(row.path),source:String(row.source),taskId,
    episodeId:String(row.episodeId),number:String(row.number),type:0,subtitleGroup:String(row.subtitleGroup||''),availability:'available'}));
  const next=core.mergeWork({id:String(work.bgmID),title:work.Name,year:work.Year,files:formalFiles},work,work.WorkSaveNo);
  next.AniRssBinding={...work.AniRssBinding,active:false,trackingStatus:'promoted'};
  next.AniRssPromoted=true;next.TrackingStatus='ended';next.TrackingStatusSource='promoted';
  try{
    await atomicJson(taskFile,task);await atomicJson(recordFile,record);
    for(const [file]of lightRecords)await fs.unlink(file);
    for(const file of lightTasks)await fs.unlink(file);
    await commit(next);
  }catch(error){
    for(const [file,raw]of snapshots)try{if(raw===null)await fs.unlink(file).catch(e=>{if(e.code!=='ENOENT')throw e;});else await atomicBytes(file,raw);}catch{}
    throw error;
  }
  return {work:next,taskId,files:formalFiles.length};
}

function create({dataDir,data={}}){
  async function outputRoot(){
    const config=JSON.parse(await fs.readFile(path.join(dataDir,'config.json'),'utf8'));
    const root=config.bangumi_path||config.anime_path;
    if(!root||!path.isAbsolute(root))throw Error('请先在资源整理设置中配置动画媒体库目录');
    return path.resolve(root);
  }
  return async function organize({work,previous,rows,binding={subscriptions:[]}}){
    if(rows===undefined){
      binding.trackingStatus=work.TrackingStatus||binding.trackingStatus||(binding.active?'active':'ended');
      await setTrackingStatus(dataDir,binding,binding.trackingStatus);
      return undefined;
    }
    const root=await outputRoot(),regular=(previous?.RenameBinding?.files||[]).filter(file=>!file.aniRss&&!/^ani-rss[:-]/.test(String(file.taskId||'')));
    const bySource=new Map(regular.filter(file=>file.source&&file.path).map(file=>[key(file.source),file]));
    const confirmedOwners=new Map();
    for(const owner of Object.values(data))for(const file of owner?.RenameBinding?.files||[]){
      if(!file.source||!file.path||!file.episodeId||file.aniRss||/^ani-rss[:-]/.test(String(file.taskId||'')))continue;
      if(!confirmedOwners.has(key(file.source)))confirmedOwners.set(key(file.source),{file,work:owner});
    }
    const oldBySource=new Map((previous?.AniRssBinding?.files||[]).filter(file=>file.source).map(file=>[key(file.source),file]));
    const result=[],current=new Set();
    for(const row of rows){
      const source=path.resolve(String(row.filename||'')),subgroup=releaseGroup(row);current.add(key(source));
      const confirmed=confirmedOwners.get(key(source)),old=oldBySource.get(key(source));
      if(confirmed&&String(confirmed.work.bgmID)!==String(work.bgmID)){
        if(old?.managed)await removeManaged(old,root);
        result.push({...row,subgroup,filename:confirmed.file.path,path:confirmed.file.path,source,managed:false,
          skippedByConfirmedOwnership:true,ownerSubjectId:String(confirmed.work.bgmID),legacyTaskId:confirmed.file.taskId});continue;
      }
      const legacy=bySource.get(key(source));
      if(legacy&&await stat(legacy.path)){
        result.push({...row,subgroup,filename:legacy.path,path:legacy.path,source,managed:false,legacyTaskId:legacy.taskId});continue;
      }
      const target=targetFor(root,work,{...row,subgroup,filename:source});
      const targetIdentity=await ensureLink(source,target),related=await companions(source,target);
      if(old?.managed&&key(old.path)!==key(target))await removeManaged(old,root);
      result.push({...row,subgroup,filename:target,path:target,source,managed:true,identity:targetIdentity,companions:related});
    }
    for(const old of oldBySource.values())if(old.managed&&!current.has(key(old.source)))await removeManaged(old,root);
    binding.trackingStatus=work.TrackingStatus||binding.trackingStatus||(binding.active?'active':'ended');
    await syncSubtitleRecords(dataDir,binding,result,work.bgmID,work.Name);
    return result;
  };
}

module.exports={sanitize,episodeLabel,subjectDirectory,releaseGroup,targetFor,sameIdentity,taskIdForSubscription,
  hasPromotedSources,lightweightFiles,setTrackingStatus,backfillRecords,promote,create};
