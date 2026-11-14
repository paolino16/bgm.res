'use strict';

const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const crypto=require('node:crypto');

const IMAGE_EXTENSIONS=new Set(['.jpg','.jpeg','.png','.webp','.bmp']);
const DEFAULT_SOURCE='C:\\Users\\49695\\Documents\\ShareX\\Screenshots';
const DEFAULT_OUTPUT=path.resolve(__dirname,'..','.desktop','legacy-screenshot-recognition');
const TRACE_URL='https://api.trace.moe/search?anilistInfo';
const BGM_MAP_URL='https://raw.githubusercontent.com/Rhilip/BangumiExtLinker/main/data/anime_map.json';

function argumentsOf(argv){
  const result={command:argv[2]||'status',source:DEFAULT_SOURCE,output:DEFAULT_OUTPUT,limit:20,gapMinutes:30,minSimilarity:.9,progressEvery:25};
  for(let index=3;index<argv.length;index++){const key=argv[index];if(key==='--source')result.source=path.resolve(argv[++index]);else if(key==='--output')result.output=path.resolve(argv[++index]);else if(key==='--limit')result.limit=Math.max(1,Number(argv[++index])||20);else if(key==='--gap-minutes')result.gapMinutes=Math.max(1,Number(argv[++index])||30);else if(key==='--min-similarity')result.minSimilarity=Math.max(0,Math.min(1,Number(argv[++index])||.9));else if(key==='--progress-every')result.progressEvery=Math.max(1,Number(argv[++index])||25);else throw Error('未知参数：'+key);}
  return result;
}

async function atomicJson(filename,value){
  await fsp.mkdir(path.dirname(filename),{recursive:true});const temporary=filename+'.tmp';await fsp.writeFile(temporary,JSON.stringify(value,null,2),'utf8');await fsp.rename(temporary,filename);
}
async function readJson(filename,fallback){try{return JSON.parse(await fsp.readFile(filename,'utf8'));}catch(error){if(error.code==='ENOENT')return fallback;throw error;}}
async function collectImages(root){
  const rows=[],pending=[path.resolve(root)];
  while(pending.length){const current=pending.pop(),entries=await fsp.readdir(current,{withFileTypes:true});for(const entry of entries){const filename=path.join(current,entry.name);if(entry.isDirectory())pending.push(filename);else if(entry.isFile()&&IMAGE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())){const stat=await fsp.stat(filename);rows.push({path:filename,relativePath:path.relative(root,filename),filename:entry.name,size:stat.size,mtimeMs:stat.mtimeMs,capturedAt:new Date(stat.mtimeMs).toISOString(),kind:classify(entry.name)});}}}
  return rows.sort((a,b)=>a.mtimeMs-b.mtimeMs||a.path.localeCompare(b.path));
}
function classify(filename){
  const extension=path.extname(filename),stem=path.basename(filename,extension);
  if(/^PotPlayerMini64_[A-Za-z0-9]+$/i.test(stem))return 'anonymous-player';
  if(/_snapshot_(?:\d{2}[._-]){2,3}\d{3}$/i.test(stem))return 'named-snapshot';
  if(/\.(?:mkv|mp4|avi|m2ts|ts|webm)_\d{6}[._]\d{3}$/i.test(stem))return 'named-compact';
  return 'other';
}
function parseNamedScreenshot(filename){
  const extension=path.extname(filename),stem=path.basename(filename,extension);let source='',positionMs=null,match=stem.match(/^(.*)_snapshot_((?:\d{2}[._-]){2,3}\d{3})$/i);
  if(match){source=match[1];const parts=match[2].split(/[._-]/).map(Number),milliseconds=parts.pop(),seconds=parts.pop(),minutes=parts.pop(),hours=parts.pop()||0;positionMs=((hours*60+minutes)*60+seconds)*1000+milliseconds;}
  else{match=stem.match(/^(.*\.(?:mkv|mp4|avi|m2ts|ts|webm))_(\d{2})(\d{2})(\d{2})[._](\d{3})$/i);if(!match)return null;source=match[1];positionMs=((Number(match[2])*60+Number(match[3]))*60+Number(match[4]))*1000+Number(match[5]);}
  const sourceStem=path.basename(source,path.extname(source)),groups=[...sourceStem.matchAll(/\[([^\]]+)\]/g)].map(item=>item[1].trim()),body=sourceStem.replace(/(?:\s*\[[^\]]+\])+\s*$/,'').trim(),episode=body.match(/^(.*?)\s+(?:S\d+E|EP)(\d+(?:\.\d+)?)\s*$/i),title=(episode?episode[1]:body).replace(/\s*\(\d{4}\)\s*$/,'').trim();
  return {sourceBasename:source,title,episodeNumber:episode?Number(episode[2]):null,positionMs,videoVersionLabel:groups.join(' · ')};
}
function clusterAnonymous(rows,gapMs){
  const sessions=[];let current=null;
  for(const row of rows.filter(item=>item.kind==='anonymous-player')){if(!current||row.mtimeMs-current.lastMtimeMs>gapMs){current={id:'',firstCapturedAt:row.capturedAt,lastCapturedAt:row.capturedAt,lastMtimeMs:row.mtimeMs,count:0,files:[]};sessions.push(current);}current.count++;current.files.push(row);current.lastMtimeMs=row.mtimeMs;current.lastCapturedAt=row.capturedAt;}
  for(const session of sessions){const start=Math.floor(session.files.length*.2),end=Math.max(start+1,Math.ceil(session.files.length*.8)),pool=session.files.slice(start,end),representative=pool.reduce((best,row)=>!best||row.size>best.size?row:best,null);session.representative=representative.path;session.id=crypto.createHash('sha256').update(session.files[0].path+'\0'+session.files.at(-1).path).digest('hex').slice(0,20);delete session.files;delete session.lastMtimeMs;}
  return sessions;
}
async function scan(options){
  const stat=await fsp.stat(options.source);if(!stat.isDirectory())throw Error('来源不是文件夹：'+options.source);
  const rows=await collectImages(options.source),sessions=clusterAnonymous(rows,options.gapMinutes*60*1000),counts={};for(const row of rows){counts[row.kind]=(counts[row.kind]||0)+1;if(row.kind==='named-snapshot'||row.kind==='named-compact')row.parsed=parseNamedScreenshot(row.filename);}
  const inventory={version:1,source:path.resolve(options.source),scannedAt:new Date().toISOString(),gapMinutes:options.gapMinutes,total:rows.length,counts,rows};
  const named=rows.filter(row=>row.parsed).map(row=>({path:row.path,capturedAt:row.capturedAt,...row.parsed}));
  await Promise.all([atomicJson(path.join(options.output,'inventory.json'),inventory),atomicJson(path.join(options.output,'named-screenshots.json'),{version:1,source:inventory.source,createdAt:inventory.scannedAt,total:named.length,rows:named}),atomicJson(path.join(options.output,'sessions.json'),{version:1,source:inventory.source,createdAt:inventory.scannedAt,gapMinutes:options.gapMinutes,total:sessions.length,sessions})]);
  return {total:rows.length,counts,sessions:sessions.length,output:options.output};
}
async function sha256(filename){const hash=crypto.createHash('sha256'),stream=fs.createReadStream(filename);for await(const chunk of stream)hash.update(chunk);return hash.digest('hex');}
function mimeFor(filename){return ({'.png':'image/png','.webp':'image/webp','.bmp':'image/bmp'})[path.extname(filename).toLowerCase()]||'image/jpeg';}
async function traceSearch(filename,fetchImpl=fetch){
  const body=new FormData(),buffer=await fsp.readFile(filename);body.append('image',new Blob([buffer],{type:mimeFor(filename)}),path.basename(filename));
  const headers={'User-Agent':'bgm-res-manager/legacy-screenshot-recognition'};if(process.env.TRACE_MOE_API_KEY)headers['x-trace-key']=process.env.TRACE_MOE_API_KEY;
  const response=await fetchImpl(TRACE_URL,{method:'POST',body,headers}),text=await response.text();
  if(!response.ok)throw Error('trace.moe '+response.status+'：'+text.slice(0,300));const payload=JSON.parse(text),results=(payload.result||[]).sort((a,b)=>Number(b.similarity)-Number(a.similarity));return {fetchedAt:new Date().toISOString(),quota:payload.quota,quotaUsed:payload.quotaUsed,limit:payload.limit,results:results.slice(0,5)};
}
async function loadBangumiMap(output,fetchImpl=fetch){
  const filename=path.join(output,'bangumi-anilist-map.json'),cached=await readJson(filename,null),maxAge=7*24*60*60*1000;if(cached&&Date.now()-Date.parse(cached.fetchedAt)<maxAge)return cached;
  const response=await fetchImpl(BGM_MAP_URL,{headers:{'User-Agent':'bgm-res-manager/legacy-screenshot-recognition'}});if(!response.ok)throw Error('BangumiExtLinker '+response.status);const rows=await response.json(),value={fetchedAt:new Date().toISOString(),source:BGM_MAP_URL,rows:rows.filter(row=>row.anilist_id)};await atomicJson(filename,value);return value;
}
function compactMatch(result){
  if(!result)return null;const media=result.anilist||{},title=media.title||{};return {anilistId:String(media.id??media),title:title.native||title.romaji||title.english||'',titles:[title.native,title.romaji,title.english,...(media.synonyms||[])].filter(Boolean),startYear:media.startDate?.year||null,episodes:media.episodes??null,format:media.format||'',episode:result.episode,from:result.from,to:result.to,similarity:result.similarity,video:result.video,image:result.image};
}
const normalizedTitle=value=>String(value||'').normalize('NFKC').toLocaleLowerCase().replace(/[〈〉《》「」『』【】·・:：!！?？～~—–\-\s]/g,'');
function compatibleSubject(subject,match){const episode=Number(match?.episode),episodes=Number(subject?.eps);return !(Number.isFinite(episode)&&episode>1&&Number.isFinite(episodes)&&episodes>0&&episode>episodes);}
function subjectScore(subject,match){
  if(!compatibleSubject(subject,match))return -Infinity;const wanted=(match?.titles||[match?.title]).map(normalizedTitle).filter(Boolean),names=[subject?.name,subject?.name_cn].map(normalizedTitle).filter(Boolean);let score=0;
  if(names.some(name=>wanted.includes(name)))score+=100;else if(names.some(name=>wanted.some(want=>name.includes(want)||want.includes(name))))score+=35;else return -Infinity;
  const year=Number(String(subject?.date||'').slice(0,4));if(match?.startYear&&year===Number(match.startYear))score+=20;const episode=Number(match?.episode),episodes=Number(subject?.eps);if(Number.isFinite(episode)&&episodes>=episode)score+=15;return score;
}
function plausibleMatch(match,session,minSimilarity=.9){const episode=Number(match?.episode),episodes=Number(match?.episodes),captureYear=Number(String(session?.firstCapturedAt||'').slice(0,4));if(!match||Number(match.similarity)<minSimilarity)return false;if(Number.isFinite(episode)&&Number.isFinite(episodes)&&episodes>0&&episode>episodes)return false;if(match.startYear&&captureYear&&Number(match.startYear)>captureYear)return false;return true;}
async function bangumiRequest(route,{method='GET',body,fetchImpl=fetch}={}){const response=await fetchImpl('https://api.bgm.tv'+route,{method,headers:{'User-Agent':'bgm-res-manager/legacy-screenshot-recognition','Content-Type':'application/json'},...(body&&{body:JSON.stringify(body)})});if(!response.ok)throw Error('Bangumi API '+response.status);return response.json();}
async function resolveBangumi(match,mapped,cache,fetchImpl=fetch){
  const subject=async id=>{const key='subject:'+id;if(!cache[key])cache[key]=await bangumiRequest('/v0/subjects/'+encodeURIComponent(id),{fetchImpl});return cache[key];};
  if(mapped){const direct=await subject(mapped.bgm_id);if(subjectScore(direct,match)>-Infinity)return direct;}
  let best=null,bestScore=-Infinity;for(const query of [...new Set(match.titles||[match.title])].slice(0,3)){const key='search:'+query;if(!cache[key])cache[key]=await bangumiRequest('/v0/search/subjects?limit=20',{method:'POST',body:{keyword:query,sort:'match',filter:{type:[2]}},fetchImpl});for(const candidate of cache[key].data||[]){const score=subjectScore(candidate,match);if(score>bestScore){best=candidate;bestScore=score;}}if(bestScore>=120)break;}
  return best;
}
async function recognize(options){
  const sessionFile=path.join(options.output,'sessions.json'),sessionData=await readJson(sessionFile,null);if(!sessionData)throw Error('请先运行 scan');
  const mapping=await loadBangumiMap(options.output),byAniList=new Map(mapping.rows.map(row=>[String(row.anilist_id),row])),cacheFile=path.join(options.output,'trace-cache.json'),bangumiCacheFile=path.join(options.output,'bangumi-cache.json'),recognitionFile=path.join(options.output,'recognition.json'),cache=await readJson(cacheFile,{}),bangumiCache=await readJson(bangumiCacheFile,{}),recognition=await readJson(recognitionFile,{version:1,updatedAt:null,sessions:{}});
  for(const [id,row] of Object.entries(recognition.sessions))if(row.status==='error'&&/quota depleted|trace\.moe 402/i.test(row.error||''))delete recognition.sessions[id];
  const pending=sessionData.sessions.filter(session=>!recognition.sessions[session.id]||recognition.sessions[session.id].status==='error'),selected=pending.slice(0,options.limit);let requests=0,accepted=0,failed=0;
  for(let index=0;index<selected.length;index++){
    const session=selected[index],hash=await sha256(session.representative);try{if(!cache[hash]){cache[hash]=await traceSearch(session.representative);requests++;await atomicJson(cacheFile,cache);}const best=compactMatch(cache[hash].results?.[0]),subject=best?await resolveBangumi(best,byAniList.get(best.anilistId)||null,bangumiCache):null;await atomicJson(bangumiCacheFile,bangumiCache);const accept=Boolean(plausibleMatch(best,session,options.minSimilarity)&&subject);recognition.sessions[session.id]={sessionId:session.id,count:session.count,firstCapturedAt:session.firstCapturedAt,lastCapturedAt:session.lastCapturedAt,representative:session.representative,sha256:hash,status:accept?'accepted':best?'review':'not-found',match:best,bangumi:subject?{subjectId:String(subject.id),name:subject.name||'',nameCn:subject.name_cn||'',date:subject.date||'',eps:subject.eps??null}:null,checkedAt:new Date().toISOString()};if(accept)accepted++;}
    catch(error){if(/quota depleted|trace\.moe (?:402|429)/i.test(error.message)){delete recognition.sessions[session.id];await atomicJson(recognitionFile,{...recognition,updatedAt:new Date().toISOString()});break;}recognition.sessions[session.id]={sessionId:session.id,count:session.count,representative:session.representative,status:'error',error:error.message,checkedAt:new Date().toISOString()};failed++;}
    recognition.updatedAt=new Date().toISOString();await atomicJson(recognitionFile,recognition);if((index+1)%options.progressEvery===0||index+1===selected.length)process.stdout.write(`[${index+1}/${selected.length}] accepted=${accepted} failed=${failed}\n`);
  }
  const report=await writeReport(options.output,sessionData,recognition);return {selected:selected.length,requests,accepted,failed,remaining:sessionData.sessions.length-Object.keys(recognition.sessions).length,report};
}
async function remap(options){
  const mapping=await loadBangumiMap(options.output),byAniList=new Map(mapping.rows.map(row=>[String(row.anilist_id),row])),recognitionFile=path.join(options.output,'recognition.json'),cacheFile=path.join(options.output,'bangumi-cache.json'),traceCache=await readJson(path.join(options.output,'trace-cache.json'),{}),recognition=await readJson(recognitionFile,null),cache=await readJson(cacheFile,{});if(!recognition)throw Error('请先运行 recognize');let updated=0;
  for(const row of Object.values(recognition.sessions)){if(traceCache[row.sha256])row.match=compactMatch(traceCache[row.sha256].results?.[0]);if(!row.match)continue;const subject=await resolveBangumi(row.match,byAniList.get(row.match.anilistId)||null,cache);row.bangumi=subject?{subjectId:String(subject.id),name:subject.name||'',nameCn:subject.name_cn||'',date:subject.date||'',eps:subject.eps??null}:null;row.status=plausibleMatch(row.match,row,options.minSimilarity)&&subject?'accepted':'review';updated++;await atomicJson(cacheFile,cache);}
  recognition.updatedAt=new Date().toISOString();await atomicJson(recognitionFile,recognition);const sessionData=await readJson(path.join(options.output,'sessions.json'),null);return {updated,report:await writeReport(options.output,sessionData,recognition)};
}
async function writeReport(output,sessionData,recognition){
  const rows=Object.values(recognition.sessions),counts={};for(const row of rows)counts[row.status]=(counts[row.status]||0)+1;const lines=['# ShareX 旧截图识别报告','',`- 生成时间：${new Date().toLocaleString('zh-CN')}`,`- 来源：${sessionData.source}`,`- 无名截图会话：${sessionData.total}`,`- 已检查：${rows.length}`,`- 高置信度并映射 Bangumi：${counts.accepted||0}`,`- 待复核：${counts.review||0}`,`- 未找到：${counts['not-found']||0}`,`- 错误：${counts.error||0}`,'','| 时间 | 张数 | 作品 | EP | 画面时间 | 相似度 | Bangumi | 状态 |','|---|---:|---|---:|---:|---:|---|---|'];
  for(const row of rows.sort((a,b)=>String(a.firstCapturedAt).localeCompare(String(b.firstCapturedAt)))){const time=Number(row.match?.from),position=Number.isFinite(time)?`${Math.floor(time/60)}:${String(Math.floor(time%60)).padStart(2,'0')}`:'',similarity=Number.isFinite(Number(row.match?.similarity))?(Number(row.match.similarity)*100).toFixed(1)+'%':'';lines.push(`| ${String(row.firstCapturedAt||'').slice(0,16).replace('T',' ')} | ${row.count||''} | ${String(row.bangumi?.nameCn||row.match?.title||'').replace(/\|/g,'/')} | ${row.match?.episode??''} | ${position} | ${similarity} | ${row.bangumi?.subjectId||''} | ${row.status} |`);}
  const filename=path.join(output,'report.md');await fsp.writeFile(filename,lines.join('\n')+'\n','utf8');return filename;
}
async function status(options){
  const inventory=await readJson(path.join(options.output,'inventory.json'),null),sessions=await readJson(path.join(options.output,'sessions.json'),null),recognition=await readJson(path.join(options.output,'recognition.json'),{sessions:{}});return {source:options.source,output:options.output,inventory:inventory&&{scannedAt:inventory.scannedAt,total:inventory.total,counts:inventory.counts},sessions:sessions?.total||0,recognized:Object.keys(recognition.sessions||{}).length};
}
async function main(){const options=argumentsOf(process.argv);let result;if(options.command==='scan')result=await scan(options);else if(options.command==='recognize')result=await recognize(options);else if(options.command==='remap')result=await remap(options);else if(options.command==='report'){const sessions=await readJson(path.join(options.output,'sessions.json'),null),recognition=await readJson(path.join(options.output,'recognition.json'),{sessions:{}});if(!sessions)throw Error('请先运行 scan');result={report:await writeReport(options.output,sessions,recognition)};}else if(options.command==='status')result=await status(options);else throw Error('命令应为 scan、recognize、remap、report 或 status');console.log(JSON.stringify(result,null,2));}

if(require.main===module)main().catch(error=>{console.error(error.stack||error.message);process.exitCode=1;});
module.exports={argumentsOf,classify,parseNamedScreenshot,clusterAnonymous,collectImages,compactMatch,compatibleSubject,subjectScore,plausibleMatch,resolveBangumi,scan,traceSearch,loadBangumiMap,recognize,remap,writeReport,status};
