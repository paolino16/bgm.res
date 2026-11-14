'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const integration=require('../js/ani-rss-integration.cjs');

test('ANI-RSS response is flattened and joined by Bangumi subject',()=>{
  const one={id:'a',title:'Show',bgmUrl:'https://bgm.tv/subject/42',enable:true};
  const two={id:'b',title:'Show',bgmUrl:'https://bgm.tv/subject/42',enable:false};
  assert.deepEqual(integration.flattenSubscriptions({data:{weekList:[{items:[one,two]}],total:2}}),[one,two]);
  assert.deepEqual(integration.snapshotOf({data:{weekList:[{items:[one,two]}],total:2}}),{subscriptions:[one,two],total:2,complete:true});
  assert.equal(integration.subjectId(one),'42');
});

test('an explicit episode in the ANI filename overrides a bad playlist chapter',()=>{
  assert.equal(integration.episodeFromFilename('擅长逃跑的殿下 第二季 EP01 [LoliHouse].mkv',13),1);
  assert.equal(integration.episodeFromFilename('[Group] Show S02E03.mkv',15),3);
  assert.equal(integration.episodeFromFilename('[Group] Show.mkv',4),4);
});

test('detached ANI works recover episode IDs from their existing filenames',()=>{
  const work={WorkSaveNo:'WorkSaveNo1',bgmID:'42',Name:'擅长逃跑的殿下 第二季',AniRssBinding:{files:[{
    path:'D:\\Library\\擅长逃跑的殿下 第二季 EP01 [LoliHouse].mkv',source:'D:\\ANI\\raw.mkv',taskId:'ani-rss-old',number:'13',episodeId:null}]},
    RenameBinding:{files:[{path:'D:\\Library\\擅长逃跑的殿下 第二季 EP01 [LoliHouse].mkv',source:'D:\\ANI\\raw.mkv',taskId:'ani-rss-old',number:'13',episodeId:null,aniRss:true}]},EPDetails:{},SPDetails:{}};
  const repaired=integration.repairEpisodes(work,[{id:101,type:0,ep:1,sort:13}]);
  assert.equal(repaired.RenameBinding.files[0].number,'13');assert.equal(repaired.RenameBinding.files[0].episodeId,'101');
  assert.equal(repaired.EPDetails.EP1.EpisodeID,'101');assert.equal(repaired.EPDetails.EP1.EpisodeNumber,'13');
});

test('sync creates formal works, merges existing subjects, and ends missing subscriptions',async()=>{
  const data={WorkSaveNo1:{WorkSaveNo:'WorkSaveNo1',Name:'Existing',bgmID:'42',ExistCondition:'Exist',EPDetails:{},SPDetails:{}}},writes=[];
  const save=async(key,value)=>writes.push([key,value]);
  let result=await integration.syncLibrary({data,save,now:'2026-01-01',subscriptions:[
    {id:'one',title:'Existing from ANI',bgmUrl:'https://bgm.tv/subject/42',enable:true,subgroup:'A',lastDownloadTime:1767225600000},
    {id:'two',title:'New Show',bgmUrl:'https://bgm.tv/subject/77',enable:true,releaseDate:'2026-04-01',cover:'https://example/cover.jpg'},
  ]});
  assert.deepEqual(result.changed,['WorkSaveNo1','WorkSaveNo2']);
  assert.equal(data.WorkSaveNo1.Name,'Existing');
  assert.equal(data.WorkSaveNo1.TrackingStatus,'active');
  assert.equal(data.WorkSaveNo1.AniRssBinding.subscriptions[0].lastDownloadTime,1767225600000);
  assert.equal(data.WorkSaveNo2.SourceType,'ani-rss');
  assert.equal(data.WorkSaveNo2.Year,'2026');
  result=await integration.syncLibrary({data,save,now:'2026-02-01',subscriptions:[]});
  assert.equal(data.WorkSaveNo1.TrackingStatus,'ended');
  assert.equal(data.WorkSaveNo1.AniRssBinding.deleted,true);
  assert.equal(data.WorkSaveNo2.TrackingStatus,'ended');
});

test('manual ending survives ANI-RSS reactivation while automatic records follow enable state',async()=>{
  const data={
    WorkSaveNo1:{WorkSaveNo:'WorkSaveNo1',Name:'Manual',bgmID:'1',TrackingStatus:'ended',TrackingStatusSource:'manual',AniRssBinding:{}},
    WorkSaveNo2:{WorkSaveNo:'WorkSaveNo2',Name:'Auto',bgmID:'2',TrackingStatus:'active',TrackingStatusSource:'ani-rss',AniRssBinding:{}},
  };
  const rows=[{id:'1',title:'Manual',bgmUrl:'https://bgm.tv/subject/1',enable:true},{id:'2',title:'Auto',bgmUrl:'https://bgm.tv/subject/2',enable:false}];
  await integration.syncLibrary({data,subscriptions:rows,save:async()=>{},now:'now'});
  assert.equal(data.WorkSaveNo1.TrackingStatus,'ended');assert.equal(data.WorkSaveNo1.TrackingStatusSource,'manual');
  assert.equal(data.WorkSaveNo2.TrackingStatus,'ended');assert.equal(data.WorkSaveNo2.TrackingStatusSource,'ani-rss');
});

test('ended tracking freezes ANI media and promoted works cannot reactivate',async()=>{
  const previousFile={path:'D:\\Library\\Show EP01.mkv',source:'D:\\ANI\\old.mkv',managed:true};
  const data={WorkSaveNo1:{WorkSaveNo:'WorkSaveNo1',Name:'Show',bgmID:'1',TrackingStatus:'ended',TrackingStatusSource:'manual',
    AniRssBinding:{active:true,files:[previousFile]},RenameBinding:{files:[]},EPDetails:{},SPDetails:{}}};
  let statusUpdates=0;
  await integration.syncLibrary({data,subscriptions:[{id:'sub',title:'Show',bgmUrl:'https://bgm.tv/subject/1',enable:true}],save:async()=>{},
    mediaBySubject:new Map([['1',[{filename:'D:\\ANI\\new.mkv',episode:1,subscriptionId:'sub'}]]]),
    mediaOrganizer:async({rows})=>{assert.equal(rows,undefined);statusUpdates++;return undefined;}});
  assert.equal(statusUpdates,1);assert.equal(data.WorkSaveNo1.AniRssBinding.files[0].source,previousFile.source);
  data.WorkSaveNo1.AniRssPromoted=true;data.WorkSaveNo1.TrackingStatusSource='ani-rss';
  await integration.syncLibrary({data,subscriptions:[{id:'sub',title:'Show',bgmUrl:'https://bgm.tv/subject/1',enable:true}],save:async()=>{}});
  assert.equal(data.WorkSaveNo1.TrackingStatus,'ended');assert.equal(data.WorkSaveNo1.TrackingStatusSource,'promoted');
});

test('ANI disable automatically promotes the frozen current version once',async()=>{
  const file={path:'D:\\Library\\Show EP01.mkv',source:'D:\\ANI\\old.mkv',episodeId:'101',number:'1',managed:true};
  const data={WorkSaveNo1:{WorkSaveNo:'WorkSaveNo1',Name:'Show',bgmID:'1',TrackingStatus:'active',TrackingStatusSource:'ani-rss',
    AniRssBinding:{active:true,files:[file]},RenameBinding:{files:[]},EPDetails:{},SPDetails:{}}};
  let promotions=0,writes=0;
  await integration.syncLibrary({data,subscriptions:[{id:'sub',title:'Show',bgmUrl:'https://bgm.tv/subject/1',enable:false}],
    save:async()=>{writes++;},mediaOrganizer:async({rows})=>{assert.equal(rows,undefined);},mediaPromoter:async({work,commit})=>{
      promotions++;assert.equal(work.AniRssBinding.files[0].source,file.source);
      const promoted={...work,AniRssPromoted:true,TrackingStatus:'ended',TrackingStatusSource:'promoted'};await commit(promoted);
      return {work:promoted};
    }});
  assert.equal(promotions,1);assert.equal(writes,1);assert.equal(data.WorkSaveNo1.AniRssPromoted,true);
});

test('failed automatic promotion leaves the work tracking its current ANI version',async()=>{
  const data={WorkSaveNo1:{WorkSaveNo:'WorkSaveNo1',Name:'Show',bgmID:'1',TrackingStatus:'active',TrackingStatusSource:'ani-rss',
    AniRssBinding:{active:true,files:[{path:'target',source:'source'}]},RenameBinding:{files:[]},EPDetails:{},SPDetails:{}}};
  let writes=0,statusUpdates=0;
  await assert.rejects(integration.syncLibrary({data,subscriptions:[{id:'sub',title:'Show',bgmUrl:'https://bgm.tv/subject/1',enable:false}],
    save:async()=>{writes++;},mediaOrganizer:async()=>{statusUpdates++;},mediaPromoter:async()=>{throw Error('promotion failed');}}),/promotion failed/);
  assert.equal(writes,0);assert.equal(statusUpdates,0);assert.equal(data.WorkSaveNo1.TrackingStatus,'active');
});

test('playlist media becomes native episode files and disappears when ANI-RSS removes it',async()=>{
  const data={},save=async()=>{},subscription={id:'sub',title:'Show',url:'rss://show',bgmUrl:'https://bgm.tv/subject/42',enable:true,subgroup:'Group'};
  const media=new Map([['42',[{filename:'D:\\Anime\\Show S01E01.mkv',episode:1,subscriptionId:'sub',subgroup:'Group'}]]]),episodes=new Map([['42',[{id:101,type:0,sort:1}]]]);
  await integration.syncLibrary({data,subscriptions:[subscription],mediaBySubject:media,episodesBySubject:episodes,save,now:'one'});
  assert.equal(data.WorkSaveNo1.EPDetails.EP1.EpisodeID,'101');
  assert.equal(data.WorkSaveNo1.EPDetails.EP1.AbsolutePath,'D:\\Anime\\Show S01E01.mkv');
  assert.equal(data.WorkSaveNo1.RenameBinding.files[0].aniRss,true);
  await integration.syncLibrary({data,subscriptions:[subscription],mediaBySubject:new Map([['42',[]]]),episodesBySubject:episodes,save,now:'two'});
  assert.deepEqual(data.WorkSaveNo1.EPDetails,{});assert.deepEqual(data.WorkSaveNo1.AniRssBinding.files,[]);
});

test('an incomplete successful list updates returned works without treating omissions as deletion',async()=>{
  const data={WorkSaveNo1:{WorkSaveNo:'WorkSaveNo1',Name:'One',bgmID:'1',TrackingStatus:'active',TrackingStatusSource:'ani-rss',AniRssBinding:{active:true}}};
  await integration.syncLibrary({data,subscriptions:[],complete:false,save:async()=>{},now:'now'});
  assert.equal(data.WorkSaveNo1.TrackingStatus,'active');assert.equal(data.WorkSaveNo1.AniRssBinding.deleted,undefined);
});

test('failed list request never mutates library state',async()=>{
  const store={value:{url:'http://127.0.0.1:7789/',enabled:true},get(){return this.value;},set(_key,value){this.value=value;}},data={};
  const service=integration.createService({store,data,save:async()=>{},fetchImpl:async()=>({ok:true,json:async()=>({code:403,message:'登录已失效'})})});
  await assert.rejects(service.sync(),/登录已失效/);assert.deepEqual(data,{});assert.equal(store.value.lastError,'登录已失效');
});

test('settings expose no API key and send the decrypted key only in the request header',async()=>{
  const store={value:{},get(){return this.value;},set(_key,value){this.value=value;}},requests=[];
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:value=>Buffer.from('sealed:'+value),decryptString:value=>value.toString().slice(7)};
  const service=integration.createService({store,safeStorage,data:{},save:async()=>{},fetchImpl:async(url,options)=>{requests.push({url:String(url),options});return {ok:true,json:async()=>({code:200,data:{weekList:[],total:0}})};}});
  await service.saveSettings({url:'http://localhost:7789',enabled:true,apiKey:'private-key'});
  assert.deepEqual(service.settings(),{url:'http://localhost:7789/',enabled:true,hasApiKey:true,lastSyncAt:null,lastError:null});
  assert.doesNotMatch(JSON.stringify(service.settings()),/private-key/);
  await service.sync();assert.equal(requests[0].options.headers['api-key'],'private-key');
});
