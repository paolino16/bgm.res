const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..'),out=path.join(root,'.desktop/subtitle-reuse-qa');
fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'profile'));app.disableHardwareAcceleration();app.commandLine.appendSwitch('force-device-scale-factor','1');
app.whenReady().then(async()=>{
 const win=new BrowserWindow({show:false,width:1200,height:900,webPreferences:{nodeIntegration:true,contextIsolation:false,offscreen:true}}),js=code=>win.webContents.executeJavaScript(code);
 try{
  const html=fs.readFileSync(path.join(root,'desktop.html'),'utf8').replace('<script src="js/library-desktop.cjs"></script>','').replace('<head>','<head><base href="'+require('url').pathToFileURL(root+path.sep).href+'">');
  const fixture=path.join(out,'fixture.html');fs.writeFileSync(fixture,html);await win.loadFile(fixture);
  await js(`
   const chromeUI=require(${JSON.stringify(path.join(root,'js/desktop-chrome.cjs'))});chromeUI.install({document,window});
   function node(tag,cls='',text=''){const el=document.createElement(tag);el.className=cls;el.textContent=text;return el;}
   function button(text,onclick,cls='button small'){const el=node('button',cls,text);el.type='button';el.onclick=onclick;return chromeUI.decorateButton(el,text);}
   const appearance=require(${JSON.stringify(path.join(root,'js/desktop-appearance.cjs'))});appearance.applyTheme(document,'codex-dark');
   document.body.dataset.background='off';document.querySelector('#content').replaceChildren();document.querySelector('#toolbar').hidden=true;
   document.querySelector('#page-title').textContent='字幕';document.querySelector('#page-subtitle').textContent='淡岛百景 · 隔离功能验证';
   const old=Array.from({length:12},(_,i)=>'D:/library/淡岛百景/淡岛百景 EP'+String(i+1).padStart(2,'0')+' [旧版字幕组].mkv');
   const fresh=old.map(v=>v.replace('旧版字幕组','AI-Raws')),videos=[...old,...fresh];
   const group={id:'chs.group',suffix:'chs.字幕组',token:'one',videos:old,formats:['ASS'],files:old.map(video=>({video,path:video.replace('.mkv','.chs.字幕组.ass')}))};
   const inventory={videos,groups:[group]},report={summary:{total:24,covered:12},files:videos.map(video=>({path:video,external:group.files.filter(f=>f.video===video).map(f=>f.path)}))};
   const context={tasks:[{id:'old',files:old},{id:'new',files:fresh}],chapters:old.map((video,i)=>({id:'EP'+(i+1),number:i+1,videos:[video,fresh[i]]})),versions:[{id:'old',label:'旧版字幕组',folder:'D:/library/淡岛百景',videos:old},{id:'new',label:'AI-Raws',folder:'D:/library/淡岛百景',videos:fresh}]};
   let sequence=0;const jobs=new Map(),calls=[],notices=[];
   const plan={rows:old.slice(0,10).map((video,i)=>({chapter:'EP'+(i+1),source:group.files[i].path,video:fresh[i],target:fresh[i].replace('.mkv','.chs.字幕组.ass')})),conflicts:[{chapter:'EP11',target:fresh[10].replace('.mkv','.chs.字幕组.ass')}],matched:10,skipped:[{chapter:'EP11',reason:'目标视频已有外挂字幕'},{chapter:'EP12',reason:'来源视频没有外挂字幕'}],token:'preview-token'};
   const ipc={async invoke(channel,body){calls.push({channel,body});if(channel==='subtitle-inbox:list')return [];if(channel==='subtitles:context')return context;if((channel==='subtitles:details'||channel==='subtitles:refresh'))return report;if(channel==='organizer:job')return jobs.get(body);if(channel==='organizer:action'){const id=String(++sequence);const result=body.action==='subtitle-versions'?inventory:body.action==='subtitle-reuse-preview'?{...plan,token:body.body.overwrite?'overwrite-token':'preview-token'}:{count:10,skipped:2,videos:fresh};jobs.set(id,{state:'completed',result});return {job_id:id};}throw Error(channel);}};
   require(${JSON.stringify(path.join(root,'js/subtitle-panel.cjs'))}).create({ipc,node,button,notice:text=>notices.push(text),refresh:async()=>{}}).mount({id:'demo'},document.querySelector('#content'));void 0;
  `);
  await js('new Promise(resolve=>setTimeout(resolve,60))');
  await js(`document.querySelector('[aria-label="从已有视频版本复用字幕"]').click();Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='预览整季复用').click();new Promise(resolve=>setTimeout(resolve,60))`);
  assert.equal(await js(`calls.some(c=>c.body?.action==='subtitle-reuse-preview'&&c.body.body.source_videos.length===12&&c.body.body.target_videos.length===12)&&!calls.some(c=>c.body?.action==='subtitle-reuse-execute')`),true);
  assert.equal(await js(`!document.querySelector('[aria-label="覆盖目标同名字幕"]').checked`),true);
  await js(`document.querySelector('[aria-label="覆盖目标同名字幕"]').click();new Promise(resolve=>setTimeout(resolve,60))`);
  assert.equal(await js(`calls.some(c=>c.body?.action==='subtitle-reuse-preview'&&c.body.body.overwrite===true)&&Boolean([...document.querySelectorAll('button')].find(b=>b.textContent==='确认覆盖并复制字幕'))`),true);
  for(const theme of ['codex-dark','codex-light'])for(const width of [1200,760]){
   win.setSize(width,900);await js(`appearance.applyTheme(document,'${theme}');document.querySelector('.subtitle-import-compact').scrollIntoView({block:'start'});new Promise(resolve=>setTimeout(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)),180))`);
   assert.equal(await js(`document.documentElement.scrollWidth<=innerWidth&&document.querySelector('#content').scrollWidth<=document.querySelector('#content').clientWidth+1`),true);
   fs.writeFileSync(path.join(out,theme+'-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  win.setSize(1200,900);
  await js(`{const details=[...document.querySelectorAll('.subtitle-match-details')].find(d=>d.querySelector('summary')?.textContent==='查看章节与跳过原因');details.open=true;details.scrollIntoView({block:'start'});}new Promise(resolve=>setTimeout(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)),180))`);
  assert.equal(await js(`[...document.querySelectorAll('.subtitle-match-details')].some(d=>d.open&&d.textContent.includes('目标视频已有外挂字幕'))`),true);
  fs.writeFileSync(path.join(out,'chapter-details.png'),(await win.webContents.capturePage()).toPNG());
  await js(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='确认覆盖并复制字幕').click();new Promise(resolve=>setTimeout(resolve,60))`);
  assert.equal(await js(`calls.some(c=>c.body?.action==='subtitle-reuse-execute'&&c.body.body.token==='overwrite-token'&&c.body.body.overwrite===true)&&notices.some(n=>n.includes('已复制 10'))`),true);
  console.log('Subtitle reuse selection, preview, confirmation, dark/light and desktop/narrow layouts passed.');
 }finally{win.destroy();app.quit();}
}).catch(error=>{fs.writeFileSync(path.join(out,'failure.txt'),error.stack||String(error));console.error(error);app.exit(1);});
