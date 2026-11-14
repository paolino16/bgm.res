'use strict';
// Run against the existing library without opening or rewriting its NeDB database.
const fs=require('node:fs/promises'),path=require('node:path'),{createHash}=require('node:crypto');
const model=require('../js/media-catalog.cjs'),{CatalogStore,atomicJSON}=require('../js/media-catalog-store.cjs');
async function readLibrary(directory){const docs=new Map();for(const line of (await fs.readFile(path.join(directory,'MediaData.db'),'utf8')).split(/\r?\n/)){if(!line.trim())continue;const row=JSON.parse(line);if(row.$$deleted)docs.delete(row._id);else if(row._id)docs.set(row._id,typeof row.data==='string'?JSON.parse(row.data):row.data);}return Object.fromEntries(docs);}
async function migrate(directory,{apply=false,probe=false,locked=false}={}){
  if(apply&&!locked)return require('../js/media-operation-lock.cjs').withMediaLock(path.join(directory,'rename'),()=>migrate(directory,{apply,probe,locked:true}));
  const data=await readLibrary(directory),{SubtitleIndex,createScanContext,filesOf}=require('../js/subtitle-index.cjs'),index=new SubtitleIndex({directory});await index.load();
  const context=createScanContext();let checked=0,offline=0;const all=[...new Set(Object.values(data).filter(w=>w?.WorkSaveNo).flatMap(filesOf))];let cursor=0;const worker=async()=>{while(cursor<all.length){const info=await index.inspect(all[cursor++],false,context,{externalOnly:!probe});checked++;if(info.state==='unavailable')offline++;}};await Promise.all([worker(),worker()]);
  const store=new CatalogStore(directory),next={schema:2,works:{}};
  for(const work of Object.values(data))if(work?.WorkSaveNo){const catalog=model.build(work,{files:filesOf(work).map(file=>({path:file,...index.index.get(model.key(file))}))},store.state.works[work.WorkSaveNo]);if(catalog.chapters.some(c=>c.number==null))model.enrichChapters(catalog,require('../js/media-catalog-store.cjs').cachedChapters(directory,catalog.subjectId));next.works[work.WorkSaveNo]=catalog;}
  const report={schema:2,mode:apply?'applied':'dry-run',createdAt:new Date().toISOString(),works:Object.keys(next.works).length,videoAssets:Object.values(next.works).reduce((n,w)=>n+w.videoAssets.length,0),subtitleVersions:Object.values(next.works).reduce((n,w)=>n+w.subtitleVersions.length,0),subtitleResources:Object.values(next.works).reduce((n,w)=>n+w.subtitleResources.length,0),checked,offline,physicalMediaWrites:0,databaseWrites:0,unprobedVideos:0};
  const currentInfos=all.map(file=>index.index.get(model.key(file)));
  report.unprobedVideos=currentInfos.filter(info=>!info?.probed&&info?.state!=='checked').length;
  report.probeFailures=currentInfos.filter(info=>info?.state==='error').map(info=>({path:info.path,error:info.error}));
  if(apply){const backup=path.join(directory,'media-catalog-migration',new Date().toISOString().replace(/[:.]/g,'-'));await fs.mkdir(backup,{recursive:true});report.backup=backup;report.originalFiles=[];
    for(const name of ['MediaData.db','subtitle-index.json','media-catalog.json']){try{const bytes=await fs.readFile(path.join(directory,name));await fs.writeFile(path.join(backup,name),bytes,{flag:'wx'});report.originalFiles.push({name,sha256:createHash('sha256').update(bytes).digest('hex')});}catch(e){if(e.code!=='ENOENT')throw e;}}
    atomicJSON(path.join(backup,'legacy-library.json'),data);store.state=next;store.save();atomicJSON(path.join(directory,'media-catalog-migration','report.json'),report);
  }return {report,catalog:next};
}
if(require.main===module)(async()=>{const option=process.argv.indexOf('--directory'),directory=option>=0?path.resolve(process.argv[option+1]):path.dirname(JSON.parse(await fs.readFile(path.resolve(__dirname,'../engine/.bgm-storage.json'),'utf8')).renameData);const result=await migrate(directory,{apply:process.argv.includes('--apply'),probe:process.argv.includes('--probe')});console.log(JSON.stringify(result.report,null,2));})().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={migrate,readLibrary};
