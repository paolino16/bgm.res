// Sole-task works disappear with the task; shared works are rebuilt from remaining records.
const taskKey=value=>String(value||'').replace(/\.json$/,'');
function removedWorks(data,taskId){return Object.entries(data).filter(([key,work])=>{
  const files=work?.RenameBinding?.files||[];
  return /^WorkSaveNo\d+$/.test(key)&&files.length>0&&files.every(file=>taskKey(file.taskId)===taskKey(taskId));
}).map(([key])=>key);}
function needsTaskRefresh(group,previous,taskId){
  if(!taskId)return true;
  if(Array.isArray(taskId))return taskId.some(id=>needsTaskRefresh(group,previous,id));
  return [...(group.files||[]),...(previous?.RenameBinding?.files||[])].some(file=>[file.taskId,...(file.parentTaskIds||[])].some(id=>taskKey(id)===taskKey(taskId)));
}
function supersededWorks(data,groups,taskIds){
  const subjects=new Set(groups.map(group=>String(group.id)));
  // A full reconciliation has no explicit changed-task list. In that case all
  // tasks present in the canonical records are in scope, allowing old subject
  // bindings from a re-recognized task to be repaired on startup.
  const scoped=taskIds==null?groups.flatMap(group=>(group.files||[]).map(file=>file.taskId)):taskIds;
  const tasks=new Set(scoped.map(taskKey));
  return Object.entries(data).filter(([key,work])=>{
    const files=work?.RenameBinding?.files||[];
    return /^WorkSaveNo\d+$/.test(key)&&!subjects.has(String(work.bgmID))&&files.length>0&&files.every(file=>tasks.has(taskKey(file.taskId)));
  }).map(([key])=>key);
}
module.exports={removedWorks,needsTaskRefresh,supersededWorks};
