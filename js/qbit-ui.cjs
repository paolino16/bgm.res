'use strict';
const {pagination}=require('./pagination.cjs');

const stages = {waiting:'等待在 qBit 中添加',unconfirmed:'尚未添加到 qBit',missing:'qBit 中未找到此任务',complete:'已下载 · 未入库',
  recognizing:'后台识别中 · 未入库',ready:'识别完成 · 正在确认入库状态',failed:'识别需处理 · 未确认入库'};
const driveStages = {'cloud-submit':'准备提交云下载','cloud-confirm':'正在确认云端任务','cloud-error':'云下载需处理',
  'choose-files':'待选文件','local-queued':'等待下载到本地',downloading:'下载到本地',verifying:'正在校验',
  'local-error':'本地下载需处理','disk-wait':'等待目标目录','retry-wait':'等待自动续传',paused:'已暂停'};
const libraryStates={pending:'待审核入库',imported:'已入库',cancelled:'已放弃方案 · 未入库',
  failed:'整理需处理',missing:'整理任务已移除 · 无法确认入库',unknown:'入库状态待确认'};
const states = {downloading:'下载中',forcedDL:'强制下载中',stalledDL:'等待连接',queuedDL:'排队中',
  pausedDL:'已暂停',stoppedDL:'已停止',checkingDL:'校验中',checkingUP:'校验中',checkingResumeData:'校验中',
  moving:'正在移动文件',metaDL:'获取元数据',forcedMetaDL:'获取元数据',allocating:'分配空间',
  error:'qBit 下载出错',missingFiles:'下载文件缺失'};

function remainingTime(row) {
  // qBittorrent uses 100 days as the sentinel for an unknown ETA.
  if (!['downloading','forcedDL'].includes(row.state) || !(row.speed>0) ||
      !(row.progress<1) || !Number.isFinite(row.eta) || row.eta<0 || row.eta>=8640000)
    return '预估剩余时间未知';
  return row.eta<1 ? '预估剩余不到 1秒' : '预估剩余 '+formatDuration(row.eta);
}

function formatDuration(eta) {
  if (eta<1) return '不到 1秒';
  const seconds=Math.ceil(eta);
  const units=[[86400,'天'],[3600,'小时'],[60,'分'],[1,'秒']];
  let rest=seconds;
  const parts=[];
  for (const [size,label] of units) {
    const count=Math.floor(rest/size);
    rest%=size;
    if(count)parts.push(count+label);
    if(parts.length===2)break;
  }
  return parts.join(' ');
}

function downloads({ipc,node,button,notice,openTask,openSettings,container,setHeader}) {
  const drive=require('./drive115-ui.cjs').createDrive115UI({ipc,node,button,notice,openSettings});
  function list(host) {
    const entries=new Map();
    const jumpDraft={};
    const pageSize=20;
    let page=1,lastData={rows:[]};
    const error=node('p','inline-note');
    const connection=button('连接设置',openSettings,'button quiet small');
    const clear=button('清理未添加记录',async()=>{
      try {await ipc.invoke('downloads:command',{command:'clear-unconfirmed'});void refresh();}
      catch(error){notice(error.message);}
    },'button quiet small');
    const empty=node('p','inline-note','还没有从资源搜索发起的下载。');
    const rows=node('div','download-rows');
    const pager=node('div','download-pagination');
    host.append(error,connection,clear,empty,rows,pager);
    error.hidden=connection.hidden=clear.hidden=empty.hidden=true;
    let timer,refreshing=false,refreshAgain=false;

    function updateRow(row, key) {
      let view=entries.get(key);
      if (!view) {
        const entry=node('article','resource-row'),info=node('div','resource-info');
        const title=node('div','resource-title'),status=node('div','resource-meta');
        const actions=node('div','resource-actions');
        info.append(title,status);
        entry.append(info,actions);
        view={entry,title,status,actions};
        entries.set(key,view);
      }
      const {title,status,actions}=view;
      const cloud=row.provider==='115'||row.provider==='pikpak';
      const cloudLabel=row.cloudStatus===0?'云端排队中':'云端离线中';
      const downloading=row.stage==='downloading';
      const checking=cloud && (row.stage==='verifying' || (downloading && row.state==='checkingDL'));
      const downloaded=checking && row.progress>=1;
      const shared115Retry=row.provider==='115' && row.retryAt>Date.now() && ['cloud','retry-wait'].includes(row.stage) &&
        /(?:770004|已达到当前访问上限|115 Web Seed[^\n]*Aria2 29)/.test(row.error||'');
      const driveLabel=shared115Retry ? '等待全局限流解除' :
        row.stage==='local-queued' && row.queueMessage ? row.queueMessage :
        checking ? (downloaded?'已下完，正在校验':'正在校验文件') :
        downloading && row.state==='queuedDL' ? '本地下载排队中' :
        downloading && row.localChecking && !row.ariaStatusUnavailable ? '下载中，同时校验' : driveStages[row.stage];
      const label=libraryStates[row.libraryStatus] || (cloud && (driveLabel || (row.stage==='cloud' && cloudLabel))) ||
        stages[row.stage] || states[row.state] || row.state || '等待更新';
      const meta=cloud?[row.provider==='pikpak'?'PikPak':'115',label]:[label];
      if (row.stage==='cloud' && Number.isFinite(row.cloudProgress)) meta.push(row.cloudProgress+'%');
      if (downloading) {
        if (!downloaded && Number.isFinite(row.progress)) {
          const percent=(row.progress*100).toFixed(1)+'%';
          meta.push(checking?'下载进度 '+percent:percent);
        }
        if (cloud && row.ariaStatusUnavailable) {
          meta.push('下载状态连接中断，正在重连');
        } else if (!checking && Number.isFinite(row.speed)) {
          meta.push(row.speed>=1048576?(row.speed/1048576).toFixed(1)+' MiB/s':Math.round(row.speed/1024)+' KiB/s');
          meta.push(remainingTime(row));
        } else if (cloud && !checking) meta.push('正在读取下载状态');
      }
      if (cloud && (checking || (downloading && row.localChecking)) && Number.isFinite(row.verificationProgress)) {
        meta.push('校验总进度 '+(row.verificationProgress*100).toFixed(1)+'%');
        if (Number.isFinite(row.verificationEta)) meta.push('校验预计还需 '+formatDuration(row.verificationEta));
        else if (row.verificationProgress<1) meta.push('校验时间估算中');
      }
      if(row.error && (!row.libraryStatus || row.libraryStatus==='unknown'))
        meta.push((shared115Retry?'全局退避原因：':'')+row.error);
      if(row.retryAt>Date.now() && ['cloud','retry-wait'].includes(row.stage))meta.push(Math.max(0,Math.ceil((row.retryAt-Date.now())/1000))+' 秒后重试');
      if(row.libraryError && row.libraryError!==row.error)meta.push(row.libraryError);
      if(row.stage==='waiting')meta.push('请在 qBit 添加窗口确认；取消后可移除记录');
      if(row.stage==='unconfirmed')meta.push('可能已取消添加或磁力尚未解析，可移除记录；稍后添加仍会自动跟踪');
      if(row.libraryStatus==='pending')meta.push('审核方案并执行入库后，媒体库才会更新');
      const pendingLabels={'switch-qbit':'正在切换到 qBittorrent','switch-115':'正在切换到 115','switch-pikpak':'正在切换到 PikPak'};
      const pendingLabel=pendingLabels[view.pendingCommand];
      const message=meta.concat(pendingLabel||[]).join(' · ');
      if (title.textContent!==row.title) title.textContent=row.title;
      if (status.textContent!==message) status.textContent=message;
      view.entry.setAttribute('aria-busy',pendingLabel?'true':'false');

      // Progress and ETA changes leave the action buttons mounted, so keyboard
      // focus and open tooltips survive each poll.
      const actionState=JSON.stringify([row.stage,row.state,row.taskId,row.libraryStatus,Number(row.progress)>=1,view.pendingCommand]);
      if (view.actionState===actionState) return view.entry;
      view.actionState=actionState;
      actions.replaceChildren();
      const command=async cmd=>{
        if(view.pendingCommand)return;
        view.pendingCommand=cmd;
        updateRow(row,key);
        try {
          const result=await ipc.invoke('downloads:command',{hash:row.hash,command:cmd,provider:row.provider});
          if(!result?.cancelled&&pendingLabels[cmd])notice('已切换到 '+result.target+'，正在校验已有数据');
        } catch(error){notice(error.message);}
        finally {view.pendingCommand=null;void refresh();}
      };
      if (row.taskId && row.libraryStatus!=='missing') actions.append(button(row.libraryStatus==='pending'?'审核并入库':'查看整理任务',()=>openTask(row.taskId).catch(e=>notice(e.message)),'button quiet small'));
      if (['complete','failed'].includes(row.stage) && !['pending','imported'].includes(row.libraryStatus)) actions.append(button(row.stage==='complete'?'开始识别':'重试识别',()=>command('retry'),'button quiet small'));
      if (cloud) {
        const action=(label,cmd)=>button(label,()=>command(cmd),'button quiet small');
        if (row.stage==='cloud-error') actions.append(action(row.openListFailed?'重试云下载':'刷新云下载状态','resume-cloud'));
        if (['local-error','disk-wait','retry-wait'].includes(row.stage)) actions.append(action('重试下载','retry-download'));
        if (['local-queued','downloading','verifying','retry-wait'].includes(row.stage)) actions.append(action('暂停下载','pause-download'));
        if (row.stage==='paused') actions.append(action('继续下载','resume-download'));
        if (['choose-files','local-error'].includes(row.stage)) {
          const label=row.stage==='choose-files'?'选择下载文件':'调整下载文件';
          actions.append(button(label,()=>drive.open(host.parentElement,{hash:row.hash,provider:row.provider,conflict:row.stage==='local-error'}),'button quiet small'));
        }
        if (!['recognizing','ready','failed'].includes(row.stage) && row.torrentHash) {
          actions.append(action('切换到 qBittorrent','switch-qbit'));
          actions.append(row.provider==='pikpak' ? action('切换到 115','switch-115') : action('切换到 PikPak','switch-pikpak'));
        }
      } else if (row.stage==='downloading' && Number(row.progress)<1) {
        const paused=['pausedDL','stoppedDL'].includes(row.state);
        actions.append(button(paused?'继续下载':'暂停下载',()=>command(paused?'resume-download':'pause-download'),'button quiet small'));
        actions.append(button('切换到 115',()=>command('switch-115'),'button quiet small'));
        actions.append(button('切换到 PikPak',()=>command('switch-pikpak'),'button quiet small'));
      }
      if (row.stage!=='recognizing') {
        const remove=button(['waiting','unconfirmed'].includes(row.stage)?'取消跟踪':'清除记录',()=>command('remove'),'button quiet small');
        remove.title=['waiting','unconfirmed'].includes(row.stage)?'取消尚未添加的下载记录':
          '删除下载记录、整理记录以及本次下载产生的文件和临时文件';
        actions.append(remove);
      }
      if(view.pendingCommand)for(const control of actions.querySelectorAll('button'))control.disabled=true;
      return view.entry;
    }

    function renderRows(data) {
      lastData=data;
      const pages=Math.max(1,Math.ceil(data.rows.length/pageSize));
      page=Math.min(page,pages);
      const visible=data.rows.slice((page-1)*pageSize,page*pageSize);
      const keys=new Set(visible.map(row=>(row.provider || 'qbit')+':'+row.hash));
      for (const [key,view] of entries) {
        if (keys.has(key)) continue;
        view.entry.remove();
        entries.delete(key);
      }
      let current=rows.firstElementChild;
      for (const row of visible) {
        const key=(row.provider || 'qbit')+':'+row.hash;
        const entry=updateRow(row,key);
        if (entry===current) current=current.nextElementSibling;
        else rows.insertBefore(entry,current);
      }
      pager.replaceChildren(pagination({node,button,page,pages,summary:data.rows.length+' 条',
        label:'下载记录分页',draft:jumpDraft,contextKey:data.rows.length,
        onChange:next=>{page=next;renderRows(lastData);}}));
    }

    async function refresh() {
      if (!host.isConnected || host.hidden) return;
      if (refreshing) {refreshAgain=true;return;}
      clearTimeout(timer);
      refreshing=true;
      try {
        const data=await ipc.invoke('downloads:list');
        if (!host.isConnected || host.hidden) return;
        error.hidden=connection.hidden=!data.error;
        if (data.error && error.textContent!==data.error) error.textContent=data.error;
        clear.hidden=!data.rows.some(row=>row.stage==='unconfirmed');
        empty.hidden=Boolean(data.rows.length);

        renderRows(data);
      } catch(failure) {
        if (host.isConnected) {
          error.hidden=false;
          error.textContent=failure.message;
        }
      } finally {
        refreshing=false;
        if (refreshAgain) {refreshAgain=false;void refresh();}
        else if (host.isConnected && !host.hidden) timer=setTimeout(refresh,1200);
      }
    }
    void refresh();
  }
  function settings(content, pref, settingsSession) {
    const form=node('form','settings-card organizer-form');
    form.append(node('h3','','qBittorrent'),node('p','settings-description','连接本机 Web UI，跟踪由本应用发起的下载。请先在 qBittorrent「选项 → Web UI」中启用服务。'));
    const fields=node('div','settings-field-grid');form.appendChild(fields);
    function field(label,type,value) {
      const row=node('label','organizer-field settings-field'),control=node('input');
      control.type=type;
      control.value=value??'';
      row.append(node('span','',label),control);fields.append(row);
      return control;
    }
    const url=field('本机 Web UI 地址','url',pref.url),username=field('用户名','text',pref.username);
    const password=field('密码','password','');
    password.placeholder=pref.hasPassword?'已保存，留空沿用':'Web UI 密码';
    const automaticRow=node('label','settings-row settings-toggle-row'),automatic=node('input','appearance-toggle');automatic.type='checkbox';automatic.checked=Boolean(pref.automatic);automaticRow.append(node('span','','下载完成后自动识别'),automatic);form.appendChild(automaticRow);
    const status=node('span','settings-feedback');
    status.setAttribute('role','status');
    async function configure(test) {
      check.disabled=true;const label=check.textContent;check.textContent='正在测试…';status.textContent='';delete status.dataset.state;
      try{
        await ipc.invoke('downloads:configure',{test,input:{url:url.value,username:username.value,password:password.value,automatic:automatic.checked}});
        status.textContent='连接成功';status.dataset.state='success';
      }catch(error){status.textContent='连接失败：'+error.message;status.dataset.state='error';}
      finally{check.disabled=false;check.textContent=label;}
    }
    let saved={url:url.value,username:username.value,automatic:automatic.checked};
    const change=settingsSession?.register('qbit',async()=>{
      await ipc.invoke('downloads:configure',{test:false,input:{url:url.value,username:username.value,password:password.value,automatic:automatic.checked}});
      saved={url:url.value,username:username.value,automatic:automatic.checked};
      if(password.value){password.value='';password.placeholder='已保存，留空沿用';}
      status.textContent='下载监控设置已保存';status.dataset.state='success';
    });
    const sync=()=>{status.textContent='';delete status.dataset.state;change?.setDirty(Boolean(password.value)||url.value!==saved.url||username.value!==saved.username||automatic.checked!==saved.automatic);};
    for(const control of [url,username,password])control.addEventListener('input',sync);automatic.addEventListener('change',sync);
    const check=button('测试连接',()=>configure(true),'button quiet small');check.type='button';
    form.onsubmit=e=>e.preventDefault();
    const actions=node('div','settings-action-row');actions.append(check,status);form.append(actions);
    content.append(form);
  }
  function render() {
    setHeader('下载任务','查看下载进度、审核方案和入库状态');
    const content=container();
    if(content.querySelector('.download-list'))return;
    const host=node('section','download-list');
    content.replaceChildren(host);
    list(host);
  }
  return {render,settings};
}
module.exports={downloads};
