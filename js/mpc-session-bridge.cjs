'use strict';

const path=require('node:path');

const normalizePath=value=>path.resolve(String(value||'')).replace(/\\/g,'/').toLocaleLowerCase();
function decodeHtml(value){return String(value||'').replace(/&#(\d+);/g,(_,code)=>String.fromCodePoint(Number(code))).replace(/&#x([\da-f]+);/gi,(_,code)=>String.fromCodePoint(parseInt(code,16))).replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&amp;/g,'&');}
function parseVariables(html){
  const values={};for(const match of String(html||'').matchAll(/<p\s+id=["']([^"']+)["'][^>]*>([\s\S]*?)<\/p>/gi))values[match[1].toLowerCase()]=decodeHtml(match[2].replace(/<[^>]+>/g,'').trim());
  let filepath=values.filepath||'';if(values.filepatharg)try{filepath=decodeURIComponent(values.filepatharg.replace(/%(?![\da-f]{2})/gi,'%25'));}catch{}
  const number=value=>{const parsed=Number(value);return Number.isFinite(parsed)?parsed:null;};
  return {file:values.file||'',filepath,state:number(values.state),stateText:values.statestring||'',positionMs:number(values.position),positionText:values.positionstring||'',durationMs:number(values.duration),durationText:values.durationstring||'',version:values.version||''};
}
function normalizeEndpoint(value){const input=String(value||'').trim()||'http://127.0.0.1:13579';let url;try{url=new URL(input.includes('://')?input:'http://'+input);}catch{throw Error('MPC-HC Web Interface 地址无效');}if(!['http:','https:'].includes(url.protocol))throw Error('MPC-HC Web Interface 只支持 HTTP/HTTPS');if(!['127.0.0.1','localhost','::1','[::1]'].includes(url.hostname))throw Error('为保护隐私，只允许连接本机 MPC-HC');url.pathname='/';url.search='';url.hash='';return url.toString().replace(/\/$/,'');}
function portOf(endpoint){const url=new URL(normalizeEndpoint(endpoint));return Number(url.port)||(url.protocol==='https:'?443:80);}

class MpcSessionBridge{
  constructor({sysdata,fetchImpl,onChanged=()=>{},now=()=>Date.now(),pollInterval=1000}){this.sysdata=sysdata;this.fetchImpl=fetchImpl;this.onChanged=onChanged;this.now=now;this.pollInterval=pollInterval;this.managed=null;this.observed=null;this.error='';this.timer=null;this.running=false;this.settings=this.readSettings();}
  readSettings(){const stored=this.sysdata.get?.('screenshots.mpcWeb',{})||{};let endpoint;try{endpoint=normalizeEndpoint(stored.endpoint);}catch{endpoint='http://127.0.0.1:13579';}return {enabled:Boolean(stored.enabled),endpoint};}
  async configure(input={}){const settings={enabled:Boolean(input.enabled),endpoint:normalizeEndpoint(input.endpoint)};this.settings=settings;this.sysdata.set?.('screenshots.mpcWeb',settings);this.restart();if(settings.enabled)await this.poll().catch(()=>{});return this.status();}
  launchArguments(){return this.settings.enabled?['/webport',String(portOf(this.settings.endpoint))]:[];}
  recordManaged({workId,file,files=[],playlist=null}){this.managed={workId:String(workId||''),file:path.resolve(file),files:files.map(value=>path.resolve(value)),playlist,launchedAt:new Date(this.now()).toISOString()};this.onChanged(this.status());return this.managed;}
  async poll(){
    if(!this.settings.enabled||this.running)return this.status();this.running=true;
    try{const response=await this.fetchImpl(this.settings.endpoint+'/variables.html',{signal:AbortSignal.timeout(2500),headers:{Accept:'text/html'}});if(!response.ok)throw Error('HTTP '+response.status);const parsed=parseVariables(await response.text());if(parsed.filepath&&path.isAbsolute(parsed.filepath))parsed.filepath=path.resolve(parsed.filepath);parsed.seenAt=new Date(this.now()).toISOString();this.observed=parsed;this.error='';this.onChanged(this.status());return this.status();}
    catch(error){this.error=error.name==='TimeoutError'?'连接超时':error.message;throw error;}
    finally{this.running=false;}
  }
  current({maxAgeMs=5000,managedMaxAgeMs=12*60*60*1000}={}){if(this.observed?.filepath&&this.now()-Date.parse(this.observed.seenAt)<=maxAgeMs)return {source:'web-interface',file:this.observed.filepath,positionMs:this.observed.positionMs,observedAt:this.observed.seenAt};if(this.managed?.file&&this.now()-Date.parse(this.managed.launchedAt)<=managedMaxAgeMs)return {source:'managed-launch',file:this.managed.file,positionMs:null,observedAt:this.managed.launchedAt};return null;}
  status(){return {settings:{...this.settings},managed:this.managed&&{...this.managed},observed:this.observed&&{...this.observed},connected:Boolean(this.observed?.filepath&&!this.error),error:this.error};}
  start(){this.restart();}
  restart(){if(this.timer)clearInterval(this.timer);this.timer=null;if(this.settings.enabled){this.timer=setInterval(()=>this.poll().catch(()=>{}),this.pollInterval);this.timer.unref?.();}}
  close(){if(this.timer)clearInterval(this.timer);this.timer=null;}
}

function register({ipcMain,app,sysdata,fetchImpl,notify=()=>{}}){const bridge=new MpcSessionBridge({sysdata,fetchImpl,onChanged:state=>notify('mpc-session:updated',state)});ipcMain.handle('mpc-session:status',()=>bridge.status());ipcMain.handle('mpc-session:configure',(_event,input)=>bridge.configure(input||{}));ipcMain.handle('mpc-session:poll',()=>bridge.poll());bridge.start();app.once?.('before-quit',()=>bridge.close());return bridge;}

module.exports={MpcSessionBridge,parseVariables,normalizeEndpoint,portOf,normalizePath,register};
