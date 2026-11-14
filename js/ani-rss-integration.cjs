'use strict';

const path=require('node:path');
const core=require('./rename-binding-core.cjs');
const {taskIdForSubscription}=require('./ani-rss-media.cjs');

const DEFAULT_URL='http://127.0.0.1:7789/';
const STORE_KEY='integrations.aniRss';
const clone=value=>JSON.parse(JSON.stringify(value));

function episodeFromFilename(filename,fallback){
  const stem=path.basename(String(filename||''),path.extname(String(filename||'')));
  const match=stem.match(/(?:^|[\s._\-[（(])EP\s*0*(\d+(?:\.\d+)?)(?=$|[\s._\-\]）)])/i)
    ||stem.match(/(?:^|[\s._\-[（(])S\d{1,2}E0*(\d+(?:\.\d+)?)(?=$|[\s._\-\]）)])/i);
  const parsed=match&&Number(match[1]);
  return Number.isFinite(parsed)&&parsed>0?parsed:fallback;
}

function normalizeUrl(value){
  const parsed=new URL(String(value||DEFAULT_URL).trim());
  if(!['http:','https:'].includes(parsed.protocol))throw Error('ANI-RSS 地址只支持 HTTP 或 HTTPS');
  parsed.hash='';parsed.search='';
  if(!parsed.pathname.endsWith('/'))parsed.pathname+='/';
  return parsed.toString();
}

function subjectId(row){
  const direct=String(row?.bgmId||row?.subjectId||'').trim();
  if(/^\d+$/.test(direct))return direct;
  const match=String(row?.bgmUrl||'').match(/bgm\.tv\/subject\/(\d+)/i);
  return match?.[1]||null;
}

function subscriptionId(row,index=0){
  return String(row?.id||row?.uuid||row?.aniId||[subjectId(row)||'unknown',row?.season||1,row?.subgroup||row?.url||index].join(':'));
}

function flattenSubscriptions(payload){
  const root=payload?.data??payload,found=[],seenObjects=new Set();
  function visit(value){
    if(!value||typeof value!=='object'||seenObjects.has(value))return;
    seenObjects.add(value);
    if(!Array.isArray(value)&&subjectId(value)&&(value.id!=null||value.title||value.url||value.subgroup))found.push(value);
    for(const child of Array.isArray(value)?value:Object.values(value))visit(child);
  }
  visit(root);
  const unique=new Map();
  for(const [index,row] of found.entries())unique.set(subscriptionId(row,index),row);
  return [...unique.values()];
}

function snapshotOf(payload){
  const subscriptions=flattenSubscriptions(payload),raw=payload?.data??payload,total=Number(raw?.total);
  return {subscriptions,total:Number.isInteger(total)&&total>=0?total:null,
    complete:Number.isInteger(total)&&total>=0&&total===subscriptions.length};
}

function bindingOf(rows,now){
  const subscriptions=rows.map((row,index)=>({
    id:subscriptionId(row,index),enabled:row.enable!==false,title:String(row.title||row.mikanTitle||''),lastDownloadTime:Number(row.lastDownloadTime)||0,
    season:Number(row.season)||1,subgroup:String(row.subgroup||''),bgmUrl:String(row.bgmUrl||''),url:String(row.url||''),
  }));
  return {subscriptions,active:subscriptions.some(row=>row.enabled),deleted:false,lastSeenAt:now};
}

function newWork(key,id,rows,binding){
  const row=rows.find(item=>item.enable!==false)||rows[0]||{};
  const date=String(row.releaseDate||'');
  return {WorkSaveNo:key,Name:String(row.title||row.mikanTitle||'Bangumi '+id),URL:'',bgmID:id,
    Year:/^\d{4}/.test(date)?date.slice(0,4):'0000',Score:String(Number(row.score)||'0.0'),Type:'TV',
    Eps:Number(row.totalEpisodeNumber)||0,Protocol:'Unknown',Director:'Unknown',Corp:String(row.subgroup||'Unknown'),
    Cover:String(row.cover||row.image||'./assets/banner.jpg'),ExistCondition:'Exist',EPDetails:{},SPDetails:{},
    SourceType:'ani-rss',TrackingStatus:binding.active?'active':'ended',TrackingStatusSource:'ani-rss',AniRssBinding:binding};
}

function applyMedia(work,previous,binding,rows,episodes=[]){
  const oldFiles=previous?.AniRssBinding?.files||[];
  if(rows===undefined){binding.files=clone(oldFiles);return work;}
  const episodeIds=new Map(episodes.filter(row=>Number(row.type)===0).map(row=>[Number(row.sort??row.ep),String(row.id)]));
  const files=[];
  for(const row of rows){
    if(row.skippedByConfirmedOwnership)continue;
    const filename=String(row.filename||'');if(!path.isAbsolute(filename))continue;
    const number=Number(row.episode);if(!Number.isFinite(number))continue;
    files.push({path:filename,source:String(row.source||filename),taskId:taskIdForSubscription(row.subscriptionId),episodeId:episodeIds.get(number)||null,
      number:String(number),type:0,subtitleGroup:String(row.subgroup||''),availability:'available',aniRss:true,aniManaged:Boolean(row.managed)});
  }
  binding.files=rows.map(row=>({path:String(row.filename||''),source:String(row.source||row.filename||''),taskId:taskIdForSubscription(row.subscriptionId),
    episodeId:episodeIds.get(Number(row.episode))||null,number:String(row.episode),subtitleGroup:String(row.subgroup||''),managed:Boolean(row.managed),
    identity:row.identity,companions:row.companions,legacyTaskId:row.legacyTaskId,skippedByConfirmedOwnership:Boolean(row.skippedByConfirmedOwnership),
    ownerSubjectId:row.ownerSubjectId}));
  const localFiles=(previous?.RenameBinding?.files||[]).filter(file=>!file.aniRss&&!/^ani-rss[:-]/.test(String(file.taskId||'')));
  const represented=new Set(localFiles.flatMap(file=>[file.path,file.source]).filter(Boolean).map(core.normalized));
  const combined=[...localFiles,...files.filter(file=>!represented.has(core.normalized(file.path))&&!represented.has(core.normalized(file.source)))];
  if(combined.length){
    const merged=require('./rename-binding-core.cjs').mergeWork({id:String(work.bgmID),title:work.Name,year:work.Year,files:combined},work,work.WorkSaveNo);
    merged.RenameBinding.dataSource=localFiles.length&&files.length?'Mixed':files.length?'ANI-RSS':merged.RenameBinding.dataSource;
    return merged;
  }
  if(oldFiles.length&&!localFiles.length){work.EPDetails={};work.EPTrueNum=0;if(work.SourceType==='ani-rss')work.URL='';}
  return work;
}

function repairEpisodes(work,episodes){
  if(!work?.AniRssBinding)return work;
  const regular=episodes.filter(row=>Number(row.type)===0),byId=new Map(regular.map(row=>[String(row.id),row]));
  if(!regular.length)return work;
  const resolve=file=>byId.get(String(file.episodeId||''))
    ||regular.find(row=>Number(row.sort)===Number(file.number))
    ||regular.find(row=>Number(row.ep)===Number(file.number));
  const next=clone(work),bySource=new Map();
  next.AniRssBinding.files=(next.AniRssBinding.files||[]).map(file=>{
    const hinted={...file,number:String(episodeFromFilename(file.path,file.number))},episode=resolve(hinted);
    const updated={...hinted,number:String(episode?.sort??hinted.number),episodeId:episode?String(episode.id):hinted.episodeId||null};
    if(updated.source)bySource.set(core.normalized(updated.source),updated);return updated;
  });
  next.RenameBinding??={};
  next.RenameBinding.files=(next.RenameBinding.files||[]).map(file=>{
    if(!file.aniRss&&!/^ani-rss[:-]/.test(String(file.taskId||'')))return file;
    const linked=bySource.get(core.normalized(file.source));if(linked)return {...file,number:linked.number,episodeId:linked.episodeId};
    const hinted={...file,number:String(episodeFromFilename(file.path,file.number))},episode=resolve(hinted);
    return {...hinted,number:String(episode?.sort??hinted.number),episodeId:episode?String(episode.id):hinted.episodeId||null};
  });
  return core.mergeWork({id:String(next.bgmID),title:next.Name,year:next.Year,files:next.RenameBinding.files},next,next.WorkSaveNo);
}

async function syncLibrary({data,subscriptions,save,now=new Date().toISOString(),complete=true,mediaBySubject=new Map(),episodesBySubject=new Map(),mediaOrganizer,mediaPromoter}){
  const groups=new Map();
  for(const row of subscriptions){const id=subjectId(row);if(!id)continue;if(!groups.has(id))groups.set(id,[]);groups.get(id).push(row);}
  let maximum=Math.max(0,...Object.keys(data).filter(key=>/^WorkSaveNo\d+$/.test(key)).map(key=>Number(key.slice(10))));
  const bySubject=new Map(Object.entries(data).filter(([,work])=>work?.WorkSaveNo).map(([key,work])=>[String(work.bgmID),key]));
  const changed=[];
  for(const [id,rows] of groups){
    const key=bySubject.get(id)||'WorkSaveNo'+(++maximum),previous=data[key],binding=bindingOf(rows,now);
    let next=previous?{...clone(previous),AniRssBinding:binding}:newWork(key,id,rows,binding);
    if(previous){
      next.SourceType=previous.SourceType||'local';
      if(previous.AniRssPromoted){
        next.TrackingStatus='ended';next.TrackingStatusSource='promoted';
      }else if(!(previous.TrackingStatusSource==='manual'&&previous.TrackingStatus==='ended')){
        next.TrackingStatus=binding.active?'active':'ended';next.TrackingStatusSource='ani-rss';
      }
    }
    binding.trackingStatus=next.TrackingStatus;
    const willPromote=Boolean(mediaPromoter&&previous?.TrackingStatus==='active'&&next.TrackingStatus==='ended'&&!next.AniRssPromoted);
    const rawMedia=next.TrackingStatus==='active'?mediaBySubject.get(id):undefined,organized=mediaOrganizer&&(rawMedia!==undefined||(previous&&!willPromote))
      ? await mediaOrganizer({work:next,previous,binding,rows:rawMedia,episodes:episodesBySubject.get(id)||[]}) : rawMedia;
    next=applyMedia(next,previous,binding,organized,episodesBySubject.get(id)||[]);
    next.AniRssBinding=binding;
    let committed=false;
    if(willPromote){
      const result=await mediaPromoter({work:next,commit:value=>save(key,value)});next=result.work;committed=true;
    }
    if(JSON.stringify(previous)!==JSON.stringify(next)){if(!committed)await save(key,next);data[key]=next;changed.push(key);}
  }
  if(complete)for(const [key,previous] of Object.entries(data)){
    if(!previous?.AniRssBinding||groups.has(String(previous.bgmID)))continue;
    const next={...clone(previous),AniRssBinding:{...previous.AniRssBinding,active:false,deleted:true,lastSeenAt:now}};
    if(!(previous.TrackingStatusSource==='manual'&&previous.TrackingStatus==='ended')){
      next.TrackingStatus='ended';next.TrackingStatusSource='ani-rss';
    }
    next.AniRssBinding.trackingStatus=next.TrackingStatus;
    const willPromote=Boolean(mediaPromoter&&previous.TrackingStatus==='active'&&next.TrackingStatus==='ended'&&!next.AniRssPromoted);
    if(mediaOrganizer&&!willPromote)await mediaOrganizer({work:next,previous,binding:next.AniRssBinding,rows:undefined,episodes:[]});
    let committed=false;
    if(willPromote){
      const result=await mediaPromoter({work:next,commit:value=>save(key,value)});next=result.work;committed=true;
    }
    if(JSON.stringify(previous)!==JSON.stringify(next)){if(!committed)await save(key,next);data[key]=next;changed.push(key);}
  }
  return {changed,works:groups.size,subscriptions:subscriptions.length};
}

function createService({store,safeStorage,fetchImpl=globalThis.fetch,data,save,onChanged=()=>{},episodeResolver=async()=>[],mediaOrganizer,mediaPromoter,mediaBackfill}){
  const stored=()=>typeof store?.get==='function'?store.get(STORE_KEY)||{}:{};
  function secret(){const value=stored().secret;if(!value)return '';try{return safeStorage?.decryptString(Buffer.from(value,'base64'))||'';}catch{return '';}}
  function settings(){const value=stored();return {url:value.url||DEFAULT_URL,enabled:Boolean(value.enabled),hasApiKey:Boolean(value.secret),lastSyncAt:value.lastSyncAt||null,lastError:value.lastError||null};}
  async function saveSettings(input={}){
    const previous=stored(),next={...previous,url:normalizeUrl(input.url||previous.url||DEFAULT_URL),enabled:Boolean(input.enabled)};
    if(input.apiKey){if(!safeStorage?.isEncryptionAvailable?.())throw Error('系统加密不可用，无法保存 ANI-RSS API Key');next.secret=safeStorage.encryptString(String(input.apiKey).trim()).toString('base64');}
    if(input.clearApiKey)delete next.secret;
    store?.set?.(STORE_KEY,next);return settings();
  }
  async function request(endpoint,body,config=stored(),apiKey=secret()){
    if(typeof fetchImpl!=='function')throw Error('当前环境不支持连接 ANI-RSS');
    const response=await fetchImpl(new URL('api/'+endpoint,normalizeUrl(config.url||DEFAULT_URL)),{method:'POST',headers:{'Content-Type':'application/json',...(apiKey?{'api-key':apiKey}:{})},body:JSON.stringify(body??{})});
    const payload=await response.json();
    if(!response.ok||payload?.code&&!(Number(payload.code)>=200&&Number(payload.code)<300)&&Number(payload.code)!==0)throw Error(payload?.message||('ANI-RSS HTTP '+response.status));
    return payload;
  }
  async function list(config=stored(),apiKey=secret()){return snapshotOf(await request('listAni',{},config,apiKey));}
  async function media(subscriptions){
    const states=new Map(),queue=[...subscriptions];
    for(const row of subscriptions){const id=subjectId(row);if(!states.has(id))states.set(id,{rows:[],failed:false});}
    async function worker(){while(queue.length){const row=queue.shift(),id=subjectId(row),state=states.get(id);try{
      const payload=await request('playList',row);for(const item of payload.data||[])state.rows.push({...item,
        episode:episodeFromFilename(item.filename,item.episode),subscriptionId:subscriptionId(row),subgroup:row.subgroup||''});
    }catch{state.failed=true;}}}
    await Promise.all([worker(),worker(),worker()]);
    return new Map([...states].filter(([,state])=>!state.failed).map(([id,state])=>[id,state.rows]));
  }
  async function test(input={}){const config={...stored(),url:input.url||stored().url||DEFAULT_URL},snapshot=await list(config,input.apiKey||secret());return {ok:true,subscriptions:snapshot.subscriptions.length,complete:snapshot.complete};}
  async function sync(){
    const config=stored();if(!config.enabled)return {skipped:true};
    try{
      const snapshot=await list(config),mediaBySubject=await media(snapshot.subscriptions),episodesBySubject=new Map();
      await Promise.all([...mediaBySubject.keys()].map(async id=>{
        try{episodesBySubject.set(id,await episodeResolver(id));}
        catch{episodesBySubject.set(id,[]);}
      }));
      const result=await syncLibrary({data,subscriptions:snapshot.subscriptions,save,complete:snapshot.complete,mediaBySubject,episodesBySubject,mediaOrganizer,mediaPromoter});
      store?.set?.(STORE_KEY,{...config,lastSyncAt:new Date().toISOString(),lastError:null});
      if(result.changed.length)await onChanged(result.changed);
      return result;
    }catch(error){store?.set?.(STORE_KEY,{...config,lastError:error.message});throw error;}
  }
  async function repair(){
    const changed=[];
    for(const [key,current]of Object.entries(data)){
      if(!current?.AniRssBinding)continue;
      let next=current;
      if((current.AniRssBinding.files||[]).some(file=>!file.episodeId)){
        try{next=repairEpisodes(current,await episodeResolver(String(current.bgmID)));}catch{}
      }
      if(JSON.stringify(next)!==JSON.stringify(current)){await save(key,next);data[key]=next;changed.push(key);}
      await mediaBackfill?.(next);
    }
    if(changed.length)await onChanged(changed);
    return {changed,records:Object.values(data).filter(work=>work?.AniRssBinding).length};
  }
  return {settings,saveSettings,test,sync,repair,list,media};
}

function register({ipcMain,...options}){
  const service=createService(options);
  ipcMain.handle('ani-rss:settings',()=>service.settings());
  ipcMain.handle('ani-rss:save-settings',(_event,input)=>service.saveSettings(input));
  ipcMain.handle('ani-rss:test',(_event,input)=>service.test(input));
  ipcMain.handle('ani-rss:sync',()=>service.sync());
  const timer=setInterval(()=>service.sync().catch(()=>{}),5*60*1000);timer.unref?.();
  queueMicrotask(()=>service.repair().catch(()=>{}));
  queueMicrotask(()=>{if(service.settings().enabled)service.sync().catch(()=>{});});
  return {service,stop:()=>clearInterval(timer)};
}

module.exports={DEFAULT_URL,normalizeUrl,subjectId,flattenSubscriptions,snapshotOf,episodeFromFilename,applyMedia,repairEpisodes,syncLibrary,createService,register};
