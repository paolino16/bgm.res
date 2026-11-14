'use strict';
const {randomUUID}=require('node:crypto');
const {ipcMain}=require('electron');

const pending=new Map();
let installed=false;

function install() {
  if(installed)return;
  installed=true;
  ipcMain.on('ui:dialog-response',(event,message)=>{
    const request=message&&pending.get(message.id);
    if(!request||request.sender!==event.sender)return;
    request.finish(message.value);
  });
}

function choose(sender,options) {
  install();
  if(!sender||sender.isDestroyed?.())return Promise.reject(Error('应用窗口不可用'));
  const id=randomUUID();
  return new Promise((resolve,reject)=>{
    const finish=value=>{cleanup();resolve(value);};
    const destroyed=()=>{cleanup();reject(Error('应用窗口已关闭'));};
    const cleanup=()=>{pending.delete(id);sender.removeListener?.('destroyed',destroyed);};
    pending.set(id,{sender,finish});
    sender.once?.('destroyed',destroyed);
    sender.send('ui:dialog-request',{id,options});
  });
}

module.exports={choose};
