'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fsp=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {safePart,positionLabel,plannedLink,rebuild,MANIFEST}=require('../js/screenshot-links.cjs');

test('semantic link names are Windows safe and retain episode, version and timestamp',()=>{
  assert.equal(safePart('A:B?*'),'A_B__');assert.equal(positionLabel(3847469),'01.04.07.469');
  assert.deepEqual(plannedLink({path:'D:/shot.jpg',episodeNumber:3,positionMs:62003,videoVersionLabel:'VCB-Studio'},{name:'作品'}),{directory:path.join('作品','EP03'),filename:'作品 EP03 [VCB-Studio] @ 00.01.02.003.jpg'});
});

test('rebuild only replaces links owned by its manifest and is repeatable',async t=>{
  const base=await fsp.mkdtemp(path.join(os.tmpdir(),'shot-links-')),root=path.join(base,'library'),source=path.join(base,'one.jpg'),user=path.join(root,'keep.txt');t.after(()=>fsp.rm(base,{recursive:true,force:true}));await fsp.writeFile(source,'image');await fsp.mkdir(root);await fsp.writeFile(user,'mine');
  const row={path:source,status:'matched',episodeNumber:1,positionMs:1234,videoVersionLabel:'历史版本'},subject={name:'作品'};let result=await rebuild({root,rows:[row],subjectFor:()=>subject});assert.equal(result.created,1);assert.equal(result.failed,0);assert.equal(await fsp.readFile(user,'utf8'),'mine');
  const first=JSON.parse(await fsp.readFile(path.join(root,MANIFEST),'utf8'));assert.equal(first.links.length,1);
  await fsp.unlink(path.join(root,MANIFEST));
  result=await rebuild({root,rows:[row],subjectFor:()=>subject});assert.equal(result.reused,1);assert.equal(result.removed,0);assert.equal(result.created,1);
  const target=path.join(root,first.links[0].relativePath);
  await fsp.unlink(target);await fsp.writeFile(target,'user file');
  result=await rebuild({root,rows:[row],subjectFor:()=>subject});assert.equal(result.failed,0);assert.equal(result.reused,0);
  assert.equal(await fsp.readFile(target,'utf8'),'user file');assert.equal(await fsp.readFile(user,'utf8'),'mine');
});

