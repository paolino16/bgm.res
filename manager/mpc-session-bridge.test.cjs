'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),path=require('node:path');
const {MpcSessionBridge,parseVariables,normalizeEndpoint,portOf}=require('../js/mpc-session-bridge.cjs');

test('parses official MPC-HC variables including encoded unicode paths',()=>{
  const state=parseVariables('<p id="file">作品.mkv</p><p id="filepatharg">D%3A%5CANIME%5C%E4%BD%9C%E5%93%81.mkv</p><p id="state">2</p><p id="statestring">Playing</p><p id="position">12345</p><p id="duration">45678</p><p id="version">2.8.1</p>');
  assert.equal(state.filepath,'D:\\ANIME\\作品.mkv');assert.equal(state.positionMs,12345);assert.equal(state.durationMs,45678);assert.equal(state.stateText,'Playing');
});

test('only local web interface endpoints are accepted',()=>{
  assert.equal(normalizeEndpoint('127.0.0.1:13579'),'http://127.0.0.1:13579');assert.equal(portOf('http://localhost:24680'),24680);
  assert.throws(()=>normalizeEndpoint('http://example.com:13579'),/只允许连接本机/);
});

test('managed launch is immediate fallback and web observation follows episode changes',async()=>{
  let clock=1000,html='<p id="filepatharg">D%3A%5CShow%5CEP01.mkv</p><p id="position">1000</p>';
  const store={value:{enabled:true,endpoint:'http://127.0.0.1:13579'},get(){return this.value;},set(_key,value){this.value=value;}},bridge=new MpcSessionBridge({sysdata:store,now:()=>clock,fetchImpl:async()=>({ok:true,text:async()=>html})});
  bridge.recordManaged({workId:'WorkSaveNo1',file:'D:/Show/EP01.mkv',files:['D:/Show/EP01.mkv','D:/Show/EP02.mkv']});assert.equal(bridge.current().source,'managed-launch');
  await bridge.poll();assert.equal(bridge.current().file,path.resolve('D:/Show/EP01.mkv'));clock+=1000;html='<p id="filepatharg">D%3A%5CShow%5CEP02.mkv</p><p id="position">2000</p>';await bridge.poll();assert.equal(bridge.current().file,path.resolve('D:/Show/EP02.mkv'));assert.equal(bridge.current().positionMs,2000);bridge.close();
});

