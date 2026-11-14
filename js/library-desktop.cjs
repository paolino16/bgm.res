'use strict';
const {ipcRenderer:ipc,shell}=require('electron');
const fs=require('fs');
const path=require('path');
const {pathToFileURL}=require('url');
const {defaultChapter,mediaType,watchedThrough,episodePath,episodeLink,sourcePath,subtitleGroup,preferredVersion}=require('./js/desktop-actions.cjs');
const {specialWatched,specialThrough,specialToggle}=require('./js/special-chapter-actions.cjs');
const {loadCatalogue,specialChapters,regularChapters}=require('./js/episode-catalog.cjs');
const {summaryLabel}=require('./js/subtitle-index.cjs');
const {airDateLabel,airDateKey}=require('./js/air-date.cjs');
const {subjectStaff}=require('./js/subject-staff.cjs');
const {hasMissingRegular}=require('./js/poster-availability.cjs');
const {bangumiDuration,formatDuration}=require('./js/media-duration.cjs');
const $=selector=>document.querySelector(selector);
const appearanceUI=require('./js/desktop-appearance.cjs');
const chromeUI=require('./js/desktop-chrome.cjs');
const appearance={...appearanceUI.read(localStorage),background:localStorage.getItem('appearance-background')==='on',glass:localStorage.getItem('appearance-glass')==='on'};
let nativeThemeId;
function applyAppearance({persist=true}={}){
  const theme=appearanceUI.applyTheme(document,appearance.theme);appearanceUI.applyPosterSize(document,appearance.posterSize);
  if(persist){appearanceUI.save(localStorage,'appearance-theme',theme.id);appearanceUI.save(localStorage,'appearance-style-version','codex-1');}
  if(nativeThemeId!==theme.id){try{const win=require('@electron/remote').getCurrentWindow();if(typeof win.setTitleBarOverlay==='function')win.setTitleBarOverlay({color:theme.colors.sidebarBg,symbolColor:theme.colors.text,height:32});nativeThemeId=theme.id;}catch{}}
  document.body.dataset.background=appearance.background?'on':'off';
  document.body.dataset.glass=appearance.glass?'on':'off';
}
applyAppearance();
const smoothScroller=require('./js/smooth-scroll.cjs').install({element:$('#content'),window});
const imageObserver=new IntersectionObserver(entries=>{
  for(const {target,isIntersecting}of entries){
    if(isIntersecting){if(!target.hasAttribute('src'))target.src=target.dataset.source;}
    else target.removeAttribute('src');
  }
},{root:$('#content'),rootMargin:'240px 0px'});
const savedSort=localStorage.getItem('library-sort');
const initialSort=['date','name','score','ani-update'].includes(savedSort)?savedSort:'date';
const savedSortDirection=localStorage.getItem('library-sort-direction');
const initialSortDirection=['asc','desc'].includes(savedSortDirection)?savedSortDirection:'desc';
const savedFilter=localStorage.getItem('library-filter');
const initialFilter=['all','tracking','unwatched','watching','watched','extras'].includes(savedFilter)?savedFilter:'tracking';
const savedAvailability=localStorage.getItem('library-availability');
const initialAvailability=['normal','missing'].includes(savedAvailability)?savedAvailability:'';
const state={data:{},view:'library',filter:initialFilter,query:'',year:localStorage.getItem('library-year')||'',type:localStorage.getItem('library-type')||'',availability:initialAvailability,sort:initialSort,sortDirection:initialSortDirection,id:null,tab:'chapters',selected:null,token:0,busy:false};
const apiCache=new Map();
// Keep fulfilled values alongside promises so a warm detail view renders once.
const fulfilled=new WeakMap();
function remember(promise){promise.then(value=>fulfilled.set(promise,value),()=>{});return promise;}
function cachedValue(cache,key){const pending=cache.get(key);return pending&&fulfilled.get(pending);}
function consume(promise,render){if(fulfilled.has(promise)){try{render(fulfilled.get(promise));return Promise.resolve();}catch(error){return Promise.reject(error);}}return promise.then(render);}
const staffPeopleCache=new WeakMap();
const durationLoads=new WeakMap();
const durationObserver=new IntersectionObserver(entries=>{
  for(const {target,isIntersecting}of entries)if(isIntersecting){
    durationObserver.unobserve(target);const load=durationLoads.get(target);durationLoads.delete(target);if(target.isConnected)load?.();
  }
},{root:$('#content'),rootMargin:'120px 0px'});
const episodeNames=new Map();
const catalogueCache=new Map();
function episodeCatalogue(id){const key=String(id);if(!catalogueCache.has(key)){const pending=remember(loadCatalogue(offset=>request('https://api.bgm.tv/v0/episodes?subject_id='+encodeURIComponent(key)+'&limit=100&offset='+offset)).catch(error=>{catalogueCache.delete(key);throw error;}));catalogueCache.set(key,pending);}return catalogueCache.get(key);}
let virtualGrid;
function disposeLibrary(){smoothScroller.cancel();virtualGrid?.destroy();virtualGrid=null;imageObserver.disconnect();durationObserver.disconnect();}
let noticeTimer;
function node(tag,cls,text){const el=document.createElement(tag);if(cls)el.className=cls;if(text!=null)el.textContent=text;return el;}
function button(text,action,cls='button small'){const el=node('button',cls,text);el.type='button';el.onclick=action;if(/(?:filter-chip|detail-tab)/.test(cls))el.setAttribute('aria-pressed',String(cls.split(' ').includes('active')));if(text)chromeUI.decorateButton(el,text);return el;}
function notice(message){clearTimeout(noticeTimer);$('#notice').textContent=message;$('#notice').hidden=false;noticeTimer=setTimeout(()=>{$('#notice').hidden=true;},7000);}
const screenshotPanel=require('./js/screenshot-panel.cjs').create({ipc,node,button,pathToFileURL,imageObserver,shell,notice});
const appDialogs=require('./js/app-dialog.cjs').create({ipc,node,button,beep:()=>shell.beep()});
const settingsSession=require('./js/settings-session.cjs').create({button:$('#settings-save'),status:$('#settings-save-status'),notice});
const aniRssUI=require('./js/ani-rss-ui.cjs').create({ipc,node,button,notice,refresh:()=>read()});
const workViews=new WeakMap();
function works(){return Object.entries(state.data).filter(([id,w])=>/^WorkSaveNo\d+$/.test(id)&&w?.ExistCondition==='Exist').map(([id,w])=>{if(!workViews.has(w))workViews.set(w,{id,...w});return workViews.get(w);});}
function slots(work){return Object.entries(work.EPDetails||{}).sort((a,b)=>(a[1].LocalIndex||0)-(b[1].LocalIndex||0));}
// Reads and edits replace changed work objects, so unchanged works keep their derived fields.
const progressCache=new WeakMap(),filterCache=new WeakMap();
const compareNames=new Intl.Collator('zh-CN',{numeric:true}).compare;
function progress(work){
  let value=progressCache.get(work);
  if(!value){
    const episodes=Object.values(work.EPDetails||{});
    let watched=0;
    for(const episode of episodes)if(episode.Condition==='Watched')watched++;
    const total=episodes.length;
    value={total,watched,percent:total?Math.round(watched/total*100):0};
    progressCache.set(work,value);
  }
  return value;
}
function libraryFields(work){
  let fields=filterCache.get(work);
  if(!fields){
    fields={name:String(work.Name).toLocaleLowerCase(),year:String(work.Year),type:mediaType(work),
      date:airDateKey(work),score:Number(work.Score),aniUpdate:Number(work.AniRssBinding?.subscriptions?.[0]?.lastDownloadTime)||0,
      extras:(work.RenameBinding?.resources||[]).length+Object.keys(work.SPDetails||{}).length};
    filterCache.set(work,fields);
  }
  return fields;
}
function collectionTitle(work,slot){return path.basename(episodePath(work,slot)||'',path.extname(episodePath(work,slot)||''))||work.Name;}
function collectionLabel(work,slot,episodes=cachedValue(catalogueCache,String(work.bgmID))){return require('./js/collection-name.cjs').collectionLabel(slot,episodes,path.basename(episodePath(work,slot)||''));}
function resources(work){return [...(work.RenameBinding?.resources||[]),...Object.values(work.SPDetails||{}).map(s=>({path:s.AbsolutePath||path.resolve(work.URL,s.URL),type:1}))];}
function invalid(work){return work.RenameBinding?.invalidResources||[];}
function coverURL(work){const url=work.DisplayCover||work.Cover||'';if(/^(file:|https?:|\.\/)/.test(url))return url;return path.isAbsolute(url)?pathToFileURL(url).href:'./assets/no_img.gif';}
function setDetailBackdrop(work){
  const backdrop=$('.app-backdrop');
  let poster=backdrop.querySelector('img');
  if(!work){poster?.remove();return;}
  const url=coverURL(work);
  if(url.endsWith('/no_img.gif')){poster?.remove();return;}
  if(!poster){poster=node('img','detail-backdrop-poster');poster.alt='';poster.decoding='async';poster.onerror=()=>poster.remove();backdrop.appendChild(poster);}
  if(poster.getAttribute('src')!==url)poster.src=url;
}
function image(work,cls,eager=false){const el=node('img',cls);el.dataset.source=coverURL(work);el.alt='';el.decoding='async';el.onerror=()=>{el.onerror=null;el.src='./assets/no_img.gif';};if(eager)el.src=el.dataset.source;else imageObserver.observe(el);return el;}
function request(url){if(apiCache.has(url))return apiCache.get(url);const pending=remember(ipc.invoke('bangumi:request',{url,preferCached:true}).then(response=>{if(response.error||response.status!==200)throw Error(response.error||'Bangumi 暂时不可用');return JSON.parse(response.body);}).catch(error=>{if(apiCache.get(url)===pending)apiCache.delete(url);throw error;}));apiCache.set(url,pending);return pending;}
ipc.on('bangumi:updated',(_event,{url,body})=>{try{const value=JSON.parse(body);apiCache.set(url,remember(Promise.resolve(value)));const parsed=new URL(url);if(parsed.pathname==='/v0/episodes')catalogueCache.delete(parsed.searchParams.get('subject_id'));}catch{}});
function adopt(data){for(const [id,work]of Object.entries(data))if(state.data[id]&&state.data[id]!==work&&JSON.stringify(state.data[id])===JSON.stringify(work))data[id]=state.data[id];state.data=data;const all=works(),issueCount=all.reduce((n,w)=>n+invalid(w).length,0),issueButton=$('#library-issues');$('#library-count').textContent=all.length;$('#issue-count').textContent=issueCount;issueButton.hidden=!issueCount;issueButton.setAttribute('aria-label',issueCount+' 个文件问题');issueButton.dataset.tooltip=issueCount+' 个文件问题';$('#year').replaceChildren(new Option('全部年份',''));[...new Set(all.map(w=>String(w.Year)).filter(y=>/^\d{4}$/.test(y)&&y!=='0000'))].sort().reverse().forEach(y=>$('#year').add(new Option(y+' 年',y)));$('#year').value=state.year;if(state.year&&$('#year').value!==state.year){state.year='';localStorage.removeItem('library-year');}$('#media-type').replaceChildren(new Option('全部类型',''));for(const type of ['TV','剧场版','OVA','OAD','WEB','其他'])if(all.some(w=>mediaType(w)===type))$('#media-type').add(new Option(type,type));$('#media-type').value=state.type;if(state.type&&$('#media-type').value!==state.type){state.type='';localStorage.removeItem('library-type');}}
async function read(keys){
  if(!keys){adopt(await ipc.invoke('library:read'));return;}
  const changed=await ipc.invoke('library:read',keys);
  const next={...state.data};
  for(const key of keys)if(Object.hasOwn(changed,key))next[key]=changed[key];else delete next[key];
  adopt(next);
}
async function edit(work,changes){if(state.busy)return false;state.busy=true;try{const updated=await ipc.invoke('library:edit',{id:work.id,changes});state.data[work.id]=updated;return true;}catch(error){notice(changes.DefaultSubtitleGroup&&error.message.includes('不支持的修改')?'默认发布组尚未保存：后台仍在运行旧版本，请完全退出应用后重新打开，再设置一次。刷新页面不会更新后台。':'保存失败：'+error.message);return false;}finally{state.busy=false;}}
async function openFile(file){try{const stat=await fs.promises.stat(file);if(stat.isFile()&&!stat.size)throw Error('这是空文件，无法打开');if(stat.isDirectory()){await ipc.invoke('library:explorer',{id:activeWork()?.id,path:file});return;}const error=await shell.openPath(file);if(error)throw Error(error);}catch(error){notice('无法打开：'+error.message);}}
async function playEpisode(work,file){try{await ipc.invoke('library:play',{id:work.id,path:file});}catch(error){notice('无法播放：'+error.message);}}
const cadensviewUI=require('./js/cadensview-ui.cjs').create({ipc,node,button,notice,shell});
async function reveal(file){try{await ipc.invoke('library:explorer',{id:activeWork()?.id,path:file,reveal:true});}catch(error){notice(error.message);}}
function setHeader(title,subtitle,eyebrow='COLLECTION'){$('#page-title').textContent=title;$('#page-title').dataset.tooltip=subtitle;$('#page-subtitle').textContent=subtitle;}
async function activate(view){if(state.view==='settings'&&view!=='settings'&&settingsSession.hasDirty()){const choice=await appDialogs.choose({title:'保存对偏好设置的修改？',detail:'你有尚未保存的修改。',alert:false,buttons:[{label:'取消',value:'cancel',kind:'quiet',cancel:true,autofocus:true},{label:'不保存',value:'discard',kind:'quiet'},{label:'保存',value:'save',kind:'primary'}]});if(choice==='cancel')return false;if(choice==='save'){if(!await settingsSession.save())return false;}else if(choice==='discard')await settingsSession.discard();else return false;}if(view!=='settings')settingsSession.end();if(state.view==='discovery')discoveryUI.leave();if(state.view==='organizer'&&view!=='organizer')organizerUI.suspend();state.view=view;state.id=null;state.selected=null;state.token++;$('#notice').hidden=true;for(const item of document.querySelectorAll('[data-nav]')){item.classList.toggle('active',item.dataset.nav===view);if(item.dataset.nav===view)item.setAttribute('aria-current','page');else item.removeAttribute('aria-current');}$('#toolbar').hidden=view!=='library';$('#scan-subtitles').hidden=view!=='library';$('#filters').hidden=view!=='library';$('#content').scrollTop=0;render();return true;}
const organizerUI=require('./js/organizer-desktop.cjs').create({ipc,node,button,notice,setHeader,container:()=>$('#content'),isActive:()=>state.view==='organizer'});
const downloadUI=require('./js/qbit-ui.cjs').downloads({ipc,node,button,notice,setHeader,container:()=>$('#content'),
  openSettings:()=>activate('settings'),openTask:async id=>{if(!await activate('organizer'))return;return organizerUI.openTask(id);}});
const resourceUI=require('./js/resource-search-ui.cjs').create({ipc,node,button,shell,notice,setHeader,container:()=>$('#content'),
  downloadSettings:downloadUI.settings,openSettings:()=>activate('settings')});
const discoveryUI=require('./js/discovery-ui.cjs').create({ipc,node,button,openDetail,openExternal:url=>shell.openExternal(url),setHeader,container:()=>$('#content'),works,catalogue:episodeCatalogue,
  restart:()=>ipc.send('app:relaunch'),
  find:(row,names)=>findResources({Name:row.cn||row.name},names)});
async function findResources(work,discoveryInfo){
  const token=state.token;
  let info=discoveryInfo||{};
  if(work.bgmID)try{info=await request('https://api.bgm.tv/v0/subjects/'+work.bgmID);}catch{}
  if(token!==state.token||(!discoveryInfo&&state.id!==work.id))return;
  const original=info.name || (!info.name_cn ? work.Name : '');
  const cn=info.name_cn || (!info.name && !/[ぁ-ヿ]/u.test(work.Name) && /[一-龯]/u.test(work.Name) ? work.Name : '');
  const fields=Array.isArray(info.infobox)?info.infobox:[];
  const romanField=fields.find(item=>/^(罗马音|羅馬音|罗马字|羅馬字|ローマ字|romaji)$/i.test(item.key));
  let roman=typeof romanField?.value==='string' ? romanField.value : romanField?.value?.[0]?.v || '';
  const japanese=/[ぁ-ヿ]/u.test(original) || fields.some(item=>/国家|地区|製作国|制片国/.test(item.key) && /日本|Japan/i.test(JSON.stringify(item.value)));
  if(!roman && japanese && /[ぁ-ヿ一-龯]/u.test(original)){
    try{roman=await ipc.invoke('resources:romaji',original);}catch{}
  }
  if(token!==state.token||(!discoveryInfo&&state.id!==work.id))return;
  const values=[['原名',original],['中文名',cn],['罗马音',roman]].filter((entry,i,all)=>entry[1]&&all.findIndex(e=>e[1]===entry[1])===i);
  resourceUI.preset(values);activate('resources');
  if(discoveryInfo)$('#content .resource-search').prepend(button('返回发现',()=>activate('discovery'),'button quiet small'));
}
function openWorkRecords(work){
  organizerUI.findWork(work);activate('organizer');
  organizerUI.refresh().catch(error=>notice('读取整理记录失败：'+error.message));
}
async function openMediaCleanup(work){
  if(state.busy||document.querySelector('dialog.media-cleanup-dialog'))return;
  const dialog=node('dialog','settings-card organizer-delete-dialog media-cleanup-dialog'),title=node('h3','','清理本地媒体？');title.id='media-cleanup-title';dialog.setAttribute('aria-labelledby',title.id);
  const name=node('p','organizer-delete-name',work.Name),option=node('label','organizer-inline-check'),includeSources=node('input');includeSources.type='checkbox';option.append(includeSources,node('span','','同时回收已登记的原文件'));
  const content=node('div','organizer-delete-content'),actions=node('div','organizer-actions'),cancel=button('取消',()=>dialog.close(),'button quiet'),confirm=button('移入回收站',execute,'button danger');cancel.autofocus=true;confirm.disabled=true;actions.append(cancel,confirm);dialog.append(title,name,option,content,actions);
  let plan=null,executing=false,revision=0;
  dialog.oncancel=event=>{if(executing)event.preventDefault();};dialog.onclose=()=>dialog.remove();includeSources.onchange=refresh;document.body.appendChild(dialog);dialog.showModal();await refresh();
  async function refresh(){
    if(executing)return;const current=++revision;plan=null;confirm.disabled=true;includeSources.disabled=true;content.setAttribute('aria-busy','true');content.replaceChildren(node('p','inline-note','正在核对文件清单…'));
    try{
      const result=await ipc.invoke('library:media-cleanup-preview',{id:work.id,includeSources:includeSources.checked});if(current!==revision||!dialog.open)return;plan=result;content.replaceChildren();
      content.append(node('p','inline-note',result.trashCount?'将把 '+result.trashCount+' 个文件移入系统回收站。':'没有可清理的本地文件。'),node('p','inline-note','作品条目、章节与观看进度、截图、整理记录都会保留。'));
      if(includeSources.checked)content.appendChild(node('p','inline-note','已登记的原文件也会回收；任务记录只保留路径历史，可能不再有可用副本。'));
      const files=result.rows.filter(row=>row.action==='trash');if(files.length){const list=node('ul','organizer-delete-files');list.setAttribute('aria-label','将移入回收站的文件');for(const row of files){const kind={output:'媒体成品',subtitle:'外挂字幕',source:'原文件',source_output:'原文件 / 成品'}[row.kind]||'文件',item=node('li');item.append(node('span','organizer-delete-kind',kind),node('span','',row.path));list.appendChild(item);}content.appendChild(list);}
      const kept=result.rows.filter(row=>row.action==='keep');if(kept.length){const details=node('details','organizer-delete-kept'),summary=node('summary','',kept.length+' 个文件不处理');details.appendChild(summary);for(const row of kept)details.appendChild(node('p','inline-note',row.path+' · '+row.reason));content.appendChild(details);}
      confirm.disabled=!result.trashCount;
    }catch(error){if(current===revision&&dialog.open)content.replaceChildren(node('p','organizer-error',error.message));}
    finally{if(current===revision){includeSources.disabled=false;content.removeAttribute('aria-busy');}}
  }
  async function execute(){
    if(!plan||executing)return;executing=true;state.busy=true;confirm.disabled=true;cancel.disabled=true;includeSources.disabled=true;confirm.textContent='正在清理…';
    try{const result=await ipc.invoke('library:media-cleanup',{id:work.id,includeSources:includeSources.checked,token:plan.token});adopt(result.data);dialog.close();notice(result.message);if(state.id===work.id)renderDetail();}
    catch(error){content.prepend(node('p','organizer-error',error.message));confirm.textContent='移入回收站';cancel.disabled=false;executing=false;state.busy=false;await refresh();return;}
    executing=false;state.busy=false;
  }
}
const subtitlePanel=require('./js/subtitle-panel.cjs').create({ipc,node,button,notice,refresh:read});
const screenshotLibraryPage=require('./js/screenshot-library-page.cjs').create({ipc,node,button,notice,setHeader,container:()=>$('#content'),works,fetchSubject:id=>request('https://api.bgm.tv/v0/subjects/'+encodeURIComponent(id))});
function scrollContentTo(element){if(element){const viewport=$('#content');viewport.scrollTop+=element.getBoundingClientRect().top-viewport.getBoundingClientRect().top;}}
const subtitleSearch=require('./js/subtitle-search-page.cjs').create({ipc,node,button,notice,setHeader,container:()=>$('#content'),works,
  openSettings:()=>{activate('settings');scrollContentTo($('#subtitle-api-settings'));},
  openWork:work=>openDetail(work.id),
  match:(work,files)=>{subtitlePanel.prepare(work,files);openDetail(work.id);switchDetailTab('subtitles');}});
function findSubtitles(work){subtitleSearch.preset(work);activate('subtitle-search');}
function render(){if(state.view!=='organizer')organizerUI.suspend();if(state.view!=='detail')setDetailBackdrop(null);if(state.view!=='library')disposeLibrary();document.body.dataset.view=state.view;$('#refresh').hidden=['resources','downloads','discovery','subtitle-search','screenshots','settings'].includes(state.view);if(state.view==='discovery')discoveryUI.render();else if(state.view==='resources')resourceUI.render();else if(state.view==='subtitle-search')subtitleSearch.render();else if(state.view==='screenshots')screenshotLibraryPage.render();else if(state.view==='downloads')downloadUI.render();else if(state.view==='organizer')organizerUI.render();else if(state.view==='detail')renderDetail();else if(state.view==='issues')renderIssues();else if(state.view==='settings')renderSettings();else renderLibrary();}
function renderLibrary({preserveScroll=false}={}){
  const viewport=$('#content'),scroll=preserveScroll?viewport.scrollTop:0;
  const all=works();setHeader('媒体库',all.length+' 部本地番剧，章节、特典与观看进度集中管理。');
  const {year,type,availability,filter,sort,sortDirection}=state,query=state.query.toLocaleLowerCase();
  const list=all.filter(work=>{
    const fields=libraryFields(work);
    if(query&&!fields.name.includes(query)||year&&fields.year!==year||type&&fields.type!==type)return false;
    if(availability&&(hasMissingRegular(work)!==(availability==='missing')))return false;
    if(filter==='all')return true;
    if(filter==='tracking')return work.TrackingStatus==='active';
    if(filter==='extras')return fields.extras>0;
    const {watched,total}=progress(work);
    if(filter==='unwatched')return watched===0;
    if(filter==='watching')return watched>0&&watched<total;
    return total>0&&watched===total;
  });
  const direction=sortDirection==='asc'?1:-1;
  list.sort((a,b)=>{
    let compared;
    if(sort==='date')compared=libraryFields(a).date-libraryFields(b).date;
    else if(sort==='score')compared=libraryFields(a).score-libraryFields(b).score;
    else if(sort==='ani-update'){
      const left=libraryFields(a).aniUpdate,right=libraryFields(b).aniUpdate;
      if(!left||!right)return left? -1:right?1:compareNames(a.Name||'',b.Name||'');
      compared=left-right;
    }
    else compared=compareNames(a.Name||'',b.Name||'');
    return compared*direction||compareNames(a.Name||'',b.Name||'');
  });
  const filters=$('#filters');if(!filters.childElementCount)for(const [id,label]of [['all','全部'],['tracking','追番中'],['unwatched','未看'],['watching','在看'],['watched','已看'],['extras','有特典']]){const chip=button(label,()=>{state.filter=id;localStorage.setItem('library-filter',id);renderLibrary();},'filter-chip');chip.dataset.filter=id;filters.appendChild(chip);}if(!filters.querySelector('.filter-total'))filters.appendChild(node('span','filter-total'));filters.querySelector('.filter-total').textContent=list.length+' 部作品';for(const chip of filters.querySelectorAll('.filter-chip')){const active=chip.dataset.filter===state.filter;chip.classList.toggle('active',active);chip.setAttribute('aria-pressed',String(active));}
  let grid=viewport.querySelector('.virtual-poster-grid');
  if(!grid){disposeLibrary();grid=node('div','library-grid virtual-poster-grid');viewport.replaceChildren(grid);}
  viewport.scrollTop=scroll;
  if(!list.length){virtualGrid?.setItems([]);for(const img of grid.querySelectorAll('img'))imageObserver.unobserve(img);grid.style.height='';grid.replaceChildren();empty(grid,'没有找到作品','试试其他关键词或筛选条件。');return;}
  if(!virtualGrid)grid.querySelector('.empty-state')?.remove();
  if(virtualGrid)virtualGrid.setItems(list);
  else virtualGrid=require('./js/virtual-poster-grid.cjs').mount({root:grid,viewport,items:list,renderItem:posterCard,window,ResizeObserver,
    onCommit:()=>grid.querySelector('.empty-state')?.remove(),
    releaseItem:row=>{for(const img of row.querySelectorAll('img')){imageObserver.unobserve(img);img.removeAttribute('src');}}
  });
  viewport.scrollTop=scroll;
}
function posterCard(work){
  const p=progress(work),card=node('article','work-card');
  const missingRegular=hasMissingRegular(work);if(missingRegular)card.classList.add('is-missing-regular');
  const link=button('',()=>openDetail(work.id),'poster-link');link.setAttribute('aria-label','查看 '+work.Name+(missingRegular?'（缺集）':''));
  // Virtual rows already bound the loaded area; a second lazy-load pass flashes on filtering.
  const poster=node('div','poster');poster.appendChild(image(work,undefined,true));
  if(missingRegular){const status=node('span','poster-availability','缺集');status.title='当前没有可用的已登记正片。可能只有特别篇或特典，也可能正片尚未绑定或文件不可用。';poster.appendChild(status);}
  if(work.TrackingStatus==='active'){const tracking=node('span','poster-tracking','追番中');tracking.title='该作品当前跟随 ANI-RSS 订阅';poster.appendChild(tracking);}
  if(Number(work.Score)>0||Number(work.Rank)>0){const rating=node('span','score-badge',Number(work.Score)>0?'★ '+work.Score:'');rating.title='评分 '+work.Score+' · Bangumi 排名 #'+work.Rank;if(Number(work.Rank)>0){const rank=node('span','poster-rank','#'+work.Rank);rank.title='Bangumi 排名 '+work.Rank;rating.appendChild(rank);}poster.appendChild(rating);}
  const bar=node('div','poster-progress'),fill=node('span');fill.style.width=p.percent+'%';bar.appendChild(fill);poster.appendChild(bar);link.appendChild(poster);
  const frame=node('div','poster-frame');frame.appendChild(link);
  const complete=p.total>0&&p.watched===p.total;
  const watched=button(complete?'✓ 已看过':'✓ 看过',async()=>{
    if(state.busy)return;
    watched.disabled=true;
    const scroll=$('#content').scrollTop;
    const changes=Object.fromEntries(slots(work).map(([key])=>['EPDetails.'+key+'.Condition',complete?'Unwatched':'Watched']));
    if(await edit(work,changes)){
      if(state.view==='library'){renderLibrary({preserveScroll:true});}
    }else if(watched.isConnected)watched.disabled=false;
  },'poster-watched'+(complete?' complete':''));
  watched.disabled=!p.total;
  watched.setAttribute('aria-label',(complete?'将全部正片标为未看：':'将全部正片标为看过：')+work.Name);
  watched.setAttribute('aria-pressed',String(complete));
  watched.title=!p.total?'暂无正片章节':complete?'点击将全部正片标为未看':'将全部正片标为看过';
  frame.appendChild(watched);card.appendChild(frame);
  const title=node('div','work-title',work.Name);title.title=work.Name;card.appendChild(title);
  const meta=node('div','work-meta');meta.append(node('span','',work.Year==='0000'?'年份未知':work.Year),node('span','','· '+(work.Type||'动画')),node('span','progress-label',p.watched+' / '+p.total+' 集'));card.appendChild(meta);const sub=node('div','subtitle-card-status',summaryLabel(work.SubtitleSummary));sub.dataset.subtitle=work.SubtitleSummary?.status||'unknown';sub.dataset.tooltip=sub.textContent+'；正片任一版本有字幕即计入，画面内嵌需手动确认';sub.setAttribute('aria-label',sub.textContent);sub.replaceChildren(chromeUI.icon(document,'subtitles'));card.appendChild(sub);return card;
}

function empty(container,title,description){const el=node('div','empty-state');el.append(node('strong','',title),node('div','',description));container.appendChild(el);}
function returnFromDetail(){if(state.detailOrigin==='discovery'){activate('discovery');return;}activate('library');$('#content').scrollTop=state.libraryScroll||0;}
function openDetail(id){
  if(state.view!=='detail')state.detailOrigin=state.view==='discovery'?'discovery':'library';
  if(state.view==='discovery')discoveryUI.leave();
  const back=$('#library-back'),label=state.detailOrigin==='discovery'?'返回发现':'返回媒体库';
  chromeUI.decorateButton(back,label);back.dataset.tooltip=label;
  $('#refresh').hidden=false;
  if(state.view==='library')state.libraryScroll=$('#content').scrollTop;state.id=id;state.view='detail';state.tab='chapters';state.selected=null;state.specialEpisodeId=null;state.token++;$('#toolbar').hidden=true;$('#scan-subtitles').hidden=true;$('#filters').hidden=true;$('#notice').hidden=true;$('#content').scrollTop=0;renderDetail();}
function activeWork(){return state.data[state.id]?{id:state.id,...state.data[state.id]}:null;}
function createDetailTab(id,label,count){const tab=button(label,()=>switchDetailTab(id),'detail-tab'+(state.tab===id?' active':''));tab.dataset.detailTab=id;tab.appendChild(node('span','',count));return tab;}
function renderDetail({updatePanel=true}={}){
  const existing=$('.detail-hero');
  if(existing?.dataset.workId===state.id){updateDetailHeader();if(updatePanel)switchDetailTab(state.tab,{resetSelection:false});return;}
  disposeLibrary();
  document.body.dataset.view='detail';
  const work=activeWork();if(!work){activate('library');return;}
  setDetailBackdrop(work);
  const p=progress(work);setHeader('番剧详情','管理本地章节与文件','LIBRARY / DETAILS');const content=$('#content');const scroll=content.scrollTop;content.replaceChildren();
  const hero=node('section','detail-hero');hero.dataset.workId=state.id;hero.appendChild(image(work,'detail-cover'));const info=node('div','detail-info');info.appendChild(node('h2','',work.Name));const alias=node('div','alias','');alias.id='detail-alias';info.appendChild(alias);const meta=node('div','detail-meta');meta.append(node('span','',work.Type||'动画'),node('span','',airDateLabel(work)),node('span','',p.total+' 个正片章节'),node('span','',resources(work).length+' 个特典文件'));if(work.AniRssBinding)meta.appendChild(node('span',work.TrackingStatus==='active'?'tracking-status active':'tracking-status',work.TrackingStatus==='active'?'追番中':'追番结束'));if(Number(work.Score)>0)meta.appendChild(node('span','rating','★ '+work.Score));if(Number(work.Rank)>0)meta.appendChild(node('span','bangumi-rank','Rank #'+work.Rank));info.appendChild(meta);const staff=node('div','detail-staff');staff.hidden=true;info.appendChild(staff);
  const actions=node('div','detail-actions'),folder=button('打开文件夹',()=>openFile(work.URL),'button primary small');folder.disabled=!work.URL;if(!work.URL)folder.title='尚未登记本地文件夹';actions.append(button('找资源',()=>findResources(work)),button('找字幕',()=>findSubtitles(work)),button('整理记录',()=>openWorkRecords(work)),folder,workOriginalFolderButton(work),button('Bangumi ↗',()=>shell.openExternal('https://bgm.tv/subject/'+work.bgmID)),button('编辑信息',()=>renderEdit(activeWork())),button('导入字幕',()=>switchDetailTab('subtitles')),button('清理本地媒体',()=>openMediaCleanup(work),'button quiet small'));if(work.AniRssBinding){const canResume=work.TrackingStatus==='ended'&&work.AniRssBinding.active&&!work.AniRssPromoted,tracking=button(work.TrackingStatus==='active'?'结束追番并转正':'恢复追番',async()=>{if(await edit(work,{TrackingStatus:work.TrackingStatus==='active'?'ended':'active'}))renderDetail();},'button quiet small');tracking.disabled=work.TrackingStatus==='ended'&&!canResume;tracking.title=tracking.disabled?(work.AniRssPromoted?'已转为正式整理记录，不能恢复 ANI-RSS 追番':'ANI-RSS 中没有启用的订阅'):'';actions.appendChild(tracking);}info.appendChild(actions);const line=node('div','detail-progress'),bar=document.createElement('progress');bar.max=Math.max(p.total,1);bar.value=p.watched;line.append(bar,node('span','',p.watched+' / '+p.total+' 集已看 · '+p.percent+'%'));info.appendChild(line);hero.appendChild(info);content.appendChild(hero);
  const relations=node('div','relation-strip');relations.hidden=true;content.appendChild(relations);
  const tabs=node('div','detail-tabs'),tabEntries=[['chapters','章节',p.total],['specials','特别章节','…'],['extras','特典文件',resources(work).length]];if(invalid(work).length)tabEntries.push(['invalid','文件问题',invalid(work).length]);tabEntries.push(['subtitles','字幕',work.SubtitleSummary?.covered||0],['screenshots','截图','…']);for(const entry of tabEntries)tabs.appendChild(createDetailTab(...entry));content.appendChild(tabs);
  const panel=node('div','detail-panel');content.appendChild(panel);
  renderDetailPanel(panel,work);
  const notes=node('p','inline-note detail-notes',work.LocalNotes?'备注：'+work.LocalNotes:'');notes.hidden=!work.LocalNotes;content.appendChild(notes);content.scrollTop=scroll;
  const token=state.token;
  if(work.bgmID){consume(episodeCatalogue(work.bgmID),rows=>{if(token!==state.token||!tabs.isConnected)return;const count=specialChapters(work,rows).reduce((n,g)=>n+g.rows.length,0);tabs.querySelector('[data-detail-tab="specials"] span').textContent=count;}).catch(()=>{if(tabs.isConnected)tabs.querySelector('[data-detail-tab="specials"] span').textContent='?';});consume(request('https://api.bgm.tv/v0/subjects/'+work.bgmID),data=>{if(token!==state.token||!alias.isConnected)return;alias.textContent=data.name===work.Name?'':data.name||'';loadSubjectStaff(staff,data);}).catch(()=>{});
    consume(request('https://api.bgm.tv/v0/subjects/'+work.bgmID+'/subjects'),rows=>{if(token!==state.token||!relations.isConnected||!Array.isArray(rows))return;const localWorks=new Map(works().map(w=>[String(w.bgmID),w]));for(const relation of rows){if(relation.type!==2)continue;const local=localWorks.get(String(relation.id));const item=button((relation.relation||'关联')+' · '+(relation.name_cn||relation.name),()=>local?openDetail(local.id):shell.openExternal('https://bgm.tv/subject/'+relation.id),'relation'+(local?' local':''));if(local)item.appendChild(node('span','local-tag','本地'));relations.appendChild(item);}relations.hidden=!relations.childElementCount;}).catch(()=>{});
  }
  screenshotPanel.summary(work.id).then(value=>{if(token===state.token&&tabs.isConnected)tabs.querySelector('[data-detail-tab="screenshots"] span').textContent=value.total;}).catch(()=>{if(tabs.isConnected)tabs.querySelector('[data-detail-tab="screenshots"] span').textContent='?';});
}
function renderSubjectStaff(host,subject,persons=[]){
  if(!host)return;const staff=subjectStaff(subject,persons),signature=JSON.stringify(staff);if(host.dataset.staffContent===signature)return;host.dataset.staffContent=signature;host.replaceChildren();host.hidden=!staff.length;
  for(const {label,parts}of staff){const item=node('span','detail-staff-item');item.appendChild(node('span','detail-staff-label',label+'：'));
    for(const part of parts){if(!part.id){item.appendChild(node('span','',part.text));continue;}
      const link=node('a','detail-staff-link',part.text);link.href='https://bgm.tv/person/'+part.id;link.title='在 Bangumi 查看 '+part.text;
      link.onclick=event=>{event.preventDefault();shell.openExternal(link.href);};item.appendChild(link);
    }host.appendChild(item);
  }
}
function loadSubjectStaff(host,subject){
  renderSubjectStaff(host,subject,cachedValue(apiCache,'https://api.bgm.tv/v0/subjects/'+subject?.id+'/persons')||staffPeopleCache.get(subject)||[]);if(!host)return;host.dataset.staffSubject=String(subject?.id||'');if(!/^[1-9]\d*$/.test(String(subject?.id)))return;
  const id=String(subject.id);host.dataset.staffSubject=id;
  consume(request('https://api.bgm.tv/v0/subjects/'+encodeURIComponent(id)+'/persons'),persons=>{
    staffPeopleCache.set(subject,persons);
    if(host.isConnected&&host.dataset.staffSubject===id)renderSubjectStaff(host,subject,persons);
  }).catch(()=>{});
}
function renderDetailPanel(panel,work){
  if(state.tab==='specials')renderSpecialChapters(panel,work);else if(state.tab==='subtitles')subtitlePanel.mount(work,panel);else if(state.tab==='screenshots')screenshotPanel.mount(work,panel);else if(state.tab==='chapters')renderChapters(panel,work);else if(state.tab==='extras')renderResources(panel,work);else renderInvalid(panel,work);
}
function updateDetailHeader(){
  const work=activeWork();if(!work)return;
  const hero=$('.detail-hero'),p=progress(work);hero.querySelector('h2').textContent=work.Name;
  const bar=hero.querySelector('progress');bar.max=Math.max(p.total,1);bar.value=p.watched;
  hero.querySelector('.detail-progress span').textContent=p.watched+' / '+p.total+' 集已看 · '+p.percent+'%';
  const meta=hero.querySelector('.detail-meta');meta.children[0].textContent=work.Type||'动画';meta.children[1].textContent=airDateLabel(work);meta.children[3].textContent=resources(work).length+' 个特典文件';
  for(const [cls,text]of [['rating',Number(work.Score)>0?'★ '+work.Score:''],['bangumi-rank',Number(work.Rank)>0?'Rank #'+work.Rank:'']]){let el=meta.querySelector('.'+cls);if(!el&&text){el=node('span',cls);meta.appendChild(el);}if(el){el.textContent=text;el.hidden=!text;}}
  const cover=hero.querySelector('.detail-cover'),url=coverURL(work);if(cover.dataset.source!==url){cover.dataset.source=url;cover.src=url;}setDetailBackdrop(work);
  const tabs=$('.detail-tabs'),issueCount=invalid(work).length;let issueTab=tabs.querySelector('[data-detail-tab="invalid"]');if(issueCount&&!issueTab){issueTab=createDetailTab('invalid','文件问题',issueCount);tabs.insertBefore(issueTab,tabs.querySelector('[data-detail-tab="subtitles"]'));}else if(!issueCount&&issueTab){issueTab.remove();if(state.tab==='invalid')state.tab='chapters';}
  for(const [id,count]of [['chapters',p.total],['extras',resources(work).length],['invalid',issueCount],['subtitles',work.SubtitleSummary?.covered||0]]){const badge=$('[data-detail-tab="'+id+'"] span');if(badge)badge.textContent=count;}
  screenshotPanel.summary(work.id).then(value=>{const badge=$('[data-detail-tab="screenshots"] span');if(badge&&state.id===work.id)badge.textContent=value.total;}).catch(()=>{});
  if(work.bgmID){const id=state.id,token=state.token;consume(episodeCatalogue(work.bgmID),rows=>{if(state.id!==id||token!==state.token||!hero.isConnected)return;meta.children[2].textContent='本地 '+regularChapters(work,rows).rows.filter(row=>row.state==='mapped').length+' / '+regularChapters(work,rows).rows.length+' 个正片章节';$('[data-detail-tab="specials"] span').textContent=specialChapters(work,rows).reduce((n,g)=>n+g.rows.length,0);}).catch(()=>{});consume(request('https://api.bgm.tv/v0/subjects/'+work.bgmID),info=>{if(state.id===id&&token===state.token&&hero.isConnected){hero.querySelector('.alias').textContent=info.name===work.Name?'':info.name||'';loadSubjectStaff(hero.querySelector('.detail-staff'),info);}}).catch(()=>{});}
  const notes=$('.detail-notes');if(notes){notes.textContent=work.LocalNotes?'备注：'+work.LocalNotes:'';notes.hidden=!work.LocalNotes;}
}
function switchDetailTab(id,{resetSelection=true}={}){
  const work=activeWork(),previous=$('.detail-panel');
  if(!work||!previous)return;
  const content=$('#content'),scroll=content.scrollTop;
  state.tab=id;
  for(const tab of document.querySelectorAll('[data-detail-tab]')){
    const active=tab.dataset.detailTab===id;
    tab.classList.toggle('active',active);tab.setAttribute('aria-pressed',String(active));
  }
  for(const img of previous.querySelectorAll('img'))imageObserver.unobserve(img);
  for(const line of previous.querySelectorAll('.chapter-duration'))durationObserver.unobserve(line);
  // Detach the old host so pending requests cannot update the newly selected tab.
  const replace=()=>{const panel=node('div','detail-panel');previous.replaceWith(panel);renderDetailPanel(panel,work);};
  if(resetSelection)replace();else require('./js/ui-regions.cjs').preserveInteraction(content,replace);
  content.scrollTop=scroll;
}
const VIDEO_VERSION_MISSING='当前视频版本未收录此章节';
function renderChapters(panel,work){
  if(!state.selected||(!String(state.selected).startsWith('catalog:')&&!work.EPDetails?.[state.selected]))state.selected=defaultChapter(work);
  const heading=node('div','section-heading'),mark=button('全部标为看过',async()=>{const changes=Object.fromEntries(slots(work).map(([key])=>['EPDetails.'+key+'.Condition','Watched']));if(await edit(work,changes))renderDetail();},'button quiet small');
  mark.disabled=!slots(work).length;mark.title='将已登记的本地正片标为看过';heading.append(node('h3','','正片章节'),mark);panel.appendChild(heading);
  const videoVersions=work.MediaCatalog?.videoVersions||[];
  const canSwitchVideoVersion=require('./js/media-catalog.cjs').hasVideoChoice(work.MediaCatalog);
  if(videoVersions.length>1){
    const choices=node('div','chapter-video-choices');choices.setAttribute('role','group');choices.setAttribute('aria-label','使用的视频版本');choices.append(node('span','chapter-video-label','视频版本'));
    if(!canSwitchVideoVersion)choices.title='各版本分段覆盖，没有可切换的同集版本';
    let savedVersion=work.MediaCatalog.preferredVideoVersionId,revision=0,saveQueue=Promise.resolve();
    const updateVersion=id=>{
      work.MediaCatalog.preferredVideoVersionId=id;
      for(const b of choices.querySelectorAll('button'))b.setAttribute('aria-pressed',String(b.dataset.videoVersion===id));
      for(const tile of panel.querySelectorAll('[data-chapter-key]')){
        const key=tile.dataset.chapterKey,slot=work.EPDetails?.[key];if(!slot)continue;
        updateChapterStatus(tile,slot.Condition==='Watched'?'✓':'',episodePath(work,slot)?'':VIDEO_VERSION_MISSING);
        const actions=tile.querySelector('.chapter-actions');if(actions)actions.replaceWith(chapterActions(work,key,'chapter-actions'));
      }
      if(work.EPDetails?.[state.selected])renderSelection(panel,work,state.selected);
      else panel.querySelector('.chapter.selected .chapter-main')?.click();
    };
    for(const version of videoVersions){
      const choice=button(version.label,()=>{
        if(work.MediaCatalog.preferredVideoVersionId===version.id)return;
        const current=++revision;updateVersion(version.id);
        saveQueue=saveQueue.then(async()=>{try{
          const data=await ipc.invoke('media:catalog-edit',{id:work.id,changes:{preferredVideoVersionId:version.id}});savedVersion=version.id;
          if(current===revision)adopt(data);
        }catch(error){if(current===revision&&panel.isConnected)updateVersion(savedVersion);notice('视频版本保存失败：'+error.message);}});
      },'button quiet small chapter-video-choice');
      choice.dataset.videoVersion=version.id;choice.setAttribute('aria-pressed',String(version.id===work.MediaCatalog.preferredVideoVersionId));choice.disabled=!canSwitchVideoVersion;choice.title=canSwitchVideoVersion?'使用 '+version.label:'各版本分段覆盖，没有可切换的同集版本';choices.append(choice);
    }panel.append(choices);
  }
  const note=node('p','inline-note',work.bgmID?'正在核对 Bangumi 正片目录…':'尚未绑定 Bangumi 条目，无法核对缺集。');panel.appendChild(note);
  const detail=node('div','chapter-detail-slot');panel.appendChild(detail);
  detail.appendChild(episodeFilePanel({heading:'章节详情',title:'',actions:node('div'),files:[],emptyMessage:'暂无可用的本地正片，选择章节可查看详情。',work}));
  const grid=node('div','chapter-grid');panel.appendChild(grid);
  function localCard(key,slot,title,episode,resolveDuration=false){
    const watched=slot.Condition==='Watched',file=episodePath(work,slot);
    const tile=chapterCard({label:slot.Collection?collectionLabel(work,slot):'EP '+(slot.EpisodeNumber||slot.LocalIndex),title:title||episodeNames.get(String(slot.EpisodeID))||(slot.Versions?.length||1)+' 个本地文件 · '+(watched?'已看':'未看'),
      status:watched?'✓':'',missingReason:work.MediaCatalog&&!file?VIDEO_VERSION_MISSING:'',watched,selected:state.selected===key,
      durationEpisode:episode,durationFile:resolveDuration||!work.bgmID?file:null,airdate:episode?.airdate,work,
      onSelect:()=>{selectChapter(panel,key);renderSelection(panel,work,key);},
      actions:chapterActions(work,key,'chapter-actions')});tile.dataset.chapterKey=key;return tile;
  }
  const warmCatalogue=cachedValue(catalogueCache,String(work.bgmID));
  if(!warmCatalogue)for(const [key,slot]of slots(work).filter(([,s])=>!s.Collection))grid.appendChild(localCard(key,slot));
  renderCollections(panel,work);
  const initialEmpty=!slots(work).length?node('p','inline-note',work.BDMV==='BDMV'?'此作品为原盘，请通过“打开文件夹”管理。':'暂无本地正片章节。'):null;
  if(initialEmpty)panel.appendChild(initialEmpty);
  if(state.selected&&work.EPDetails?.[state.selected])renderSelection(panel,work,state.selected);
  const token=state.token;
  if(work.bgmID)consume(episodeCatalogue(work.bgmID),episodes=>{
    if(token!==state.token||!grid.isConnected)return;
    const report=regularChapters(work,episodes),scroll=$('#content').scrollTop;for(const line of grid.querySelectorAll('.chapter-duration'))durationObserver.unobserve(line);grid.replaceChildren();initialEmpty?.remove();
    note.hidden=true;
    const tab=document.querySelector('[data-detail-tab="chapters"] span');if(tab)tab.textContent=report.rows.length;
    const meta=document.querySelector('.detail-meta');if(meta?.children[2])meta.children[2].textContent='本地 '+report.rows.filter(row=>row.state==='mapped').length+' / '+report.rows.length+' 个正片章节';
    for(const episode of report.rows){
      const key=episode.slotKeys[0],title=episode.name_cn||episode.name||'未命名章节';episodeNames.set(String(episode.id),title);
      const selectedTitle=panel.querySelector('.selected-chapter-title');if(selectedTitle?.dataset.episodeId===String(episode.id))selectedTitle.textContent=title;
      if(key&&episode.state==='mapped'){const tile=localCard(key,work.EPDetails[key],title,episode,true);grid.appendChild(tile);continue;}
      const collectionMapping=episode.coveredByCollection&&episode.state==='mapped';
      const collectionSlot=collectionMapping
        ?slots(work).find(([,slot])=>slot.Collection&&(slot.EpisodeIDs||[]).map(String).includes(String(episode.id)))?.[1]
        :null;
      const coverage=collectionMapping?'由合集 '+(collectionSlot?collectionLabel(work,collectionSlot,episodes):'文件')+' 覆盖':'';
      const upcoming=episode.state==='upcoming',status=collectionMapping?'':{unmapped:'未映射',unavailable:'不可用',upcoming:'',mapped:'已映射'}[episode.state];
      const actions=episodeActions({file:episode.usable[0]?.path,link:'https://bgm.tv/ep/'+episode.id,watched:false,onToggle:()=>{},onThrough:()=>{},throughTitle:'绑定本地正片后可更新观看进度'},'chapter-actions');
      actions.children[3].disabled=true;actions.children[4].disabled=true;
      const tile=chapterCard({label:'EP '+(episode.sort??episode.ep),title,status,stateDescription:upcoming?'尚未播出':coverage,stateIcon:upcoming?'clock':'',muted:upcoming,warning:episode.state==='unmapped'||episode.state==='unavailable',
        durationEpisode:episode,durationFile:episode.usable[0]?.path,airdate:episode.airdate,work,selected:state.selected==='catalog:'+episode.id,onSelect:()=>{selectChapter(panel,'catalog:'+episode.id);const box=episodeFilePanel({heading:'EP '+(episode.sort??episode.ep),title,episodeId:episode.id,actions:node('div'),files:episode.files.map(file=>({path:file.path,description:file.availability&&file.availability!=='available'?'已映射，文件状态：'+file.availability:'已映射本地文件'})),emptyMessage:episode.state==='upcoming'?'此章节尚未播出。':'未映射本地文件；请检查是否缺集，或在资源整理中核对章节绑定。',work});updateChapterDetail(panel,box);},actions});
      tile.dataset.chapterKey='catalog:'+episode.id;
      if(state.selected===tile.dataset.chapterKey)tile.querySelector('.chapter-main').click();
      tile.title=[title,coverage||status,episode.airdate].filter(Boolean).join('\n');grid.appendChild(tile);
    }
    if(report.unmatchedSlots.length){panel.appendChild(node('p','inline-note','以下 '+report.unmatchedSlots.length+' 个本地章节未匹配目录，保留原有操作；请核对章节绑定。'));const extra=node('div','chapter-grid');for(const [key,slot]of report.unmatchedSlots)extra.appendChild(localCard(key,slot,'',null,true));panel.appendChild(extra);}
    if(!report.rows.length){note.hidden=false;note.textContent='Bangumi 暂无正片章节目录。';}
    $('#content').scrollTop=scroll;
  }).catch(error=>{if(token!==state.token||!grid.isConnected)return;note.textContent='正片目录加载失败，暂时无法核对缺集：'+error.message;grid.replaceChildren(...slots(work).filter(([,s])=>!s.Collection).map(([key,slot])=>localCard(key,slot,'',null,true)));panel.appendChild(button('重试核对',()=>{panel.replaceChildren();renderChapters(panel,work);},'button quiet'));});
}

function renderCollections(panel,work){
  const entries=slots(work).filter(([,slot])=>slot.Collection);
  if(!entries.length)return;
  const section=node('section','collection-section'),heading=node('div','section-heading');heading.append(node('h3','','合集'),node('small','',entries.length+' 个合集'));section.appendChild(heading);
  const grid=node('div','chapter-grid');
  for(const [key,slot]of entries){const title=collectionTitle(work,slot),watched=slot.Condition==='Watched',file=episodePath(work,slot);
    const tile=chapterCard({label:collectionLabel(work,slot),title,watched,status:watched?'✓':'',missingReason:work.MediaCatalog&&!file?VIDEO_VERSION_MISSING:'',selected:state.selected===key,work,durationFile:file,
      actions:chapterActions(work,key,'chapter-actions'),onSelect:()=>{selectChapter(panel,key);renderSelection(panel,work,key);}});tile.dataset.chapterKey=key;tile.title=title;grid.appendChild(tile);
  }
  section.appendChild(grid);panel.appendChild(section);
  if(work.bgmID)consume(episodeCatalogue(work.bgmID),episodes=>{
    if(!section.isConnected)return;
    for(const tile of grid.children){const slot=work.EPDetails[tile.dataset.chapterKey],label=collectionLabel(work,slot,episodes);tile.querySelector('.chapter-top>span').textContent=label;updateChapterStatus(tile,slot.Condition==='Watched'?'✓':'',work.MediaCatalog&&!episodePath(work,slot)?VIDEO_VERSION_MISSING:'');}
    if(work.EPDetails[state.selected]?.Collection){const title=panel.querySelector('.chapter-detail-slot h3');if(title)title.textContent=collectionLabel(work,work.EPDetails[state.selected],episodes);}
  }).catch(()=>{});
}
async function chooseCollection(work,file){
  const dialog=node('dialog','settings-card'),title=node('h3','','设为合集');dialog.appendChild(title);
  const message=node('p','inline-note','选择这个视频包含的章节（至少两个），同时将视频及关联字幕改名为作品名 EP范围 [发布组]');dialog.appendChild(message);
  const choices=node('div','collection-choices');dialog.appendChild(choices);
  const cancel=button('取消',()=>dialog.close());dialog.appendChild(cancel);dialog.onclose=()=>dialog.remove();document.body.appendChild(dialog);dialog.showModal();
  try{
    const episodes=await episodeCatalogue(work.bgmID);if(!dialog.isConnected)return;
    const slot=slots(work).find(([,s])=>(s.Versions||[{path:episodePath(work,s)}]).some(v=>path.resolve(v.path).toLowerCase()===path.resolve(file).toLowerCase()))?.[1];
    const selected=new Set((slot?.Collection?slot.EpisodeIDs||[]:episodes.map(ep=>ep.id)).map(String));
    for(const ep of episodes){const label=node('label','collection-choice'),check=node('input');check.type='checkbox';check.value=String(ep.id);check.checked=selected.has(String(ep.id));label.append(check,node('span','',(Number(ep.type)===0?'EP ':'特别章节 ')+(ep.sort??ep.ep)+' · '+(ep.name_cn||ep.name||'')));choices.appendChild(label);}
    const save=button('保存并重命名',async()=>{const episodeIds=[...choices.querySelectorAll('input:checked')].map(c=>c.value);if(episodeIds.length<2){message.textContent='请选择至少两个章节';return;}save.disabled=true;try{adopt(await ipc.invoke('library:collection',{id:work.id,path:file,episodeIds}));state.selected=null;dialog.close();renderDetail();}catch(error){message.textContent=error.message;save.disabled=false;}},'button primary small');dialog.appendChild(save);
  }catch(error){message.textContent='章节加载失败：'+error.message;}
}

function renderSpecialChapters(panel,work){
  const token=state.token;
  if(!work.bgmID){empty(panel,'尚未绑定 Bangumi 条目','绑定条目后才能获取特别章节目录。');return;}
  panel.appendChild(node('p','inline-note','正在读取 Bangumi 完整章节目录…'));
  consume(episodeCatalogue(work.bgmID),rows=>{
    if(token!==state.token||!panel.isConnected)return;
    const groups=specialChapters(work,rows);
    function draw(){
      if(!panel.isConnected)return;const scroll=$('#content').scrollTop;panel.replaceChildren();
      if(!groups.length){empty(panel,'此条目没有特别章节','本地特典仍可在“特典文件”中查看。');return;}
      for(const group of groups){
        const section=node('section','special-catalog-section'),heading=node('div','section-heading');heading.append(node('h3','',group.title),node('span','',group.rows.length+' 个章节'));section.appendChild(heading);
        const grid=node('div','chapter-grid');
        for(const episode of group.rows){
          const selected=String(state.specialEpisodeId)===String(episode.id),watched=specialWatched(work,episode.id);
          const title=episode.name_cn||episode.name||'未命名章节';
          const file=specialEpisodePath(work,episode);
          const upcoming=episode.state==='upcoming';
          const tile=chapterCard({label:group.code+' '+(episode.sort??episode.ep??''),title,watched,selected,durationEpisode:episode,durationFile:file,work,
            status:episode.state==='unmapped'?'未映射':episode.state==='unavailable'?'不可用':watched?'✓':'',airdate:episode.airdate,
            stateDescription:upcoming?'尚未播出':'',stateIcon:upcoming?'clock':'',muted:upcoming,
            missingReason:work.MediaCatalog&&episode.state==='mapped'&&!file?VIDEO_VERSION_MISSING:undefined,
            warning:episode.state==='unmapped'||episode.state==='unavailable',onSelect:()=>{state.specialEpisodeId=selected?null:episode.id;draw();},
            actions:specialActions(work,group,episode,'chapter-actions')});
          tile.title=title+'\n'+(upcoming?'尚未播出':episode.state==='unmapped'?'未映射本地文件':episode.state==='unavailable'?'已映射，文件不可用':'已映射 '+episode.files.length+' 个文件')+(episode.airdate?'\n'+episode.airdate:'');grid.appendChild(tile);
        }
        const selected=group.rows.find(row=>String(row.id)===String(state.specialEpisodeId));
        if(selected){const box=episodeFilePanel({heading:group.code+' '+(selected.sort??selected.ep??''),title:selected.name_cn||selected.name||'',episodeId:selected.id,
          actions:specialActions(work,group,selected,'file-panel-actions'),files:selected.files.map(file=>({path:file.path,description:file.availability&&file.availability!=='available'?'已映射，文件状态：'+file.availability:'已映射本地文件'})),
          emptyMessage:selected.state==='upcoming'?'此章节尚未播出。':'未映射本地文件；已有未绑定资源可在“特典文件”中查看。',work});section.appendChild(box);}
        section.appendChild(grid);
        panel.appendChild(section);
      }
      $('#content').scrollTop=scroll;
    }
    draw();
  }).catch(error=>{if(token!==state.token||!panel.isConnected)return;panel.replaceChildren();empty(panel,'特别章节目录加载失败',error.message);panel.appendChild(button('重试',()=>renderSpecialChapters(panel,work),'button quiet'));});
}
function updateChapterStatus(tile,status,missingReason=status==='未映射'?'未映射本地文件':'',stateDescription='',stateIcon=''){
  const main=tile.querySelector('.chapter-main'),top=main.querySelector('.chapter-top'),badge=top.lastElementChild;
  tile.classList.toggle('chapter-unmapped',Boolean(missingReason));
  const description=missingReason||stateDescription;
  main.setAttribute('aria-label',top.firstElementChild.textContent+' 章节文件'+(description?'，'+description:''));
  badge.title=description;
  if(missingReason||stateIcon)badge.replaceChildren(chromeUI.icon(document,stateIcon||'close'));else badge.textContent=status;
}
function chapterAirdate(value){if(!/^\d{4}-\d{2}-\d{2}$/.test(String(value||'')))return '';const [year,month,day]=value.split('-');return year+'年'+Number(month)+'月'+Number(day)+'日';}
function chapterCard({label,title,status='',missingReason,stateDescription='',stateIcon='',watched=false,selected=false,warning=false,muted=false,onSelect,actions,durationEpisode,durationFile,airdate,work}){
  const tile=node('article','chapter'+(watched?' watched':'')+(selected?' selected':'')+(warning?' mapping-warning':'')+(muted?' chapter-upcoming':''));
  const main=button('',onSelect,'chapter-main');
  tile.onclick=event=>{if(!event.target.closest('button,a,input,select,textarea'))main.click();};
  const top=node('div','chapter-top');top.append(node('span','chapter-label',label),node('span','chapter-state'));main.append(top,node('div','chapter-name',title));tile.append(main,actions);
  updateChapterStatus(tile,status,missingReason,stateDescription,stateIcon);
  const duration=bangumiDuration(durationEpisode);
  const date=chapterAirdate(airdate),meta=node('small','chapter-meta');
  if(date){const time=node('time','chapter-airdate',date);time.dateTime=airdate;time.title='播出日期：'+airdate;meta.appendChild(time);tile.classList.add('with-airdate');}
  if(duration||durationFile){
    tile.classList.add('with-duration');const line=node('span','chapter-duration',duration?'BGM '+formatDuration(duration):'时长读取中…');meta.appendChild(line);
    line.title=duration?'Bangumi 标注时长，可能与本地版本不同':'当前播放版本的视频时长';
    if(!duration&&durationFile&&work){durationLoads.set(line,()=>ipc.invoke('media:duration',{id:work.id,path:durationFile}).then(seconds=>{if(line.isConnected)line.textContent=seconds?'本地 '+formatDuration(seconds):'时长未知';}).catch(()=>{if(line.isConnected)line.textContent='时长未知';}));durationObserver.observe(line);}
  }if(meta.childElementCount)main.appendChild(meta);
  return tile;
}
function episodeActions({file,link,watched,onToggle,onThrough,throughTitle,onPlay},cls){
  const actions=node('div',cls),play=button('▶ 播放',()=>onPlay?onPlay():openFile(file),'chapter-action play');play.disabled=!file;play.title='播放';
  const appreciate=button('鉴赏',()=>cadensviewUI.open(activeWork(),file),'chapter-action');appreciate.disabled=!file;appreciate.title='拉片';
  const comments=button('评论 ↗',()=>shell.openExternal(link),'chapter-action');comments.disabled=!link;comments.title='评论';
  const seen=button(watched?'撤销已看':'看过',onToggle,'chapter-action'),through=button('看到这里',onThrough,'chapter-action');seen.title=watched?'撤销已看':'看过';through.title='看到';
  actions.append(play,appreciate,comments,seen,through);return actions;
}
function chapterActions(work,key,cls){
  const slot=work.EPDetails[key];return episodeActions({file:episodePath(work,slot),onPlay:()=>playEpisode(work,episodePath(work,slot)),link:slot.Collection?'https://bgm.tv/subject/'+work.bgmID:episodeLink(slot),watched:slot.Condition==='Watched',
    onToggle:async()=>{if(await edit(work,{['EPDetails.'+key+'.Condition']:activeWork()?.EPDetails?.[key]?.Condition==='Watched'?'Unwatched':'Watched'}))renderDetail();},
    onThrough:async()=>{if(await edit(work,watchedThrough(activeWork(),key)))renderDetail();},throughTitle:'将本集及之前的正片全部标为看过，后面的集数保持原样'},cls);
}
function specialEpisodePath(work,episode){return preferredVersion(work,episode.usable)||(work.MediaCatalog?null:episode.usable[0]?.path);}
function specialActions(work,group,episode,cls){const actions=episodeActions({file:specialEpisodePath(work,episode),link:'https://bgm.tv/ep/'+episode.id,watched:specialWatched(work,episode.id),
  onToggle:async()=>{if(await edit(work,specialToggle(activeWork(),episode.id)))renderDetail();},
  onThrough:async()=>{if(await edit(work,specialThrough(group,episode.id)))renderDetail();},throughTitle:'将本章节及之前的'+group.title+'标为看过，保留其他类型与正片进度'},cls);
  if(episode.state!=='mapped'){actions.children[3].disabled=true;actions.children[4].disabled=true;}return actions;}
function episodeFilePanel({heading,title,episodeId,episodeNumber,actions,files,emptyMessage,work}){
  const box=node('section','file-panel'),header=node('div','file-panel-header chapter-file-header');header.append(node('h3','',heading),actions);box.appendChild(header);
  const name=node('p','selected-chapter-title',title);name.dataset.episodeId=String(episodeId||'');box.appendChild(name);
  if(work?.bgmID&&(episodeId||episodeNumber!=null))mountEpisodeDescription(box,{work,episodeId,episodeNumber});
  if(!files.length&&emptyMessage)box.appendChild(node('p','inline-note',emptyMessage));
  let versions=files.filter(file=>file.path);
  if(work?.MediaCatalog&&versions.length){
    const chosen=require('./js/media-catalog.cjs').pickVideo(work.MediaCatalog,versions.map(f=>f.path));
    versions=chosen?versions.filter(f=>path.resolve(f.path).toLowerCase()===path.resolve(chosen).toLowerCase()):[];
    if(!versions.length)box.appendChild(node('p','inline-note',VIDEO_VERSION_MISSING+'。'));
    else {const asset=work.MediaCatalog.videoAssets.find(a=>path.resolve(a.path).toLowerCase()===path.resolve(chosen).toLowerCase());if(asset&&asset.videoVersionId!==work.MediaCatalog.preferredVideoVersionId){const preferred=work.MediaCatalog.videoVersions.find(v=>v.id===work.MediaCatalog.preferredVideoVersionId),selected=work.MediaCatalog.videoVersions.find(v=>v.id===asset.videoVersionId),sameRelease=preferred?.releaseId===selected?.releaseId,text=sameRelease?'当前版本未收录此章节，使用同来源的普通版。':'当前版本未收录此章节，使用该章节唯一可用版本。';const hint=node('span','chapter-fallback-hint',text);hint.title=text;header.appendChild(hint);}}
  }
  for(const file of versions.slice(0,2))box.appendChild(fileRow(file.path,file.description,work));
  if(versions.length>2){
    const more=node('details','chapter-more-files'),summary=node('summary','','显示其余 '+(versions.length-2)+' 个版本');more.appendChild(summary);
    for(const file of versions.slice(2))more.appendChild(fileRow(file.path,file.description,work));
    more.ontoggle=()=>{summary.textContent=more.open?'收起其他版本':'显示其余 '+(versions.length-2)+' 个版本';};box.appendChild(more);
  }
  return box;
}
function mountEpisodeDescription(box,{work,episodeId,episodeNumber}){
  const section=node('div','chapter-description');section.hidden=true;box.appendChild(section);
  const warm=Boolean(cachedValue(catalogueCache,String(work.bgmID)));
  consume(episodeCatalogue(work.bgmID),episodes=>{
    if(!warm&&!box.isConnected)return;
    const matches=episodes.filter(ep=>episodeId?String(ep.id)===String(episodeId):Number(ep.type)===0&&Number(ep.sort)===Number(episodeNumber));
    const episode=matches.length===1?matches[0]:null,description=typeof episode?.desc==='string'?episode.desc.trim():'';
    if(!description)return;
    const text=node('p','chapter-description-text',description);text.id='chapter-desc-'+episode.id;
    let expanded=false;
    const toggle=button('展开',()=>{expanded=!expanded;text.classList.toggle('expanded',expanded);toggle.textContent=expanded?'收起':'展开';toggle.setAttribute('aria-expanded',String(expanded));},'button quiet small chapter-description-toggle');
    toggle.setAttribute('aria-expanded','false');toggle.setAttribute('aria-controls',text.id);toggle.hidden=true;
    section.append(text,toggle);section.hidden=false;
    const measure=()=>{const lineHeight=parseFloat(getComputedStyle(text).lineHeight);toggle.hidden=text.scrollHeight<=lineHeight*2+1;};
    const observer=new ResizeObserver(()=>{if(!box.isConnected){observer.disconnect();return;}measure();});observer.observe(text);if(box.isConnected)measure();
  }).catch(()=>{});
}
function selectChapter(panel,key){
  state.selected=key;for(const tile of panel.querySelectorAll('[data-chapter-key]'))tile.classList.toggle('selected',tile.dataset.chapterKey===key);
}
function updateChapterDetail(panel,box){
  const host=panel.querySelector('.chapter-detail-slot');if(!host)return;
  const previous=host.firstElementChild,oldTitle=previous?.querySelector('.selected-chapter-title'),newTitle=box.querySelector('.selected-chapter-title');
  if(oldTitle?.dataset.episodeId&&oldTitle.dataset.episodeId===newTitle?.dataset.episodeId){const description=previous.querySelector('.chapter-description'),replacement=box.querySelector('.chapter-description');if(description&&replacement)replacement.replaceWith(description);}
  const scroll=$('#content').scrollTop;host.replaceChildren(box);$('#content').scrollTop=scroll;
}
function renderSelection(panel,work,key){
  const slot=work.EPDetails[key];if(!slot)return;
  const box=episodeFilePanel({heading:(slot.Collection?collectionLabel(work,slot):'EP '+(slot.EpisodeNumber||slot.LocalIndex)),title:slot.Collection?collectionTitle(work,slot):episodeNames.get(String(slot.EpisodeID))||'',episodeId:slot.EpisodeID,episodeNumber:slot.Collection?undefined:slot.EpisodeNumber,
    actions:chapterActions(work,key,'file-panel-actions'),files:slot.Versions||[{path:episodePath(work,slot)}],work});
  updateChapterDetail(panel,box);
}
async function clearRecords(selection){
  if(state.busy)return;state.busy=true;
  try{const result=await ipc.invoke('library:clear-records',selection);adopt(result.data);state.token++;state.selected=null;render();notice('已清除 '+result.cleared+' 条文件问题记录，磁盘文件未删除。');}
  catch(error){notice('清除失败：'+error.message);}finally{state.busy=false;}
}
async function trashFile(work,file){
  if(state.busy)return;state.busy=true;
  try{const result=await ipc.invoke('library:trash-file',{id:work.id,path:file});if(result.cancelled)return;adopt(result.data);state.token++;state.selected=null;render();notice(result.warning||'文件已移入回收站，对应记录已更新。');}
  catch(error){notice('删除操作未完成：'+error.message);}finally{state.busy=false;}
}
function workOriginalFolderButton(work){
  const folders=new Map();
  const files=[...(work.RenameBinding?.files||[]).map(row=>row.path),...['EPDetails','SPDetails'].flatMap(kind=>Object.values(work[kind]||{}).flatMap(slot=>(slot.Versions||[]).map(v=>v.path)))].filter(Boolean);
  for(const file of files){const source=sourcePath(work,file);if(source){const folder=path.dirname(source),key=path.resolve(folder).toLowerCase();if(!folders.has(key))folders.set(key,{folder,file});}}
  if(folders.size===1)return originalFolderButton(work,[...folders.values()][0].file);
  const control=button('打开原视频文件夹',()=>{
    const dialog=node('dialog','settings-card source-folder-dialog'),title=node('h3','','选择原视频文件夹');title.id='source-folder-dialog-title';dialog.setAttribute('aria-labelledby',title.id);dialog.append(title);
    const list=node('div','collection-choices source-folder-choices');
    for(const {folder,file}of folders.values()){
      const choice=button(folder,async()=>{try{const result=await ipc.invoke('library:explorer',{id:work.id,path:file,original:true});if(result?.warning)notice(result.warning);dialog.close();}catch(error){notice(error.message);}},'button quiet source-folder-choice');choice.title=folder;list.appendChild(choice);
    }
    const actions=node('div','source-folder-actions');actions.append(button('取消',()=>dialog.close(),'button quiet small'));
    dialog.append(list,actions);dialog.onclose=()=>dialog.remove();document.body.appendChild(dialog);dialog.showModal();
  },'button quiet small');
  control.disabled=!folders.size;control.title=folders.size?'选择整理前的来源目录':'没有记录原视频的来源路径';return control;
}
function originalFolderButton(work,file){
  const source=sourcePath(work,file),control=button('打开原视频文件夹',async()=>{try{const result=await ipc.invoke('library:explorer',{id:work.id,path:file,original:true});if(result?.warning)notice(result.warning);}catch(error){notice(error.message);}},'button quiet small');
  control.disabled=!source;control.title=source?path.dirname(source):'没有记录原视频的来源路径';return control;
}
function fileRow(file,description,work=activeWork()){
  const row=node('div','file-row'),label=node('div','file-name',path.basename(file));label.title=file;if(description)label.appendChild(node('small','',description));
  const actions=node('div','file-actions'),remove=button('删除文件',()=>trashFile(work,file),'button danger small');
  const group=subtitleGroup(work,file),isDefault=Boolean(group)&&group.toLowerCase()===String(work.DefaultSubtitleGroup||'').toLowerCase();
  const defaultGroup=button(isDefault?'默认发布组':'设为默认发布组',async()=>{
    if(await edit(work,{DefaultSubtitleGroup:group})){renderDetail();notice('默认发布组已设为 '+group+'；缺少该组的章节使用原有版本');}
  },'button quiet small');
  defaultGroup.disabled=!group||isDefault;defaultGroup.setAttribute('aria-pressed',String(isDefault));
  defaultGroup.title=group?(isDefault?'默认发布组：':'设为默认发布组：')+group:'未识别到发布组，无法设为默认';
  actions.appendChild(defaultGroup);
  if(work.MediaCatalog)defaultGroup.hidden=true;
  if(/\.(mkv|mp4|avi|m2ts|ts|mov|wmv|webm|flv|mpg|mpeg|m4v)$/i.test(file))actions.appendChild(button('鉴赏',()=>cadensviewUI.open(work,file),'button quiet small'));
  remove.disabled=!work?.RenameBinding?.files?.some(row=>path.resolve(row.path).toLowerCase()===path.resolve(file).toLowerCase());remove.title='确认后移入系统回收站';
  if(work?.bgmID&&!remove.disabled)actions.appendChild(button((slots(work).some(([,s])=>s.Collection&&(s.Versions||[]).some(v=>path.resolve(v.path).toLowerCase()===path.resolve(file).toLowerCase()))?'合集设置 / 重命名':'设为合集'),()=>chooseCollection(work,file),'button quiet small'));
  const isVideo=/\.(mkv|mp4|avi|m2ts|ts|mov|wmv|webm|flv|mpg|mpeg|m4v)$/i.test(file);
  actions.append(button(isVideo?'播放':'打开文件',()=>isVideo?playEpisode(work,file):openFile(file)),button('定位',()=>reveal(file),'button quiet small'),originalFolderButton(work,file),remove);row.append(label,actions);return row;
}
function renderResources(panel,work){const files=resources(work);const heading=node('div','section-heading');heading.append(node('h3','','特典文件'),node('small','',files.length+' 个文件'));panel.appendChild(heading);if(invalid(work).length)panel.appendChild(node('p','inline-note',invalid(work).length+' 个空文件或失效文件已排除，可在“文件问题”查看。'));if(!files.length){empty(panel,'没有有效的特典文件','SP、NCOP、NCED、CM 等均在此管理。');return;}const list=node('div','resource-list');for(const file of files)list.appendChild(fileRow(file.path,file.type===1?'SP / 特别篇':'特典'));panel.appendChild(list);}
function renderInvalid(panel,work){
  const files=invalid(work);const heading=node('div','section-heading');heading.append(node('h3','','问题记录 · '+files.length));
  const clear=button('清除本番记录',()=>clearRecords({id:work.id,paths:files.map(file=>file.path)}),'button quiet small');clear.disabled=!files.length;heading.appendChild(clear);panel.appendChild(heading);
  panel.appendChild(node('p','inline-note','清除记录只修改索引，不删除磁盘文件；删除文件需确认，并移入系统回收站。'));
  if(!files.length){empty(panel,'没有文件问题','已登记的文件状态正常。');return;}
  const list=node('div','resource-list');
  for(const file of files){
    const row=node('div','file-row'),name=node('div','file-name',path.basename(file.path));name.title=file.path;
    const actions=node('div','file-actions'),remove=button('删除文件',()=>trashFile(work,file.path),'button danger small');remove.disabled=file.availability==='missing';remove.title='确认后移入系统回收站';
    actions.append(button('定位',()=>reveal(file.path),'button quiet small'),originalFolderButton(work,file.path),button('清除记录',()=>clearRecords({id:work.id,paths:[file.path]}),'button quiet small'),remove);
    row.append(name,node('span','issue-label',file.availability==='empty'?'0 字节 / 空文件':file.availability==='missing'?'路径不存在':'无法读取'),actions);list.appendChild(row);
  }
  panel.appendChild(list);
}
function renderEdit(work){const panel=$('.detail-panel');panel.replaceChildren();const form=node('form','settings-card edit-form');form.appendChild(node('h3','','编辑本地信息'));const title=node('label','','显示名称'),input=node('input');input.value=work.Name;input.required=true;title.appendChild(input);const notes=node('label','','本地备注'),textarea=node('textarea');textarea.value=work.LocalNotes||'';notes.appendChild(textarea);const actions=node('div','form-actions'),save=button('保存',null,'button primary');save.type='submit';actions.append(save,button('取消',renderDetail,'button quiet'));form.append(title,notes,node('p','inline-note','只修改媒体库显示信息，文件名保持不变。'),actions);form.onsubmit=async event=>{event.preventDefault();if(await edit(work,{Name:input.value.trim(),LocalNotes:textarea.value}))renderDetail();};panel.appendChild(form);input.focus();}
function renderIssues(){
  const all=works().filter(work=>invalid(work).length),count=all.reduce((n,work)=>n+invalid(work).length,0);
  setHeader('文件问题',count+' 个文件已排除，正常章节与特典不受影响。','LIBRARY HEALTH');
  const content=$('#content');let list=content.querySelector('.issue-list');
  if(!list){const heading=node('div','section-heading');heading.appendChild(node('h3','','文件问题管理'));heading.appendChild(button('清除全部问题记录',()=>clearRecords({all:true}),'button quiet small'));list=node('div','issue-list');content.replaceChildren(heading,list);}
  content.querySelector('.section-heading button').disabled=!count;
  const cache=new Map([...list.children].map(section=>[section.dataset.workId,section]));
  const sections=all.map(work=>{const old=cache.get(work.id);if(old?._work===work)return old;
    const section=node('section','issue-work');section.dataset.workId=work.id;section._work=work;section.appendChild(button(work.Name,()=>{openDetail(work.id);switchDetailTab('invalid');},'button quiet issue-work-title'));renderInvalid(section,work);return section;
  });
  require('./js/ui-regions.cjs').preserveInteraction(list,()=>{require('./js/ui-regions.cjs').reconcileChildren(list,sections);if(!all.length)empty(list,'没有文件问题','出现失效记录后，可在这里逐条清除、批量清除，或将文件移入回收站。');});
}

function updatePosterSize(value,{persist=true}={}){appearance.posterSize=appearanceUI.applyPosterSize(document,value);if(persist)appearanceUI.save(localStorage,'library-poster-size',appearance.posterSize);for(const input of document.querySelectorAll('[data-poster-size],#poster-size'))input.value=appearance.posterSize;for(const output of document.querySelectorAll('[data-poster-size-value],#poster-size-value'))output.textContent=appearance.posterSize+'px';virtualGrid?.refresh();}
function themePicker(onChange){const picker=node('div','theme-picker');picker.setAttribute('aria-label','应用皮肤');for(const theme of appearanceUI.THEMES){const card=button('',()=>{appearance.theme=theme.id;if(!onChange)appearanceUI.save(localStorage,'appearance-theme',theme.id);applyAppearance({persist:!onChange});onChange?.();for(const control of picker.children){const selected=control.dataset.themeId===theme.id;control.classList.toggle('selected',selected);control.setAttribute('aria-pressed',String(selected));control.querySelector('.theme-card-state').textContent=selected?'使用中':'点击应用';}},'theme-card'+(appearance.theme===theme.id?' selected':''));card.dataset.themeId=theme.id;card.setAttribute('aria-pressed',String(appearance.theme===theme.id));card.style.setProperty('--skin-bg',theme.colors.bg);card.style.setProperty('--skin-panel',theme.colors.panel);card.style.setProperty('--skin-text',theme.colors.text);card.style.setProperty('--skin-accent',theme.colors.accent);const preview=node('span','theme-preview');preview.setAttribute('aria-hidden','true');const rail=node('span','theme-preview-rail'),surface=node('span','theme-preview-surface');surface.append(node('i'),node('i'),node('i'));preview.append(rail,surface);card.append(preview,node('strong','',theme.name),node('small','',theme.description),node('span','theme-card-state',appearance.theme===theme.id?'使用中':'点击应用'));picker.appendChild(card);}return picker;}
function renderSettings(){settingsSession.begin();setHeader('偏好设置','管理界面、服务连接与外部程序。','PREFERENCES');const content=$('#content');content.replaceChildren();
  const initial={theme:appearance.theme,background:appearance.background,glass:appearance.glass};
  const localSettings=settingsSession.register('local-appearance',async()=>{appearanceUI.save(localStorage,'appearance-theme',appearance.theme);appearanceUI.save(localStorage,'appearance-style-version','codex-1');localStorage.setItem('appearance-background',appearance.background?'on':'off');localStorage.setItem('appearance-glass',appearance.glass?'on':'off');Object.assign(initial,{theme:appearance.theme,background:appearance.background,glass:appearance.glass});},()=>{Object.assign(appearance,initial);applyAppearance({persist:false});});
  const syncLocal=()=>localSettings.setDirty(Object.keys(initial).some(key=>initial[key]!==appearance[key]));
  const appearanceCard=node('section','settings-card');
  appearanceCard.className+=' appearance-settings';appearanceCard.append(node('h3','','应用皮肤'),node('p','','切换后立即预览，点击页面顶部“保存修改”后保留。'),themePicker(syncLocal));
  for(const [key,label] of [['background','背景图片'],['glass','毛玻璃效果']]){
    const row=node('label','settings-row'),toggle=node('input','appearance-toggle');
    toggle.type='checkbox';toggle.checked=appearance[key];
    toggle.onchange=()=>{appearance[key]=toggle.checked;applyAppearance({persist:false});syncLocal();};
    row.append(node('span','',label),toggle);appearanceCard.appendChild(row);
  }
  content.appendChild(appearanceCard);
  {
    const card=node('section','settings-card organizer-form mpc-settings');
    const title=node('h3','','截图与 MPC-HC');
    const hint=node('p','settings-description','托管播放会自动建立会话；启用 Web Interface 后，也能跟随你自行打开的 MPC-HC 和播放列表切集。');
    const enabled=node('input','appearance-toggle'),endpoint=node('input'),linkDirectory=node('input');
    const connection=node('span','settings-feedback','正在读取 MPC-HC 状态…');
    connection.setAttribute('role','status');
    const test=button('测试 Web Interface',async()=>{
      test.disabled=true;test.textContent='正在测试…';
      try{
        const value=await ipc.invoke('mpc-session:poll');
        connection.textContent=value.connected?'已连接 · '+(value.observed?.file||value.observed?.filepath||'MPC-HC'):'未连接 · '+(value.error||'请在 MPC-HC 中启用 Web Interface');
        connection.dataset.state=value.connected?'success':'error';
      }catch(error){connection.textContent='未连接 · '+error.message;connection.dataset.state='error';}
      finally{test.disabled=false;test.textContent='测试 Web Interface';}
    },'button small');
    const chooseLinks=button('选择链接目录',async()=>{
      try{
        const paths=await ipc.invoke('organizer:pick','screenshot-links');
        if(paths.length){linkDirectory.value=paths[0];sync();}
      }catch(error){notice(error.message);}
    },'button quiet small');
    enabled.type='checkbox';endpoint.type='url';endpoint.placeholder='http://127.0.0.1:13579';linkDirectory.placeholder='例如 D:\\截图整理库';
    const webRow=node('label','settings-row settings-toggle-row');
    webRow.append(node('span','','跟随 MPC-HC Web Interface'),enabled);
    const webHint=node('p','settings-feedback','请在 MPC-HC 勾选“仅允许本机连接”。默认端口为 13579。');
    const fields=node('div','settings-field-grid mpc-settings-fields');
    const endpointRow=node('label','organizer-field settings-field'),linkRow=node('label','organizer-field settings-field');
    endpointRow.append(node('span','','Web Interface 地址'),endpoint);linkRow.append(node('span','','截图整理链接目录'),linkDirectory);
    const directoryControl=node('div','mpc-directory-control');
    directoryControl.append(linkRow,chooseLinks);
    fields.append(endpointRow,directoryControl);
    const actions=node('div','settings-action-row');
    actions.append(test,connection);
    card.append(title,hint,webRow,webHint,fields,actions,node('p','settings-feedback','链接库可随时重建，只删除清单中由 bgm.res 创建的链接，不移动原截图。'));
    content.appendChild(card);
    const initial={enabled:false,endpoint:'http://127.0.0.1:13579',linkDirectory:''};let loaded=false;const setting=settingsSession.register('screenshots-mpc',async()=>{await ipc.invoke('mpc-session:configure',{enabled:enabled.checked,endpoint:endpoint.value});await ipc.invoke('screenshots:links-configure',linkDirectory.value.trim());Object.assign(initial,{enabled:enabled.checked,endpoint:endpoint.value.trim(),linkDirectory:linkDirectory.value.trim()});},()=>{enabled.checked=initial.enabled;endpoint.value=initial.endpoint;linkDirectory.value=initial.linkDirectory;});const sync=()=>loaded&&setting.setDirty(enabled.checked!==initial.enabled||endpoint.value.trim()!==initial.endpoint||linkDirectory.value.trim()!==initial.linkDirectory);enabled.onchange=sync;endpoint.oninput=sync;linkDirectory.oninput=sync;
    Promise.all([ipc.invoke('mpc-session:status'),ipc.invoke('screenshots:links-status')]).then(([mpc,links])=>{if(!card.isConnected)return;Object.assign(initial,{enabled:Boolean(mpc.settings?.enabled),endpoint:mpc.settings?.endpoint||initial.endpoint,linkDirectory:links.directory||''});enabled.checked=initial.enabled;endpoint.value=initial.endpoint;linkDirectory.value=initial.linkDirectory;connection.textContent=mpc.connected?'已连接 · '+(mpc.observed?.file||mpc.observed?.filepath||'MPC-HC'):'未连接'+(mpc.error?' · '+mpc.error:'');loaded=true;}).catch(error=>{connection.textContent='读取失败 · '+error.message;loaded=true;});
  }
  resourceUI.settings(content,settingsSession);
  subtitleSearch.settings(content,settingsSession);
  cadensviewUI.settings(content,settingsSession);
  aniRssUI.settings(content,settingsSession);
  const storage=node('section','settings-card settings-storage');storage.appendChild(node('h3','','数据位置'));content.appendChild(storage);ipc.invoke('library:storage').then(info=>{if(storage.isConnected)storage.appendChild(node('p','settings-path',info.directory));}).catch(error=>notice(error.message));
}
$('#poster-size').value=appearance.posterSize;$('#poster-size-value').textContent=appearance.posterSize+'px';$('#poster-size').oninput=event=>updatePosterSize(event.target.value);
{
  const discovery=document.querySelector('[data-nav="discovery"]'),screenshots=node('button','nav-item','截图库'),icon=node('span');screenshots.type='button';screenshots.dataset.nav='screenshots';icon.appendChild(chromeUI.icon(document,'photo'));screenshots.prepend(icon);discovery.parentNode.insertBefore(screenshots,discovery);
}
for(const item of document.querySelectorAll('[data-nav]'))item.onclick=()=>{
  resourceUI.clearNames();
  if(item.dataset.nav==='subtitle-search')subtitleSearch.preset(null);
  activate(item.dataset.nav);
};
$('#library-back').onclick=returnFromDetail;
function jumpContent(bottom){smoothScroller.cancel();const viewport=$('#content');viewport.scrollTo({top:bottom?Math.max(0,viewport.scrollHeight-viewport.clientHeight):0,behavior:window.matchMedia('(prefers-reduced-motion: reduce)').matches?'auto':'smooth'});}
$('#scroll-top').onclick=()=>jumpContent(false);
$('#scroll-bottom').onclick=()=>jumpContent(true);
let searchTimer;$('#search').oninput=event=>{state.query=event.target.value;clearTimeout(searchTimer);searchTimer=setTimeout(()=>{if(state.view==='library')renderLibrary();},120);};
$('#media-type').onchange=event=>{state.type=event.target.value;localStorage.setItem('library-type',state.type);renderLibrary();};
$('#availability-filter').value=state.availability;$('#availability-filter').onchange=event=>{state.availability=event.target.value;localStorage.setItem('library-availability',state.availability);renderLibrary();};
$('#scan-subtitles').onclick=async()=>{try{const progress=await ipc.invoke('subtitles:scan-all');showSubtitleProgress(progress);}catch(error){notice(error.message);}};
function showSubtitleProgress(progress){const control=$('#scan-subtitles');control.disabled=progress.running;control.textContent=progress.running?'检测字幕 '+progress.done+'/'+progress.total:'检测全库字幕';if(!progress.running){read().then(()=>{if(state.view==='library')renderLibrary({preserveScroll:true});}).catch(error=>notice(error.message));notice(progress.error||'字幕检测完成；画面内嵌仍需人工确认。');}}
ipc.on('subtitles:progress',(_event,progress)=>showSubtitleProgress(progress));
ipc.on('subtitles:updated',(_event,works,error)=>{
  if(error)notice(error);
  for(const id of works)subtitlePanel.refreshDetection(id).catch(error=>notice(error.message));
});
ipc.on('screenshots:updated',()=>{if(state.view==='screenshots')screenshotLibraryPage.render().catch(error=>notice(error.message));});
$('#year').onchange=event=>{state.year=event.target.value;localStorage.setItem('library-year',state.year);renderLibrary();};$('#sort').value=state.sort;$('#sort').onchange=event=>{state.sort=event.target.value;localStorage.setItem('library-sort',state.sort);renderLibrary();};$('#sort-direction').value=state.sortDirection;$('#sort-direction').onchange=event=>{state.sortDirection=event.target.value;localStorage.setItem('library-sort-direction',state.sortDirection);renderLibrary();};
$('#refresh').onclick=async()=>{const control=$('#refresh');control.disabled=true;control.textContent='检查文件中…';try{if(state.view==='organizer'){await organizerUI.refresh();return;}const result=await ipc.invoke('library:recheck');adopt(result.data);apiCache.clear();catalogueCache.clear();state.token++;render();notice('已检查 '+result.report.checked+' 个文件'+(result.report.removed?'，清理 '+result.report.removed+' 条已删除的问题记录':'，文件状态已更新'));}catch(error){notice('刷新失败：'+error.message);}finally{control.disabled=false;control.textContent='↻ 刷新';}};
document.addEventListener('keydown',event=>{if(event.ctrlKey&&event.key.toLowerCase()==='k'){event.preventDefault();if(state.view==='discovery'){discoveryUI.focus();return;}if(state.view==='resources'){resourceUI.focus();return;}if(state.view==='subtitle-search'){subtitleSearch.focus();return;}if(state.view!=='library')activate('library');$('#search').focus();}if(event.key==='Escape'&&state.view==='detail'&&!['INPUT','TEXTAREA'].includes(document.activeElement.tagName))returnFromDetail();});
let libraryUpdate,fullLibraryUpdate=false;
const updatedLibraryKeys=new Set();
ipc.on('library:updated',(_event,keys)=>{
  if(Array.isArray(keys))for(const key of keys)updatedLibraryKeys.add(key);
  else fullLibraryUpdate=true;
  clearTimeout(libraryUpdate);
  libraryUpdate=setTimeout(async()=>{
    const keys=[...updatedLibraryKeys];
    const changed=fullLibraryUpdate?undefined:keys;
    updatedLibraryKeys.clear();fullLibraryUpdate=false;
    try{
      await read(changed);
      if(state.view==='detail'&&(!changed||changed.includes(state.id)))renderDetail({updatePanel:keys.includes(state.id)&&!$('.edit-form')});
      else if(state.view==='library')renderLibrary({preserveScroll:true});
      else if(state.view==='discovery')discoveryUI.refreshLibrary();
      else if(state.view==='issues')renderIssues();
    }catch(error){notice('更新媒体库失败：'+error.message);}
  },100);
});
ipc.on('MainWindow',(_event,action)=>{const view={OpenMediaPage:'library',OpenMainPage:'library',OpenDownloadsPage:'downloads',OpenOrganizerPage:'organizer',OpenSettingsPage:'settings'}[action];if(view)activate(view);});
ipc.invoke('subtitles:progress').then(progress=>{if(progress.running)showSubtitleProgress(progress);}).catch(()=>{});
read().then(()=>{render();window.requestIdleCallback(()=>{organizerUI.preload();discoveryUI.preload();},{timeout:1500});}).catch(error=>{empty($('#content'),'无法读取媒体库',error.message);});
require('./js/desktop-performance.cjs').install({document,window});
chromeUI.install({document,window});
