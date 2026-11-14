'use strict';

const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');
const {spawn}=require('node:child_process');

const IMAGE_EXTENSIONS=new Set(['.jpg','.jpeg','.png','.webp','.bmp']);
const normalizeName=value=>String(value||'').normalize('NFKC').trim().toLocaleLowerCase();
const normalizePath=value=>path.resolve(String(value||'')).replace(/\\/g,'/').toLocaleLowerCase();
const dbCall=(db,method,...args)=>new Promise((resolve,reject)=>db[method](...args,(error,value)=>error?reject(error):resolve(value)));
function bandiViewExecutable(env=process.env,exists=fs.existsSync){
  const candidates=[path.join(env.ProgramFiles||'C:\\Program Files','BandiView','BandiView.exe'),path.join(env['ProgramFiles(x86)']||'C:\\Program Files (x86)','BandiView','BandiView.exe'),path.join(env.LOCALAPPDATA||'','BandiView','BandiView.exe')];
  return candidates.find(candidate=>candidate&&exists(candidate))||null;
}
function jpegViewExecutable(env=process.env,exists=fs.existsSync,applicationRoot=path.resolve(__dirname,'..')){
  const candidates=[env.JPEGVIEW_PATH,path.join(applicationRoot,'.desktop','tools','jpegview','JPEGView.exe'),path.join(env.ProgramFiles||'C:\\Program Files','JPEGView','JPEGView.exe'),path.join(env['ProgramFiles(x86)']||'C:\\Program Files (x86)','JPEGView','JPEGView.exe'),path.join(env.LOCALAPPDATA||'','Programs','JPEGView','JPEGView.exe')];
  return candidates.find(candidate=>candidate&&exists(candidate))||null;
}
async function launchImageViewer({current,selectOnly=false,listPaths=[],spawnProcess=spawn}){
  const jpegView=jpegViewExecutable(),bandiView=bandiViewExecutable(),executable=jpegView||bandiView;if(!executable)throw Error('未找到 JPEGView 或 BandiView，请先安装图片浏览器');
  const selected=path.resolve(String(current||''));
  let sessionDirectory=null,target=selected;
  if(jpegView&&listPaths.length>1){
    const ordered=[...new Set(listPaths.map(value=>path.resolve(value)))],index=ordered.indexOf(selected),rotated=index>0?[...ordered.slice(index),...ordered.slice(0,index)]:ordered;
    sessionDirectory=await fsp.mkdtemp(path.join(require('node:os').tmpdir(),'bgm-res-jpegview-'));
    target=path.join(sessionDirectory,'images.txt');
    try{await fsp.writeFile(target,'\uFEFF'+rotated.map(filename=>'"'+filename+'"').join('\r\n'),'utf8');}catch(error){await fsp.rm(sessionDirectory,{recursive:true,force:true});throw Error('无法创建 JPEGView 图片列表：'+error.message);}
  }else if(selectOnly){
    sessionDirectory=await fsp.mkdtemp(path.join(path.dirname(selected),'.bgm-res-bandiview-'));
    target=path.join(sessionDirectory,'0001'+path.extname(selected).toLowerCase());
    try{await fsp.link(selected,target);}catch(error){await fsp.rm(sessionDirectory,{recursive:true,force:true});throw Error('无法创建单图浏览链接：'+error.message);}
  }
  try{
    const child=spawnProcess(executable,jpegView?[target]:['/open','-fg',target],{detached:true,stdio:'ignore',windowsHide:false});
    if(typeof child.once==='function')await new Promise((resolve,reject)=>{child.once('spawn',resolve);child.once('error',reject);});
    child.unref?.();return {viewer:jpegView?'JPEGView':'BandiView',count:jpegView&&listPaths.length>1?listPaths.length:1,sessionDirectory};
  }catch(error){if(sessionDirectory)await fsp.rm(sessionDirectory,{recursive:true,force:true});throw error;}
}

async function organizedViewerPaths(linkDirectory,requested){
  if(!linkDirectory)return null;
  const {readManifest}=require('./screenshot-links.cjs'),manifest=await readManifest(linkDirectory),bySource=new Map();
  for(const item of manifest.links||[])bySource.set(normalizePath(item.source),path.resolve(linkDirectory,item.relativePath));
  const targets=requested.map(filename=>bySource.get(normalizePath(filename)));
  if(targets.some(target=>!target))return null;
  return targets;
}
async function organizedViewerTarget(linkDirectory,requested,current){
  const targets=await organizedViewerPaths(linkDirectory,requested);if(!targets)return null;
  const directories=new Set(targets.map(target=>normalizePath(path.dirname(target))));
  if(directories.size!==1)return null;
  const selected=targets[requested.findIndex(filename=>normalizePath(filename)===normalizePath(current))];
  if(!selected)return null;
  try{if(!(await fsp.stat(selected)).isFile())return null;}catch{return null;}
  return selected;
}
function semanticName(value){
  const stem=path.basename(String(value||''),path.extname(String(value||''))).normalize('NFKC').trim(),group=stem.match(/\[([^\]]+)\]\s*$/)?.[1]||'';
  const body=group?stem.slice(0,stem.lastIndexOf('[')).trim():stem,match=body.match(/^(.*?)\s+(?:S\d+E|EP)(\d+(?:\.\d+)?)\s*$/i);
  if(!match)return null;
  const title=normalizeName(match[1].replace(/\s*\(\d{4}\)\s*$/,'')),episode=String(Number(match[2])),release=normalizeName(group);
  return title&&episode?title+'\0'+episode+'\0'+release:null;
}

function parseScreenshotName(filename){
  const extension=path.extname(filename).toLowerCase();
  if(!IMAGE_EXTENSIONS.has(extension))return null;
  const stem=path.basename(filename,extension),marker=stem.toLocaleLowerCase().lastIndexOf('_snapshot_');
  if(marker<=0)return null;
  const sourceBasename=stem.slice(0,marker),raw=stem.slice(marker+10),parts=raw.split('.');
  if(![3,4].includes(parts.length)||parts.some(part=>!/^\d+$/.test(part)))return null;
  const hasHours=parts.length===4,values=parts.map(Number),milliseconds=values.pop(),seconds=values.pop(),minutes=values.pop(),hours=values.pop()||0;
  if(milliseconds>999||seconds>59||minutes>59||hours>999)return null;
  return {parser:hasHours?'mpc-hc-hours':'mpc-hc-minutes',sourceBasename,positionMs:(((hours*60+minutes)*60+seconds)*1000+milliseconds)};
}

const normalizeTitle=value=>normalizeName(value).replace(/[〈〉《》「」『』【】·・:：!！?？～~—–\-\s]/g,'');
function parseSourceIdentity(value){
  let stem=path.basename(String(value||''),path.extname(String(value||''))).normalize('NFKC').trim();
  const trailing=stem.match(/((?:\s*\[[^\]]+\])+\s*)$/),videoVersionLabel=trailing?[...trailing[1].matchAll(/\[([^\]]+)\]/g)].map(match=>match[1].trim()).filter(Boolean).join(' · '):'';
  if(trailing)stem=stem.slice(0,trailing.index).trim();
  const episode=stem.match(/^(.*?)\s+(?:S\d+E|EP)(\d+(?:\.\d+)?)\s*$/i),title=(episode?episode[1]:stem).replace(/\s*\(\d{4}\)\s*$/,'').trim();
  return title?{title,episodeNumber:episode?Number(episode[2]):null,videoVersionLabel}:null;
}

function inferSourceAssociation(sourceBasename,data,catalogFor){
  const parsed=parseSourceIdentity(sourceBasename);if(!parsed?.videoVersionLabel)return null;
  const wantedTitles=new Set([normalizeTitle(parsed.title),normalizeTitle(parsed.title.replace(/^电影\s*/,''))]),matches=new Map();
  for(const [workId,work] of Object.entries(data||{})){
    if(!work?.WorkSaveNo)continue;
    const titles=[work.Name,work.OriginalName].map(normalizeTitle).filter(Boolean);if(!titles.some(title=>wantedTitles.has(title)))continue;
    const slots=[...Object.values(work.EPDetails||{}),...Object.values(work.SPDetails||{})];let slot=null;if(parsed.episodeNumber==null)slot=slots.length===1?slots[0]:null;else slot=slots.find(row=>Number(row.EpisodeNumber)===parsed.episodeNumber)||slots.find(row=>Number(row.LocalIndex)===parsed.episodeNumber);if(slot)matches.set(work.WorkSaveNo||workId,{workId,work,slot});
  }
  if(matches.size!==1)return null;
  const [{workId,work,slot}]=matches.values(),episodeIds=slot.Collection?(slot.EpisodeIDs||[]):slot.EpisodeID?[slot.EpisodeID]:[],episodeNumber=Number(slot.EpisodeNumber??slot.LocalIndex),association={workId:work.WorkSaveNo||workId,subjectId:String(work.bgmID||''),episodeIds:episodeIds.map(String),episodeNumber,videoVersionLabel:parsed.videoVersionLabel};
  let catalog={};try{catalog=catalogFor?.(workId)||{};}catch{}
  const version=(catalog.videoVersions||[]).find(row=>normalizeName(row.label)===normalizeName(parsed.videoVersionLabel));if(version){association.videoVersionId=version.id;const chapterIds=episodeIds.map(id=>'bgm:'+id),asset=(catalog.videoAssets||[]).find(row=>row.videoVersionId===version.id&&(!chapterIds.length||row.chapterIds?.some(id=>chapterIds.includes(id))));if(asset)association.assetId=asset.id;}
  return association;
}

function aliasesFor(data,catalogFor,manual=[]){
  const aliases=new Map(),semanticAliases=new Map(),assets=new Map();
  const add=(value,asset,kind,source,verified=true)=>{
    if(!value||!asset?.id)return;
    const basename=path.basename(value),key=normalizeName(basename);
    if(!key)return;
    const row={assetId:asset.id,workId:asset.workId,subjectId:asset.subjectId,episodeIds:asset.chapterIds||[],episodeNumber:asset.episodeNumber,videoVersionId:asset.videoVersionId,videoVersionLabel:asset.videoVersionLabel||'',value:basename,kind,source,verified};
    if(!aliases.has(key))aliases.set(key,new Map());aliases.get(key).set(asset.id,row);const semantic=semanticName(basename);if(semantic){if(!semanticAliases.has(semantic))semanticAliases.set(semantic,new Map());semanticAliases.get(semantic).set(asset.id,{...row,source:source+'-semantic'});}assets.set(asset.id,asset);
  };
  for(const [workId,work] of Object.entries(data||{})){
    if(!work?.WorkSaveNo)continue;
    let catalog;try{catalog=catalogFor(workId);}catch{continue;}
    const versionLabels=new Map((catalog.videoVersions||[]).map(version=>[version.id,version.label])),episodeNumbers=new Map();
    for(const slot of [...Object.values(work.EPDetails||{}),...Object.values(work.SPDetails||{})]){const number=Number(slot.EpisodeNumber??slot.LocalIndex),ids=slot.Collection?(slot.EpisodeIDs||[]):slot.EpisodeID?[slot.EpisodeID]:[];if(Number.isFinite(number))for(const id of ids)episodeNumbers.set('bgm:'+id,number);}
    const byPath=new Map((catalog.videoAssets||[]).map(asset=>[normalizePath(asset.path),{...asset,workId,subjectId:String(catalog.subjectId||work.bgmID||''),videoVersionLabel:versionLabels.get(asset.videoVersionId)||'',episodeNumber:(asset.chapterIds||[]).map(id=>episodeNumbers.get(id)).find(Number.isFinite)}])),bySource=new Map();
    for(const asset of byPath.values())if(asset.source){const key=normalizePath(asset.source);if(!bySource.has(key))bySource.set(key,[]);bySource.get(key).push(asset);}
    for(const asset of byPath.values()){add(asset.path,asset,'basename','catalog-path');add(asset.source,asset,'basename','catalog-source');}
    for(const file of work.RenameBinding?.files||[]){
      const direct=byPath.get(normalizePath(file.path)),sources=file.source?bySource.get(normalizePath(file.source))||[]:[];
      const candidates=direct?[direct]:sources.length===1?sources:[];
      for(const asset of candidates){add(file.path,asset,'basename','rename-path');add(file.source,asset,'basename','rename-source');}
    }
  }
  for(const alias of manual){const asset=assets.get(alias.assetId);if(alias.status!=='rejected'&&asset)add(alias.value,asset,alias.kind||'screenshot-source',alias.source||'user-confirmed',alias.verified!==false);}
  return {aliases,semanticAliases,assets};
}

class ScreenshotLibrary{
  constructor({directory,folder,linkDirectory='',sessionBridge=null,Datastore,getData,getCatalog,onChanged=()=>{}}){
    this.directory=directory;this.folder=folder||'';this.linkDirectory=linkDirectory||'';this.sessionBridge=sessionBridge;this.Datastore=Datastore;this.getData=getData;this.getCatalog=getCatalog;this.onChanged=onChanged;
    this.db=new Datastore({filename:path.join(directory,'screenshots.db'),autoload:false});
    this.aliasDb=new Datastore({filename:path.join(directory,'media-aliases.db'),autoload:false});
    this.archiveDb=new Datastore({filename:path.join(directory,'screenshot-archive.db'),autoload:false});
    this.progress={running:false,done:0,total:0,matched:0,pending:0,ignored:0};this.timers=new Map();
  }
  async load(){
    await Promise.all([dbCall(this.db,'loadDatabase'),dbCall(this.aliasDb,'loadDatabase'),dbCall(this.archiveDb,'loadDatabase')]);
    await Promise.all([
      dbCall(this.db,'ensureIndex',{fieldName:'path',unique:true}),dbCall(this.db,'ensureIndex',{fieldName:'assetId'}),dbCall(this.db,'ensureIndex',{fieldName:'workId'}),
      dbCall(this.aliasDb,'ensureIndex',{fieldName:'key',unique:true}),dbCall(this.aliasDb,'ensureIndex',{fieldName:'assetId'}),
      dbCall(this.archiveDb,'ensureIndex',{fieldName:'key',unique:true,sparse:true}),dbCall(this.archiveDb,'ensureIndex',{fieldName:'subjectId',sparse:true})
    ]);
    await this.refreshAliases();
  }
  async refreshAliases(){const [manual,screenshotAliases]=await Promise.all([dbCall(this.aliasDb,'find',{}),dbCall(this.archiveDb,'find',{type:'alias'})]);this.identity=aliasesFor(this.getData(),this.getCatalog,manual);this.screenshotAliases=new Map(screenshotAliases.map(alias=>[alias.key,alias]));return this.identity;}
  resolve(parsed){
    if(!parsed)return {status:'unrecognized',confidence:0,candidates:[]};
    const confirmed=this.screenshotAliases?.get(normalizeName(parsed.sourceBasename));if(confirmed)return {status:'matched',confidence:1,candidates:[{...confirmed.target,source:'screenshot-group-confirmed',verified:true}]};
    let matches=[...(this.identity.aliases.get(normalizeName(parsed.sourceBasename))?.values()||[])];
    if(!matches.length){const semantic=semanticName(parsed.sourceBasename);if(semantic)matches=[...(this.identity.semanticAliases.get(semantic)?.values()||[])];}
    if(matches.length===1)return {status:'matched',confidence:matches[0].verified?1:0.95,candidates:matches};
    if(matches.length>1)return {status:'pending',confidence:0,candidates:matches};
    return {status:'pending',confidence:0,candidates:[]};
  }
  async inspect(filename,stat){
    const parsed=parseScreenshotName(path.basename(filename));let resolved=this.resolve(parsed),session=null;
    if(resolved.status!=='matched'&&this.sessionBridge?.current){session=this.sessionBridge.current();if(session?.file){const sessionResolved=this.resolve({sourceBasename:path.basename(session.file)});if(sessionResolved.status==='matched')resolved={...sessionResolved,confidence:Math.min(.98,sessionResolved.confidence)};}}
    const match=resolved.status==='matched'?resolved.candidates[0]:null;
    const row={path:path.resolve(filename),filename:path.basename(filename),size:stat.size,mtimeMs:stat.mtimeMs,capturedAt:new Date(stat.birthtimeMs||stat.mtimeMs).toISOString(),storageState:'indexed',missing:false,
      parser:parsed?.parser||(session?'mpc-session':null),sourceBasename:parsed?.sourceBasename||(session?.file?path.basename(session.file):null),positionMs:parsed?.positionMs??session?.positionMs??null,status:resolved.status,confidence:resolved.confidence,
      candidates:resolved.status==='pending'?resolved.candidates.map(candidate=>({assetId:candidate.assetId,workId:candidate.workId,subjectId:candidate.subjectId,episodeIds:candidate.episodeIds,videoVersionId:candidate.videoVersionId,videoVersionLabel:candidate.videoVersionLabel,source:candidate.source})):[],
      ...(match&&{...(match.assetId&&{assetId:match.assetId}),...(match.workId&&{workId:match.workId}),...(match.screenshotSubjectId&&{screenshotSubjectId:match.screenshotSubjectId}),subjectId:match.subjectId,episodeIds:match.episodeIds||[],episodeNumber:match.episodeNumber??null,videoVersionId:match.videoVersionId||null,videoVersionLabel:match.videoVersionLabel||null,association:session?'mpc-'+session.source:match.source})};
    const previous=await dbCall(this.db,'findOne',{path:row.path});
    if(previous?.manual){for(const key of ['assetId','workId','screenshotSubjectId','subjectId','episodeIds','episodeNumber','episodeType','videoVersionId','videoVersionLabel','association','confidence','status','manual'])if(previous[key]!==undefined)row[key]=previous[key];}
    await dbCall(this.db,'update',{path:row.path},{$set:row},{upsert:true});return row;
  }
  async scan(){
    if(this.progress.running)return this.progress;
    if(!this.folder)return {...this.progress,error:'尚未设置截图目录'};
    let entries;try{entries=await fsp.readdir(this.folder,{withFileTypes:true});}catch(error){return {...this.progress,error:error.message};}
    const files=entries.filter(entry=>entry.isFile()&&IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase()));
    this.progress={running:true,done:0,total:files.length,matched:0,pending:0,ignored:0};await this.refreshAliases();
    try{
      for(const entry of files){const filename=path.join(this.folder,entry.name);try{const stat=await fsp.stat(filename),row=await this.inspect(filename,stat);this.progress[row.status==='matched'?'matched':row.status==='pending'?'pending':'ignored']++;}catch{this.progress.ignored++;}this.progress.done++;}
      await this.markMissing(new Set(files.map(entry=>normalizePath(path.join(this.folder,entry.name)))));return {...this.progress,running:false};
    }finally{this.progress.running=false;this.onChanged(this.status());}
  }
  async markMissing(present){const rows=await dbCall(this.db,'find',{missing:{$ne:true}});for(const row of rows)if(normalizePath(path.dirname(row.path))===normalizePath(this.folder)&&!present.has(normalizePath(row.path)))await dbCall(this.db,'update',{_id:row._id},{$set:{missing:true}});}
  watch(){
    this.watcher?.close();this.watcher=null;if(!this.folder)return;
    try{this.watcher=fs.watch(this.folder,(_event,name)=>{if(!name||!IMAGE_EXTENSIONS.has(path.extname(String(name)).toLowerCase()))return;const filename=path.join(this.folder,String(name));clearTimeout(this.timers.get(filename));const timer=setTimeout(()=>this.inspectStable(filename).catch(()=>{}),750);timer.unref?.();this.timers.set(filename,timer);});}catch{}
  }
  async inspectStable(filename){this.timers.delete(filename);let first;try{first=await fsp.stat(filename);await new Promise(resolve=>setTimeout(resolve,250));const second=await fsp.stat(filename);if(first.size!==second.size||first.mtimeMs!==second.mtimeMs){const timer=setTimeout(()=>this.inspectStable(filename).catch(()=>{}),750);timer.unref?.();this.timers.set(filename,timer);return;}await this.inspect(filename,second);this.onChanged(this.status());}catch(error){if(error.code==='ENOENT')await dbCall(this.db,'update',{path:path.resolve(filename)},{$set:{missing:true}},{upsert:false});}}
  async configure(folder){const target=path.resolve(String(folder||''));const stat=await fsp.stat(target);if(!stat.isDirectory())throw Error('截图路径不是文件夹');this.folder=target;this.watch();return this.scan();}
  async list({workId,status,limit=200,offset=0}={}){const query={};if(workId)query.workId=String(workId);if(status)query.status=status;return dbCall(this.db,'find',query).then(rows=>rows.sort((a,b)=>b.capturedAt.localeCompare(a.capturedAt)).slice(Math.max(0,offset),Math.max(0,offset)+Math.min(1000,Math.max(1,limit))));}
  async summary({workId}={}){const query={missing:{$ne:true}};if(workId)query.workId=String(workId);const [total,matched,pending]=await Promise.all([dbCall(this.db,'count',query),dbCall(this.db,'count',{...query,status:'matched'}),dbCall(this.db,'count',{...query,status:'pending'})]);return {total,matched,pending};}
  async overview(){const query={missing:{$ne:true}},[total,matched,pending,unrecognized,subjects]=await Promise.all([dbCall(this.db,'count',query),dbCall(this.db,'count',{...query,status:'matched'}),dbCall(this.db,'count',{...query,status:'pending'}),dbCall(this.db,'count',{...query,status:'unrecognized'}),dbCall(this.archiveDb,'count',{type:'subject'})]);return {total,matched,pending,unrecognized,subjects,folder:this.folder,linkDirectory:this.linkDirectory,watching:Boolean(this.watcher)};}
  async inbox({query='',limit=50,offset=0}={}){
    const rows=await dbCall(this.db,'find',{status:'pending',missing:{$ne:true}}),needle=normalizeName(query),groups=new Map(),data=this.getData();
    for(const row of rows){const source=row.sourceBasename||row.filename,key=normalizeName(source);if(needle&&!key.includes(needle))continue;if(!groups.has(key))groups.set(key,{key,sourceBasename:source,count:0,firstCapturedAt:row.capturedAt,lastCapturedAt:row.capturedAt,minPositionMs:row.positionMs,maxPositionMs:row.positionMs,samples:[],candidates:new Map()});const group=groups.get(key);group.count++;if(row.capturedAt<group.firstCapturedAt)group.firstCapturedAt=row.capturedAt;if(row.capturedAt>group.lastCapturedAt)group.lastCapturedAt=row.capturedAt;if(Number.isFinite(row.positionMs)){group.minPositionMs=Math.min(group.minPositionMs??row.positionMs,row.positionMs);group.maxPositionMs=Math.max(group.maxPositionMs??row.positionMs,row.positionMs);}if(group.samples.length<3)group.samples.push(row.path);for(const candidate of row.candidates||[]){const work=data[candidate.workId];group.candidates.set(candidate.workId,{...candidate,name:work?.Name||candidate.workId});}}
    const all=[...groups.values()].map(group=>({...group,candidates:[...group.candidates.values()]})).sort((a,b)=>b.count-a.count||a.sourceBasename.localeCompare(b.sourceBasename,'zh-CN'));
    return {total:all.length,rows:all.slice(Math.max(0,offset),Math.max(0,offset)+Math.min(200,Math.max(1,limit)))};
  }
  async subjects(){const subjects=await dbCall(this.archiveDb,'find',{type:'subject'}),rows=await dbCall(this.db,'find',{screenshotSubjectId:{$exists:true},missing:{$ne:true}}),counts=new Map();for(const row of rows)counts.set(row.screenshotSubjectId,(counts.get(row.screenshotSubjectId)||0)+1);return subjects.map(subject=>({...subject,count:counts.get(subject.id)||0})).sort((a,b)=>a.name.localeCompare(b.name,'zh-CN'));}
  async createSubject({subjectId,name,year='',cover=''}){subjectId=String(subjectId||'').trim();name=String(name||'').trim();if(!/^\d+$/.test(subjectId))throw Error('请输入有效的 Bangumi 条目 ID');if(!name||name.length>300)throw Error('截图档案作品名称无效');const id='bgm:'+subjectId,subject={id,type:'subject',subjectId,name,year:String(year||''),cover:String(cover||''),updatedAt:new Date().toISOString()};await dbCall(this.archiveDb,'update',{id},{$set:subject},{upsert:true});return subject;}
  async confirmGroup({sourceBasename,target}){
    const sourceKey=normalizeName(sourceBasename);if(!sourceKey)throw Error('截图来源名无效');const episodeNumber=Number(target?.episodeNumber);if(!Number.isFinite(episodeNumber)||episodeNumber<=0)throw Error('请输入有效的章节编号');let association;
    if(target.workId){const work=this.getData()[target.workId];if(!work?.WorkSaveNo)throw Error('媒体库作品不存在');let catalog={};try{catalog=this.getCatalog(target.workId)||{};}catch{}const slots=[...Object.values(work.EPDetails||{}),...Object.values(work.SPDetails||{})],slot=slots.find(row=>Number(row.EpisodeNumber??row.LocalIndex)===episodeNumber);if(!slot)throw Error('媒体库中不存在该章节，请从章节列表选择');const episodeIds=slot.Collection?(slot.EpisodeIDs||[]):slot.EpisodeID?[slot.EpisodeID]:[],versions=catalog.videoVersions||[];let videoVersion=versions.find(row=>row.id===target.videoVersionId);if(!videoVersion&&versions.length===1)videoVersion=versions[0];if(versions.length&&!videoVersion)throw Error('请选择截图对应的视频版本');const customVersion=String(target.videoVersionLabel||'').trim();if(!versions.length&&!customVersion)throw Error('请输入截图对应的视频版本');const asset=(catalog.videoAssets||[]).find(row=>row.videoVersionId===videoVersion?.id&&(!episodeIds.length||row.chapterIds?.some(id=>episodeIds.map(value=>'bgm:'+value).includes(id))));association={workId:work.WorkSaveNo,subjectId:String(work.bgmID||''),episodeIds:episodeIds.map(String),episodeNumber,...(videoVersion?{videoVersionId:videoVersion.id,videoVersionLabel:videoVersion.label}:{videoVersionLabel:customVersion}),...(asset&&{assetId:asset.id})};}
    else if(target.screenshotSubjectId){const subject=await dbCall(this.archiveDb,'findOne',{id:String(target.screenshotSubjectId),type:'subject'});if(!subject)throw Error('截图档案作品不存在');const videoVersionLabel=String(target.videoVersionLabel||'').trim();if(!videoVersionLabel)throw Error('请输入截图对应的视频版本');association={screenshotSubjectId:subject.id,subjectId:subject.subjectId,episodeIds:[],episodeNumber,videoVersionLabel};}
    else throw Error('请选择作品归属');
    const rows=(await dbCall(this.db,'find',target?.revise?{}:{status:'pending'})).filter(row=>normalizeName(row.sourceBasename||row.filename)===sourceKey);if(!rows.length)throw Error('这组截图已经处理或不存在');
    const associationFields=['assetId','workId','screenshotSubjectId','subjectId','episodeIds','episodeNumber','videoVersionId','videoVersionLabel'],unset=Object.fromEntries(associationFields.filter(key=>association[key]===undefined).map(key=>[key,true])),change={$set:{...association,status:'matched',confidence:1,association:'screenshot-group-confirmed',manual:true,candidates:[]},...(Object.keys(unset).length&&{$unset:unset})};
    for(const row of rows)await dbCall(this.db,'update',{_id:row._id},change);
    const alias={type:'alias',key:sourceKey,sourceBasename:path.basename(sourceBasename),target:association,updatedAt:new Date().toISOString()},id='alias:'+crypto.createHash('sha256').update(sourceKey).digest('hex');await dbCall(this.archiveDb,'update',{_id:id},{$set:{_id:id,...alias}},{upsert:true});await this.refreshAliases();this.onChanged(this.status());return {updated:rows.length};
  }
  async autoConfirm(){
    const pendingRows=(await dbCall(this.db,'find',{status:'pending'})).filter(row=>row.missing!==true),data=this.getData(),pending=new Map();let groups=0,updated=0;
    for(const row of pendingRows){const sourceBasename=path.basename(row.sourceBasename||row.filename||''),key=normalizeName(sourceBasename);if(key&&!pending.has(key))pending.set(key,sourceBasename);}
    for(const [key,sourceBasename] of pending){const association=inferSourceAssociation(sourceBasename,data,this.getCatalog);if(!association)continue;const rows=pendingRows.filter(row=>normalizeName(row.sourceBasename||row.filename)===key);for(const row of rows)await dbCall(this.db,'update',{_id:row._id},{$set:{...association,status:'matched',confidence:1,association:'screenshot-auto-confirmed',candidates:[]}});const id='alias:'+crypto.createHash('sha256').update(key).digest('hex'),alias={type:'alias',key,sourceBasename,target:association,updatedAt:new Date().toISOString()};await dbCall(this.archiveDb,'update',{_id:id},{$set:{_id:id,...alias}},{upsert:true});groups++;updated+=rows.length;}
    if(groups){await this.refreshAliases();this.onChanged(this.status());}return {groups,updated,remaining:(await this.inbox({limit:1,offset:0})).total};
  }
  async confirm({paths,assetId,value}){
    if(!Array.isArray(paths)||!paths.length)throw Error('请选择截图');const asset=this.identity.assets.get(assetId);if(!asset)throw Error('媒体版本不存在');
    for(const filename of paths)await dbCall(this.db,'update',{path:path.resolve(filename)},{$set:{assetId,workId:asset.workId,subjectId:asset.subjectId,episodeIds:asset.chapterIds||[],videoVersionId:asset.videoVersionId,videoVersionLabel:asset.videoVersionLabel||'',status:'matched',confidence:1,association:'user-confirmed',manual:true,candidates:[]}});
    if(value){const key=assetId+'\0'+normalizeName(value);await dbCall(this.aliasDb,'update',{key},{$set:{key,assetId,value:path.basename(value),kind:'screenshot-source',source:'user-confirmed',verified:true,status:'active',updatedAt:new Date().toISOString()}},{upsert:true});await this.refreshAliases();}
    this.onChanged(this.status());return {updated:paths.length};
  }
  async configureLinks(directory){const value=String(directory||'').trim();if(!value){this.linkDirectory='';return this.linksStatus();}const target=require('./screenshot-links.cjs').validateRoot(value);if(normalizePath(target)===normalizePath(this.folder)||normalizePath(target).startsWith(normalizePath(this.folder).replace(/\/$/,'')+'/'))throw Error('整理链接目录不能放在截图收件目录内');this.linkDirectory=target;return this.linksStatus();}
  linksStatus(){return {directory:this.linkDirectory,configured:Boolean(this.linkDirectory)};}
  async rebuildLinks(){if(!this.linkDirectory)throw Error('请先设置截图整理链接目录');const [allRows,subjects]=await Promise.all([dbCall(this.db,'find',{missing:{$ne:true},status:'matched'}),dbCall(this.archiveDb,'find',{type:'subject'})]),rows=allRows.filter(row=>row.association!=='legacy-trace-moe').map(row=>row.episodeNumber==null?{...row,episodeNumber:this.identity.assets.get(row.assetId)?.episodeNumber}:row),deferred=allRows.length-rows.length,data=this.getData(),bySubject=new Map(subjects.map(subject=>[subject.id,subject])),result=await require('./screenshot-links.cjs').rebuild({root:this.linkDirectory,rows,subjectFor:row=>row.workId?data[row.workId]:bySubject.get(row.screenshotSubjectId)});return {...result,deferred};}
  status(){return {folder:this.folder,linkDirectory:this.linkDirectory,watching:Boolean(this.watcher),progress:{...this.progress}};}
  close(){this.watcher?.close();for(const timer of this.timers.values())clearTimeout(timer);this.timers.clear();}
}

function register({ipcMain,app,sysdata,directory,Datastore,getData,getCatalog,sessionBridge=null,notify=()=>{}}){
  const configured=sysdata.get?.('screenshots.directory','')||'',legacy=process.platform==='win32'&&fs.existsSync('D:\\captures')?'D:\\captures':'';
  const linkDirectory=sysdata.get?.('screenshots.linkDirectory','')||'';
  const library=new ScreenshotLibrary({directory,folder:configured||legacy,linkDirectory,sessionBridge,Datastore,getData,getCatalog,onChanged:state=>notify('screenshots:updated',state)});
  return library.load().then(async()=>{
    if(!configured&&legacy)sysdata.set?.('screenshots.directory',legacy);
    ipcMain.handle('screenshots:status',()=>library.status());
    ipcMain.handle('screenshots:summary',(_event,query)=>library.summary(query));
    ipcMain.handle('screenshots:overview',()=>library.overview());
    ipcMain.handle('screenshots:inbox',(_event,query)=>library.inbox(query||{}));
    ipcMain.handle('screenshots:subjects',()=>library.subjects());
    ipcMain.handle('screenshots:create-subject',(_event,input)=>library.createSubject(input||{}));
    ipcMain.handle('screenshots:confirm-group',(_event,input)=>library.confirmGroup(input||{}));
    ipcMain.handle('screenshots:auto-confirm',()=>library.autoConfirm());
    ipcMain.handle('screenshots:list',(_event,query)=>library.list(query));
    ipcMain.handle('screenshots:open-viewer',async(_event,input={})=>{
      const requested=Array.isArray(input.paths)?input.paths.slice(0,1000).map(value=>path.resolve(String(value))):[],current=path.resolve(String(input.current||''));if(!requested.length||!requested.includes(current))throw Error('截图浏览列表无效');
      const indexed=await dbCall(library.db,'find',{path:{$in:requested},missing:{$ne:true}}),allowed=new Set(indexed.map(row=>path.resolve(row.path)));if(requested.some(filename=>!allowed.has(filename)))throw Error('截图列表中包含未索引或已丢失的文件');
      const openAll=input.scope==='all',organizedPaths=await organizedViewerPaths(library.linkDirectory,requested).catch(()=>null),selectedIndex=requested.indexOf(current),organizedCurrent=organizedPaths?.[selectedIndex]||null;
      const sameOrganizedDirectory=organizedPaths&&new Set(organizedPaths.map(filename=>normalizePath(path.dirname(filename)))).size===1,organized=sameOrganizedDirectory?organizedCurrent:null;
      const result=await launchImageViewer({current:openAll?(organizedCurrent||current):(organized||current),selectOnly:!organized&&!openAll,listPaths:openAll?(organizedPaths||requested):[]});
      if(result.sessionDirectory){const timer=setTimeout(()=>fsp.rm(result.sessionDirectory,{recursive:true,force:true}).catch(()=>{}),24*60*60*1000);timer.unref?.();}
      return {viewer:result.viewer,count:openAll||organized?requested.length:1};
    });
    ipcMain.handle('screenshots:scan',()=>library.scan());
    ipcMain.handle('screenshots:configure',async(_event,folder)=>{const result=await library.configure(folder);sysdata.set?.('screenshots.directory',library.folder);return result;});
    ipcMain.handle('screenshots:links-status',()=>library.linksStatus());
    ipcMain.handle('screenshots:links-configure',async(_event,folder)=>{const result=await library.configureLinks(folder);sysdata.set?.('screenshots.linkDirectory',library.linkDirectory);return result;});
    ipcMain.handle('screenshots:links-rebuild',()=>library.rebuildLinks());
    ipcMain.handle('screenshots:confirm',(_event,input)=>library.confirm(input));
    library.watch();library.scan().catch(()=>{});app.once?.('before-quit',()=>library.close());return library;
  });
}

module.exports={ScreenshotLibrary,parseScreenshotName,parseSourceIdentity,inferSourceAssociation,aliasesFor,normalizeName,normalizePath,semanticName,bandiViewExecutable,jpegViewExecutable,launchImageViewer,organizedViewerPaths,organizedViewerTarget,register};
