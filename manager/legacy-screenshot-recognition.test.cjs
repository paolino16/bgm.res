'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
const {classify,parseNamedScreenshot,clusterAnonymous,compactMatch,compatibleSubject,subjectScore,plausibleMatch}=require('./legacy-screenshot-recognition.cjs');

test('legacy ShareX screenshots are separated from directly parsable names',()=>{
  assert.equal(classify('PotPlayerMini64_abC123.jpg'),'anonymous-player');
  assert.equal(classify('作品 EP01 [Group].mkv_snapshot_01.02.003.jpg'),'named-snapshot');
  assert.equal(classify('作品 EP01 [Group].mkv_000631.565.jpg'),'named-compact');
  assert.equal(classify('explorer.png'),'other');
});

test('named screenshots recover source, episode, timestamp and historical version label',()=>{
  assert.deepEqual(parseNamedScreenshot('作品 (2024) EP03 [字幕组].mkv_snapshot_01.02.003.jpg'),{sourceBasename:'作品 (2024) EP03 [字幕组].mkv',title:'作品',episodeNumber:3,positionMs:62003,videoVersionLabel:'字幕组'});
  assert.deepEqual(parseNamedScreenshot('作品 EP03 [BD].mkv_000631.565.jpg'),{sourceBasename:'作品 EP03 [BD].mkv',title:'作品',episodeNumber:3,positionMs:391565,videoVersionLabel:'BD'});
});

test('anonymous screenshots form stable time sessions and choose a detailed middle frame',()=>{
  const row=(minute,size,name)=>({kind:'anonymous-player',mtimeMs:minute*60000,capturedAt:new Date(minute*60000).toISOString(),path:path.resolve(name),size});
  const sessions=clusterAnonymous([row(0,100,'a.jpg'),row(2,500,'b.jpg'),row(8,200,'c.jpg'),row(45,300,'d.jpg')],30*60000);
  assert.equal(sessions.length,2);assert.equal(sessions[0].count,3);assert.equal(sessions[0].representative,path.resolve('b.jpg'));assert.equal(sessions[1].count,1);
});

test('trace result keeps exact episode, timestamp and AniList identity',()=>{
  assert.deepEqual(compactMatch({anilist:{id:42,title:{native:'作品',romaji:'Work'},synonyms:['Alias'],startDate:{year:2024},episodes:12,format:'TV'},episode:3,from:61.2,to:62.2,similarity:.98,video:'v',image:'i'}),{anilistId:'42',title:'作品',titles:['作品','Work','Alias'],startYear:2024,episodes:12,format:'TV',episode:3,from:61.2,to:62.2,similarity:.98,video:'v',image:'i'});
});

test('Bangumi mapping validation rejects split movie entries that cannot contain the episode',()=>{
  const match={title:'【推しの子】',titles:['【推しの子】'],startYear:2023,episode:8};
  assert.equal(compatibleSubject({name:'【推しの子】Mother and Children',date:'2023-03-17',eps:1},match),false);
  assert.equal(subjectScore({name:'【推しの子】',date:'2023-04-12',eps:11},match),135);
});

test('automatic acceptance rejects low similarity, impossible episode counts and future works',()=>{
  const session={firstCapturedAt:'2023-07-30T00:00:00.000Z'};
  assert.equal(plausibleMatch({similarity:.95,episode:4,episodes:12,startYear:2023},session),true);
  assert.equal(plausibleMatch({similarity:.75,episode:4,episodes:12,startYear:2023},session),false);
  assert.equal(plausibleMatch({similarity:.95,episode:43,episodes:23,startYear:2023},session),false);
  assert.equal(plausibleMatch({similarity:.95,episode:4,episodes:12,startYear:2024},session),false);
});
