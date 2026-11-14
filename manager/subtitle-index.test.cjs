const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs/promises');const path=require('node:path');const os=require('node:os');
const {SubtitleIndex,summary,summaryLabel}=require('../js/subtitle-index.cjs');
const {createScanContext}=require('../js/subtitle-index.cjs');
async function fixture(t,probeFile=async()=>[]){const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-subs-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));const index=new SubtitleIndex({directory,probeFile,resolveTool:async()=>({})});const video=path.join(directory,'Show.mkv');await fs.writeFile(video,'video');const work={EPDetails:{EP1:{Versions:[{path:video}]}}};return {directory,index,video,work};}
test('external matching prefers the longest video stem and rescans sidecars without reprobe',async t=>{let probes=0;const {directory,index,video,work}=await fixture(t,async()=>{probes++;return [];});await fs.writeFile(path.join(directory,'Show.01.mkv'),'video');await fs.writeFile(path.join(directory,'Show.01.chs.ass'),'subtitle');await index.scan(work);assert.equal(index.details(work).summary.covered,0);await fs.writeFile(path.join(directory,'Show.chs.ass'),'subtitle');await index.scan(work);assert.equal(index.details(work).summary.covered,1);assert.equal(probes,1);await fs.unlink(path.join(directory,'Show.chs.ass'));await index.scan(work);assert.equal(index.details(work).summary.uncertain,1);});
test('embedded tracks count as present and hardcoded subtitles require manual confirmation',async t=>{const {index,video,work}=await fixture(t,async()=>[{language:'zho',codec:'ass'}]);await index.scan(work);assert.equal(index.details(work).summary.covered,1);assert.match(index.details(work).files[0].label,/内封/);const other=await fixture(t);await other.index.scan(other.work);assert.equal(other.index.details(other.work).summary.status,'unconfirmed');await other.index.mark(other.video,'burned');assert.equal(other.index.details(other.work).summary.status,'complete');await other.index.mark(other.video,'none');assert.equal(other.index.details(other.work).summary.status,'missing');});
test('changed files invalidate track cache and manual declarations',async t=>{let probes=0;const {index,video,work}=await fixture(t,async()=>{probes++;return [];});await index.scan(work);await index.mark(video,'burned');await fs.writeFile(video,'replacement-video');await index.scan(work);assert.equal(probes,2);assert.equal(index.details(work).files[0].manual,undefined);assert.equal(index.details(work).summary.status,'unconfirmed');});
test('probe errors and offline files stay unknown, with manual evidence preserved across disconnects',async t=>{const {index,video,work}=await fixture(t,async()=>{throw Error('probe failed');});await index.scan(work);assert.equal(index.details(work).summary.status,'unknown');await index.mark(video,'burned');assert.equal(index.details(work).summary.status,'complete');const saved=video+'.offline';await fs.rename(video,saved);await index.scan(work);assert.equal(index.details(work).summary.status,'unknown');await fs.rename(saved,video);await index.scan(work);assert.equal(index.details(work).summary.status,'complete');});
test('one subtitled version covers a chapter, and per-file results survive reload',async t=>{const {directory,index,video,work}=await fixture(t);const alt=path.join(directory,'Alt.mkv');await fs.writeFile(alt,'video');work.EPDetails.EP1.Versions.push({path:alt});await fs.writeFile(path.join(directory,'Alt.srt'),'subtitle');await index.scan(work);assert.equal(index.details(work).summary.covered,1);const loaded=new SubtitleIndex({directory});await loaded.load();assert.equal(loaded.details(work).summary.covered,1);assert.match(summaryLabel(loaded.details(work).summary),/全剧有字幕/);});
test('shared media probes retain duration without changing subtitle detection',async t=>{const {directory,index,work}=await fixture(t,async()=>({internal:[{codec:'ass',language:'zho'}],durationSeconds:1423}));await index.scan(work);assert.equal(index.details(work).summary.covered,1);assert.equal(index.details(work).files[0].durationSeconds,1423);const loaded=new SubtitleIndex({directory});await loaded.load();assert.equal(loaded.details(work).files[0].durationSeconds,1423);});

test('a batch reads shared subtitle directories once and the next scan sees newly added sidecars',async t=>{
 const {directory,index,video,work}=await fixture(t);const files=[video];for(let n=1;n<48;n++){const f=path.join(directory,'Show EP'+n+'.mkv');await fs.writeFile(f,'video');files.push(f);}let reads=0;
 const context=createScanContext({readDirectory:async(...args)=>{reads++;return fs.readdir(...args);}});await index.scanFiles(files,{context});assert.equal(reads,3);
 await fs.mkdir(path.join(directory,'Subs'));await fs.writeFile(path.join(directory,'Subs','Show.chs.ass'),'subtitle');await index.scan(work);assert.equal(index.details(work).summary.covered,1);
});

test('sidecar-only refresh skips probes and later full detection still probes unknown tracks',async t=>{
 let probes=0;const {directory,index,video,work}=await fixture(t,async()=>{probes++;return [];});await fs.writeFile(path.join(directory,'Show.ass'),'subtitle');
 await index.scanFiles([video],{externalOnly:true});assert.equal(probes,0);assert.equal(index.details(work).summary.covered,1);assert.equal(index.details(work).files[0].state,'unprobed');
 await fs.unlink(path.join(directory,'Show.ass'));await index.scan(work);assert.equal(probes,1);assert.equal(index.details(work).summary.uncertain,1);
});

test('imported sidecars refresh while a background probe waits and survive its stale directory snapshot',async t=>{
 let release,started;const began=new Promise(r=>started=r),blocked=new Promise(r=>release=r);const {directory,index,video,work}=await fixture(t,async()=>{started();await blocked;return [];});
 const scanning=index.scan(work);await began;await fs.writeFile(path.join(directory,'Show.chs.ass'),'subtitle');
 try{await Promise.race([index.scanFiles([video],{externalOnly:true}),new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('sidecar refresh waited for full probe')),1000);timer.unref();})]);assert.equal(index.details(work).summary.covered,1);}finally{release();await scanning;}
 assert.equal(index.details(work).summary.covered,1);assert.equal(index.details(work).files[0].state,'checked');
});

test('longer video names also prevent false subtitle matches in Subs',async t=>{
 const {directory,index,work}=await fixture(t);await fs.writeFile(path.join(directory,'Show.01.mkv'),'video');await fs.mkdir(path.join(directory,'Subs'));await fs.writeFile(path.join(directory,'Subs','Show.01.chs.ass'),'subtitle');await index.scan(work);assert.equal(index.details(work).summary.covered,0);
});

test('all-library scan coalesces checkpoint writes instead of saving once every 25 files',async t=>{
 const {index}=await fixture(t);let saves=0;const save=index.save.bind(index);index.save=()=>{saves++;return save();};index.inspect=async()=>{};
 const work={ExistCondition:'Exist',EPDetails:{}};for(let n=0;n<60;n++)work.EPDetails['EP'+n]={AbsolutePath:path.resolve('fake-'+n+'.mkv')};
 const finished=new Promise(resolve=>{index.onProgress=progress=>{if(!progress.running)resolve();};});index.startAll({work});await finished;assert.equal(index.progress.done,60);assert.equal(saves,1);
});

test('concurrent saves persist the latest update even if a write is already in flight',async t=>{
 const {directory,index}=await fixture(t);const write=fs.writeFile;let release,entered;const started=new Promise(r=>entered=r),gate=new Promise(r=>release=r);let writes=0;
 fs.writeFile=async(...args)=>{if(args[0]===index.filename+'.tmp'){writes++;if(writes===1){entered();await gate;}}return write(...args);};
 try{index.index.set('first',{path:'one'});const a=index.save();await started;index.index.set('second',{path:'two'});const b=index.save();release();await Promise.all([a,b]);}finally{release();fs.writeFile=write;}
 const saved=JSON.parse(await fs.readFile(path.join(directory,'subtitle-index.json'),'utf8'));assert.ok(saved.files.second);assert.equal(writes,2);
});

test('batch confirmation validates every file before changing any manual marks',async t=>{
 const {directory,index,video,work}=await fixture(t);const second=path.join(directory,'Second.mkv');await fs.writeFile(second,'video');work.EPDetails.EP2={Versions:[{path:second}]};
 await index.markMany([video,second],'burned');assert.ok(index.details(work).files.every(file=>file.manual==='burned'));
 await fs.writeFile(path.join(directory,'Second.ass'),'subtitle');
 await assert.rejects(index.markMany([video,second],'none'),/不能标记无字幕/);
 assert.ok(index.details(work).files.every(file=>file.manual==='burned'));
 await index.markMany([video,second],'');assert.ok(index.details(work).files.every(file=>file.manual===undefined));
});


test('detection excludes explicit foreign languages and keeps Chinese and unknown cached tracks',async t=>{
 const {directory,index,video,work}=await fixture(t,async()=>[{language:'eng',subtitleIndex:0},{language:'jpn',title:'简日双语',subtitleIndex:1},{language:'zho',subtitleIndex:2},{language:'und',subtitleIndex:3}]);
 for(const suffix of ['.en.srt','.jpn.ass','.chs.ass','.jpsc.ass','.custom.ass'])await fs.writeFile(path.join(directory,'Show'+suffix),'subtitle');
 await index.scan(work);let report=index.details(work);assert.deepEqual(report.files[0].internal.map(t=>t.subtitleIndex),[1,2,3]);assert.equal(report.files[0].external.length,3);assert.equal(index.index.get(require('../js/rename-binding-core.cjs').normalized(video)).internal.length,4);
 const loaded=new SubtitleIndex({directory});await loaded.load();assert.equal(loaded.details(work).files[0].external.length,3);
});
test('foreign-only subtitles do not count as covered',async t=>{const {index,work}=await fixture(t,async()=>[{language:'eng'},{language:'jpn'}]);await index.scan(work);assert.equal(index.details(work).summary.covered,0);assert.equal(index.details(work).files[0].internal.length,0);});

test('non-MKV files keep sidecar detection but discard old embedded results',async t=>{
  let probes=0;
  const {directory,index,work}=await fixture(t,async()=>{probes++;return [{codec:'ass'}];});
  const video=path.join(directory,'Show.mp4');
  const key=require('../js/rename-binding-core.cjs').normalized(video);
  await fs.writeFile(video,'video');
  work.EPDetails.EP1.Versions=[{path:video}];
  index.index.set(key,{path:video,state:'checked',internal:[{codec:'ass'}],attachments:[{filename:'font.ttf'}]});
  await index.save();
  const loaded=new SubtitleIndex({directory,probeFile:async()=>{probes++;return [];}});
  await loaded.load();
  assert.match(loaded.details(work).files[0].label,/内封仅检测 MKV/);
  assert.deepEqual(loaded.index.get(key).attachments,[]);
  await fs.writeFile(path.join(directory,'Show.ass'),'subtitle');
  await loaded.scan(work,true);
  assert.equal(probes,0);
  assert.equal(loaded.details(work).summary.covered,1);
});

test('MKV detection reads track and font metadata without loading the font payload or starting a probe',async t=>{
  const {directory,video,work}=await fixture(t);
  function element(id,...parts){
    const data=Buffer.concat(parts.map(part=>Buffer.isBuffer(part)?part:Buffer.from(part)));
    const size=Buffer.alloc(4);
    size.writeUInt32BE(0x10000000+data.length);
    return Buffer.concat([Buffer.from(id,'hex'),size,data]);
  }
  const duration=Buffer.alloc(8);
  duration.writeDoubleBE(22000);
  const track=(number,type,codec,...extra)=>element('ae',
    element('d7',Buffer.from([number])),element('83',Buffer.from([type])),element('86',codec),...extra);
  await fs.writeFile(video,Buffer.concat([
    element('1a45dfa3',element('4282','matroska')),
    element('18538067',
      element('1549a966',element('4489',duration)),
      element('1654ae6b',track(1,1,'V_MPEG4/ISO/AVC'),track(2,17,'S_TEXT/ASS',
        element('22b59c','zho'),element('536e','中文'))),
      element('1941a469',element('61a7',element('466e','font.ttf'),element('465c',Buffer.alloc(3*1024*1024)),
        element('4660','application/x-truetype-font'))),
      element('1f43b675'))
  ]));
  const index=new SubtitleIndex({directory,resolveTool:async()=>{throw Error('unexpected probe');}});
  await index.scan(work);
  const file=index.details(work).files[0];
  assert.equal(file.state,'checked');
  assert.equal(file.durationSeconds,22);
  assert.deepEqual(file.internal,[{streamIndex:1,subtitleIndex:0,codec:'ass',language:'zho',title:'中文'}]);
  assert.deepEqual(file.attachments,[{streamIndex:2,attachmentIndex:0,codec:'ttf',filename:'font.ttf',mime:'application/x-truetype-font'}]);
});


test('subtitle status copy distinguishes unscanned, no Chinese subtitles and failures',async t=>{
 const {index,work,video}=await fixture(t);assert.equal(index.details(work).files[0].label,'尚未检测');assert.equal(summaryLabel(index.details(work).summary),'尚未检测');
 await index.scan(work);assert.equal(index.details(work).files[0].label,'未发现中文字幕 · 硬字幕待确认');assert.equal(summaryLabel(index.details(work).summary),'未发现中文字幕 · 硬字幕待确认');
 const row=index.index.get(require('../js/rename-binding-core.cjs').normalized(video));row.state='error';assert.equal(summaryLabel(index.details(work).summary),'字幕检测失败');row.state='unavailable';assert.equal(summaryLabel(index.details(work).summary),'文件离线 / 无法访问');
});
