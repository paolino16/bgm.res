'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),os=require('node:os'),path=require('node:path');
const media=require('../js/ani-rss-media.cjs'),bindings=require('../js/rename-binding-core.cjs');

async function fixture(t){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-ani-media-')),sourceRoot=path.join(root,'ani'),library=path.join(root,'library'),dataDir=path.join(root,'data');
  await fs.mkdir(sourceRoot,{recursive:true});await fs.mkdir(dataDir,{recursive:true});
  await fs.writeFile(path.join(dataDir,'config.json'),JSON.stringify({bangumi_path:library}));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));return {root,sourceRoot,library,dataDir};
}

test('ANI media uses native names and hard links without copying bytes',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'release.mkv');await fs.writeFile(source,'video');
  await fs.writeFile(path.join(f.sourceRoot,'release.chs.ass'),'subtitle');
  const organize=media.create({dataDir:f.dataDir}),rows=await organize({work:{Name:'Show/Test',Year:'2026'},previous:null,rows:[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub'}]});
  assert.equal(rows[0].filename,path.join(f.library,'Show／Test (2026)','Show／Test EP01 [Group].mkv'));
  assert.equal(rows[0].managed,true);assert.equal((await fs.stat(source)).ino,(await fs.stat(rows[0].filename)).ino);
  assert.equal(await fs.readFile(path.join(path.dirname(rows[0].filename),'Show／Test EP01 [Group].chs.ass'),'utf8'),'subtitle');
});

test('the release group in an ANI filename wins after a subscription changes group',()=>{
  const target=media.targetFor('D:/library',{Name:'Show',Year:'2026'},{filename:'D:/ani/Show S01E03 [New Group].mkv',episode:3,subgroup:'Old Group'});
  assert.equal(path.basename(target),'Show EP03 [New Group].mkv');
});

test('existing bgm_res output is reused instead of registering the ANI source twice',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'release.mkv'),target=path.join(f.library,'Show (2026)','Show EP01 [Group].mkv');
  await fs.writeFile(source,'video');await fs.mkdir(path.dirname(target),{recursive:true});await fs.link(source,target);
  const organize=media.create({dataDir:f.dataDir}),rows=await organize({work:{Name:'Show',Year:'2026'},previous:{RenameBinding:{files:[{path:target,source,taskId:'legacy'}]}},rows:[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub'}]});
  assert.equal(rows[0].filename,target);assert.equal(rows[0].managed,false);assert.equal(rows[0].legacyTaskId,'legacy');
});

test('managed links are removed when ANI removes a file while changed files are preserved',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'release.mkv');await fs.writeFile(source,'video');
  const organize=media.create({dataDir:f.dataDir}),rows=await organize({work:{Name:'Show',Year:'2026'},previous:null,rows:[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub'}]});
  await organize({work:{Name:'Show',Year:'2026'},previous:{AniRssBinding:{files:rows}},rows:[]});
  await assert.rejects(fs.access(rows[0].filename),/ENOENT/);assert.equal(await fs.readFile(source,'utf8'),'video');
  const again=await organize({work:{Name:'Show',Year:'2026'},previous:null,rows:[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub'}]});
  await fs.unlink(again[0].filename);await fs.writeFile(again[0].filename,'changed');
  await organize({work:{Name:'Show',Year:'2026'},previous:{AniRssBinding:{files:again}},rows:[]});
  assert.equal(await fs.readFile(again[0].filename,'utf8'),'changed');
});

test('a manually confirmed source owner overrides an ANI subscription subject',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'release.mkv'),wrong=path.join(f.library,'Wrong (2026)','Wrong EP01 [Group].mkv'),right=path.join(f.library,'Right (2026)','Right EP01 [Group].mkv');
  await fs.writeFile(source,'video');await fs.mkdir(path.dirname(wrong),{recursive:true});await fs.link(source,wrong);await fs.mkdir(path.dirname(right),{recursive:true});await fs.link(source,right);
  const previous={AniRssBinding:{files:[{source,path:wrong,managed:true,identity:media.sameIdentity?{dev:String((await fs.stat(wrong,{bigint:true})).dev),ino:String((await fs.stat(wrong,{bigint:true})).ino),size:String((await fs.stat(wrong,{bigint:true})).size)}:null}]}};
  const data={right:{bgmID:'right',RenameBinding:{files:[{source,path:right,episodeId:'101',taskId:'manual'}]}}};
  const rows=await media.create({dataDir:f.dataDir,data})({work:{bgmID:'wrong',Name:'Wrong',Year:'2026'},previous,rows:[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub'}]});
  assert.equal(rows[0].skippedByConfirmedOwnership,true);assert.equal(rows[0].ownerSubjectId,'right');assert.equal(rows[0].filename,right);
  await assert.rejects(fs.access(wrong),/ENOENT/);assert.equal(await fs.readFile(right,'utf8'),'video');
});

test('ANI media writes a valid lightweight subtitle record',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'release.mkv');await fs.writeFile(source,'video');
  const binding={active:true,subscriptions:[{id:'sub:one'}]},rows=[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub:one'}];
  const organized=await media.create({dataDir:f.dataDir})({work:{bgmID:'42',Name:'Show',Year:'2026'},previous:null,binding,rows});
  const record=JSON.parse(await fs.readFile(path.join(f.dataDir,'record','ani-rss-sub-one.json'),'utf8'));
  assert.equal(record.source,'ani-rss');assert.equal(record.trackingStatus,'active');assert.equal(record.entries[source].target,organized[0].filename);assert.equal(record.entries[source].aniRssVideo,true);
  const task=JSON.parse(await fs.readFile(path.join(f.dataDir,'task','ani-rss-sub-one.json'),'utf8'));
  assert.equal(task.subject_id,'42');assert.equal(task.name,'Show');assert.equal(task.layout,'bangumi');assert.equal(task.review_state,'completed');assert.deepEqual(task.source_files,[source]);
  await media.setTrackingStatus(f.dataDir,binding,'ended');
  assert.equal(JSON.parse(await fs.readFile(path.join(f.dataDir,'record','ani-rss-sub-one.json'),'utf8')).trackingStatus,'ended');
});

test('legacy ANI ownership backfills a missing task without a subscription sync',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'old.mkv'),target=path.join(f.library,'Show EP01.mkv');
  const work={Name:'Show',bgmID:'42',TrackingStatus:'ended',AniRssBinding:{subscriptions:[{id:'old',title:'Show'}],files:[{
    source,path:target,taskId:'ani-rss-old',number:'1',episodeId:'101'}]}};
  await media.backfillRecords(f.dataDir,work);
  const task=JSON.parse(await fs.readFile(path.join(f.dataDir,'task','ani-rss-old.json'),'utf8'));
  assert.equal(task.subject_id,'42');assert.equal(task.name,'Show');assert.equal(task.layout,'bangumi');assert.deepEqual(task.source_files,[source]);
});

test('formal ownership of an ANI source marks the work as promoted',()=>{
  const source='D:\\ANI\\show.mkv';
  assert.equal(media.hasPromotedSources({AniRssBinding:{files:[{source}]},RenameBinding:{files:[{source,path:'D:\\Library\\show.mkv',taskId:'formal'}]}}),true);
  assert.equal(media.hasPromotedSources({AniRssBinding:{files:[{source}]},RenameBinding:{files:[{source,path:'D:\\Library\\show.mkv',taskId:'ani-rss-sub',aniRss:true}]}}),false);
});

test('formal ownership suppresses a stale lightweight ANI duplicate',()=>{
  const source='D:\\ANI\\show.mkv',formal={source,path:'D:\\Library\\show.mkv',taskId:'formal'},stale={source,path:source,taskId:'ani-rss:old',aniRss:true},current={source:'D:\\ANI\\next.mkv',path:'D:\\ANI\\next.mkv',taskId:'ani-rss-current',aniRss:true};
  assert.deepEqual(media.lightweightFiles({RenameBinding:{files:[formal,stale,current]}}),[current]);
});

test('ending tracking promotes lightweight ownership without changing media bytes',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'release.mkv');await fs.writeFile(source,'video');
  const binding={active:true,subscriptions:[{id:'sub'}]},organized=await media.create({dataDir:f.dataDir})({
    work:{bgmID:'42',Name:'Show',Year:'2026',TrackingStatus:'active'},previous:null,binding,
    rows:[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub'}]});
  organized[0].episodeId='101';organized[0].number='1';
  const work={WorkSaveNo:'WorkSaveNo1',bgmID:'42',Name:'Show',Year:'2026',TrackingStatus:'ended',
    AniRssBinding:{...binding,files:organized},RenameBinding:{files:organized.map(row=>({...row,aniRss:true,taskId:'ani-rss-sub'}))},EPDetails:{},SPDetails:{}};
  let committed;
  const before=(await fs.stat(source)).ino,result=await media.promote({dataDir:f.dataDir,work,commit:async value=>{committed=value;}});
  assert.equal(result.files,1);assert.equal(committed.AniRssPromoted,true);assert.equal(committed.TrackingStatusSource,'promoted');
  assert.equal(committed.RenameBinding.files[0].taskId,result.taskId);assert.equal((await fs.stat(committed.RenameBinding.files[0].path)).ino,before);
  const formal=JSON.parse(await fs.readFile(path.join(f.dataDir,'record',result.taskId+'.json'),'utf8'));
  assert.equal(formal.source,'ani-rss-finalized');assert.equal(formal.episode_bindings[0].episode_id,'101');
  const formalTask=JSON.parse(await fs.readFile(path.join(f.dataDir,'task',result.taskId+'.json'),'utf8'));
  assert.equal(formalTask.layout,'bangumi');
  const imported=await bindings.readRename(f.dataDir);assert.equal(imported.errors.length,0);
  assert.equal(imported.groups[0].files[0].taskId,result.taskId);assert.equal(imported.groups[0].files[0].episodeId,'101');
  const lightPaths=['record','task'].map(folder=>path.join(f.dataDir,folder,'ani-rss-sub.json'));
  for(const file of lightPaths)await assert.rejects(fs.access(file),/ENOENT/);
  await media.backfillRecords(f.dataDir,committed);
  for(const file of lightPaths)await assert.rejects(fs.access(file),/ENOENT/);
});

test('failed promotion commit restores lightweight ownership and removes formal metadata',async t=>{
  const f=await fixture(t),source=path.join(f.sourceRoot,'release.mkv');await fs.writeFile(source,'video');
  const binding={active:true,subscriptions:[{id:'sub'}]},organized=await media.create({dataDir:f.dataDir})({
    work:{bgmID:'42',Name:'Show',Year:'2026',TrackingStatus:'active'},previous:null,binding,
    rows:[{filename:source,episode:1,subgroup:'Group',subscriptionId:'sub'}]});
  organized[0].episodeId='101';organized[0].number='1';
  const work={WorkSaveNo:'WorkSaveNo1',bgmID:'42',Name:'Show',Year:'2026',TrackingStatus:'ended',
    AniRssBinding:{...binding,files:organized},RenameBinding:{files:[]},EPDetails:{},SPDetails:{}};
  await assert.rejects(media.promote({dataDir:f.dataDir,work,commit:async()=>{throw Error('database locked');}}),/database locked/);
  const light=JSON.parse(await fs.readFile(path.join(f.dataDir,'record','ani-rss-sub.json'),'utf8'));
  assert.ok(light.entries[source]);assert.equal((await fs.readdir(path.join(f.dataDir,'task'))).filter(name=>name.startsWith('ani-final-')).length,0);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.dataDir,'task','ani-rss-sub.json'),'utf8')).source,'ani-rss');
  assert.equal((await fs.readdir(path.join(f.dataDir,'record'))).filter(name=>name.startsWith('ani-final-')).length,0);
});
