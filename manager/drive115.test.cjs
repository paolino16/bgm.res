'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const {createHash} = require('node:crypto');
const {Drive115} = require('../js/drive115.cjs');
const {Drive115Downloads, setDirectories} = require('../js/drive115-downloads.cjs');
const {Aria2Local,OpenList115} = require('../js/drive115-backends.cjs');
const {Drive115Disks,Drive115DiskConcurrency} = require('../js/drive115-disks.cjs');

function memory() {
  const data = new Map();
  return {get:(key,fallback) => data.has(key) ? structuredClone(data.get(key)) : fallback,
    set:(key,value) => data.set(key,structuredClone(value))};
}
const safeStorage = {isEncryptionAvailable:()=>true, encryptString:Buffer.from, decryptString:bytes=>bytes.toString()};
const torrentHash = '1'.repeat(40);

test('partition aliases resolve to one physical disk and its upper limit survives a disk number change', async () => {
  const store = memory();
  let now = 0, number = 1;
  const monitor = new Drive115Disks(async () => ({
    disks:[{Number:number, UniqueId:'first disk', FriendlyName:'Test disk'},
      {Number:7, UniqueId:'second disk', FriendlyName:'Second disk'}],
    partitions:[{DiskNumber:number, AccessPaths:['G:\\','H:\\']},
      {DiskNumber:7, AccessPaths:['F:\\','G:\\Mounted\\']}],
    counters:[]
  }), async root => root, () => now);
  await monitor.refresh();
  async function locate(root) {
    await new Promise(resolve => monitor.locate(root, resolve));
    return monitor.locate(root, () => {});
  }
  const first = await locate('G:\\TV');
  assert.equal((await locate('H:\\Movies')).id, first.id);
  assert.notEqual((await locate('G:\\Mounted\\Movies')).id, first.id);
  assert.equal(await locate('Z:\\Unknown'), null);
  monitor.setLimits(store, [{id:first.id, limit:4}]);
  assert.throws(() => monitor.setLimits(store, [{id:first.id, limit:0}]), /正整数/);
  assert.throws(() => monitor.setLimits(store, [{id:first.id, limit:2.5}]), /正整数/);
  number = 4;
  now += 5000;
  await monitor.refresh();
  assert.equal(monitor.settings(store).find(disk => disk.id === first.id).limit, 4);
});

test('adaptive concurrency tests aggregate gain and backs off only after sustained pressure', () => {
  const state = new Drive115DiskConcurrency();
  const observe = (at, active, speed, latency = 10, queue = 0, limit = 2) =>
    state.observe(at, {at, latency, queue}, active, speed, limit);
  for (let at = 0; at < 30000; at += 5000) assert.equal(observe(at, 1, 27), 'hold');
  assert.equal(observe(30000, 1, 27), 'trial');
  assert.equal(observe(30000, 1, 27, 10, 0, 1), 'hold');
  state.beginTrial(30000);
  for (let at = 35000; at <= 65000; at += 5000) assert.equal(observe(at, 2, 40), 'hold');
  assert.equal(state.trialAt, null);
  assert.equal(observe(70000, 2, 40, 100), 'hold');
  assert.equal(observe(75000, 2, 40), 'hold');
  assert.equal(observe(80000, 2, 40, 100), 'hold');
  assert.equal(observe(85000, 2, 40, 100), 'hold');
  assert.equal(observe(90000, 2, 40, 100), 'lower');
  for (let at = 95000; at < 180000; at += 5000) assert.equal(observe(at, 1, 27), 'hold');
  assert.equal(observe(180000, 1, 27), 'trial');
  state.beginTrial(180000);
  for (let at = 185000; at < 215000; at += 5000) assert.equal(observe(at, 2, 28), 'hold');
  assert.equal(observe(215000, 2, 28), 'lower');
  assert.equal(state.observe(235000, {at:215000}, 2, 40, 2), 'lower');
});

test('adaptive concurrency can trial a third download and drains when the configured limit drops', () => {
  const state = new Drive115DiskConcurrency();
  const observe = (at, active, speed, limit = 3) => state.observe(at, {at, latency:10, queue:0}, active, speed, limit);
  for (let at = 0; at < 30000; at += 5000) assert.equal(observe(at, 1, 25), 'hold');
  assert.equal(observe(30000, 1, 25), 'trial');
  state.beginTrial(30000);
  for (let at = 35000; at <= 65000; at += 5000) assert.equal(observe(at, 2, 45), 'hold');
  assert.equal(observe(70000, 2, 45), 'trial');
  state.beginTrial(70000);
  for (let at = 75000; at <= 105000; at += 5000) assert.equal(observe(at, 3, 60), 'hold');
  assert.equal(observe(110000, 3, 60, 1), 'hold');
  assert.equal(observe(115000, 2, 45, 1), 'hold');
  assert.equal(observe(120000, 1, 25, 1), 'hold');
});

test('WebSeed settings migrate the legacy value and persist independently per disk', async () => {
  const store = memory();
  const disks = [{id:'mechanical',name:'HDD',mounts:['G:\\']},{id:'solid',name:'SSD',mounts:['F:\\']}];
  const diskMonitor = {refresh:async()=>{},settings:()=>disks.map(disk=>({...disk,limit:2})),setLimits:()=>{}};
  const make = () => new Drive115Downloads(store, {}, safeStorage, undefined, {diskMonitor,openList:{},aria2:{}});
  let monitor = make();
  assert.deepEqual((await monitor.diskPreferences()).map(disk=>disk.webSeedConnections), [4,4]);
  monitor.setWebSeedConnections(2);
  assert.deepEqual((await make().diskPreferences()).map(disk=>disk.webSeedConnections), [2,2]);
  monitor.setDiskLimits([{id:'mechanical',limit:1,webSeedConnections:1},
    {id:'solid',limit:3,webSeedConnections:4}]);
  monitor = make();
  assert.deepEqual((await monitor.diskPreferences()).map(disk=>disk.webSeedConnections), [1,4]);
  const mechanical = {}, solid = {};
  monitor.transfers.set(mechanical,{disk:'mechanical'});
  monitor.transfers.set(solid,{disk:'solid'});
  assert.equal(monitor.webSeedConnections(mechanical),1);
  assert.equal(monitor.webSeedConnections(solid),4);
  assert.throws(() => monitor.setDiskLimits([{id:'mechanical',limit:1,webSeedConnections:17}]), /1 到 16/);
});

test('resume during pause queues the download and waits for the old transfer to exit', async t => {
  const monitor = new Drive115Downloads(memory(), {}, safeStorage);
  t.after(() => monitor.stop());
  monitor.poll = async () => {};
  const row = {hash:'task', stage:'local-queued'};
  monitor.rows = [row];
  const old = Promise.withResolvers();
  const starts = [];
  monitor.download = async (item, signal) => {
    starts.push(item);
    monitor.change(item, 'downloading');
    if (starts.length === 1) await old.promise;
    else await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
  };
  monitor.startLocalDownloads();
  const pause = monitor.command(row.hash, 'pause-download');
  assert.equal(row.stage, 'paused');
  await monitor.command(row.hash, 'resume-download');
  assert.equal(row.stage, 'local-queued');
  assert.equal(starts.length, 1);
  old.resolve();
  await pause;
  assert.equal(row.stage, 'downloading');
  assert.equal(starts.length, 2);
});

test('resume during paused WebSeed migration starts after migration releases the task', async t => {
  const monitor = new Drive115Downloads(memory(), {}, safeStorage);
  t.after(() => monitor.stop());
  const file = {id:'1'};
  const row = {hash:'task', stage:'paused', selected:['1'], available:[file]};
  monitor.rows = [row];
  monitor.syncLibrary = async () => {};
  const migration = Promise.withResolvers();
  monitor.seedPlan = async () => ({files:[file]});
  monitor.migrateToWebSeed = () => migration.promise;
  let starts = 0;
  monitor.download = async (item, signal) => {
    starts++;
    monitor.change(item, 'downloading');
    await new Promise(resolve => signal.addEventListener('abort', resolve, {once:true}));
  };
  const polling = monitor.poll();
  await monitor.command(row.hash, 'resume-download');
  assert.equal(row.stage, 'local-queued');
  assert.equal(starts, 0);
  migration.resolve();
  await polling;
  assert.equal(row.stage, 'downloading');
  assert.equal(starts, 1);
});

test('the local queue starts one trial at a time beyond two downloads on a disk', async t => {
  const disk = {id:'disk-a', mounts:['G:\\'], limit:4};
  const monitor = new Drive115Downloads(memory(), {}, safeStorage, undefined, {
    openList:{}, aria2:{}, diskMonitor:{ready:true, refresh:()=>null, disks:[disk], settings:()=>[disk], locate:()=>disk}
  });
  t.after(() => monitor.stop());
  monitor.rows = Array.from({length:5}, (_, index) => ({hash:String(index), root:'G:\\TV'}));
  for (const row of monitor.rows) monitor.enqueueLocal(row);
  monitor.download = (row, signal) => new Promise(resolve => {
    monitor.change(row, 'downloading');
    monitor.live.set(row.hash, {state:'downloading', speed:25, updatedAt:Date.now()});
    signal.addEventListener('abort', resolve, {once:true});
  });
  monitor.startLocalDownloads();
  assert.equal(monitor.transfers.size, 1);
  monitor.diskConcurrency.set(disk.id, {observe:()=> 'trial', beginTrial() {}});
  for (const count of [2, 3, 4, 4]) {
    monitor.startLocalDownloads();
    assert.equal(monitor.transfers.size, count);
  }
  assert.equal(monitor.rows[4].stage, 'local-queued');
});

test('115 local scheduling uses one slot per disk and retains a demoted slot until aria2 exits', async t => {
  const store = memory();
  const disks = [{id:'disk-a', mounts:['G:\\','H:\\'], limit:2}, {id:'disk-b', mounts:['F:\\'], limit:2}];
  const monitor = new Drive115Downloads(store, {}, safeStorage, undefined, {
    openList:{}, aria2:{}, diskMonitor:{ready:true, refresh:()=>null, disks, settings:()=>disks,
      locate:root=>disks.find(disk => disk.mounts.some(mount => root.startsWith(mount))) || null}
  });
  t.after(() => monitor.stop());
  const [first, second, other, third] = ['G:\\TV','H:\\Movie','F:\\TV','G:\\Third']
    .map((root, index) => ({hash:String(index), root, stage:'local-queued'}));
  monitor.rows = [third, other, second, first];
  for (const row of [first, second, other, third]) monitor.enqueueLocal(row);
  const originalRank = second.localQueueOrder;
  const startOrder = [];
  const completed = new Map();
  monitor.download = (row, signal) => new Promise(resolve => {
    startOrder.push(row);
    completed.set(row, resolve);
    monitor.change(row, 'downloading');
    monitor.live.set(row.hash, {state:'downloading', speed:27, updatedAt:Date.now()});
    signal.addEventListener('abort', resolve, {once:true});
  });
  monitor.startLocalDownloads();
  assert.deepEqual(startOrder, [first, other]);
  assert.match(monitor.snapshot().rows.find(row => row.hash === second.hash).queueMessage, /G:/);
  let decision = 'trial';
  monitor.diskConcurrency.set('disk-a', {observe:() => decision, beginTrial() {}});
  monitor.startLocalDownloads();
  assert.deepEqual(startOrder, [first, other, second]);
  const {promise:exited, resolve:exit} = Promise.withResolvers();
  const transfer = monitor.transfers.get(second);
  transfer.exited = exited;
  decision = 'lower';
  monitor.startLocalDownloads();
  await transfer.done;
  await new Promise(setImmediate);
  assert.equal(second.stage, 'local-queued');
  assert.equal(second.localQueueOrder, originalRank);
  assert.equal(monitor.transfers.has(second), true);
  decision = 'hold';
  completed.get(first)();
  monitor.change(first, 'recognizing');
  await new Promise(setImmediate);
  assert.deepEqual(startOrder, [first, other, second]);
  exit();
  await new Promise(setImmediate);
  assert.deepEqual(startOrder, [first, other, second, second]);
  assert.equal(monitor.transfers.has(third), false);
  // Keep the cloud and library monitor out of this scheduling test.
  monitor.poll = async () => {};
  await monitor.command(second.hash, 'pause-download');
  await monitor.command(second.hash, 'resume-download');
  assert.equal(second.stage, 'local-queued');
  assert.ok(second.localQueueOrder > third.localQueueOrder);
  assert.equal(startOrder.at(-1), third);
});

test('Aria2 reports a retired job as absent even when JSON-RPC uses HTTP 400', async () => {
  const aria2 = new Aria2Local(undefined,async () => Response.json(
    {jsonrpc:'2.0',id:1,error:{code:1,message:'GID 0000000000000001 is not found'}},
    {status:400}),undefined,'test');
  assert.equal(await aria2.status('0000000000000001'),null);
});

test('an in-flight Aria2 status request can be interrupted before its normal timeout',{timeout:1500},async()=>{
  let started;
  const entered = new Promise(resolve=>started=resolve);
  const aria2 = new Aria2Local(undefined,(_url,{signal})=>new Promise((resolve,reject)=>{
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
    started();
  }),undefined,'test');
  const controller = new AbortController();
  const request = aria2.callWithSignal('tellStatus',controller.signal,'0000000000000001');
  const rejected = assert.rejects(request,error=>error.code===0);
  await entered;
  controller.abort();
  await rejected;
});

test('Web Seed shutdown skips tracker cleanup and waits for forced process exit',async()=>{
  const {stopAriaChild} = require('../js/drive115-webseed.cjs');
  const calls = [];
  let release;
  const exited = new Promise(resolve=>release=resolve);
  const child = {pid:123,exitCode:null,kill(){ calls.push('kill'); this.exitCode=1; release(); }};
  const rpc = {
    rpcToken:async()=> 'token:test',
    request:async(method,params)=>{ calls.push([method,params]); }
  };
  await stopAriaChild(child,exited,rpc,0);
  assert.deepEqual(calls,[['aria2.forceShutdown',['token:test']],'kill']);
});

test('Web Seed retries a transient not-found response from an expiring 115 URL',()=>{
  const {isRetryableWebSeedError} = require('../js/drive115-webseed.cjs');
  assert.equal(isRetryableWebSeedError(16),true);
  assert.equal(isRetryableWebSeedError(18),false);
});

test('Web Seed answers Aria2 HEAD probes without forwarding them to 115',async t=>{
  const {seedServer} = require('../js/drive115-webseed.cjs');
  let forwarded = 0;
  const openList = {downloadURL:async()=>{ forwarded++; },fetch:async()=>{ forwarded++; }};
  const controller = new AbortController();
  const sources = new Map([['release/movie.mkv',{cloud:['release','movie.mkv'],file:{size:123}}]]);
  const {server,token} = seedServer(openList,sources,controller.signal);
  t.after(()=>server.close());
  await new Promise((resolve,reject)=>server.listen(0,'127.0.0.1',error=>error ? reject(error) : resolve()));
  const response = await new Promise((resolve,reject)=>{
    const request = http.request({method:'HEAD',host:'127.0.0.1',port:server.address().port,
      path:token+'release/movie.mkv'},resolve);
    request.once('error',reject);
    request.end();
  });
  response.resume();
  assert.equal(response.statusCode,200);
  assert.equal(response.headers['content-length'],'123');
  assert.equal(response.headers['accept-ranges'],'bytes');
  assert.equal(forwarded,0);
});

test('Web Seed records whether a 404 came from its route or from 115',async t=>{
  const {seedServer} = require('../js/drive115-webseed.cjs');
  const controller = new AbortController();
  const openList = {downloadURL:async()=> 'https://example.invalid/file',fetch:async()=>new Response('',{status:404})};
  const sources = new Map([['release/movie.mkv',{cloud:['release','movie.mkv'],file:{path:'movie.mkv',size:123}}]]);
  const {server,token,diagnostics} = seedServer(openList,sources,controller.signal);
  t.after(()=>server.close());
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const request = path => new Promise((resolve,reject)=>http.get({host:'127.0.0.1',port:server.address().port,path},response=>{
    response.resume(); response.once('end',()=>resolve(response));
  }).once('error',reject));
  assert.equal((await request(token+'missing.mkv')).statusCode,404);
  assert.match(diagnostics.lastFailure,/本地路径未匹配/);
  assert.equal((await request(token+'release/movie.mkv')).statusCode,404);
  assert.match(diagnostics.lastFailure,/115 上游返回 HTTP 404/);
});

test('Web Seed surfaces an overlong Aria2 path instead of retrying or changing backends',()=>{
  const {assertWebSeedPaths,supportsLongWindowsPaths} = require('../js/drive115-webseed.cjs');
  assert.throws(()=>assertWebSeedPaths('G:\\stage',[{path:'a'.repeat(260)+'.mkv'}],'win32'),
    /115 Web Seed 路径过长.*当前 Aria2 无法打开/);
  assert.doesNotThrow(()=>assertWebSeedPaths('/stage',[{path:'a'.repeat(260)+'.mkv'}],'linux'));
  assert.equal(supportsLongWindowsPaths('1.37.0'),false);
  assert.equal(supportsLongWindowsPaths('v2025.04.06-release.1'),false);
  assert.equal(supportsLongWindowsPaths('v2026.06.10-release.1'),true);
  assert.doesNotThrow(()=>assertWebSeedPaths('G:\\stage',[{path:'a'.repeat(260)+'.mkv'}],'win32',true));
});

test('Web Seed migration preserves the pause and moves legacy partial bytes without touching published files', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-migration-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  const hash = '12345678-1234-1234-1234-123456789abc';
  const files = [{id:'1',path:'01.mkv',size:4},{id:'2',path:'02.mkv',size:4}];
  const old = path.join(root,'.bgm-115-'+hash+'-'+createHash('sha1').update('1').digest('hex').slice(0,10)+'.part');
  const published = path.join(root,'02.mkv');
  await fs.writeFile(old,'ab');
  await fs.writeFile(old+'.aria2','legacy');
  await fs.writeFile(published,'done');
  store.set('resources.drive115Downloads',[{hash,torrentHash,root,stage:'paused',available:files,selected:['1','2'],
    finished:{2:published},ariaJobs:{1:'old'},cloudFileId:'cloud-release'}]);
  const calls = [];
  const aria2 = {statuses:async()=>[{status:'paused'}],status:async()=>({status:'paused'}),
    call:async method => { calls.push(method); }};
  const monitor = new Drive115Downloads(store,{},safeStorage,undefined,{aria2,openList:{},
    loadWebSeed:async()=>({multi:true,files:files.map(file=>({path:'release/'+file.path,size:file.size}))})});
  monitor.webSeedBase = root;
  monitor.client115.cloudPath = async ({file_id}) => {
    assert.equal(file_id,'cloud-release');
    return {parts:['cloud','release']};
  };
  const [row] = monitor.rows;
  const seed = await monitor.seedPlan(row,files,true);
  const stage = await monitor.migrateToWebSeed(row,files,seed);
  assert.equal(await fs.readFile(path.join(stage,'release','01.mkv'),'utf8'),'ab');
  assert.equal(await fs.readFile(published,'utf8'),'done');
  await assert.rejects(fs.access(old),{code:'ENOENT'});
  await assert.rejects(fs.access(old+'.aria2'),{code:'ENOENT'});
  assert.equal(row.stage,'paused');
  assert.equal(row.ariaJobs,undefined);
  assert.deepEqual(calls,['saveSession','forceRemove','saveSession']);
});

test('Web Seed migrates an existing staging directory to a short volume-root workspace',async t=>{
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-short-path-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const hash = 'f3a9199f-15d4-4a06-bf5f-f2304688f8fa';
  const legacy = path.join(root,'.bgm-115-webseed-'+hash);
  await fs.mkdir(legacy);
  await fs.writeFile(path.join(legacy,'resume.aria2'),'control');
  const store = memory();
  store.set('resources.drive115Downloads',[{hash,torrentHash,root,stage:'paused',webSeed:{}}]);
  const monitor = new Drive115Downloads(store,{},safeStorage);
  monitor.webSeedBase = root;
  const directory = await monitor.seedDirectory(monitor.rows[0]);
  assert.equal(path.dirname(directory),path.join(root,'.w'));
  assert.match(path.basename(directory),/^[a-z2-7]{10}$/);
  assert.ok(directory.length < legacy.length);
  assert.equal(await fs.readFile(path.join(directory,'resume.aria2'),'utf8'),'control');
  assert.equal(await fs.readFile(path.join(directory,'.owner'),'utf8'),hash);
  await assert.rejects(fs.access(legacy),{code:'ENOENT'});
});

test('clearing a paused download removes its own outputs and intermediates, including confirmed legacy outputs', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-clear-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  const files = [
    {id:'1',path:'release/episode.mkv',size:4},
    {id:'2',path:'release/previous-selection.mkv',size:4},
    {id:'3',path:'missing/episode.mkv',size:4},
    {id:'4',path:'release/legacy.mkv',size:4},
    {id:'5',path:'release/reused.mkv',size:4}
  ];
  const directory = path.join(root,'release');
  await fs.mkdir(directory);
  const intermediate = id=>'.bgm-115-clear-task-'+createHash('sha1').update(id).digest('hex').slice(0,10)+'.part';
  const retained = ['reused.mkv','.bgm-115-other-task-1234567890.part'];
  const finished = {1:path.join(directory,'episode.mkv'),4:path.join(directory,'legacy.mkv'),5:path.join(directory,'reused.mkv')};
  for (const file of [...retained,'episode.mkv','legacy.mkv',intermediate('1'),intermediate('1')+'.aria2',intermediate('1')+'.failed',intermediate('2')])
    await fs.writeFile(path.join(directory,file),'data');
  const {dev,ino,birthtimeMs,mtimeMs} = await fs.stat(finished[1]);
  store.set('resources.drive115Downloads',[{hash:'clear-task',root,stage:'paused',requestedAt:Date.now()-10000,
    available:files,selected:['1','3','4','5'],ariaJobs:{1:'gid'},finished,
    outputOwnership:{[finished[1]]:{id:'1',root,identity:{dev,ino,birthtimeMs,mtimeMs}},[finished[5]]:null}}]);
  const calls = [];
  const aria2 = {status:async()=>({status:'paused'}),async call(method) {
    calls.push(method);
    if (method==='saveSession') await fs.access(path.join(directory,intermediate('1')));
  }};
  const monitor = new Drive115Downloads(store,{},safeStorage,undefined,{aria2,openList:{}});
  const confirmed = await monitor.legacyCompletedFiles('clear-task');
  assert.deepEqual([...confirmed.keys()],[finished[4]]);
  await monitor.command('clear-task','remove',confirmed);
  assert.deepEqual(calls,['forceRemove','removeDownloadResult','saveSession']);
  assert.deepEqual((await fs.readdir(directory)).sort(),retained.sort());
  assert.deepEqual(await fs.readdir(root),['release']);
  assert.deepEqual(monitor.rows,[]);
});

test('expired concurrent calls share one refresh and a new client reuses the persisted result', async () => {
  const store = memory();
  store.set('resources.drive115Auth', Buffer.from(JSON.stringify({access:'old',refresh:'oldRefresh',expiresAt:0})).toString('base64'));
  let refreshes = 0;
  const fetch = async (url, options) => {
    if (url.endsWith('/refreshToken')) {
      assert.equal(options.body.get('refresh_token'),'oldRefresh');
      refreshes++;
      return Response.json({state:true,data:{access_token:'new',refresh_token:'newRefresh',expires_in:7200}});
    }
    assert.equal(options.headers.Authorization,'Bearer new');
    return Response.json({state:true,data:{tasks:[],page_count:1}});
  };
  const client = new Drive115(store,safeStorage,fetch);
  await Promise.all([client.findTasks(new Set([torrentHash])),client.findTasks(new Set([torrentHash]))]);
  const restarted = new Drive115(store,safeStorage,fetch);
  await restarted.findTasks(new Set([torrentHash]));
  assert.equal(restarted.credentials().refresh,'newRefresh');
  assert.equal(refreshes,1);
});

test('115 API failures retain the server explanation and endpoint', async () => {
  const store = memory();
  store.set('resources.drive115Auth', Buffer.from(JSON.stringify({access:'token',refresh:'refresh',expiresAt:Date.now()+60000})).toString('base64'));
  const client = new Drive115(store,safeStorage,async () => Response.json({
    state:false,code:770004,message:'已达到当前访问上限，请稍后再试',request:'/open/offline/get_task_list?page=1'
  }));
  await assert.rejects(client.findTasks(new Set([torrentHash])), error => {
    assert.equal(error.code,770004);
    assert.match(error.message,/已达到当前访问上限/);
    assert.match(error.message,/770004/);
    assert.match(error.message,/offline\/get_task_list/);
    return true;
  });
});

test('115 rate limits remain automatic and retry after a cooldown', async () => {
  const store = memory();
  store.set('resources.drive115Downloads',[{hash:'task',torrentHash,remoteHash:torrentHash,stage:'cloud',requestedAt:Date.now()}]);
  const monitor = new Drive115Downloads(store,{},safeStorage);
  let calls = 0;
  monitor.client115.findTasks = async () => {
    calls++;
    if (calls === 1) throw Object.assign(Error('115 请求失败：已达到当前访问上限，请稍后再试（代码 770004；接口 offline/get_task_list）'),{code:770004});
    return new Map([[torrentHash,{status:1,percentDone:12}]]);
  };
  await monitor.poll();
  assert.equal(monitor.rows[0].stage,'cloud');
  assert.ok(monitor.rows[0].retryAt>Date.now());
  await monitor.poll();
  assert.equal(calls,1);
  monitor.rows[0].retryAt=Date.now()-1;
  monitor.apiRateLimit.retryAt=Date.now()-1;
  monitor.nextCloudPollAt=0;
  await monitor.poll();
  assert.equal(calls,2);
  assert.equal(monitor.rows[0].error,'');
  assert.equal(monitor.rows[0].retryAt,null);
});

test('115 file-list rate limits also retry automatically after a cooldown', async () => {
  const store = memory();
  store.set('resources.drive115Downloads',[{hash:'task',torrentHash,remoteHash:torrentHash,stage:'cloud',requestedAt:Date.now()}]);
  const monitor = new Drive115Downloads(store,{},safeStorage);
  const task = {status:2,file_id:'123',name:'Example'};
  monitor.client115.findTasks = async () => new Map([[torrentHash,task]]);
  let fileCalls = 0;
  monitor.client115.files = async () => {
    fileCalls++;
    if (fileCalls === 1) throw Object.assign(Error('115 请求失败：已达到当前访问上限，请稍后再试（代码 770004；接口 /open/ufile/files）'),{code:770004});
    return [{id:'1',path:'01.mkv',size:10}];
  };
  await monitor.poll();
  assert.equal(monitor.rows[0].stage,'cloud');
  assert.ok(monitor.rows[0].retryAt>Date.now());
  await monitor.poll();
  assert.equal(fileCalls,1);
  monitor.rows[0].retryAt=Date.now()-1;
  monitor.apiRateLimit.retryAt=Date.now()-1;
  monitor.nextCloudPollAt=0;
  await monitor.poll();
  assert.equal(fileCalls,2);
  assert.equal(monitor.rows[0].stage,'choose-files');
  assert.equal(monitor.rows[0].error,'');
});

test('115 cloud-path rate limits become automatic local retries', async () => {
  const store = memory();
  store.set('resources.drive115Downloads',[{hash:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',torrentHash,remoteHash:torrentHash,stage:'local-queued',
    selected:['1'],available:[{id:'1',path:'01.mkv',size:10}],root:'C:\\downloads'}]);
  const monitor = new Drive115Downloads(store,{},safeStorage,undefined,{loadWebSeed:async()=>({
    multi:false,files:[{path:'01.mkv',size:10}]
  }),openList:{},aria2:{}});
  monitor.client115.findTasks = async () => new Map([[torrentHash,{file_id:'123'}]]);
  monitor.client115.cloudPath = async () => {
    throw Object.assign(Error('115 请求失败：已达到当前访问上限，请稍后再试（代码 770004；接口 /open/folder/get_info）'),{code:770004});
  };
  monitor.startLocalTransfer(monitor.rows[0]);
  await monitor.transfers.get(monitor.rows[0]).done;
  assert.equal(monitor.rows[0].stage,'retry-wait');
  assert.ok(monitor.rows[0].retryAt>Date.now()+50000);
  assert.match(monitor.rows[0].error,/folder\/get_info/);
});

test('legacy local 770004 failures resume without manual intervention', () => {
  const store = memory();
  store.set('resources.drive115Downloads',[{hash:'task',stage:'local-error',error:'115 请求失败（770004）',
    selected:['1'],available:[{id:'1',path:'01.mkv',size:10}]}]);
  const monitor = new Drive115Downloads(store,{},safeStorage);
  monitor.startLocalDownloads();
  assert.equal(monitor.rows[0].stage,'retry-wait');
  assert.ok(monitor.rows[0].retryAt>Date.now());
});

test('115 API rate limits use one persisted exponential cooldown', () => {
  const store = memory();
  const monitor = new Drive115Downloads(store,{},safeStorage);
  const error = Object.assign(Error('115 请求失败：已达到当前访问上限'),{code:770004});
  let now = 1000000;
  assert.equal(monitor.registerApiRateLimit(error,now)-now,60000);
  assert.equal(monitor.registerApiRateLimit(error,now+1000),now+60000);
  now += 61000;
  assert.equal(monitor.registerApiRateLimit(error,now)-now,120000);
  now += 121000;
  assert.equal(monitor.registerApiRateLimit(error,now)-now,300000);
  const restarted = new Drive115Downloads(store,{},safeStorage);
  assert.equal(restarted.apiRateLimit.attempt,2);
  now += 301000;
  assert.equal(restarted.registerApiRateLimit(error,now)-now,600000);
  now += 601000;
  assert.equal(restarted.registerApiRateLimit(error,now)-now,1800000);
  now += 1801000;
  assert.equal(restarted.registerApiRateLimit(error,now)-now,2700000);
  now += 2701000;
  assert.equal(restarted.registerApiRateLimit(error,now)-now,3600000);
  now += 3601000;
  assert.equal(restarted.registerApiRateLimit(error,now)-now,3600000);
});

test('115 cloud task polling slows down as the task ages', () => {
  const monitor = new Drive115Downloads(memory(),{},safeStorage);
  const now = 10 * 60 * 1000;
  assert.equal(monitor.cloudPollDelay([{requestedAt:now-30000}],now),15000);
  assert.equal(monitor.cloudPollDelay([{requestedAt:now-60000}],now),30000);
  assert.equal(monitor.cloudPollDelay([{requestedAt:now-10*60*1000}],now),60000);
  assert.equal(monitor.cloudPollDelay([{}],now),60000);
  assert.equal(monitor.cloudPollDelay([{requestedAt:1},{requestedAt:now-1000}],now),15000);
});

test('Aria2 29 Web Seed failures join the persisted global 115 cooldown', async () => {
  const store = memory();
  const hash = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  store.set('resources.drive115Downloads',[{hash,torrentHash,remoteHash:torrentHash,stage:'local-queued',
    selected:['1'],available:[{id:'1',path:'01.mkv',size:10}],root:'C:\\downloads',
    cloudPath:{parts:['release'],single:false}}]);
  const monitor = new Drive115Downloads(store,{},safeStorage,undefined,{
    loadWebSeed:async()=>({multi:false,files:[{index:1,path:'01.mkv',size:10}]}),
    openList:{},aria2:{}
  });
  monitor.downloadWebSeed = async () => {
    throw Object.assign(Error('115 Web Seed 传输中断（Aria2 29）：No URI available.'),{code:0,ariaCode:29});
  };
  monitor.startLocalTransfer(monitor.rows[0]);
  await monitor.transfers.get(monitor.rows[0]).done;
  assert.equal(monitor.rows[0].stage,'retry-wait');
  assert.ok(monitor.rows[0].retryAt>Date.now()+50000);
  assert.equal(monitor.apiRateLimit.code,29);
  assert.equal(store.get('resources.drive115ApiRateLimit').code,29);
});

test('switching downloaders preserves partial bytes through hard links', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-switch-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const store=memory();
  store.set('resources.drive115Auth',Buffer.from(JSON.stringify({access:'token',refresh:'refresh',expiresAt:Date.now()+60000})).toString('base64'));
  const source=path.join(root,'qbit-partial.mkv');
  await fs.writeFile(source,'partial bytes');
  const monitor=new Drive115Downloads(store,{},safeStorage,undefined,{loadWebSeed:async()=>null,openList:{},aria2:{}});
  monitor.webSeedBase=root;
  monitor.poll=async()=>{};
  const row=await monitor.add({hash:torrentHash,magnet:'magnet:?xt=urn:btih:'+torrentHash,title:'Switch',root,
    wanted:[{path:'Show/01.mkv',size:100}],trustedRoot:true,reuseFiles:{'Show/01.mkv':source},convertedFrom:'qbit'});
  const directory=await monitor.seedDirectory(row,false);
  const staged=path.join(directory,'Show','01.mkv');
  await fs.unlink(source);
  assert.equal(await fs.readFile(staged,'utf8'),'partial bytes');

  const id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',file={id:'1',path:'01.mkv',size:13};
  const partial=path.join(root,'.bgm-115-'+id+'-'+createHash('sha1').update(file.id).digest('hex').slice(0,10)+'.part');
  await fs.writeFile(partial,'partial bytes');
  store.set('resources.drive115Downloads',[{hash:id,torrentHash,root,stage:'paused',selected:['1'],available:[file],
    cloudPath:{parts:['Show'],single:false}}]);
  const reverse=new Drive115Downloads(store,{},safeStorage,undefined,{loadWebSeed:async()=>({multi:false,files:[{path:'01.mkv',size:13}]}),openList:{},aria2:{}});
  const converted=await reverse.prepareSwitchToQbit(id);
  await fs.unlink(partial);
  assert.equal(converted.root,root);
  assert.equal(await fs.readFile(path.join(root,'01.mkv'),'utf8'),'partial bytes');
});

test('switching a cloud task without a 115 listing preserves its original file selection', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-switch-selection-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const store=memory();
  store.set('resources.drive115Downloads',[{hash:id,torrentHash,root,stage:'cloud',wanted:[
    {path:'Show/02.mkv',size:20}
  ]}]);
  const encodedTorrent=Buffer.from('torrent fixture').toString('base64');
  const monitor=new Drive115Downloads(store,{},safeStorage,undefined,{loadTorrentData:async()=>encodedTorrent,loadWebSeed:async()=>({multi:true,files:[
    {path:'Show/01.mkv',size:10},{path:'Show/02.mkv',size:20},{path:'Show/03.mkv',size:30}
  ]}),openList:{},aria2:{}});
  const converted=await monitor.prepareSwitchToQbit(id);
  assert.deepEqual(converted.wanted,[{path:'Show/02.mkv',size:20}]);
  assert.equal(converted.torrentData,encodedTorrent);
});

test('a usable 115 listing cannot expand the saved selection or trigger a cloud mapping request', async t => {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-switch-saved-selection-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const id='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const available=[
    {id:'1',path:'01.mkv',localPath:'Show/01.mkv',size:10},
    {id:'2',path:'02.mkv',localPath:'Show/02.mkv',size:20},
    {id:'3',path:'03.mkv',localPath:'Show/03.mkv',size:30}
  ];
  const store=memory();
  store.set('resources.drive115Downloads',[{hash:id,torrentHash,root,stage:'paused',wanted:[
    {path:'Show/02.mkv',size:20}
  ],available}]);
  const monitor=new Drive115Downloads(store,{},safeStorage,undefined,{loadWebSeed:async()=>({multi:true,files:[
    {path:'Show/01.mkv',size:10},{path:'Show/02.mkv',size:20},{path:'Show/03.mkv',size:30}
  ]}),openList:{},aria2:{}});
  monitor.seedPlan=async()=>{throw Error('switch must not request a 115 cloud mapping');};
  const converted=await monitor.prepareSwitchToQbit(id);
  assert.deepEqual(converted.wanted,[{path:'Show/02.mkv',size:20}]);
});

test('cleaning a switched 115 source never deletes the remote offline task', async()=>{
  const id='dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const store=memory();
  store.set('resources.drive115Downloads',[{hash:id,torrentHash,remoteHash:torrentHash,stage:'cloud'}]);
  const monitor=new Drive115Downloads(store,{},safeStorage);
  monitor.client115.deleteTask=async()=>{throw Error('remote offline deletion must not be called');};
  await monitor.deleteSwitchedSource(id);
  assert.equal(monitor.rows.length,0);
});

test('legacy 770004 failures resume automatically after restart', () => {
  const store = memory();
  store.set('resources.drive115Downloads',[{hash:'task',torrentHash,remoteHash:torrentHash,stage:'cloud-error',
    resumeStage:'cloud',error:'115 请求失败（770004）'}]);
  const monitor = new Drive115Downloads(store,{},safeStorage);
  assert.equal(monitor.rows[0].stage,'cloud');
  assert.ok(monitor.rows[0].retryAt>Date.now());
  assert.equal(store.get('resources.drive115Downloads')[0].stage,'cloud');
});

test('an uncertain cloud submission is reconciled by hash after restart without submitting twice', async () => {
  const store = memory();
  store.set('resources.drive115Downloads',[{hash:'task',torrentHash,remoteHash:torrentHash,magnet:'magnet:?xt=urn:btih:'+torrentHash,
    stage:'cloud-submit',requestedAt:Date.now()}]);
  const first = new Drive115Downloads(store,{},safeStorage);
  first.client115.findTasks = async () => new Map();
  first.client115.submit = async () => { throw Error('response lost'); };
  await first.poll();
  assert.equal(first.rows[0].resumeStage,'cloud-confirm');
  const second = new Drive115Downloads(store,{},safeStorage);
  second.client115.findTasks = async () => new Map([[torrentHash,{status:2,name:'Example'}]]);
  second.client115.files = async () => [{id:'1',path:'01.mkv',size:10}];
  second.client115.submit = async () => assert.fail('submitted twice');
  second.command('task','resume-cloud');
  while (second.busy) await new Promise(resolve=>setImmediate(resolve));
  assert.equal(second.rows[0].stage,'choose-files');
});

test('partial file survives a restart, resumes from the saved offset and only selected files reach review', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-test-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  setDirectories(store,{directories:[{name:'QA',path:root}],defaultPath:root});
  const data = Buffer.from('0123456789');
  const file = {id:'1',path:'release/01.mkv',size:data.length,sha1:createHash('sha1').update(data).digest('hex')};
  store.set('resources.drive115Downloads',[{hash:'task',torrentHash,remoteHash:torrentHash,root,stage:'choose-files',
    available:[file,{id:'2',path:'release/image.png',size:4}]}]);
  let requestCount = 0;
  const fetch = async (_, options) => {
    requestCount++;
    if (requestCount === 1) {
      assert.equal(options.headers.Range,undefined);
      return new Response(data.subarray(0,4));
    }
    assert.equal(options.headers.Range,'bytes=0-');
    if (requestCount <= 3) throw Error('network unavailable');
    const body = new ReadableStream({start(controller) {
      controller.enqueue(data.subarray(0,2));
      controller.enqueue(data.subarray(2));
      controller.close();
    }});
    return new Response(body,{status:206,headers:{'content-range':'bytes 0-9/10'}});
  };
  const organizer = {
    async action(action, body) {
      assert.equal(action,'recognize-torrent');
      assert.equal(body.torrent,torrentHash);
      assert.match(body.download_scope,/^[0-9a-f]{64}$/);
      assert.deepEqual(body.files,[path.join(root,'release','01.mkv')]);
      return {job_id:'review'};
    }
  };
  const first = new Drive115Downloads(store,organizer,safeStorage,fetch);
  first.client115.downloadURL = async () => 'https://test.invalid/video';
  await first.select('task',['1'],root,false);
  await Promise.all([...first.transfers.values()].map(transfer=>transfer.done));
  assert.equal(first.rows[0].stage,'retry-wait');
  assert.ok(first.rows[0].retryAt > Date.now());
  assert.match((await fs.readdir(path.join(root,'release')))[0],/\.part$/);

  const second = new Drive115Downloads(store,organizer,safeStorage,fetch);
  second.client115.downloadURL = async () => 'https://test.invalid/video';
  await second.poll();
  assert.equal(requestCount,3);
  second.rows[0].retryAt=Date.now()-1;
  await second.poll();
  await Promise.all([...second.transfers.values()].map(transfer=>transfer.done));
  await second.poll();
  assert.equal(second.rows[0].job,'review');
  assert.deepEqual(await fs.readdir(path.join(root,'release')),['01.mkv']);
  assert.deepEqual(await fs.readFile(path.join(root,'release','01.mkv')),data);
});

test('115 folder downloads preserve the release directory and its nested paths', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-layout-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  const release = '[philosophy-raws][Samurai Champloo]';
  const files = new Map([
    ['0',[{fid:'1',fn:release,fc:'0'}, {fid:'5',fn:'Single.mkv',fc:'1',pc:'single',fs:1}]],
    ['1',[{fid:'2',fn:'01.mkv',fc:'1',pc:'episode',fs:1}, {fid:'3',fn:'Bonus',fc:'0'}]],
    ['3',[{fid:'4',fn:'NCOP.mkv',fc:'1',pc:'bonus',fs:1}]]
  ]);
  const requested = [];
  const organizer = {async action(action, body) {
    assert.equal(action,'recognize-torrent');
    requested.push(...body.files);
    return {job_id:'review'};
  }};
  store.set('resources.drive115Downloads',[{hash:'task',torrentHash,remoteHash:torrentHash,root,stage:'cloud',
    wanted:[{path:release+'/01.mkv',size:1},{path:release+'/Bonus/NCOP.mkv',size:1}]}]);
  const monitor = new Drive115Downloads(store,organizer,safeStorage,async () => new Response('x'));
  monitor.client115.api = async (route, {query}) => {
    assert.equal(route,'ufile/files');
    return {data:files.get(String(query.cid))};
  };
  const single = await monitor.client115.files({file_id:'5',wp_path_id:'0'});
  assert.equal(single[0].localPath ?? single[0].path,'Single.mkv');
  monitor.client115.findTasks = async () => new Map([[torrentHash,{status:2,file_id:'1',wp_path_id:'0',name:release}]]);
  monitor.client115.downloadURL = async () => 'https://test.invalid/video';
  await monitor.poll();
  await Promise.all([...monitor.transfers.values()].map(transfer=>transfer.done));
  await monitor.poll();
  assert.deepEqual(await fs.readdir(root),[release]);
  assert.deepEqual(requested.sort(),[path.join(root,release,'01.mkv'),path.join(root,release,'Bonus','NCOP.mkv')]);
});

test('a mismatched resume boundary is rejected and the suspect partial is retained', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-integrity-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  const file = {id:'1',path:'01.mkv',size:10};
  const name = '.bgm-115-task-' + createHash('sha1').update(file.id).digest('hex').slice(0,10) + '.part';
  const partial = path.join(root,name);
  await fs.writeFile(partial,'0123');
  store.set('resources.drive115Downloads',[{hash:'task',root,stage:'local-queued',selected:[file.id],available:[file]}]);
  const monitor = new Drive115Downloads(store,{},safeStorage,async () =>
    new Response('xxxx456789',{status:206,headers:{'content-range':'bytes 0-9/10'}}));
  monitor.client115.downloadURL = async () => 'https://test.invalid/video';
  await monitor.poll();
  await Promise.all([...monitor.transfers.values()].map(transfer=>transfer.done));
  assert.equal(monitor.rows[0].stage,'retry-wait');
  assert.equal(monitor.rows[0].integrityFailure.kind,'overlap');
  assert.equal(await fs.readFile(partial+'.failed','utf8'),'0123');
  assert.deepEqual(await fs.readdir(root),[name+'.failed']);
});

test('checksum failure redownloads only the affected file, including after restart', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-checksum-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  const bytes = Buffer.from('good');
  const sha1 = createHash('sha1').update(bytes).digest('hex');
  const files = ['1.mkv','2.mkv'].map(name=>({id:name,path:name,size:bytes.length,sha1}));
  store.set('resources.drive115Downloads',[{hash:'checksum',root,stage:'local-queued',
    cloudPath:{parts:['release'],single:false},available:files,selected:files.map(file=>file.id)}]);
  const jobs = new Map();
  const submitted = [];
  let corrupt = true;
  const aria2 = {
    status:async gid=>jobs.get(gid) || null,
    statuses:async gids=>gids.map(gid=>jobs.get(gid) || null),
    async add(gid,url,partial) {
      const name = new URL(url).pathname.split('/').at(-1);
      submitted.push(name);
      await fs.writeFile(partial,name==='2.mkv' && corrupt ? 'bad!' : bytes);
      jobs.set(gid,{status:'complete',completedLength:String(bytes.length),files:[{path:partial}]});
    },
    async call(method,gid) {
      if (method==='getGlobalOption') return {'max-concurrent-downloads':'5'};
      if (method==='removeDownloadResult') jobs.delete(gid);
    }
  };
  const openList = {ensure:async()=>{},downloadURL:async parts=>'http://127.0.0.1/'+parts.join('/')};
  const make = ()=>new Drive115Downloads(store,{},safeStorage,undefined,{openList,aria2});
  const run = async monitor => {
    await monitor.poll();
    await Promise.all([...monitor.transfers.values()].map(transfer=>transfer.done));
    return monitor.rows[0];
  };
  const failed = await run(make());
  assert.equal(failed.stage,'retry-wait');
  assert.equal(await fs.readFile(failed.integrityFailure.retained,'utf8'),'bad!');
  const resumed = make();
  resumed.rows[0].retryAt = Date.now()-1;
  assert.equal((await run(resumed)).stage,'retry-wait');
  assert.equal(resumed.rows[0].integrityRetries['2.mkv'],2);
  resumed.rows[0].retryAt = Date.now()-1;
  assert.equal((await run(resumed)).stage,'local-error');
  assert.match(resumed.rows[0].error,/已自动重试 2 次/);
  assert.deepEqual(submitted,['1.mkv','2.mkv','2.mkv','2.mkv']);

  corrupt = false;
  await resumed.command('checksum','retry-download');
  await Promise.all([...resumed.transfers.values()].map(transfer=>transfer.done));
  assert.equal(resumed.rows[0].stage,'recognizing');
  assert.deepEqual(await fs.readdir(root),['1.mkv','2.mkv']);
  assert.deepEqual(await fs.readFile(path.join(root,'2.mkv')),bytes);
  assert.deepEqual(submitted,['1.mkv','2.mkv','2.mkv','2.mkv','2.mkv']);
});

test('files are verified while other downloads run and results from a closed monitor are picked up', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-aria-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  const samples = [Buffer.from('first'),Buffer.from('second')];
  const files = samples.map((bytes,index)=>({id:String(index),path:index+'.mkv',size:bytes.length,
    sha1:createHash('sha1').update(bytes).digest('hex')}));
  store.set('resources.drive115Downloads',[{hash:'aria-task',root,torrentHash,stage:'local-error',
    error:'AbortSignal.any is not a function',
    cloudPath:{parts:['云下载','合集'],single:false},available:files,selected:files.map(file=>file.id)}]);
  const jobs = new Map();
  const commands = [];
  let releaseSecondLink;
  const secondLink = new Promise(resolve=>{ releaseSecondLink = resolve; });
  let unavailable = true;
  const aria2 = {
    status:async gid=>jobs.get(gid) || null,
    async statuses(gids) {
      if (unavailable) throw Error('status request timed out');
      return gids.map(gid=>jobs.get(gid) || null);
    },
    async add(gid,url,partial) {
      commands.push('add');
      const file = files.find(file=>new URL(url).pathname.endsWith('/'+file.path));
      assert.ok(file);
      jobs.set(gid,{status:'active',partial,file,files:[{path:partial}],completedLength:'0'});
    },
    async call(command) {
      commands.push(command);
      if (command==='getGlobalOption') return {'max-concurrent-downloads':'5'};
    }
  };
  const openList = {ensure:async()=>{},async downloadURL(parts,file) {
    if (file.id==='1') {
      assert.equal([...jobs.values()][0]?.status,'active');
      await secondLink;
    }
    return 'http://127.0.0.1:5244/d/115/'+parts.map(encodeURIComponent).join('/');
  }};
  const make = ()=>new Drive115Downloads(store,{},safeStorage,undefined,{openList,aria2});
  const first = make();
  t.after(()=>{releaseSecondLink();first.stop();});
  await first.poll();
  const waitFor = async condition => {
    const deadline = Date.now() + 3000;
    while (!condition()) {
      assert.ok(Date.now() < deadline,'download status did not update');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  };
  await waitFor(()=>first.snapshot().rows[0].ariaStatusUnavailable);
  assert.equal(first.snapshot().rows[0].stage,'downloading');
  const verifying = [...jobs.values()][0];
  verifying.completedLength = '5';
  verifying.verifiedLength = '2';
  unavailable = false;
  await waitFor(()=>first.snapshot().rows[0].state==='checkingDL');
  assert.equal(first.snapshot().rows[0].verificationProgress,2/16);
  assert.equal(first.snapshot().rows[0].progress,5/11);
  verifying.verifiedLength = '3';
  await waitFor(()=>first.snapshot().rows[0].verificationEta>0);
  assert.equal(first.snapshot().rows[0].verificationProgress,3/16);
  assert.equal(jobs.size,1);
  releaseSecondLink();
  while (first.transfers.size && !commands.includes('saveSession'))
    await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(commands,['getGlobalOption','add','add','saveSession']);
  assert.equal(first.snapshot().rows[0].speed,0);
  await fs.writeFile(verifying.partial,samples[0]);
  verifying.status = 'complete';
  delete verifying.verifiedLength;
  await waitFor(()=>first.rows[0].finished?.['0']);
  const remaining = [...jobs.values()][1];
  assert.equal(remaining.status,'active');
  assert.equal(first.rows[0].stage,'downloading');
  first.stop();
  await Promise.all([...first.transfers.values()].map(transfer=>transfer.done));
  assert.equal(remaining.status,'active');
  await fs.writeFile(remaining.partial,samples[1]);
  remaining.status = 'complete';
  remaining.completedLength = String(remaining.file.size);
  assert.deepEqual((await fs.readdir(root)).sort(),[path.basename(remaining.partial),'0.mkv'].sort());
  const resumed = make();
  const row = resumed.rows[0];
  await resumed.download(row,new AbortController().signal);
  assert.equal(row.stage,'recognizing');
  assert.deepEqual(row.files.map(file=>path.basename(file)),['0.mkv','1.mkv']);
  assert.deepEqual(commands,['getGlobalOption','add','add','saveSession']);
});

test('a confirmed directory joins the global Aria2 queue while another is downloading', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),'bgm-115-directories-'));
  t.after(()=>fs.rm(root,{force:true,recursive:true}));
  const store = memory();
  const files = Array.from({length:4},(_,index)=>({id:String(index),path:`${index}.mkv`,size:100}));
  store.set('resources.drive115Downloads',['B','A'].map(hash=>({hash,root,stage:'choose-files',
    cloudPath:{parts:[hash],single:false},available:files})));
  const listed = [];
  const openList = new OpenList115(store,safeStorage,{});
  openList.ensure = async () => {};
  openList.admin = async (route,{path:directory,page}) => {
    assert.equal(route,'/api/fs/list');
    assert.equal(page,1);
    listed.push(directory);
    return {total:files.length,content:files.map(file=>({name:file.path,size:file.size,sign:'folder-sign'}))};
  };
  const jobs = new Map();
  let limit = 9;
  const saved = [];
  const aria2 = {
    statuses:async gids=>gids.map(gid=>jobs.get(gid) || null),
    async add(gid,url) {
      assert.equal(new URL(url).searchParams.get('sign'),'folder-sign');
      const active = [...jobs.values()].filter(job=>job.status==='active').length < limit;
      jobs.set(gid,{status:active?'active':'waiting',completedLength:active?50:0,downloadSpeed:active?10:0});
    },
    async call(method,options) {
      if (method==='getGlobalOption') return {'max-concurrent-downloads':String(limit)};
      if (method==='changeGlobalOption') limit = Number(options['max-concurrent-downloads']);
      if (method==='saveSession') saved.push(jobs.size);
    }
  };
  const monitor = new Drive115Downloads(store,{},safeStorage,undefined,{openList,aria2});
  t.after(async()=>{
    monitor.stop();
    await Promise.all([...monitor.transfers.values()].map(transfer=>transfer.done));
  });
  const waitFor = async condition => {
    const deadline = Date.now() + 2500;
    while (!condition()) {
      assert.ok(Date.now()<deadline,'download state did not update');
      await new Promise(resolve=>setTimeout(resolve,10));
    }
  };
  await monitor.select('A',files.map(file=>file.id),root,false);
  await waitFor(()=>saved.includes(4));
  await monitor.select('B',files.map(file=>file.id),root,false);
  await waitFor(()=>saved.includes(8) && monitor.snapshot().rows.find(row=>row.hash==='B').speed===10);
  assert.deepEqual(listed,['/115/A','/115/B']);
  assert.equal(limit,5);
  assert.equal([...jobs.values()].filter(job=>job.status==='active').length,5);
  const rows = new Map(monitor.snapshot().rows.map(row=>[row.hash,row]));
  assert.equal(rows.get('A').progress,0.5);
  assert.equal(rows.get('A').speed,40);
  assert.equal(rows.get('B').progress,0.125);
});
