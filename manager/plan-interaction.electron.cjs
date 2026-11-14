// Isolated renderer regression; no live library or organizer engine is used.
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),out=path.join(root,'.desktop/plan-interaction-qa');
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'profile'));app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1200,height:850,webPreferences:{nodeIntegration:true,contextIsolation:false,offscreen:true}}),js=code=>win.webContents.executeJavaScript(code);
 try{
  const html=fs.readFileSync(path.join(root,'desktop.html'),'utf8').replace('<script src="js/library-desktop.cjs"></script>','').replace('<head>','<head><base href="'+require('url').pathToFileURL(root+path.sep).href+'">');
  const fixture=path.join(out,'fixture.html');fs.writeFileSync(fixture,html);await win.loadFile(fixture);
  await js(`
   function node(tag,cls='',text=''){const el=document.createElement(tag);el.className=cls;el.textContent=text;return el;}
   function button(text,onclick,cls='button small'){const el=node('button',cls,text);el.type='button';el.onclick=onclick;if(['归为附加资源','取消附加资源'].includes(text))require(${JSON.stringify(path.join(root,'js/desktop-chrome.cjs'))}).decorateButton(el,text);return el;}
   const appearance=require(${JSON.stringify(path.join(root,'js/desktop-appearance.cjs'))});appearance.applyTheme(document,'codex-dark');
   const content=document.querySelector('#content');content.replaceChildren();document.querySelector('#toolbar').hidden=true;
   const task={uuid:'qa',name:'方案交互验证',path:'D:/fixture',plan_state:'pending'};
   const rows=Array.from({length:25},(_,i)=>({source:'D:/fixture/'+String(i+1).padStart(2,'0')+'.mkv',subject_id:'1',category:'episode',episode_id:1}));
   rows[12].ai={confidence:'Medium',reason:'需手动核对'};
   const preview=rows.map(row=>({source:row.source,target:'D:/library/'+row.source.split('/').pop(),target_label:'原目标'}));
   const plan={state:'pending',revision:'r1',mode:'复制',root:task.path,context:{layout:'bangumi',subject_id:'1',name:task.name,episodes:Array.from({length:70},(_,i)=>({id:i+1,type:0,sort:i+1,name:'章节 '+(i+1)}))},rows,review:{issues:[],preview,token:'qa'}};
   window.qaPlan=plan;const jobs=new Map();let seq=0;window.requests=[];window.failPreview=false;window.messages=[];
   const ipc={async invoke(channel,body){if(channel==='library:organize')return {tasks:[task],jobs:[]};if(channel==='organizer:job')return jobs.get(body);if(channel==='organizer:action'){requests.push(JSON.parse(JSON.stringify(body)));const id=String(++seq);const result=body.action==='plan'?plan:{issues:[],preview:body.body.rows.map(row=>({source:row.source,target:'D:/library/changed.mkv',target_label:row.category==='extra'?'附加资源目标':'更新目标'})),token:'qa'};if(body.action==='check'&&body.body.save_draft){plan.draft_rows=JSON.parse(JSON.stringify(body.body.rows));plan.review=result;}const job={id,state:body.body.preview_only?'running':'completed',result};jobs.set(id,job);if(body.body.preview_only)setTimeout(()=>{job.state=failPreview?'failed':'completed';job.error='模拟保存失败';},180);return {job_id:id};}throw Error(channel);}};
   const ui=require(${JSON.stringify(path.join(root,'js/organizer-desktop.cjs'))}).create({ipc,node,button,notice:message=>messages.push(message),setHeader:()=>{},container:()=>content,isActive:()=>true});
   ui.render();void 0;
  `);
  const pause=()=>js('new Promise(resolve=>setTimeout(resolve,500))');await pause();
  await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='审核文件方案').click()`);await pause();
  assert.equal(await js(`document.querySelectorAll('button[aria-label^="接受 AI 映射"]').length===0&&[...document.querySelectorAll('.plan-review-row')].some(card=>card.querySelector('.plan-row-status').textContent==='AI 映射'&&card.querySelector('.plan-row-status').title.includes('需手动核对'))`),true,'AI mappings are labeled with their reason and need no separate acceptance');
  for(const width of [1200,760]){
   win.setSize(width,850);
   await js(`window.card=document.querySelector('.plan-review-row');card.open=true;window.order=[...document.querySelectorAll('.plan-row-source')].map(el=>el.textContent);`);await pause();
   await js(`window.grid=card.querySelector('.collection-picker-grid');window.check=grid.querySelector('input[value="2"]');check.scrollIntoView({block:'center'});check.focus({preventScroll:true});window.scrollBefore=content.scrollTop;window.topBefore=check.getBoundingClientRect().top;check.click();`);
   assert.equal(await js(`check.isConnected&&grid===card.querySelector('.collection-picker-grid')&&document.activeElement===check&&Math.abs(check.getBoundingClientRect().top-topBefore)<1`),true,'immediate click preserves editor, focus and scroll');
   await pause();
   assert.equal(await js(`check.isConnected&&grid===card.querySelector('.collection-picker-grid')&&document.activeElement===check&&Math.abs(check.getBoundingClientRect().top-topBefore)<1&&JSON.stringify(order)===JSON.stringify([...document.querySelectorAll('.plan-row-source')].map(el=>el.textContent))`),true,'background preview preserves checkbox position, focus and row order');
   await js(`grid.querySelector('input[value="extra"]').click()`);await pause();
   assert.equal(await js(`grid.isConnected&&grid.querySelector('input[value="extra"]').checked&&![...grid.querySelectorAll('input:not([value="extra"])')].some(el=>el.checked)&&card.textContent.includes('附加资源目标')`),true,'extra clears chapters without replacing grid');
   await js(`grid.querySelector('input[value="3"]').click()`);await pause();
   assert.equal(await js(`!grid.querySelector('input[value="extra"]').checked&&grid.querySelector('input[value="3"]').checked&&card.querySelector('.collection-picker-toolbar').textContent.includes('已选 1')`),true,'chapter replaces extra and updates count');
   fs.writeFileSync(path.join(out,'review-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  await js(`window.beforeBatch=requests.length;window.batchSources=[...document.querySelectorAll('.plan-row-source')].slice(1,3).map(el=>el.textContent);[...document.querySelectorAll('.plan-select-row')].slice(1,3).forEach(el=>el.click());[...document.querySelectorAll('.plan-batch-actions button')].find(b=>b.textContent==='归为附加资源').click()`);
  assert.equal(await js(`batchSources.every(source=>[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===source).querySelector('.plan-row-mapping').textContent.includes('附加资源'))`),true,'bulk extra changes selected summaries immediately');
  await pause();
  assert.equal(await js(`batchSources.every(source=>{const card=[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===source);return card.querySelector('.plan-row-status').textContent==='已人工调整';})&&!document.querySelector('[data-execute]').disabled`),true,'manual extra is immediately marked as adjusted without another confirmation');
  assert.equal(await js(`requests.slice(beforeBatch).some(r=>r.action==='check'&&r.body.preview_only&&r.body.save_draft&&r.body.rows.filter(row=>row.category==='extra').length===2)`),true,'bulk decisions automatically save and validate');
  await js(`[...document.querySelectorAll('button')].find(b=>b.textContent==='← 返回整理任务').click();[...document.querySelectorAll('button')].find(b=>b.textContent==='审核文件方案').click()`);await pause();
  assert.equal(await js(`batchSources.every(source=>[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===source).querySelector('.plan-row-mapping').textContent.includes('附加资源'))`),true,'bulk extras survive reopening the plan');
  await js(`{window.quickSource=document.querySelectorAll('.plan-row-source')[3].textContent;const card=[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource);card.open=false;card.querySelector('.plan-row-quick-actions button[data-ui-icon="extras"]').click();}`);await pause();
  assert.equal(await js(`(()=>{const card=[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource),button=card.querySelector('.plan-row-quick-actions button[data-ui-icon="undo"]');return !card.open&&card.querySelector('.plan-row-mapping').textContent.includes('附加资源')&&button.hasAttribute('data-icon-only')&&button.getAttribute('aria-pressed')==='true';})()`),true,'collapsed row offers icon shortcut without opening editor');
  await js(`{const card=[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource);card.querySelector('.plan-row-quick-actions button[data-ui-icon="undo"]').click();}`);await pause();
  assert.equal(await js(`(()=>{const card=[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource);return !card.open&&card.querySelector('.plan-row-mapping').textContent.includes('本篇 1')&&card.querySelector('.plan-row-quick-actions button[data-ui-icon="extras"]').getAttribute('aria-pressed')==='false';})()`),true,'cancel extra restores previous chapter selection');
  await js(`qaPlan.context.subjects={'2':{name:'关联 OVA',episodes:[{id:101,type:0,sort:1,name:'OVA'}]}};window.ownerBefore=requests.length;[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource).querySelector('.plan-row-quick-actions button[data-ui-icon="extras"]').click()`);await pause();
  assert.equal(await js(`document.querySelector('.organizer-extra-owner-dialog').open&&requests.length===ownerBefore`),true,'multi-subject quick action requires an owner before changing draft');
  fs.writeFileSync(path.join(out,'extra-owner.png'),(await win.webContents.capturePage()).toPNG());
  await js(`[...document.querySelectorAll('.organizer-extra-owner-dialog button')].find(b=>b.textContent==='取消').click()`);await pause();
  assert.equal(await js(`requests.length===ownerBefore&&[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource).querySelector('.plan-row-mapping').textContent.includes('本篇 1')`),true,'canceling owner selection leaves the mapping unchanged');
  await js(`[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource).querySelector('.plan-row-quick-actions button[data-ui-icon="extras"]').click();[...document.querySelectorAll('.organizer-extra-owner-dialog button')].find(b=>b.textContent.includes('关联 OVA')).click()`);await pause();
  assert.equal(await js(`!document.querySelector('.organizer-extra-owner-dialog')&&[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource).querySelector('.plan-row-mapping').textContent==='关联 OVA · 附加资源'&&requests.at(-1).body.rows.some(row=>row.source.endsWith(quickSource)&&row.subject_id==='2'&&row.category==='extra')`),true,'choosing an owner immediately applies and saves the extra');
  await js(`[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource).querySelector('.plan-row-quick-actions button[data-ui-icon="undo"]').click()`);await pause();
  assert.equal(await js(`[...document.querySelectorAll('.plan-review-row')].find(card=>card.querySelector('.plan-row-source').textContent===quickSource).querySelector('.plan-row-mapping').textContent.includes('方案交互验证 · 本篇 1')`),true,'undo extra restores both previous owner and chapter');
  await js(`[...document.querySelectorAll('.plan-select-row')].slice(4,6).forEach(el=>el.click());[...document.querySelectorAll('.plan-batch-actions button')].find(b=>b.textContent==='归为附加资源').click()`);await pause();
  assert.equal(await js(`document.querySelector('.organizer-extra-owner-dialog').textContent.includes('2 个文件')`),true,'bulk extra also requires one explicit owner');
  await js(`[...document.querySelectorAll('.organizer-extra-owner-dialog button')].find(b=>b.textContent.includes('关联 OVA')).click()`);await pause();
  assert.equal(await js(`requests.at(-1).body.rows.filter(row=>row.subject_id==='2'&&row.category==='extra').length===2`),true,'bulk selection applies the chosen owner to every selected file');
  fs.writeFileSync(path.join(out,'batch-extra.png'),(await win.webContents.capturePage()).toPNG());
  await js(`{failPreview=true;const card=document.querySelector('.plan-review-row');card.open=true;}`);await pause();
  await js(`document.querySelector('.plan-review-row .collection-picker-grid input[value="4"]').click()`);await pause();
  assert.equal(await js(`document.querySelector('[data-execute]').disabled&&messages.some(message=>message.includes('方案保存与检查失败'))`),true,'failed autosave never enables execution');
  await js(`failPreview=false;[...document.querySelectorAll('button')].find(b=>b.textContent==='更新检查').click()`);await pause();
  assert.equal(await js(`!document.querySelector('[data-execute]').disabled`),true,'explicit retry recovers a failed autosave');

  console.log('Plan checkbox identity, focus, scroll, stable order, preview and EX transitions passed at 1200px and 760px.');
 }finally{win.destroy();app.quit();}
}).catch(error=>{fs.writeFileSync(path.join(out,'failure.txt'),error.stack||String(error));console.error(error);app.exit(1);});
