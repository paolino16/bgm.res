'use strict';
// Native desktop views; the Python process supplies data and executes reviewed plans only.
function create({ipc,node,button,notice,setHeader,container,isActive}){
  const {recordScope,relatedTask}=require('./organizer-records.cjs');
  const {pagination}=require('./pagination.cjs');
  const taskJumpDraft={},rowJumpDraft={};
  const state={tasks:[],jobs:new Map(),query:'',filter:'all',page:0,screen:'tasks',selected:null,plan:null,rows:[],checked:null,dirty:true,busy:0,loaded:false};
  const {reviewRows,batchRows,setExtra,describeMapping}=require('./plan-review.cjs');
  const pageSize=30;
  const {reconcileChildren,preserveInteraction}=require('./ui-regions.cjs');
  let mounted,refreshTaskList,refreshPlan,parked,loading,taskSearch,taskFilter,workScope;
  const watching=new Set();
  const dialogActions=new Set(['delete-task-preview','delete-task']);
  const aiRuns=new Map();
  const planIsLocked=id=>aiRuns.has(id);
  const {setPlanLocked,runPlanAI}=require('./plan-background.cjs');
  const {visibleFailures,loadDismissed,saveDismissed,isMissingRecognitionSource}=require('./job-notices.cjs');
  const noticeStorage=typeof localStorage==='undefined'?undefined:localStorage;
  const dismissedJobs=loadDismissed(noticeStorage),historicalFailures=new Set();
  const disclosures=new Map();
  let pathPreviewTimer,pathPreviewGeneration=0,pathPreviewQueue=Promise.resolve();
  function cancelPathPreview(){clearTimeout(pathPreviewTimer);pathPreviewGeneration++;state.pathPreview=null;state.pathPreviewPending=false;}
  function rememberPathPreview(rows=state.rows,group=(state.groupDraft??state.plan?.context.subtitle_group??'').trim()){state.pathPreviewRows=new Map(rows.map(row=>[row.source,JSON.stringify(row)]));state.pathPreviewGroup=group;}
  function rowPathPending(row){return Boolean(state.pathPreviewPending&&(state.pathPreviewGroup!==(state.groupDraft??state.plan?.context.subtitle_group??'').trim()||state.pathPreviewRows?.get(row.source)!==JSON.stringify(row)));}
  function schedulePathPreview(){
    const previous=state.pathPreview;cancelPathPreview();state.pathPreview=previous;
    if(state.screen!=='plan'||!state.plan||planIsLocked(state.selected?.uuid))return;
    const generation=pathPreviewGeneration,plan=state.plan,task=state.selected,snapshot=JSON.stringify(state.rows),group=(state.groupDraft??plan.context.subtitle_group??'').trim();
    const current=()=>generation===pathPreviewGeneration&&state.screen==='plan'&&state.selected?.uuid===task.uuid&&state.plan?.revision===plan.revision&&JSON.stringify(state.rows)===snapshot&&(state.groupDraft??plan.context.subtitle_group??'').trim()===group;
    state.pathPreviewPending=true;
    pathPreviewTimer=setTimeout(()=>{pathPreviewQueue=pathPreviewQueue.catch(()=>{}).then(async()=>{
      if(!current())return;
      try{const preview=await action('check',{id:task.uuid,revision:plan.revision,rows:JSON.parse(snapshot),preview_only:true,save_draft:true});if(!current())return;state.pathPreview=preview;state.checked=preview;state.dirty=false;plan.context.subtitle_group=group;rememberPathPreview(JSON.parse(snapshot),group);state.pathPreviewPending=false;refreshPlan?.();}
      catch(error){if(!current())return;state.pathPreviewPending=false;refreshPlan?.();notice('方案保存与检查失败：'+error.message);}
    });},60);
  }
  function fold(title,key,opened=false){const box=el('details','organizer-disclosure');box.open=disclosures.has(key)?disclosures.get(key):opened;box.appendChild(el('summary','',title));box.ontoggle=()=>{if(box.isConnected)disclosures.set(key,box.open);};return box;}
  function el(tag,cls,text){return node(tag,cls,text);}
  function status(task){if(task.review_state==='cancelled')return '已取消';return task.plan_state==='pending'?'待审核':task.error?'需处理':'已完成';}
  function taskKind(task){return task.source==='ani-rss'?'追番':'正式';}
  function label(text,control){const field=el('label','organizer-field');field.append(el('span','',text),control);return field;}
  function input(value,type='text'){const item=el('input');item.type=type;item.value=value??'';return item;}
  function select(options,value){const item=el('select');for(const [id,title]of options)item.add(new Option(title,id));item.value=value??'';return item;}
  function hint(text){return el('p','inline-note',text);}
  function controls(){const bar=el('div','organizer-actions');return bar;}
  function back(){state.screen='tasks';render();}
  function invalid(){state.dirty=true;schedulePathPreview();const exec=container().querySelector('[data-execute]');if(exec)exec.disabled=true;const feedback=container().querySelector('[data-review-feedback]');if(feedback)feedback.textContent=state.pathPreviewPending?'正在保存选择并检查文件方案…':'方案未保存，请重试更新检查';}
  async function action(action,body,onSubmitted){
    if(['check','execute','deepseek-plan','add-subject'].includes(action)&&!body?.preview_only)cancelPathPreview();
    if(aiRuns.has(body?.id)&&!['deepseek-plan','plan','deepseek-history'].includes(action))throw Error('本方案正在进行 AI 识别，请等待完成后再修改或执行；可以返回浏览其他页面。');
    if(body?.id===state.selected?.uuid&&state.screen==='plan'){
      if(action==='check')body={...body,subtitle_group:(state.groupDraft??state.plan.context.subtitle_group??'').trim()};
      if(['deepseek-plan','add-subject'].includes(action)&&(state.groupDraft??'').trim()!==(state.plan.context.subtitle_group||''))throw Error('发布组已修改，请先更新检查');
    }
    const localFeedback=dialogActions.has(action);
    const submitted=await ipc.invoke('organizer:action',{action,body});
    onSubmitted?.(submitted.job_id);
    state.jobs.set(submitted.job_id,{id:submitted.job_id,action,state:'queued',task_id:body?.id,previewOnly:Boolean(body?.preview_only),clientStartedAt:Date.now()});
    state.busy++;watching.add(submitted.job_id);if(!localFeedback)updateJobs();
    try{
      for(let poll=0;;poll++){const job=await ipc.invoke('organizer:job',submitted.job_id);state.jobs.set(job.id,{...state.jobs.get(job.id),...job});if(!localFeedback)updateJobs();
        if(job.state==='failed'){
          const message=isMissingRecognitionSource(job)&&body?.path?'源路径不存在：'+body.path:job.error;
          throw Error(message);
        }
        if(job.state==='cancelled')throw Error(job.error||'AI 检测已取消，原方案保留');
        if(job.state==='completed'){if(action==='check'&&!body.preview_only&&body.id===state.selected?.uuid&&state.plan?.revision===body.revision){state.plan.context.subtitle_group=body.subtitle_group;if((state.groupDraft??'').trim()!==body.subtitle_group){invalid();throw Error('检查期间发布组已变化，请重新检查');}}return job.result;}
        await new Promise(resolve=>setTimeout(resolve,body?.preview_only||action==='delete-task-preview'?Math.min(30*2**Math.min(poll,2),120):600));
      }
    }finally{state.busy--;watching.delete(submitted.job_id);if(!localFeedback)updateJobs();}
  }
  function syncPlanAI(){if(!isActive()||state.screen!=='plan')return;const run=aiRuns.get(state.selected?.uuid),locked=Boolean(run);setPlanLocked(container(),locked);const execute=container().querySelector('[data-execute]');if(execute)execute.disabled=locked||state.dirty||!state.checked||Boolean(state.checked.issues?.length);const control=container().querySelector('[data-plan-ai]');if(control){control.textContent=run?(run.cancelling?'正在取消…':'取消 AI 检测'):'AI 辅助映射';control.disabled=Boolean(run&&(!run.jobId||run.cancelling));}const feedback=container().querySelector('[data-review-feedback]');if(feedback)feedback.textContent=state.pathPreviewPending?'正在保存选择并检查文件方案…':state.dirty?'方案未保存，请重试更新检查':state.checked?.issues?.length?'检查未通过，请处理标记行':'检查通过，可执行入库';}
  async function cancelAI(taskId,jobId){
    const run=aiRuns.get(taskId);if(!run||run.cancelling)return;
    if(!jobId&&!run.jobId)throw Error('AI 作业正在提交，请稍候再取消');
    run.jobId=jobId||run.jobId;run.cancelling=true;syncPlanAI();updateJobs();
    try{await ipc.invoke('organizer:cancel-job',run.jobId);notice('正在取消 AI 检测，当前方案会保留。');}
    catch(error){run.cancelling=false;syncPlanAI();updateJobs();throw error;}
  }
  function guarded(fn){return async()=>{try{await fn();}catch(error){notice(error.message);}};}
  function jobTitle(job){const names={'deepseek-plan':'AI 辅助映射','deepseek-history':'读取 AI 调用记录','delete-task-preview':'预览删除范围','delete-task':'删除整理记录',recognize:'识别并生成方案','recognize-torrent':'识别已下载资源',retry:'重新识别',plan:'读取方案',check:'检查文件方案',execute:'执行入库',config:'读取设置','save-config':'保存设置',layout:'预览目录迁移','save-task':'保存识别信息','add-subject':'载入关联条目','subtitle-preview':'匹配字幕','subtitle-versions':'读取字幕版本','subtitle-manage':'更新字幕版本','subtitle-recover':'恢复字幕操作','subtitle-execute':'导入字幕','cancel-review':'取消识别方案'};return names[job.action]||job.action;}
  function updateJobs(){if(!isActive())return;const host=container().querySelector('[data-jobs]');if(!host)return;host.replaceChildren();const jobs=[...state.jobs.values()].filter(job=>!dialogActions.has(job.action));const active=jobs.filter(j=>!j.previewOnly&&['queued','running','cancelling'].includes(j.state));for(const job of active){const seconds=job.clientStartedAt?Math.floor((Date.now()-job.clientStartedAt)/1000):0;const line=el('div','organizer-job');line.setAttribute('role','status');line.append(el('span','',(job.state==='queued'?'等待执行 · ':job.state==='cancelling'?'正在取消 · ':'处理中 · ')+(job.progress||jobTitle(job))+(seconds?' · 已等待 '+seconds+' 秒':'')));if(job.action==='deepseek-plan'&&job.state!=='cancelling')line.append(button('取消',guarded(()=>cancelAI(job.task_id,job.id)),'button quiet small'));host.appendChild(line);}for(const job of visibleFailures(jobs,{dismissed:dismissedJobs,historical:historicalFailures,taskId:state.screen==='tasks'?undefined:state.selected?.uuid})){const line=el('div','organizer-job job-failure');line.setAttribute('role','alert');const message=el('span','job-failure-message',jobTitle(job)+'失败：'+(job.error||'请重试'));const close=button('关闭',()=>{dismissedJobs.add(job.id);saveDismissed(noticeStorage,dismissedJobs);updateJobs();},'button quiet small');close.setAttribute('aria-label','关闭'+jobTitle(job)+'失败提示');line.append(message,close);host.appendChild(line);} }
  async function load(options){
    if(loading&&!options?.taskIds?.length)return loading;
    const read=()=>readTasks(!state.loaded&&options?.taskIds?undefined:options);
    const next=loading?loading.catch(()=>{}).then(read):read();
    loading=next;
    try{return await next;}finally{if(loading===next)loading=null;}
  }
  async function readTasks(options){let data=await ipc.invoke('library:organize',options);if(!data&&isActive())data=await ipc.invoke('library:organize');if(!data)return;
    if(data.partial){
      const changed=new Set(options.taskIds);
      state.tasks=[...data.tasks,...state.tasks.filter(task=>!changed.has(task.uuid))];
    }else state.tasks=data.tasks;
    state.loaded=true;for(const job of data.jobs||[]){if(job.state==='failed'&&!state.jobs.has(job.id))historicalFailures.add(job.id);state.jobs.set(job.id,{...state.jobs.get(job.id),...job});if(job.action==='deepseek-plan'&&['queued','running','cancelling'].includes(job.state))aiRuns.set(job.task_id,{jobId:job.id,cancelling:job.state==='cancelling'});if(['queued','running','cancelling'].includes(job.state)&&!watching.has(job.id))resume(job.id);}if(data.errors?.length)notice(data.errors.length+' 条损坏记录未载入');return data;}
  function changedTaskOptions(taskId,result){
    return {taskIds:[...new Set([taskId,...(result?.changed_tasks||[]),...(result?.replaced_tasks||[])].filter(Boolean))]};
  }
  async function resume(id){
    watching.add(id);
    try{for(;;){const job=await ipc.invoke('organizer:job',id);state.jobs.set(id,job);updateJobs();if(['completed','failed','cancelled'].includes(job.state)){if(['failed','cancelled'].includes(job.state))notice(job.error);await refresh(['execute','delete-task'].includes(job.action)?changedTaskOptions(job.task_id,job.result):undefined);break;}await new Promise(resolve=>setTimeout(resolve,1000));}}
    catch(error){notice(error.message);}finally{watching.delete(id);const job=state.jobs.get(id);if(job?.action==='deepseek-plan'){aiRuns.delete(job.task_id);syncPlanAI();if(job.state==='completed')notice('AI 识别已完成，重新打开该任务即可查看结果。');}}
  }
  async function refresh(options){await load(options);if(isActive()&&state.screen==='tasks')render();}
  function suspend(){
    if(!mounted?.body.isConnected||parked)return;
    const root=mounted.root;
    parked={nodes:[...root.childNodes],scrollTop:root.scrollTop};
    for(const child of parked.nodes)child.remove();
  }
  function render(){
    if(!isActive())return;
    if(!state.loaded&&!loading)refresh().catch(error=>notice(error.message));
    setHeader(state.screen==='plan'?'核对整理方案':'资源整理','','LIBRARY / ORGANIZE');
    const root=container(),key=state.screen+':'+(state.selected?.uuid||'');
    if(parked){
      const saved=parked;parked=null;
      if(mounted?.root===root&&mounted.key===key&&(state.screen!=='plan'||mounted.plan===state.plan)){
        root.replaceChildren(...saved.nodes);root.dataset.organizerScreen=state.screen;
        updateJobs();
        if(state.screen==='tasks')refreshTaskList();
        if(state.screen==='plan')syncPlanAI();
        root.scrollTop=saved.scrollTop;
        return;
      }
    }
    if(mounted?.root===root&&mounted.key===key&&mounted.body.isConnected){
      updateJobs();
      if(state.screen==='tasks'){refreshTaskList();return;}
      if(state.screen==='plan'&&mounted.plan===state.plan){refreshPlan();return;}
      preserveInteraction(mounted.body,()=>{mounted.body.replaceChildren();if(state.screen==='plan')renderPlan(mounted.body);else if(state.screen==='edit')renderEdit(mounted.body);else renderConfig(mounted.body);});mounted.plan=state.plan;return;
    }
    root.replaceChildren();root.dataset.organizerScreen=state.screen;
    const tabs=controls();tabs.append(button('整理任务',()=>{state.screen='tasks';render();},'button '+(state.screen==='tasks'?'primary':'quiet')),button('整理设置',guarded(async()=>{if(state.screen==='config')return;const config=await action('config',{});state.config=config;state.screen='config';render();}),'button quiet'));if(state.screen!=='plan')root.appendChild(tabs);
    const jobs=el('div');jobs.dataset.jobs='';root.appendChild(jobs);updateJobs();
    const host=el('div','organizer-screen');root.appendChild(host);mounted={root,key,body:host,plan:state.plan};
    if(state.screen==='plan')renderPlan(host);else if(state.screen==='edit')renderEdit(host);else if(state.screen==='config')renderConfig(host);else renderTasks(host);
  }
  function renderTasks(host){
    const card=el('section','settings-card organizer-add');card.appendChild(el('h3','','添加整理来源'));
    const row=controls(),path=input('');path.placeholder='粘贴下载目录或视频文件路径';path.setAttribute('aria-label','整理来源路径');row.append(path,button('识别并预览',guarded(async()=>{if(!path.value.trim())throw Error('请填写源路径');await submit([path.value.trim()]);}),'button primary'));
    const pick=row;for(const [kind,title]of [['folder','选择目录'],['file','选择视频文件']])pick.appendChild(button(title,guarded(async()=>{const paths=await ipc.invoke('organizer:pick',kind);if(paths.length)await submit(paths);}), 'button quiet'));
    card.append(pick,hint('先预览，确认后再入库。'));host.appendChild(card);
    const bar=controls(),search=input(state.query);taskSearch=search;search.placeholder='搜索作品、条目 ID 或路径';search.setAttribute('aria-label','搜索整理任务');search.oninput=()=>{state.query=search.value;workScope=null;state.page=0;renderTaskRows(list,pager);};const filter=select([['all','全部状态'],['待审核','待审核'],['需处理','需处理'],['已完成','已完成'],['已取消','已取消']],state.filter);taskFilter=filter;filter.onchange=()=>{state.filter=filter.value;state.page=0;renderTaskRows(list,pager);};bar.append(search,filter,button('刷新任务',guarded(refresh),'button quiet'));host.appendChild(bar);const list=el('div','organizer-task-list'),pager=controls();host.append(list,pager);refreshTaskList=()=>preserveInteraction(list,()=>renderTaskRows(list,pager));renderTaskRows(list,pager);
  }
  async function submit(paths){const before=new Set(state.tasks.map(task=>task.uuid));notice('已接收 '+paths.length+' 个来源，正在生成方案…');for(const path of paths){const promise=action('recognize',{path});updateJobs();const result=await promise;notice(result.message||'识别完成');await load();if(isActive()&&state.screen==='tasks')render();}const pending=state.tasks.filter(t=>t.plan_state==='pending'&&(!before.has(t.uuid)||paths.some(source=>t.path&&require('path').resolve(t.path).toLowerCase()===require('path').resolve(source).toLowerCase())));if(pending.length&&isActive()&&state.screen==='tasks'){state.filter='待审核';state.query='';workScope=null;state.page=0;if(pending.length>1)notice('已生成 '+pending.length+' 个方案，先打开第一个，其余可返回任务列表查看');await openPlan(pending[0]);}}
  function renderTaskRows(list,pager){
    if(taskSearch&&taskSearch.value!==state.query)taskSearch.value=state.query;
    if(taskSearch)taskSearch.title=workScope?'当前番剧的关联整理记录；编辑搜索框可搜索其他作品':'';
    if(taskFilter&&taskFilter.value!==state.filter)taskFilter.value=state.filter;
    const query=state.query.toLocaleLowerCase();
    const tasks=state.tasks.filter(task=>{
      if(state.filter!=='all'&&status(task)!==state.filter)return false;
      if(workScope)return relatedTask(task,workScope);
      return [task.name,task.path,task.download_title,task.bgm_id,task.subject_id,taskKind(task),...(Array.isArray(task.subject_ids)?task.subject_ids:[])]
        .some(value=>String(value??'').toLocaleLowerCase().includes(query));
    });
    const pages=Math.max(1,Math.ceil(tasks.length/pageSize));state.page=Math.min(state.page,pages-1);
    const cards=[],cache=list._taskCards||new Map();pager.replaceChildren();
    if(!tasks.length)cards.push(el('div','empty-state',state.loaded?'暂无匹配任务':'正在读取整理任务…'));
    for(const task of tasks.slice(state.page*pageSize,(state.page+1)*pageSize)){
      const signature=JSON.stringify(task),cached=cache.get(task.uuid);if(cached?.signature===signature){cards.push(cached.card);continue;}
      const card=el('article','organizer-task');const head=el('div','organizer-task-heading');head.append(el('strong','',task.name||require('path').basename(task.path||'未命名')),el('span','organizer-status '+(status(task)==='待审核'?'pending':status(task)==='需处理'?'failed':'done'),status(task)));card.appendChild(head);
      if(task.path){
        const source=el('div','organizer-path');
        if(task.download_title&&task.source_file_count){
          source.append(el('div','','来源 · '+task.download_title+'（'+task.source_file_count+' 个文件）'),
            el('div','','保存目录 · '+task.path));
        }else source.textContent=task.path;
        source.title=task.path;card.appendChild(source);
      }
      const layout=task.layout==='bangumi'?'条目目录':'兼容目录';
      const subject=task.subject_id||task.bgm_id;
      card.appendChild(hint([subject&&'BGM '+subject,layout,taskKind(task),task.subtitle_group].filter(Boolean).join(' · ')));
      if(task.error&&!['待审核','已取消'].includes(status(task))){const error=el('pre','organizer-error',task.error);card.appendChild(error);}
      const actions=controls();if(task.plan_state==='pending')actions.appendChild(button('审核文件方案',guarded(()=>openPlan(task)),'button primary small'));actions.appendChild(button('修改识别信息',()=>{state.selected=task;state.screen='edit';render();}));actions.appendChild(button('重新识别并预览',guarded(async()=>{await action('retry',{id:task.uuid});await load();const updated=state.tasks.find(t=>t.uuid===task.uuid);if(updated?.plan_state==='pending')await openPlan(updated);else{render();notice('已更新识别结果');}})));
      if(task.can_cancel_review)actions.appendChild(button('取消本次重新识别',guarded(async()=>{const result=await action('cancel-review',{id:task.uuid});await refresh();notice(result.message);}),'button quiet small'));else if(task.plan_state==='pending'&&!task.rollback_blocked)actions.appendChild(button('放弃此方案',guarded(async()=>{const result=await action('cancel-review',{id:task.uuid});await refresh();notice(result.message);}),'button quiet small'));
      actions.appendChild(button('删除记录及输出',guarded(()=>openDelete(task)),'button danger small'));
      if(task.layout==='legacy'&&(task.subject_id||task.bgm_id))actions.appendChild(button('预览条目目录迁移',guarded(async()=>{const plan=await action('layout',{id:task.uuid});adoptPlan(task,plan);})));card.appendChild(actions);cards.push(card);cache.set(task.uuid,{signature,card});
    }
    reconcileChildren(list,cards);list._taskCards=cache;
    pager.append(pagination({node:el,button,page:state.page+1,pages,summary:tasks.length+' 条',label:'整理任务分页',
      draft:taskJumpDraft,contextKey:JSON.stringify([state.query,state.filter]),
      onChange:page=>{state.page=page-1;renderTaskRows(list,pager);}}));
  }
  async function openDelete(task){
    if(state.busy)throw Error('请等待当前任务完成');
    if(document.querySelector('dialog.organizer-delete-dialog'))return;
    const options={id:task.uuid,delete_outputs:true,delete_sources:false};
    const dialog=el('dialog','settings-card organizer-delete-dialog'),title=el('h3','','删除记录及关联输出？');
    title.id='organizer-delete-title';dialog.setAttribute('aria-labelledby',title.id);
    const name=el('p','organizer-delete-name',task.name||task.path||'未命名任务'),content=el('div','organizer-delete-content'),actions=controls();
    const removeSources=input('','checkbox'),sourceOption=label('同时回收已登记的原文件',removeSources);sourceOption.classList.add('organizer-inline-check');
    removeSources.onchange=()=>refreshPreview();
    const cancel=button('取消',()=>dialog.close(),'button quiet');cancel.autofocus=true;
    const retry=button('重新获取清单',()=>refreshPreview(),'button quiet');retry.hidden=true;
    let preview=null,executing=false;
    const confirm=button('确认删除',async()=>{
      if(!preview||executing)return;
      if(state.busy){const message=el('p','organizer-error','请等待当前任务完成');message.setAttribute('role','alert');content.appendChild(message);return;}
      executing=true;removeSources.disabled=true;confirm.disabled=true;cancel.disabled=true;retry.hidden=true;confirm.textContent='正在删除…';
      try{
        const result=await action('delete-task',{...options,token:preview.token});
        dialog.close();notice(result.message);await refresh(changedTaskOptions(options.id,result)).catch(error=>notice('删除已完成，刷新任务失败：'+error.message));
      }catch(error){
        preview=null;const message=el('p','organizer-error',error.message);message.setAttribute('role','alert');content.appendChild(message);retry.hidden=false;
      }finally{executing=false;removeSources.disabled=false;cancel.disabled=false;confirm.textContent='确认删除';}
    },'button danger');confirm.disabled=true;
    actions.append(cancel,retry,confirm);dialog.append(title,name,sourceOption,content,actions);
    dialog.oncancel=event=>{if(executing)event.preventDefault();};
    dialog.onclose=()=>dialog.remove();document.body.appendChild(dialog);dialog.showModal();
    async function refreshPreview(){
      if(executing)return;
      options.delete_sources=removeSources.checked;removeSources.disabled=true;
      title.textContent=options.delete_sources?'删除记录、输出及原文件？':'删除记录及关联输出？';
      preview=null;confirm.disabled=true;retry.hidden=true;content.replaceChildren(hint('正在获取删除清单…'));content.setAttribute('aria-busy','true');
      try{
        const result=await action('delete-task-preview',options);
        if(!dialog.open)return;
        preview=result;content.replaceChildren();
        content.appendChild(hint(result.trash_count?'将回收 '+result.trash_count+' 个文件'+(options.delete_sources?'（含 '+(result.source_count||0)+' 个原文件）':'')+'。':'没有需要回收的文件，仅删除记录。'));
        content.appendChild(hint('任务记录删除后无法在应用内恢复；其他任务共用的文件会保留。'));
        content.appendChild(hint('这是任务记录级删除。若它是作品唯一的整理记录，媒体库作品入口可能一并移除；截图文件不会删除，但之后可能无法从该作品页管理。'));
        if(options.delete_sources&&result.source_count)content.appendChild(hint('仅回收已登记的原文件，不删除整个源文件夹。回收后可能不再有可用副本。'));
        const files=result.rows.filter(row=>row.action==='trash');
        if(files.length){
          const list=el('ul','organizer-delete-files');list.setAttribute('aria-label','将移入回收站的文件');
          for(const row of files){const item=el('li');item.append(el('span','organizer-delete-kind',row.kind==='source'?'原文件':row.kind==='source_output'?'原文件 / 输出':'输出'),el('span','',row.path));list.appendChild(item);}
          content.appendChild(list);
        }
        const kept=result.rows.filter(row=>row.action==='keep');
        if(kept.length){const details=el('details','organizer-delete-kept');details.appendChild(el('summary','',kept.length+' 个文件保留'));for(const row of kept)details.appendChild(hint(row.path+' · '+row.reason));content.appendChild(details);}
        confirm.disabled=false;
      }catch(error){if(!dialog.open)return;const message=el('p','organizer-error',error.message);message.setAttribute('role','alert');content.replaceChildren(message);retry.hidden=false;}
      finally{removeSources.disabled=false;content.removeAttribute('aria-busy');}
    }
    await refreshPreview();
  }
  function adoptPlan(task,plan){cancelPathPreview();if(!plan||plan.state!=='pending')throw Error('没有可审核的方案，请先重新识别');state.selected=task;state.plan=plan;state.groupDraft=plan.context.subtitle_group||'';state.rows=JSON.parse(JSON.stringify(plan.draft_rows||plan.rows));rememberPathPreview();state.checked=plan.review||null;state.dirty=!plan.review;state.rowPage=0;state.reviewQuery='';state.onlyAttention=false;state.reviewFilter='all';state.expanded=new Set();state.selectedSources=new Set();state.screen='plan';render();}
  async function openPlan(task){const plan=await action('plan',{id:task.uuid});adoptPlan(task,plan);}
  function showSource(host,source){
    const box=el('section','organizer-source-card');
    box.append(el('strong','','当前来源 · '+String(source||'').split(/[\\/]/).filter(Boolean).pop()),el('code','',source||'来源未记录'));
    host.appendChild(box);
  }
  function renderEdit(host){
    const task=state.selected;host.appendChild(button('← 返回整理任务',back,'button quiet'));
    showSource(host,task.path);
    const form=el('form','settings-card organizer-form');form.append(el('h3','','确认归属作品'),hint('可勾选多个作品。多归属方案会载入各条目的章节，所有文件先保持待分配。'));
    const changes={},fields=el('div','organizer-form-grid'),advanced=fold('其他识别选项','edit-options:'+task.uuid),advancedFields=el('div','organizer-form-grid'),inputs={};
    for(const [key,title]of [['name','作品名称'],['bgm_id','Bangumi 条目 ID'],['subtitle_group','发布组'],['tmdb_id','TMDB ID'],['year','年份'],['season_id','TMDB 季号']]){const control=input(task[key]);inputs[key]=control;control.oninput=()=>changes[key]=control.value||null;(new Set(['name','bgm_id','subtitle_group']).has(key)?fields:advancedFields).appendChild(label(title,control));}
    for(const [key,title]of [['is_anime','动画类型'],['is_movie','电影类型']]){const control=select([['','自动'],['true','是'],['false','否']],task[key]===null||task[key]===undefined?'':String(task[key]));control.onchange=()=>changes[key]=control.value===''?null:control.value==='true';advancedFields.appendChild(label(title,control));}
    for(const [key,title]of [['use_ai','AI 辅助识别'],['skip_search','仅使用给定信息']]){const control=input('', 'checkbox');control.checked=Boolean(task[key]);control.onchange=()=>changes[key]=control.checked;const field=label(title,control);field.classList.add('organizer-inline-check');advancedFields.appendChild(field);}
    form.appendChild(fields);
    const selected=new Set((task.subject_ids?.length?task.subject_ids:[task.bgm_id||task.subject_id]).filter(Boolean).map(String));
    const membership=el('section','organizer-membership'),summary=el('div','organizer-selected-subjects'),checks=new Map();
    const names=new Map([...(task.bangumi_candidates||[]).map(c=>[String(c.id||c.subject_id),c.name_cn||c.name]),...(task.selected_subjects||[]).map(c=>[String(c.id),c.name])]);
    function drawSelected(){summary.replaceChildren();summary.appendChild(el('strong','','已选归属 · '+selected.size));for(const id of selected)summary.appendChild(button((names.get(id)||'BGM '+id)+' ×',()=>{selected.delete(id);syncSelection();},'button quiet small'));for(const [id,check]of checks)check.checked=selected.has(id);}
    function syncSelection(){changes.subject_ids=[...selected];changes.bgm_id=[...selected][0]||'';inputs.bgm_id.value=changes.bgm_id;drawSelected();}
    inputs.bgm_id.oninput=()=>{selected.clear();if(inputs.bgm_id.value.trim())selected.add(inputs.bgm_id.value.trim());syncSelection();};
    membership.append(summary,hint('候选可以多选；没有列出的作品可按 Bangumi ID 添加。'));
    const addLine=controls(),addId=input('');addId.placeholder='添加归属作品的 Bangumi ID';addId.setAttribute('aria-label','添加归属作品的 Bangumi ID');
    addLine.append(addId,button('添加归属',()=>{const id=addId.value.trim();if(!/^[1-9]\d*$/.test(id)){notice('请输入有效的 Bangumi ID');return;}if(selected.size>=20&&!selected.has(id)){notice('最多选择二十个归属');return;}selected.add(id);addId.value='';syncSelection();},'button small'));membership.appendChild(addLine);
    if(task.bangumi_candidates?.length){const candidates=el('div','organizer-candidates');candidates.appendChild(el('h4','','匹配候选 · 可多选'));for(const item of task.bangumi_candidates){const id=String(item.id||item.subject_id),row=el('div','organizer-candidate-row'),check=input('','checkbox');check.checked=selected.has(id);check.setAttribute('aria-label','归属作品 '+(item.name_cn||item.name||id));check.onchange=()=>{if(check.checked){if(selected.size>=20){check.checked=false;notice('最多选择二十个归属');return;}selected.add(id);}else selected.delete(id);syncSelection();};checks.set(id,check);const head=el('div','organizer-candidate-head'),choice=el('label','organizer-candidate-choice');choice.append(check,el('span','',item.name_cn||item.name||id));head.append(choice,el('code','organizer-candidate-id','BGM '+id),el('time','organizer-candidate-date',item.date||'日期未知'));row.append(head,el('div','organizer-candidate-original',item.name||''));if(item.suggestion_reason)row.appendChild(hint(item.suggestion_reason));if(item.recall_evidence?.length){const evidence=el('details','organizer-candidate-evidence');evidence.appendChild(el('summary','','查看匹配依据'));for(const e of item.recall_evidence)evidence.appendChild(hint(e.source==='reading'?'自动读音 · '+e.title:'Tenrai / MAL '+e.mal_id+' · '+e.title+' · 跨库对应分 '+Number(e.match_score||0).toFixed(2)+' / 10'));row.appendChild(evidence);}candidates.appendChild(row);}membership.appendChild(candidates);}
    drawSelected();form.appendChild(membership);
    for(const warning of task.recall_warnings||[])form.appendChild(hint(warning));
    advanced.appendChild(advancedFields);form.appendChild(advanced);
    const actions=controls();actions.append(button('保存识别信息',guarded(async()=>{await action('save-task',{id:task.uuid,changes});await load();back();notice('识别信息已保存');})),button('生成新方案',guarded(async()=>{await action('retry',{id:task.uuid,changes});await load();const updated=state.tasks.find(t=>t.uuid===task.uuid);if(updated?.plan_state==='pending')await openPlan(updated);else{back();notice('识别结果已更新，请查看任务提示');}}),'button primary'));form.appendChild(actions);form.onsubmit=e=>e.preventDefault();host.appendChild(form);
  }
  function renderPlan(host){
    const plan=state.plan,task=state.selected;const origin=el('div','plan-origin');origin.appendChild(button('← 返回整理任务',back,'button quiet'));showSource(origin,plan.root||task.path);host.appendChild(origin);
    if(aiRuns.has(task.uuid))host.appendChild(hint('AI 识别中，方案暂时只读，可返回其他页面。'));
    let items=reviewRows(plan,state.rows,state.pathPreview||state.checked);const rowOrder=new Map(items.map((item,index)=>[item.row.source,index]));const problems=items.filter(item=>!item.row.skip&&item.validationReasons.length).length,aiMapped=items.filter(item=>item.aiMapped&&!item.row.skip).length;
    const heading=el('section','plan-review-heading');heading.append(el('h3','',(task.name||'文件方案')+' · '+(plan.context.layout_migration?'目录迁移':plan.mode+'入库')),hint(state.rows.length+' 个视频 · '+problems+' 个检查问题 · '+aiMapped+' 个 AI 映射 · '+state.rows.filter(row=>row.skip).length+' 个跳过'));
    if(plan.context.requires_subject_assignment)heading.append(hint('多作品方案 · 请逐项确认归属，或勾选文件批量分配。'));
    const steps=el('div','organizer-steps');for(const text of ['1 识别来源','2 核对方案','3 执行入库'])steps.appendChild(el('span',text.startsWith('2')?'current':'',text));heading.prepend(steps);host.appendChild(heading);
    const actions=controls();actions.classList.add('plan-review-actions');actions.dataset.planMutation='';
    const feedback=el('span','plan-check-feedback',state.dirty?'方案已修改，请更新检查':state.checked?.issues?.length?'检查未通过，请处理标记行':'检查通过，可执行入库');feedback.dataset.reviewFeedback='';
    const check=button('更新检查',guarded(async()=>{check.disabled=true;try{const snapshot=JSON.stringify(state.rows);const checked=await action('check',{id:task.uuid,revision:plan.revision,rows:JSON.parse(snapshot)});if(snapshot!==JSON.stringify(state.rows)){invalid();notice('检查期间方案已变化，请重新检查');return;}state.checked=checked;state.dirty=false;rememberPathPreview();render();}finally{check.disabled=false;}}));
    const execute=button('执行入库',guarded(async()=>{if(state.dirty||!state.checked||state.checked.issues.length)throw Error('请先更新检查');execute.disabled=true;const result=await action('execute',{id:task.uuid,revision:plan.revision,rows:state.rows,token:state.checked.token});await load(changedTaskOptions(task.uuid,result));back();notice('整理完成，媒体库已更新');}),'button primary');execute.dataset.execute='';execute.disabled=state.dirty||!state.checked||Boolean(state.checked.issues.length);const cancel=button(plan.can_rollback?'取消本次重新识别':'放弃此方案',guarded(async()=>{cancel.disabled=true;execute.disabled=true;check.disabled=true;try{const result=await action('cancel-review',{id:task.uuid,revision:plan.revision});await load();back();notice(result.message);}finally{cancel.disabled=false;check.disabled=false;execute.disabled=state.dirty||!state.checked||Boolean(state.checked.issues.length);}}),'button quiet');
    cancel.disabled=Boolean(plan.rollback_blocked);
    cancel.title=plan.rollback_blocked?'识别后的操作记录已变化，当前不能取消方案':plan.can_rollback?'恢复重新识别前的方案，不修改媒体文件':'放弃当前方案并保留现有文件';
    actions.append(feedback,cancel,check,execute);host.appendChild(actions);
    const secondary=el('div','plan-secondary-tools');host.appendChild(secondary);
    if(!plan.context.layout_migration){
      const naming=el('section','plan-tool-section'),line=controls(),group=input(state.groupDraft??plan.context.subtitle_group??'');
      naming.appendChild(el('h4','','发布组'));line.dataset.planMutation='';line.classList.add('plan-assignment-actions');
      group.placeholder='未识别，可手动填写';group.setAttribute('aria-label','方案发布组');group.maxLength=120;
      group.oninput=()=>{state.groupDraft=group.value;invalid();};line.appendChild(group);naming.appendChild(line);secondary.appendChild(naming);
    }
    if(plan.context.layout==='bangumi'){
      const tools=el('section','plan-tool-section');tools.appendChild(el('h4','','AI 辅助'));secondary.appendChild(tools);
      const aiBar=controls(),scope=select([['unresolved','未映射章节'],['problems','问题章节'],['all','全部自动映射']],state.aiScope||'unresolved');
      scope.setAttribute('aria-label','AI 映射范围');scope.onchange=()=>state.aiScope=scope.value;
      const model=select([['glm-5.3-flash','GLM-5.3-Flash'],['glm-5.3-flashx','GLM-5.3-FlashX'],['glm-4-flash-250414','GLM-4-Flash'],['deepseek-flash','DeepSeek']],state.aiModel||plan.ai_default_model||'deepseek-flash');
      model.setAttribute('aria-label','方案辅助模型');state.aiModel=model.value;model.onchange=()=>state.aiModel=model.value;
      scope.dataset.planMutation='';model.dataset.planMutation='';
      const ai=button('',guarded(async()=>{
        const running=aiRuns.get(task.uuid);if(running)return cancelAI(task.uuid,running.jobId);
        const rows=JSON.parse(JSON.stringify(state.rows));
        await runPlanAI({pending:aiRuns,task,plan,rows,scope:scope.value,
          request:run=>action('deepseek-plan',{id:task.uuid,revision:plan.revision,rows,scope:scope.value,model:model.value},jobId=>{run.jobId=jobId;syncPlanAI();}),
          isCurrent:()=>isActive()&&state.screen==='plan'&&state.selected?.uuid===task.uuid&&state.plan?.revision===plan.revision,
          apply:result=>adoptPlan(task,result),
          notify:notice,
          sync:syncPlanAI
        });
      }),'button quiet');
      ai.dataset.planAi='';aiBar.append(label('模型',model),label('范围',scope),ai);tools.appendChild(aiBar);
      syncPlanAI();
      if(plan.ai_review){const usage=plan.ai_review;tools.appendChild(hint((usage.model||'DeepSeek')+' · '+usage.files+' 个文件 · '+usage.attempts+' 次请求 · '+(usage.billing==='free'?'免费模型':usage.billing==='gift'?'赠送额度模型；抵扣前目录价约 ¥'+Number(usage.estimated_cny||0).toFixed(4):'高峰价估算 ¥'+Number(usage.estimated_cny||0).toFixed(4))+'；实际用量与费用以平台为准'));}
    }
    if(plan.context.layout==='bangumi'){
      const assignment=el('section','plan-tool-section'),line=controls(),id=input('');assignment.appendChild(el('h4','','关联其他作品'));line.dataset.planMutation='';line.classList.add('plan-assignment-actions');
      id.placeholder='Bangumi ID';id.setAttribute('aria-label','关联作品的 Bangumi ID');id.inputMode='numeric';
      line.append(id,button('载入作品',guarded(async()=>{const subjectId=id.value.trim();if(!/^[1-9]\d*$/.test(subjectId))throw Error('请输入有效的 Bangumi ID');const context=await action('add-subject',{id:task.uuid,revision:plan.revision,subject_id:subjectId});state.plan=context;invalid();render();})));
      assignment.appendChild(line);
      const subjects=new Map([plan.context,...Object.values(plan.context.subjects||{})].filter(s=>s.subject_id).map(s=>[String(s.subject_id),s]));
      for(const item of plan.context.suggested_subjects||[]){
        if(subjects.has(String(item.id)))continue;
        const row=controls();
        row.dataset.planMutation='';
        row.append(button('载入 '+(item.name_cn||item.name),guarded(async()=>{
          state.plan=await action('add-subject',{id:task.uuid,revision:plan.revision,subject_id:String(item.id)});
          invalid();render();
        })),hint(item.suggestion_reason));
        assignment.appendChild(row);
      }
      if(subjects.size){const names=el('div','plan-associated-subjects');for(const [sid,subject]of subjects)names.appendChild(el('span','',subject.name+' · '+sid));assignment.appendChild(names);}
      secondary.appendChild(assignment);
    }
    const bar=controls();bar.classList.add('plan-file-filter');
    const search=input(state.reviewQuery||'');search.placeholder='搜索源文件、作品、章节或目标…';search.setAttribute('aria-label','筛选方案文件');
    const filter=select([['all','全部文件'],['problems','文件检查问题'],['ai','AI 映射'],['manual','已人工调整'],['skipped','已跳过']],state.reviewFilter||'all');filter.setAttribute('aria-label','筛选方案状态');
    const rowsHost=el('div','plan-review-list'),pager=controls();pager.className+=' plan-pager';
    const batch=controls();batch.classList.add('plan-batch-actions');batch.dataset.planMutation='';
    let filteredRows=[];
    const selection=button('全选筛选结果',()=>{for(const item of filteredRows)state.selectedSources.add(item.row.source);drawRows();},'button quiet small');selection.dataset.planMutation='';
    function drawBatch(){
      batch.replaceChildren();batch.hidden=!state.selectedSources.size;if(batch.hidden)return;
      batch.appendChild(el('span','','已选 '+state.selectedSources.size+' 个视频'));
      if(plan.context.layout==='bangumi'){
        const subjects={[String(plan.context.subject_id)]:plan.context,...plan.context.subjects};const assign=select([['','批量选择归属作品'],...Object.entries(subjects).map(([id,s])=>[id,s.name])],'');assign.onchange=()=>{if(!assign.value)return;state.rows=state.rows.map(row=>state.selectedSources.has(row.source)?{...row,subject_id:assign.value,episode_id:null,episode_ids:[],category:'unresolved',manual_mapping:true}:row);state.selectedSources.clear();invalid();render();};batch.appendChild(assign);
      }
      for(const [kind,text]of [['extra','归为附加资源'],['skip','跳过选中文件']]){if(kind==='extra'&&plan.context.layout!=='bangumi')continue;batch.appendChild(button(text,()=>{const sources=new Set(state.selectedSources);const apply=subjectId=>{state.rows=kind==='extra'?state.rows.map(row=>sources.has(row.source)?setExtra(row,true,subjectId):row):batchRows(state.rows,sources,kind);state.selectedSources.clear();invalid();render();};if(kind==='extra')chooseExtraOwner(plan,sources,apply);else apply();},'button small'));}
      batch.appendChild(button('取消选择',()=>{state.selectedSources.clear();drawRows();},'button quiet small'));setPlanLocked(host,planIsLocked(task.uuid));
    }
    const rowCache=new Map();
    function drawRows(){
      const query=(state.reviewQuery||'').toLocaleLowerCase();
      filteredRows=items.filter(item=>{
        const mode=state.reviewFilter||'all';if(mode==='problems'&&(!item.validationReasons.length||item.row.skip)||mode==='ai'&&!item.aiMapped||mode==='manual'&&!item.row.manual_mapping||mode==='skipped'&&!item.row.skip)return false;
        return [item.row.source,item.target,describeMapping(plan,item.row),item.row.ai?.reason,...item.reasons].some(value=>String(value||'').toLocaleLowerCase().includes(query));
      });
      const pages=Math.max(1,Math.ceil(filteredRows.length/40));state.rowPage=Math.min(state.rowPage||0,pages-1);pager.replaceChildren();
      const cards=[];
      for(const item of filteredRows.slice(state.rowPage*40,(state.rowPage+1)*40)){
        const signature=JSON.stringify([item,rowPathPending(item.row)]),cached=rowCache.get(item.row.source);
        if(cached?.signature===signature&&cached.row===item.row){cached.card.querySelector('.plan-select-row').checked=state.selectedSources.has(item.row.source);cards.push(cached.card);continue;}
        const editorKey=JSON.stringify([item.row.subject_id,Boolean(item.row.skip),item.row.version,item.row.filename,item.row.ai,item.row.recognition]);
        if(cached?.row===item.row&&cached.editorKey===editorKey){cached.card.updateReview(item);cached.signature=signature;cards.push(cached.card);continue;}
        const fragment=el('div'),card=renderPlanRow(fragment,item.row,plan,item,drawBatch,()=>refreshPlan());
        rowCache.set(item.row.source,{signature,editorKey,card,row:item.row});cards.push(card);
      }
      reconcileChildren(rowsHost,cards);
      if(!filteredRows.length)rowsHost.appendChild(hint('没有符合条件的视频，试试其他关键词或状态。'));
      pager.append(pagination({node:el,button,page:state.rowPage+1,pages,summary:filteredRows.length+' 个视频',label:'方案文件分页',
        draft:rowJumpDraft,contextKey:JSON.stringify([task.uuid,state.reviewQuery,state.reviewFilter]),
        onChange:page=>{state.rowPage=page-1;drawRows();}}));selection.disabled=!filteredRows.length;
      drawBatch();setPlanLocked(host,planIsLocked(task.uuid));
    }
    search.oninput=()=>{state.reviewQuery=search.value;state.rowPage=0;drawRows();};filter.onchange=()=>{state.reviewFilter=filter.value;state.rowPage=0;drawRows();};
    bar.append(el('strong','','文件清单'),search,filter,selection);
    host.append(bar,batch,rowsHost,pager);
    refreshPlan=()=>{
      const active=host.ownerDocument.activeElement,anchor=active?.closest('.collection-picker-grid')?active:null;
      const anchorTop=anchor?.getBoundingClientRect().top,viewport=host.closest('#content');
      preserveInteraction(host,()=>{
      // Keep the review session's order while mappings and background previews change.
      items=reviewRows(plan,state.rows,state.pathPreview||state.checked).sort((a,b)=>rowOrder.get(a.row.source)-rowOrder.get(b.row.source));
      heading.querySelector('p').textContent=state.rows.length+' 个视频 · '+items.filter(item=>!item.row.skip&&item.validationReasons.length).length+' 个检查问题 · '+items.filter(item=>item.aiMapped&&!item.row.skip).length+' 个 AI 映射 · '+state.rows.filter(row=>row.skip).length+' 个跳过';
      execute.disabled=state.dirty||!state.checked||Boolean(state.checked.issues?.length);syncPlanAI();drawRows();drawCompanions();
      });
      // A resolved warning can shrink the summary above the focused chapter.
      if(anchor?.isConnected&&viewport)viewport.scrollTop+=anchor.getBoundingClientRect().top-anchorTop;
    };drawRows();
    const companionHost=el('div');host.appendChild(companionHost);
    function drawCompanions(){companionHost.replaceChildren();const companions=(state.pathPreview?.preview||state.checked?.preview||[]).filter(item=>!state.rows.some(row=>row.source===item.source));if(companions.length){const section=el('details','plan-companions');section.appendChild(el('summary','',companions.length+' 个关联字幕 / 音轨映射'));const table=el('table','organizer-preview');for(const item of companions){const tr=el('tr'),path=require('path'),source=path.resolve(item.source).toLowerCase(),owner=state.rows.filter(row=>source.startsWith(path.resolve(path.dirname(row.source),path.parse(row.source).name).toLowerCase()+'.')).sort((a,b)=>b.source.length-a.source.length)[0],pending=owner&&rowPathPending(owner);for(const value of [item.source_label,pending?'正在更新目标…':item.target_label,item.action])tr.appendChild(el('td','',value));table.appendChild(tr);}section.appendChild(table);companionHost.appendChild(section);}}drawCompanions();
  }
  function chooseExtraOwner(plan,sources,apply){
    const subjects=Object.entries({[String(plan.context.subject_id)]:plan.context,...plan.context.subjects}).filter(([id])=>id&&id!=='undefined'&&id!=='null');
    if(subjects.length===1){apply(subjects[0][0]);return;}
    if(!subjects.length){notice('请先关联作品，再归为附加资源');return;}
    if(document.querySelector('dialog.organizer-extra-owner-dialog'))return;
    const selected=new Set(sources),current=new Set(state.rows.filter(row=>selected.has(row.source)).map(row=>String(row.subject_id||'')));
    const dialog=el('dialog','settings-card organizer-extra-owner-dialog'),title=el('h3','','选择附加资源归属');title.id='extra-owner-title';dialog.setAttribute('aria-labelledby',title.id);
    dialog.append(title,hint('将选中的 '+selected.size+' 个文件归为哪部作品的附加资源？'));
    const choices=el('div','collection-choices');
    for(const [id,subject]of subjects)choices.appendChild(button(subject.name+' · '+id+(current.size===1&&current.has(id)?'（当前归属）':''),()=>{dialog.close();if(state.screen==='plan'&&state.plan===plan)apply(id);},'button quiet'));
    dialog.append(choices,button('取消',()=>dialog.close(),'button quiet'));dialog.onclose=()=>dialog.remove();document.body.appendChild(dialog);dialog.showModal();
  }
  function renderPlanRow(host,row,plan,item,onSelection,onChange){
    const card=el('details','plan-review-row'+(item.attention?' needs-attention':'')+(row.skip?' skipped':''));card.open=state.expanded.has(row.source);card.ontoggle=()=>{if(!card.isConnected)return;if(card.open){state.expanded.clear();state.expanded.add(row.source);for(const other of card.parentElement.querySelectorAll('.plan-review-row[open]'))if(other!==card)other.open=false;mountEditor();}else state.expanded.delete(row.source);};
    const summary=el('summary','plan-review-summary');
    card.appendChild(summary);
    function updateReview(next){
    item=next;card.className='plan-review-row'+(item.attention?' needs-attention':'')+(row.skip?' skipped':'');summary.replaceChildren();
    const source=el('span','plan-row-source',require('path').basename(row.source));source.title=row.source;
    const target=el('div','plan-row-destination');target.append(el('strong','plan-row-mapping',describeMapping(plan,row)),el('small','plan-row-target',row.skip?'保持原样':rowPathPending(row)?'正在更新目标…':item.targetLabel));target.title=rowPathPending(row)?'正在更新目标…':item.target||item.reasons.join('；');
    const selectRow=input('','checkbox');selectRow.className='plan-select-row';selectRow.checked=state.selectedSources.has(row.source);selectRow.setAttribute('aria-label','选择 '+require('path').basename(row.source));selectRow.onclick=e=>e.stopPropagation();selectRow.onkeydown=e=>{if(e.key===' ')e.stopPropagation();};selectRow.onchange=()=>{if(selectRow.checked)state.selectedSources.add(row.source);else state.selectedSources.delete(row.source);onSelection();};
    const statusText=row.skip?'已跳过':item.validationReasons.length?'检查问题':item.status;
    const status=el('span','plan-row-status',statusText);status.className+=' '+(item.validationReasons.length?'problem':item.aiMapped?'ai':'');
    if(row.ai)status.title=(row.ai.model||'AI')+' · '+row.ai.confidence+' 置信度 · '+row.ai.reason;
    const actions=el('div','plan-row-quick-actions');actions.dataset.planMutation='';
    if(plan.context.layout==='bangumi'){
      const active=row.category==='extra'&&!row.skip;
      const extra=button(active?'取消附加资源':'归为附加资源',event=>{event.preventDefault();event.stopPropagation();const apply=subjectId=>{state.rows=state.rows.map(current=>current.source===row.source?setExtra(current,!active,subjectId):current);invalid();onChange();};if(active)apply();else chooseExtraOwner(plan,[row.source],apply);},'button quiet small');
      extra.setAttribute('aria-pressed',String(active));actions.appendChild(extra);
    }
    const skip=button(row.skip?'恢复此视频及关联字幕':'跳过此视频及关联字幕',event=>{event.preventDefault();event.stopPropagation();row.skip=!row.skip;invalid();onChange();},'button quiet small');skip.setAttribute('aria-pressed',String(Boolean(row.skip)));actions.appendChild(skip);
    summary.append(selectRow,source,el('span','plan-row-arrow','→'),target,status,actions);
    if(item.attention){const warning=el('small','plan-row-problem',item.reasons[0]);warning.title=item.reasons.join('；');summary.appendChild(warning);}
    const warnings=card.querySelector('.plan-row-warnings');if(warnings){warnings.replaceChildren();for(const reason of item.reasons)warnings.appendChild(el('p','plan-row-warning',reason));}
    }
    card.updateReview=updateReview;updateReview(item);
    function mountEditor(){if(card.dataset.loaded)return;card.dataset.loaded='true';
    const body=el('div','plan-row-editor'),warnings=el('div','plan-row-warnings');for(const reason of item.reasons)warnings.appendChild(el('p','plan-row-warning',reason));body.appendChild(warnings);const paths=fold('识别依据','evidence:'+row.source);const recognition=row.recognition;
    if(recognition){
      const evidence=(recognition.evidence||[]).map(item=>item.text.trim()+' → '+(item.kind==='extra'?'附加资源':item.number));
      if(evidence.length)paths.appendChild(hint('文件名集号依据：'+evidence.join('；')));
      const roles={group:'发布组',group_candidate:'发布组候选',title:'作品名',technical:'技术参数',checksum:'校验值',year:'年份'};
      const excluded=(recognition.fields||[]).map(item=>(roles[item.role]||item.role)+' '+item.text);
      if(excluded.length)paths.appendChild(hint('已排除的元数据：'+excluded.join('；')));
    }
    if(row.ai)body.appendChild(hint((row.ai.model||'AI')+' · '+row.ai.confidence+' 置信度 · '+row.ai.reason));const grid=el('div','organizer-form-grid');
    if(plan.context.layout==='bangumi'){
      const subjects={[String(plan.context.subject_id)]:plan.context,...plan.context.subjects};const sid=String(row.subject_id||(plan.context.requires_subject_assignment?'':plan.context.subject_id));const subject=select([...(plan.context.requires_subject_assignment?[['','请选择归属作品']]:[]),...Object.entries(subjects).map(([id,s])=>[id,s.name])],sid);subject.setAttribute('aria-label','归属作品 '+row.source);subject.onchange=()=>{row.manual_mapping=true;row.subject_id=subject.value;row.episode_id=null;row.episode_ids=[];row.category='unresolved';invalid();onChange();};if(Object.keys(subjects).length>1)grid.appendChild(label('归属作品',subject));
      const types={0:'本篇',1:'特别篇',2:'OP',3:'ED',4:'预告',5:'MAD',6:'其他'};
      const catalog=(subjects[sid]?.episodes||[]).filter(ep=>Number(ep.type)===0||Number(ep.type)===1);
      const chapterTitle=ep=>(types[ep.type]||'其他')+' '+ep.sort+' · '+(ep.name_cn||ep.name||'未命名章节');
      {
        const field=el('div','organizer-field organizer-collection-field'),toolbar=el('div','collection-picker-toolbar'),count=el('span'),choices=el('div','collection-picker-grid');choices.setAttribute('role','group');choices.setAttribute('aria-label','章节或附加资源');
        const checks=[];
        function updateSelection(){const ids=checks.filter(check=>check.checked).map(check=>Number(check.value));row.manual_mapping=true;row.category=ids.length>1?'collection':ids.length===1?'episode':'unresolved';row.episode_id=ids.length===1?ids[0]:null;row.episode_ids=ids.length>1?ids:[];row.collection_selection_initialized=true;updateCount();invalid();onChange();}
        function updateCount(){const selected=new Set((row.category==='collection'?row.episode_ids:row.category==='episode'?[row.episode_id]:[]).map(String));checks.forEach(check=>check.checked=selected.has(check.value));extraCheck.checked=row.category==='extra';count.textContent=row.category==='extra'?'附加资源':'已选 '+checks.filter(check=>check.checked).length+' / '+catalog.length+' 章';}
        toolbar.appendChild(count);
        toolbar.appendChild(button('全选',()=>{checks.forEach(check=>check.checked=true);updateSelection();},'button quiet small'));
        const clear=button('清空',()=>{checks.forEach(check=>check.checked=false);updateSelection();},'button quiet small');
        toolbar.appendChild(clear);
        const extra=el('label','collection-picker-choice'),extraCheck=input('','checkbox');extra.title='附加资源（不匹配章节）';extraCheck.setAttribute('aria-label','附加资源');extraCheck.value='extra';extraCheck.checked=row.category==='extra';extraCheck.onchange=()=>{const enabled=extraCheck.checked;extraCheck.checked=row.category==='extra';const apply=subjectId=>{const updated=setExtra(row,enabled,subjectId);delete row.extra_previous_mapping;Object.assign(row,updated);row.collection_selection_initialized=true;updateCount();invalid();onChange();};if(enabled)chooseExtraOwner(plan,[row.source],apply);else apply();};extra.append(extraCheck,el('span','','EX'));choices.appendChild(extra);
        const selected=new Set((row.category==='extra'?[]:row.category==='collection'?(row.episode_ids||[]):[row.episode_id]).filter(id=>id!=null).map(String));
        for(const ep of catalog){const choice=el('label','collection-picker-choice'),check=input('','checkbox'),title=chapterTitle(ep);choice.title=title;check.setAttribute('aria-label',title);check.value=String(ep.id);check.checked=selected.has(check.value);check.onchange=updateSelection;checks.push(check);const prefix=({0:'',1:'SP',2:'OP',3:'ED',4:'PV',5:'MAD',6:'其他'})[ep.type]??'其他';choice.append(check,el('span','',prefix+ep.sort));choices.appendChild(choice);}
        updateCount();field.append(toolbar,choices);if(!catalog.length)field.appendChild(hint('当前条目暂无章节，请先载入章节。'));grid.appendChild(field);
      }
    }else for(const [key,title]of [['season','季号'],['episode','集号']]){const control=input(row[key],'number');control.min=key==='season'?0:1;control.oninput=()=>{row[key]=control.value===''?null:Number(control.value);invalid();};grid.appendChild(label(title,control));}
    body.appendChild(grid);
    const naming=fold('命名选项','naming:'+row.source,Boolean(row.version||row.filename)),names=el('div','organizer-form-grid');
    for(const [key,title]of [['version','版本标识'],['filename','自定义标题（自动补发布组和扩展名）']]){const control=input(row[key]);control.oninput=()=>{row.manual_mapping=true;row[key]=control.value;invalid();};names.appendChild(label(title,control));}naming.appendChild(names);body.appendChild(naming);if(paths.children.length>1)body.appendChild(paths);card.appendChild(body);setPlanLocked(container(),planIsLocked(state.selected?.uuid));}
    if(card.open)mountEditor();host.appendChild(card);return card;
  }
  function renderConfig(host){
    const config=state.config,form=el('form','settings-card organizer-form'),changes={};form.onsubmit=e=>e.preventDefault();form.appendChild(el('h3','','整理设置'));const groups=[['媒体库路径',[['anime_path','动画剧集目录'],['anime_movie_path','动画电影目录'],['bangumi_path','其他剧集目录'],['movie_path','其他电影目录']]],['识别与执行',[['mode','文件处理方式'],['api_key','TMDB API 密钥'],['episode_offset','跨季集数偏移']]],['AI 识别',[['ai_enabled','启用 AI'],['ai_provider','AI 提供商'],['ai_confidence_threshold','置信度阈值'],['ai_api_key','OpenAI 兼容 API 密钥'],['ai_base_url','API 地址'],['ai_model','模型'],['openai_output_format','输出格式'],['gemini_api_key','Gemini API 密钥'],['gemini_base_url','Gemini API 地址'],['gemini_model','Gemini 模型'],['ai_auto_save','保存 AI 分析']]]];
    for(const [title,fields]of groups){const section=fold(title,'config:'+title,title==='媒体库路径');form.appendChild(section);const grid=el('div','organizer-form-grid');for(const [key,text]of fields){let control;
      const options={mode:[['链接','硬链接'],['复制','复制'],['剪切','移动']],ai_provider:[['openai','OpenAI 兼容'],['gemini','Gemini']],ai_confidence_threshold:[['High','High'],['Medium','Medium'],['Low','Low']],openai_output_format:[['function_calling','Function Calling'],['json_object','JSON Object'],['structured_output','Structured Output'],['text','Text']]};
      if(options[key])control=select(options[key],config[key]);else if(typeof config[key]==='boolean'){control=input('','checkbox');control.checked=config[key];}else control=input(config[key],key.includes('api_key')?'password':typeof config[key]==='number'?'number':'text');control.onchange=()=>{changes[key]=control.type==='checkbox'?control.checked:control.type==='number'?Number(control.value):control.value;};grid.appendChild(label(text,control));}section.appendChild(grid);}
    const deepseek=fold('AI · 方案辅助映射','config:deepseek');form.appendChild(deepseek);deepseek.append(hint('在待审核方案里手动调用，独立于上方旧版 AI 开关。GLM-5.3 系列使用低强度思考，GLM-4-Flash 为免费备选。'));
    const nativeModel=select([['glm-5.3-flash','GLM-5.3-Flash'],['glm-5.3-flashx','GLM-5.3-FlashX'],['glm-4-flash-250414','GLM-4-Flash'],['deepseek-flash','DeepSeek']],config.plan_ai_model||'deepseek-flash');nativeModel.onchange=()=>changes.plan_ai_model=nativeModel.value;deepseek.appendChild(label('默认方案辅助模型',nativeModel));
    const deepseekKey=input('','password');deepseekKey.autocomplete='new-password';deepseekKey.placeholder=config.deepseek_key_configured?'已保存密钥，留空保持原值':'填写 DeepSeek API Key';deepseekKey.onchange=()=>{changes.deepseek_api_key=deepseekKey.value.trim();};deepseek.appendChild(label('DeepSeek API Key（仅本机保存）',deepseekKey));
    const glmKey=input('','password');glmKey.autocomplete='new-password';glmKey.placeholder=config.bigmodel_key_configured?'已保存密钥，留空保持原值':'填写智谱 API Key';glmKey.onchange=()=>{changes.bigmodel_api_key=glmKey.value.trim();};deepseek.appendChild(label('智谱 API Key（仅本机保存）',glmKey));
    if(config.glm_gift_expires)deepseek.appendChild(hint('赠送模型到期检查：'+config.glm_gift_expires+'。到期后阻止调用，请改选免费模型。额度余额需在智谱平台查看。'));
    const history=el('div');
    deepseek.append(button('查看最近 AI 调用记录',guarded(async()=>{
      const records=await action('deepseek-history',{});
      history.replaceChildren();
      const timeoutLabels={connect_timeout:'连接超时',response_timeout:'响应超时',request_timeout:'请求超时'};
      for(const run of records){
        const status=run.state==='completed'?'完成':run.state==='failed'?'失败':run.state==='cancelled'?'已取消':'未完成';
        const timeouts=[...new Set(run.attempts.map(attempt=>timeoutLabels[attempt.error]).filter(Boolean))];
        const usage=run.attempts.some(attempt=>attempt.input_tokens===undefined)?' · 部分请求未返回用量，实际费用以账单为准':'';
        history.appendChild(hint([run.time,status,...timeouts,run.files+' 个文件',run.attempts.length+' 次请求',
          '已知用量按高峰单价估算 ¥'+Number(run.estimated_cny||0).toFixed(4)+usage].join(' · ')));
      }
      if(!records.length)history.appendChild(hint('暂无调用记录'));
    }),'button quiet'),history);
    form.append(hint('设置对后续识别生效，已生成的方案保留创建时的处理方式。'),button('保存整理设置',guarded(async()=>{await action('save-config',{changes});Object.assign(config,changes);if('deepseek_api_key' in changes){config.deepseek_key_configured=Boolean(changes.deepseek_api_key);config.deepseek_api_key='';delete changes.deepseek_api_key;deepseekKey.value='';deepseekKey.placeholder=config.deepseek_key_configured?'已保存密钥，留空保持原值':'填写 DeepSeek API Key';}if('bigmodel_api_key' in changes){config.bigmodel_key_configured=Boolean(changes.bigmodel_api_key);config.bigmodel_api_key='';delete changes.bigmodel_api_key;glmKey.value='';glmKey.placeholder=config.bigmodel_key_configured?'已保存密钥，留空保持原值':'填写智谱 API Key';}if(changes.plan_ai_model)state.aiModel=changes.plan_ai_model;notice('整理设置已保存');}),'button primary'));host.appendChild(form);
  }
  async function preload(){if(state.loaded)return;try{await refresh({preload:true});}catch(error){if(isActive())notice(error.message);}}
  async function openTask(id){
    await load();
    if(!isActive())return;
    const task=state.tasks.find(task=>task.uuid===id);
    if(!task)throw Error('该整理任务已移除');
    if(task.plan_state==='pending')return openPlan(task);
    state.selected=task;state.screen='edit';render();
  }
  function findWork(work){
    workScope=recordScope(work);state.query=workScope.subjectId||workScope.name;
    state.filter='all';state.page=0;state.screen='tasks';state.selected=null;
  }
  return {render,refresh,suspend,preload,openTask,findWork};
}
module.exports={create};
