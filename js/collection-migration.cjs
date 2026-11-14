'use strict';
const path=require('node:path');
const {collectionRange}=require('./collection-name.cjs');
// All writes go through the normal transactional collection rename operation.
async function migrateCollections({data,loadCatalogue,rename}){
  const report={version:1,changed:[],errors:[]},catalogues=new Map();
  for(const [id,work]of Object.entries(data)){
    if(!work?.WorkSaveNo)continue;
    const files=(work.RenameBinding?.files||[]).filter(file=>file.collection&&(!file.availability||file.availability==='available'));
    for(const file of files)try{
      const sid=String(work.bgmID);
      if(!catalogues.has(sid))catalogues.set(sid,await loadCatalogue(sid));
      const episodes=catalogues.get(sid),selected=(file.episodeIds||[]).map(id=>episodes.find(ep=>String(ep.id)===String(id)));
      if(selected.length<2||selected.some(ep=>!ep))throw Error('合集缺少完整章节目录');
      const range=collectionRange(selected),stem=path.basename(file.path,path.extname(file.path));
      if(stem.endsWith(' '+range)||stem.replace(/ \[[^\]]+\]$/,'').endsWith(' '+range))continue;
      const next=await rename({id,file:file.path,episodeIds:file.episodeIds,episodes});
      report.changed.push({id,before:file.path,after:next,range});
    }catch(error){report.errors.push({id,file:file.path,error:error.message});}
  }
  return report;
}
module.exports={migrateCollections};
