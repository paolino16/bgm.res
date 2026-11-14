// Isolated organizer UI: mocked IPC, no access to the user's records or media.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),out=path.join(root,'.desktop','task-deletion-ui-qa');
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'profile'));app.disableHardwareAcceleration();app.commandLine.appendSwitch('force-device-scale-factor','1');
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1150,height:900,webPreferences:{nodeIntegration:true,contextIsolation:false,offscreen:true}});
 const run=code=>win.webContents.executeJavaScript(code),pause=()=>new Promise(resolve=>setTimeout(resolve,180));
 const checks=[];
 async function check(name,code){assert.equal(await run(code),true,name);checks.push(name);}
 const styles=['library-desktop.css','library-themes.css','library-polish.css','library-chrome.css'].map(name=>`<link rel="stylesheet" href="../includes/${name}">`).join('');
 const html=path.join(out,'fixture.html');
 fs.writeFileSync(html,`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>删除任务验证</title>${styles.replaceAll('../includes/','../../includes/')}<body data-theme="codex-dark" data-view="organizer"><main id="content" style="position:static;margin:0;padding:28px;height:100vh;overflow:auto"></main></body></html>`);
 try{
  await win.loadFile(html);
  await run(`
   window.calls=[];window.messages=[];window.jobs=new Map();window.sequence=0;window.failPreview=false;window.failDelete=false;window.emptyPreview=false;window.delayPreview=false;
   window.appearance=require(${JSON.stringify(path.join(root,'js','desktop-appearance.cjs'))});appearance.applyTheme(document,'codex-dark');
   const task={uuid:'fixture',name:'异国日记 · 字幕组版本',path:'D:/ANIME/TV-origin',download_title:'[LoliHouse][Ikoku Nikki]',source_file_count:12,plan_state:'completed',layout:'bangumi',source:'ani-rss-finalized'};
   const ipc={invoke:async(channel,payload)=>{
    if(channel==='library:organize')return {tasks:[task,{...task,uuid:'tracking',name:'追番样例',source:'ani-rss'}],jobs:[]};
    if(channel==='organizer:job'){const job=jobs.get(payload);return job.pendingPolls-->0?{...job,state:'running'}:job;}
    if(channel==='organizer:action'){
     calls.push(payload);const options=payload.body;
     const result=payload.action==='delete-task-preview'?{id:task.uuid,name:task.name,source:task.path,delete_outputs:options.delete_outputs,delete_sources:options.delete_sources===true,token:'fixture-token',source_count:options.delete_sources?1:0,trash_count:(options.delete_outputs?1:0)+(options.delete_sources?1:0),keep_count:1,cleanup_roots:[],rows:[{path:'D:/ANIME/TV-media/异国日记 (2026)/异国日记 EP01 [LoliHouse&喵萌奶茶屋].mkv',kind:'output',action:'trash',reason:options.delete_outputs?'移入回收站':'保留输出文件'},...(options.delete_sources?[{path:task.path+'/Season 1/[LoliHouse&喵萌奶茶屋] 异国日记 (2026) S01E01.mkv',kind:'source',action:'trash',reason:'移入回收站'}]:[])]}:{message:'模拟删除完成'};
     if(emptyPreview&&payload.action==='delete-task-preview'){result.rows=[];result.trash_count=0;result.source_count=0;result.keep_count=0;}else if(payload.action==='delete-task-preview')result.rows.push({path:'D:/shared.mkv',kind:'output',action:'keep',reason:'其他任务共用，保留'});if(delayPreview&&payload.action==='delete-task-preview')await new Promise(resolve=>window.resolvePreview=resolve);const id=String(++sequence);jobs.set(id,{id,action:payload.action,pendingPolls:payload.action==='delete-task-preview'?2:0,state:(failPreview&&payload.action==='delete-task-preview')||(failDelete&&payload.action==='delete-task')?'failed':'completed',error:'预览失败，请重试',result});return {job_id:id};
    }throw Error(channel);
   }};
   const node=(tag,cls,text)=>{const el=document.createElement(tag);if(cls)el.className=cls;if(text!==undefined)el.textContent=text;return el;};
   const button=(text,click,cls)=>{const el=node('button',cls||'button small',text);el.onclick=click;require(${JSON.stringify(path.join(root,'js','desktop-chrome.cjs'))}).decorateButton(el,text);return el;};
   const ui=require(${JSON.stringify(path.join(root,'js','organizer-desktop.cjs'))}).create({ipc,node,button,notice:text=>messages.push(text),setHeader:()=>{},container:()=>document.querySelector('#content'),isActive:()=>true});
   ui.render();window.ui=ui;
   window.clickText=text=>[...document.querySelectorAll('button')].find(button=>button.textContent===text).click();
   void 0;
  `);await pause();
  await check('shows the task type only in the directory metadata',`[...document.querySelectorAll('.organizer-task > .inline-note')].map(row=>row.textContent).join('|')==='条目目录 · 正式|条目目录 · 追番' && [...document.querySelectorAll('.organizer-task-heading')].every(row=>row.children.length===2)`);
  await run(`const search=document.querySelector('[aria-label="搜索整理任务"]');search.value='正式';search.dispatchEvent(new Event('input'));void 0;`);
  await check('completed flat download shows the source package and its save directory',`[...document.querySelector('.organizer-path').children].map(row=>row.textContent).join('|')==='来源 · [LoliHouse][Ikoku Nikki]（12 个文件）|保存目录 · D:/ANIME/TV-origin'`);
  await run(`
   window.backgroundMutations=0;window.backgroundNode=document.createElement('p');backgroundNode.textContent='已有任务提示';
   const jobsHost=document.querySelector('[data-jobs]');jobsHost.appendChild(backgroundNode);
   window.backgroundObserver=new MutationObserver(records=>{backgroundMutations+=records.filter(record=>record.addedNodes.length||record.removedNodes.length||record.type==='characterData').length;});
   backgroundObserver.observe(jobsHost,{childList:true,subtree:true,characterData:true});
  `);
  await run(`clickText('删除记录及输出')`);await pause();
  await check('opens modal over task list with outputs only',`document.querySelector('dialog').open && document.querySelector('#content').dataset.organizerScreen==='tasks' && calls.at(-1).body.delete_outputs===true && calls.at(-1).body.delete_sources===false && !document.querySelector('dialog input').checked`);
  await check('preview polling leaves background feedback untouched',`backgroundMutations===0 && backgroundNode.isConnected && !document.querySelector('[data-jobs]').textContent.includes('预览删除范围')`);
  await check('lists trash files and discloses protected files separately',`document.querySelectorAll('.organizer-delete-files li').length===1 && !document.querySelector('.organizer-delete-files').textContent.includes('shared.mkv') && document.querySelector('.organizer-delete-kept').textContent.includes('其他任务共用')`);
  await check('warns that task deletion can remove the screenshot management entry',`document.querySelector('dialog').textContent.includes('任务记录级删除') && document.querySelector('dialog').textContent.includes('截图文件不会删除') && document.querySelector('dialog').textContent.includes('可能无法从该作品页管理')`);
  await check('cancel receives initial keyboard focus',`document.activeElement.textContent==='取消'`);
  await run(`clickText('取消')`);await pause();
  await check('cancel never submits deletion',`!document.querySelector('dialog') && !calls.some(call=>call.action==='delete-task')`);
  await check('task row has one icon-only delete action',`document.querySelectorAll('.organizer-task button[data-ui-icon=trash]').length===1 && document.querySelector('.organizer-task button[data-ui-icon=trash]').hasAttribute('data-icon-only')`);
  await run(`clickText('删除记录及输出')`);await pause();
  await run(`failPreview=true;document.querySelector('dialog input').click()`);await pause();
  await check('preview error blocks confirmation and supports retry',`document.querySelector('dialog [role=alert]').textContent.includes('预览失败') && [...document.querySelectorAll('dialog button')].find(b=>b.textContent==='确认删除').disabled`);
  await check('preview errors stay inside dialog without background notices',`backgroundMutations===0 && backgroundNode.isConnected && messages.length===0 && !document.querySelector('[data-jobs] .job-failure')`);
  await run(`failPreview=false;clickText('重新获取清单')`);await pause();
  await check('original deletion includes both scopes',`calls.at(-1).body.delete_sources===true && calls.at(-1).body.delete_outputs===true && document.querySelectorAll('.organizer-delete-files li').length===2 && document.querySelector('dialog').textContent.includes('可能不再有可用副本')`);
  await run(`document.querySelector('dialog input').click()`);await pause();
  await check('unchecking originals refreshes output-only scope',`calls.at(-1).body.delete_sources===false && document.querySelectorAll('.organizer-delete-files li').length===1`);
  await run(`document.querySelector('dialog input').click()`);await pause();
  for(const [theme,width]of [['codex-dark',1150],['codex-light',760],['codex-light',420]]){
   win.setSize(width,900);await run(`appearance.applyTheme(document,${JSON.stringify(theme)});void 0;`);await pause();
   await check(theme+' '+width+' has no horizontal overflow',`document.documentElement.scrollWidth<=innerWidth && document.querySelector('dialog').scrollWidth<=document.querySelector('dialog').clientWidth`);
   fs.writeFileSync(path.join(out,theme+'-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  await run(`failDelete=true;clickText('确认删除')`);await pause();
  await check('execution error stays in modal and requires fresh preview',`document.querySelector('dialog').open && [...document.querySelectorAll('dialog button')].find(b=>b.textContent==='确认删除').disabled && ![...document.querySelectorAll('dialog button')].find(b=>b.textContent==='重新获取清单').hidden`);
  await check('execution failures and option changes do not repaint background',`backgroundMutations===0 && backgroundNode.isConnected && messages.length===0`);
  await run(`backgroundObserver.disconnect();failDelete=false;clickText('重新获取清单')`);await pause();
  await run(`clickText('确认删除');clickText('正在删除…')`);await pause();
  await check('confirmation submits reviewed token exactly once per attempt',`calls.filter(call=>call.action==='delete-task').length===2 && calls.filter(call=>call.action==='delete-task').every(call=>call.body.token==='fixture-token'&&call.body.delete_sources===true&&call.body.delete_outputs===true) && !document.querySelector('dialog')`);
  await run(`emptyPreview=true;clickText('删除记录及输出')`);await pause();
  await check('zero files shows concise record-only confirmation',`document.querySelector('dialog').textContent.includes('没有需要回收的文件，仅删除记录') && !document.querySelector('dialog ul') && !document.querySelector('dialog details')`);
  fs.writeFileSync(path.join(out,'empty.png'),(await win.webContents.capturePage()).toPNG());
  await win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});await win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});await pause();
  await check('Escape dismisses confirmation',`!document.querySelector('dialog')`);
  await run(`emptyPreview=false;delayPreview=true;clickText('删除记录及输出')`);await pause();
  await check('loading preview blocks confirmation',`document.querySelector('[aria-busy=true]')!==null && [...document.querySelectorAll('dialog button')].find(b=>b.textContent==='确认删除').disabled`);
  await run(`clickText('取消');resolvePreview()`);await pause();
  await check('late preview cannot reopen canceled modal',`!document.querySelector('dialog') && calls.filter(call=>call.action==='delete-task').length===2`);
  await run(`delayPreview=false;failPreview=true;clickText('删除记录及输出')`);await pause();
  await run(`clickText('取消');ui.render()`);await pause();
  await check('dialog job failures do not leak into background after rerender',`!document.querySelector('[data-jobs] .job-failure') && !document.querySelector('[data-jobs]').textContent.includes('预览删除范围')`);
  fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({checks},null,2));console.log(JSON.stringify({checks}));
 }catch(error){console.error(error);process.exitCode=1;}finally{win.destroy();app.exit(process.exitCode||0);}
});
