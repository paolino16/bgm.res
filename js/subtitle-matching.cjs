const path=require('node:path');

// Match the EP numbers displayed in the library, not numbers guessed from filenames.
function chapterBindings(work){
  const chapters=[];
  for(const [key,slot]of Object.entries(work.EPDetails||{})){
    if(slot.Collection)continue;
    const number=Number(slot.EpisodeNumber||slot.LocalIndex||key.match(/^EP(\d+)$/)?.[1]);
    if(!Number.isFinite(number)||number<=0)continue;
    const files=[slot.AbsolutePath,...(slot.Versions||[]).map(version=>version.path),
      slot.URL&&work.URL?path.resolve(work.URL,slot.URL):null].filter(Boolean);
    chapters.push({id:key,number,kind:'EP',videos:[...new Set(files)]});
  }
  return chapters;
}

function videoVersions(work){
  if(work.MediaCatalog){const regular=new Set(chapterBindings(work).flatMap(c=>c.videos).map(file=>path.resolve(file).toLowerCase())),catalog=work.MediaCatalog;
    return catalog.videoVersions.map(v=>({id:v.id,label:v.label,folder:catalog.releases.find(r=>r.id===v.releaseId)?.sourceRoot||'',videos:catalog.videoAssets.filter(a=>a.videoVersionId===v.id&&regular.has(path.resolve(a.path).toLowerCase())).map(a=>a.path)})).filter(v=>v.videos.length);
  }

  const {subtitleGroup}=require('./desktop-actions.cjs'),groups=new Map();
  for(const chapter of chapterBindings(work))for(const file of chapter.videos){
    const folder=path.dirname(file),group=subtitleGroup(work,file);
    const edition=[...path.basename(file,path.extname(file)).matchAll(/\[([^\]]+)\]/g)].map(match=>match[1]).filter(value=>value.toLowerCase()!==group.toLowerCase()).join(' · ');
    const id=path.resolve(folder).toLowerCase()+'|'+group.toLowerCase()+'|'+edition.toLowerCase();
    if(!groups.has(id))groups.set(id,{id,label:[group,edition].filter(Boolean).join(' · ')||path.basename(folder),folder,videos:[]});
    const version=groups.get(id);if(!version.videos.includes(file))version.videos.push(file);
  }
  return [...groups.values()];
}
module.exports={chapterBindings,videoVersions};
