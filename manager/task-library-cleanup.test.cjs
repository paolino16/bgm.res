const {test}=require('node:test');const assert=require('node:assert/strict');
const {removedWorks}=require('../js/task-library-cleanup.cjs');
test('deletion matches legacy task filenames without removing a split child',()=>{
 const data={WorkSaveNo1:{RenameBinding:{files:[{taskId:'one.json'}]}},WorkSaveNo2:{RenameBinding:{files:[{taskId:'child',parentTaskIds:['one']}]}}};
 assert.deepEqual(removedWorks(data,'one'),['WorkSaveNo1']);
 assert.deepEqual(removedWorks(data,'one.json'),['WorkSaveNo1']);
});
test('task deletion removes only sole-task imported works and preserves shared or legacy works',()=>{
 const data={WorkSaveNo1:{RenameBinding:{files:[{taskId:'one'},{taskId:'one'}]}},WorkSaveNo2:{RenameBinding:{files:[{taskId:'one'},{taskId:'two'}]}},WorkSaveNo3:{EPDetails:{}},WorkSaveNo4:{RenameBinding:{files:[]}},WorkSaveNo5:{RenameBinding:{files:[{taskId:'two'}]}}};
 assert.deepEqual(removedWorks(data,'one'),['WorkSaveNo1']);
});

test('single-task completion rescans affected subjects and leaves the rest of the library alone',()=>{
 const {needsTaskRefresh}=require('../js/task-library-cleanup.cjs');
 assert.equal(needsTaskRefresh({files:[{taskId:'one'}]},null,'one'),true);
 assert.equal(needsTaskRefresh({files:[{taskId:'two'}]},{RenameBinding:{files:[{taskId:'one'},{taskId:'two'}]}},'one'),true);
 assert.equal(needsTaskRefresh({files:[{taskId:'two'}]},{RenameBinding:{files:[{taskId:'two'}]}},'one'),false);
 assert.equal(needsTaskRefresh({files:[{taskId:'one.json'}]},null,'one'),true);
 assert.equal(needsTaskRefresh({files:[{taskId:'two'}]},null),true);
});

test('completed deletion rebuilds a shared work without checking unrelated media',async t=>{
 const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os'),vm=require('node:vm'),{createRequire}=require('node:module');
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-delete-refresh-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 for(const folder of ['task','record'])await fs.mkdir(path.join(directory,'rename',folder),{recursive:true});
 const core=require('../js/rename-binding-core.cjs'),groups=new Map();
 for(const [task,sid]of [['one','42'],['two','42'],['three','43']]){
  const target=path.join(directory,task+'.mkv');await fs.writeFile(target,'video');
  await fs.writeFile(path.join(directory,'rename','task',task+'.json'),JSON.stringify({uuid:task,subject_id:sid,name:'Show '+sid}));
  await fs.writeFile(path.join(directory,'rename','record',task+'.json'),JSON.stringify({entries:{[task]:{target}},episode_bindings:[{source:task,subject_id:sid,episode_id:task==='one'?101:102,episode_type:0,episode:1}]}));
 }
 const parsed=await core.readRename(path.join(directory,'rename'));parsed.groups.forEach((g,i)=>groups.set('WorkSaveNo'+(i+1),core.mergeWork(g,{},'WorkSaveNo'+(i+1))));
 class DB{loadDatabase(cb){cb();}find(q,cb){cb(null,[...groups].map(([key,data])=>({_id:key,data})));}update(q,v,o,cb){cb(null);}remove(q,o,cb){cb(null);}}
 let job={state:'completed',action:'delete-task',task_id:'one'};
 const handlers=new Map(),checked=[];const filename=path.resolve('js/rename-binding-main.cjs'),nativeRequire=createRequire(filename),module={exports:{}};
 vm.runInNewContext(await fs.readFile(filename,'utf8'),{module,exports:module.exports,__dirname:path.dirname(filename),process:{env:{BGM_RES_DATA_DIR:directory}},require:name=>{
  if(name==='./cadensview-main.cjs')return {register(){}};
  if(name==='electron')return {net:{},BrowserWindow:{getAllWindows:()=>[]}};
  if(name==='./file-health.cjs')return {inspect:async(group,previous)=>{checked.push(group.id);return nativeRequire(name).inspect(group,previous);}};
  if(name==='./rename-integration.cjs')return {create:({onReturn})=>({onReturn,request:async()=>job})};
  return nativeRequire(name);
 }});
 await module.exports.start({ipcMain:{handle:(k,v)=>handlers.set(k,v),on(){}},app:{getPath:()=>directory},sysdata:{set(){}},Datastore:DB});checked.length=0;
 await fs.unlink(path.join(directory,'rename','task','one.json'));await fs.unlink(path.join(directory,'rename','record','one.json'));
 await handlers.get('organizer:job')(null,'a'.repeat(32));assert.deepEqual(checked,['42']);
 const works=handlers.get('library:read')();assert.equal(works.WorkSaveNo1.RenameBinding.files.length,1);assert.equal(works.WorkSaveNo2.RenameBinding.files.length,1);
 // A new organization takes over two's source and moves it into subject 44.
 await fs.writeFile(path.join(directory,'rename','record','two.json'),JSON.stringify({entries:{}}));
 const replacement=path.join(directory,'replacement.mkv');await fs.writeFile(replacement,'video');
 await fs.writeFile(path.join(directory,'rename','task','four.json'),JSON.stringify({uuid:'four',subject_id:'44',name:'New OVA'}));
 await fs.writeFile(path.join(directory,'rename','record','four.json'),JSON.stringify({entries:{two:{target:replacement}},episode_bindings:[{source:'two',subject_id:'44',episode_id:444,episode_type:0,episode:1}]}));
 checked.length=0;job={state:'completed',action:'execute',task_id:'four',result:{replaced_tasks:['two']}};
 await handlers.get('organizer:job')(null,'b'.repeat(32));
 assert.deepEqual(checked,['44']);
 const refreshed=Object.values(handlers.get('library:read')()).filter(work=>work?.WorkSaveNo);
 assert.deepEqual(refreshed.map(work=>String(work.bgmID)).sort(),['43','44']);

 // Re-recognizing the same task into another subject also retires its old work.
 const secondReplacement=path.join(directory,'replacement-again.mkv');await fs.writeFile(secondReplacement,'video');
 await fs.writeFile(path.join(directory,'rename','task','four.json'),JSON.stringify({uuid:'four',subject_id:'45',name:'Corrected OVA'}));
 await fs.writeFile(path.join(directory,'rename','record','four.json'),JSON.stringify({entries:{two:{target:secondReplacement}},episode_bindings:[{source:'two',subject_id:'45',episode_id:445,episode_type:0,episode:1}]}));
 checked.length=0;job={state:'completed',action:'execute',task_id:'four',result:{changed_tasks:['four']}};
 await handlers.get('organizer:job')(null,'c'.repeat(32));
 assert.deepEqual(checked,['45']);
 const corrected=Object.values(handlers.get('library:read')()).filter(work=>work?.WorkSaveNo);
 assert.deepEqual(corrected.map(work=>String(work.bgmID)).sort(),['43','45']);

});

test('split subject tasks are refreshed when their parent pack completes',()=>{
 const {needsTaskRefresh}=require('../js/task-library-cleanup.cjs');
 assert.equal(needsTaskRefresh({files:[{taskId:'oad-child',parentTaskIds:['tv-pack']}]},null,'tv-pack'),true);
 assert.equal(needsTaskRefresh({files:[{taskId:'oad-child',parentTaskIds:['tv-pack']}]},null,'unrelated'),false);
});

test('incremental binding reads include new split tasks and retain untouched task records',async t=>{
 const fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
 const directory=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-task-delta-'));
 t.after(()=>fs.rm(directory,{recursive:true,force:true}));
 for(const folder of ['task','record'])await fs.mkdir(path.join(directory,folder));
 async function write(id,subject,parent){
  await fs.writeFile(path.join(directory,'task',id+'.json'),JSON.stringify({
   uuid:id,subject_id:subject,migration:parent?{split_from:parent}:undefined
  }));
  await fs.writeFile(path.join(directory,'record',id+'.json'),JSON.stringify({entries:{source:{target:path.join(directory,id+'.mkv')}}}));
 }
 await write('parent','42');
 await write('unrelated','43');
 const read=require('../js/rename-binding-core.cjs').createRenameReader();
 await read(directory);
 await fs.writeFile(path.join(directory,'record','unrelated.json'),'invalid JSON');
 await write('child','44','parent');
 const refreshed=await read(directory,['parent','child']);
 assert.deepEqual(refreshed.errors,[]);
 assert.deepEqual(refreshed.groups.map(group=>group.id).sort(),['42','43','44']);
 assert.deepEqual(refreshed.groups.find(group=>group.id==='44').files[0].parentTaskIds,['parent']);
 assert.equal((await read(directory)).errors.length,1);
});

test('replacement refreshes both owners and prunes only vanished imported subjects',()=>{
 const {needsTaskRefresh,supersededWorks}=require('../js/task-library-cleanup.cjs');
 assert.equal(needsTaskRefresh({files:[{taskId:'unrelated'}]},{RenameBinding:{files:[{taskId:'old'}]}},['new','old']),true);
 assert.equal(needsTaskRefresh({files:[{taskId:'unrelated'}]},null,['new','old']),false);
 const data={WorkSaveNo1:{bgmID:'42',RenameBinding:{files:[{taskId:'old.json'}]}},WorkSaveNo2:{bgmID:'43',RenameBinding:{files:[{taskId:'old'},{taskId:'other'}]}},WorkSaveNo3:{bgmID:'44',RenameBinding:{files:[{taskId:'old'}]}}};
 assert.deepEqual(supersededWorks(data,[{id:'44'}],['old']),['WorkSaveNo1']);
 assert.deepEqual(supersededWorks(data,[{id:'44',files:[{taskId:'old'}]}]),['WorkSaveNo1']);
});
