const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {reviewRows,batchRows,setExtra,describeMapping}=require('../js/plan-review.cjs');
const p=name=>path.resolve(name);

test('abnormal videos sort first and normal source order stays stable',()=>{
 const rows=['one.mkv','two.mkv','three.mkv','skip.mkv'].map(name=>({source:p(name),skip:name==='skip.mkv'}));
 const review={issues:[{reason:'conflict',sources:[p('two.mkv')]}],preview:rows.map(row=>({source:row.source,target:p('out/'+path.basename(row.source)),target_label:path.basename(row.source)}))};
 const result=reviewRows({},rows,review);
 assert.deepEqual(result.map(item=>path.basename(item.row.source)),['two.mkv','one.mkv','three.mkv','skip.mkv']);
 assert.equal(result[0].attention,true);assert.equal(result.at(-1).status,'跳过');assert.equal(rows[0].source,p('one.mkv'));
});

test('unresolved row is flagged but valid previews remain visible',()=>{
 const rows=[{source:p('valid.mkv')},{source:p('unknown.mkv')}];
 const items=reviewRows({},rows,{issues:[{reason:'请选择章节',sources:[p('unknown.mkv')]}],preview:[{source:p('valid.mkv'),target:p('out/EP01.mkv'),target_label:'EP01.mkv'}]});
 assert.equal(items[0].status,'需核对');assert.equal(items[1].targetLabel,'EP01.mkv');
});

test('subtitle conflicts attach to the matching video instead of unrelated rows',()=>{
 const rows=[{source:p('Show.mkv')},{source:p('Show.01.mkv')}];
 const result=reviewRows({},rows,{issues:[{reason:'字幕冲突',sources:[p('Show.01.chs.ass')]}],preview:rows.map(row=>({source:row.source,target:p('out/'+path.basename(row.source))}))});
 assert.equal(path.basename(result[0].row.source),'Show.01.mkv');assert.deepEqual(result[0].reasons,['字幕冲突']);assert.equal(result[1].attention,false);
});

test('AI mappings are source labels rather than confirmation gates',()=>{
 const rows=[
  {source:p('ai.mkv'),category:'episode',ai:{confidence:'Medium',reason:'连续编号'}},
  {source:p('manual.mkv'),category:'episode',manual_mapping:true,ai:{confidence:'Medium',reason:'旧建议'}},
  {source:p('rule.mkv'),category:'episode'}
 ];
 const result=reviewRows({},rows,{issues:[],preview:rows.map(row=>({source:row.source,target:p('out/'+path.basename(row.source)),target_label:'target'}))});
 assert.equal(result.find(item=>item.row===rows[0]).status,'AI 映射');
 assert.equal(result.find(item=>item.row===rows[0]).aiMapped,true);
 assert.equal(result.find(item=>item.row===rows[0]).attention,false);
 assert.equal(result.find(item=>item.row===rows[1]).status,'已人工调整');
 assert.equal(result.find(item=>item.row===rows[2]).status,'正常');
});

test('AI mappings with filesystem problems remain problem rows',()=>{
 const row={source:p('ai.mkv'),category:'episode',ai:{confidence:'High',reason:'明确编号'}};
 const item=reviewRows({},[row],{issues:[{reason:'目标冲突',sources:[row.source]}],preview:[{source:row.source,target:p('out/ai.mkv')}]})[0];
 assert.equal(item.status,'需核对');assert.equal(item.attention,true);assert.equal(item.aiMapped,true);assert.deepEqual(item.validationReasons,['目标冲突']);
});

test('batch extra classification only changes selected files and preserves naming and other mappings',()=>{
 const rows=[{source:'one',category:'unresolved',episode_id:1,filename:'custom',version:'v2',subject_id:'42'},{source:'two',category:'episode',episode_id:2}];
 const result=batchRows(rows,['one'],'extra');
 assert.equal(result[0].category,'extra');assert.equal(result[0].episode_id,null);assert.equal(result[0].filename,'custom');assert.equal(result[0].subject_id,'42');assert.equal(result[1],rows[1]);assert.equal(rows[0].episode_id,1);
 assert.equal(batchRows(rows,['two'],'skip')[1].skip,true);assert.throws(()=>batchRows(rows,['one'],'episode'));
});

test('extra shortcut records an explicit owner and undo restores owner and chapters after reload',()=>{
 const row={source:'OAD03.mkv',subject_id:'first',category:'episode',episode_id:3,episode_ids:[]};
 const extra=setExtra(row,true,'second');
 assert.equal(extra.subject_id,'second');assert.equal(extra.category,'extra');assert.equal(extra.episode_id,null);assert.equal(extra.skip,false);
 const saved=JSON.parse(JSON.stringify(setExtra(extra,true,'third'))),restored=setExtra(saved,false);
 assert.equal(restored.subject_id,row.subject_id);assert.equal(restored.category,row.category);assert.equal(restored.episode_id,row.episode_id);assert.equal('extra_previous_mapping' in restored,false);
});

test('mapping descriptions retain explicit subjects and collections',()=>{
 const plan={context:{layout:'bangumi',subject_id:'1',name:'本篇',episodes:[],subjects:{'2':{name:'关联篇',episodes:[]}}}};
 assert.equal(describeMapping(plan,{source:'one',subject_id:'2',category:'extra'}),'关联篇 · 附加资源');
 assert.equal(describeMapping(plan,{source:'one',subject_id:'2',category:'collection',episode_ids:[1,2]}),'关联篇 · 合集 2 章');
});
