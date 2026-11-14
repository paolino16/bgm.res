'use strict';

const {spawn} = require('node:child_process');
const {randomBytes} = require('node:crypto');
const http = require('node:http');
const path = require('node:path');
const {Readable} = require('node:stream');
const {pipeline} = require('node:stream/promises');
const {setTimeout:wait} = require('node:timers/promises');
const {Aria2Local} = require('./drive115-backends.cjs');

const defaultWebSeedConnections = 4;
const maxWebSeedConnections = 16;
const retryableWebSeedErrorCodes = new Set([1,2,3,5,6,7,16,19,22,23,29]);
const windowsAriaPathLimit = 259;

function isRetryableWebSeedError(code) {
  return retryableWebSeedErrorCodes.has(Number(code));
}

function supportsLongWindowsPaths(version) {
  const match = /^v(\d{4})\.(\d{2})\.(\d{2})-release\.(\d+)$/i.exec(String(version || ''));
  return Boolean(match && Number(match.slice(1,4).join('')) >= 20260610);
}

function assertWebSeedPaths(root, selection, platform = process.platform, longPaths = false) {
  if (platform !== 'win32' || longPaths) return;
  for (const file of selection) {
    const filename = path.join(root,file.path);
    if (filename.length > windowsAriaPathLimit)
      throw Error(`115 Web Seed 路径过长（${filename.length} > ${windowsAriaPathLimit}），当前 Aria2 无法打开：${filename}`);
  }
}

async function listen(server) {
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  return server.address().port;
}

function stopServer(server) {
  server.close();
  server.closeAllConnections();
}

async function stopAriaChild(child, exited, rpc, grace = 2000) {
  if (!child?.pid || child.exitCode!==null) return;
  // This aria2 instance only talks to the local Web Seed and has no DHT,
  // PEX or trackers to unregister. forceShutdown still writes its .aria2
  // control file while skipping network teardown that cannot help here.
  const shutdown = rpc?.request('aria2.forceShutdown',[await rpc.rpcToken()],AbortSignal.timeout(1500)).catch(() => {});
  await Promise.race([exited,Promise.all([shutdown,wait(grace)])]);
  if (child.exitCode===null) {
    child.kill();
    // Keep shutdown pending until Windows has actually released the child
    // and its file handles. The tray remains visible for this interval.
    await exited;
  }
}

function seedServer(openList, sources, signal, label = '115') {
  const directories = new Map();
  const diagnostics = {lastFailure:null};
  const token = '/' + randomBytes(24).toString('hex') + '/';
  const server = http.createServer(async (request,response) => {
    const cancelled = new AbortController();
    const abort = () => cancelled.abort();
    response.once('close',abort);
    signal.addEventListener('abort',abort,{once:true});
    if (signal.aborted) abort();
    const options = {method:request.method,redirect:'error',
      signal:cancelled.signal,
      headers:request.headers.range ? {Range:request.headers.range} : {}};
    try {
      const pathname = new URL(request.url,'http://localhost').pathname;
      const source = pathname.startsWith(token) && sources.get(decodeURIComponent(pathname.slice(token.length)));
      if (!source || !['GET','HEAD'].includes(request.method)) {
        diagnostics.lastFailure = source ? '不支持的请求方法 '+request.method : '本地路径未匹配：'+decodeURIComponent(pathname.slice(token.length));
        return response.writeHead(404).end();
      }
      const {cloud,file} = source;
      // 115's temporary download endpoints do not consistently accept HEAD,
      // while Aria2 probes a Web Seed with HEAD before requesting its ranges.
      // The torrent and the 115 listing already agree on this exact size.
      if (request.method === 'HEAD') return response.writeHead(200,{
        'accept-ranges':'bytes','content-length':String(file.size)
      }).end();
      let upstream;
      for (let attempt=0;attempt<2;attempt++) {
        const url = await openList.downloadURL(cloud,file,directories);
        upstream = await openList.fetch(url,options);
        if (attempt || ![401,403,404,410].includes(upstream.status)) break;
        await upstream.body?.cancel();
        directories.clear();
      }
      if (label === 'PikPak' && request.headers.range && upstream.ok) {
        const requested = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range);
        const start = Number(requested?.[1]);
        const end = Math.min(Number(requested?.[2] || file.size-1),file.size-1);
        if (!requested || upstream.status !== 206 ||
            upstream.headers.get('content-range') !== `bytes ${start}-${end}/${file.size}` ||
            (upstream.headers.has('content-length') && Number(upstream.headers.get('content-length')) !== end-start+1)) {
          await upstream.body?.cancel();
          diagnostics.rangeUnsupported = true;
          diagnostics.lastFailure = 'PikPak 原始文件未返回匹配的字节范围';
          return response.writeHead(502).end();
        }
      }
      if (upstream.status >= 400) {
        diagnostics.httpStatus = upstream.status;
        diagnostics.lastFailure = label+' 上游返回 HTTP '+upstream.status+'：'+file.path;
      }
      const headers = {};
      for (const key of ['accept-ranges','content-range','content-length','content-type','etag','last-modified']) {
        const value = upstream.headers.get(key);
        if (value!==null) headers[key] = value;
      }
      response.writeHead(upstream.status,headers);
      if (upstream.body) await pipeline(Readable.fromWeb(upstream.body),response);
      else response.end();
    } catch {
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else response.writeHead(502).end();
    } finally {
      signal.removeEventListener('abort',abort);
    }
  });
  return {server,token,diagnostics};
}

async function runWebSeed({openList,sources,metadata,root,selection,checkExisting,signal,progress,
  connections = defaultWebSeedConnections,label = '115'}) {
  const {server,token,diagnostics} = seedServer(openList,sources,signal,label);
  let child, exited, rpc;
  try {
    const port = await listen(server);
    const reservation = http.createServer();
    const rpcPort = await listen(reservation);
    await new Promise(resolve => reservation.close(resolve));
    signal.throwIfAborted();
    const secret = randomBytes(24).toString('hex');
    const seed = 'http://127.0.0.1:'+port+token;
    const uri = metadata.multi ? seed : seed + encodeURIComponent(selection[0].path);
    const bin = path.join(process.env.LOCALAPPDATA || '', 'bgm-res-download-services','Aria2','aria2c.exe');
    child = spawn(bin,[
      '--no-conf','--enable-rpc=true','--rpc-listen-all=false','--rpc-listen-port='+rpcPort,'--rpc-secret='+secret,
      '--enable-dht=false','--enable-dht6=false','--enable-peer-exchange=false','--bt-enable-lpd=false',
      '--disable-ipv6=true','--interface=127.0.0.1','--listen-port=49152-65535','--seed-time=0',
      '--stop-with-process='+process.pid,'--file-allocation=none','--auto-save-interval=5','--summary-interval=0',
      '--connect-timeout=10','--timeout=30','--max-tries=3','--retry-wait=3','--bt-stop-timeout=60'
    ],{cwd:root,windowsHide:true,stdio:'ignore'});
    let processError;
    exited = new Promise(resolve => {
      child.once('error',error => { processError = error; });
      child.once('close',() => resolve());
    });
    rpc = new Aria2Local(undefined,globalThis.fetch,'http://127.0.0.1:'+rpcPort+'/jsonrpc',secret);
    let version;
    for (let attempt=0;;attempt++) {
      signal.throwIfAborted();
      if (processError) throw processError;
      try { version = await rpc.callWithSignal('getVersion',signal); break; }
      catch (error) {
        if (attempt>=29 || child.exitCode!==null) throw error;
        await wait(200,undefined,{signal});
      }
    }
    assertWebSeedPaths(root,selection,process.platform,supportsLongWindowsPaths(version.version));
    const torrent = Buffer.concat([Buffer.from('d4:info'),Buffer.from(metadata.info,'base64'),Buffer.from('e')]);
    const gid = await rpc.callWithSignal('addTorrent',signal,torrent.toString('base64'),[uri],{
      dir:root,'select-file':selection.map(file => file.index).join(','),
      'check-integrity':String(checkExisting),'allow-overwrite':'true','auto-file-renaming':'false',
      'max-connection-per-server':String(connections),split:String(connections),
      'min-split-size':'1M','rpc-save-upload-metadata':'false'
    });
    for (;;) {
      signal.throwIfAborted();
      let status;
      try {
        status = await rpc.callWithSignal('tellStatus',signal,gid,['status','files','downloadSpeed','verifiedLength',
          'verifyIntegrityPending','errorCode','errorMessage']);
      } catch (error) {
        signal.throwIfAborted();
        if (error.code!==0 || child.exitCode!==null) throw error;
        progress({unavailable:true});
        await wait(1000,undefined,{signal});
        continue;
      }
      if (!status) throw Object.assign(Error('Aria2 暂时无法读取 '+label+' 下载任务'),{code:0});
      if (status.status==='complete') return;
      if (['error','removed'].includes(status.status)) {
        const code = Number(status.errorCode);
        const reason = diagnostics.lastFailure || status.errorMessage;
        const detail = reason ? '：'+reason : '';
        throw Object.assign(Error(label+' Web Seed 传输中断（Aria2 '+(code || status.status)+'）'+detail),
          {code:isRetryableWebSeedError(code) ? 0 : code,ariaCode:code,rangeUnsupported:diagnostics.rangeUnsupported,
            httpStatus:diagnostics.httpStatus});
      }
      progress(status);
      await wait(1000,undefined,{signal});
    }
  } finally {
    await stopAriaChild(child,exited,rpc);
    stopServer(server);
  }
}

module.exports = {runWebSeed, seedServer, stopAriaChild, defaultWebSeedConnections, maxWebSeedConnections,
  isRetryableWebSeedError, assertWebSeedPaths, supportsLongWindowsPaths};
