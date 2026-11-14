const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path'),fs=require('node:fs/promises'),os=require('node:os');
const model=require('../js/media-catalog.cjs'),{CatalogStore}=require('../js/media-catalog-store.cjs');
const {episodePath}=require('../js/desktop-actions.cjs'),{regularPlaylist}=require('../js/episode-playlist.cjs');
function fixture(){
 const root=path.resolve('fixture'),old1=path.join(root,'Show EP01 [Group].mkv'),old2=path.join(root,'Show EP02 [Group].mkv'),nc2=path.join(root,'Show EP02 [Group] [NC Ver.].mkv'),collection=path.join(root,'Show EP01-02 [Other].mkv'),sp=path.join(root,'Specials','Show SP01 [Group].mkv');
 const file=(p,ep,n,group='Group',type=0)=>({path:p,source:path.join(root,'origin','[Group] Show',type?'SPs':'',path.basename(p)),taskId:'task',episodeId:ep,number:n,subtitleGroup:group,type,availability:'available'});
 const files=[file(old1,'101',1),file(old2,'102',2),file(nc2,'102',2),{...file(collection,null,null,'Other'),collection:true,episodeIds:['101','102']},file(sp,'201',1,'Group',1)];
 const work={WorkSaveNo:'WorkSaveNo1',bgmID:'42',URL:root,EPDetails:{EP1:{EpisodeID:'101',EpisodeNumber:1,AbsolutePath:old1,Condition:'Watched',Versions:[{path:old1}]},EP2:{EpisodeID:'102',EpisodeNumber:2,AbsolutePath:nc2,Versions:[{path:nc2},{path:old2}]},EP3:{Collection:true,EpisodeIDs:['102','101'],Versions:[{path:collection}]}},RenameBinding:{files}};
 const report={files:[{path:old1,signature:'one',internal:[{codec:'ass',language:'jpn',title:'简日'},{codec:'ass',language:'jpn',title:'繁日'}],attachments:[{filename:'Font.ttf'}],external:[old1.replace('.mkv','.jpsc.TSDM.ass'),old1.replace('.mkv','.jptc.TSDM.ass')]},{path:old2,internal:[{codec:'ass',language:'jpn',title:'简日'}]},{path:nc2,internal:[{codec:'ass',language:'jpn',title:'简日'}]},{path:sp,internal:[{codec:'ass',language:'jpn',title:'简日'}]}]};return {work,report,old1,old2,nc2,collection,sp};
}
test('release and NC variation share chapter identity; subtitle editions include languages and specials',()=>{
 const f=fixture(),c=model.build(f.work,f.report),group=c.releases.find(r=>r.group==='Group');assert.equal(c.videoVersions.filter(v=>v.releaseId===group.id).length,2);
 const ordinary=c.videoVersions.find(v=>v.releaseId===group.id&&v.variant==='普通版'),nc=c.videoVersions.find(v=>v.variant==='NC Ver.');assert.equal(c.videoAssets.filter(a=>a.videoVersionId===nc.id).length,1);
 assert.equal(c.preferredVideoVersionId,ordinary.id);assert.equal(model.pickVideo(c,[f.old1],nc.id),f.old1);assert.equal(model.pickVideo(c,[f.old1],nc.id,false),null);
 const embedded=c.subtitleVersions.find(v=>v.origin==='embedded'&&v.sourceVideoVersionId===ordinary.id),resources=c.subtitleResources.filter(r=>r.subtitleVersionId===embedded.id);assert.equal(resources.length,4);assert.ok(resources.some(r=>r.chapterIds.includes('bgm:201')));
 assert.equal(c.subtitleVersions.filter(v=>v.label.endsWith('TSDM')).length,1);assert.equal(c.subtitleResources.filter(r=>r.suffix?.includes('TSDM')).length,2);
 assert.deepEqual(c.videoAssets.find(v=>v.path===f.collection).chapterIds.sort(),['bgm:101','bgm:102']);
 assert.equal(f.work.EPDetails.EP1.Condition,'Watched');assert.equal(f.work.EPDetails.EP2.AbsolutePath,f.nc2);
});
test('chosen variant drives playback and playlist with explicit same-release fallback',()=>{
 const f=fixture(),c=model.build(f.work,f.report);c.preferredVideoVersionId=c.videoVersions.find(v=>v.variant==='NC Ver.').id;const work={...f.work,MediaCatalog:c};
 assert.equal(episodePath(work,work.EPDetails.EP1),f.old1);assert.equal(episodePath(work,work.EPDetails.EP2),f.nc2);assert.deepEqual(regularPlaylist(work,f.old1),[f.old1,f.old2]);assert.deepEqual(regularPlaylist(work,f.nc2),[f.nc2,f.old1]);
 c.fallbackStandard=false;assert.equal(episodePath(work,work.EPDetails.EP1),null);assert.deepEqual(regularPlaylist(work,f.nc2),[f.nc2]);
});
test('a chapter with one available release remains playable across complementary release changes',()=>{
 const one=path.resolve('MingYSub EP04.mkv'),two=path.resolve('LoliHouse EP05.mkv'),catalog={preferredVideoVersionId:'ming',fallbackStandard:true,
  videoVersions:[{id:'ming',releaseId:'release-ming',variant:'普通版'},{id:'loli',releaseId:'release-loli',variant:'普通版'}],
  videoAssets:[{path:one,videoVersionId:'ming',chapterIds:['bgm:4'],availability:'available'},{path:two,videoVersionId:'loli',chapterIds:['bgm:5'],availability:'available'}]};
 assert.equal(model.pickVideo(catalog,[two]),two);
 assert.equal(model.hasVideoChoice(catalog),false);
 catalog.videoAssets.push({path:path.resolve('Other EP05.mkv'),videoVersionId:'other',chapterIds:['bgm:5'],availability:'available'});
 assert.equal(model.hasVideoChoice(catalog),true);
 assert.equal(model.pickVideo(catalog,[two,path.resolve('Other EP05.mkv')]),null);
});
test('migration is repeatable and preserves renamed, merged, split and imported subtitle editions',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-catalog-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const store=new CatalogStore(root),f=fixture();store.sync(f.work,f.report);store.save();
 let c=store.get(f.work.WorkSaveNo);const from=c.subtitleVersions[0].id,to=c.subtitleVersions[1].id;store.edit(f.work.WorkSaveNo,{merge:{from,to},rename:{kind:'subtitle',id:to,label:'我的字幕'}});
 c=store.get(f.work.WorkSaveNo);const resource=c.subtitleResources.find(r=>r.subtitleVersionId===to);store.edit(f.work.WorkSaveNo,{split:{versionId:to,resourceIds:[resource.id],label:'拆分字幕'}});
 const before=store.get(f.work.WorkSaveNo);store.sync(f.work,f.report);assert.deepEqual(store.get(f.work.WorkSaveNo),before);store.save();assert.deepEqual(new CatalogStore(root).get(f.work.WorkSaveNo),before);
});
test('manual variant creation and video reassignment survive fresh source reconciliation',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-variant-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const store=new CatalogStore(root),f=fixture();store.sync(f.work,f.report);store.save();let c=store.get(f.work.WorkSaveNo);const release=c.releases.find(r=>r.group==='Group'),video=c.videoAssets.find(a=>a.path===f.old1);
 store.edit(f.work.WorkSaveNo,{createVariant:{releaseId:release.id,variant:'修订版'}});c=store.get(f.work.WorkSaveNo);const variant=c.videoVersions.find(v=>v.variant==='修订版');store.edit(f.work.WorkSaveNo,{assignVideos:{versionId:variant.id,assetIds:[video.id]}});store.sync(f.work,f.report);c=store.get(f.work.WorkSaveNo);assert.equal(c.videoAssets.find(a=>a.id===video.id).videoVersionId,variant.id);assert.ok(c.videoVersions.some(v=>v.id===variant.id));
});
test('an older probe cache does not erase newer migrated tracks, fonts or sidecars',()=>{
 const f=fixture();for(const row of f.report.files){row.checked_at='2026-11-10T02:00:00.000Z';row.state='checked';row.probed=true;}
 const migrated=model.build(f.work,f.report),older={files:f.report.files.map(row=>({path:row.path,checked_at:'2026-11-01T02:00:00.000Z',state:'unprobed',probed:false,internal:[],external:[]}))};
 const next=model.build(f.work,older,migrated);assert.deepEqual(next.subtitleResources,migrated.subtitleResources);assert.deepEqual(next.subtitleVersions,migrated.subtitleVersions);assert.equal(next.videoAssets[0].subtitleStatus,'checked');
});
test('collection renaming preserves video and subtitle identities and user naming',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-catalog-rename-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const f=fixture(),store=new CatalogStore(root);store.sync(f.work,f.report);store.save();const before=store.get(f.work.WorkSaveNo),video=before.videoAssets.find(v=>v.path===f.old1),sub=before.subtitleResources.find(r=>r.kind==='external'),edition=before.subtitleVersions.find(v=>v.id===sub.subtitleVersionId);
 store.edit(f.work.WorkSaveNo,{rename:{kind:'subtitle',id:edition.id,label:'自定义字幕名称'}});const renamed=f.old1.replace('EP01','合集 EP01-02'),renamedSub=sub.path.replace('EP01','合集 EP01-02');store.remapPaths(f.work.WorkSaveNo,new Map([[f.old1,renamed],[sub.path,renamedSub]]));
 f.work.RenameBinding.files.find(a=>a.path===f.old1).path=renamed;f.work.EPDetails.EP1.AbsolutePath=renamed;f.work.EPDetails.EP1.Versions=[{path:renamed}];f.report.files[0].path=renamed;f.report.files[0].external=f.report.files[0].external.map(p=>p===sub.path?renamedSub:p);store.sync(f.work,f.report);
 const after=store.get(f.work.WorkSaveNo);assert.equal(after.videoAssets.find(v=>v.path===renamed).id,video.id);assert.equal(after.subtitleResources.find(r=>r.path===renamedSub).id,sub.id);assert.equal(after.subtitleVersions.find(v=>v.id===edition.id).label,'自定义字幕名称');
});
module.exports={fixture};


test('complementary arc directories and Bonus form one selectable video release',()=>{
 const f=fixture(),files=f.work.RenameBinding.files.filter(file=>file.subtitleGroup==='Group');let i=0;for(const file of files)file.source=path.resolve('split',i++%2?'Arc B [BDRip 1080p x264]':'Arc A [BDRip 1080p x264]',path.basename(file.path));
 const c=model.build(f.work,f.report);assert.equal(c.releases.filter(r=>r.group==='Group').length,1);assert.equal(c.videoVersions.filter(v=>c.releases.find(r=>r.id===v.releaseId)?.group==='Group').length,2);assert.equal(c.videoVersions.filter(v=>v.variant==='NC Ver.').length,1);
 assert.equal(model.sourceRoot({source:path.resolve('Arc','Bonus','recap.mkv')},f.work),path.resolve('Arc'));
});
test('competing files and different technical releases remain distinct and named distinctly',()=>{
 const f=fixture(),ordinary=f.work.RenameBinding.files.find(f=>f.path.includes('EP01'));const other={...ordinary,path:ordinary.path.replace('EP01','EP01 alternate'),source:path.resolve('another [1080p]',path.basename(ordinary.path))};f.work.RenameBinding.files.push(other);f.work.EPDetails.EP1.Versions.push({path:other.path});const c=model.build(f.work,f.report),versions=c.videoVersions.filter(v=>c.releases.find(r=>r.id===v.releaseId)?.group==='Group'&&v.variant==='普通版');assert.equal(versions.length,2);assert.equal(new Set(versions.map(v=>v.label)).size,2);
});
test('joint release filename keeps its full identity instead of a truncated group tag',()=>{
 const f=fixture(),file=f.work.RenameBinding.files[0];file.path=file.path.replace('[Group]','[A&Group&B]');const c=model.build(f.work,f.report);assert.ok(c.releases.some(r=>r.group==='A&Group&B'));
});


test('disjoint files with distinct technical labels are not merged',()=>{
 const f=fixture();let i=0;for(const file of f.work.RenameBinding.files.filter(f=>f.subtitleGroup==='Group'))file.source=path.resolve(i++%2?'Pack [720p]':'Pack [1080p]',path.basename(file.path));const c=model.build(f.work,f.report);assert.equal(c.releases.filter(r=>r.group==='Group').length,2);
});
test('subtitle reuse follows the catalog grouping used for playback',()=>{
 const f=fixture(),c=model.build(f.work,f.report),versions=require('../js/subtitle-matching.cjs').videoVersions({...f.work,MediaCatalog:c});for(const v of versions){assert.equal(v.label,c.videoVersions.find(row=>row.id===v.id).label);for(const video of v.videos)assert.equal(c.videoAssets.find(a=>a.path===video).videoVersionId,v.id);}
});
