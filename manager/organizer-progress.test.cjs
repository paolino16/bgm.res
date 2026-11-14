const {test}=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');
const {visibleFailures,loadDismissed,saveDismissed,isMissingRecognitionSource}=require('../js/job-notices.cjs');
function storage(){const data=new Map();return {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};}
test('initial preload and navigation share a request; failed loading can retry',async()=>{
 const source=fs.readFileSync(require.resolve('../js/organizer-desktop.cjs'),'utf8');
 const begin=source.indexOf('  async function load('),end=source.indexOf('  async function resume(',begin);
 let resolve,reject,calls=0;
 const context={ipc:{invoke(){calls++;return new Promise((yes,no)=>{resolve=yes;reject=no;});}},state:{loaded:false,jobs:new Map()},isActive:()=>true,notice:()=>{}};
 vm.createContext(context);vm.runInContext('let loading;'+source.slice(begin,end),context);
 const first=vm.runInContext('load({preload:true})',context),second=vm.runInContext('load()',context);
 assert.equal(calls,1);assert.equal(context.state.loaded,false);
 reject(Error('offline'));await assert.rejects(first,/offline/);await assert.rejects(second,/offline/);
 const retry=vm.runInContext('load()',context);resolve({tasks:[{uuid:'one'}],jobs:[]});await retry;
 assert.equal(calls,2);assert.equal(context.state.loaded,true);assert.equal(context.state.tasks[0].uuid,'one');
});
test('opening during skipped migration preload starts a normal load',async()=>{
 const source=fs.readFileSync(require.resolve('../js/organizer-desktop.cjs'),'utf8');
 const begin=source.indexOf('  async function load('),end=source.indexOf('  async function resume(',begin);
 let calls=0;
 const context={ipc:{invoke:async()=>++calls===1?null:{tasks:[],jobs:[]}},state:{loaded:false,jobs:new Map()},isActive:()=>true,notice:()=>{}};
 vm.createContext(context);vm.runInContext('let loading;'+source.slice(begin,end),context);
 await vm.runInContext('load({preload:true})',context);
 assert.equal(calls,2);assert.equal(context.state.loaded,true);
});
test('a task delta removes a deleted row and retains unrelated rows',async()=>{
 const source=fs.readFileSync(require.resolve('../js/organizer-desktop.cjs'),'utf8');
 const begin=source.indexOf('  async function load('),end=source.indexOf('  async function resume(',begin);
 let requested;
 const context={ipc:{invoke:async(_channel,options)=>{requested=options.taskIds;return {partial:true,tasks:[{uuid:'child'}]};}},
  state:{loaded:true,jobs:new Map(),tasks:[{uuid:'deleted'},{uuid:'unrelated'}]},isActive:()=>true,notice:()=>{}};
 vm.createContext(context);vm.runInContext('let loading;'+source.slice(begin,end),context);
 await vm.runInContext("load({taskIds:['deleted','child']})",context);
 assert.deepEqual([...requested],['deleted','child']);
 assert.deepEqual(Array.from(context.state.tasks,task=>task.uuid),['child','unrelated']);
});
test('new failures show a close button, while active jobs retain progress and elapsed time',()=>{
 const source=fs.readFileSync(require.resolve('../js/organizer-desktop.cjs'),'utf8');const begin=source.indexOf('  function jobTitle('),end=source.indexOf('  async function load(',begin);
 const children=[];const host={replaceChildren(){children.length=0;},appendChild(el){children.push(el);}};
 const jobs=new Map([['old',{id:'old',task_id:'one',action:'deepseek-plan',state:'failed',error:'请求超时'}],['active',{id:'active',task_id:'two',action:'deepseek-plan',state:'running',progress:'第 1/2 批',clientStartedAt:Date.now()-5000}]]);
 function el(tag,cls,text){return {tag,cls,text,children:[],attributes:{},setAttribute(k,v){this.attributes[k]=v;},append(...items){this.children.push(...items);}};}
 const noticeStorage=storage(),dismissedJobs=new Set();const context={state:{jobs,screen:'tasks'},Date,visibleFailures,saveDismissed,dismissedJobs,historicalFailures:new Set(),noticeStorage,isActive:()=>true,container:()=>({querySelector:()=>host}),el,guarded:fn=>fn,cancelAI(){},button:(text,fn)=>({...el('button','',text),onclick:fn})};
 jobs.set('preview',{id:'preview',task_id:'one',action:'delete-task-preview',state:'running'});
 jobs.set('deletion',{id:'deletion',task_id:'one',action:'delete-task',state:'failed',error:'弹窗内错误'});
 vm.runInNewContext(source.match(/const dialogActions=.*;/)[0]+'\n'+source.slice(begin,end)+';updateJobs();',context);
 assert.equal(children.length,2);assert.match(children[0].children[0].text,/第 1\/2 批.*已等待/);assert.equal(children[0].children[1].text,'取消');assert.equal(children[0].attributes.role,'status');assert.match(children[1].children[0].text,/AI 辅助映射失败：请求超时/);assert.equal(children[1].attributes.role,'alert');
 children[1].children[1].onclick();assert.equal(children.length,1);assert.ok(dismissedJobs.has('old'));assert.ok(loadDismissed(noticeStorage).has('old'));
 vm.runInNewContext('updateJobs()',context);assert.equal(children.length,1);
});
test('a newer retry, including a queued retry, supersedes an older failure for the same task and action',()=>{
 const old={id:'old',task_id:'one',action:'deepseek-plan',state:'failed'};
 for(const state of ['queued','running','completed'])assert.equal(visibleFailures([old,{id:'new',task_id:'one',action:'deepseek-plan',state}]).length,0);
 assert.deepEqual(visibleFailures([old,{id:'new',task_id:'one',action:'deepseek-plan',state:'failed'}]).map(j=>j.id),['new']);
});
test('successful confirmation or recognition clears stale failure notices without clearing unrelated failures',()=>{
 const failed={id:'old',task_id:'one',action:'deepseek-plan',state:'failed'};
 for(const action of ['check','retry','execute'])assert.equal(visibleFailures([failed,{id:'ok',task_id:'one',action,state:'completed'}]).length,0);
 assert.equal(visibleFailures([failed,{id:'ok',task_id:'other',action:'check',state:'completed'}]).length,1);
 assert.equal(visibleFailures([failed,{id:'read',task_id:'one',action:'plan',state:'completed'}]).length,1);
});
test('a missing new source does not pin a banner without a task to recover',()=>{
 const failed={id:'missing',action:'recognize',state:'failed',error:'源路径不存在'};
 const retry={...failed,id:'retry',action:'retry',task_id:'one'};
 const other={...failed,id:'other',error:'搜索服务不可用'};
 assert.deepEqual(visibleFailures([failed,retry,other]).map(job=>job.id),['retry','other']);
});
test('recognition reports the submitted path when the new source is missing',async()=>{
 const source=fs.readFileSync(require.resolve('../js/organizer-desktop.cjs'),'utf8');
 const begin=source.indexOf('  async function action('),end=source.indexOf('  function syncPlanAI(',begin);
 const job={id:'missing',action:'recognize',state:'failed',error:'源路径不存在'};
 const context={ipc:{invoke:async channel=>channel==='organizer:action'?{job_id:job.id}:job},
  aiRuns:new Map(),watching:new Set(),state:{jobs:new Map(),screen:'tasks',busy:0},
  dialogActions:new Set(),isMissingRecognitionSource,updateJobs(){}};
 vm.createContext(context);
 vm.runInContext(source.slice(begin,end),context);
 await assert.rejects(vm.runInContext("action('recognize',{path:'D:/fixture/missing'})",context),
  {message:'源路径不存在：D:/fixture/missing'});
 assert.equal(context.state.busy,0);
});
test('historical and dismissed failures stay hidden; detail pages only show their own task failures',()=>{
 const jobs=[{id:'history',task_id:'one',action:'deepseek-plan',state:'failed'},{id:'dismiss',task_id:'one',action:'check',state:'failed'},{id:'new',task_id:'two',action:'check',state:'failed'}];
 assert.deepEqual(visibleFailures(jobs,{historical:new Set(['history']),dismissed:new Set(['dismiss'])}).map(j=>j.id),['new']);assert.equal(visibleFailures(jobs,{taskId:'other'}).length,0);
});
test('dismissed IDs survive reload with bounded storage and tolerate invalid or unavailable local storage',()=>{
 const store=storage();saveDismissed(store,new Set(Array.from({length:220},(_,i)=>String(i))));const restored=loadDismissed(store);assert.equal(restored.size,200);assert.equal(restored.has('0'),false);assert.equal(restored.has('219'),true);
 assert.equal(loadDismissed({getItem(){throw Error('unavailable');}}).size,0);assert.equal(loadDismissed({getItem:()=>'{broken'}).size,0);assert.doesNotThrow(()=>saveDismissed(undefined,new Set(['one'])));
});
