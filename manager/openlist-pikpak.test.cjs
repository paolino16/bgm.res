'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {once} = require('node:events');
const {Drive115Downloads} = require('../js/drive115-downloads.cjs');
const {seedServer} = require('../js/drive115-webseed.cjs');

function fixture() {
  const data = new Map();
  const store = {get:(key, fallback) => data.has(key) ? structuredClone(data.get(key)) : fallback,
    set:(key, value) => data.set(key,structuredClone(value))};
  const calls = [];
  const remote = [];
  const openList = {
    storage:async mount => ({id:4, mount_path:mount,driver:'PikPak',status:'work',web_proxy:true,
      addition:'{"disable_media_link":true}'}),
    request:async () => ['SimpleHttp','PikPak'],
    async admin(route, body) {
      calls.push({route,body});
      if (route.endsWith('/undone')) return [];
      if (route.endsWith('/done')) return remote;
      if (route.endsWith('/add_offline_download')) {
        remote.push({id:'server-id',name:'download '+body.urls[0]+' to ('+body.path+')',state:2,progress:100});
        throw Object.assign(Error('connection lost'),{code:0});
      }
      if (route === '/api/fs/list') {
        return body.path.endsWith('/Release')
          ? {total:2,content:[{name:'01.mkv',size:8,is_dir:false},{name:'02.mkv',size:10,is_dir:false}]}
          : {total:1,content:[{name:'Release',is_dir:true}]};
      }
      if (route.includes('/retry?tid=server-id')) { remote[0].state = 1; return; }
      throw Error(route);
    }
  };
  const make = () => new Drive115Downloads(store,{},undefined,undefined,{openList,aria2:{}});
  const row = {hash:'8a6b5e70-f0b7-4ffc-9de1-421dd0bb2a2d',openListStorageId:4,provider:'pikpak',
    stage:'cloud-submit',magnet:'magnet:?xt=urn:btih:'+'a'.repeat(40)};
  return {make,row,openList,calls,remote};
}

test('PikPak uses a dedicated result directory and reconciles a lost receipt after restart', async () => {
  const {make,row,calls} = fixture();
  let monitor = make();
  monitor.rows = [row];
  await monitor.cloudPikPak(monitor.rows);
  assert.equal(row.stage,'cloud-confirm');
  assert.deepEqual(calls[0].body,{urls:[row.magnet],path:'/pikpak/bgm-res-'+row.hash,tool:'PikPak',delete_policy:'delete_never'});

  monitor = make();
  const [restored] = monitor.rows;
  await monitor.cloudPikPak(monitor.rows);
  assert.equal(calls.filter(call => call.route.endsWith('/add_offline_download')).length,1);
  assert.equal(restored.openListTaskId,'server-id');
  assert.equal(restored.stage,'choose-files');
  assert.deepEqual(restored.available.map(file => file.path),['Release/01.mkv','Release/02.mkv']);
  monitor.loadWebSeed = async () => ({multi:true,files:restored.available.map(({path,size}) => ({path,size}))});
  const plan = await monitor.seedPlan(restored,[restored.available[0]]);
  assert.equal(plan.sources.size,2);
  assert.deepEqual(plan.sources.get('Release/02.mkv').cloud,['bgm-res-'+row.hash,'Release','02.mkv']);
});

test('a failed PikPak task surfaces the server error and only retries on command', async () => {
  const {make,row,calls,remote} = fixture();
  const monitor = make();
  monitor.poll = async () => {};
  row.stage = 'cloud';
  row.openListTaskId = 'server-id';
  monitor.rows = [row];
  remote.push({id:'server-id',state:7,error:'Cloud download quota exceeded'});
  await monitor.cloudPikPak(monitor.rows);
  assert.equal(row.stage,'cloud-error');
  assert.equal(row.error,'Cloud download quota exceeded');
  assert.equal(calls.some(call => call.route.includes('/retry')),false);
  await monitor.command(row.hash,'resume-cloud');
  assert.equal(row.stage,'cloud');
  assert.equal(calls.at(-1).route,'/api/task/offline_download/retry?tid=server-id');
});

test('PikPak requires an original-file proxy and stops if the saved mount is replaced', async () => {
  const {make,openList} = fixture();
  const monitor = make();
  assert.equal((await monitor.pikpakPreferences()).configured,true);
  await assert.rejects(monitor.pikpak.ensure(3),/挂载已更换/);
  const storage = await openList.storage('/pikpak');
  openList.storage = async () => ({...storage,addition:'{"disable_media_link":false}'});
  assert.equal((await monitor.pikpakPreferences()).configured,false);
});

test('PikPak 429 waits for Retry-After without changing the 115 cooldown', async () => {
  const {make,row,openList} = fixture();
  const monitor = make();
  row.stage = 'cloud';
  monitor.rows = [row];
  openList.admin = async () => { throw Object.assign(Error('rate limit'),{code:429,retryAfter:120000}); };
  const now = Date.now();
  await monitor.cloudPikPak(monitor.rows);
  assert.equal(row.stage,'cloud');
  assert.ok(row.retryAt >= now+120000);
  assert.equal(monitor.pikpakRetryAt,row.retryAt);
  assert.equal(monitor.currentApiRateLimit(),null);
});

test('PikPak WebSeed forwards a valid range and rejects a full-file reply to a range request', async t => {
  let ignoreRange = false;
  const file = {path:'01.mkv',size:8};
  const openList = {
    downloadURL:async () => 'https://example.invalid/raw',
    fetch:async (_,options) => {
      assert.equal(options.headers.Range,'bytes=2-4');
      return ignoreRange ? new Response('abcdefgh') :
        new Response('cde',{status:206,headers:{'content-range':'bytes 2-4/8','content-length':'3'}});
    }
  };
  const signal = new AbortController().signal;
  const {server,token,diagnostics} = seedServer(openList,new Map([[file.path,{file,cloud:[]}]]),signal,'PikPak');
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = 'http://127.0.0.1:'+server.address().port+token+file.path;
  const request = () => fetch(url,{headers:{Range:'bytes=2-4'}});
  const accepted = await request();
  assert.equal(accepted.status,206);
  assert.equal(await accepted.text(),'cde');
  ignoreRange = true;
  assert.equal((await request()).status,502);
  assert.equal(diagnostics.rangeUnsupported,true);
});
