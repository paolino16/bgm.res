'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const cleanup=require('../js/media-cleanup.cjs');
const core=require('../js/rename-binding-core.cjs');
const {inspect}=require('../js/file-health.cjs');

async function fixture(t,{samePath=false}={}){
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-media-cleanup-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const source=path.join(root,'source.mkv'),output=samePath?source:path.join(root,'library.mkv'),subtitle=path.join(root,'library.chs.ass');
  await fs.writeFile(source,'source');if(!samePath)await fs.link(source,output);await fs.writeFile(subtitle,'subtitle');
  const file={path:output,source,type:0,episodeId:'101',number:'1',availability:'available'};
  const work=core.mergeWork({id:'42',title:'Show',files:[file]}, {},'WorkSaveNo1');work.EPDetails.EP1.Condition='Watched';
  const catalog={videoAssets:[{path:output,source}],subtitleResources:[{kind:'external',path:subtitle}]};
  return {root,source,output,subtitle,file,work,catalog};
}

test('media cleanup previews library outputs and subtitles while protecting original files',async t=>{
  const f=await fixture(t),plan=await cleanup.preview(f.work,f.catalog);
  assert.deepEqual(plan.rows.filter(row=>row.action==='trash').map(row=>row.kind).sort(),['output','subtitle']);
  assert.ok(!plan.rows.some(row=>cleanup.key(row.path)===cleanup.key(f.source)));
  const withSources=await cleanup.preview(f.work,f.catalog,{includeSources:true});
  assert.deepEqual(withSources.rows.filter(row=>row.action==='trash').map(row=>row.kind).sort(),['output','source','subtitle']);
  assert.notEqual(plan.token,withSources.token);
});

test('an output that is also the original is protected unless explicitly selected',async t=>{
  const f=await fixture(t,{samePath:true}),safe=await cleanup.preview(f.work,f.catalog);
  assert.equal(safe.trashCount,1);assert.equal(safe.rows.find(row=>row.path===f.output).action,'keep');
  const destructive=await cleanup.preview(f.work,f.catalog,{includeSources:true});
  assert.equal(destructive.rows.find(row=>row.path===f.output).kind,'source_output');
  assert.equal(destructive.rows.find(row=>row.path===f.output).action,'trash');
});

test('original files shared by another work are never offered for deletion',async t=>{
  const f=await fixture(t),plan=await cleanup.preview(f.work,f.catalog,{includeSources:true,protectedPaths:[f.source]});
  const row=plan.rows.find(row=>cleanup.key(row.path)===cleanup.key(f.source));
  assert.equal(row.action,'keep');assert.equal(row.reason,'其他作品仍在引用');
});

test('cleaned media keeps its chapter, watch state and alias through a later health import',async t=>{
  const f=await fixture(t),cleaned=cleanup.apply(f.work,[f.output]);
  assert.equal(cleaned.RenameBinding.files[0].availability,'cleaned');
  assert.equal(cleaned.EPDetails.EP1.Condition,'Watched');assert.equal(cleaned.EPDetails.EP1.EpisodeID,'101');
  await fs.unlink(f.output);
  const checked=await inspect({id:'42',title:'Show',files:[f.file]},cleaned);
  assert.equal(checked.files[0].availability,'cleaned');
  const merged=core.mergeWork(checked,cleaned,'WorkSaveNo1');
  assert.equal(merged.EPTrueNum,1);assert.equal(merged.EPDetails.EP1.Condition,'Watched');
  assert.equal(merged.RenameBinding.invalidResources.length,0);
});

test('cleanup removes only empty directories inside the media and source boundaries',async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-empty-folders-'));t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const mediaRoot=path.join(base,'library','Show'),subs=path.join(mediaRoot,'Subs'),sourceRoot=path.join(base,'source','Release'),season=path.join(sourceRoot,'Season 1');
  await fs.mkdir(subs,{recursive:true});await fs.mkdir(season,{recursive:true});
  const video=path.join(mediaRoot,'EP01.mkv'),subtitle=path.join(subs,'EP01.ass'),source=path.join(season,'EP01.mkv');
  for(const file of [video,subtitle,source])await fs.writeFile(file,'x');
  const work={WorkSaveNo:'WorkSaveNo1',URL:mediaRoot,RenameBinding:{files:[{path:video,source}]}};
  const catalog={subtitleResources:[{kind:'external',path:subtitle}]},scopes=cleanup.cleanupScopes(work,catalog,true);
  for(const file of [video,subtitle,source])await fs.unlink(file);
  const result=await cleanup.pruneEmptyDirectories([video,subtitle,source],scopes);
  assert.deepEqual(result.errors,[]);await assert.rejects(fs.access(mediaRoot));await assert.rejects(fs.access(sourceRoot));
  await fs.access(path.join(base,'library'));await fs.access(path.join(base,'source'));
});

test('non-empty folders stop upward cleanup',async t=>{
  const base=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-nonempty-folders-'));t.after(()=>fs.rm(base,{recursive:true,force:true}));
  const root=path.join(base,'Show'),nested=path.join(root,'Subs');await fs.mkdir(nested,{recursive:true});
  const removed=path.join(nested,'old.ass');await fs.writeFile(removed,'x');await fs.writeFile(path.join(nested,'keep.txt'),'keep');await fs.unlink(removed);
  const result=await cleanup.pruneEmptyDirectories([removed],[{path:removed,root}]);
  assert.deepEqual(result.removed,[]);await fs.access(nested);await fs.access(root);
});
