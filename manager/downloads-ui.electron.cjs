// Isolated download UI verification. No live IPC, qBit or library writes.
'use strict';
const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const root=path.resolve(__dirname,'..'),out=path.join(root,'.desktop','downloads-qa');
fs.mkdirSync(out,{recursive:true});
app.setPath('userData',path.join(out,'profile'));app.disableHardwareAcceleration();
app.whenReady().then(async()=>{
  const win=new BrowserWindow({show:false,width:1360,height:860,webPreferences:{nodeIntegration:true,contextIsolation:false,offscreen:true}});
  win.webContents.on('console-message',(_,level,message)=>{if(level===3) console.error(message);});
  const js=code=>win.webContents.executeJavaScript(code);
  try{
    // Retain the real app markup and styles, replacing only its renderer entry point.
    const html=fs.readFileSync(path.join(root,'desktop.html'),'utf8').replace('<script src="js/library-desktop.cjs"></script>','');
    const fixture=path.join(out,'fixture.html');
    fs.writeFileSync(fixture,html.replace('<head>','<head><base href="'+require('node:url').pathToFileURL(root+path.sep).href+'">'));
    await win.loadFile(fixture);
    await js(`
      const {downloads}=require(${JSON.stringify(path.join(root,'js/qbit-ui.cjs'))});
      const chromeUI=require(${JSON.stringify(path.join(root,'js/desktop-chrome.cjs'))});
      function node(tag,cls='',text=''){const el=document.createElement(tag);el.className=cls;el.textContent=text;return el;}
      function button(text,click,cls){const el=node('button',cls,text);el.onclick=click;return chromeUI.decorateButton(el,text);}
      chromeUI.install({document,window});
      document.body.dataset.theme='codex-dark';
      document.querySelector('#toolbar').hidden=true;
      const rows=[
        {hash:'a',title:'取消了添加窗口的下载',stage:'unconfirmed'},
        {hash:'b',title:'磁力正在解析',stage:'waiting'},
        {hash:'c',title:'星际牛仔 · 待审核',stage:'ready',taskId:'review',libraryStatus:'pending'},
        {hash:'d',title:'星际牛仔 · 已执行入库',stage:'failed',error:'历史识别错误',taskId:'done',libraryStatus:'imported'},
        {hash:'e',title:'已放弃的方案',stage:'ready',taskId:'cancelled',libraryStatus:'cancelled'},
        {hash:'f',title:'后台暂时不可用',stage:'ready',taskId:'unknown',libraryStatus:'unknown',libraryError:'入库状态暂时无法确认：连接中断'},
        {hash:'g',title:'下载进度',stage:'downloading',state:'downloading',progress:0.625,speed:2097152,eta:750},
        {hash:'h',torrentHash:'115-hash',title:'115 校验进度',provider:'115',stage:'downloading',state:'checkingDL',progress:1,
          verificationProgress:0.625,verificationEta:130,localChecking:true}
      ];
      rows.push({hash:'extra-1',torrentHash:'pikpak-hash',title:'PikPak 测试任务',provider:'pikpak',stage:'paused'});
      for(let i=2;i<=15;i++)rows.push({hash:'extra-'+i,title:'历史下载 '+i,stage:'complete'});
      const opened=[],commands=[];
      const ui=downloads({node,button,notice:message=>{throw Error(message);},openTask:async id=>{opened.push(id);},openSettings(){},container:()=>document.querySelector('#content'),
        setHeader:(title,subtitle)=>{document.querySelector('#page-title').textContent=title;document.querySelector('#page-subtitle').textContent=subtitle;},
        ipc:{invoke:async(channel,body)=>{
          if(channel==='downloads:list')return {rows};
          commands.push(body);
          for(let i=rows.length-1;i>=0;i--)if(body.command==='clear-unconfirmed'?rows[i].stage==='unconfirmed':rows[i].hash===body.hash)rows.splice(i,1);
        }}});
      ui.render();void 0;
    `);
    assert.equal(await js(`document.querySelector('.download-list').textContent.includes('待审核入库') && document.querySelector('.download-list').textContent.includes('已入库') && document.querySelector('.download-list').textContent.includes('预估剩余 12分 30秒')`),true);
    assert.equal(await js(`[...document.querySelectorAll('.resource-row')].find(el=>el.textContent.includes('115 校验进度')).querySelector('.resource-meta').textContent`),
      '115 · 已下完，正在校验 · 校验总进度 62.5% · 校验预计还需 2分 10秒');
    await js(`[...document.querySelectorAll('button')].find(el=>el.textContent==='审核并入库').click()`);
    assert.deepEqual(await js('opened'),['review']);
    assert.equal(await js(`!document.querySelector('.download-list').textContent.includes('历史识别错误') && ![...document.querySelectorAll('.resource-row')].find(el=>el.textContent.includes('已执行入库')).textContent.includes('重试识别')`),true);
    assert.equal(await js(`[...document.querySelectorAll('.download-list .resource-actions button')].every(el=>el.hasAttribute('data-icon-only') && el.getAttribute('aria-label') && el.querySelector('svg'))`),true);
    assert.equal(await js(`(() => {
      const find = title => [...document.querySelectorAll('.resource-row')].find(el=>el.textContent.startsWith(title));
      const pikpak = find('PikPak 测试任务');
      return !!pikpak.querySelector('[aria-label="切换到 qBittorrent"]') &&
        !!pikpak.querySelector('[aria-label="切换到 115"]') &&
        ['下载进度','115 校验进度'].every(title=>find(title)
          ?.querySelector('[aria-label="切换到 PikPak"][data-ui-icon="pikpak"]'));
    })()`),true);
    assert.equal(await js(`document.querySelector('[aria-label="下载记录分页"] .pagination-position').textContent==='23 条 · 第 1 页 / 2'`),true);
    assert.equal(await js(`![...document.querySelectorAll('[aria-label="清除记录"]')].find(el=>el.closest('.resource-row').textContent.includes('已执行入库')).disabled`),true);
    for(const width of [1360,760]){
      win.setSize(width,860);
      await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      assert.equal(await js('document.documentElement.scrollWidth<=innerWidth'),true);
      const controls=await js(`[...document.querySelectorAll('.download-list button[data-icon-only]:not([hidden])')].map(el=>({
        label:el.getAttribute('aria-label'),width:Math.round(el.getBoundingClientRect().width),
        position:getComputedStyle(el.querySelector('.control-label')).position
      }))`);
      assert.deepEqual(controls,controls.map(({label})=>({label,width:34,position:'absolute'})));
      fs.writeFileSync(path.join(out,'downloads-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
    }
    await js(`
      window.progressRow = [...document.querySelectorAll('.resource-row')].find(el=>el.textContent.includes('下载进度'));
      window.progressAction = progressRow.querySelector('button');
      window.reviewRow = document.querySelector('[aria-label="审核并入库"]').closest('.resource-row');
      rows.find(row=>row.hash==='g').progress=0.75;
      new Promise((resolve,reject)=>{
        const deadline=Date.now()+4000;
        function check() {
          if (document.querySelector('.download-list').textContent.includes('75.0%')) resolve();
          else if (Date.now()>deadline) reject(Error('下载进度没有更新'));
          else setTimeout(check,50);
        }
        check();
      });
    `);
    assert.equal(await js(`progressRow.isConnected && progressRow.querySelector('button')===progressAction &&
      progressRow.textContent.includes('75.0%') && reviewRow.isConnected`),true);
    // Offscreen windows have no native focus; send the same bubbling event as keyboard focus.
    await js(`document.querySelector('[aria-label="查看整理任务"]').dispatchEvent(new FocusEvent('focusin',{bubbles:true}));new Promise(resolve=>setTimeout(resolve,50))`);
    assert.equal(await js(`!document.querySelector('.control-tooltip').hidden && document.querySelector('.control-tooltip').textContent==='查看整理任务'`),true);
    await js(`document.querySelector('[aria-label="清除记录"]:not([disabled])').dispatchEvent(new FocusEvent('focusin',{bubbles:true}));new Promise(resolve=>setTimeout(resolve,50))`);
    assert.equal(await js(`document.querySelector('.control-tooltip').textContent.includes('下载记录、整理记录')`),true);
    await js(`[...document.querySelectorAll('button')].find(el=>el.textContent==='清理未添加记录').click()`);
    assert.equal(await js(`!document.querySelector('.download-list').textContent.includes('取消了添加窗口') && document.querySelectorAll('.resource-row').length===20`),true);
    await js(`[...document.querySelectorAll('.resource-row')].find(el=>el.textContent.includes('磁力正在解析')).querySelector('button').click()`);
    assert.equal(await js(`document.querySelectorAll('.resource-row').length===20 && document.querySelector('[aria-label="下载记录分页"] .pagination-position').textContent.startsWith('21 条')`),true);
    assert.deepEqual(await js(`(async () => {
      const {createDrive115UI}=require(${JSON.stringify(path.join(root,'js/drive115-ui.cjs'))});
      const saved=[], submitted=[];
      const drive=createDrive115UI({node,button,notice:()=>{},ipc:{invoke:async (channel,body)=>{
        if(channel==='drive115:settings')return {configured:true,directories:[]};
        if(channel==='pikpak:settings')return {configured:true,directories:[{name:'测试目录',path:'D:/downloads'}],defaultPath:'D:/downloads'};
        if(channel==='resources:files')return {files:[{path:'01.mkv',size:123}]};
        if(channel==='pikpak:add')submitted.push(body);
        if(channel==='drive115:disks')return [{id:'g',name:'TOSHIBA',mounts:['G:','H:'],limit:2,webSeedConnections:2,maxWebSeedConnections:16},
          {id:'f',name:'WD',mounts:['F:'],limit:1,webSeedConnections:4,maxWebSeedConnections:16}];
        if(channel==='drive115:disk-limits')saved.push(body);
      }}});
      const host=document.querySelector('#content'),saveButton=node('button'),saveStatus=node('span');
      const settingsSession=require(${JSON.stringify(path.join(root,'js/settings-session.cjs'))}).create({button:saveButton,status:saveStatus,notice:()=>{}});
      settingsSession.begin();await drive.settings(host,settingsSession);
      const section=[...host.querySelectorAll('section')].find(el=>el.querySelector('h3')?.textContent==='云下载本地并发');
      const pikpak=[...host.querySelectorAll('section')].find(el=>el.querySelector('h3')?.textContent==='PikPak 下载');
      pikpak.querySelector('button').click();
      await Promise.resolve();
      const row={title:'测试发布',source:'nyaa'};
      drive.open(host,{row,provider:'pikpak'});
      await new Promise(resolve=>setTimeout(resolve,0));
      document.querySelector('dialog[aria-label="PikPak 下载"] [aria-label="提交到 PikPak"]').click();
      await new Promise(resolve=>setTimeout(resolve,0));
      const [gLimit,gConnections,fLimit,fConnections]=section.querySelectorAll('input');
      const original=[gLimit.value,gConnections.value,fLimit.value,fConnections.value];
      gLimit.value='4';
      gLimit.dispatchEvent(new Event('input'));
      gConnections.value='1';
      gConnections.dispatchEvent(new Event('input'));
      await settingsSession.save();
      return {original,saved,merged:section.textContent.includes('G:、H:'),status:section.querySelector('[role="status"]').textContent,
        pikpakStatus:pikpak.querySelector('[role="status"]').textContent,
        submitted,
        inputWidth:Math.round(gLimit.getBoundingClientRect().width),saveDisabled:saveButton.disabled};
    })()`), {original:['2','2','1','4'], saved:[[{id:'g',limit:4,webSeedConnections:1},
      {id:'f',limit:1,webSeedConnections:4}]], merged:true, status:'磁盘下载设置已保存',pikpakStatus:'PikPak 挂载可用',
      submitted:[{row:{title:'测试发布',source:'nyaa'},root:'D:/downloads',wanted:[{path:'01.mkv',size:123}]}],
      inputWidth:72,saveDisabled:true});
    console.log('Download UI: actual statuses, review navigation, safe cleanup and 1360/760px layout passed.');
  }finally{win.destroy();app.quit();}
}).catch(error=>{console.error(error);app.exit(1);});
