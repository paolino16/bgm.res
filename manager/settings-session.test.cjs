'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {create}=require('../js/settings-session.cjs');

function fixture(){
  const button={},status={};const notices=[];
  return {button,status,notices,session:create({button,status,notice:value=>notices.push(value)})};
}

test('settings session enables one header save action only while changes are pending',async()=>{
  const f=fixture(),saved=[];f.session.begin();
  const first=f.session.register('first',async()=>saved.push('first'));
  const second=f.session.register('second',async()=>saved.push('second'));
  assert.equal(f.button.disabled,true);assert.equal(f.status.hidden,true);
  first.setDirty();second.setDirty();
  assert.equal(f.button.disabled,false);assert.equal(f.status.textContent,'有未保存的修改');
  assert.equal(await f.session.save(),true);
  assert.deepEqual(saved,['first','second']);assert.equal(f.button.disabled,true);assert.equal(f.status.hidden,true);
  assert.equal(f.notices.at(-1),'设置已保存');
});

test('failed settings stay dirty so the user can retry',async()=>{
  const f=fixture();f.session.begin();
  const control=f.session.register('broken',async()=>{throw Error('连接失败');});control.setDirty();
  assert.equal(await f.session.save(),false);
  assert.equal(f.session.hasDirty(),true);assert.equal(f.button.disabled,false);
  assert.equal(f.notices.at(-1),'部分设置保存失败：连接失败');
});

test('discard restores dirty live previews before leaving settings',async()=>{
  const f=fixture(),restored=[];f.session.begin();
  const control=f.session.register('appearance',async()=>{},async()=>restored.push('appearance'));control.setDirty();
  await f.session.discard();
  assert.deepEqual(restored,['appearance']);assert.equal(f.session.hasDirty(),false);assert.equal(f.status.hidden,true);
});
