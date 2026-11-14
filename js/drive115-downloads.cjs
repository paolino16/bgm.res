'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const {createHash, randomUUID} = require('node:crypto');
const {Readable, Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {setTimeout: wait} = require('node:timers/promises');
const {DownloadMonitor} = require('./qbit-monitor.cjs');
const {Drive115, userAgent} = require('./drive115.cjs');
const {Drive115DiskConcurrency} = require('./drive115-disks.cjs');
const {runWebSeed, defaultWebSeedConnections, maxWebSeedConnections} = require('./drive115-webseed.cjs');
const {OpenListPikPak, states:openListStates, taskError} = require('./openlist-pikpak.cjs');

const key = 'resources.drive115Downloads';
const presetKey = 'resources.downloadDirectories';
const webSeedConnectionsKey = 'resources.drive115WebSeedConnections';
const diskWebSeedConnectionsKey = 'resources.drive115DiskWebSeedConnections';
const hashPattern = /^[a-f0-9]{40}$/i;
const diskError = new Set(['ENOENT', 'ENODEV', 'ENXIO', 'EIO', 'ENOTDIR']);
const cloudStages = new Set(['cloud-submit', 'cloud-confirm', 'cloud']);
const legacyTransferErrors = new Set(['115 文件传输中断，请重试', 'AbortSignal.any is not a function']);
const cloudRateLimitCodes = new Set([405, 429, 770004]);
const cloudRateLimitMessage = /(?:770004|已达到当前访问上限|请求过于频繁|操作太频繁)/;
const apiRateLimitKey = 'resources.drive115ApiRateLimit';
const apiRateLimitDelays = [60, 120, 300, 600, 1800, 2700, 3600];
const apiRateLimitResetAfter = 5 * 60 * 1000;
const apiRateLimitHardResetAfter = 6 * 60 * 60 * 1000;
const cloudPollDelays = [15, 30, 60];
const retryDelays = [15, 30, 60, 120, 300];
const integrityRetryDelays = [3, 10];
const cloudErrors = {
  'cloud-submit': 'cloud-confirm',
  'cloud-confirm': 'cloud-confirm',
  cloud: 'cloud'
};
const base32 = 'abcdefghijklmnopqrstuvwxyz234567';

function isCloudRateLimit(error) {
  return cloudRateLimitCodes.has(Number(error?.code)) || cloudRateLimitMessage.test(error?.message || '');
}

function isShared115Backoff(error) {
  return isCloudRateLimit(error) || Number(error?.ariaCode) === 29 ||
    /115 Web Seed[^\n]*Aria2 29/.test(error?.message || '');
}

class TransferInterrupted extends Error {}
class CloudRateLimited extends TransferInterrupted {
  constructor(message, code = 770004) {
    super(message);
    this.code = code;
  }
}
class IntegrityError extends Error {}
class IntegrityRetry extends Error {
  constructor(message, delay) {
    super(message);
    this.delay = delay;
  }
}

function webSeedId(hash, attempt = 0) {
  const bytes = createHash('sha256').update(hash+'\0'+attempt).digest();
  let value = 0, bits = 0, result = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      result += base32[(value >>> (bits - 5)) & 31];
      bits -= 5;
      if (result.length === 10) return result;
    }
  }
  return result;
}

function directorySettings(store) {
  const saved = store.get(presetKey, null);
  if (saved) return saved;
  const directories = [];
  const add = (name, value) => {
    if (!path.isAbsolute(value || '')) return;
    const normalized = path.normalize(value);
    if (!directories.some(row => row.path.toLowerCase() === normalized.toLowerCase()))
      directories.push({name, path: normalized});
  };
  if (process.env.APPDATA) {
    const qbit = path.join(process.env.APPDATA, 'qBittorrent');
    try {
      const ini = fs.readFileSync(path.join(qbit, 'qBittorrent.ini'), 'utf8');
      const defaultPath = /^Session\\DefaultSavePath=(.+)$/m.exec(ini)?.[1].trim().replace(/\\\\/g, '\\');
      add('默认下载目录', defaultPath);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('无法读取 qBittorrent 默认目录');
    }
    try {
      const categories = JSON.parse(fs.readFileSync(path.join(qbit, 'categories.json'), 'utf8').replace(/^\uFEFF/, ''));
      for (const [name, entry] of Object.entries(categories).sort(([a], [b]) => b.length - a.length)) add(name, entry?.save_path);
    } catch (error) {
      if (error.code !== 'ENOENT') console.warn('无法读取 qBittorrent 分类目录');
    }
  }
  const defaults = {directories, defaultPath: directories[0]?.path || ''};
  store.set(presetKey, defaults);
  return defaults;
}

function setDirectories(store, input) {
  if (!Array.isArray(input?.directories)) throw Error('下载目录设置无效');
  const directories = input.directories.map(item => {
    const name = String(item.name || '').trim();
    const value = String(item.path || '').trim();
    if (!name || !path.isAbsolute(value)) throw Error('请为每项填写名称和绝对路径');
    return {name, path: path.normalize(value)};
  });
  const distinct = field => new Set(directories.map(row => row[field].toLowerCase())).size === directories.length;
  if (!distinct('name') || !distinct('path')) throw Error('目录名称和路径不能重复');
  const defaultPath = directories.find(row => row.path === path.normalize(String(input.defaultPath || '')))?.path
    || directories[0]?.path || '';
  const saved = {directories, defaultPath};
  store.set(presetKey, saved);
  return saved;
}

function safeRelative(value) {
  const parts = String(value).split(/[\\/]/);
  if (parts.some(part => !part || part === '.' || part === '..' ||
      /[<>:"|?*\x00-\x1f]|[. ]$|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))
    throw Error('115 文件名无法安全保存：' + value);
  return parts;
}

function matchFiles(wanted, available) {
  if (!wanted?.length) return null;
  const keyFor = (name, size) => name.replace(/\\/g, '/') + '\0' + size;
  const byPath = new Map(available.map(file => [keyFor(file.path, file.size), file]));
  // Multi-file torrent previews may include the torrent root, while the 115
  // listing is relative to that root.
  const parts = wanted.map(file => file.path.replace(/\\/g, '/').split('/'));
  const sharedRoot = parts.every(item => item.length > 1 && item[0] === parts[0][0]);
  const valid = result => result.every(Boolean) && new Set(result).size === wanted.length;
  const exact = wanted.map(file => byPath.get(keyFor(file.path, file.size)));
  const stripped = sharedRoot && parts.map((item,index) => byPath.get(keyFor(item.slice(1).join('/'), wanted[index].size)));
  if (valid(exact) && stripped && valid(stripped) && exact.some((file,index) => file !== stripped[index])) return null;
  if (valid(exact)) return exact;
  return stripped && valid(stripped) ? stripped : null;
}

async function fileStat(filename) {
  try {
    const stat = await fsp.lstat(filename);
    if (!stat.isFile() || stat.isSymbolicLink()) throw Error('目标路径不是普通文件：' + filename);
    return stat;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

async function checkIntegrity(filename, file, signal, knownStat, onRead) {
  const stat = knownStat || await fileStat(filename);
  if (stat?.size !== file.size) return {kind:'size',expected:file.size,actual:stat?.size ?? null};
  if (!file.sha1) return null;
  const digest = createHash('sha1');
  for await (const chunk of fs.createReadStream(filename, {signal})) {
    digest.update(chunk);
    onRead?.(chunk.length);
  }
  const actual = digest.digest('hex');
  return actual === file.sha1 ? null : {kind:'sha1',expected:file.sha1,actual};
}

async function verify(filename, file, signal, knownStat) {
  return !(await checkIntegrity(filename, file, signal, knownStat));
}

class VerificationProgress {
  constructor(files, row, publish) {
    this.localTotal = files.reduce((sum,file) => sum+file.size,0);
    this.local = new Map(files.filter(file => row.finished?.[file.id]).map(file => [file.id,file.size]));
    this.aria = new Map();
    this.publish = publish;
    this.measuredBytes = 0;
    this.samples = [];
  }

  expectAria(file) {
    if (!this.aria.has(file.id)) this.aria.set(file.id,{size:file.size,done:0,sampled:false});
  }

  updateAria(file, status) {
    if (status?.verifiedLength !== undefined || status?.verifyIntegrityPending==='true') this.expectAria(file);
    const work = this.aria.get(file.id);
    if (!work) return;
    if (status?.status==='complete') work.done = work.size;
    else if (status?.verifiedLength !== undefined) {
      const done = Math.min(work.size,Number(status.verifiedLength)||0);
      if (work.sampled) this.measure(Math.max(0,done-work.done));
      work.done = done;
      work.sampled = true;
    }
  }

  updateLocal(file, bytes, finished = false) {
    const previous = this.local.get(file.id) || 0;
    this.local.set(file.id,finished ? file.size : Math.min(file.size,previous+bytes));
    if (!finished) this.measure(bytes);
    this.report(finished);
  }

  measure(bytes) {
    if (!bytes) return;
    this.measuredBytes += bytes;
    this.measuredAt = Date.now();
  }

  report(force = false) {
    const now = Date.now();
    if (!force && now-(this.reportedAt || 0)<250) return;
    this.reportedAt = now;
    if (!this.samples.length || now-this.samples.at(-1).time>=250)
      this.samples.push({time:now,bytes:this.measuredBytes});
    while (this.samples.length>1 && now-this.samples[0].time>10000) this.samples.shift();
    let total = this.localTotal;
    let done = [...this.local.values()].reduce((sum,bytes) => sum+bytes,0);
    for (const work of this.aria.values()) {
      total += work.size;
      done += work.done;
    }
    const first = this.samples[0];
    const elapsed = now-first.time;
    const speed = elapsed>=750 && now-this.measuredAt<=4000 ? (this.measuredBytes-first.bytes)*1000/elapsed : 0;
    this.publish({verificationProgress:total ? done/total : 1,
      verificationEta:speed>0 && total>done ? (total-done)/speed : null,verificationMeasuredAt:this.measuredAt});
  }
}

async function readOverlap(partial, size) {
  const tail = Buffer.alloc(Math.min(size, 64 * 1024));
  if (!tail.length) return tail;
  const handle = await fsp.open(partial, 'r');
  try {
    const {bytesRead} = await handle.read(tail, 0, tail.length, size - tail.length);
    if (bytesRead !== tail.length || (await handle.stat()).size !== size)
      throw Error('115 临时文件在续传前发生变化');
    return tail;
  } finally {
    await handle.close();
  }
}

async function destination(root, relative, createDirectories = true) {
  const parts = safeRelative(relative);
  const realRoot = await fsp.realpath(root);
  if (!(await fsp.stat(realRoot)).isDirectory()) throw Error('保存位置不是文件夹');
  let parent = realRoot;
  for (const component of parts.slice(0, -1)) {
    parent = path.join(parent, component);
    if (createDirectories) await fsp.mkdir(parent).catch(error => { if (error.code !== 'EEXIST') throw error; });
    const stat = await fsp.lstat(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw Error('保存路径包含链接或非目录：' + parent);
  }
  return path.join(parent, parts.at(-1));
}

async function preserveFile(source,target, copy = false) {
  if (!(await fileStat(source))) return false;
  if (await fileStat(target)) return true;
  if (copy) {
    await fsp.copyFile(source,target,fs.constants.COPYFILE_EXCL);
    return true;
  }
  try { await fsp.link(source,target); }
  catch (error) {
    if (!['EXDEV','EPERM','ENOTSUP','EOPNOTSUPP'].includes(error.code)) throw error;
    await fsp.copyFile(source,target,fs.constants.COPYFILE_EXCL);
  }
  return true;
}

function partialPath(target, hash, fileId) {
  const suffix = createHash('sha1').update(fileId).digest('hex').slice(0,10);
  return path.join(path.dirname(target), `.bgm-115-${hash}-${suffix}.part`);
}

function outputIdentity(stat) {
  return {dev:stat.dev,ino:stat.ino,birthtimeMs:stat.birthtimeMs,mtimeMs:stat.mtimeMs};
}

async function transfer(client, file, partial, size, signal, progress) {
  const headers = {'User-Agent': userAgent, 'Accept-Encoding': 'identity'};
  const overlap = await readOverlap(partial, size);
  const start = size - overlap.length;
  if (size) headers.Range = 'bytes=' + start + '-';
  let url;
  try {
    url = await client.downloadURL(file);
  } catch (error) {
    if (isCloudRateLimit(error)) throw new CloudRateLimited(error.message,error.code);
    if (error.code === 0 || error.code === 40140117 || [429,500,502,503,504].includes(error.code))
      throw new TransferInterrupted('暂时无法获取 115 下载链接：' + error.message);
    throw error;
  }
  const timeout = new AbortController();
  signal.throwIfAborted();
  const abort = () => timeout.abort();
  signal.addEventListener('abort', abort, {once:true});
  const combined = timeout.signal;
  const timer = setTimeout(() => timeout.abort(), 30000);
  try {
    let response;
    try {
      response = await client.fetch(url, {headers, signal: combined});
    } catch {
      throw new TransferInterrupted(timeout.signal.aborted && !signal.aborted ?
        '115 下载连接 30 秒内未响应' : '无法建立 115 下载连接');
    }
    timer.refresh();
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      const ErrorType = [401,403,408,429,500,502,503,504].includes(response.status) ? TransferInterrupted : Error;
      throw new ErrorType('115 下载失败（HTTP ' + response.status + '）');
    }
    if (size && response.status === 200) {
      await response.body.cancel();
      return false;
    }
    if (size && (response.status !== 206 ||
        response.headers.get('content-range') !== `bytes ${start}-${file.size - 1}/${file.size}`)) {
      await response.body.cancel();
      throw Error('115 返回的续传范围不符，请重试');
    }
    if (!size && response.status !== 200) {
      await response.body.cancel();
      throw Error('115 未返回完整文件数据');
    }
    let matched = 0;
    const meter = new Transform({
      transform(chunk, _, done) {
        timer.refresh();
        const checking = Math.min(chunk.length, overlap.length - matched);
        if (checking) {
          if (!chunk.subarray(0, checking).equals(overlap.subarray(matched, matched + checking)))
            return done(new IntegrityError('115 断点附近的字节与本地临时文件不一致'));
          matched += checking;
          chunk = chunk.subarray(checking);
        }
        size += chunk.length;
        if (size > file.size) return done(Error('115 返回的数据超过预期文件大小'));
        progress(size);
        done(null, chunk);
      }
    });
    try {
      await pipeline(Readable.fromWeb(response.body), meter, fs.createWriteStream(partial, {flags: size ? 'a' : 'w'}), {signal: combined});
    } catch (error) {
      if (!signal.aborted && timeout.signal.aborted)
        throw new TransferInterrupted('115 文件传输 30 秒没有进展');
      if (error instanceof TypeError || error.code === 'ERR_STREAM_PREMATURE_CLOSE' ||
          /^(?:ECONNRESET|ETIMEDOUT|EPIPE)$/.test(error.code) || /^net::ERR_/.test(error.message))
        throw new TransferInterrupted('115 下载连接提前断开');
      throw error;
    }
    if (size !== file.size) throw new TransferInterrupted('115 连接已结束，文件尚未收完');
    return true;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

async function saveIntegrityFailure(partial, failure) {
  if (failure.actual === null) return failure;
  const retained = partial + '.failed';
  await fsp.rename(partial, retained);
  return {...failure, retained};
}

class Drive115Downloads extends DownloadMonitor {
  constructor(store, organizer, safeStorage, fetch, localBackends) {
    super(store, organizer, safeStorage, key);
    this.transfers = new Map();
    this.pausing = new Set();
    this.removing = new Set();
    this.webSeedMetadata = new WeakMap();
    this.diskMonitor = localBackends?.diskMonitor;
    this.diskConcurrency = new Map();
    this.queueMessages = new Map();
    this.nextCloudPollAt = 0;
    this.nextPikPakPollAt = 0;
    this.pikpakRetryAt = 0;
    this.localQueueOrder = this.rows.reduce((last, row) => Math.max(last, row.localQueueOrder || 0), 0);
    this.unclaimedAriaRows = this.diskMonitor ? this.rows.filter(row =>
      Object.keys(row.ariaJobs || {}).length && ['local-queued','downloading','verifying','paused','retry-wait','disk-wait','local-error'].includes(row.stage)) : [];
    this.client115 = new Drive115(store, safeStorage, fetch);
    const savedRateLimit = store.get(apiRateLimitKey, null);
    this.apiRateLimit = savedRateLimit && Number.isInteger(savedRateLimit.attempt) &&
      Number.isFinite(savedRateLimit.retryAt) && Number.isFinite(savedRateLimit.lastLimitedAt) ? savedRateLimit : null;
    const limitedRow = this.rows.find(row => row.provider !== 'pikpak' && cloudRateLimitMessage.test(row.error || ''));
    if (!this.apiRateLimit && limitedRow) this.registerApiRateLimit({message:limitedRow.error,code:770004});
    let recoveredRateLimit = false;
    for (const row of this.rows) {
      if (row.provider === 'pikpak' || row.stage !== 'cloud-error' || !cloudRateLimitMessage.test(row.error || '')) continue;
      row.stage = row.resumeStage || 'cloud';
      row.retryAt = this.currentApiRateLimit()?.retryAt || null;
      recoveredRateLimit = true;
    }
    if (recoveredRateLimit) this.save();
    if (localBackends) {
      const {OpenList115,Aria2Local} = require('./drive115-backends.cjs');
      this.openList = localBackends.openList || new OpenList115(store,safeStorage,this.client115,undefined,localBackends.loginFile);
      this.aria2 = localBackends.aria2 || new Aria2Local();
      this.pikpak = new OpenListPikPak(this.openList);
      this.loadWebSeed = localBackends.loadWebSeed;
      this.loadTorrentData = localBackends.loadTorrentData;
      this.client115.access = rejected => this.openList.access(rejected);
    }
  }

  preferences() {
    return {configured: this.client115.configured, ...directorySettings(this.store)};
  }

  async pikpakPreferences() {
    try {
      if (!this.pikpak) throw Error('PikPak 需要本机 OpenList 和 Aria2');
      await this.pikpak.check();
      return {...directorySettings(this.store), configured:true};
    } catch (error) {
      return {...directorySettings(this.store), configured:false, error:error.message};
    }
  }

  openListFor(row) {
    return row.provider === 'pikpak' ? this.pikpak : this.openList;
  }

  deferPikPak(error) {
    this.pikpakRetryAt = Math.max(this.pikpakRetryAt,Date.now()+Math.max(60000,error.retryAfter || 0));
    return this.pikpakRetryAt;
  }

  currentApiRateLimit(now = Date.now()) {
    return this.apiRateLimit?.retryAt > now ? this.apiRateLimit : null;
  }

  registerApiRateLimit(error, now = Date.now()) {
    if (this.apiRateLimit?.retryAt > now) return this.apiRateLimit.retryAt;
    const recent = this.apiRateLimit && now - this.apiRateLimit.lastLimitedAt < apiRateLimitHardResetAfter;
    const attempt = recent ? Math.min(this.apiRateLimit.attempt + 1, apiRateLimitDelays.length - 1) : 0;
    const retryAt = now + apiRateLimitDelays[attempt] * 1000;
    this.apiRateLimit = {attempt,retryAt,lastLimitedAt:now,error:error.message,code:Number(error.code) || 770004};
    this.store.set(apiRateLimitKey,this.apiRateLimit);
    return retryAt;
  }

  noteApiSuccess(now = Date.now()) {
    if (!this.apiRateLimit || now < this.apiRateLimit.retryAt ||
        now - this.apiRateLimit.lastLimitedAt < apiRateLimitResetAfter) return;
    this.apiRateLimit = null;
    this.store.set(apiRateLimitKey,null);
  }

  cloudPollDelay(rows, now = Date.now()) {
    const latestStart = Math.max(0,...rows.map(row => Number(row.confirmedAt || row.requestedAt) || 0));
    const age = latestStart ? Math.max(0,now-latestStart) : Infinity;
    return (age < 60 * 1000 ? cloudPollDelays[0] : age < 10 * 60 * 1000 ? cloudPollDelays[1] : cloudPollDelays[2]) * 1000;
  }

  async diskPreferences() {
    await this.diskMonitor?.refresh();
    const fallback = this.webSeedPreferences().connections;
    const saved = this.store.get(diskWebSeedConnectionsKey, {});
    return (this.diskMonitor?.settings(this.store) || []).map(disk => ({...disk,
      webSeedConnections:Number.isInteger(saved[disk.id]) && saved[disk.id] >= 1 &&
        saved[disk.id] <= maxWebSeedConnections ? saved[disk.id] : fallback,
      maxWebSeedConnections}));
  }

  setDiskLimits(entries) {
    if (entries.some(entry => !Number.isInteger(entry.webSeedConnections) || entry.webSeedConnections < 1 ||
        entry.webSeedConnections > maxWebSeedConnections))
      throw Error(`WebSeed 并行连接数须为 1 到 ${maxWebSeedConnections} 的整数`);
    this.diskMonitor.setLimits(this.store, entries);
    const saved = {...this.store.get(diskWebSeedConnectionsKey, {})};
    for (const {id, webSeedConnections} of entries) saved[id] = webSeedConnections;
    this.store.set(diskWebSeedConnectionsKey, saved);
    this.startLocalDownloads();
  }

  webSeedPreferences() {
    const saved = this.store.get(webSeedConnectionsKey, defaultWebSeedConnections);
    const connections = Number.isInteger(saved) && saved >= 1 && saved <= maxWebSeedConnections
      ? saved : defaultWebSeedConnections;
    return {connections, maxConnections:maxWebSeedConnections};
  }

  setWebSeedConnections(connections) {
    if (!Number.isInteger(connections) || connections < 1 || connections > maxWebSeedConnections)
      throw Error(`WebSeed 并行连接数须为 1 到 ${maxWebSeedConnections} 的整数`);
    this.store.set(webSeedConnectionsKey, connections);
  }

  webSeedConnections(row) {
    const disk = this.transfers.get(row)?.disk;
    const saved = this.store.get(diskWebSeedConnectionsKey, {});
    const value = disk && saved[disk];
    return Number.isInteger(value) && value >= 1 && value <= maxWebSeedConnections
      ? value : this.webSeedPreferences().connections;
  }

  async add({hash, magnet, title, root, wanted, torrentSource, trustedRoot = false, reuseFiles, convertedFrom, provider = '115'}) {
    if (!['115','pikpak'].includes(provider)) throw Error('无效的云下载服务');
    if (provider === '115' && !this.client115.configured) throw Error('请先在设置中导入 115 刷新令牌');
    if (provider === 'pikpak' && !this.pikpak) throw Error('PikPak 需要本机 OpenList 和 Aria2');
    if (!hashPattern.test(hash) || !magnet.startsWith('magnet:?')) throw Error('未取得有效的磁链');
    const uri = new URL(magnet);
    const originalHash = uri.searchParams.getAll('xt').find(value => /^urn:btih:/i.test(value))?.slice(9);
    let magnetHash = originalHash?.toLowerCase();
    if (/^[a-z2-7]{32}$/i.test(originalHash)) {
      const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
      const bits = [...originalHash.toUpperCase()].map(char => alphabet.indexOf(char).toString(2).padStart(5,'0')).join('');
      magnetHash = bits.match(/.{8}/g).map(byte => parseInt(byte,2).toString(16).padStart(2,'0')).join('');
      uri.searchParams.set('xt','urn:btih:' + magnetHash);
    }
    if (magnetHash !== hash.toLowerCase()) throw Error('磁链与种子哈希不符');
    root = trustedRoot ? await fsp.realpath(root) : this.resolveRoot(root);
    if (!(await fsp.stat(root).catch(()=>null))?.isDirectory()) throw Error('保存目录不可用');
    if (!(await fsp.stat(root).catch(() => null))?.isDirectory()) throw Error('保存目录不可用');
    hash = hash.toLowerCase();
    const openListStorageId = provider === 'pikpak' ? await this.pikpak.check() : undefined;
    if (this.rows.some(row => row.torrentHash === hash && row.root === root && !['ready','failed'].includes(row.stage) &&
        (!convertedFrom || ((row.provider || '115') === provider && row.stage !== 'paused'))))
      throw Error('这个资源已经在云下载任务中');
    if (wanted && (!Array.isArray(wanted) || !wanted.length ||
        wanted.some(file => typeof file.path !== 'string' || !Number.isSafeInteger(file.size) || file.size < 0)))
      throw Error('请选择要下载的文件');
    const id = randomUUID();
    const row={hash:id, torrentHash:hash, remoteHash:hash, provider, openListStorageId, title, sourceTitle:title,
      magnet:uri.href, root, wanted, torrentSource, convertedFrom, stage:'cloud-submit', requestedAt:Date.now()};
    try {
      if(reuseFiles)await this.stageReuseFiles(row,reuseFiles);
      this.rows.unshift(row);
      this.save();
    } catch(error) {
      const index = this.rows.indexOf(row);
      if (index !== -1) this.rows.splice(index,1);
      await this.clearWebSeed(row).catch(()=>{});
      throw error;
    }
    this.nextCloudPollAt = 0;
    if (provider === 'pikpak') this.nextPikPakPollAt = 0;
    void this.poll();
    return row;
  }

  async stageReuseFiles(row,reuseFiles) {
    row.webSeed ||= {};
    const directory=await this.seedDirectory(row);
    let preserved=0;
    for(const [relative,source] of Object.entries(reuseFiles)) {
      const staged=await destination(directory,relative);
      if(await preserveFile(source,staged,row.provider === 'pikpak' || row.convertedFrom === 'pikpak'))preserved++;
    }
    if(!preserved)throw Error('没有找到可继承的下载数据');
    row.reusedFrom=row.convertedFrom || 'qbit';
  }

  async prepareSwitchToQbit(hash, {stageForQbit = true} = {}) {
    const row=this.rows.find(item=>item.hash===hash);
    if(!row)throw Error('云下载记录不存在');
    if(this.removing.has(row) || this.pausing.has(row)) throw Error('请等当前下载操作结束后再切换');
    if(!this.loadWebSeed)throw Error('当前环境无法读取原始种子');
    if(['local-queued','downloading','verifying','retry-wait'].includes(row.stage))
      await this.command(hash,'pause-download');
    const files=(row.available||[]).filter(file=>!row.selected||row.selected.includes(file.id));
    const metadata=await this.loadWebSeed(row,false);
    if(!metadata?.files?.length)throw Error('无法取得原始种子文件布局');
    const torrentData=await this.loadTorrentData?.(row,false);
    if (row.provider === 'pikpak' && !torrentData) throw Error('无法取得原始种子，不能继承分片');
    // File selection is local task state. A later selection saved by the file
    // picker wins; otherwise use the selection captured when the task was
    // created. Locate reusable bytes from the saved file listing and workspace.
    const savedSelection=row.selected?.length&&row.available?.length
      ?row.available.filter(file=>row.selected.includes(file.id)).map(file=>({path:file.localPath??file.path}))
      : row.wanted;
    const desired=Array.isArray(savedSelection)&&savedSelection.length
      ?new Set(savedSelection.map(file=>String(file.path).replace(/\\/g,'/').toLowerCase())):null;
    const key = file => String(file).replace(/\\/g,'/').toLowerCase();
    const layout = new Map(metadata.files.map(item => [key(item.path),item]));
    const mapped = new Map();
    for (const file of files) {
      const local = key(file.localPath ?? file.path);
      let item = layout.get(local);
      if (row.provider === 'pikpak' && !item) {
        const candidates = metadata.files.filter(entry => entry.size === file.size &&
          key(entry.path).split('/').slice(1).join('/') === local);
        if (candidates.length === 1) item = candidates[0];
      }
      if (item && (row.provider !== 'pikpak' || item.size === file.size)) mapped.set(key(item.path),file);
    }
    if (row.provider === 'pikpak' && row.selected?.length && mapped.size !== row.selected.length)
      throw Error('PikPak 已选文件无法一一对应到原始种子');
    const workspace = row.webSeed ? await this.seedDirectory(row,false).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    }) : null;
    const wanted=[];
    const reuseFiles = Object.create(null);
    for(const item of metadata.files) {
      const file = mapped.get(key(item.path));
      if (desired && !desired.has(key(item.path)) && !(row.provider === 'pikpak' && file && row.selected?.length)) continue;
      let source = file && row.finished?.[file.id];
      if (!source && workspace) {
        const staged = await destination(workspace,item.path,false).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (staged && await fileStat(staged)) source = staged;
      }
      if (!source && file) {
        const output = await destination(row.root,file.localPath??file.path,false).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (output) source = partialPath(output,row.hash,file.id);
      }
      if (source && (await fileStat(source))?.size) {
        reuseFiles[item.path] = source;
        if (stageForQbit) {
          const target = await destination(row.root,item.path);
          await preserveFile(source,target,row.provider === 'pikpak');
        }
      }
      wanted.push({path:item.path,size:item.size});
    }
    if(!wanted.length)throw Error('没有可切换的种子文件');
    return {id:row.hash,hash:row.torrentHash,title:row.sourceTitle||row.title,root:row.root,wanted,torrentData,
      torrentSource:row.torrentSource,provider:row.provider || '115',reuseFiles};
  }

  async deleteSwitchedSource(hash) {
    const row=this.rows.find(item=>item.hash===hash);
    if(!row)return;
    const transfer=this.transfers.get(row);
    if(transfer){this.abortLocalTransfer(row,transfer);await transfer.done;this.transfers.delete(row);}
    if(this.aria2&&row.ariaJobs)for(const gid of Object.values(row.ariaJobs))await this.removeAria(gid);
    await this.clearPartialFiles(row);
    await this.clearWebSeed(row);
    this.forget(row);
  }

  resolveRoot(value) {
    const target = directorySettings(this.store).directories.find(row => row.path === value);
    if (!target) throw Error('请从下载目录列表中选择保存位置');
    return target.path;
  }

  selection(id) {
    const row = this.rows.find(item => item.hash === id && ['choose-files','local-error'].includes(item.stage) && item.available);
    if (!row) throw Error('任务目前无法选择文件');
    return {title:row.title, root:row.root, ids:row.selected || null,
      files:row.available.map(({id,path,localPath,size}) => ({id,path:localPath ?? path,size}))};
  }

  async select(id, ids, root, renameConflicts) {
    const row = this.rows.find(item => item.hash === id && ['choose-files','local-error'].includes(item.stage) && item.available);
    if (!row || !Array.isArray(ids) || !ids.length) throw Error('请选择要下载的文件');
    if (this.removing.has(row)) throw Error('正在清除下载记录，请稍候');
    root = root === row.root ? row.root : this.resolveRoot(root);
    const stage = row.stage;
    const picked = row.available.filter(file => ids.includes(file.id));
    if (picked.length !== ids.length) throw Error('选中的文件已失效');
    if (!(await fsp.stat(root).catch(() => null))?.isDirectory()) throw Error('保存目录不可用');
    if (row.stage !== stage || !this.rows.includes(row) || this.removing.has(row)) throw Error('下载任务已更新');
    if (this.aria2 && row.ariaJobs) {
      for (const gid of Object.values(row.ariaJobs)) await this.removeAria(gid);
      delete row.ariaJobs;
      if (row.stage !== stage || !this.rows.includes(row) || this.removing.has(row)) throw Error('下载任务已更新');
    }
    if (row.webSeed && root!==row.root) await this.clearWebSeed(row);
    if (row.webSeed) delete row.webSeed.completed;
    this.queueFiles(row, picked, root, renameConflicts === true);
    void this.poll();
  }

  queueFiles(row, files, root, renameConflicts = false) {
    const paths = files.map(file => safeRelative(file.localPath ?? file.path).join('/').toLowerCase());
    if (new Set(paths).size !== paths.length) throw Error('勾选的文件包含同名路径');
    this.enqueueLocal(row, {root, selected:files.map(file => file.id), renameConflicts, holdLocal:false,
      finished:root === row.root ? (row.finished || {}) : {},
      ...(root !== row.root && {integrityRetries:{},integrityFailure:null})});
    this.startLocalDownloads();
  }

  async command(hash, command, confirmedOutputs = new Map()) {
    const row = this.rows.find(item => item.hash === hash);
    if (!row) return;
    if (this.removing.has(row)) throw Error('正在清除下载记录，请稍候');
    if (this.pikpakRetrying?.has(row)) throw Error('正在重试 PikPak 云下载，请稍候');
    const pausing = this.pausing.has(row);
    if (pausing && command !== 'resume-download') throw Error('正在暂停此下载，请稍候');
    if (command === 'resume-cloud' && row.stage === 'cloud-error') {
      if (row.provider === 'pikpak' && row.openListFailed && row.openListTaskId) {
        this.pikpakRetrying ||= new Set();
        this.pikpakRetrying.add(row);
        try { await this.pikpak.retry(row); }
        finally { this.pikpakRetrying.delete(row); }
        if (!this.rows.includes(row) || this.removing.has(row)) return;
        this.change(row,'cloud',{error:'',openListFailed:false});
      } else {
        this.change(row, row.resumeStage, {error:''});
      }
      this.nextCloudPollAt = 0;
      this.nextPikPakPollAt = 0;
    } else if (command === 'retry-download' && ['local-error','disk-wait','retry-wait'].includes(row.stage)) {
      if (row.stage === 'local-error' && row.integrityFailure?.fileId && row.integrityRetries)
        delete row.integrityRetries[row.integrityFailure.fileId];
      this.enqueueLocal(row);
    } else if (command === 'pause-download' && ['local-queued','downloading','verifying','retry-wait'].includes(row.stage)) {
      const previous = row.stage;
      this.pausing.add(row);
      this.change(row, 'paused', {error:''});
      const transfer = this.transfers.get(row);
      if (transfer) this.abortLocalTransfer(row, transfer);
      try {
        await transfer?.done;
        await this.pauseAria(row);
      } catch (error) {
        if (row.stage === 'paused') this.change(row,previous,{error:error.message});
        throw error;
      } finally {
        this.pausing.delete(row);
        if (transfer) this.releaseLocalTransfer(row, transfer);
      }
    } else if (command === 'resume-download' && (row.stage === 'paused' || (pausing && row.stage === 'local-queued'))) {
      if (row.stage === 'paused') this.enqueueLocal(row);
    } else if (command === 'remove') {
      if (row.stage==='recognizing') throw Error('请等待识别完成后再删除');
      this.removing.add(row);
      try {
        const transfer = this.transfers.get(row);
        if (transfer) {
          this.abortLocalTransfer(row,transfer);
          await transfer.done;
          this.transfers.delete(row);
        }
        const gids = Object.values(row.ariaJobs || {});
        if (this.aria2 && gids.length) {
          for (const gid of gids) await this.removeAria(gid);
          await this.aria2.call('saveSession');
        }
        await this.clearPartialFiles(row);
        await this.clearWebSeed(row);
        if (!row.taskId && !['ready','failed'].includes(row.stage)) await this.clearCompletedFiles(row,confirmedOutputs);
        await this.removeOrganizerTask(row);
        this.forget(row);
        return;
      } finally {
        this.removing.delete(row);
      }
    } else return super.command(hash, command);
    this.startLocalDownloads();
    void this.poll();
  }

  snapshot() {
    return {rows:super.snapshot().rows.map(({magnet, wanted, available, selected, finished, outputOwnership, resumeStage, renameConflicts, ariaJobs, cloudFileId, cloudPath, integrityRetries, webSeed, torrentSource, localQueueOrder, openListTaskId, openListStorageId, ...row}) => {
      if (!this.aria2 && row.stage === 'downloading' && Date.now() - row.updatedAt > 3000) {
        row.speed = null;
        row.eta = null;
      }
      if (Date.now() - row.verificationMeasuredAt > 4000) row.verificationEta = null;
      if (row.stage === 'local-queued') row.queueMessage = this.queueMessages.get(row.hash);
      return row;
    })};
  }

  async cloudPikPak(rows) {
    let tasks;
    const awaiting = rows.some(row => row.stage !== 'cloud-submit');
    if (awaiting) {
      try {
        tasks = await this.pikpak.tasks();
      } catch (error) {
        const retryAt = error.code === 429 ? this.deferPikPak(error) : null;
        for (const row of rows)
          if (row.error !== error.message || row.retryAt !== retryAt) this.change(row,row.stage,{error:error.message,retryAt});
        return;
      }
    }
    for (const row of [...rows].reverse()) {
      if (this.stopped) return;
      if (this.removing.has(row) || !this.rows.includes(row)) continue;
      try {
        await this.pikpak.ensure(row.openListStorageId);
        if (this.stopped || this.removing.has(row) || !this.rows.includes(row)) continue;
        if (row.stage === 'cloud-submit') {
          this.change(row,'cloud-confirm',{confirmedAt:Date.now(),error:'',retryAt:null});
          const openListTaskId = await this.pikpak.submit(row);
          if (this.rows.includes(row)) this.change(row,'cloud',{openListTaskId,magnet:null});
          continue;
        }
        const task = this.pikpak.findTask(row,tasks);
        if (!task) {
          if (Date.now() - (row.confirmedAt || row.requestedAt) < 60000) continue;
          throw Error('OpenList 未找到这条任务，请检查其离线任务列表');
        }
        const state = task.state;
        if (!Number.isInteger(state) || state < 0 || state > 9) throw Error('OpenList 返回了未知的离线任务状态');
        const failed = [openListStates.canceled,openListStates.failed].includes(state);
        if (failed) {
          this.change(row,'cloud-error',{openListTaskId:task.id,magnet:null,openListFailed:true,resumeStage:'cloud',
            error:taskError(task.error) || 'PikPak 云下载失败，请检查 OpenList 离线任务'});
          continue;
        }
        const progress = Number(task.progress);
        this.live.set(row.hash,{cloudProgress:Number.isFinite(progress) && progress >= 0 && progress <= 100 ? progress : null,
          cloudStatus:state === openListStates.pending ? 0 : 1});
        if (!row.openListTaskId || row.stage !== 'cloud' || row.error)
          this.change(row,'cloud',{openListTaskId:task.id,magnet:null,error:'',retryAt:null});
        if (state !== openListStates.succeeded) continue;
        const available = await this.pikpak.files(row,safeRelative);
        if (this.stopped || !this.rows.includes(row) || this.removing.has(row)) continue;
        this.change(row,'choose-files',{available});
        const selected = matchFiles(row.wanted,available);
        if (selected && !row.holdLocal) this.queueFiles(row,selected,row.root,Boolean(row.convertedFrom));
      } catch (error) {
        if (!this.rows.includes(row) || this.removing.has(row)) continue;
        const detail = taskError(error.serverMessage) || error.message;
        if (error.code === 429 || error.code === 0 || (error.code >= 500 && !error.serverMessage)) {
          this.change(row,row.stage,{error:detail,retryAt:error.code === 429 ? this.deferPikPak(error) : null});
          return;
        }
        if (row.stage === 'choose-files') this.change(row,'choose-files',{error:detail});
        else this.change(row,'cloud-error',{error:detail,resumeStage:row.stage});
      }
    }
  }

  async cloud(rows) {
    const activeLimit = this.currentApiRateLimit();
    const cooldown = Math.max(activeLimit?.retryAt || 0, ...rows.map(row => Number(row.retryAt) || 0));
    if (activeLimit) for (const row of rows) {
      if (row.retryAt === activeLimit.retryAt && row.error === activeLimit.error) continue;
      this.change(row,row.stage,{error:activeLimit.error,retryAt:activeLimit.retryAt});
    }
    if (cooldown > Date.now()) return;
    let found;
    try {
      found = await this.client115.findTasks(new Set(rows.map(row => row.remoteHash)));
    } catch (error) {
      for (const row of rows) {
        if (isCloudRateLimit(error)) {
          this.change(row, row.stage, {error:error.message, retryAt:this.registerApiRateLimit(error)});
        } else if (error.code === 0 || error.code === 40140117 || (error.code >= 500 && error.code < 600)) {
          if (row.error !== error.message) this.change(row, row.stage, {error:error.message});
        } else this.change(row, 'cloud-error', {error:error.message, resumeStage:row.stage});
      }
      return;
    }
    let rateLimited = false;
    for (const row of rows) {
      if (this.stopped) return;
      const task = found.get(row.remoteHash);
      try {
        if (!task) {
          if (row.stage !== 'cloud-submit') {
            if (Date.now() - (row.confirmedAt || row.requestedAt) < 60000) continue;
            this.change(row, 'cloud-error', {error:'暂未查到云端任务，请检查 115 云下载列表', resumeStage:row.stage});
            continue;
          }
          // Persist before sending: after an interrupted request only reconcile
          // against the cloud list. A retry must never silently submit again.
          this.change(row, 'cloud-confirm', {confirmedAt:Date.now()});
          const remoteHash = await this.client115.submit(row.magnet);
          this.change(row, 'cloud', {remoteHash, magnet:null, error:''});
          continue;
        }
        if (Number(task.status) === -1) {
          this.change(row, 'cloud-error', {error:'115 云端离线失败', resumeStage:'cloud'});
          continue;
        }
        const percent = task.percentDone == null ? null : Number(task.percentDone);
        this.live.set(row.hash, {cloudProgress:Number.isFinite(percent) && percent >= 0 && percent <= 100 ? percent : null,
          cloudStatus:Number(task.status)});
        if (row.stage !== 'cloud' || row.error || row.retryAt) this.change(row, 'cloud', {magnet:null, error:'', retryAt:null});
        if (Number(task.status) !== 2) continue;
        const available = await this.client115.files(task);
        this.change(row, 'choose-files', {available, cloudFileId:task.file_id, sourceTitle:task.name || row.title});
        const selected = matchFiles(row.wanted, available);
        if (selected && !row.holdLocal) this.queueFiles(row, selected, row.root,row.convertedFrom === 'pikpak');
      } catch (error) {
        if (isCloudRateLimit(error)) {
          const retryAt = this.registerApiRateLimit(error);
          this.change(row, cloudErrors[row.stage] || 'cloud', {error:error.message, retryAt});
          rateLimited = true;
          break;
        }
        else if (row.stage === 'choose-files') this.change(row, 'choose-files', {error:error.message});
        else if (row.stage === 'cloud-confirm' && (error.code === 0 || (error.code >= 500 && error.code < 600)))
          this.change(row, 'cloud-confirm', {error:'115 提交结果待确认，正在查询云端任务'});
        else this.change(row, 'cloud-error', {error:error.message, resumeStage:cloudErrors[row.stage] || 'cloud'});
      }
    }
    if (!rateLimited) this.noteApiSuccess();
  }

  async removeAria(gid) {
    const item = await this.aria2.status(gid);
    if (!item) return;
    if (!['complete','removed','error'].includes(item.status)) await this.aria2.call('forceRemove',gid);
    await this.aria2.call('removeDownloadResult',gid);
  }

  async clearPartialFiles(row) {
    if (!row.selected?.length) return;
    if (!(await fsp.stat(row.root).catch(() => null))?.isDirectory())
      throw Error('保存目录不可用，恢复后可再次清除记录及临时文件');
    for (const file of row.available || []) {
      const relative = file.localPath ?? file.path;
      try { safeRelative(relative); } catch { continue; }
      const target = await destination(row.root,relative,false).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (!target) continue;
      const partial = partialPath(target,row.hash,file.id);
      for (const filename of [partial,partial+'.aria2',partial+'.failed']) {
        await fsp.unlink(filename).catch(error => { if (error.code!=='ENOENT') throw error; });
      }
    }
  }

  async legacyCompletedFiles(hash) {
    const row = this.rows.find(item => item.hash===hash);
    const candidates = new Map();
    if (!row || row.taskId || ['ready','failed','recognizing'].includes(row.stage) || this.transfers.has(row)) return candidates;
    const files = new Map((row.available || []).map(file => [file.id,file]));
    for (const [id, output] of Object.entries(row.finished || {})) {
      if (Object.hasOwn(row.outputOwnership || {},output)) continue;
      const stat = await this.completedOutputStat(row,files.get(id),row.root,output);
      // Old records also include reused files. Exclude files that predate the
      // request and let the user confirm the remaining paths before deleting.
      if (!stat || !Number.isFinite(row.requestedAt) || stat.birthtimeMs < row.requestedAt || stat.mtimeMs < row.requestedAt) continue;
      candidates.set(output,{id,root:row.root,identity:outputIdentity(stat)});
    }
    return candidates;
  }

  async completedOutputStat(row, file, root, output) {
    if (!file) return null;
    const normalized = path.normalize(output).toLowerCase();
    const shared = this.rows.some(other => other!==row && Object.values(other.finished || {})
      .some(candidate => path.normalize(candidate).toLowerCase()===normalized));
    if (shared) return null;
    const target = await destination(root,file.localPath ?? file.path,false).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!target || path.dirname(output)!==path.dirname(target)) return null;
    const stat = await fsp.lstat(output).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    return stat?.isFile() && stat.size===file.size ? stat : null;
  }

  async clearCompletedFiles(row, confirmedOutputs) {
    const ownership = row.outputOwnership || {};
    const candidates = new Map(Object.entries(ownership).filter(([,record]) => record));
    for (const [output, record] of confirmedOutputs) {
      if (row.finished?.[record.id]===output && !Object.hasOwn(ownership,output)) candidates.set(output,record);
    }
    const files = new Map((row.available || []).map(file => [file.id,file]));
    for (const [output, record] of candidates) {
      const stat = await this.completedOutputStat(row,files.get(record.id),record.root,output);
      if (!stat) continue;
      const actual = outputIdentity(stat);
      if (Object.keys(actual).some(key => actual[key]!==record.identity[key])) continue;
      await fsp.unlink(output).catch(error => { if (error.code!=='ENOENT') throw error; });
    }
  }

  async pauseAria(row, signal) {
    const gids = Object.values(row.ariaJobs || {});
    if (!this.aria2 || !gids.length) return;
    const statuses = await this.aria2.statuses(gids,signal);
    for (const [index, gid] of gids.entries()) {
      signal?.throwIfAborted();
      if (!['active','waiting'].includes(statuses[index]?.status)) continue;
      try {
        await this.aria2.call('forcePause',gid);
      } catch (error) {
        const current = await this.aria2.status(gid);
        if (['active','waiting'].includes(current?.status)) throw error;
      }
    }
    await this.aria2.call('saveSession');
  }

  ensureAriaConcurrency() {
    this.ariaConcurrency ||= this.aria2.call('getGlobalOption').then(options => {
      if (Number(options['max-concurrent-downloads']) !== 5)
        return this.aria2.call('changeGlobalOption',{'max-concurrent-downloads':'5'});
    }).catch(error => {
      this.ariaConcurrency = null;
      throw error;
    });
    return this.ariaConcurrency;
  }

  async queueAria(row, files, signal) {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
    const transferSignal = controller.signal;
    const progress = this.trackVerification(row,files);
    const transfer = {queued:[], plans:new Map(), ready:false, completed:new Set(), progress};
    const preparation = this.prepareAria(row,files,transfer,transferSignal).then(() => {
      transfer.ready = true;
    });
    const observation = this.watchAria(row,files,transfer,transferSignal);
    const verification = this.verifyAriaFiles(row,files,transfer,transferSignal);
    try {
      const [, , outputs] = await Promise.all([preparation,observation,verification]);
      return outputs;
    } finally {
      signal.removeEventListener('abort',abort);
      controller.abort();
      await Promise.allSettled([preparation,observation,verification]);
    }
  }

  async prepareAria(row, files, transfer, signal) {
    const directories = new Map();
    const previous = new Map();
    const knownGids = files.map(file => row.ariaJobs?.[file.id]).filter(Boolean);
    if (knownGids.length) {
      for (;;) {
        try {
          const statuses = await this.aria2.statuses(knownGids,signal,true);
          for (const [index, gid] of knownGids.entries()) previous.set(gid,statuses[index]);
          break;
        } catch (error) {
          signal.throwIfAborted();
          if (error.code!==0) throw error;
          await wait(1000,undefined,{signal});
        }
      }
    }
    const possiblyChecking = files.filter(file => file.sha1 && !row.finished?.[file.id] &&
      ['waiting','paused','active'].includes(previous.get(row.ariaJobs?.[file.id])?.status));
    if (possiblyChecking.length && this.aria2.checksums) {
      const checksums = await this.aria2.checksums(possiblyChecking.map(file => row.ariaJobs[file.id]),signal).catch(() => []);
      signal.throwIfAborted();
      possiblyChecking.forEach((file,index) => { if (checksums[index]) transfer.progress.expectAria(file); });
    }
    let openListReady = false;
    // On restart, hand off pending files before rechecking completed outputs.
    const pending = files.filter(file => !row.finished?.[file.id]);
    const finished = files.filter(file => row.finished?.[file.id]);
    for (const file of [...pending,...finished]) {
      signal.throwIfAborted();
      const plan = await this.localFiles(row,file,signal);
      transfer.plans.set(file.id,plan);
      const {partial,existing} = plan;
      if (existing || file.size === 0) {
        transfer.progress.aria.delete(file.id);
        transfer.completed.add(file.id);
        continue;
      }
      const gid = createHash('sha256').update(JSON.stringify([row.hash,file.id,partial])).digest('hex').slice(0,16);
      let state = previous.get(gid);
      if (state?.files?.[0]?.path && path.normalize(state.files[0].path) !== partial)
        throw Error('Aria2 任务路径和当前保存位置不一致');
      const saved = await fileStat(partial);
      const control = await fileStat(partial+'.aria2');
      if ((!state || ['complete','removed'].includes(state.status)) && !control && saved?.size === file.size) {
        if (state?.status==='complete') transfer.progress.updateAria(file,state);
        transfer.completed.add(file.id);
        continue;
      }
      if (['error','removed','complete'].includes(state?.status)) {
        await this.removeAria(gid);
        state = null;
      }
      await this.ensureAriaConcurrency();
      signal.throwIfAborted();
      if (!state) {
        if (!openListReady) {
          await this.openListFor(row).ensure(row.openListStorageId);
          openListReady = true;
        }
        const cloudPath = await this.cloudDownloadPath(row);
        const cloud = cloudPath.single ? cloudPath.parts : [...cloudPath.parts,...safeRelative(file.path)];
        const url = await this.openListFor(row).downloadURL(cloud,file,directories);
        signal.throwIfAborted();
        row.ariaJobs = {...row.ariaJobs,[file.id]:gid};
        this.save();
        await this.aria2.add(gid,url,partial);
      } else if (state.status === 'paused') {
        await this.aria2.call('unpause',gid);
      }
      transfer.queued.push({gid,file,partial});
      signal.throwIfAborted();
      if (row.stage !== 'downloading') this.change(row,'downloading',{error:''});
    }
    if (transfer.queued.length) await this.aria2.call('saveSession');
  }

  async watchAria(row, files, transfer, signal) {
    const total = files.reduce((sum,file) => sum + file.size,0);
    for (;;) {
      signal.throwIfAborted();
      const {queued,completed} = transfer;
      if (transfer.ready && completed.size===files.length) {
        if (this.live.get(row.hash)?.localChecking) this.change(row,'verifying');
        return;
      }
      const entries = files.filter(file => row.ariaJobs?.[file.id] && !completed.has(file.id));
      if (!entries.length) {
        await wait(250,undefined,{signal});
        continue;
      }
      let statuses;
      try {
        statuses = await this.aria2.statuses(entries.map(file => row.ariaJobs[file.id]),signal);
      } catch {
        signal.throwIfAborted();
        const last = this.live.get(row.hash);
        this.live.set(row.hash,{...last,ariaStatusUnavailable:true});
        await wait(1000,undefined,{signal});
        continue;
      }
      signal.throwIfAborted();
      const byFile = new Map(entries.map((file,index) => [file.id,statuses[index]]));
      for (const file of entries) transfer.progress.updateAria(file,byFile.get(file.id));
      transfer.progress.report();
      this.publishAriaProgress(row,files,byFile,completed,total);
      await this.checkAriaCompletion(row,queued,byFile,transfer,signal);
      if (transfer.ready && completed.size===files.length) continue;
      await wait(1000,undefined,{signal});
    }
  }

  publishAriaProgress(row, files, byFile, completed, total) {
    let done = 0;
    let speed = 0;
    let active = 0;
    let checking = 0;
    for (const file of files) {
      const status = byFile.get(file.id);
      if (completed.has(file.id) || (!status && row.finished?.[file.id])) done += file.size;
      else done += Math.min(file.size,Number(status?.completedLength)||0);
      speed += Number(status?.downloadSpeed)||0;
      if (status?.status !== 'active') continue;
      active++;
      if (status.verifiedLength !== undefined || status.verifyIntegrityPending === 'true') checking++;
    }
    const state = active && active===checking ? 'checkingDL' : active ? 'downloading' : 'queuedDL';
    this.live.set(row.hash,{...this.live.get(row.hash),state,progress:total?done/total:0,speed,
      eta:speed?(total-done)/speed:null,updatedAt:Date.now(),ariaStatusUnavailable:false});
  }

  async checkAriaCompletion(row, queued, byFile, transfer, signal) {
    for (const item of queued) {
      if (transfer.completed.has(item.file.id) || !byFile.has(item.file.id)) continue;
      const status = byFile.get(item.file.id);
      if (status?.status==='complete') {
        transfer.completed.add(item.file.id);
        continue;
      }
      if (!transfer.ready) continue;
      if (!status || status.status==='removed') throw new TransferInterrupted('Aria2 下载任务已断开，正在重新接管');
      if (status.status === 'error') {
        const code = Number(status.errorCode);
        if (code === 32) {
          await this.removeAria(item.gid);
          const mismatch = await checkIntegrity(item.partial,item.file,signal);
          if (!mismatch) throw new TransferInterrupted('Aria2 已结束校验，正在重新接管');
          await this.retryIntegrityFailure(row,item.file,item.partial,mismatch);
        }
        if (row.provider === 'pikpak' && code === 29) this.deferPikPak({});
        if ([1,2,5,6,7,22,23,29].includes(code)) throw new TransferInterrupted('Aria2 传输中断（'+code+'），正在等待重试');
        throw Error('Aria2 下载失败（'+code+'）：'+item.file.path);
      }
    }
  }

  async verifyAriaFiles(row, files, transfer, signal) {
    const outputs = new Map();
    while (outputs.size<files.length) {
      signal.throwIfAborted();
      const file = files.find(file => transfer.completed.has(file.id) && !outputs.has(file.id));
      if (!file) {
        await wait(250,undefined,{signal});
        continue;
      }
      const plan = transfer.plans.get(file.id);
      if (!plan.existing) {
        if (transfer.ready && transfer.completed.size===files.length) this.change(row,'verifying');
        this.live.set(row.hash,{...this.live.get(row.hash),localChecking:true});
      }
      try {
        outputs.set(file.id,await this.finishFile(row,file,plan,signal,transfer.progress));
      } finally {
        this.live.set(row.hash,{...this.live.get(row.hash),localChecking:false});
      }
    }
    return files.map(file => outputs.get(file.id));
  }

  async cloudDownloadPath(row) {
    if (row.provider === 'pikpak') return {parts:['bgm-res-'+row.hash],single:false};
    if (!row.cloudPath) {
      let file_id = row.cloudFileId;
      if (!file_id) file_id = (await this.client115.findTasks(new Set([row.remoteHash]))).get(row.remoteHash)?.file_id;
      if (!file_id) throw Error('找不到此任务的 115 云端文件夹');
      row.cloudPath = await this.client115.cloudPath({file_id});
      this.noteApiSuccess();
      this.save();
    }
    return row.cloudPath;
  }

  async seedPlan(row, files, cachedOnly = false) {
    if (row.httpOnly) return null;
    if (!this.loadWebSeed || !/^[a-f0-9-]{36,40}$/.test(row.hash)) return null;
    if (!this.webSeedMetadata.has(row)) {
      const metadata = await this.loadWebSeed(row,cachedOnly);
      if (metadata || !cachedOnly || !row.torrentSource) this.webSeedMetadata.set(row,metadata);
    }
    const metadata = this.webSeedMetadata.get(row);
    if (!metadata) return null;
    const cloudPath = await this.cloudDownloadPath(row);
    const sources = new Map(), byId = new Map(), paths = new Set();
    const cloudFiles = new Map(row.available.map(file => [safeRelative(file.path).join('/'),file]));
    for (const [position,item] of metadata.files.entries()) {
      const parts = safeRelative(item.path);
      const lower = parts.join('/').toLowerCase();
      if (paths.has(lower)) return null;
      paths.add(lower);
      const relative = metadata.multi ? parts.slice(1).join('/') : parts[0];
      const file = row.provider === 'pikpak'
        ? cloudFiles.get(parts.join('/')) || cloudFiles.get(relative)
        : cloudFiles.get(relative) || cloudFiles.get(parts.join('/'));
      if (!file || file.size!==item.size || byId.has(file.id)) return null;
      const cloud = cloudPath.single ? cloudPath.parts : [...cloudPath.parts,...safeRelative(file.path)];
      const entry = {file,cloud,index:position+1,path:parts.join('/')};
      sources.set(entry.path,entry);
      byId.set(file.id,entry);
    }
    if (files.some(file => !byId.has(file.id))) return null;
    return {metadata,sources,byId};
  }

  async seedDirectory(row, create = true) {
    const root = await fsp.realpath(row.root);
    if (!(await fsp.stat(root)).isDirectory()) throw Error('保存位置不是文件夹');
    const inspect = async directory => {
      const stat = await fsp.lstat(directory).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw Error('115 临时路径不是安全目录');
      return {directory,stat};
    };
    const legacyNames = ['.bgm-115-webseed-'+row.hash,
      '.bgm-115-ws-'+createHash('sha256').update(row.hash).digest('hex').slice(0,16)];
    const legacy = [];
    for (const name of legacyNames) {
      const candidate = await inspect(path.join(root,name));
      if (candidate.stat) legacy.push(candidate);
    }
    const volume = await fsp.realpath(this.webSeedBase || path.parse(root).root);
    const workspace = path.join(volume,'.w');
    let workspaceStat = await fsp.lstat(workspace).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!workspaceStat && create) {
      await fsp.mkdir(workspace);
      workspaceStat = await fsp.lstat(workspace);
    }
    if (workspaceStat && (!workspaceStat.isDirectory() || workspaceStat.isSymbolicLink()))
      throw Error('115 Web Seed 工作区不是安全目录：'+workspace);
    if (workspaceStat) {
      for (let attempt = 0;attempt < 32;attempt++) {
        const current = await inspect(path.join(workspace,webSeedId(row.hash,attempt)));
        if (current.stat) {
          const owner = await fsp.readFile(path.join(current.directory,'.owner'),'utf8').catch(() => '');
          if (owner === row.hash) return current.directory;
          continue;
        }
        if (!create) continue;
        if (legacy.length) await fsp.rename(legacy[0].directory,current.directory);
        else await fsp.mkdir(current.directory);
        await fsp.writeFile(path.join(current.directory,'.owner'),row.hash,{flag:'wx'});
        return current.directory;
      }
    }
    if (legacy.length) return legacy[0].directory;
    if (!create) throw Object.assign(Error('115 Web Seed 临时目录不存在'),{code:'ENOENT'});
    throw Error('115 Web Seed 无法分配唯一临时目录');
  }

  async clearWebSeed(row) {
    if (!row.webSeed) return;
    const directory = await this.seedDirectory(row,false).catch(error => {
      if (error.code!=='ENOENT') throw error;
    });
    if (directory) {
      const resolved = await fsp.realpath(directory);
      const root = await fsp.realpath(row.root);
      const legacy = new Set([path.join(root,'.bgm-115-webseed-'+row.hash),
        path.join(root,'.bgm-115-ws-'+createHash('sha256').update(row.hash).digest('hex').slice(0,16))]);
      const volume = await fsp.realpath(this.webSeedBase || path.parse(root).root);
      const workspace = path.join(volume,'.w');
      const owner = await fsp.readFile(path.join(resolved,'.owner'),'utf8').catch(() => '');
      const ownedWorkspace = path.dirname(resolved)===workspace && /^[a-z2-7]{10}$/.test(path.basename(resolved)) && owner===row.hash;
      if (!legacy.has(resolved) && !ownedWorkspace)
        throw Error('115 临时目录不在预期位置');
      await fsp.rm(resolved,{recursive:true,force:true});
    }
    delete row.webSeed;
    this.save();
  }

  async migrateToWebSeed(row, files, seed, signal) {
    signal?.throwIfAborted();
    if (!row.webSeed) {
      row.webSeed = {};
      this.save();
    }
    const directory = await this.seedDirectory(row);
    await this.pauseAria(row,signal);
    if(row.reuseFiles)for(const [relative,source] of Object.entries(row.reuseFiles)) {
      signal?.throwIfAborted();
      await preserveFile(source,await destination(directory,relative));
    }
    for (const file of files) {
      signal?.throwIfAborted();
      if (row.finished?.[file.id]) continue;
      const target = await destination(row.root,file.localPath ?? file.path);
      const old = partialPath(target,row.hash,file.id);
      if (!(await fileStat(old))?.size) continue;
      const staged = await destination(directory,seed.byId.get(file.id).path);
      if (await fileStat(staged)) continue;
      await fsp.rename(old,staged);
      await fsp.unlink(old+'.aria2').catch(error => { if (error.code!=='ENOENT') throw error; });
    }
    if (row.ariaJobs) {
      for (const gid of Object.values(row.ariaJobs)) {
        signal?.throwIfAborted();
        const status = await this.aria2.status(gid);
        if (status && !['complete','error','removed'].includes(status.status))
          await this.aria2.call('forceRemove',gid);
      }
      await this.aria2.call('saveSession');
      delete row.ariaJobs;
      this.save();
    }
    return directory;
  }

  async downloadWebSeed(row, files, seed, signal) {
    const directory = await this.migrateToWebSeed(row,files,seed,signal);
    const plans = new Map(), selection = [];
    let checkExisting = false;
    for (const file of files) {
      signal.throwIfAborted();
      const entry = seed.byId.get(file.id);
      const plan = await this.localFiles(row,file,signal,true);
      if (!plan.existing) {
        plan.partial = await destination(directory,entry.path);
        checkExisting ||= Boolean((await fileStat(plan.partial))?.size);
        if (file.size) selection.push(entry);
      }
      plans.set(file.id,plan);
    }
    const verification = this.trackVerification(row,files);
    if (selection.length && !row.webSeed.completed) {
      const openList = this.openListFor(row);
      await openList.ensure(row.openListStorageId);
      signal.throwIfAborted();
      this.change(row,'downloading',{error:''});
      const selected = new Set(selection.map(entry => entry.index));
      const total = files.reduce((sum,file) => sum+file.size,0);
      const existing = total-selection.reduce((sum,entry) => sum+entry.file.size,0);
      const control = await fileStat(path.join(directory,seed.metadata.files[0].path.split('/')[0]+'.aria2'));
      await runWebSeed({openList,sources:seed.sources,metadata:seed.metadata,root:directory,
        label:row.provider === 'pikpak' ? 'PikPak' : '115',
        connections:this.webSeedConnections(row),
        selection,checkExisting:checkExisting && !control,signal,progress:status => {
          if (status.unavailable) {
            this.live.set(row.hash,{...this.live.get(row.hash),ariaStatusUnavailable:true,speed:null,eta:null});
            return;
          }
          const done = existing + (status.files || []).reduce((sum,item) =>
            selected.has(Number(item.index)) ? sum+Math.min(Number(item.length)||0,Number(item.completedLength)||0) : sum,0);
          const speed = Number(status.downloadSpeed)||0;
          const checking = status.verifiedLength!==undefined || status.verifyIntegrityPending==='true';
          this.live.set(row.hash,{...this.live.get(row.hash),updatedAt:Date.now(),progress:total?done/total:1,speed,
            state:checking?'checkingDL':status.status==='waiting'?'queuedDL':'downloading',
            eta:speed ? (total-done)/speed : null,ariaStatusUnavailable:false,ariaVerification:undefined});
        }});
      row.webSeed.completed = true;
      this.save();
    }
    const outputs = [];
    for (const file of files)
      outputs.push(await this.finishFile(row,file,plans.get(file.id),signal,verification,true));
    await this.clearWebSeed(row);
    return outputs;
  }

  async retryIntegrityFailure(row, file, partial, failure) {
    const retained = await saveIntegrityFailure(partial,failure);
    if (this.aria2) await fsp.unlink(partial+'.aria2').catch(error => { if (error.code!=='ENOENT') throw error; });
    row.integrityFailure = {...retained,fileId:file.id};
    const failures = (row.integrityRetries?.[file.id] || 0) + 1;
    row.integrityRetries = {...row.integrityRetries,[file.id]:failures};
    this.save();
    const reason = failure.kind === 'sha1' ? 'SHA-1 不符' : failure.kind === 'overlap' ? '续传内容不符' :
      `文件大小不符（预期 ${failure.expected} 字节，实得 ${failure.actual ?? 0} 字节）`;
    const message = (row.provider === 'pikpak' ? 'PikPak' : '115')+' 校验失败，' + reason + '：' + file.path;
    const delay = integrityRetryDelays[failures-1];
    if (delay !== undefined) throw new IntegrityRetry(message + '，将重新下载此文件',delay);
    throw Error(message + `，已自动重试 ${integrityRetryDelays.length} 次`);
  }

  async localFiles(row,file,signal,reuseOwned = false) {
    const target = await destination(row.root, file.localPath ?? file.path);
    const partial = partialPath(target,row.hash,file.id);
    let output = row.finished?.[file.id] || target;
    let existing = await fileStat(output);
    const owned = reuseOwned && row.finished?.[file.id]===output && row.outputOwnership?.[output];
    const identity = existing && owned && outputIdentity(existing);
    const unchanged = identity && existing.size===file.size && Object.keys(identity).every(key => identity[key]===owned.identity?.[key]);
    if (existing && !unchanged && !((file.sha1 || row.finished?.[file.id]) && await verify(output,file,signal,existing))) {
      if (!row.renameConflicts) throw Error('目标文件已存在：' + file.path);
      const {dir,name,ext} = path.parse(target);
      for (let i = 1;existing;i++) {
        output = path.join(dir,name+' ('+(row.provider === 'pikpak' ? 'PikPak' : '115')+(i===1?'':' '+i)+')'+ext);
        existing = await fileStat(output);
        if (existing && file.sha1 && await verify(output,file,signal,existing)) break;
      }
    }
    return {partial,output,existing};
  }

  async download(row, signal) {
    const files = row.available.filter(file => row.selected.includes(file.id));
    let outputs;
    try {
      const seed = await this.seedPlan(row,files);
      signal.throwIfAborted();
      if (row.webSeed && !seed && !row.httpOnly) throw Error('无法读取此云下载任务的原始种子');
      outputs = seed ? await this.downloadWebSeed(row,files,seed,signal)
        : this.aria2 ? await this.queueAria(row,files,signal) : await this.downloadDirect(row,files,signal);
    } catch (error) {
      if (row.provider === 'pikpak' && (error.code === 429 || error.ariaCode === 29 || error.httpStatus === 429)) {
        this.deferPikPak(error);
        throw new TransferInterrupted(error.message);
      } else if (row.provider === 'pikpak' && error.rangeUnsupported && !row.reusedFrom) {
        row.httpOnly = true;
        this.enqueueLocal(row,{error:error.message});
        return;
      } else if (row.provider !== 'pikpak' && isShared115Backoff(error))
        throw new CloudRateLimited(error.message,Number(error.ariaCode) || Number(error.code) || 770004);
      else if (this.aria2 && (error.code === 0 || (row.provider === 'pikpak' && isShared115Backoff(error))))
        throw new TransferInterrupted(error.message);
      else throw error;
    }
    signal.throwIfAborted();
    if (row.httpOnly && row.webSeed) await this.clearWebSeed(row);
    const downloadScope = createHash('sha256').update(JSON.stringify(outputs.slice().sort())).digest('hex');
    this.change(row, 'recognizing', {files:outputs, downloadScope, job:null, error:''});
  }

  async downloadDirect(row, files, signal) {
    const verification = this.trackVerification(row,files);
    const total = files.reduce((sum, file) => sum + file.size, 0);
    let completed = 0;
    const samples = [];
    const progress = bytes => {
      const now = Date.now();
      const done = completed + bytes;
      if (!samples.length || now - samples.at(-1).time >= 500) samples.push({time:now, done});
      while (samples.length > 1 && now - samples[0].time > 15000) samples.shift();
      const first = samples[0];
      const speed = now - first.time >= 1000 ? Math.max(0, (done - first.done) * 1000 / (now - first.time)) : 0;
      this.live.set(row.hash, {...this.live.get(row.hash),state:'downloading', progress:total ? done / total : 0, speed,
        eta:speed ? (total - done) / speed : null, updatedAt:now});
    };
    const outputs = [];
    for (const file of files) {
      signal.throwIfAborted();
      const plan = await this.localFiles(row,file,signal);
      const {partial,existing} = plan;
      if (!existing) {
        let offset = (await fileStat(partial))?.size || 0;
        samples.length = 0;
        progress(offset);
        this.change(row, 'downloading', {error:''});
        if (offset < file.size) {
          for (let attempt = 0; offset < file.size; attempt++) {
            try {
              const resumed = await transfer(this.client115, file, partial, offset, signal, progress);
              if (!resumed) {
                samples.length = 0;
                await transfer(this.client115, file, partial, 0, signal, progress);
              }
              break;
            } catch (error) {
              if (error instanceof IntegrityError) {
                await this.retryIntegrityFailure(row,file,partial,{kind:'overlap',offset});
              }
              if (!(error instanceof TransferInterrupted) || signal.aborted || attempt >= 2) throw error;
              await wait(1000 * (attempt + 1), undefined, {signal});
              offset = (await fileStat(partial))?.size || 0;
              samples.length = 0;
              progress(offset);
            }
          }
        }
        this.change(row, 'verifying');
      }
      outputs.push(await this.finishFile(row,file,plan,signal,verification));
      completed += file.size;
      progress(0);
    }
    return outputs;
  }

  trackVerification(row, files) {
    const progress = new VerificationProgress(files,row,metrics => {
      this.live.set(row.hash,{...this.live.get(row.hash),...metrics});
    });
    progress.report(true);
    return progress;
  }

  async finishFile(row, file, {partial,output,existing}, signal, verification, verifiedByAria = false) {
    signal.throwIfAborted();
    if (!existing) {
      if (file.size === 0 && !(await fileStat(partial))) await fsp.writeFile(partial,'',{flag:'wx'});
      const failure = await checkIntegrity(partial,verifiedByAria ? {...file,sha1:null} : file,signal,undefined,
        bytes => verification.updateLocal(file,bytes));
      if (failure) await this.retryIntegrityFailure(row,file,partial,failure);
      signal.throwIfAborted();
      try {
        await fsp.link(partial,output);
      } catch (error) {
        if (!['ENOTSUP','EOPNOTSUPP','EPERM','EXDEV','ENOSYS'].includes(error.code)) throw error;
        await fsp.copyFile(partial,output,fs.constants.COPYFILE_EXCL);
      }
      const identity = outputIdentity(await fsp.stat(output));
      row.outputOwnership = {...row.outputOwnership,[output]:{id:file.id,root:row.root,identity}};
    } else if (row.finished?.[file.id]!==output) {
      row.outputOwnership = {...row.outputOwnership,[output]:null};
    }
    if (!row.finished?.[file.id]) row.retryRound = 0;
    row.finished = {...row.finished,[file.id]:output};
    this.save();
    const retained = partial + '.failed';
    const recordedFailure = row.integrityFailure?.fileId === file.id || row.integrityFailure?.retained === retained;
    if (row.integrityRetries?.[file.id] || recordedFailure) {
      await fsp.unlink(retained).catch(error => {
        if (error.code !== 'ENOENT') console.warn('115 未能清理校验失败的临时文件：' + error.code);
      });
      if (row.integrityRetries) delete row.integrityRetries[file.id];
      if (recordedFailure) delete row.integrityFailure;
      this.save();
    }
    await fsp.unlink(partial).catch(error => { if (error.code !== 'ENOENT') throw error; });
    verification.updateLocal(file,0,true);
    return output;
  }

  abortLocalTransfer(row, transfer) {
    transfer.controller.abort();
    this.live.delete(row.hash);
  }

  enqueueLocal(row, extra = {}) {
    this.change(row, 'local-queued', {error:'',retryAt:null,localQueueOrder:++this.localQueueOrder,...extra});
  }

  releaseLocalTransfer(row, transfer) {
    if (this.pausing.has(row) || this.transfers.get(row) !== transfer) return;
    if (transfer.exited) {
      if (!transfer.draining) {
        transfer.draining = true;
        void transfer.exited.then(() => {
          transfer.exited = null;
          this.releaseLocalTransfer(row, transfer);
        });
      }
      return;
    }
    this.transfers.delete(row);
    if (this.diskMonitor && !this.stopped) queueMicrotask(() => this.startLocalDownloads());
  }

  async requeueLocalTransfer(row, transfer) {
    if (transfer.controller.signal.aborted) return;
    this.pausing.add(row);
    this.abortLocalTransfer(row, transfer);
    this.change(row, 'local-queued', {error:'',retryAt:null});
    this.queueMessages.set(row.hash, '正在保存下载进度');
    await transfer.done;
    while (!this.stopped) {
      try {
        await this.pauseAria(row);
        break;
      } catch {
        await wait(4000, undefined, {ref:false});
      }
    }
    this.pausing.delete(row);
    this.releaseLocalTransfer(row, transfer);
  }

  startLocalTransfer(row, disk) {
    this.live.delete(row.hash);
    const controller = new AbortController();
    const transfer = {controller, disk:disk?.id};
    this.transfers.set(row, transfer);
    transfer.done = this.download(row,controller.signal).catch(async error => {
      if (controller.signal.aborted) return;
      if (error instanceof IntegrityRetry) {
        this.change(row, 'retry-wait', {error:error.message,retryAt:Date.now()+error.delay*1000});
        return;
      }
      if (error instanceof CloudRateLimited) {
        this.change(row, 'retry-wait', {error:error.message,retryAt:this.registerApiRateLimit(error)});
        return;
      }
      if (error instanceof TransferInterrupted) {
        const retryRound = Math.min(row.retryRound || 0, retryDelays.length - 1);
        this.change(row, 'retry-wait', {error:error.message,
          retryAt:Date.now() + retryDelays[retryRound] * 1000, retryRound:retryRound + 1});
        return;
      }
      const rootUnavailable = diskError.has(error.code) && !(await fsp.stat(row.root).catch(() => null))?.isDirectory();
      const pauseError = await this.pauseAria(row).then(() => '', failure => '。' + failure.message);
      if (!controller.signal.aborted)
        this.change(row, rootUnavailable ? 'disk-wait' : 'local-error', {error:error.message + pauseError});
    }).finally(() => this.releaseLocalTransfer(row, transfer));
  }

  startLocalDownloads() {
    if (this.stopped) return;
    const now = Date.now();
    const apiLimit = this.currentApiRateLimit(now);
    const pending = [];
    for (const row of [...this.rows].reverse()) {
      if (this.transfers.has(row) || this.pausing.has(row) || this.removing.has(row)) continue;
      const retry = (row.stage === 'retry-wait' && row.retryAt <= now) ||
        (row.stage === 'local-error' && (legacyTransferErrors.has(row.error) || (row.provider !== 'pikpak' && cloudRateLimitMessage.test(row.error || '')) ||
          (row.webSeed && row.ariaJobs && /^Aria2 操作失败（aria2\.(?:tellStatus|removeDownloadResult)）$/.test(row.error))));
      if (!retry && !['local-queued','downloading','verifying'].includes(row.stage)) continue;
      const limit = row.provider === 'pikpak' ?
        (this.pikpakRetryAt > now ? {retryAt:this.pikpakRetryAt,error:'PikPak 请求受到频率限制'} : null) : apiLimit;
      if (limit && (retry || row.stage === 'local-queued')) {
        if (row.stage !== 'retry-wait' || row.retryAt !== limit.retryAt || row.error !== limit.error)
          this.change(row,'retry-wait',{error:limit.error,retryAt:limit.retryAt});
        continue;
      }
      if (retry) this.enqueueLocal(row);
      else if (row.stage !== 'local-queued') this.change(row, 'local-queued', {error:'',retryAt:null});
      pending.push(row);
    }
    pending.sort((left, right) => (left.localQueueOrder || 0) - (right.localQueueOrder || 0));
    if (!this.diskMonitor) {
      for (const row of pending) {
        if (!this.aria2 && this.transfers.size) break;
        this.startLocalTransfer(row);
      }
      return;
    }

    if (this.unclaimedAriaRows.length) {
      if (!this.ariaRecovery) {
        // Shared aria2 can still be writing jobs left behind by a previous app session.
        this.ariaRecovery = Promise.allSettled(this.unclaimedAriaRows.map(row => this.pauseAria(row))).then(results => {
          this.unclaimedAriaRows = this.unclaimedAriaRows.filter((row, index) => results[index].status === 'rejected' && this.rows.includes(row));
          this.ariaRecovery = null;
          if (!this.unclaimedAriaRows.length) this.startLocalDownloads();
        });
      }
      for (const row of pending) this.queueMessages.set(row.hash, '正在确认上次下载已暂停');
      return;
    }
    if (!pending.length && !this.transfers.size) {
      this.diskConcurrency.clear();
      this.queueMessages.clear();
      return;
    }
    const sample = this.diskMonitor.refresh();
    if (sample && this.diskRefresh !== sample) {
      this.diskRefresh = sample;
      void sample.then(() => this.startLocalDownloads());
    }
    if (!this.diskMonitor.ready) return;

    const active = new Map();
    const activeRoots = new Set();
    let unresolvedActive = false;
    for (const [row, transfer] of this.transfers) {
      activeRoots.add(row.root);
      const disk = this.diskMonitor.locate(row.root, () => this.startLocalDownloads(), false);
      if (!disk || disk.id !== transfer.disk) unresolvedActive = true;
      if (!active.has(transfer.disk)) active.set(transfer.disk, []);
      active.get(transfer.disk).push([row, transfer]);
    }
    const decisions = new Map();
    const limits = new Map(this.diskMonitor.settings(this.store).map(disk => [disk.id, disk.limit]));
    for (const id of new Set([...limits.keys(), ...active.keys()])) {
      if (!id) continue;
      const rows = active.get(id) || [];
      if (!this.diskConcurrency.has(id)) this.diskConcurrency.set(id, new Drive115DiskConcurrency());
      const state = this.diskConcurrency.get(id);
      const speeds = rows.map(([row, transfer]) => {
        const status = this.live.get(row.hash);
        if (transfer.controller.signal.aborted || row.stage !== 'downloading' || status?.state !== 'downloading' ||
            status.localChecking || status.ariaStatusUnavailable || !(now - status.updatedAt < 5000)) return 0;
        return status.speed;
      });
      const sample = this.diskMonitor.disks.find(item => item.id === id)?.sample;
      const moving = speeds.length && speeds.every(speed => speed > 0);
      const decision = state.observe(now, unresolvedActive ? null : sample, rows.length,
        moving ? speeds.reduce((sum, speed) => sum + speed, 0) : 0, limits.get(id) || 1);
      if (moving) decisions.set(id, decision);
      if (decision === 'lower') void this.requeueLocalTransfer(...rows.at(-1));
    }
    const destinations = pending.map(row => this.diskMonitor.locate(row.root,
      () => this.startLocalDownloads(), !activeRoots.has(row.root)));
    if (destinations.includes(undefined)) return;
    for (const [index, row] of pending.entries()) {
      const disk = destinations[index];
      const count = active.get(disk?.id)?.length || 0;
      const canTrial = disk && count < (limits.get(disk.id) || 1) && decisions.get(disk.id) === 'trial';
      if (unresolvedActive || (!disk && this.transfers.size) ||
          (count && !canTrial)) {
        this.queueMessages.set(row.hash, disk ? '等待 ' + disk.mounts[0].replace(/\\$/, '') + ' 下载名额' : '等待本地下载名额');
        continue;
      }
      if (count) {
        this.diskConcurrency.get(disk.id).beginTrial(now);
        decisions.delete(disk.id);
      }
      this.queueMessages.delete(row.hash);
      this.startLocalTransfer(row, disk);
      if (!active.has(disk?.id)) active.set(disk?.id, []);
      active.get(disk?.id).push([row, this.transfers.get(row)]);
      if (!disk) unresolvedActive = true;
    }
  }

  start() {
    super.start();
    if (!this.diskMonitor) return;
    this.diskTimer = setInterval(() => this.startLocalDownloads(), 4000);
    this.diskTimer.unref();
  }

  async poll() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      for (const row of this.rows.filter(item => item.stage === 'disk-wait')) {
        const root = await fsp.stat(row.root).catch(() => null);
        if (row.stage === 'disk-wait' && root?.isDirectory()) this.enqueueLocal(row);
      }
      this.startLocalDownloads();
      for (const row of this.rows.filter(item => item.stage==='paused' && item.selected?.length && (!item.webSeed || item.ariaJobs))) {
        if (this.transfers.has(row) || this.pausing.has(row) || this.removing.has(row)) continue;
        this.pausing.add(row);
        try {
          const files = row.available.filter(file => row.selected.includes(file.id));
          const seed = await this.seedPlan(row,files,true);
          if (seed && !this.stopped) {
            const controller = new AbortController();
            const done = this.migrateToWebSeed(row,files,seed,controller.signal);
            this.pausedSeedMigration = {controller,done};
            await done;
          }
        } catch (error) {
          if (!this.pausedSeedMigration?.controller.signal.aborted)
            console.warn('115 暂停任务迁移失败：'+error.message);
        } finally {
          this.pausedSeedMigration = null;
          this.pausing.delete(row);
          if (row.stage === 'local-queued') this.startLocalDownloads();
        }
      }
      const cloud = this.rows.filter(row => row.provider !== 'pikpak' && cloudStages.has(row.stage));
      const now = Date.now();
      if (cloud.length && now >= this.nextCloudPollAt) {
        await this.cloud(cloud);
        this.nextCloudPollAt = Math.max(Date.now()+this.cloudPollDelay(cloud),this.currentApiRateLimit()?.retryAt || 0);
      }
      const pikpak = this.rows.filter(row => row.provider === 'pikpak' && cloudStages.has(row.stage));
      if (this.pikpak && pikpak.length && now >= Math.max(this.nextPikPakPollAt,this.pikpakRetryAt)) {
        await this.cloudPikPak(pikpak);
        this.nextPikPakPollAt = Date.now()+this.cloudPollDelay(pikpak);
      }
      for (const row of this.rows.filter(row => row.stage === 'recognizing')) await this.advanceJob(row);
      await this.syncLibrary();
    } catch (error) {
      console.warn('115 下载任务更新失败：' + error.message);
    } finally { this.busy = false; }
  }

  stop() {
    super.stop();
    clearInterval(this.diskTimer);
    const transfers = [...this.transfers.values()];
    for (const {controller} of transfers) controller.abort();
    const migration = this.pausedSeedMigration;
    migration?.controller.abort();
    return Promise.allSettled([...transfers.map(transfer => transfer.done),migration?.done]);
  }
}

module.exports = {Drive115Downloads, directorySettings, setDirectories};
