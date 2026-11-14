'use strict';
// Chapter identity is shared; release, video variant and subtitle edition are independent.
const path=require('node:path'),{createHash}=require('node:crypto');
const key=value=>path.resolve(value).replace(/\\/g,'/').toLowerCase();
const id=(kind,value)=>kind+'-'+createHash('sha256').update(value).digest('hex').slice(0,24);
const setKey=values=>[...new Set(values)].sort().join('|');
const languages=new Set(['chs','cht','sc','tc','zh','zh-cn','zh-tw','jpsc','jptc','ja','jpn','en','eng','forced','sdh','gb','big5']);
const clean=values=>[...new Set(values.filter(Boolean))];
function variantOf(file,group){
  if(file.variant)return file.variant;
  const values=[...path.basename(file.path||'').matchAll(/\[([^\]]+)\]/g)].map(m=>m[1]);
  const label=values.find(v=>v.toLowerCase()!==group.toLowerCase()&&/\b(?:NC\s*Ver\.?|ver(?:sion)?\.?|edition|cut|v\d+)\b/i.test(v));
  return label||path.basename(file.source||'').match(/\d+\(([^()]*\b(?:ver\.?|edition|cut)[^()]*)\)/i)?.[1]||'普通版';
}
function sourceRoot(file,work){
  let folder=path.dirname(file.source||file.path||work.URL||'.');
  while(/^(?:SPs?|Specials?|Extras?|Bonus|特典|Season[ ._-]*\d+|S\d+|Subs|Subtitles)$/i.test(path.basename(folder)))folder=path.dirname(folder);
  return folder;
}
function groupOf(file){const named=path.basename(file.path,path.extname(file.path)).match(/\[([^\]]+)\](?:\s*\[[^\]]+\])?$/)?.[1];const declared=file.subtitleGroup;if(named&&declared&&named.includes('&')&&named.toLowerCase().split('&').includes(declared.toLowerCase()))return named;return declared||named||'未命名发布';}
function releaseSpecs(root){return [...new Set((path.basename(root).toLowerCase().replace(/_/g,' ').match(/\b(?:\d{3,4}p|\d{3,4}x\d{3,4}|bdrip|brrip|webrip|web-dl|tvrip|x264|x265|hevc|avc|hi10p|10bit|8bit)\b/g)||[]))].sort().join(' ');}
// Split source folders may contain complementary arcs of one release.
// Merge only equally tagged releases without competing files for a chapter/variant.
function complementaryRoots(work,model,metadata,old){
  const buckets=new Map(),aliases=new Map();
  for(const [pk,chapters] of model.fileChapters){const file=metadata.get(pk);if(!file||file.availability==='removed')continue;
    const group=groupOf(file),root=sourceRoot(file,work),bucketKey=group.toLowerCase()+'|'+releaseSpecs(root);
    if(group==='未命名发布')continue;
    if(!buckets.has(bucketKey))buckets.set(bucketKey,new Map());const roots=buckets.get(bucketKey),rk=key(root);
    if(!roots.has(rk))roots.set(rk,{root,chapters:new Set()});for(const ch of chapters)roots.get(rk).chapters.add(variantOf(file,group).toLowerCase()+'|'+ch);
  }
  const selected=old.videoVersions?.find(v=>v.id===old.preferredVideoVersionId),preferredRoot=old.releases?.find(r=>r.id===selected?.releaseId)?.sourceRoot;
  for(const [bucketKey,roots]of buckets){if(roots.size<2)continue;const seen=new Set();let overlap=false;
    for(const item of roots.values())for(const chapter of item.chapters){if(seen.has(chapter))overlap=true;seen.add(chapter);}if(overlap)continue;
    const normalizedPreferred=preferredRoot?key(sourceRoot({source:path.join(preferredRoot,'_.mkv')},work)):null;
    const canonical=roots.get(normalizedPreferred)?.root||[...roots.values()].map(r=>r.root).sort((a,b)=>key(a).localeCompare(key(b)))[0];
    for(const rk of roots.keys())aliases.set(bucketKey+'|'+rk,canonical);
  }return file=>{const root=sourceRoot(file,work);return aliases.get(groupOf(file).toLowerCase()+'|'+releaseSpecs(root)+'|'+key(root))||root;};
}
function subtitleName(suffix){const parts=String(suffix||'').split('.').filter(Boolean);return parts.filter(p=>!languages.has(p.toLowerCase())).join('.')||'随附外挂';}
function chapterModel(work){
  const chapters=new Map(),fileChapters=new Map();
  const put=(file,ids)=>{const k=key(file);fileChapters.set(k,clean([...(fileChapters.get(k)||[]),...ids]));};
  for(const kind of ['EP','SP'])for(const [slotKey,slot]of Object.entries(work[kind+'Details']||{})){
    const number=String(slot.EpisodeNumber??slot.LocalIndex??slotKey.slice(2));
    const chapterIds=slot.Collection?(slot.EpisodeIDs||[]).map(value=>'bgm:'+value):[slot.EpisodeID?'bgm:'+slot.EpisodeID:'local:'+kind+':'+number];
    for(const cid of chapterIds)if(!chapters.has(cid))chapters.set(cid,{id:cid,number:slot.Collection?null:number,type:kind==='EP'?0:1,label:slot.Collection?'章节 '+cid.slice(4):kind+number});
    for(const file of clean([slot.AbsolutePath,...(slot.Versions||[]).map(v=>v.path),slot.URL&&work.URL&&path.resolve(work.URL,slot.URL)]))put(file,chapterIds);
  }
  for(const file of work.RenameBinding?.files||[]){
    if(file.availability==='removed'||file.type==='extra')continue;
    const ids=file.collection?(file.episodeIds||[]).map(value=>'bgm:'+value):file.episodeId?['bgm:'+file.episodeId]:[];
    for(const cid of ids){const type=Number(file.type)||0,number=file.collection?null:file.number;const previous=chapters.get(cid);
      if(!previous||previous.number==null)chapters.set(cid,{id:cid,number,type,label:number!=null?({0:'EP',1:'SP',2:'OP',3:'ED',4:'PV',5:'MAD',6:'OTHER'}[type]||'章节')+number:'章节 '+cid.slice(4)});
    }
    if(ids.length)put(file.path,ids);
  }
  return {chapters:[...chapters.values()],fileChapters};
}
function build(work,report={files:[]},previous){
  const old=previous||{},model=chapterModel(work),metadata=new Map((work.RenameBinding?.files||[]).map(f=>[key(f.path),f]));
  const fileReports=new Map((report.files||[]).map(info=>[key(info.path),info]));
  const previousAssets=new Map((old.videoAssets||[]).map(asset=>[asset.id,asset]));
  const previousPaths=new Map((old.videoAssets||[]).map(asset=>[key(asset.path),asset]));
  const previousSources=new Map();for(const asset of old.videoAssets||[])if(asset.source){const k=key(asset.source);previousSources.set(k,[...(previousSources.get(k)||[]),asset]);}
  const previousChapters=new Map((old.chapters||[]).map(chapter=>[chapter.id,chapter]));for(const chapter of model.chapters){const previous=previousChapters.get(chapter.id);if(chapter.number==null&&previous?.number!=null)Object.assign(chapter,previous);}
  for(const kind of ['EP','SP'])for(const slot of Object.values(work[kind+'Details']||{}))for(const file of slot.Versions||[{path:slot.AbsolutePath}])if(file.path&&!metadata.has(key(file.path)))metadata.set(key(file.path),file);
  const releases=new Map(),versions=new Map(),assets=[],releaseRoot=complementaryRoots(work,model,metadata,old);
  const oldReleases=new Map((old.releases||[]).map(r=>[r.id,r])),oldVersions=new Map((old.videoVersions||[]).map(r=>[r.id,r]));
  for(const [pk,chapters]of model.fileChapters){
    const file=metadata.get(pk);if(!file||file.availability==='removed')continue;
    const group=groupOf(file);
    const root=releaseRoot(file),rid=id('release',key(root)+'|'+group.toLowerCase()),variant=variantOf(file,group),vid=id('video-version',rid+'|'+variant.toLowerCase());
    if(!releases.has(rid))releases.set(rid,{id:rid,group,sourceRoot:root,label:oldReleases.get(rid)?.label||group});
    if(!versions.has(vid))versions.set(vid,{id:vid,releaseId:rid,variant,label:oldVersions.get(vid)?.label||(variant==='普通版'?group:group+' · '+variant)});
    const sourceMatches=file.source?previousSources.get(key(file.source))||[]:[],prior=previousPaths.get(pk)||(sourceMatches.length===1?sourceMatches[0]:null);
    const info=fileReports.get(pk),assetId=prior?.id||id('video',pk),previous=previousAssets.get(assetId),older=previous?.observedAt&&(!info?.checked_at||previous.observedAt>info.checked_at);
    assets.push({id:assetId,path:file.path,source:file.source||null,taskId:file.taskId||null,videoVersionId:vid,chapterIds:chapters,availability:file.availability||'unknown',subtitleStatus:older?previous.subtitleStatus:info?.probed||info?.state==='checked'?'checked':info?.state||'unknown',subtitleError:older?previous.subtitleError:info?.error||null,hardSubtitles:older&&previous.hardSubtitles!==undefined?previous.hardSubtitles:info?.manual==='burned',observedAt:older?previous.observedAt:info?.checked_at||null});
  }
  for(const release of old.releases||[])if(release.manual)releases.set(release.id,release);
  for(const version of old.videoVersions||[])if(version.manual)versions.set(version.id,version);
  const videoAssignments={};for(const asset of assets){const assigned=old.videoAssignments?.[asset.id];if(assigned&&versions.has(assigned)){asset.videoVersionId=assigned;videoAssignments[asset.id]=assigned;}}
  const byVideo=new Map(assets.map(v=>[key(v.path),v])),subtitleVersions=new Map(),resources=new Map(),bindings=[];
  const oldResourceVersion=new Map((old.subtitleResources||[]).map(r=>[r.id,r.subtitleVersionId]));
  const oldResources=new Map((old.subtitleResources||[]).map(r=>[r.id,r]));
  const oldSubtitles=new Map((old.subtitleVersions||[]).map(v=>[v.id,v]));
  const outputs=new Set((old.applications||[]).flatMap(a=>(a.outputs||[]).map(o=>key(o.path))));
  // Imported editions are owned assets, not temporary copies beside videos.
  for(const resource of old.subtitleResources||[])if(resource.managed){resources.set(resource.id,resource);const v=oldSubtitles.get(resource.subtitleVersionId);if(v)subtitleVersions.set(v.id,v);}
  const reports=new Map((report.files||[]).map(info=>[key(info.path),info]));
  for(const resource of old.subtitleResources||[]){if(resource.managed)continue;const video=assets.find(v=>v.id===resource.sourceVideoAssetId);if(!video)continue;const info=reports.get(key(video.path));
    if(resource.kind==='embedded'&&info?.embeddedDetection===false)continue;
    const unknown=!info||(resource.kind==='embedded'&&!info.probed&&info.state!=='checked'),older=resource.observedAt&&(!info?.checked_at||resource.observedAt>info.checked_at);
    if(unknown||older){resources.set(resource.id,resource);const v=oldSubtitles.get(resource.subtitleVersionId);if(v)subtitleVersions.set(v.id,v);bindings.push({videoAssetId:video.id,subtitleVersionId:resource.subtitleVersionId,resourceId:resource.id,builtin:true});}
  }
  const attach=(resource,version)=>{
    if(oldResources.get(resource.id)?.fonts)resource.fonts=oldResources.get(resource.id).fonts;
    const preserved=oldResourceVersion.get(resource.id);if(preserved&&oldSubtitles.has(preserved)){resource.subtitleVersionId=preserved;version=oldSubtitles.get(preserved);}
    if(!subtitleVersions.has(version.id))subtitleVersions.set(version.id,{...version});resources.set(resource.id,resource);
    const binding={videoAssetId:resource.sourceVideoAssetId,subtitleVersionId:resource.subtitleVersionId,resourceId:resource.id,builtin:true};const index=bindings.findIndex(b=>b.resourceId===resource.id);if(index<0)bindings.push(binding);else bindings[index]=binding;
  };
  for(const info of report.files||[]){const video=byVideo.get(key(info.path));if(!video)continue;const version=versions.get(video.videoVersionId);
    for(const [ordinal,track]of (info.embeddedDetection===false?[]:info.internal||[]).entries()){
      const sid=id('subtitle-version',version.id+'|embedded'),resourceId=id('subtitle',video.id+'|embedded|'+(track.subtitleIndex??ordinal));
      if(resources.get(resourceId)?.observedAt&&(!info.checked_at||resources.get(resourceId).observedAt>info.checked_at))continue;
      attach({id:resourceId,subtitleVersionId:sid,kind:'embedded',sourceVideoAssetId:video.id,videoPath:video.path,subtitleIndex:track.subtitleIndex??ordinal,streamIndex:track.streamIndex??null,codec:track.codec||'',language:track.language||'',title:track.title||'',chapterIds:video.chapterIds,attachments:info.attachments||[],signature:info.signature||null,observedAt:info.checked_at||null},
        {id:sid,label:version.label+' · 内封',origin:'embedded',sourceVideoVersionId:version.id});
    }
    for(const filename of info.external||[]){if(outputs.has(key(filename)))continue;
      const base=path.basename(video.path,path.extname(video.path)),suffix=path.basename(filename,path.extname(filename)).slice(base.length).replace(/^\./,''),name=subtitleName(suffix),sid=id('subtitle-version',version.id+'|external|'+name.toLowerCase());
      const resourceId=(old.subtitleResources||[]).find(r=>r.kind==='external'&&!r.managed&&r.path&&key(r.path)===key(filename))?.id||id('subtitle',key(filename));if(resources.get(resourceId)?.observedAt&&(!info.checked_at||resources.get(resourceId).observedAt>info.checked_at))continue;
      attach({id:resourceId,subtitleVersionId:sid,kind:'external',path:filename,suffix,language:suffix.split('.')[0]||'',sourceVideoAssetId:video.id,chapterIds:video.chapterIds,observedAt:info.checked_at||null},
        {id:sid,label:version.label+' · '+name,origin:'external',sourceVideoVersionId:version.id});
    }
  }
  for(const v of old.subtitleVersions||[])if(v.manual&&!subtitleVersions.has(v.id))subtitleVersions.set(v.id,v);
  const allVersions=[...versions.values()],previousSelectedAsset=(old.videoAssets||[]).find(a=>a.videoVersionId===old.preferredVideoVersionId),selectedAsset=previousSelectedAsset&&assets.find(a=>a.id===previousSelectedAsset.id),oldDefault=allVersions.find(v=>v.id===old.preferredVideoVersionId)||allVersions.find(v=>v.id===selectedAsset?.videoVersionId);
  const preferred=oldDefault||allVersions.find(v=>v.variant==='普通版'&&(!work.DefaultSubtitleGroup||releases.get(v.releaseId)?.group===work.DefaultSubtitleGroup))||allVersions.find(v=>v.variant==='普通版')||allVersions[0];
  const duplicateLabels=new Map();for(const version of allVersions){if(!duplicateLabels.has(version.label))duplicateLabels.set(version.label,[]);duplicateLabels.get(version.label).push(version);}
  for(const entries of duplicateLabels.values())if(entries.length>1){for(const [index,version]of entries.entries()){const release=releases.get(version.releaseId),detail=releaseSpecs(release?.sourceRoot||'')||path.basename(release?.sourceRoot||'');version.label+=' · '+(detail||'来源 '+(index+1));}const names=new Set();for(const [index,version]of entries.entries()){if(names.has(version.label))version.label+=' · 来源 '+(index+1);names.add(version.label);}}
  const ordered=(map,previous)=>clean([...(previous||[]).map(v=>v.id),...map.keys()]).filter(id=>map.has(id)).map(id=>map.get(id));
  const orderedResources=ordered(resources,old.subtitleResources),bindingMap=new Map(bindings.map(b=>[b.resourceId,b]));
  return {schema:2,workId:work.WorkSaveNo,subjectId:String(work.bgmID||''),chapters:model.chapters,releases:[...releases.values()],videoVersions:allVersions,videoAssets:assets,
    subtitleVersions:ordered(subtitleVersions,old.subtitleVersions),subtitleResources:orderedResources,bindings:orderedResources.map(r=>bindingMap.get(r.id)).filter(Boolean),applications:old.applications||[],videoAssignments,preferredVideoVersionId:preferred?.id||null,fallbackStandard:old.fallbackStandard??true};
}
function pickVideo(catalog,paths,versionId=catalog?.preferredVideoVersionId,fallback=catalog?.fallbackStandard){
  if(!catalog)return null;const allowed=new Set(paths.filter(Boolean).map(key)),version=catalog.videoVersions.find(v=>v.id===versionId);if(!version)return null;
  const usable=asset=>allowed.has(key(asset.path))&&!['missing','removed','cleaned','empty','error'].includes(asset.availability);
  const chosen=catalog.videoAssets.find(a=>a.videoVersionId===version.id&&usable(a));if(chosen)return chosen.path;
  if(fallback&&version.variant!=='普通版'){const standard=catalog.videoVersions.find(v=>v.releaseId===version.releaseId&&v.variant==='普通版'),standardAsset=catalog.videoAssets.find(a=>a.videoVersionId===standard?.id&&usable(a));if(standardAsset)return standardAsset.path;}
  if(fallback){const available=catalog.videoAssets.filter(usable);if(available.length===1)return available[0].path;}
  return null;
}
function hasVideoChoice(catalog){
  const byChapter=new Map();
  for(const asset of catalog?.videoAssets||[]){
    if(['missing','removed','cleaned','empty','error'].includes(asset.availability))continue;
    for(const chapterId of asset.chapterIds||[]){if(!byChapter.has(chapterId))byChapter.set(chapterId,new Set());byChapter.get(chapterId).add(asset.videoVersionId);}
  }
  return [...byChapter.values()].some(versions=>versions.size>1);
}
function enrichChapters(catalog,episodes){const rows=new Map(episodes.map(ep=>['bgm:'+ep.id,ep]));for(const chapter of catalog.chapters){if(chapter.number!=null)continue;const ep=rows.get(chapter.id),number=Number(ep?.sort??ep?.ep),type=Number(ep?.type);if(!ep||!Number.isFinite(number)||!Number.isInteger(type)||type<0||type>6)continue;chapter.number=String(number);chapter.type=type;chapter.label=({0:'EP',1:'SP',2:'OP',3:'ED',4:'PV',5:'MAD',6:'OTHER'}[type])+number;chapter.name=ep.name_cn||ep.name||'';}return catalog;}
module.exports={build,chapterModel,variantOf,sourceRoot,key,id,setKey,subtitleName,pickVideo,hasVideoChoice,enrichChapters};
