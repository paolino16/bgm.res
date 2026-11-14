'use strict';
const util=require('node:util');util.isDate??=value=>value instanceof Date;util.isRegExp??=value=>value instanceof RegExp;util.isArray??=Array.isArray;
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const Datastore=require('nedb'),{ScreenshotLibrary,parseScreenshotName,parseSourceIdentity,inferSourceAssociation,aliasesFor,semanticName,bandiViewExecutable,jpegViewExecutable,launchImageViewer,organizedViewerPaths,organizedViewerTarget}=require('../js/screenshot-library.cjs');

test('MPC-HC screenshot names support minute and hour formats',()=>{
  assert.deepEqual(parseScreenshotName('淡岛百景 EP11 [LoliHouse].mkv_snapshot_18.39.696.jpg'),{parser:'mpc-hc-minutes',sourceBasename:'淡岛百景 EP11 [LoliHouse].mkv',positionMs:1119696});
  assert.deepEqual(parseScreenshotName('Movie.mkv_snapshot_00.04.07.469.jpg'),{parser:'mpc-hc-hours',sourceBasename:'Movie.mkv',positionMs:247469});
  assert.deepEqual(parseScreenshotName('Movie.mkv_snapshot_01.04.07.469.jpg'),{parser:'mpc-hc-hours',sourceBasename:'Movie.mkv',positionMs:3847469});
  assert.equal(parseScreenshotName('GPU-Z.png'),null);
});

test('JPEGView is preferred and opens a one-image hardlink directory',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bandiview-single-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const calls=[],selected=path.join(root,'selected.jpg'),originalExists=require('node:fs').existsSync;await fs.writeFile(selected,'image');require('node:fs').existsSync=value=>value.includes('JPEGView.exe')||value.includes('BandiView.exe');
  try{const result=await launchImageViewer({current:selected,selectOnly:true,spawnProcess:(file,args,options)=>{calls.push({file,args,options});return {unref(){}};}});assert.equal(result.viewer,'JPEGView');assert.equal(result.count,1);assert.equal(calls[0].args.length,1);assert.equal(path.dirname(calls[0].args[0]),result.sessionDirectory);assert.deepEqual(await fs.readdir(result.sessionDirectory),['0001.jpg']);}finally{require('node:fs').existsSync=originalExists;}
});

test('viewer discovery prefers JPEGView and supports an explicit path',()=>{
  const exists=value=>value==='D:\\portable\\JPEGView.exe'||value.endsWith('BandiView\\BandiView.exe');
  assert.equal(jpegViewExecutable({JPEGVIEW_PATH:'D:\\portable\\JPEGView.exe'},exists),'D:\\portable\\JPEGView.exe');
  assert.match(bandiViewExecutable({},exists),/BandiView\.exe$/);
});

test('JPEGView opens the complete filtered list with the selected image first',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'jpegview-list-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const paths=[path.join(root,'1.jpg'),path.join(root,'2.jpg'),path.join(root,'3.jpg')];await Promise.all(paths.map((filename,index)=>fs.writeFile(filename,String(index))));
  const calls=[],originalExists=require('node:fs').existsSync;require('node:fs').existsSync=value=>value.includes('JPEGView.exe')||value.includes('BandiView.exe');
  try{const result=await launchImageViewer({current:paths[1],listPaths:paths,spawnProcess:(file,args,options)=>{calls.push({file,args,options});return {unref(){}};}}),content=await fs.readFile(calls[0].args[0],'utf8');assert.equal(result.viewer,'JPEGView');assert.equal(result.count,3);assert.deepEqual(content.slice(1).split(/\r?\n/),[`"${paths[1]}"`,`"${paths[2]}"`,`"${paths[0]}"`]);}finally{require('node:fs').existsSync=originalExists;}
});

test('organized viewer target uses a persistent single-episode directory',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bandiview-links-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source1=path.join(root,'source-1.jpg'),source2=path.join(root,'source-2.jpg'),episode=path.join(root,'links','Work','EP01'),target1=path.join(episode,'1.jpg'),target2=path.join(episode,'2.jpg');
  await fs.mkdir(episode,{recursive:true});await Promise.all([fs.writeFile(source1,'1'),fs.writeFile(source2,'2')]);await Promise.all([fs.link(source1,target1),fs.link(source2,target2)]);
  await fs.writeFile(path.join(root,'links','.bgm-res-screenshot-links.json'),JSON.stringify({links:[{source:source1,relativePath:path.relative(path.join(root,'links'),target1)},{source:source2,relativePath:path.relative(path.join(root,'links'),target2)}]}));
  assert.equal(await organizedViewerTarget(path.join(root,'links'),[source1,source2],source2),target2);
  assert.deepEqual(await organizedViewerPaths(path.join(root,'links'),[source1,source2]),[target1,target2]);
  assert.equal(await organizedViewerTarget(path.join(root,'links'),[source1],path.join(root,'missing.jpg')),null);
});

function fixture(root){
  const current=path.join(root,'淡岛百景 EP11 [LoliHouse].mkv'),source=path.join(root,'origin','[LoliHouse] Awajima - 11.mkv');
  const asset={id:'asset-11',path:current,source,videoVersionId:'version',chapterIds:['bgm:11']};
  const work={WorkSaveNo:'WorkSaveNo1',Name:'淡岛百景',bgmID:'42',EPDetails:{EP11:{EpisodeNumber:11,EpisodeID:'11'}},RenameBinding:{files:[{path:current,source,episodeId:'11'}]}};
  const catalog={subjectId:'42',videoAssets:[asset],videoVersions:[{id:'version',label:'LoliHouse · WebRip'}]};return {data:{WorkSaveNo1:work},catalog,asset,current,source};
}

test('catalog paths and rename sources resolve to one stable asset',()=>{
  const f=fixture(path.resolve('fixture')),identity=aliasesFor(f.data,()=>f.catalog);
  for(const name of [path.basename(f.current),path.basename(f.source)])assert.deepEqual([...identity.aliases.get(name.toLowerCase()).keys()],['asset-11']);
});

test('semantic aliases bridge old S01E naming to current EP naming',()=>{
  assert.equal(semanticName('物语系列 外传季&怪物季 S01E06 [yonzilch].mkv'),semanticName('物语系列 外传季&怪物季 EP06 [yonzilch].mkv'));
  assert.equal(semanticName('物语系列 外传季&怪物季 (2024) EP06 [yonzilch].mkv'),semanticName('物语系列 外传季&怪物季 EP06 [yonzilch].mkv'));
});

test('source identity parsing and conservative association preserve the screenshot version',()=>{
  assert.deepEqual(parseSourceIdentity('淡岛百景 (2026) S01E02 [TSDM字幕组].mkv'),{title:'淡岛百景',episodeNumber:2,videoVersionLabel:'TSDM字幕组'});
  assert.deepEqual(parseSourceIdentity('伤物语〈Ⅱ 热血篇〉 [VCB-Studio][Yack Deculture Ver.].mkv'),{title:'伤物语〈II 热血篇〉',episodeNumber:null,videoVersionLabel:'VCB-Studio · Yack Deculture Ver.'});
  const data={WorkSaveNo1:{WorkSaveNo:'WorkSaveNo1',Name:'淡岛百景',bgmID:'42',EPDetails:{EP2:{EpisodeNumber:2,EpisodeID:'22'}}}};
  assert.deepEqual(inferSourceAssociation('淡岛百景 (2026) S01E02 [TSDM字幕组].mkv',data,()=>({videoVersions:[],videoAssets:[]})),{workId:'WorkSaveNo1',subjectId:'42',episodeIds:['22'],episodeNumber:2,videoVersionLabel:'TSDM字幕组'});
  assert.equal(inferSourceAssociation('淡岛百景 (2026) S01E03 [TSDM字幕组].mkv',data,()=>({})),null);
  const continued={WorkSaveNo2:{WorkSaveNo:'WorkSaveNo2',Name:'续篇',bgmID:'77',EPDetails:{EP1:{LocalIndex:1,EpisodeNumber:13,EpisodeID:'130'}}}};
  assert.deepEqual(inferSourceAssociation('续篇 S02E01 [旧版本].mkv',continued,()=>({})),{workId:'WorkSaveNo2',subjectId:'77',episodeIds:['130'],episodeNumber:13,videoVersionLabel:'旧版本'});
});

test('scan indexes in place, matches aliases and keeps unknown images pending',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data');t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  const f=fixture(root),matched=path.join(captures,path.basename(f.current)+'_snapshot_18.39.696.jpg'),unknown=path.join(captures,'mystery_snapshot_01.02.003.jpg');await fs.writeFile(matched,'image');await fs.writeFile(unknown,'image');
  const library=new ScreenshotLibrary({directory:dataDir,folder:captures,Datastore,getData:()=>f.data,getCatalog:()=>f.catalog});await library.load();const report=await library.scan();
  assert.equal(report.total,2);assert.equal(report.matched,1);assert.equal(report.pending,1);const rows=await library.list({limit:10}),row=rows.find(item=>item.path===matched);assert.equal(row.assetId,'asset-11');assert.equal(row.episodeNumber,11);assert.equal(row.positionMs,1119696);assert.equal(row.storageState,'indexed');assert.equal(await fs.readFile(matched,'utf8'),'image');library.close();
  assert.deepEqual(await library.summary({workId:'WorkSaveNo1'}),{total:1,matched:1,pending:0});
});

test('active MPC-HC session associates a screenshot whose filename has no media identity',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data');t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  const f=fixture(root),screenshot=path.join(captures,'ShareX_random.jpg');await fs.writeFile(screenshot,'image');const sessionBridge={current:()=>({source:'web-interface',file:f.current,positionMs:123456})};
  const library=new ScreenshotLibrary({directory:dataDir,folder:captures,sessionBridge,Datastore,getData:()=>f.data,getCatalog:()=>f.catalog});await library.load();await library.scan();const [row]=await library.list({limit:10});
  assert.equal(row.status,'matched');assert.equal(row.assetId,'asset-11');assert.equal(row.positionMs,123456);assert.equal(row.parser,'mpc-session');assert.equal(row.association,'mpc-web-interface');library.close();
});

test('link rebuild skips low-confidence trace expansion and its directory can be cleared',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data'),links=path.join(root,'links');t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  const f=fixture(root),one=path.join(captures,path.basename(f.current)+'_snapshot_01.00.000.jpg'),two=path.join(captures,path.basename(f.current)+'_snapshot_02.00.000.jpg');await Promise.all([fs.writeFile(one,'one'),fs.writeFile(two,'two')]);
  const library=new ScreenshotLibrary({directory:dataDir,folder:captures,Datastore,getData:()=>f.data,getCatalog:()=>f.catalog});await library.load();await library.scan();
  await new Promise((resolve,reject)=>library.db.update({path:one},{$set:{association:'legacy-trace-moe'},$unset:{episodeNumber:true}},error=>error?reject(error):resolve()));await new Promise((resolve,reject)=>library.db.update({path:two},{$unset:{episodeNumber:true}},error=>error?reject(error):resolve()));await library.configureLinks(links);const result=await library.rebuildLinks();assert.equal(result.created,1);assert.equal(result.deferred,1);const files=await fs.readdir(path.join(links,'淡岛百景','EP11'));assert.equal(files.length,1);assert.equal((await library.configureLinks('')).configured,false);library.close();
});

test('manual confirmation creates a reusable scoped screenshot alias',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data');t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  const f=fixture(root),one=path.join(captures,'old-name.mkv_snapshot_01.00.000.jpg'),two=path.join(captures,'old-name.mkv_snapshot_02.00.000.jpg');await fs.writeFile(one,'one');await fs.writeFile(two,'two');
  const library=new ScreenshotLibrary({directory:dataDir,folder:captures,Datastore,getData:()=>f.data,getCatalog:()=>f.catalog});await library.load();await library.scan();await library.confirm({paths:[one],assetId:'asset-11',value:'old-name.mkv'});await library.scan();
  const rows=await library.list({limit:10});assert.equal(rows.find(row=>row.path===two).assetId,'asset-11');assert.equal(rows.find(row=>row.path===one).manual,true);library.close();
});

test('pending source groups retain the selected episode and video version for later screenshots',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data');t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  const f=fixture(root),one=path.join(captures,'legacy-release.mkv_snapshot_01.00.000.jpg'),two=path.join(captures,'legacy-release.mkv_snapshot_02.00.000.jpg');await Promise.all([fs.writeFile(one,'one'),fs.writeFile(two,'two')]);
  const library=new ScreenshotLibrary({directory:dataDir,folder:captures,Datastore,getData:()=>f.data,getCatalog:()=>f.catalog});await library.load();await library.scan();
  const inbox=await library.inbox();assert.equal(inbox.total,1);assert.equal(inbox.rows[0].count,2);
  assert.deepEqual(await library.confirmGroup({sourceBasename:'legacy-release.mkv',target:{workId:'WorkSaveNo1',episodeNumber:11,videoVersionId:'version'}}),{updated:2});
  const three=path.join(captures,'legacy-release.mkv_snapshot_03.00.000.jpg');await fs.writeFile(three,'three');await library.scan();const rows=await library.list({limit:10});
  for(const row of rows){assert.equal(row.workId,'WorkSaveNo1');assert.equal(row.episodeNumber,11);assert.equal(row.videoVersionId,'version');assert.equal(row.videoVersionLabel,'LoliHouse · WebRip');}
  assert.equal((await library.inbox()).total,0);library.close();
});

test('group confirmation rejects missing chapters and can revise an existing association',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data');t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  const f=fixture(root),one=path.join(captures,'legacy-release.mkv_snapshot_01.00.000.jpg');await fs.writeFile(one,'one');const library=new ScreenshotLibrary({directory:dataDir,folder:captures,Datastore,getData:()=>f.data,getCatalog:()=>f.catalog});await library.load();await library.scan();
  await assert.rejects(()=>library.confirmGroup({sourceBasename:'legacy-release.mkv',target:{workId:'WorkSaveNo1',episodeNumber:1,videoVersionId:'version'}}),/不存在该章节/);
  await library.confirmGroup({sourceBasename:'legacy-release.mkv',target:{workId:'WorkSaveNo1',episodeNumber:11,videoVersionId:'version'}});
  await new Promise((resolve,reject)=>library.db.update({path:one},{$set:{screenshotSubjectId:'stale-subject'}},error=>error?reject(error):resolve()));
  await library.confirmGroup({sourceBasename:'legacy-release.mkv',target:{workId:'WorkSaveNo1',episodeNumber:11,videoVersionId:'version',revise:true}});
  const [row]=await library.list({limit:10});assert.equal(row.episodeNumber,11);assert.deepEqual(row.episodeIds,['11']);assert.equal(row.screenshotSubjectId,undefined);library.close();
});

test('automatic confirmation processes more than one inbox page',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data'),data={};t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  for(let index=1;index<=201;index++){const id='WorkSaveNo'+index;data[id]={WorkSaveNo:id,Name:'测试作品'+index,bgmID:String(index),EPDetails:{EP1:{EpisodeNumber:1,EpisodeID:String(index)}}};await fs.writeFile(path.join(captures,`测试作品${index} S01E01 [发布组].mkv_snapshot_01.00.000.jpg`),'image');}
  const library=new ScreenshotLibrary({directory:dataDir,folder:captures,Datastore,getData:()=>data,getCatalog:()=>({videoVersions:[],videoAssets:[]})});await library.load();await library.scan();const result=await library.autoConfirm();assert.deepEqual(result,{groups:201,updated:201,remaining:0});library.close();
});

test('screenshot-only archives accept old works absent from the media library',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-shots-')),captures=path.join(root,'captures'),dataDir=path.join(root,'data');t.after(()=>fs.rm(root,{recursive:true,force:true}));await fs.mkdir(captures);await fs.mkdir(dataDir);
  const screenshot=path.join(captures,'old-anime.mkv_snapshot_00.12.345.jpg');await fs.writeFile(screenshot,'image');const library=new ScreenshotLibrary({directory:dataDir,folder:captures,Datastore,getData:()=>({}),getCatalog:()=>({})});await library.load();await library.scan();
  const subject=await library.createSubject({subjectId:'123',name:'旧番',year:'2001'});await library.confirmGroup({sourceBasename:'old-anime.mkv',target:{screenshotSubjectId:subject.id,episodeNumber:3,videoVersionLabel:'DVD · R2J'}});
  const [row]=await library.list({limit:10}),[archive]=await library.subjects();assert.equal(row.screenshotSubjectId,'bgm:123');assert.equal(row.episodeNumber,3);assert.equal(row.videoVersionLabel,'DVD · R2J');assert.equal(archive.count,1);library.close();
});
