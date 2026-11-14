'use strict';
const {sources}=require('./subtitle-browser-ui.cjs');
function create({ipc,node,button,notice}){
  const browser=require('./subtitle-browser-ui.cjs').create({ipc,node,button,notice});
  const el=(tag,cls,text)=>node(tag,cls,text);
  const note=text=>el('p','inline-note',text);
  const safe=fn=>async(...args)=>{try{await fn(...args);}catch(error){notice(error.message);}};
  function settings(host,{settingsSession}={}){
    const card=el('section','settings-card subtitle-api-settings');card.id='subtitle-api-settings';
    card.append(el('h3','','字幕服务'),note('射手网使用个人 API Token。论坛搜索不需要此配置。'));
    const body=el('div');card.appendChild(body);host.appendChild(card);
    async function load(){
      body.replaceChildren(note('正在读取字幕服务配置…'));
      try{draw(await ipc.invoke('subtitle-sources:settings'));}catch(error){body.replaceChildren(note(error.message),button('重试',safe(load)));}
    }
    function draw(value){
      if(!card.isConnected)return;body.replaceChildren();
      const status=note(value.configured?(value.persisted?'Token 已配置并加密保存在本机。':'Token 仅在本次运行有效；系统加密不可用，未保存到磁盘。'):'尚未配置。可在射手网注册后的用户面板获取 API Token。');
      const controls=el('form','subtitle-online-token'),token=el('input');token.type='password';token.autocomplete='off';token.maxLength=32;token.placeholder=value.configured?'输入新 Token 可替换现有配置':'32 位 API Token';token.setAttribute('aria-label','射手网 API Token');
      let configured=value.configured,removing=false;
      const change=settingsSession?.register('subtitle-token',async()=>{
        const next=await ipc.invoke('subtitle-sources:configure',removing?'':token.value.trim());
        configured=next.configured;removing=false;token.value='';token.placeholder=configured?'输入新 Token 可替换现有配置':'32 位 API Token';
        status.textContent=configured?(next.persisted?'Token 已配置并加密保存在本机。':'Token 仅在本次运行有效；系统加密不可用，未保存到磁盘。'):'尚未配置。可在射手网注册后的用户面板获取 API Token。';
        remove.hidden=!configured;notice(configured?'射手网 Token 已更新':'射手网 Token 已移除');
      });
      const sync=()=>{if(token.value.trim())removing=false;change?.setDirty(removing||Boolean(token.value.trim()));};
      token.oninput=sync;controls.onsubmit=event=>event.preventDefault();controls.append(token);
      const remove=button('移除 Token',()=>{removing=true;token.value='';status.textContent='Token 将在保存修改后移除。';sync();},'button quiet small');remove.hidden=!configured;controls.appendChild(remove);
      const actions=el('div','settings-action-row');actions.appendChild(button('打开射手网',safe(()=>ipc.invoke('subtitle-sources:open','https://assrt.net/')),'button quiet small'));
      body.append(status,controls,actions);
    }
    load();return card;
  }
  return {mount:browser.mount,settings,focus:browser.focus};
}
module.exports={create,sources};
