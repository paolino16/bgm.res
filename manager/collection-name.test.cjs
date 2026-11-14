const {test}=require('node:test'),assert=require('node:assert/strict');
const {collectionRange}=require('../js/collection-name.cjs');
const {migrateCollections}=require('../js/collection-migration.cjs');
test('collection badges show actual ranges before and after legacy files are renamed',()=>{
 const {collectionLabel}=require('../js/collection-name.cjs'),slot={EpisodeIDs:['102','101']};
 assert.equal(collectionLabel(slot,[{id:101,type:0,sort:25},{id:102,type:0,sort:26}],'Old name.mkv'),'EP25-26');
 assert.equal(collectionLabel(slot,undefined,'Show EP25-26 [Group].mkv'),'EP25-26');
 assert.equal(collectionLabel(slot,undefined,'Old name.mkv'),'2 章');
 assert.equal(collectionLabel(slot,[{id:101,type:0,sort:1},{id:102,type:0,sort:3}]),'EP01+EP03');
});
const eps=values=>values.map(sort=>({id:sort,type:0,sort}));
test('collection range sorts actual chapter numbers and preserves gaps, decimals and episode types',()=>{
 assert.equal(collectionRange(eps([26,25])),'EP25-26');
 assert.equal(collectionRange(eps([1,2,3,5,7,8])),'EP01-03+EP05+EP07-08');
 assert.equal(collectionRange([...eps([1,1.5,2]),{id:9,type:1,sort:1},{id:10,type:1,sort:2}]),'EP01+EP01.5+EP02+SP01-02');
 for(const sort of [undefined,null,'',-1,Infinity,'bad'])assert.throws(()=>collectionRange([{type:0,sort}]),/编号/);
});
test('migration renames old collections, skips adapted names and isolates conflicts',async()=>{
 const data={a:{WorkSaveNo:'a',bgmID:42,RenameBinding:{files:[
  {path:'/Show [G].mkv',collection:true,episodeIds:[1,2]},
  {path:'/Show EP01-02 [G].mkv',collection:true,episodeIds:[1,2]},
  {path:'/Blocked.mkv',collection:true,episodeIds:[1,2]},
  {path:'/Missing.mkv',collection:true,episodeIds:[1,2],availability:'missing'}]}}};
 const calls=[];let reads=0;
 const report=await migrateCollections({data,loadCatalogue:async()=>{reads++;return eps([1,2]);},rename:async row=>{calls.push(row.file);if(row.file.includes('Blocked'))throw Error('目标已存在');return '/Show EP01-02 [G].mkv';}});
 assert.equal(reads,1);assert.deepEqual(calls,['/Show [G].mkv','/Blocked.mkv']);assert.equal(report.changed.length,1);assert.equal(report.errors.length,1);
});
