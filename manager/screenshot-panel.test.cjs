'use strict';

const test=require('node:test'),assert=require('node:assert/strict');
const {episodeGroups,groupLabel,positionLabel,PAGE_SIZE}=require('../js/screenshot-panel.cjs');

test('screenshots are grouped by local EP order with unclassified captures last',()=>{
  const work={EPDetails:{EP1:{EpisodeID:'101'},EP2:{EpisodeID:'102'}}};
  const rows=[{episodeIds:['102']},{episodeIds:[],sourceBasename:'Show EP03.mkv'},{episodeIds:['101']},{episodeIds:[]}];
  const groups=episodeGroups(work,rows);
  assert.deepEqual(groups.map(group=>groupLabel(group.numbers)),['EP01','EP02','EP03','未分类']);
  assert.deepEqual(groups.map(group=>group.rows.length),[1,1,1,1]);
});

test('collection screenshots keep their episode range together',()=>{
  const work={EPDetails:{EP1:{EpisodeID:'101'},EP2:{EpisodeID:'102'}}};
  const [group]=episodeGroups(work,[{episodeIds:['102','101']}]);
  assert.equal(groupLabel(group.numbers),'EP01 · EP02');
  assert.equal(PAGE_SIZE,25);
});

test('screenshots without local video slots use their confirmed episode number',()=>{
  const rows=[
    {episodeIds:['1623757'],episodeNumber:1,sourceBasename:'Show S01E14.mkv'},
    {episodeNumber:'2',sourceBasename:'[Group] Show - 15.mkv'},
    {episodeNumber:null,sourceBasename:'[Group] Show.mkv'}
  ];
  assert.deepEqual(episodeGroups({EPDetails:{}},rows).map(group=>groupLabel(group.numbers)),['EP01','EP02','未分类']);
});

test('confirmed zero and special episode numbers keep their own labels',()=>{
  const rows=[{episodeNumber:0,episodeIds:['10']},{episodeNumber:1},{episodeNumber:1,episodeType:1}];
  const groups=episodeGroups({EPDetails:{EP1:{EpisodeID:'10'}}},rows);
  assert.deepEqual(groups.map(({numbers,type})=>groupLabel(numbers,type)),['EP00','EP01','SP01']);
});

test('group order can be flattened before pagination',()=>{
  const work={EPDetails:{EP1:{EpisodeID:'101'},EP2:{EpisodeID:'102'}}};
  const rows=[{name:'late',episodeIds:['102']},{name:'early',episodeIds:['101']},{name:'unknown',episodeIds:[]}];
  assert.deepEqual(episodeGroups(work,rows).flatMap(group=>group.rows).map(row=>row.name),['early','late','unknown']);
});

test('screenshots within an episode are ordered by playback position',()=>{
  const work={EPDetails:{EP1:{EpisodeID:'101'}}};
  const rows=[{name:'end',episodeIds:['101'],positionMs:90000},{name:'start',episodeIds:['101'],positionMs:12000}];
  assert.deepEqual(episodeGroups(work,rows)[0].rows.map(row=>row.name),['start','end']);
});

test('known positions use the same format and unknown positions are distinct from zero',()=>{
  const unknown={episodeNumber:1,positionMs:null,parser:'legacy-trace'};
  const estimated={episodeNumber:1,positionMs:997872,parser:'legacy-trace'};
  const zero={episodeNumber:1,positionMs:0};
  assert.deepEqual(episodeGroups({},[unknown,estimated,zero])[0].rows.map(positionLabel),['00:00','16:37','时间未知']);
});
