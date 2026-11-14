// Canonical rename bindings -> the original bgm.res WorkSaveNo / EPDetails API.
const fs=require('fs/promises');
const path=require('path');
const crypto=require('crypto');
const video=/\.(mkv|mp4|avi|m2ts|ts|mov|webm|m4v|wmv)$/i;
const normalized=p=>path.resolve(p).replace(/\\/g,'/').toLowerCase();
const clone=x=>JSON.parse(JSON.stringify(x));
function setDeep(obj,keys,value){for(const k of keys.slice(0,-1)){if(!obj[k]||typeof obj[k]!=='object')obj[k]={};obj=obj[k];}obj[keys[keys.length-1]]=value;}
function getDeep(obj,keys){for(const k of keys){if(obj==null||!Object.prototype.hasOwnProperty.call(obj,k))return false;obj=obj[k];}return obj;}
function orderedKeys(data){const pref=data.LibrarySort||{key:'WorkSaveNo',order:'asc'};return Object.keys(data).filter(k=>/^WorkSaveNo\d+$/.test(k)).sort((a,b)=>{
  const aa=pref.key==='WorkSaveNo'?Number(a.slice(10)):data[a][pref.key],bb=pref.key==='WorkSaveNo'?Number(b.slice(10)):data[b][pref.key];
  const cmp=typeof aa==='number'&&typeof bb==='number'?aa-bb:String(aa||'').localeCompare(String(bb||''),'zh-CN',{numeric:true});return (pref.order==='desc'?-cmp:cmp)||Number(a.slice(10))-Number(b.slice(10));
});}
function projection(data){const out={};orderedKeys(data).forEach((k,i)=>out['WorkSaveNo'+(i+1)]=data[k]);for(const k of Object.keys(data))if(!/^WorkSaveNo\d+$/.test(k))out[k]=data[k];return out;}
function resolveKey(data,key){const m=key.match(/^WorkSaveNo(\d+)(.*)$/);if(!m)return key;const stable=orderedKeys(data)[Number(m[1])-1];return (stable||'WorkSaveNo'+m[1])+m[2];}
function allSlots(work,type='EP'){return Object.values(work?.[type+'Details']||{});}
function projectEpisodes(work,rows,collection=false){
  const byID=new Map(rows.map(row=>[String(collection?row.episode?.id:row.id),row]));
  const slots=collection?allSlots(work):[...allSlots(work),...allSlots(work,'SP')];
  return slots.map((slot,i)=>{
    const row=byID.get(String(slot.EpisodeID));
    if(collection)return row?clone(row):{type:0,episode:{id:slot.EpisodeID||null},binding_unresolved:!slot.EpisodeID};
    return row?{...row,original_ep:row.ep,original_sort:row.sort,ep:row.type===0?slot.LocalIndex:undefined,sort:slot.LocalIndex}:null;
  }).filter(Boolean);
}
async function readTaskBindings(dataDir,name){
  const rows=[],errors=[];
  try{
    const task=JSON.parse(await fs.readFile(path.join(dataDir,'task',name),'utf8'));
    const record=JSON.parse(await fs.readFile(path.join(dataDir,'record',name),'utf8'));
    const bindings=new Map((record.episode_bindings||task.episode_bindings||[]).map(b=>[normalized(b.source),b]));
    for(const [source,entry] of Object.entries(record.entries||record)){
      const target=typeof entry==='string'?entry:entry?.target;if(!target||!path.isAbsolute(target)||!video.test(target))continue;
      const b=bindings.get(normalized(source))||{},bgm=String(b.subject_id||task.subject_id||task.bgm_id||'');
      if(!/^\d+$/.test(bgm)){errors.push({file:target,error:'缺少明确 Bangumi 条目 ID，未接管'});continue;}
      const identity=bgm+':'+(b.category==='collection'?'collection:'+JSON.stringify(b.episode_ids||[]):(b.episode_id||''));const pk=normalized(target);
      const number=path.basename(target).match(/(?:^|[\s[\]_.-])(?:EP|SP|S\d+E)(\d+(?:[._-]\d+)*)/i)?.[1];
      const type=b.category==='extra'?'extra':b.episode_type!=null?Number(b.episode_type):b.category==='special'?1:/[\\/](?:extras?)[\\/]/i.test(target)?'extra':/[\\/](?:specials?|sps?)[\\/]/i.test(target)?1:null;
      const file={path:target,taskId:task.uuid||name,source,parentTaskIds:[].concat(task.migration?.split_from||[]).map(String),episodeId:b.episode_id?String(b.episode_id):null,number:b.episode!=null?String(b.episode):number||null,type,subtitleGroup:task.subtitle_group||'',collection:b.category==='collection',episodeIds:(b.episode_ids||[]).map(String)};
      rows.push({bgm,pk,identity,file,title:task.bangumi_name||task.name||path.basename(path.dirname(target)),year:task.year||''});
    }
  }catch(e){if(e.code==='ENOENT')return null;errors.push({file:name,error:e.message});}
  return {rows,errors};
}
function createRenameReader(){
  let directory, tasks=new Map();
  return async (dataDir,taskIds)=>{
    const incremental=Boolean(taskIds?.length&&directory===dataDir);
    const next=incremental?new Map(tasks):new Map();
    const names=incremental
      ? [...new Set(taskIds.map(id=>String(id).replace(/\.json$/,'')))].map(id=>{
        if(!/^[\w-]+$/u.test(id))throw Error('无效任务编号');
        return id+'.json';
      })
      : (await fs.readdir(path.join(dataDir,'task'))).filter(name=>name.endsWith('.json')).sort();
    for(const name of names){
      const entry=await readTaskBindings(dataDir,name);
      if(entry)next.set(name,entry);else next.delete(name);
    }
    const groups=new Map(),used=new Map(),errors=[];
    for(const name of [...next.keys()].sort()){
      const entry=next.get(name);
      errors.push(...entry.errors);
      for(const {bgm,pk,identity,file,title,year} of entry.rows){
        if(used.has(pk)){
          if(used.get(pk)!==identity)throw Error('同一输出文件存在不同章节绑定：'+file.path);
          continue;
        }
        used.set(pk,identity);
        if(!groups.has(bgm))groups.set(bgm,{id:bgm,title,year,files:[]});
        groups.get(bgm).files.push(file);
      }
    }
    tasks=next;directory=dataDir;
    return {groups:[...groups.values()],errors};
  };
}
function readRename(dataDir){
  return createRenameReader()(dataDir);
}
function mergeWork(group,existing={},workKey){
  let root=path.dirname(group.files[0].path);
  for(const file of group.files){while(root!==path.dirname(root)&&path.relative(root,file.path).startsWith('..'))root=path.dirname(root);}
  const work={WorkSaveNo:workKey,Name:group.title,URL:root,bgmID:group.id,Year:group.year||'0000',Score:'0.0',Type:'TV',Eps:0,Protocol:'Unknown',Director:'Unknown',Corp:'Unknown',Cover:'./assets/banner.jpg',ExistCondition:'Exist',...clone(existing)};
  work.URL=root;
  const oldSlots=[...allSlots(existing),...allSlots(existing,'SP'),...[...(existing.RenameBinding?.resources||[]),...(existing.RenameBinding?.invalidResources||[]),...(existing.RenameBinding?.dismissedResources||[])].map(f=>({...f,AbsolutePath:f.path}))],byEpisode=new Map(oldSlots.filter(s=>s.EpisodeID).map(s=>[String(s.EpisodeID),s])),byPath=new Map(oldSlots.flatMap(s=>(s.Versions||[{path:s.AbsolutePath||path.resolve(existing.URL||root,s.URL||'')}]).map(v=>[normalized(v.path),s])));
  const epGroups=new Map(),spGroups=new Map(),extras=[],invalid=[],effectiveFiles=[];
  // An unavailable copy retains the chapter state even if its replacement has a new path.
  for(const archived of [...(existing.RenameBinding?.resources||[]),...(existing.RenameBinding?.invalidResources||[]),...(existing.RenameBinding?.dismissedResources||[])]){
    if(archived.episodeId&&!byEpisode.has(String(archived.episodeId)))byEpisode.set(String(archived.episodeId),archived);
  }
  for(const raw of group.files){const override=existing.CollectionBindings?.[crypto.createHash('sha256').update(normalized(raw.path)).digest('hex')];const file=override?{...raw,collection:true,episodeIds:override.episodeIds,episodeId:null,type:0}:raw;effectiveFiles.push(file);if(file.availability==='removed')continue;const cleaned=file.availability==='cleaned',regular=file.collection||file.type===0||file.episodeId;if((file.availability&&file.availability!=='available'&&!cleaned)||(!regular&&(file.type==='extra'||(typeof file.type==='number'&&file.type>=1)))){const old=byPath.get(normalized(file.path));const destination=file.availability&&file.availability!=='available'?invalid:extras;destination.push({...file,Condition:old?.Condition||'Unwatched',...(old?.LastWatched?{LastWatched:old.LastWatched}:{})});continue;}if(cleaned&&!regular){extras.push(file);continue;}const map=epGroups;const k=file.collection?'collection:'+JSON.stringify([...(file.episodeIds||[])].sort()):file.episodeId?'id:'+file.episodeId:'path:'+normalized(file.path);if(!map.has(k))map.set(k,[]);map.get(k).push(file);}
  function slots(map,type){const out={};let index=0;const sorted=[...map.values()].sort((a,b)=>Number(a[0].number??Infinity)-Number(b[0].number??Infinity)||a[0].path.localeCompare(b[0].path));
    for(const files of sorted){index++;const f=files[0],old=byEpisode.get(f.episodeId)||byPath.get(normalized(f.path))||{};
      const preferred=files.find(v=>normalized(v.path)===normalized(old.AbsolutePath||path.resolve(root,old.URL||'')))||files[0];
      out[type+index]={...old,URL:path.relative(root,preferred.path),AbsolutePath:preferred.path,EpisodeID:f.collection?null:f.episodeId,EpisodeNumber:f.collection?null:f.number,Collection:Boolean(f.collection),SubtitleGroup:f.subtitleGroup||old.SubtitleGroup||'',EpisodeIDs:f.collection?(f.episodeIds||[]):[],EpisodeType:type==='EP'?0:1,LocalIndex:index,Condition:old.Condition||'Unwatched',Versions:files.map(v=>({path:v.path,taskId:v.taskId,source:v.source})),BindingSource:'BangumiAutoRename'};
    }return out;
  }
  work.EPDetails=slots(epGroups,'EP');work.SPDetails=slots(spGroups,'SP');work.EPTrueNum=Object.keys(work.EPDetails).length;work.SPTrueNum=Object.keys(work.SPDetails).length;
  work.Eps=Math.max(Number(existing.Eps)||0,work.EPTrueNum);work.RenameBinding={schema:1,subjectId:group.id,dataSource:'BangumiAutoRename',resources:extras,invalidResources:invalid,dismissedResources:(existing.RenameBinding?.dismissedResources||[]).filter(row=>group.files.some(file=>normalized(file.path)===normalized(row.path)&&file.availability==='removed')),ignoredMissing:group.files.filter(file=>file.availability==='removed').map(file=>file.path),files:effectiveFiles,fingerprint:crypto.createHash('sha256').update(JSON.stringify(group.files)).digest('hex')};
  return work;
}
function remapRecent(records,previous,next){
  return (records||[]).map(record=>{
    if(record.workID!==next.WorkSaveNo)return record;
    const match=record.episode?.match(/^(EP|SP)(\d+)$/);if(!match)return record;
    const old=previous?.[match[1]+'Details']?.[record.episode];if(!old)return record;
    const oldPath=normalized(old.AbsolutePath||path.resolve(previous.URL,old.URL||''));
    const resource=[...(next.RenameBinding?.resources||[]),...(next.RenameBinding?.invalidResources||[])].find(file=>normalized(file.path)===oldPath);
    if(resource){resource.LastWatched=clone(record);return null;}
    for(const type of ['EP','SP'])for(const [key,slot]of Object.entries(next[type+'Details']||{})){
      if((old.EpisodeID&&String(old.EpisodeID)===String(slot.EpisodeID))||(slot.Versions||[]).some(v=>normalized(v.path)===normalized(old.AbsolutePath||path.resolve(previous.URL,old.URL||''))))return {...record,episode:key};
    }
    return next.RenameBinding?null:record;
  }).filter(Boolean);
}
module.exports={normalized,readRename,createRenameReader,mergeWork,projection,resolveKey,orderedKeys,setDeep,getDeep,allSlots,projectEpisodes,remapRecent};
