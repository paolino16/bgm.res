'use strict';
const path = require('node:path');

const fs = require('node:fs');
const defaultAddress = 'http://127.0.0.1:8080';
const finished = new Set(['uploading','stalledUP','forcedUP','queuedUP','pausedUP','stoppedUP']);
const active = row => ['waiting','unconfirmed','downloading','missing','complete'].includes(row.stage);
const confirmationTimeout = 60000;
const wait = ms => new Promise(resolve=>setTimeout(resolve,ms));

function localAddress() {
  try {
    const ini=fs.readFileSync(path.join(process.env.APPDATA,'qBittorrent','qBittorrent.ini'),'utf8');
    const port=Number(/^WebUI\\Port=(\d+)\s*$/mi.exec(ini)?.[1]);
    const https=/^WebUI\\HTTPS\\Enabled=true\s*$/mi.test(ini);
    if (port>0 && port<=65535) return (https?'https':'http')+'://127.0.0.1:'+port;
  } catch { /* Use qBittorrent's standard port on a fresh installation. */ }
  return defaultAddress;
}

function address(value) {
  const url = new URL(value || defaultAddress);
  if (!['http:', 'https:'].includes(url.protocol) ||
      !['localhost','127.0.0.1','[::1]'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw Error('请填写本机 Web UI 地址，例如 '+defaultAddress);
  return url.origin;
}

class QbitClient {
  constructor(config, password) {
    this.origin = address(config.url);
    this.username = config.username;
    this.password = password;
  }

  async request(route, options = {}) {
    try {
      return await fetch(this.origin+'/api/v2/'+route, {
        ...options, redirect:'error', signal:AbortSignal.timeout(6000),
        headers:{Referer:this.origin+'/', ...(this.cookie && {Cookie:this.cookie})}
      });
    } catch { throw Error('连接不到 qBittorrent，请检查 Web UI 地址和端口'); }
  }

  async get(route, options) {
    if (this.authError) throw Error(this.authError);
    let response = await this.request(route, options);
    if (response.status === 403 && this.username) {
      const login = await this.request('auth/login',{method:'POST',
        body:new URLSearchParams({username:this.username,password:this.password()})});
      if (!login.ok || (await login.text()).trim() !== 'Ok.') {
        this.authError = 'qBittorrent 登录失败，请检查凭据并重新保存设置';
        throw Error(this.authError);
      }
      this.cookie = login.headers.get('set-cookie')?.split(';')[0];
      response = await this.request(route, options);
    }
    if (!response.ok) throw Error(response.status===403 ? 'qBittorrent 拒绝访问，请配置 Web UI 凭据' : 'qBittorrent 返回 HTTP '+response.status);
    return response;
  }
}

function selectedFiles(info, entries) {
  if (!path.isAbsolute(info.save_path)) throw Error('qBittorrent 未返回本机保存路径');
  const selected = entries.filter(entry=>entry.priority>0);
  if (!selected.length) throw Error('种子没有勾选文件');
  if (selected.some(entry=>entry.progress!==1)) return null;
  return selected.map(entry=>{
    const file = path.resolve(info.save_path,entry.name);
    const relative = path.relative(info.save_path,file);
    if (!relative || relative.split(path.sep)[0]==='..' || path.isAbsolute(relative) || path.isAbsolute(entry.name))
      throw Error('种子文件路径超出保存目录');
    return file;
  });
}

class DownloadMonitor {
  constructor(store, organizer, safeStorage, storeKey = 'resources.downloads') {
    this.store = store;
    this.organizer = organizer;
    this.safeStorage = safeStorage;
    this.storeKey = storeKey;
    const saved = store.get(storeKey,[]);
    this.rows = Array.isArray(saved) ? saved : [];
    this.live = new Map();
    this.library = new Map();
    this.config = {url:localAddress(),...store.get('resources.webui',{})};
    this.connectionError = '';
  }
  preferences() {
    return {url:this.config.url || defaultAddress,username:this.config.username || '',
      hasPassword:Boolean(this.config.secret),automatic:this.config.automatic!==false};
  }
  configuration(input) {
    const config = {url:address(input.url),username:input.username.trim(),automatic:Boolean(input.automatic)};
    if (input.password) config.secret = this.safeStorage.encryptString(input.password).toString('base64');
    else if (config.username && this.config.username===config.username && this.config.secret) config.secret=this.config.secret;
    return config;
  }
  client(config) {
    return new QbitClient(config,()=>config.secret ? this.safeStorage.decryptString(Buffer.from(config.secret,'base64')) : '');
  }
  async configure(input, test) {
    const config = this.configuration(input);
    if (test) {
      const response = await this.client(config).get('app/version');
      if (!/^v?\d+\.\d+/.test(await response.text())) throw Error('该地址未返回 qBittorrent 版本');
      return;
    }
    this.store.set('resources.webui',config);
    this.config=config;
    this.api=null;
    this.connectionError='';
    void this.poll();
  }
  save(){ this.store.set(this.storeKey,this.rows); }
  track(hash,title) {
    hash=hash.toLowerCase();
    if (!this.rows.some(row=>row.hash===hash)) {
      this.rows.unshift({hash,title,stage:'waiting',requestedAt:Date.now()});
      this.save();
    } else {
      const row=this.rows.find(row=>row.hash===hash);
      if (row.stage==='unconfirmed') this.change(row,'waiting',{requestedAt:Date.now()});
    }
    void this.poll();
  }
  change(row,stage,extra={}) {
    if (!this.rows.includes(row)) return;
    if (stage==='recognizing') this.library.delete(row.hash);
    Object.assign(row,{stage},extra);
    this.save();
  }
  forget(row) {
    this.rows.splice(this.rows.indexOf(row),1);
    this.live.delete(row.hash);
    this.library.delete(row.hash);
    this.save();
  }
  async actionResult(action,body) {
    const submitted=await this.organizer.action(action,body);
    for (;;) {
      const job=await this.organizer.request('GET','jobs/'+submitted.job_id);
      if (job.state==='failed') throw Error(job.error || '整理操作失败');
      if (job.state==='completed') return job.result;
      await wait(action==='delete-task-preview'?80:200);
    }
  }
  async taskSummary(row) {
    if (!row?.taskId) return null;
    const data=await this.organizer.request('GET','tasks?summary=true&task_ids='+encodeURIComponent(row.taskId));
    if (!Array.isArray(data.tasks)) throw Error('暂时无法确认入库状态，请稍后重试');
    return data.tasks.find(item=>item.uuid===row.taskId) || null;
  }
  async removeOrganizerTask(row) {
    if (!row.taskId) return;
    const task=await this.taskSummary(row);
    if (!task) return;
    const preview=await this.actionResult('delete-task-preview',{
      id:row.taskId,delete_outputs:true,delete_sources:true
    });
    await this.actionResult('delete-task',{
      id:row.taskId,delete_outputs:true,delete_sources:true,token:preview.token
    });
    await this.organizer.onReturn?.({taskId:row.taskId});
  }
  async torrentCommand(route,hash,extra={}) {
    const api=this.api ||= this.client(this.config);
    const body=new URLSearchParams({hashes:hash,...extra});
    return api.get('torrents/'+route,{method:'POST',body});
  }
  async compatibleTorrentCommand(primary,fallback,hash) {
    try { return await this.torrentCommand(primary,hash); }
    catch (error) {
      if (!/HTTP 404/.test(error.message)) throw error;
      return this.torrentCommand(fallback,hash);
    }
  }
  async torrentDetails(hash) {
    const api=this.api ||= this.client(this.config);
    const response=await api.get('torrents/info?hashes='+encodeURIComponent(hash));
    const info=(await response.json()).find(item=>String(item.hash).toLowerCase()===hash.toLowerCase());
    if(!info)throw Error('qBittorrent 中未找到此任务');
    if(!path.isAbsolute(info.save_path))throw Error('qBittorrent 未返回有效保存位置');
    const files=await (await api.get('torrents/files?hash='+encodeURIComponent(hash))).json();
    return {info,files};
  }
  async prepareSwitchTo115(hash, exportTorrent = false) {
    const row=this.rows.find(item=>item.hash===hash);
    if(!row)throw Error('下载记录不存在');
    const {info,files}=await this.torrentDetails(hash);
    const selected=files.filter(file=>Number(file.priority)>0);
    if(!selected.length)throw Error('qBittorrent 任务没有选中的文件');
    const reusable=selected.map(file=>{
      const absolute=path.resolve(info.save_path,file.name),relative=path.relative(info.save_path,absolute);
      if(!relative||relative.split(path.sep)[0]==='..'||path.isAbsolute(relative)||path.isAbsolute(file.name))
        throw Error('qBittorrent 文件路径超出保存目录');
      return [String(file.name).replace(/\\/g,'/'),absolute];
    });
    let torrentData;
    if (exportTorrent) {
      const api = this.api ||= this.client(this.config);
      const response = await api.get('torrents/export?hash='+encodeURIComponent(hash));
      const data = Buffer.from(await response.arrayBuffer());
      if (!data.length || data.length > 8*1024*1024) throw Error('qBittorrent 导出的种子大小无效');
      torrentData = data.toString('base64');
    }
    for (const entry of reusable) {
      const [relative,final] = entry;
      const incompleteRoot = path.isAbsolute(info.download_path || '') ? info.download_path : info.save_path;
      const partial = path.resolve(incompleteRoot,relative);
      const candidates = [partial+'.!qB',partial,final+'.!qB',final];
      for (const candidate of candidates) {
        const stat = await fs.promises.lstat(candidate).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (stat?.isFile() && stat.size) {
          entry[1] = candidate;
          break;
        }
      }
    }
    await this.compatibleTorrentCommand('stop','pause',hash);
    this.live.set(hash,{...this.live.get(hash),state:'stoppedDL',speed:0});
    return {hash:hash.toLowerCase(),title:info.name||row.title,root:info.save_path,
      wanted:selected.map(file=>({path:file.name,size:Number(file.size)})),
      reuseFiles:Object.fromEntries(reusable),torrentData,magnet:info.magnet_uri,
      wasRunning:!/^(paused|stopped)/.test(info.state || '')};
  }
  async addConverted({hash,title,root,wanted,torrentData,provider = '115'}) {
    const api=this.api ||= this.client(this.config);
    const form=new FormData();
    const source=torrentData
      ? {torrents:new Blob([Buffer.from(torrentData,'base64')],{type:'application/x-bittorrent'})}
      : {urls:'magnet:?xt=urn:btih:'+hash};
    for(const [key,value] of Object.entries({...source,savepath:root,stopped:'true',paused:'true',skip_checking:'false'})) {
      if(key==='torrents')form.append(key,value,hash+'.torrent');
      else form.append(key,value);
    }
    let details;
    try { await api.get('torrents/add',{method:'POST',body:form}); }
    catch(error) {
      // qBittorrent returns 409 when the same info-hash already exists. A
      // repeated switch should repair and reuse that task, not fail here.
      if(!/HTTP 409\b/.test(error.message))throw error;
      try { details=await this.torrentDetails(hash); }
      catch { throw Error('qBittorrent 拒绝添加任务（HTTP 409），但未找到可接管的同哈希任务'); }
    }
    for(let attempt=0;attempt<120;attempt++){
      try{
        details=details?.files.length?details:await this.torrentDetails(hash);
        if(details.files.length)break;
        if(attempt===119)throw Error('qBittorrent 获取种子元数据超时');
      }catch(error){if(attempt===119)throw error;}
      await wait(500);
    }
    if(path.resolve(details.info.save_path)!==path.resolve(root))throw Error('qBittorrent 已有同哈希任务，但保存位置不同');
    this.track(hash,title);
    if(Array.isArray(wanted)&&wanted.length){
      const key = name=>String(name).replace(/\\/g,'/').toLowerCase();
      const selected=new Map(wanted.map(file=>[key(file.path),file.size]));
      const matches = file => selected.has(key(file.name)) &&
        (file.size == null || selected.get(key(file.name)) == null || Number(file.size) === selected.get(key(file.name)));
      const skipped=details.files.filter(file=>!matches(file)).map(file=>file.index);
      const included=details.files.filter(matches).map(file=>file.index);
      if(included.length!==selected.size)
        throw Error(`qBittorrent 文件布局与原任务不一致：应选 ${selected.size} 个，仅匹配 ${included.length} 个；已保留源任务`);
      if(skipped.length)await api.get('torrents/filePrio',{method:'POST',body:new URLSearchParams({hash,id:skipped.join('|'),priority:'0'})});
      // Also restore the selected priorities. This makes retrying a partially
      // completed conversion repair an already-created qBittorrent task.
      if(included.length)await api.get('torrents/filePrio',{method:'POST',body:new URLSearchParams({hash,id:included.join('|'),priority:'1'})});
    }
    await this.compatibleTorrentCommand('start','resume',hash);
    // qBittorrent performs rechecks asynchronously. Starting after requesting
    // a recheck can race with the delayed stop and leave the task stopped.
    // Mark it running first so qBittorrent resumes it when the recheck ends.
    await this.torrentCommand('recheck',hash);
    const row=this.rows.find(item=>item.hash===hash);
    if(row)this.change(row,'downloading',{convertedFrom:provider});
    return row;
  }
  async deleteSwitchedSource(hash) {
    await this.torrentCommand('delete',hash,{deleteFiles:'true'});
    const row=this.rows.find(item=>item.hash===hash);
    if(row)this.forget(row);
  }
  async command(hash,command) {
    if (command==='clear-unconfirmed') {
      this.rows=this.rows.filter(row=>row.stage!=='unconfirmed');
      this.save();
      return;
    }
    const row=this.rows.find(row=>row.hash===hash);
    if (!row || row.stage==='recognizing') return;
    if (command==='remove') {
      await this.removeOrganizerTask(row);
      if (!['waiting','unconfirmed'].includes(row.stage))
        await this.torrentCommand('delete',hash,{deleteFiles:'true'});
      this.forget(row);
    } else if (command==='pause-download' && row.stage==='downloading' && (this.live.get(hash)?.progress ?? 0)<1) {
      await this.compatibleTorrentCommand('stop','pause',hash);
      this.live.set(hash,{...this.live.get(hash),state:'stoppedDL',speed:0});
    } else if (command==='resume-download' && row.stage==='downloading') {
      await this.compatibleTorrentCommand('start','resume',hash);
      this.live.set(hash,{...this.live.get(hash),state:'queuedDL'});
    } else if (command==='retry' && ['failed','complete'].includes(row.stage)) {
      this.change(row,row.files?.length?'recognizing':'complete',{manual:true,error:''});
      void this.poll();
    }
  }
  snapshot() {
    return {error:this.connectionError,rows:this.rows.map(({files,...row})=>({...row,...this.live.get(row.hash),...this.library.get(row.hash)}))};
  }
  async syncLibrary() {
    const rows=this.rows.filter(row=>row.taskId && ['ready','failed'].includes(row.stage));
    if (!rows.length) return;
    try {
      const data=await this.organizer.request('GET','tasks?summary=true');
      if (!Array.isArray(data.tasks)) throw Error('整理后台未返回任务状态');
      const tasks=new Map(data.tasks.map(task=>[task.uuid,task]));
      for (const row of rows) {
        if (!this.rows.includes(row)) continue;
        const task=tasks.get(row.taskId);
        const status=!task?(data.errors?.length?'unknown':'missing'):
          task.review_state==='cancelled'||task.plan_state==='cancelled'?'cancelled':
          task.error?'failed':task.plan_state==='pending'?'pending':
          task.plan_state==='completed'?'imported':'unknown';
        this.library.set(row.hash,{libraryStatus:status,libraryError:task?.error||''});
      }
    } catch (error) {
      for (const row of rows) if (this.rows.includes(row))
        this.library.set(row.hash,{libraryStatus:'unknown',libraryError:'入库状态暂时无法确认：'+error.message});
    }
  }
  async advanceJob(row) {
    try {
      // The engine derives a stable task UUID from the torrent hash. Resubmitting
      // after a lost response or expired job recovers the original review plan.
      if (!row.job) {
        const {job_id}=await this.organizer.action('recognize-torrent',{
          torrent:row.torrentHash || row.hash,path:row.root,files:row.files,title:row.sourceTitle,retry:!!row.manual,
          ...(row.downloadScope && {download_scope:row.downloadScope})
        });
        this.change(row,'recognizing',{job:job_id});
        return;
      }
      const job=await this.organizer.request('GET','jobs/'+row.job);
      if (job.state==='failed') throw Error(job.error || '识别失败');
      if (job.state==='completed') {
        if (!job.result?.task_id) throw Error(job.result?.message || '没有生成识别方案');
        this.change(row,job.result.error?'failed':'ready',{taskId:job.result.task_id,
          error:job.result.error || '',job:null,manual:false,files:job.result.error?row.files:null});
      }
    } catch (error) {
      if (error.message.includes('任务状态已失效')) this.change(row,'recognizing',{job:null});
      else this.change(row,'failed',{error:error.message,job:null});
    }
  }
  async poll() {
    if (this.busy || this.stopped) return;
    this.busy=true;
    try {
      for (const row of this.rows.filter(row=>row.stage==='recognizing')) await this.advanceJob(row);
      await this.syncLibrary();
      const watched=this.rows.filter(active);
      if (!watched.length) { this.connectionError=''; return; }
      const api=this.api ||= this.client(this.config);
      for (let i=0;i<watched.length;i+=64) {
        const batch=watched.slice(i,i+64);
        const result=await api.get('torrents/info?hashes='+batch.map(row=>row.hash).join('%7C'));
        const torrents=new Map((await result.json()).map(info=>[info.hash.toLowerCase(),info]));
        if (api!==this.api || this.stopped) return;
        this.connectionError='';
        for (const row of batch) {
          if (!this.rows.includes(row)) continue;
          const info=torrents.get(row.hash);
          if (!info) {
            this.live.delete(row.hash);
            if (row.stage==='waiting') {
              // Start a grace period for records saved before timestamps existed.
              if (!row.requestedAt) { row.requestedAt=Date.now(); this.save(); }
              if (Date.now()-row.requestedAt>=confirmationTimeout) this.change(row,'unconfirmed');
            } else if (!['unconfirmed','missing'].includes(row.stage)) this.change(row,'missing');
            continue;
          }
          this.live.set(row.hash,{progress:info.progress,speed:info.dlspeed,state:info.state,eta:info.eta});
          const complete=finished.has(info.state) && info.progress===1 && info.amount_left===0;
          const stage=complete?'complete':'downloading';
          if (row.stage!==stage) this.change(row,stage);
          if (!complete || (!row.manual && this.config.automatic===false)) continue;
          try {
            const files=selectedFiles(info,await (await api.get('torrents/files?hash='+row.hash)).json());
            if (files && this.rows.includes(row) && !this.stopped && api===this.api)
              this.change(row,'recognizing',{files,root:info.save_path,sourceTitle:info.name,job:null});
          } catch(error) { this.change(row,'failed',{error:error.message}); }
        }
      }
    } catch(error) { this.connectionError=error.message; }
    finally { this.busy=false; }
  }
  start() {
    this.timer=setInterval(()=>this.poll(),4000);
    this.timer.unref();
    void this.poll();
  }
  stop(){this.stopped=true;clearInterval(this.timer);}
}
module.exports={DownloadMonitor,QbitClient,selectedFiles};
