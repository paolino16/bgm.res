'use strict';
const fs=require('node:fs/promises'),path=require('node:path'),{constants}=require('node:fs'),{createHash,randomUUID}=require('node:crypto');
const {execFile}=require('node:child_process'),{promisify}=require('node:util');
const model=require('./media-catalog.cjs'),{atomicJSON}=require('./media-catalog-store.cjs');
const run=promisify(execFile),extensions=new Set(['.ass','.ssa','.srt','.vtt','.sub','.idx','.sup','.mks','.smi','.sami','.ttml']);
const hash=buffer=>createHash('sha256').update(buffer).digest('hex');
const safe=value=>String(value||'').replace(/[<>:"/\\|?*\x00-\x1f]/g,'_').replace(/[ .]+$/,'').slice(0,110)||'字幕';
const signature=stat=>[stat.dev,stat.ino,stat.size,stat.mtimeMs].join(':');
async function exists(file){try{await fs.lstat(file);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}}
async function copyJournaled(source,destination,journal,save){
  const before=await fs.stat(source),bytes=await fs.readFile(source);if(signature(before)!==signature(await fs.stat(source)))throw Error('复制期间字幕或字体源文件发生变化');
  const handle=await fs.open(destination,'wx');const stat=await handle.stat(),entry={path:destination,identity:[stat.dev,stat.ino]};journal.created.push(entry);
  try{save();await handle.writeFile(bytes);}finally{await handle.close();}
  entry.signature=signature(await fs.stat(destination));save();
}
function extension(resource){if(resource.kind!=='embedded')return path.extname(resource.path).toLowerCase();return {ass:'.ass',ssa:'.ssa',subrip:'.srt',srt:'.srt',webvtt:'.vtt',mov_text:'.srt',hdmv_pgs_subtitle:'.sup'}[resource.codec]||'.mks';}
function matchChapters(filename,chapters){
  const text=path.basename(filename,path.extname(filename)).normalize('NFKC');
  const range=text.match(/(?:\bEP|\[|\s-\s)(\d{1,3})\s*[-~～]\s*(\d{1,3})(?=\D|$)/i);
  if(range){const a=Number(range[1]),b=Number(range[2]);if(b<a||b-a>200)return [];const list=chapters.filter(c=>c.type===0&&Number(c.number)>=a&&Number(c.number)<=b);return list.length===b-a+1?list.map(c=>c.id):[];}
  const m=text.match(/(?:^|[^a-z0-9])(NCOP|NCED|SPECIAL|OVA|OAD|SP|OP|ED|PV|MAD|OTHER|EP|S\d+E)[ ._-]*(\d{1,5}(?:\.\d+)?)(?![a-z0-9])/i)||text.match(/[\[【(](\d{1,5}(?:\.\d+)?)(?:v\d+)?[\]】)]/i)||text.match(/(?:\s-\s|第)(\d{1,5}(?:\.\d+)?)(?=\s|[话話集.[(]|$)/i)||text.match(/(?:^|[ ._-])(\d{1,5}(?:\.\d+)?)(?:v\d+)?(?=(?:\.[a-z][^.]*.*)?$)/i);
  if(!m)return [];const type=m.length>2?({NCOP:2,NCED:3,SP:1,SPECIAL:1,OVA:1,OAD:1,OP:2,ED:3,PV:4,MAD:5,OTHER:6}[m[1].toUpperCase()]||0):0,number=Number(m.length>2?m[2]:m[1]),matches=chapters.filter(c=>c.type===type&&Number(c.number)===number);return matches.length===1?[matches[0].id]:[];
}
class SubtitleEditions{
  constructor({store,index,refresh=async()=>{},execute=run,ffmpeg=path.resolve(__dirname,'../mpv/ffmpeg.exe')}){Object.assign(this,{store,index,refresh,execute,ffmpeg});this.root=path.join(store.directory,'subtitle-library');}
  async own(file,kind='assets'){
    const before=await fs.stat(file);if(!before.isFile()||before.size===0)throw Error('字幕或字体文件为空：'+file);
    const bytes=await fs.readFile(file);if(signature(before)!==signature(await fs.stat(file)))throw Error('源文件正在变化，请重新预览');
    const digest=hash(bytes),folder=path.join(this.root,kind),target=path.join(folder,digest+path.extname(file).toLowerCase());await fs.mkdir(folder,{recursive:true});
    try{await fs.writeFile(target,bytes,{flag:'wx'});}catch(e){if(e.code!=='EEXIST')throw e;if(hash(await fs.readFile(target))!==digest)throw Error('受管理的字幕文件校验失败');}
    return {path:target,hash:digest,filename:path.basename(file)};
  }
  async fontFiles(folder){const result=[];for(const root of [folder,path.join(folder,'fonts'),path.join(folder,'Fonts')]){let entries;try{entries=await fs.readdir(root,{withFileTypes:true});}catch(e){if(e.code==='ENOENT')continue;throw e;}for(const e of entries)if(e.isFile()&&/\.(ttf|otf|ttc|woff2?)$/i.test(e.name))result.push(path.join(root,e.name));}return [...new Set(result)];}
  async previewImport(workId,{files=[],folder}={}){
    const catalog=this.store.get(workId);if(folder){const walk=async root=>{for(const entry of await fs.readdir(root,{withFileTypes:true})){if(entry.isSymbolicLink())continue;const target=path.join(root,entry.name);if(entry.isDirectory())await walk(target);else if(extensions.has(path.extname(entry.name).toLowerCase()))files.push(target);}};await walk(folder);}
    const rows=[];for(const file of [...new Set(files)]){if(!extensions.has(path.extname(file).toLowerCase()))continue;const stat=await fs.stat(file);if(!stat.isFile())continue;
      const suffix=path.basename(file,path.extname(file)).match(/\.((?:chs|cht|jpsc|jptc|zh|ja|en|eng|sc|tc)(?:\.[^.]+)*)$/i)?.[1]||'';
      const creator=model.subtitleName(suffix),editionLabel=creator!=='随附外挂'?creator:folder?path.basename(path.dirname(file)===folder?folder:path.dirname(file)):path.basename(path.dirname(file));
      rows.push({source:file,signature:signature(stat),chapterIds:matchChapters(file,catalog.chapters),editionLabel,language:suffix.split('.')[0]||'',suffix,fonts:await this.fontFiles(path.dirname(file))});
    }return {rows,chapters:catalog.chapters};
  }
  async import(workId,{rows}){
    if(!Array.isArray(rows)||!rows.length)throw Error('没有可导入的字幕资源');const catalog=this.store.get(workId),chapterIds=new Set(catalog.chapters.map(c=>c.id)),versions=new Map(),counted=[];
    for(const row of rows){if(row.skip)continue;if(!extensions.has(path.extname(row.source||'').toLowerCase())||!Array.isArray(row.chapterIds)||!row.chapterIds.length||row.chapterIds.some(c=>!chapterIds.has(c)))throw Error('请为每份字幕选择有效章节；合集可多选');
      if(signature(await fs.stat(row.source))!==row.signature)throw Error('字幕源文件已变化，请重新预览');const name=String(row.editionLabel||'').trim();if(!name||name.length>160)throw Error('请填写字幕版本名称');
      if(!versions.has(name)){const sid=model.id('subtitle-version',randomUUID());versions.set(name,sid);catalog.subtitleVersions.push({id:sid,label:name,origin:'import',manual:true});}
      const managed=await this.own(row.source),fonts=[];for(const font of await this.fontFiles(path.dirname(row.source)))fonts.push(await this.own(font,'fonts'));
      const sid=versions.get(name);catalog.subtitleResources.push({id:model.id('subtitle',sid+'|'+managed.hash+'|'+model.setKey(row.chapterIds)),subtitleVersionId:sid,kind:'external',managed:true,path:managed.path,hash:managed.hash,originalFilename:path.basename(row.source),language:String(row.language||''),suffix:String(row.suffix||''),chapterIds:[...new Set(row.chapterIds)],fonts});counted.push(row.source);
    }
    if(!counted.length)throw Error('全部字幕都被跳过');
    // Bitmap pairs are indivisible assets; keep both under the same edition and chapters.
    for(const r of catalog.subtitleResources.filter(r=>r.managed&&versions.has(catalog.subtitleVersions.find(v=>v.id===r.subtitleVersionId)?.label))){if(path.extname(r.originalFilename||'').toLowerCase()==='.idx'&&!catalog.subtitleResources.some(o=>o.subtitleVersionId===r.subtitleVersionId&&o.originalFilename===r.originalFilename.replace(/\.idx$/i,'.sub')&&model.setKey(o.chapterIds)===model.setKey(r.chapterIds)))throw Error('IDX/SUB 字幕必须成对导入并匹配同一章节');}
    this.store.commit(workId,catalog);return {count:counted.length,versions:versions.size,sources:counted,catalog};
  }
  async materialize(resource){
    if(resource.kind!=='embedded'){
      if(resource.fonts)return {path:resource.path,fonts:resource.fonts};
      const folders=new Set([path.dirname(resource.path)]);for(const catalog of Object.values(this.store.state.works)){const source=catalog.videoAssets.find(v=>v.id===resource.sourceVideoAssetId);if(source){if(source.source)folders.add(path.dirname(source.source));const version=catalog.videoVersions.find(v=>v.id===source.videoVersionId),release=catalog.releases.find(r=>r.id===version?.releaseId);if(release?.sourceRoot)folders.add(release.sourceRoot);break;}}
      const fonts=new Map();for(const folder of folders)for(const file of await this.fontFiles(folder)){const font=await this.own(file,'fonts');fonts.set(font.hash,font);}return {path:resource.path,fonts:[...fonts.values()]};
    }
    const stat=await fs.stat(resource.videoPath),cacheId=hash(Buffer.from(resource.id+'|'+signature(stat))),folder=path.join(this.root,'extracted',cacheId),manifest=path.join(folder,'asset.json');
    try{const cached=JSON.parse(await fs.readFile(manifest,'utf8'));if(await exists(cached.path)&&await Promise.all(cached.fonts.map(f=>exists(f.path))).then(r=>r.every(Boolean)))return cached;}catch(e){if(e.code!=='ENOENT'&&!(e instanceof SyntaxError))throw e;}
    const tool=await require('./subtitle-index.cjs').findProbe(),media=await require('./subtitle-index.cjs').probeMedia(resource.videoPath,tool),track=media.internal[resource.subtitleIndex];
    if(!track||track.codec!==resource.codec||track.language!==resource.language||(resource.title&&track.title!==resource.title))throw Error('内封字幕轨已变化，请重新扫描并选择版本');
    const staging=path.join(this.root,'extracting',randomUUID());await fs.mkdir(staging,{recursive:true});
    try{const ext=extension(resource),output=path.join(staging,'subtitle'+ext),args=['-hide_banner','-nostdin','-v','error'];const fonts=[];
      for(const a of media.attachments||[])if(/\.(ttf|otf|ttc|woff2?)$/i.test(a.filename)||/font|ttf|otf/i.test(a.mime||a.codec||'')){const name='font-'+a.attachmentIndex+(path.extname(a.filename)||'.ttf');const file=path.join(staging,name);args.push('-dump_attachment:t:'+a.attachmentIndex,file);fonts.push(file);}
      args.push('-i',resource.videoPath,'-map','0:s:'+resource.subtitleIndex,'-c:s',resource.codec==='mov_text'?'srt':'copy');if(ext==='.mks')args.push('-f','matroska');args.push(output);
      await this.execute(this.ffmpeg,args,{windowsHide:true,timeout:180000,maxBuffer:2*1024*1024});if(signature(stat)!==signature(await fs.stat(resource.videoPath)))throw Error('提取期间视频发生变化，请重新扫描');
      const owned=await this.own(output),ownedFonts=[];for(const font of fonts)ownedFonts.push(await this.own(font,'fonts'));const result={path:owned.path,fonts:ownedFonts};await fs.mkdir(folder,{recursive:true});atomicJSON(manifest,result);return result;
    }finally{await fs.rm(staging,{recursive:true,force:true});}
  }
  async previewApply(workId,{subtitleVersionId,videoVersionId,skipExisting=true}){
    const catalog=this.store.get(workId),subtitle=catalog.subtitleVersions.find(v=>v.id===subtitleVersionId),version=catalog.videoVersions.find(v=>v.id===videoVersionId);if(!subtitle||!version)throw Error('请选择字幕版本和视频版本');
    const rows=[],skipped=[],resources=catalog.subtitleResources.filter(r=>r.subtitleVersionId===subtitle.id);
    for(const video of catalog.videoAssets.filter(v=>v.videoVersionId===version.id)){
      const candidates=resources.filter(r=>model.setKey(r.chapterIds)===model.setKey(video.chapterIds));
      const label=video.chapterIds.map(c=>catalog.chapters.find(v=>v.id===c)?.label||c).join('、');
      let videoStat,originalStat;try{videoStat=await fs.stat(video.path);if(!videoStat.isFile())throw Error('not a file');originalStat=video.source?await fs.stat(video.source):videoStat;if(!originalStat.isFile())throw Error('not a file');}catch{skipped.push({chapter:label,reason:'视频或原始路径不可访问'});continue;}
      if(!candidates.length){skipped.push({chapter:label,reason:'没有相同章节集合的字幕'});continue;}
      const info=this.index?.get(model.key(video.path)),native=candidates.filter(r=>r.sourceVideoAssetId===video.id);
      if(skipExisting!==false&&!native.length&&info?.external?.length){skipped.push({chapter:label,reason:'目标已有外挂字幕'});continue;}
      const destinations=new Set();let reason=null;const pending=[];
      for(const resource of native.length?native:candidates){
        const origin=resource.kind==='embedded'?resource.videoPath:resource.path;let stat;try{stat=await fs.stat(origin);}catch{reason='字幕来源离线或已移除';break;}
        const suffix=safe(skipExisting===false?[resource.suffix||resource.language||'und',subtitle.label,resource.kind==='embedded'?(resource.title||'轨道'+(resource.subtitleIndex+1)):''].filter(Boolean).join('.'):resource.suffix||[resource.language||'und',subtitle.label,resource.kind==='embedded'?(resource.title||'轨道'+(resource.subtitleIndex+1)):''].filter(Boolean).join('.')),ext=extension(resource),target=path.join(path.dirname(video.path),path.basename(video.path,path.extname(video.path))+'.'+suffix+ext);
        if(destinations.has(model.key(target))){reason='同一章节存在重复字幕轨，请拆分字幕版本或选择资源';break;}destinations.add(model.key(target));
        if(!native.length&&await exists(target)){reason='目标已有同名字幕';break;}
        pending.push({resourceId:resource.id,videoAssetId:video.id,chapter:label,target,suffix,native:resource.sourceVideoAssetId===video.id,signature:signature(stat),videoSignature:signature(videoStat),originalSignature:signature(originalStat)});
      }
      if(reason)skipped.push({chapter:label,reason});else rows.push(...pending);
    }
    return {rows,skipped,token:hash(Buffer.from(JSON.stringify({rows,skipped,subtitleVersionId,videoVersionId,skipExisting:skipExisting!==false})))};
  }
  async apply(workId,body){
    const plan=await this.previewApply(workId,body);if(body.token!==plan.token)throw Error('字幕或目标已变化，请重新预览');if(!plan.rows.length)return {count:0,skipped:plan.skipped.length};
    const catalog=this.store.get(workId),before=this.store.get(workId),operation=path.join(this.root,'operations',randomUUID());await fs.mkdir(operation,{recursive:true});
    const journal={state:'preparing',workId,before,created:[],records:{},updatedRecords:{}};const save=()=>atomicJSON(path.join(operation,'journal.json'),journal);save();
    try{const outputs=[];for(const row of plan.rows){const resource=catalog.subtitleResources.find(r=>r.id===row.resourceId),video=catalog.videoAssets.find(v=>v.id===row.videoAssetId);
        if(row.native){const material=resource.kind==='external'?await this.materialize(resource):null;if(material)resource.fonts=material.fonts;outputs.push({path:resource.path||video.path,videoAssetId:video.id,resourceId:resource.id,native:true,fonts:material?.fonts.map(f=>f.path)||[]});continue;}
        const material=await this.materialize(resource),physical=await fs.realpath(video.path),original=video.source||physical;
        if(material.fonts.length)resource.fonts=material.fonts;
        const targetFor=base=>path.join(path.dirname(base),path.basename(base,path.extname(base))+'.'+row.suffix+path.extname(material.path));
        const destinations=[...new Map([targetFor(original),row.target,targetFor(physical)].map(p=>[model.key(p),path.resolve(p)])).values()];
        for(const destination of destinations){await fs.mkdir(path.dirname(destination),{recursive:true});await copyJournaled(material.path,destination,journal,save);}
        const fontFolders=new Set([path.dirname(video.path),path.dirname(original),path.dirname(physical)]),installedFonts=[];
        for(const folder of fontFolders)for(const font of material.fonts){const destination=path.join(folder,'fonts',body.subtitleVersionId,font.hash+path.extname(font.path));if(!(await exists(destination))){await fs.mkdir(path.dirname(destination),{recursive:true});await copyJournaled(font.path,destination,journal,save);}else if(hash(await fs.readFile(destination))!==font.hash)throw Error('目标字体文件已变化，请核对：'+destination);installedFonts.push(destination);}
        outputs.push({path:row.target,videoAssetId:video.id,resourceId:resource.id,fonts:installedFonts.filter(p=>model.key(p).startsWith(model.key(path.dirname(video.path))+'/fonts/'))});
        if(video.taskId){const recordPath=path.join(this.store.directory,'rename','record',video.taskId+'.json');if(!journal.records[recordPath])journal.records[recordPath]=JSON.parse(await fs.readFile(recordPath,'utf8'));const record=journal.updatedRecords[recordPath]||JSON.parse(JSON.stringify(journal.records[recordPath]));record.entries??=Object.fromEntries(Object.entries(record).filter(([k])=>path.isAbsolute(k)));record.entries[targetFor(original)]={target:row.target,...(model.key(targetFor(physical))!==model.key(row.target)&&model.key(targetFor(physical))!==model.key(targetFor(original))?{mirror:targetFor(physical)}:{})};journal.updatedRecords[recordPath]=record;save();}
      }
      for(const [file,record]of Object.entries(journal.updatedRecords))atomicJSON(file,record);
      const aid=model.id('application',body.subtitleVersionId+'|'+body.videoVersionId);catalog.applications=catalog.applications.filter(a=>a.id!==aid);catalog.applications.push({id:aid,subtitleVersionId:body.subtitleVersionId,videoVersionId:body.videoVersionId,active:true,outputs});this.store.commit(workId,catalog);journal.state='completed';save();
    }catch(e){await this.rollback(journal);journal.state='rolled_back';save();throw e;}
    let warning='';try{await this.refresh([...new Set(plan.rows.map(row=>catalog.videoAssets.find(v=>v.id===row.videoAssetId).path))]);}catch(e){warning='字幕已应用，状态刷新待重试：'+e.message;}return {count:plan.rows.length,skipped:plan.skipped.length,warning};
  }
  async rollback(journal){for(const value of [...journal.created].reverse())if(await exists(value.path)){const stat=await fs.stat(value.path);if(value.signature?signature(stat)!==value.signature:JSON.stringify([stat.dev,stat.ino])!==JSON.stringify(value.identity))throw Error('文件已被外部修改，请保留操作日志并核对：'+value.path);await fs.unlink(value.path);}for(const [file,record]of Object.entries(journal.records)){const current=JSON.parse(await fs.readFile(file,'utf8'));if(JSON.stringify(current)!==JSON.stringify(record)&&JSON.stringify(current)!==JSON.stringify(journal.updatedRecords[file]))throw Error('整理记录已被外部修改，未覆盖：'+file);atomicJSON(file,record);}this.store.commit(journal.workId,journal.before);}
  async needsRecovery(){const root=path.join(this.root,'operations');let entries;try{entries=await fs.readdir(root);}catch(e){if(e.code==='ENOENT')return false;throw e;}for(const entry of entries){try{const j=JSON.parse(await fs.readFile(path.join(root,entry,'journal.json'),'utf8'));if(!['completed','rolled_back'].includes(j.state))return true;}catch(e){if(e.code!=='ENOENT')throw e;}}return false;}
  async recover(){const root=path.join(this.root,'operations');let entries;try{entries=await fs.readdir(root);}catch(e){if(e.code==='ENOENT')return;throw e;}for(const entry of entries){const file=path.join(root,entry,'journal.json');let j;try{j=JSON.parse(await fs.readFile(file,'utf8'));}catch(e){if(e.code==='ENOENT')continue;throw e;}if(!['completed','rolled_back'].includes(j.state)){await this.rollback(j);j.state='rolled_back';atomicJSON(file,j);}}}
}
module.exports={SubtitleEditions,matchChapters,extension,signature,safe};
