'use strict';

function create({ipc,node,button,notice,refresh}){
  function settings(container,session){
    const card=node('section','settings-card organizer-form ani-rss-settings');
    card.append(node('h3','','ANI-RSS 联动'),node('p','settings-description','将 ANI-RSS 订阅按 Bangumi ID 合并进媒体库；下载、洗版和版本覆盖仍由 ANI-RSS 管理。'));
    const fields=node('div','settings-field-grid ani-rss-fields');
    function field(label,type,placeholder){const row=node('label','organizer-field settings-field'),control=node('input');control.type=type;control.placeholder=placeholder;control.disabled=true;row.append(node('span','',label),control);fields.appendChild(row);return control;}
    const url=field('服务地址','url','http://127.0.0.1:7789/');
    const apiKey=field('API Key','password','读取设置中…');apiKey.autocomplete='new-password';
    const enabled=node('input');enabled.type='checkbox';
    const enabledRow=node('label','settings-row settings-toggle-row');enabledRow.append(node('span','','同步 ANI-RSS 订阅'),enabled);
    const status=node('span','settings-feedback','正在读取设置…');status.setAttribute('role','status');
    const feedback=(message,state)=>{status.textContent=message;if(state)status.dataset.state=state;else delete status.dataset.state;};
    const actions=node('div','settings-action-row');
    const test=button('测试连接',async()=>{test.disabled=true;const label=test.textContent;test.textContent='正在测试…';feedback('');try{const result=await ipc.invoke('ani-rss:test',{url:url.value,apiKey:apiKey.value});feedback('连接成功，读取到 '+result.subscriptions+' 条订阅。','success');}catch(error){feedback('连接失败：'+error.message,'error');}finally{test.disabled=false;test.textContent=label;}},'button quiet small');
    const sync=button('立即同步',async()=>{sync.disabled=true;feedback('正在同步…');try{const result=await ipc.invoke('ani-rss:sync');feedback(result.skipped?'请先保存并启用同步。':'已同步 '+result.works+' 部作品、'+result.subscriptions+' 条订阅。',result.skipped?'error':'success');if(!result.skipped)await refresh();}catch(error){feedback('同步失败：'+error.message,'error');}finally{sync.disabled=false;}},'button primary small');
    actions.append(test,sync,status);card.append(fields,enabledRow,actions);container.appendChild(card);
    const initial={url:'',enabled:false,hasApiKey:false};
    const control=session.register('ani-rss',async()=>{const value=await ipc.invoke('ani-rss:save-settings',{url:url.value,enabled:enabled.checked,apiKey:apiKey.value});Object.assign(initial,value);apiKey.value='';apiKey.placeholder=value.hasApiKey?'已保存，留空沿用':'输入 ANI-RSS API Key';feedback('设置已保存'+(value.hasApiKey?'，API Key 已加密存储。':'。'),'success');},()=>{url.value=initial.url;enabled.checked=initial.enabled;apiKey.value='';apiKey.placeholder=initial.hasApiKey?'已保存，留空沿用':'输入 ANI-RSS API Key';});
    const dirty=()=>{feedback('');control.setDirty(Boolean(apiKey.value)||url.value!==initial.url||enabled.checked!==initial.enabled);};enabled.onchange=dirty;url.oninput=dirty;apiKey.oninput=dirty;
    ipc.invoke('ani-rss:settings').then(value=>{if(!card.isConnected)return;Object.assign(initial,value);url.value=value.url;enabled.checked=value.enabled;url.disabled=false;apiKey.disabled=false;apiKey.placeholder=value.hasApiKey?'已保存，留空沿用':'输入 ANI-RSS API Key';feedback(value.lastError?'上次同步失败：'+value.lastError:value.lastSyncAt?'上次同步：'+new Date(value.lastSyncAt).toLocaleString():'尚未同步。',value.lastError?'error':null);}).catch(error=>{feedback('读取设置失败：'+error.message,'error');notice(status.textContent);});
  }
  return {settings};
}

module.exports={create};
