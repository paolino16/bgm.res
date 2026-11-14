'use strict';

const {Readable} = require('node:stream');

const origin = 'https://proapi.115.com/open/';
const refreshURL = 'https://passportapi.115.com/open/refreshToken';
const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36';
const invalidAccess = new Set([401, 40140125]);
const invalidRefresh = new Set([40140114, 40140115, 40140116, 40140119, 40140120]);

class DriveError extends Error {
  constructor(code = 0, detail = '', request = '') {
    const fallback = code === 40140117 ? '115 刷新过于频繁，请稍后重试' :
      invalidRefresh.has(code) ? '115 授权已失效，请在设置中重新导入刷新令牌' :
      code ? '115 请求失败（' + code + '）' : '115 请求失败，请检查网络后重试';
    const context = [code && detail ? '代码 '+code : '', request ? '接口 '+request : ''].filter(Boolean).join('；');
    super(detail ? '115 请求失败：' + detail + (context ? '（'+context+'）' : '') : fallback + (request ? '（接口 '+request+'）' : ''));
    this.code = code;
    this.detail = detail;
    this.request = request;
  }
}

function errorText(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return text && !/^\d+$/.test(text) ? text.slice(0, 240) : '';
}

function errorResult(result, response, url) {
  const values = [result?.code, result?.errno, result?.errNo, result?.message];
  const code = values.map(Number).find(Number.isFinite) || (!response.ok && response.status) || 0;
  const detail = [result?.message, result?.msg, result?.error, result?.errmsg, result?.code].map(errorText).find(Boolean) || '';
  let request = errorText(result?.request);
  if (!request) {
    try {
      const parsed = new URL(url);
      request = parsed.pathname.replace(/^\/open\//, '') + parsed.search;
    } catch {}
  }
  return {code, detail, request};
}

class Drive115 {
  constructor(store, safeStorage, fetch = globalThis.fetch) {
    this.store = store;
    this.safeStorage = safeStorage;
    this.fetch = fetch;
  }

  get configured() { return Boolean(this.store.get('resources.drive115Auth', null)); }

  credentials() {
    const sealed = this.store.get('resources.drive115Auth', '');
    if (!sealed) throw Error('请先在设置中导入 115 刷新令牌');
    try {
      return JSON.parse(this.safeStorage.decryptString(Buffer.from(sealed, 'base64')));
    } catch {
      throw Error('无法读取 115 授权，请在设置中重新导入刷新令牌');
    }
  }

  async request(url, {form, access} = {}) {
    let response;
    let result;
    try {
      response = await this.fetch(url, {
        method: form ? 'POST' : 'GET', body: form && new URLSearchParams(form),
        redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: {'User-Agent': userAgent, ...(access && {Authorization: 'Bearer ' + access})}
      });
      result = await response.json().catch(() => null);
    } catch {
      throw new DriveError();
    }
    if (!response.ok || ![true, 1, '1'].includes(result?.state))
      throw new DriveError(...Object.values(errorResult(result, response, url)));
    return result;
  }

  refresh(refreshToken) {
    if (this.refreshing) return this.refreshing;
    if (!this.safeStorage.isEncryptionAvailable()) throw Error('系统加密不可用，无法保存 115 授权');
    this.refreshing = this.request(refreshURL, {form: {refresh_token: refreshToken}}).then(({data}) => {
      if (!data?.access_token || !data.refresh_token || !(Number(data.expires_in) > 0))
        throw Error('115 未返回完整授权');
      const auth = {access: data.access_token, refresh: data.refresh_token, expiresAt: Date.now() + Number(data.expires_in) * 1000};
      this.store.set('resources.drive115Auth', this.safeStorage.encryptString(JSON.stringify(auth)).toString('base64'));
      this.refreshAfter = 0;
      return auth.access;
    }).catch(error => {
      if (error.code === 40140117) this.refreshAfter = Date.now() + 60000;
      throw error;
    }).finally(() => { this.refreshing = null; });
    return this.refreshing;
  }

  async connect(token) {
    token = String(token || '').trim();
    if (!/^[A-Za-z0-9._~+/=-]{16,2048}$/.test(token)) throw Error('请输入有效的 115 刷新令牌');
    if (this.refreshing) throw Error('115 正在刷新授权，请稍后再试');
    await this.refresh(token);
  }

  async access(rejected) {
    if (this.refreshing) return this.refreshing;
    const auth = this.credentials();
    const now = Date.now();
    if (auth.access !== rejected && auth.expiresAt > now &&
        (auth.expiresAt - now > 30000 || this.refreshAfter > now || rejected)) return auth.access;
    if (this.refreshAfter > now) throw new DriveError(40140117);
    try {
      return await this.refresh(auth.refresh);
    } catch (error) {
      if (error.code === 40140117 && auth.access !== rejected && auth.expiresAt > Date.now()) return auth.access;
      throw error;
    }
  }

  async api(route, options = {}) {
    const url = origin + route + (options.query ? '?' + new URLSearchParams(options.query) : '');
    const access = await this.access();
    try {
      return await this.request(url, {...options, access});
    } catch (error) {
      if (!invalidAccess.has(error.code)) throw error;
      return this.request(url, {...options, access: await this.access(access)});
    }
  }

  async findTasks(hashes) {
    const found = new Map();
    for (let page = 1; ; page++) {
      const {data} = await this.api('offline/get_task_list', {query: {page}});
      if (!Array.isArray(data?.tasks)) throw Error('115 未返回云下载任务列表');
      for (const task of data.tasks) {
        const hash = String(task.info_hash).toLowerCase();
        if (hashes.has(hash)) found.set(hash, task);
      }
      if (found.size === hashes.size || page >= (Number(data.page_count) || 1)) return found;
    }
  }

  async submit(magnet) {
    const {data} = await this.api('offline/add_task_urls', {form: {urls: magnet, wp_path_id:''}});
    const item = Array.isArray(data) ? data[0] : data;
    if (![true, 1, '1'].includes(item?.state) || !/^[a-f0-9]{40}$/i.test(item.info_hash))
      throw new DriveError(Number(item?.code || item?.errno), errorText(item?.message || item?.msg), 'offline/add_task_urls');
    return item.info_hash.toLowerCase();
  }

  async deleteTask(infoHash, deleteFiles = false) {
    await this.api('offline/del_task',{form:{info_hash:infoHash,del_source_file:deleteFiles?'1':'0'}});
  }

  async files(task) {
    if (!/^\d+$/.test(String(task.file_id)) || Number(task.file_id) === 0) throw Error('115 未返回云下载结果');
    const list = async function* (client, cid) {
      for (let offset = 0; ; ) {
        const result = await client.api('ufile/files', {query: {cid, offset, limit: 200, show_dir: 1, cur: 1}});
        if (!Array.isArray(result.data)) throw Error('115 未返回文件列表');
        yield* result.data;
        offset += result.data.length;
        if (!result.data.length || offset >= Number(result.count || offset)) return;
      }
    };
    const result = [];
    const directory = async (id, prefix, seen) => {
      if (seen.has(id)) throw Error('115 文件夹列表出现循环');
      seen.add(id);
      for await (const row of list(this, id)) {
        const relative = prefix + row.fn;
        if (String(row.fc) === '0') await directory(String(row.fid), relative + '/', seen);
        else result.push(toFile(row, relative));
      }
    };
    // The task result may be a single file. Its parent listing identifies that
    // exact entry without accidentally including unrelated files in the folder.
    let folderName;
    if (task.wp_path_id != null) {
      for await (const row of list(this, task.wp_path_id)) {
        if (String(row.fid) !== String(task.file_id)) continue;
        if (String(row.fc) !== '0') return [toFile(row, row.fn)];
        folderName = row.fn;
        break;
      }
    }
    if (!folderName) {
      const location = await this.cloudPath(task);
      if (location.single) throw Error('115 未返回云下载文件信息');
      folderName = location.parts.at(-1);
    }
    if (typeof folderName !== 'string' || !folderName || /[\\/]/.test(folderName))
      throw Error('115 返回了无效的云下载目录名');
    await directory(String(task.file_id), '', new Set());
    if (!result.length) throw Error('115 云下载结果没有文件');
    return result.map(file => ({...file, localPath:folderName + '/' + file.path}));
  }

  async downloadURL(file) {
    const {data} = await this.api('ufile/downurl', {form: {pick_code: file.pickCode}});
    const value = data?.[file.id]?.url?.url;
    try {
      const url = new URL(value);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') throw Error();
      return url.href;
    } catch { throw Error('115 未返回有效的下载链接'); }
  }

  async cloudPath(task) {
    const {data} = await this.api('folder/get_info', {query:{file_id:task.file_id}});
    if (!data?.file_name || !Array.isArray(data.paths)) throw Error('115 未返回云端文件路径');
    const parts = data.paths.filter(item => String(item.file_id) !== '0').map(item => item.file_name);
    return {parts:[...parts,data.file_name], single:String(data.file_category) !== '0'};
  }
}

function electronFetch(net, url, options = {}) {
  return new Promise((resolve, reject) => {
    const {signal, method = 'GET', redirect = 'follow', headers = {}, body} = options;
    signal?.throwIfAborted();
    const request = net.request({url, method, redirect, useSessionCookies:false});
    const abort = () => {
      request.abort();
      reject(signal.reason);
    };
    signal?.addEventListener('abort', abort, {once:true});
    request.once('close', () => signal?.removeEventListener('abort', abort));
    request.on('error', reject);
    request.once('response', message => {
      const resultHeaders = new Headers();
      for (const [name, values] of Object.entries(message.headers))
        for (const value of [].concat(values)) resultHeaders.append(name, value);
      const empty = [204, 205, 304].includes(message.statusCode);
      if (empty) message.resume();
      resolve(new Response(empty ? null : Readable.toWeb(message), {status:message.statusCode, headers:resultHeaders}));
    });
    for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
    if (body instanceof URLSearchParams) request.setHeader('Content-Type', 'application/x-www-form-urlencoded');
    request.end(body?.toString());
  });
}

function toFile(row, relative) {
  const size = Number(row.fs);
  if (!row.fid || !row.pc || typeof relative !== 'string' || !Number.isSafeInteger(size) || size < 0)
    throw Error('115 返回了无效的文件信息');
  return {id: String(row.fid), pickCode: row.pc, path: relative, size, sha1: /^[a-f0-9]{40}$/i.test(row.sha1) ? row.sha1.toLowerCase() : ''};
}

module.exports = {Drive115, userAgent, electronFetch};
