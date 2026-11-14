'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {DownloadMonitor,selectedFiles,QbitClient}=require('../js/qbit-monitor.cjs');

test('waiting, disconnect, moving, partial selection and restart deliver one review job',async()=>{
  const hash='a'.repeat(40),root=path.resolve('qbit-fixture');
  const storage=new Map(),store={get:(key,fallback)=>storage.get(key)??fallback,
    set:(key,value)=>storage.set(key,structuredClone(value))};
  let torrent,offline=false,submissions=0;
  const files=[{name:'pack/01.mkv',priority:1,progress:1},{name:'pack/02.mkv',priority:0,progress:0}];
  const api={get:async route=>{
    if(offline)throw Error('offline');
    const value=route.includes('files?')?files:torrent?[torrent]:[];
    return {json:async()=>value};
  }};
  const organizer={action:async(name,body)=>{
    assert.equal(name,'recognize-torrent');assert.deepEqual(body.files,[path.join(root,'pack','01.mkv')]);
    submissions++;return {job_id:'job'};
  },request:async()=>({state:'completed',result:{task_id:'task'}})};
  function restart(){const monitor=new DownloadMonitor(store,organizer);monitor.api=api;return monitor;}
  let monitor=restart();
  monitor.track(hash,'Show');await new Promise(r=>setImmediate(r));
  monitor.track(hash,'Show again');await new Promise(r=>setImmediate(r));
  assert.equal(monitor.rows.length,1);assert.equal(monitor.rows[0].stage,'waiting');
  await monitor.command(hash,'remove');assert.equal(monitor.rows.length,0);
  monitor.track(hash,'Show');await new Promise(r=>setImmediate(r));
  torrent={hash,name:'Show',save_path:root,state:'downloading',amount_left:50,progress:0.5,dlspeed:2500,eta:750};
  await monitor.poll();assert.equal(monitor.snapshot().rows[0].progress,0.5);
  assert.equal(monitor.snapshot().rows[0].eta,750);
  torrent.eta=8640000;await monitor.poll();assert.equal(monitor.snapshot().rows[0].eta,8640000);
  offline=true;await monitor.poll();assert.equal(monitor.snapshot().error,'offline');
  offline=false;
  Object.assign(torrent,{state:'moving',progress:1,amount_left:0});
  await monitor.poll();assert.equal(monitor.rows[0].stage,'downloading');
  monitor=restart();torrent.state='stoppedUP';await monitor.poll();
  assert.equal(monitor.rows[0].stage,'recognizing');
  await monitor.poll();monitor=restart();await monitor.poll();
  await monitor.poll();assert.equal(submissions,1);
  assert.equal(monitor.rows[0].taskId,'task');assert.equal(monitor.rows[0].stage,'ready');
});

test('incomplete selected files wait and paths outside the save folder are rejected',()=>{
  const info={save_path:path.resolve('.')};
  assert.equal(selectedFiles(info,[{name:'file.mkv',priority:1,progress:0.9}]),null);
  assert.throws(()=>selectedFiles(info,[{name:'../other.mkv',priority:1,progress:1}]));
  assert.throws(()=>new QbitClient({url:'https://example.org'},()=>''),/本机/);
});

test('unconfirmed requests can be cleared without removing confirmed downloads, and late additions recover',async()=>{
  const store={get:(_,fallback)=>fallback,set(){}};
  const monitor=new DownloadMonitor(store,{});
  let torrents=[],offline=false;
  monitor.api={get:async()=>{if(offline)throw Error('offline');return {json:async()=>torrents};}};
  monitor.rows=[{hash:'a',stage:'waiting',requestedAt:Date.now()-61000},
    {hash:'b',stage:'downloading'},{hash:'c',stage:'waiting',requestedAt:Date.now()}];
  offline=true;await monitor.poll();assert.equal(monitor.rows[0].stage,'waiting');
  offline=false;await monitor.poll();
  assert.deepEqual(monitor.rows.map(row=>row.stage),['unconfirmed','missing','waiting']);
  torrents=[{hash:'a',state:'downloading',progress:0.1}];
  await monitor.poll();assert.equal(monitor.rows[0].stage,'downloading');
  monitor.rows.push({hash:'d',stage:'unconfirmed'});
  monitor.command(undefined,'clear-unconfirmed');
  assert.deepEqual(monitor.rows.map(row=>row.hash),['a','b','c']);
  await monitor.command('c','remove');await monitor.poll();
  assert.equal(monitor.rows.some(row=>row.hash==='c'),false);
});

test('download records follow actual review, execution, cancellation, deletion and backend failure',async()=>{
  let tasks=[{uuid:'task',plan_state:'pending'}],unavailable=false;
  const monitor=new DownloadMonitor({get:(_,fallback)=>fallback,set(){}},{request:async(method,route)=>{
    assert.equal(method,'GET');assert.equal(route,'tasks?summary=true');
    if(unavailable)throw Error('offline');return {tasks};
  }});
  monitor.rows=[{hash:'a',stage:'ready',taskId:'task'}];
  async function status(){await monitor.poll();return monitor.snapshot().rows[0];}
  assert.equal((await status()).libraryStatus,'pending');
  tasks[0].error='目标路径冲突';assert.equal((await status()).libraryStatus,'failed');
  tasks[0]={uuid:'task',plan_state:'completed'};
  assert.equal((await status()).libraryStatus,'imported');
  unavailable=true;assert.equal((await status()).libraryStatus,'unknown');
  assert.match(monitor.snapshot().rows[0].libraryError,/offline/);
  unavailable=false;tasks[0]={uuid:'task',plan_state:'cancelled',review_state:'cancelled'};
  assert.equal((await status()).libraryStatus,'cancelled');
  tasks=[];assert.equal((await status()).libraryStatus,'missing');
  tasks=[{uuid:'task'}];assert.equal((await status()).libraryStatus,'unknown');
});

test('qBittorrent downloads pause, resume and delete all pre-import records',async()=>{
  const calls=[];
  const organizer={
    action:async(action,body)=>{calls.push([action,body]);return {job_id:action};},
    request:async(_method,route)=>{
      if(route.startsWith('tasks?'))return {tasks:[{uuid:'task',plan_state:'pending'}]};
      if(route==='jobs/delete-task-preview')return {state:'completed',result:{token:'preview'}};
      if(route==='jobs/delete-task')return {state:'completed',result:{}};
      throw Error('unexpected route '+route);
    }
  };
  const monitor=new DownloadMonitor({get:(_,fallback)=>fallback,set(){}},organizer);
  monitor.rows=[{hash:'hash',stage:'downloading',taskId:'task'}];
  monitor.live.set('hash',{progress:0.5,state:'downloading',speed:1024});
  monitor.api={get:async(route,options)=>{calls.push([route,String(options?.body||'')]);return {json:async()=>[]};}};
  await monitor.command('hash','pause-download');
  assert.equal(monitor.live.get('hash').state,'stoppedDL');
  await monitor.command('hash','resume-download');
  assert.equal(monitor.live.get('hash').state,'queuedDL');
  await monitor.command('hash','remove');
  assert.equal(monitor.rows.length,0);
  assert.deepEqual(calls.map(call=>call[0]),[
    'torrents/stop','torrents/start','delete-task-preview','delete-task','torrents/delete'
  ]);
  assert.equal(calls.at(-1)[1],'hashes=hash&deleteFiles=true');
  assert.equal(calls[2][1].delete_sources,true);
});

test('an imported download is deleted after the caller confirms',async()=>{
  const calls=[];
  const organizer={
    request:async(_method,route)=>route.startsWith('tasks?')?{tasks:[{uuid:'task',plan_state:'completed'}]}:
      {state:'completed',result:route.endsWith('delete-task-preview')?{token:'preview'}:{}},
    action:async action=>({job_id:action}),onReturn:async options=>calls.push(options)
  };
  const monitor=new DownloadMonitor({get:(_,fallback)=>fallback,set(){}},organizer);
  monitor.rows=[{hash:'hash',stage:'ready',taskId:'task'}];
  monitor.api={get:async()=>({})};
  await monitor.command('hash','remove');
  assert.equal(monitor.rows.length,0);
  assert.deepEqual(calls,[{taskId:'task'}]);
});

test('qBittorrent conversion preserves selection, save path and rechecks the target',async()=>{
  const hash='b'.repeat(40),root=path.resolve('switch-fixture'),calls=[];
  const files=[{index:0,name:'Show/01.mkv',size:10,priority:1},{index:1,name:'Show/02.mkv',size:20,priority:0}];
  const info={hash,name:'Show',save_path:root};
  const monitor=new DownloadMonitor({get:(_,fallback)=>fallback,set(){}},{});
  monitor.rows=[{hash,title:'Show',stage:'downloading'}];
  monitor.poll=async()=>{};
  monitor.api={get:async(route,options)=>{
    calls.push([route,String(options?.body||'')]);
    return {json:async()=>route.startsWith('torrents/info')?[info]:route.startsWith('torrents/files')?files:[]};
  }};
  const source=await monitor.prepareSwitchTo115(hash);
  assert.equal(source.root,root);
  assert.deepEqual(source.wanted,[{path:'Show/01.mkv',size:10}]);
  assert.equal(source.reuseFiles['Show/01.mkv'],path.join(root,'Show','01.mkv'));
  await monitor.addConverted({hash,title:'Show',root,wanted:source.wanted});
  assert.deepEqual(calls.map(call=>call[0]),[
    'torrents/info?hashes='+hash,'torrents/files?hash='+hash,'torrents/stop',
    'torrents/add','torrents/info?hashes='+hash,'torrents/files?hash='+hash,
    'torrents/filePrio','torrents/filePrio','torrents/start','torrents/recheck'
  ]);
  const priorities=calls.filter(call=>call[0]==='torrents/filePrio').map(call=>call[1]);
  assert.match(priorities[0],/id=1/);
  assert.match(priorities[0],/priority=0/);
  assert.match(priorities[1],/id=0/);
  assert.match(priorities[1],/priority=1/);
});

test('qBittorrent conversion rejects a mismatched selection before changing priorities',async()=>{
  const hash='c'.repeat(40),root=path.resolve('switch-fixture');
  const monitor=new DownloadMonitor({get:(_,fallback)=>fallback,set(){}},{});
  monitor.poll=async()=>{};
  const calls=[];
  monitor.api={get:async(route,options)=>{
    calls.push(route);
    return {json:async()=>route.startsWith('torrents/info')?[{hash,save_path:root}]:
      route.startsWith('torrents/files')?[{index:0,name:'Show/01.mkv'}]:[]};
  }};
  await assert.rejects(monitor.addConverted({hash,title:'Show',root,wanted:[{path:'Show/02.mkv',size:20}]}),
    /应选 1 个，仅匹配 0 个/);
  assert.equal(calls.includes('torrents/filePrio'),false);
});

test('qBittorrent conversion takes over an existing same-hash task after HTTP 409',async()=>{
  const hash='d'.repeat(40),root=path.resolve('switch-fixture'),calls=[];
  const info={hash,name:'Show',save_path:root};
  const files=[{index:0,name:'Show/01.mkv',size:10,priority:1},{index:1,name:'Show/02.mkv',size:20,priority:1}];
  const monitor=new DownloadMonitor({get:(_,fallback)=>fallback,set(){}},{});
  monitor.poll=async()=>{};
  monitor.api={get:async(route,options)=>{
    calls.push(route);
    if(route==='torrents/add')throw Error('qBittorrent 返回 HTTP 409');
    return {json:async()=>route.startsWith('torrents/info')?[info]:route.startsWith('torrents/files')?files:[]};
  }};
  await monitor.addConverted({hash,title:'Show',root,wanted:[{path:'Show/01.mkv',size:10}]});
  assert.deepEqual(calls,[
    'torrents/add','torrents/info?hashes='+hash,'torrents/files?hash='+hash,
    'torrents/filePrio','torrents/filePrio','torrents/start','torrents/recheck'
  ]);
  assert.equal(monitor.rows[0].hash,hash);
  assert.equal(monitor.rows[0].convertedFrom,'115');
});

test('qBittorrent conversion submits the cached torrent instead of an anonymous magnet',async()=>{
  const hash='e'.repeat(40),root=path.resolve('switch-fixture'),files=[{index:0,name:'Show/01.mkv',size:10,priority:1}];
  const monitor=new DownloadMonitor({get:(_,fallback)=>fallback,set(){}},{});
  monitor.poll=async()=>{};
  let submitted;
  monitor.api={get:async(route,options)=>{
    if(route==='torrents/add')submitted=options.body;
    return {json:async()=>route.startsWith('torrents/info')?[{hash,save_path:root}]:route.startsWith('torrents/files')?files:[]};
  }};
  await monitor.addConverted({hash,title:'Show',root,wanted:[{path:'Show/01.mkv',size:10}],
    torrentData:Buffer.from('torrent fixture').toString('base64')});
  assert.equal(submitted.get('urls'),null);
  assert.equal(submitted.get('torrents').name,hash+'.torrent');
  assert.equal(await submitted.get('torrents').text(),'torrent fixture');
});
