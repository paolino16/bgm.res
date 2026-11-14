'use strict';
const path=require('node:path');
const {normalized}=require('./rename-binding-core.cjs');
const {preserveInteraction}=require('./ui-regions.cjs');

function mount({host,node,button,action,complete,notice,setBusy}){
  const card=node('details','subtitle-import-compact');card.append(node('summary','','从已有视频版本复用字幕'));host.append(card);
  const body=node('div');card.append(body);
  let context,inventory,locked=false,working=false,sourceId='',targetId='',plan=null,error='',overwrite=false;
  function request(){
    const versions=context?.versions||[],source=versions.find(v=>v.id===sourceId),target=versions.find(v=>v.id===targetId);
    return {ids:context.tasks.map(t=>t.id),videos:context.tasks.flatMap(t=>t.files),chapters:context.chapters,
      source_videos:source?.videos,target_videos:target?.videos,overwrite};
  }
  async function run(fn){working=true;error='';setBusy(true);draw();try{await fn();}catch(e){error=e.message;}finally{working=false;setBusy(false);draw();}}
  function draw(){preserveInteraction(body,drawContents);}
  function drawContents(){
    body.replaceChildren();
    body.append(node('p','inline-note','按已确认的正片章节整季复制外挂字幕并改名；同名字幕可预览后选择覆盖，其他外挂保留。请抽查新片源的时间轴。'));
    const versions=context?.versions||[],external=new Set((inventory?.groups||[]).flatMap(g=>g.videos.map(normalized)));
    const sources=versions.filter(v=>v.videos.some(file=>external.has(normalized(file))));
    if(!sources.some(v=>v.id===sourceId))sourceId=sources[0]?.id||'';
    if(!versions.some(v=>v.id===targetId&&v.id!==sourceId))targetId=versions.find(v=>v.id!==sourceId)?.id||'';
    if(versions.length<2||!sources.length){body.append(node('p','inline-note',!context?'正在读取视频版本…':versions.length<2?'需要至少两个已确认章节的视频版本，先将新版本整理入库。':'已有版本没有可复用的外挂字幕；内封字幕需先提取。'));return;}
    const controls=node('div','organizer-form-grid subtitle-reuse-form');
    function select(label,items,value,change){
      const field=node('label','organizer-field'),input=node('select');input.setAttribute('aria-label',label);
      for(const v of items)input.add(new Option(v.label+' · '+v.videos.length+' 个视频',v.id));
      input.value=value;input.disabled=locked||working;input.onchange=()=>{change(input.value);overwrite=false;plan=null;error='';draw();};
      input.title=items.find(v=>v.id===value)?.folder||'';
      field.append(node('span','',label),input);controls.append(field);
    }
    select('来源视频版本',sources,sourceId,value=>{sourceId=value;});
    select('目标视频版本',versions.filter(v=>v.id!==sourceId),targetId,value=>{targetId=value;});
    body.append(controls);
    const actions=node('div','organizer-actions'),preview=button(working?'正在处理…':'预览整季复用',()=>run(async()=>{plan=await action('subtitle-reuse-preview',request());}),'button small');
    preview.disabled=locked||working||!sourceId||!targetId;actions.append(preview);body.append(actions);
    if(error){const message=node('p','subtitle-feedback error',error);message.setAttribute('role','alert');body.append(message);}
    if(!plan)return;
    if(plan.conflicts?.length){
      const label=node('label','organizer-inline-check'),check=node('input');check.type='checkbox';check.checked=overwrite;check.disabled=locked||working;check.setAttribute('aria-label','覆盖目标同名字幕');check.onchange=()=>{overwrite=check.checked;plan=null;return run(async()=>{plan=await action('subtitle-reuse-preview',request());});};label.append(check,node('span','','覆盖目标同名字幕（旧文件移入回收站）'));body.append(label);
      const conflicts=node('details','subtitle-match-details');conflicts.append(node('summary','','同名冲突 · '+plan.conflicts.length+' 份字幕'));for(const item of plan.conflicts)conflicts.append(node('p','inline-note',item.chapter+' · '+path.basename(item.target)));body.append(conflicts);
    }
    const summary=node('p','inline-note','将复制 '+plan.rows.length+' 份字幕，覆盖 '+plan.matched+' 集；跳过 '+plan.skipped.filter(row=>!row.partial).length+' 集。'+(plan.skipped.some(row=>row.partial)?'另有 '+plan.skipped.filter(row=>row.partial).length+' 集仅跳过同名文件。':'')+(overwrite?'将覆盖 '+(plan.conflicts?.length||0)+' 份同名字幕。':''));summary.setAttribute('role','status');body.append(summary);
    const details=node('details','subtitle-match-details');details.append(node('summary','','查看章节与跳过原因'));
    for(const row of plan.rows){const line=node('div','subtitle-version-file');line.append(node('span','',row.chapter+' · '+path.basename(row.source)),node('small','',path.basename(row.target)));line.title=row.source+' → '+row.target;details.append(line);}
    for(const row of plan.skipped)details.append(node('p','inline-note',row.chapter+' · 跳过：'+row.reason));
    body.append(details);
    const execute=button(overwrite?'确认覆盖并复制字幕':'确认并复制字幕',()=>run(async()=>{const result=await action('subtitle-reuse-execute',{...request(),token:plan.token});plan=null;await complete();notice('已复制 '+result.count+' 份字幕，跳过 '+result.skipped+' 集'+(result.warning?'；'+result.warning:''));}),'button primary small');
    execute.disabled=locked||working||!plan.rows.length;body.append(execute);
  }
  return {open(){card.open=true;draw();card.scrollIntoView?.({block:'nearest'});},render(nextContext,nextInventory,busy){context=nextContext;inventory=nextInventory;locked=Boolean(busy||inventory?.pending);draw();}};
}
module.exports={mount};
