'use strict';
// mpv file-local options are restored between files: https://mpv.io/manual/stable/#properties
const fs=require('node:fs/promises'),path=require('node:path'),{createHash}=require('node:crypto'),{spawn}=require('node:child_process');
const model=require('./media-catalog.cjs');
async function prepare({work,file,directory}){
  const catalog=work.MediaCatalog;if(!catalog)return null;const history=catalog.applications,applications=history.filter(a=>a.active!==false);
  const videos=require('./episode-playlist.cjs').regularPlaylist(work,file),manifest={},allFonts=new Set();let count=0;
  for(const videoPath of videos){const video=catalog.videoAssets.find(v=>model.key(v.path)===model.key(videoPath));if(!video)continue;
    const outputs=applications.flatMap(a=>(a.outputs||[]).filter(o=>o.videoAssetId===video.id));if(!outputs.length&&!history.some(a=>(a.outputs||[]).some(o=>o.videoAssetId===video.id)))continue;
    for(const font of outputs.flatMap(o=>o.fonts||[]))allFonts.add(font);
    manifest[model.key(videoPath)]={subtitles:outputs.filter(o=>!o.native||catalog.subtitleResources.find(r=>r.id===o.resourceId)?.kind==='external').map(o=>o.path),nativeIndexes:outputs.filter(o=>o.native).map(o=>catalog.subtitleResources.find(r=>r.id===o.resourceId)).filter(r=>r?.kind==='embedded').map(r=>r.subtitleIndex)};count++;
  }
  if(!count)return null;
  // The bundled mpv predates --sub-fonts-dir; an isolated config/fonts directory
  // loads the same font assets on both old and current mpv without installation.
  const configDirectory=path.join(directory,'subtitle-library','playback-fonts',model.id('config',[...allFonts].sort().join('|'))),fontDirectory=path.join(configDirectory,'fonts');await fs.mkdir(fontDirectory,{recursive:true});
  for(const source of allFonts){const target=path.join(fontDirectory,path.basename(source));try{await fs.copyFile(source,target,require('node:fs').constants.COPYFILE_EXCL);}catch(e){if(e.code!=='EEXIST')throw e;}}
  const folder=path.join(directory,'subtitle-library','playback',createHash('sha256').update(JSON.stringify({videos,manifest})).digest('hex'));await fs.mkdir(folder,{recursive:true});await fs.writeFile(path.join(folder,'manifest.json'),JSON.stringify(manifest),'utf8');
  const manifestLiteral='"'+[...Buffer.from(path.join(folder,'manifest.json'),'utf8')].map(byte=>'\\'+String(byte).padStart(3,'0')).join('')+'"';
  const script=path.join(folder,'subtitles.lua');await fs.writeFile(script,`local mp = require 'mp'
local utils = require 'mp.utils'
local f = assert(io.open(${manifestLiteral}, 'rb'))
local manifest = utils.parse_json(f:read('*a')); f:close()
local function entry()
  local p = mp.get_property('path', ''):gsub('\\\\', '/'):lower()
  return manifest[p]
end
mp.add_hook('on_load', 50, function()
  local e = entry(); if not e then return end
  mp.set_property_native('file-local-options/sub-files', e.subtitles)
  mp.set_property('file-local-options/sub-auto', 'no')
end)
`,'utf8');return {files:videos,script,fontDirectory,configDirectory};
}
async function play(options,{executable=path.resolve(__dirname,'../mpv/mpv.exe'),launch}={}){
  const prepared=await prepare(options);if(!prepared)return null;await fs.access(executable);
  const args=['--config-dir='+prepared.configDirectory,'--script='+prepared.script,...prepared.files];if(launch)await launch(executable,args);else await new Promise((resolve,reject)=>{const child=spawn(executable,args,{detached:true,stdio:'ignore',windowsHide:true});child.once('error',reject);child.once('spawn',()=>{child.unref();resolve();});});return {...prepared,managedSubtitles:true};
}
module.exports={prepare,play};
