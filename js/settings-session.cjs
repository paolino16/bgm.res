'use strict';

function create({button,status,notice}) {
  const entries=new Map();
  let active=false,busy=false;

  function dirtyEntries(){return [...entries.values()].filter(entry=>entry.dirty);}
  function update(){
    const count=dirtyEntries().length;
    button.hidden=!active;
    button.disabled=!active||busy||!count;
    status.hidden=!active||(!busy&&!count);
    status.textContent=busy?'正在保存设置…':count?'有未保存的修改':'';
  }
  function begin(){active=true;busy=false;entries.clear();update();}
  function end(){active=false;busy=false;entries.clear();update();}
  function register(id,save,discard=()=>{}){
    const entry={dirty:false,save,discard};entries.set(id,entry);update();
    return {
      setDirty(value=true){if(entries.get(id)!==entry)return;entry.dirty=Boolean(value);update();},
      isDirty(){return entries.get(id)===entry&&entry.dirty;}
    };
  }
  async function save(){
    if(!active||busy)return false;
    const pending=dirtyEntries();if(!pending.length)return true;
    busy=true;update();let firstError=null,saved=0;
    for(const entry of pending){
      try{await entry.save();entry.dirty=false;saved++;}
      catch(error){firstError ||= error;}
    }
    busy=false;update();
    if(firstError){notice('部分设置保存失败：'+firstError.message);return false;}
    notice(saved?'设置已保存':'没有需要保存的修改');
    return true;
  }
  async function discard(){
    for(const entry of dirtyEntries())await entry.discard();
    for(const entry of entries.values())entry.dirty=false;
    update();
  }
  button.onclick=()=>void save();
  end();
  return {begin,end,register,save,discard,hasDirty:()=>dirtyEntries().length>0};
}

module.exports={create};
