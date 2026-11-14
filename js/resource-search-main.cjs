'use strict';
const {spawn, execFile} = require('node:child_process');
const {promisify} = require('node:util');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const {sourceRoot} = require('./rename-integration.cjs');

const sources = ['dmhy', 'mikan', 'anibt', 'nyaa', 'knaben', 'ext'];
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

function worker(args) {
  const cwd = sourceRoot();
  const python = process.env.BGM_RENAME_PYTHON || path.join(cwd, '.venv/Scripts/python.exe');
  return new Promise((resolve, reject) => {
    const child = spawn(python, ['-X', 'utf8', '-m', 'src.resource_search'], {cwd, windowsHide:true});
    const output = [], errors = [];
    child.on('error', reject);
    child.stdout.on('data', part => output.push(part));
    child.stderr.on('data', part => errors.push(part));
    child.stdin.on('error', reject);
    child.on('close', code => {
      try {
        if (code !== 0) throw Error(Buffer.concat(errors).toString().slice(-500) || '资源搜索进程已退出');
        const {value,error} = JSON.parse(Buffer.concat(output).toString());
        if (error) throw Error(error);
        resolve(value);
      } catch (e) { reject(e); }
    });
    child.stdin.end(JSON.stringify(args));
  });
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

class ExtSession {
  generation = 0;
  queue = Promise.resolve();
  resolved = new Map();
  resolving = new Map();

  start() {
    if (!this.ready) {
      const version = this.generation;
      this.ready = this.launch(version).catch(error => {
        if (this.generation === version) this.stop();
        throw error;
      });
    }
    return this.ready;
  }
  async launch(version) {
    const exe = await worker({action:'setup'});
    const port = await freePort();
    if (version !== this.generation) throw Error('EXT 已关闭');
    const proc = spawn(exe, [], {cwd:path.dirname(exe), windowsHide:true, stdio:'ignore',
      // FlareSolverr 3.5.2 recognises the English Cloudflare challenge titles.
      env:{...process.env, LANG:'en-US', HOST:'127.0.0.1', PORT:String(port)}});
    this.process = proc;
    let failure;
    proc.once('error', error => { failure = error; });
    proc.once('exit', () => { if (this.process === proc) this.stop(); });
    for (let i=0; i<120; i++) {
      if (version !== this.generation || failure) throw failure || Error('EXT 进程已停止');
      try {
        await new Promise((resolve,reject) => {
          const socket = net.connect(port,'127.0.0.1', () => {socket.end(); resolve();});
          socket.on('error',reject);
        });
        await worker({action:'warm', source:'ext', port});
        return port;
      } catch (error) { if (error.code !== 'ECONNREFUSED') throw error; }
      await delay(500);
    }
    throw Error('EXT 启动超时，请重试');
  }
  run(args) {
    const version = this.generation;
    const task = this.queue.then(async () => {
      if (this.generation !== version) throw Error('EXT 已关闭，请重试');
      return worker({...args, port:await this.start()});
    });
    this.queue = task.catch(() => {});
    return task;
  }
  resolve(row) {
    const key = row.page;
    if (this.resolved.has(key)) return Promise.resolve(this.resolved.get(key));
    if (!this.resolving.has(key)) {
      const version = this.generation;
      const task = this.run({action:'resolve',source:'ext',row}).then(value => {
        if (version !== this.generation) throw Error('EXT 已关闭，请重试');
        this.resolved.set(key,value);
        if (this.resolved.size>512) this.resolved.delete(this.resolved.keys().next().value);
        return value;
      }).finally(()=>this.resolving.delete(key));
      this.resolving.set(key,task);
    }
    return this.resolving.get(key);
  }
  stop() {
    this.generation++;
    const proc = this.process;
    this.ready = null;
    this.process = null;
    if (proc?.pid && proc.exitCode === null) execFile('taskkill.exe',['/PID',String(proc.pid),'/T','/F'],{windowsHide:true},()=>{});
  }
}

async function findQbit(store) {
  const saved = store.get('resources.qbit');
  const defaults = [saved, ...['ProgramFiles','ProgramFiles(x86)','LOCALAPPDATA'].filter(k=>process.env[k])
    .map(k=>path.join(process.env[k],'qBittorrent','qbittorrent.exe'))];
  for (const exe of defaults) if (exe && fs.existsSync(exe)) return exe;
  for (const key of ['HKCR\\qBittorrent.File\\shell\\open\\command','HKCR\\Applications\\qbittorrent.exe\\shell\\open\\command','HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\qbittorrent.exe']) {
    try {
      const {stdout} = await promisify(execFile)('reg.exe',['query',key,'/ve'],{windowsHide:true});
      const exe = stdout.match(/REG_SZ\s+"?([^"\r\n]*?qbittorrent\.exe)/i)?.[1];
      if (exe && fs.existsSync(exe)) return exe;
    } catch {}
  }
  for (const hive of ['HKLM','HKCU']) {
    for (const view of ['32','64']) {
      try {
        const key=hive+'\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\qBittorrent';
        const {stdout}=await promisify(execFile)('reg.exe',['query',key,'/v','DisplayIcon','/reg:'+view],{windowsHide:true});
        const exe=stdout.match(/REG_SZ\s+"?([^"\r\n]*?qbittorrent\.exe)/i)?.[1];
        if(exe && fs.existsSync(exe))return exe;
      } catch {}
    }
  }
  return '';
}

function register({ipcMain,app,sysdata,organizer}) {
  const {dialog,clipboard,safeStorage,BrowserWindow,net:electronNet} = require('electron');
  const {SeaDexClient,requestJSON}=require('./seadex.cjs');
  const seadex=new SeaDexClient({fetchJSON:url=>requestJSON(require('electron').net,url)});
  ipcMain.handle('resources:seadex',(_,hashes)=>seadex.lookup(hashes));
  const {DownloadMonitor} = require('./qbit-monitor.cjs');
  const monitor = new DownloadMonitor(sysdata,organizer,safeStorage);
  const {Drive115Downloads,setDirectories} = require('./drive115-downloads.cjs');
  const {Drive115Disks} = require('./drive115-disks.cjs');
  const {electronFetch} = require('./drive115.cjs');
  const folder = path.join(app.getPath('home'),'Downloads','Torrents');
  const drive = new Drive115Downloads(sysdata,organizer,safeStorage,
    electronNet && ((url,options)=>electronFetch(electronNet,url,options)),
    electronNet && {loginFile:path.join(app.getPath('userData'),'openlist-login.enc'),loadWebSeed,loadTorrentData,diskMonitor:new Drive115Disks()});
  monitor.start();
  drive.start();
  if (drive.openList && drive.client115.configured) void drive.openList.ensure().catch(error=>{
    console.warn('OpenList 115 初始化失败：'+error.message);
  });
  ipcMain.handle('downloads:list',()=>{
    const qbit=monitor.snapshot();
    return {...qbit,rows:[...drive.snapshot().rows,...qbit.rows].sort((a,b)=>(b.requestedAt||0)-(a.requestedAt||0))};
  });
  const switching = new Set();
  ipcMain.handle('downloads:command',async (event,{hash,command,provider})=>{
    const appDialog=require('./app-dialog-main.cjs');
    if (switching.has(hash)) throw Error('正在切换此下载任务');
    const targets = {'switch-115':'115','switch-qbit':'qbit','switch-pikpak':'pikpak'};
    const targetProvider = Object.hasOwn(targets,command) && targets[command];
    if(targetProvider){
      const cloudRow = provider === 'qbit' ? undefined : drive.rows.find(row => row.hash === hash);
      const from = cloudRow ? cloudRow.provider || '115' : 'qbit';
      if (from === targetProvider || !cloudRow && !monitor.rows.some(row=>row.hash===hash))
        throw Error('无效的下载切换');
      if (cloudRow && ['recognizing','ready','failed'].includes(cloudRow.stage))
        throw Error('此下载任务已进入整理流程');
      if (switching.has(cloudRow?.torrentHash)) throw Error('正在切换相同种子');
      const torrentHash = cloudRow?.torrentHash || hash;
      switching.add(hash);
      switching.add(torrentHash);
      try {
        const target={qbit:'qBittorrent','115':'115',pikpak:'PikPak'}[targetProvider];
        const involvesPikPak = from === 'pikpak' || targetProvider === 'pikpak';
        const choice=await appDialog.choose(event.sender,{title:'切换到 '+target+'？',
          detail:'将暂停源任务，沿用保存位置和文件选择。目标下载器会校验已有分片。'+
            (involvesPikPak?'切换后保留源任务，方便核对继承的进度。':'可选择保留源任务，或在目标任务创建后清理源临时文件。'),
          buttons:[
            {label:'取消',value:'cancel',kind:'quiet',cancel:true},
            {label:'切换并保留源任务',value:'keep',kind:'primary',autofocus:true},
            ...(!involvesPikPak ? [{label:'切换并删除源任务',value:'delete',kind:'danger'}] : [])
          ]});
        if(!['keep','delete'].includes(choice))return {cancelled:true};
        const wasRunning = cloudRow && ['local-queued','downloading','verifying','retry-wait'].includes(cloudRow.stage);
        const wasHolding = cloudRow?.holdLocal;
        if (involvesPikPak && cloudRow) {
          cloudRow.holdLocal = true;
          drive.save();
        }
        let source;
        try {
          source = cloudRow ? await drive.prepareSwitchToQbit(hash,{stageForQbit:targetProvider==='qbit'})
            : await monitor.prepareSwitchTo115(hash,targetProvider==='pikpak');
          if (targetProvider === 'qbit') await monitor.addConverted(source);
          else {
            if (involvesPikPak && !source.torrentData) throw Error('无法取得原始种子，不能继承分片');
            if (source.torrentData) {
              await worker({action:'web-seed',hash:source.hash,data:source.torrentData});
              const cacheDir = path.join(app.getPath('userData'),'115-torrents');
              await fs.promises.mkdir(cacheDir,{recursive:true});
              await fs.promises.writeFile(path.join(cacheDir,source.hash+'.torrent'),Buffer.from(source.torrentData,'base64'));
            }
            await drive.add({...source,magnet:source.magnet || 'magnet:?xt=urn:btih:'+source.hash,trustedRoot:true,
              provider:targetProvider,convertedFrom:from,
              reuseFiles:Object.keys(source.reuseFiles).length ? source.reuseFiles : undefined});
          }
        } catch(error) {
          if (involvesPikPak && cloudRow) {
            cloudRow.holdLocal = wasHolding;
            drive.save();
          }
          if (wasRunning && cloudRow.stage==='paused') await drive.command(hash,'resume-download').catch(()=>{});
          if (!cloudRow && source?.wasRunning) await monitor.compatibleTorrentCommand('start','resume',hash).catch(()=>{});
          throw error;
        }
        if(choice==='delete' && !involvesPikPak)try{
          await (cloudRow ? drive : monitor).deleteSwitchedSource(hash);
        } catch(error){
          throw Error(target+' 任务已创建，但源任务清理失败：'+error.message);
        }
        return {target};
      } finally {
        switching.delete(hash);
        switching.delete(torrentHash);
      }
    }
    let legacyCandidates;
    const cloud = provider==='115' || provider==='pikpak';
    if(cloud&&command==='remove')legacyCandidates=await drive.legacyCompletedFiles(hash);
    if(legacyCandidates?.size){
      const response=await appDialog.choose(event.sender,{title:'删除下载任务及旧记录中的文件？',
        detail:'这是任务记录级删除。媒体库作品入口可能一并移除；截图文件不会删除，但之后可能无法从该作品页管理。\n\n旧记录无法区分本次下载和复用的本地文件。请确认是否删除以下文件。\n\n'+[...legacyCandidates.keys()].join('\n'),
        buttons:[
          {label:'取消',value:'cancel',kind:'quiet',cancel:true,autofocus:true},
          {label:'保留所列文件',value:'keep',kind:'quiet'},
          {label:'删除所列文件',value:'delete',kind:'danger'}
        ]});
      if(response==='delete')return drive.command(hash,command,legacyCandidates);
      if(response==='keep')return drive.command(hash,command);
      return;
    }
    if (command==='remove' && hash) {
      const confirmed=await appDialog.choose(event.sender,{title:'删除这条下载及全部关联内容？',
        detail:'这是任务记录级删除。将同时删除下载记录、整理记录、关联文件和临时文件，媒体库作品入口可能一并移除。\n\n截图文件不会删除，但之后可能无法从该作品页管理。',
        buttons:[
          {label:'取消',value:false,kind:'quiet',cancel:true,autofocus:true},
          {label:'删除',value:true,kind:'danger'}
        ]});
      if(!confirmed)return;
    }
    if (!cloud) return monitor.command(hash,command);
    return drive.command(hash,command);
  });
  ipcMain.handle('downloads:configure',(_,{input,test})=>monitor.configure(input,test));
  ipcMain.handle('drive115:settings',()=>drive.preferences());
  ipcMain.handle('pikpak:settings',()=>drive.pikpakPreferences());
  ipcMain.handle('drive115:disks',()=>drive.diskPreferences());
  ipcMain.handle('drive115:disk-limits',(_,entries)=>drive.setDiskLimits(entries));
  ipcMain.handle('drive115:connect',async (_,{token})=>{
    await drive.client115.connect(token);
    if (drive.openList) await drive.openList.replaceAuthorization(drive.client115.credentials());
    return drive.preferences();
  });
  ipcMain.handle('drive115:directories',(_,input)=>setDirectories(sysdata,input));
  ipcMain.handle('drive115:browse',async event=>{
    const owner=BrowserWindow.fromWebContents(event.sender);
    const result=await dialog.showOpenDialog(owner,{title:'选择下载目录',properties:['openDirectory']});
    return result.canceled?'':result.filePaths[0];
  });
  ipcMain.handle('drive115:selection',(_,{hash})=>drive.selection(hash));
  ipcMain.handle('drive115:select',(_,{hash,ids,root,renameConflicts})=>drive.select(hash,ids,root,renameConflicts));
  const ext = new ExtSession(), cache = new Map(), pending = new Map();
  async function loadTorrentData(row, cachedOnly) {
    const hash = row.torrentHash;
    if (!/^[a-f0-9]{40}$/.test(hash)) return null;
    const torrentCache = path.join(app.getPath('userData'),'115-torrents');
    const name = hash+'.torrent';
    const local = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA,'qBittorrent','BT_backup',name);
    for (const filename of [path.join(torrentCache,name),path.join(folder,name),local].filter(Boolean)) {
      try {
        const stat = await fs.promises.stat(filename);
        if (stat.size>8*1024*1024) continue;
        return (await fs.promises.readFile(filename)).toString('base64');
      } catch {}
    }
    if (!row.torrentSource || cachedOnly) return null;
    try {
      const data = await worker({action:'web-seed-source',row:{...row.torrentSource,hash}});
      await fs.promises.mkdir(torrentCache,{recursive:true});
      await fs.promises.writeFile(path.join(torrentCache,name),Buffer.from(data,'base64'));
      return data;
    } catch { return null; }
  }
  async function loadWebSeed(row, cachedOnly) {
    const data=await loadTorrentData(row,cachedOnly);
    return data ? worker({action:'web-seed',hash:row.torrentHash,data}) : null;
  }
  const enabled = () => sysdata.get('resources.ext', false);
  const warm = () => ext.start().catch(e => console.warn('EXT:',e.message));
  function cached(args) {
    const key = JSON.stringify(args);
    const saved = cache.get(key);
    if (saved && Date.now()-saved.time<180000) return Promise.resolve(saved.rows);
    if (!pending.has(key)) {
      const task = args.source === 'ext' ? ext.run(args) : worker(args);
      pending.set(key,task.then(rows=>{
        cache.set(key,{time:Date.now(),rows});
        if (cache.size>60) cache.delete(cache.keys().next().value);
        return rows;
      }).finally(()=>pending.delete(key)));
    }
    return pending.get(key);
  }
  if (enabled()) warm();
  ipcMain.handle('resources:settings',()=>({enabled:enabled(), folder, webui:monitor.preferences()}));
  ipcMain.handle('resources:enable',(_,value)=>{
    sysdata.set('resources.ext', Boolean(value));
    if (value) warm(); else ext.stop();
  });
  ipcMain.handle('resources:romaji',(_,name)=>worker({action:'romaji',name:String(name).slice(0,300)}));
  ipcMain.handle('resources:search',async (_, {source,query,cursor=null})=>{
    query = String(query).trim().slice(0,300);
    if (!query || !sources.includes(source)) throw Error('请输入关键词并选择来源');
    if (source === 'ext' && !enabled()) throw Error('EXT 已关闭');
    if (source === 'mikan' && cursor != null) {
      if (!Number.isInteger(cursor) || cursor<1) throw Error('无效的蜜柑分页');
      const {rows} = await cached({action:'mikan-web',source,query});
      const end = cursor*100;
      return {rows:rows.slice(end-100,end),next:end<rows.length?cursor+1:null};
    }
    return cached({action:'search',source,query,cursor});
  });
  ipcMain.handle('resources:files',async (_, {row,magnetOnly=false})=>{
    if (!sources.includes(row.source)) throw Error('无效的资源来源');
    let hash=row.hash || '', magnet=row.magnet;
    if (row.source==='ext' && !hash) {
      if (!enabled()) throw Error('请先启用 EXT');
      ({hash,magnet}=await ext.resolve(row));
    }
    if (hash && !/^[a-f0-9]{40}$/i.test(hash)) throw Error('无效的种子哈希');
    const nyaaId=row.source==='nyaa' && /^https:\/\/nyaa\.si\/view\/(\d+)$/.exec(row.page)?.[1];
    const attachment=row.torrent || (nyaaId && 'https://nyaa.si/download/'+nyaaId+'.torrent');
    let source;
    if (attachment && !magnetOnly) {
      if (!['mikan','nyaa','anibt','dmhy'].includes(row.source)) throw Error('无效的种子来源');
      return cached({action:'files',source:row.source,row:{source:row.source,torrent:attachment,hash}});
    } else if (hash) {
      const params=new URLSearchParams({xt:'urn:btih:'+hash});
      if (magnet?.startsWith('magnet:?')) {
        for (const tracker of new URL(magnet).searchParams.getAll('tr')) params.append('tr',tracker);
      }
      source='magnet:?'+params;
    } else throw Error('此来源没有可用于预览的种子或磁链');

    const api=monitor.api ||= monitor.client(monitor.config);
    const response=await api.get('torrents/fetchMetadata',{
      method:'POST',body:new URLSearchParams({source:encodeURIComponent(source)})
    });
    if (response.status===202) return {pending:true};
    const metadata=await response.json();
    if (hash && metadata.infohash_v1?.toLowerCase()!==hash.toLowerCase())
      throw Error('种子哈希与搜索结果不符');
    const files=metadata.info?.files;
    if (!Array.isArray(files) || !files.length) throw Error('种子未返回文件清单');
    return {files:files.map(file=>({path:file.path,size:file.length})),size:metadata.info.length};
  });
  async function resolveResource(row,saveDir) {
    if (!sources.includes(row?.source)) throw Error('无效的资源来源');
    if (row.source === 'ext' && !row.hash) {
      if (!enabled()) throw Error('请先启用 EXT');
      return ext.resolve(row);
    }
    return worker({action:'resolve',source:row.source==='ext'?'resolved':row.source,row,saveDir});
  }
  async function addCloud({row,root,wanted},provider) {
    const result=await resolveResource(row,null);
    const nyaaId = row.source==='nyaa' && /^https:\/\/nyaa\.si\/view\/(\d+)$/.exec(row.page)?.[1];
    const torrent = row.torrent || (nyaaId && 'https://nyaa.si/download/'+nyaaId+'.torrent');
    const torrentSource = torrent && ['mikan','nyaa','anibt','dmhy'].includes(row.source)
      ? {source:row.source,torrent} : undefined;
    await drive.add({...result,title:String(row.title || result.hash),root,wanted,torrentSource,provider});
  }
  ipcMain.handle('drive115:add',(_,input)=>addCloud(input,'115'));
  ipcMain.handle('pikpak:add',(_,input)=>addCloud(input,'pikpak'));
  ipcMain.handle('resources:action',async (_, {row,action})=>{
    if (!['copy','open'].includes(action)) throw Error('无效的资源操作');
    const result=await resolveResource(row,action==='open'?folder:null);
    if (action === 'copy') clipboard.writeText(result.magnet);
    else {
      let exe = await findQbit(sysdata);
      if (!exe) {
        const choice = await dialog.showOpenDialog({title:'选择 qBittorrent 程序',properties:['openFile'],filters:[{name:'qBittorrent',extensions:['exe']}]});
        if (choice.canceled) return {...result,cancelled:true};
        exe = choice.filePaths[0];
        if (path.basename(exe).toLowerCase()!=='qbittorrent.exe') throw Error('请选择 qbittorrent.exe');
        sysdata.set('resources.qbit',exe);
      }
      await new Promise((resolve,reject)=>{
        const child = spawn(exe,[result.file || result.magnet],{detached:true,stdio:'ignore',windowsHide:false});
        child.once('error',reject);
        child.once('spawn',()=>{child.unref(); resolve();});
      });
      monitor.track(result.hash,row.title);
    }
    return result;
  });
  return () => {
    monitor.stop();
    ext.stop();
    return drive.stop();
  };
}
module.exports = {register,ExtSession,worker,findQbit};
