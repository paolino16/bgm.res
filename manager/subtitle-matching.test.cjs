const {test}=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {chapterBindings,videoVersions}=require('../js/subtitle-matching.cjs');
test('video editions group by release group and directory across chapter tasks',()=>{
 const old=path.resolve('media/Show EP01 [Old].mkv'),old2=path.resolve('media/Show EP02 [Old].mkv'),fresh=path.resolve('media/Show EP01 [New].mkv');
 const versions=videoVersions({EPDetails:{EP1:{Versions:[{path:old},{path:fresh}]},EP2:{Versions:[{path:old2}]}}});
 assert.equal(versions.length,2);assert.equal(versions[0].label,'Old');assert.deepEqual(versions[0].videos,[old,old2]);assert.deepEqual(versions[1].videos,[fresh]);
});
test('displayed library EP numbers and all versions take precedence over filenames and list positions',()=>{
  const first=path.resolve('media/wrong EP99.mkv'),second=path.resolve('media/no-number.mkv');
  const chapters=chapterBindings({URL:path.dirname(first),EPDetails:{
    EP1:{LocalIndex:1,EpisodeNumber:26,AbsolutePath:first,Versions:[{path:first},{path:second}]},
    EP2:{Collection:true,LocalIndex:2,Versions:[{path:'collection.mkv'}]},
    EP3:{URL:'legacy.mkv'}
  },SPDetails:{SP1:{AbsolutePath:'SP01.mkv'}}});
  assert.deepEqual(chapters,[{id:'EP1',number:26,kind:'EP',videos:[first,second]},
    {id:'EP3',number:3,kind:'EP',videos:[path.resolve('media/legacy.mkv')]}]);
});
