'use strict';
const fs=require('node:fs'),path=require('node:path'),{randomUUID,createHash}=require('node:crypto');
const model=require('./media-catalog.cjs');
const clone=value=>JSON.parse(JSON.stringify(value));
function atomicJSON(filename,value){fs.mkdirSync(path.dirname(filename),{recursive:true});const tmp=filename+'.'+randomUUID()+'.tmp';try{fs.writeFileSync(tmp,JSON.stringify(value,null,2),{flag:'wx'});fs.renameSync(tmp,filename);}finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp);}}
function cachedChapters(directory,subjectId){const rows=[];let offset=0;for(let pages=0;pages<1000;pages++){const url='https://api.bgm.tv/v0/episodes?subject_id='+subjectId+'&limit=100&offset='+offset,file=path.join(directory,'metadata-cache',createHash('sha256').update(url).digest('hex')+'.json');let page;try{const cache=JSON.parse(fs.readFileSync(file,'utf8'));page=JSON.parse(cache.body);}catch{return rows;}if(!Array.isArray(page.data)||!page.data.length)return rows;rows.push(...page.data);offset+=page.data.length;if(offset>=Number(page.total))return rows;}return rows;}
class CatalogStore{
  constructor(directory){this.directory=directory;this.filename=path.join(directory,'media-catalog.json');this.state={schema:2,works:{}};this.load();}
  load(){try{const value=JSON.parse(fs.readFileSync(this.filename,'utf8'));if(value.schema!==2||!value.works)throw Error('版本目录格式不受支持');this.state=value;}catch(e){if(e.code!=='ENOENT')throw e;}}
  save(){atomicJSON(this.filename,this.state);}
  sync(work,report){const previous=this.state.works[work.WorkSaveNo],next=model.build(work,report,previous);if(next.chapters.some(c=>c.number==null))model.enrichChapters(next,cachedChapters(this.directory,next.subjectId));if(work.RenameBinding?.fingerprint)next.bindingFingerprint=work.RenameBinding.fingerprint;if(JSON.stringify(next)!==JSON.stringify(previous)){this.state.works[work.WorkSaveNo]=next;return true;}return false;}
  syncWorks(data,index,keys){
    const changed=new Map();
    for(const key of keys){
      const work=data[key],previous=this.state.works[key];
      if(work?.WorkSaveNo){
        const {filesOf,supportsEmbedded}=require('./subtitle-index.cjs');
        const files=filesOf(work).map(file=>({
          path:file,...index?.get(model.key(file)),embeddedDetection:supportsEmbedded(file),
        }));
        if(this.sync(work,{files}))changed.set(key,previous);
      }else if(previous){
        delete this.state.works[key];
        changed.set(key,previous);
      }
    }
    if(changed.size)try{this.save();}catch(error){
      for(const [key,previous] of changed)if(previous)this.state.works[key]=previous;else delete this.state.works[key];
      throw error;
    }
    return changed.keys();
  }
  syncMissing(data,index){
    if(!Object.keys(this.state.works).length){this.syncAll(data,index);return;}
    this.syncWorks(data,index,Object.keys(data).filter(key=>data[key]?.WorkSaveNo&&!this.state.works[key]));
  }
  reconcile(data,index,changed){
    const {supportsEmbedded}=require('./subtitle-index.cjs');
    const keys=new Set(changed);
    for(const [key,work] of Object.entries(data)){
      if(!work?.WorkSaveNo||keys.has(key))continue;
      const cached=this.state.works[key];
      if(!cached||cached.subjectId!==String(work.bgmID||'')||
        (cached.bindingFingerprint&&cached.bindingFingerprint!==work.RenameBinding?.fingerprint)){
        keys.add(key);
        continue;
      }
      if(cached.subtitleResources.some(resource=>resource.kind==='embedded'&&!resource.managed&&
        !supportsEmbedded(resource.videoPath||''))||cached.videoAssets.some(asset=>{
        const info=index.get(model.key(asset.path));
        const status=info?.probed||info?.state==='checked'?'checked':info?.state||'unknown';
        return info?.checked_at&&(!asset.observedAt||info.checked_at>asset.observedAt||
          (info.checked_at===asset.observedAt&&(asset.subtitleStatus!==status||
            Boolean(asset.hardSubtitles)!==(info.manual==='burned'))));
      })){
        keys.add(key);
        continue;
      }
      if(!cached.bindingFingerprint&&work.RenameBinding){
        const assets=new Map(cached.videoAssets.map(asset=>[model.key(asset.path),asset]));
        const files=(work.RenameBinding.files||[]).filter(file=>file.availability!=='removed'&&file.type!=='extra'&&
          (file.episodeId||file.episodeIds?.length));
        if(files.length!==assets.size||files.some(file=>{
          const asset=assets.get(model.key(file.path));
          return !asset||asset.source!==(file.source||null)||asset.taskId!==(file.taskId||null)||
            asset.availability!==(file.availability||'unknown');
        }))keys.add(key);
      }
    }
    return this.syncWorks(data,index,keys);
  }
  syncAll(data,index){if(!Object.keys(this.state.works).length){const backup=path.join(this.directory,'media-catalog-migration','legacy-library.json');if(!fs.existsSync(backup))atomicJSON(backup,{schema:1,createdAt:new Date().toISOString(),data});}this.syncWorks(data,index,Object.keys(data).filter(key=>data[key]?.WorkSaveNo));return this.summary();}
  summary(){const works=Object.values(this.state.works);return {schema:2,works:works.length,releases:works.reduce((n,w)=>n+w.releases.length,0),videoVersions:works.reduce((n,w)=>n+w.videoVersions.length,0),subtitleVersions:works.reduce((n,w)=>n+w.subtitleVersions.length,0),subtitleResources:works.reduce((n,w)=>n+w.subtitleResources.length,0)};}
  get(workId){const value=this.state.works[workId];if(!value)throw Error('版本目录尚未初始化，请重新读取媒体库');return clone(value);}
  commit(workId,catalog){const before=this.state.works[workId];this.state.works[workId]=clone(catalog);try{this.save();}catch(e){this.state.works[workId]=before;throw e;}return this.get(workId);}
  remapPaths(workId,mapping){const paths=new Map([...mapping].map(([from,to])=>[model.key(from),to]));const replace=value=>{if(typeof value==='string'&&path.isAbsolute(value))return paths.get(model.key(value))||value;if(Array.isArray(value))return value.map(replace);if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,replace(v)]));return value;};return this.commit(workId,replace(this.get(workId)));}
  edit(workId,changes){const catalog=this.get(workId);
    if(changes.createVariant){const {releaseId,variant}=changes.createVariant,release=catalog.releases.find(r=>r.id===releaseId),name=String(variant||'').trim();if(!release||!name||name.length>100)throw Error('请选择发布版本并填写变体名称');if(catalog.videoVersions.some(v=>v.releaseId===releaseId&&v.variant===name))throw Error('该发布已存在同名变体');catalog.videoVersions.push({id:model.id('video-version',randomUUID()),releaseId,variant:name,label:release.label+' · '+name,manual:true});}
    if(changes.assignVideos){const {versionId,assetIds}=changes.assignVideos;if(!catalog.videoVersions.some(v=>v.id===versionId)||!Array.isArray(assetIds)||!assetIds.length||assetIds.some(id=>!catalog.videoAssets.some(a=>a.id===id)))throw Error('请选择有效的视频和目标变体');catalog.videoAssignments??={};for(const asset of catalog.videoAssets)if(assetIds.includes(asset.id)){asset.videoVersionId=versionId;catalog.videoAssignments[asset.id]=versionId;}}
    if(changes.preferredVideoVersionId!==undefined){if(!catalog.videoVersions.some(v=>v.id===changes.preferredVideoVersionId))throw Error('视频版本不存在');catalog.preferredVideoVersionId=changes.preferredVideoVersionId;}
    if(changes.fallbackStandard!==undefined){if(typeof changes.fallbackStandard!=='boolean')throw Error('回退选项无效');catalog.fallbackStandard=changes.fallbackStandard;}
    if(changes.rename){const list=changes.rename.kind==='subtitle'?catalog.subtitleVersions:changes.rename.kind==='video'?catalog.videoVersions:catalog.releases,item=list.find(v=>v.id===changes.rename.id);if(!item)throw Error('版本不存在');const label=String(changes.rename.label||'').trim();if(!label||label.length>160)throw Error('版本名称需为 1–160 字');item.label=label;}
    if(changes.merge){const {from,to}=changes.merge;if(from===to)throw Error('请选择不同字幕版本');const source=catalog.subtitleVersions.find(v=>v.id===from),target=catalog.subtitleVersions.find(v=>v.id===to);if(!source||!target)throw Error('字幕版本不存在');for(const r of catalog.subtitleResources)if(r.subtitleVersionId===from)r.subtitleVersionId=to;for(const b of [...catalog.bindings,...catalog.applications])if(b.subtitleVersionId===from)b.subtitleVersionId=to;catalog.subtitleVersions=catalog.subtitleVersions.filter(v=>v.id!==from);target.manual=true;}
    if(changes.split){const {versionId,resourceIds,label}=changes.split,source=catalog.subtitleVersions.find(v=>v.id===versionId);if(!source||!Array.isArray(resourceIds)||!resourceIds.length||resourceIds.some(id=>!catalog.subtitleResources.some(r=>r.id===id&&r.subtitleVersionId===versionId)))throw Error('请选择同一字幕版本中的有效字幕资源');const name=String(label||'').trim();if(!name||name.length>160)throw Error('请填写新字幕版本名称');const sid=model.id('subtitle-version',randomUUID());catalog.subtitleVersions.push({id:sid,label:name,origin:'mixed',manual:true});for(const r of catalog.subtitleResources)if(resourceIds.includes(r.id))r.subtitleVersionId=sid;for(const b of catalog.bindings)if(resourceIds.includes(b.resourceId))b.subtitleVersionId=sid;const added=[];for(const a of catalog.applications.filter(a=>a.subtitleVersionId===versionId)){const moved=(a.outputs||[]).filter(o=>resourceIds.includes(o.resourceId));if(moved.length){a.outputs=a.outputs.filter(o=>!resourceIds.includes(o.resourceId));added.push({...a,id:model.id('application',sid+'|'+a.videoVersionId),subtitleVersionId:sid,outputs:moved});}}catalog.applications.push(...added);}
    if(changes.detach){const application=catalog.applications.find(a=>a.id===changes.detach);if(!application)throw Error('应用关系不存在');application.active=false;}
    if(changes.activate){const application=catalog.applications.find(a=>a.id===changes.activate);if(!application)throw Error('应用关系不存在');if(application.outputs.some(o=>!fs.existsSync(o.path)))throw Error('已应用的文件不完整，请重新预览并应用');for(const a of catalog.applications)if(a.videoVersionId===application.videoVersionId)a.active=a.id===application.id;}
    return this.commit(workId,catalog);
  }
  decorate(data){for(const work of Object.values(data))if(work?.WorkSaveNo&&this.state.works[work.WorkSaveNo]){const c=this.state.works[work.WorkSaveNo];work.MediaCatalog=clone({schema:c.schema,workId:c.workId,subjectId:c.subjectId,chapters:c.chapters,releases:c.releases,videoVersions:c.videoVersions,videoAssets:c.videoAssets,preferredVideoVersionId:c.preferredVideoVersionId,fallbackStandard:c.fallbackStandard,deferred:true});}return data;}
}
module.exports={CatalogStore,atomicJSON,cachedChapters};
