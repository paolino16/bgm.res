'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');

test('main-process dialog requests resolve only from the originating renderer',async()=>{
  const ipcMain=new EventEmitter(),sender=new EventEmitter(),other=new EventEmitter();
  sender.isDestroyed=()=>false;
  let request;
  sender.send=(channel,message)=>{assert.equal(channel,'ui:dialog-request');request=message;};
  const filename=path.resolve('js/app-dialog-main.cjs'),module={exports:{}};
  vm.runInNewContext(fs.readFileSync(filename,'utf8'),{
    module,exports:module.exports,require:name=>name==='electron'?{ipcMain}:require(name)
  });
  const result=module.exports.choose(sender,{title:'确认删除？'});
  assert.equal(request.options.title,'确认删除？');
  ipcMain.emit('ui:dialog-response',{sender:other},{id:request.id,value:'wrong'});
  ipcMain.emit('ui:dialog-response',{sender},{id:request.id,value:'confirmed'});
  assert.equal(await result,'confirmed');
  assert.equal(sender.listenerCount('destroyed'),0);
});
