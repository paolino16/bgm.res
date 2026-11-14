// Load the real desktop renderer and navigate through its real detail tabs.
const {app,BrowserWindow,ipcMain}=require('electron');
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
require('@electron/remote/main').initialize();
const root=path.resolve(__dirname,'..'),out=path.join(root,'.desktop/collection-label-qa');fs.mkdirSync(out,{recursive:true});app.setPath('userData',path.join(out,'profile'));app.disableHardwareAcceleration();app.commandLine.appendSwitch('force-device-scale-factor','1');
const work={WorkSaveNo:'WorkSaveNo1',ExistCondition:'Exist',Name:'合集标签验证',Year:'2026',Type:'TV',bgmID:'42',URL:'D:/fixture',Cover:'./assets/banner.jpg',EPDetails:{EP1:{Condition:'Unwatched',LocalIndex:1,Collection:true,EpisodeIDs:['101','102'],AbsolutePath:'D:/fixture/合集标签验证 [Group].mkv',Versions:[{path:'D:/fixture/合集标签验证 [Group].mkv'}]}},RenameBinding:{files:[{path:'D:/fixture/合集标签验证 [Group].mkv',source:'D:/fixture/source.mkv',taskId:'fixture',subtitleGroup:'Group',collection:true,episodeIds:['101','102'],type:0,availability:'available'}]}};
const {CatalogStore}=require('../js/media-catalog-store.cjs'),store=new CatalogStore(out);store.state.works={};store.sync(work,{files:[]});store.save();
const data=()=>store.decorate({[work.WorkSaveNo]:structuredClone(work)});
ipcMain.handle('library:read',data);ipcMain.on('library:snapshot',event=>{event.returnValue=data();});
ipcMain.handle('media:catalog',(_,id)=>store.get(id));ipcMain.handle('media:catalog-edit',(_,{id,changes})=>{store.edit(id,changes);return data();});
for(const [channel,value]of Object.entries({'subtitles:details':{files:[],summary:{total:0}},'subtitles:context':{tasks:[],chapters:[],versions:[]},'subtitles:progress':{running:false},'resources:settings':{enabled:false},'library:organize':{tasks:[],jobs:[]},'downloads:list':{rows:[]},'discovery:status':{username:'',supportsRankFilters:false,supportsTagSearch:false},'discovery:collectionIds':{ids:[]},'discovery:titles':null,'discovery:page':{rows:[],total:0,count:0},'media:duration':null,'subtitle-inbox:list':[],'cadensview:status':{automatic:false,path:''}}))ipcMain.handle(channel,()=>value);
ipcMain.handle('bangumi:request',(_,{url})=>({status:200,body:JSON.stringify(url.includes('/episodes?')?{data:[{id:101,type:0,sort:25,name:'第二十五话'},{id:102,type:0,sort:26,name:'第二十六话'}],total:2}:url.endsWith('/persons')||url.endsWith('/subjects')?[]:{id:42,name:'版本导航验证',infobox:[]})}));
app.whenReady().then(async()=>{const win=new BrowserWindow({show:false,width:1200,height:950,webPreferences:{nodeIntegration:true,contextIsolation:false,backgroundThrottling:false,offscreen:true}});require('@electron/remote/main').enable(win.webContents);const js=s=>win.webContents.executeJavaScript(s),pause=()=>new Promise(r=>setTimeout(r,300));
 try{
  await win.loadFile(path.join(root,'desktop.html'));await pause();
  await js("openDetail('WorkSaveNo1');void 0");await pause();await js("switchDetailTab('chapters');void 0");await pause();
  assert.equal(await js("[...document.querySelectorAll('.detail-panel>.chapter-grid .chapter-state')].every(node=>node.textContent!=='已映射')"),true);
  assert.equal(await js("[...document.querySelectorAll('.detail-panel>.chapter-grid .chapter-main')].every(node=>node.getAttribute('aria-label').includes('由合集 EP25-26 覆盖'))"),true);
  assert.equal(await js("document.querySelector('.collection-section .chapter-top>span').textContent"),'EP25-26');
  await js("document.querySelector('.collection-section .chapter-main').click();void 0");
  assert.equal(await js("document.querySelector('.chapter-detail-slot h3').textContent"),'EP25-26');
  for(const width of [1200,760]){win.setSize(width,950);await pause();assert.equal(await js("document.querySelector('#content').scrollWidth<=document.querySelector('#content').clientWidth+1"),true);await js("document.querySelector('.collection-section').scrollIntoView({block:'center'});void 0");await pause();fs.writeFileSync(path.join(out,'collection-'+width+'.png'),(await win.webContents.capturePage()).toPNG());}
  fs.writeFileSync(path.join(out,'report.json'),JSON.stringify({passed:true,legacyFilename:true,range:'EP25-26',card:true,detail:true,widths:[1200,760]}));
 }catch(error){fs.writeFileSync(path.join(out,'failure.txt'),error.stack);throw error;}finally{win.destroy();app.quit();}
}).catch(e=>{console.error(e);app.exit(1);});
