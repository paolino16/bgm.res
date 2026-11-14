'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const {randomBytes} = require('node:crypto');

const origin = 'http://127.0.0.1:5244';
const mount = '/115';
const loginKey = 'resources.drive115OpenListLogin';

class OpenList115 {
  constructor(store, safeStorage, client115, fetch = globalThis.fetch, loginFile) {
    this.store = store;
    this.safeStorage = safeStorage;
    this.client115 = client115;
    this.fetch = fetch;
    this.loginFile = loginFile;
  }

  async request(route, body, token) {
    let response;
    try {
      response = await this.fetch(origin + route, {
        method:body === undefined ? 'GET' : 'POST', redirect:'error',
        headers:{...(body !== undefined && {'Content-Type':'application/json'}), ...(token && {Authorization:token})},
        body:body === undefined ? undefined : JSON.stringify(body), signal:AbortSignal.timeout(25000)
      });
    } catch { throw Object.assign(Error('OpenList 暂时无法连接，请检查本机后台任务'),{code:0}); }
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.code !== 200) {
      const code = response.status === 429 ? 429 : Number(result?.code) || response.status;
      const error = Object.assign(Error('OpenList 请求失败（' + code + '）'), {code});
      Object.defineProperty(error,'serverMessage',{value:typeof result?.message === 'string' ? result.message : ''});
      const retry = response.headers?.get('retry-after');
      if (retry) error.retryAfter = /^\d+$/.test(retry) ? Number(retry)*1000 : Math.max(0,Date.parse(retry)-Date.now());
      throw error;
    }
    return result.data;
  }

  async login() {
    let saved = this.store.get(loginKey, '');
    if (this.loginFile) saved ||= await fs.readFile(this.loginFile,'utf8').catch(error=>{
      if (error.code === 'ENOENT') return '';
      throw error;
    });
    if (!saved) {
      const state = await this.request('/api/public/init_status');
      if (state.initialized) throw Error('本机 OpenList 已配置管理员，需要先关联 bgm.res 的下载设置');
      if (!this.safeStorage.isEncryptionAvailable()) throw Error('系统加密不可用，无法保存 OpenList 登录信息');
      const credentials = {username:'admin',password:randomBytes(24).toString('hex')};
      // Keep the credentials before initialization so a lost reply can be retried.
      saved = this.safeStorage.encryptString(JSON.stringify(credentials)).toString('base64');
      if (this.loginFile) await fs.writeFile(this.loginFile,saved,{flag:'wx'});
      else this.store.set(loginKey,saved);
    }
    const credentials = JSON.parse(this.safeStorage.decryptString(Buffer.from(saved,'base64')));
    const state = await this.request('/api/public/init_status');
    if (!state.initialized) await this.request('/api/public/init/setup',credentials);
    const result = await this.request('/api/auth/login',credentials);
    return result.token;
  }

  async admin(route, body) {
    this.token ||= await this.login();
    try {
      return await this.request(route,body,this.token);
    } catch (error) {
      if (error.code !== 401) throw error;
      this.token = await this.login();
      return this.request(route,body,this.token);
    }
  }

  async storage(mountPath = mount) {
    for (let page = 1; ; page++) {
      const data = await this.admin('/api/admin/storage/list?page='+page+'&per_page=100');
      const item = data?.content?.find(entry => entry.mount_path === mountPath);
      if (item || !data?.content?.length || page * 100 >= Number(data.total || 0)) return item;
    }
  }

  async setup(auth, existing) {
    if (existing && existing.driver !== '115 Open') throw Error('OpenList 的 /115 挂载路径已被其他存储使用');
    const addition = existing ? JSON.parse(existing.addition) : {};
    const config = {...existing,mount_path:mount,driver:'115 Open',order:0,web_proxy:true,enable_sign:false,
      cache_expiration:1,addition:JSON.stringify({...addition,root_folder_id:'0',page_size:200,
        access_token:auth.access,refresh_token:auth.refresh})};
    await this.admin('/api/admin/storage/' + (existing ? 'update' : 'create'),config);
    const storage = await this.storage();
    if (storage?.status !== 'work') throw Error('OpenList 未能挂载 115，请检查 115 授权');
    return storage;
  }

  ensure() {
    if (!this.preparing) this.preparing = (async () => {
      const existing = await this.storage();
      if (!existing) return this.setup(this.client115.credentials());
      if (existing.driver !== '115 Open' || existing.status !== 'work')
        throw Error('OpenList 的 115 挂载不可用，请检查 115 授权');
      return existing;
    })().finally(() => { this.preparing = null; });
    return this.preparing;
  }

  async replaceAuthorization(auth) {
    return this.setup(auth,await this.storage());
  }

  async access(rejected) {
    let storage = await this.ensure();
    let access = JSON.parse(storage.addition).access_token;
    if (access === rejected) {
      // A forced listing gives OpenList's own 115 driver a chance to refresh.
      await this.admin('/api/fs/list',{path:mount,refresh:true,page:1,per_page:1});
      storage = await this.storage();
      access = JSON.parse(storage.addition).access_token;
    }
    return access;
  }

  async listFiles(remoteDir, refresh = false) {
    const files = new Map();
    const per_page = 200;
    for (let page = 1;;page++) {
      const data = await this.admin('/api/fs/list',{path:remoteDir,page,per_page,...(refresh && page===1 && {refresh:true})});
      const entries = data?.content || [];
      for (const entry of entries) if (!entry.is_dir) files.set(entry.name,entry);
      if (!entries.length || page * per_page >= data.total) return files;
    }
  }

  async downloadURL(cloudPath, file, directories, mountPath = mount) {
    const remoteDir = [mountPath,...cloudPath.slice(0,-1)].join('/');
    if (!directories.has(remoteDir)) {
      const listing = this.listFiles(remoteDir, mountPath !== mount);
      directories.set(remoteDir,listing);
      listing.catch(() => { if (directories.get(remoteDir) === listing) directories.delete(remoteDir); });
    }
    const info = (await directories.get(remoteDir)).get(cloudPath.at(-1));
    if (Number(info?.size) !== file.size) throw Error('OpenList 文件与云下载任务不一致：' + file.path);
    const url = new URL(origin + '/d' + mountPath + '/' + cloudPath.map(encodeURIComponent).join('/'));
    if (info.sign) url.searchParams.set('sign',info.sign);
    return url.href;
  }
}

class Aria2Local {
  constructor(configPath = path.join(process.env.LOCALAPPDATA || '', 'bgm-res-download-services/Aria2/data/aria2.conf'),
    fetch = globalThis.fetch, endpoint = 'http://127.0.0.1:6800/jsonrpc', secret) {
    this.configPath = configPath;
    this.fetch = fetch;
    this.endpoint = endpoint;
    this.secret = secret;
  }

  async rpcToken() {
    if (!this.secret) {
      const config = await fs.readFile(this.configPath,'utf8').catch(() => '');
      this.secret = /^rpc-secret=(.+)$/m.exec(config)?.[1].trim();
      if (!this.secret) throw Error('找不到本机 Aria2 的 RPC 配置');
    }
    return 'token:'+this.secret;
  }

  call(method, ...params) {
    return this.callWithSignal(method, undefined, ...params);
  }

  async callWithSignal(method, signal, ...params) {
    const token = await this.rpcToken();
    signal?.throwIfAborted();
    const controller = signal && new AbortController();
    const abort = () => controller.abort(signal.reason);
    const timer = controller && setTimeout(() => controller.abort(),15000);
    signal?.addEventListener('abort',abort,{once:true});
    let data;
    try {
      data = await this.request('aria2.'+method,[token,...params],controller?.signal);
    } finally {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
    }
    if (method==='tellStatus' && /not found/i.test(data.error?.message || '')) return null;
    if (!Object.hasOwn(data,'result')) throw Error('Aria2 操作失败（' + method + '）');
    return data.result;
  }

  async request(method, params, signal = AbortSignal.timeout(15000)) {
    let response;
    try {
      response = await this.fetch(this.endpoint,{
        method:'POST',redirect:'error',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
        signal
      });
    } catch { throw Object.assign(Error('Aria2 暂时无法连接，请检查本机后台任务'),{code:0}); }
    const data = await response.json().catch(() => null);
    if (!data || (!response.ok && !data.error)) {
      throw Error('Aria2 操作失败（' + method + '）');
    }
    return data;
  }

  status(gid) {
    return this.call('tellStatus',gid,['status','completedLength','downloadSpeed','errorCode','files']);
  }

  async statuses(gids, signal, includePaths = false) {
    const fields = ['status','completedLength','downloadSpeed','errorCode','verifiedLength','verifyIntegrityPending'];
    if (includePaths) fields.push('files');
    const result = await this.batch('tellStatus',gids,signal,fields);
    return result.map(item => {
      if (Array.isArray(item) && item[0]?.status) return item[0];
      if (/not found/i.test(item?.message || '')) return null;
      throw Error('Aria2 下载状态查询失败');
    });
  }

  async checksums(gids, signal) {
    const result = await this.batch('getOption',gids,signal);
    return result.map(item => Array.isArray(item) && Boolean(item[0]?.checksum));
  }

  async batch(method, gids, signal, ...params) {
    const token = await this.rpcToken();
    const calls = gids.map(gid => ({methodName:'aria2.'+method,params:[token,gid,...params]}));
    signal?.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal?.addEventListener('abort',abort,{once:true});
    const timer = setTimeout(() => controller.abort(),4000);
    let result;
    try {
      ({result} = await this.request('system.multicall',[calls],controller.signal));
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
    }
    if (!Array.isArray(result) || result.length!==gids.length) throw Error('Aria2 批量状态查询失败');
    return result;
  }

  add(gid, url, partial) {
    // bgm.res checks the expected size and SHA-1 before publishing the file.
    return this.call('addUri',[url],{
      gid,dir:path.dirname(partial),out:path.basename(partial),continue:'true',
      'auto-file-renaming':'false','allow-overwrite':'false','file-allocation':'none',
      'max-tries':'10','retry-wait':'5','split':'1','max-connection-per-server':'1'
    });
  }
}

module.exports = {OpenList115,Aria2Local};
