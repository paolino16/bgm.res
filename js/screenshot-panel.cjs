'use strict';

const PAGE_SIZE=25;

function hasPosition(row){
  return Number.isFinite(row.positionMs)&&row.positionMs>=0;
}

function comparePosition(a,b){
  const first=hasPosition(a)?a.positionMs:Infinity;
  const second=hasPosition(b)?b.positionMs:Infinity;
  return (first-second)||String(a.capturedAt||'').localeCompare(String(b.capturedAt||''));
}

function positionLabel(row){
  if(!hasPosition(row))return '时间未知';
  const seconds=Math.floor(row.positionMs/1000);
  const hours=Math.floor(seconds/3600);
  const minutes=String(Math.floor(seconds/60)%60).padStart(2,'0');
  const time=(hours?hours+':':'')+minutes+':'+String(seconds%60).padStart(2,'0');
  return time;
}

function episodeNumber(value){
  const match=String(value||'').match(/(?:^|\s)(?:S\d+E|EP)\s*0*(\d+(?:\.\d+)?)/i);
  return match?Number(match[1]):null;
}

function episodeGroups(work,rows){
  const byId=new Map();
  for(const [key,chapter] of Object.entries(work?.EPDetails||{})){
    const number=episodeNumber(key),ids=[chapter?.EpisodeID,...(chapter?.EpisodeIDs||[])].filter(Boolean);
    if(number!==null)for(const id of ids)byId.set(String(id),number);
  }
  const groups=new Map();
  for(const row of rows){
    const numbers=[...new Set((row.episodeIds||[]).map(id=>byId.get(String(id))).filter(value=>value!==undefined))].sort((a,b)=>a-b);
    const stored=row.episodeNumber;
    const hasStoredNumber=(typeof stored==='number'||(typeof stored==='string'&&stored.trim()))&&Number.isFinite(Number(stored))&&Number(stored)>=0;
    const fallback=hasStoredNumber?Number(stored):episodeNumber(row.sourceBasename);
    const type=Number(row.episodeType)===1?1:0;
    const labels=numbers.length>1?numbers:hasStoredNumber?[fallback]:numbers.length?numbers:fallback!==null?[fallback]:[];
    const key=labels.length?type+':'+labels.join(','):'other';
    if(!groups.has(key))groups.set(key,{numbers:labels,type,rows:[]});
    groups.get(key).rows.push(row);
  }
  const result=[...groups.values()].sort((a,b)=>a.numbers.length&&b.numbers.length?a.numbers[0]-b.numbers[0]:a.numbers.length?-1:b.numbers.length?1:0);
  for(const group of result)group.rows.sort(comparePosition);
  return result;
}

function groupLabel(numbers,type=0){
  if(!numbers.length)return '未分类';
  const labels=numbers.map(value=>String(value).padStart(2,'0'));
  const prefix=type===1?'SP':'EP';
  return prefix+labels.join(' · '+prefix);
}

function create({ipc,node,button,pathToFileURL,imageObserver,shell,notice}){
  async function summary(workId){return ipc.invoke('screenshots:summary',{workId});}
  function openViewer(rows,current,work){
    let index=Math.max(0,rows.indexOf(current));
    const dialog=node('dialog','screenshot-viewer'),frame=node('div','screenshot-viewer-frame'),image=node('img','screenshot-viewer-image'),caption=node('div','screenshot-viewer-caption'),position=node('strong'),filename=node('span'),controls=node('div','screenshot-viewer-controls');
    image.alt='';const close=button('关闭',()=>dialog.close(),'button quiet small'),previous=button('上一张',()=>show(index-1),'button quiet small'),next=button('下一张',()=>show(index+1),'button quiet small');
    const show=target=>{index=(target+rows.length)%rows.length;const row=rows[index];image.src=pathToFileURL(row.path).href;image.alt=(work.Name||'')+' '+positionLabel(row);position.textContent=(index+1)+' / '+rows.length+' · '+positionLabel(row);filename.textContent=row.filename;previous.disabled=next.disabled=rows.length<2;};
    controls.append(previous,next,close);caption.append(position,filename,controls);frame.append(image,caption);dialog.append(frame);document.body.appendChild(dialog);
    dialog.addEventListener('keydown',event=>{if(event.key==='ArrowLeft'){event.preventDefault();show(index-1);}else if(event.key==='ArrowRight'){event.preventDefault();show(index+1);}});
    dialog.addEventListener('click',event=>{if(event.target===dialog)dialog.close();});dialog.addEventListener('close',()=>dialog.remove(),{once:true});show(index);dialog.showModal();
  }
  async function mount(work,panel){
    const heading=node('div','section-heading'),title=node('h3','','截图'),actions=node('div','screenshot-actions'),folder=node('small','','正在读取截图索引…');
    const refresh=button('重新扫描',async()=>{refresh.disabled=true;try{await ipc.invoke('screenshots:scan');await mount(work,panel);notice('截图索引已刷新。');}catch(error){notice('截图扫描失败：'+error.message);}finally{refresh.disabled=false;}},'button quiet small');
    actions.append(folder,refresh);heading.append(title,actions);panel.replaceChildren(heading);
    try{
      const [status,stats,rows]=await Promise.all([ipc.invoke('screenshots:status'),summary(work.id),ipc.invoke('screenshots:list',{workId:work.id,limit:1000})]);if(!panel.isConnected)return;
      folder.textContent=status.folder||'尚未设置截图目录';title.textContent='截图 · '+stats.total;
      if(!rows.length){const empty=node('div','empty-state');empty.append(node('strong','','还没有匹配到本作的截图'),node('div','','未识别截图会留在截图收件箱，不会移动或删除原文件。'));panel.appendChild(empty);return;}
      const groups=episodeGroups(work,rows),episodeOrder=new Map();for(const group of groups)for(const row of group.rows)episodeOrder.set(row,group.numbers[0]??Number.POSITIVE_INFINITY);
      const positionOrder=(a,b)=>(episodeOrder.get(a)-episodeOrder.get(b))||comparePosition(a,b);
      const orderedRows=[...rows].sort(positionOrder),byEpisode=new Map(),unclassified=[];
      for(const group of groups){
        if(!group.numbers.length){unclassified.push(...group.rows);continue;}
        for(const number of group.numbers){
          const key=groupLabel([number],group.type);
          if(!byEpisode.has(key))byEpisode.set(key,{number,type:group.type,rows:[]});
          byEpisode.get(key).rows.push(...group.rows);
        }
      }
      const filters=[{key:'all',label:'全部',rows:orderedRows},...[...byEpisode].sort(([,a],[,b])=>a.type-b.type||a.number-b.number).map(([label,group])=>({key:label,label,rows:group.rows.sort(comparePosition)})),...(unclassified.length?[{key:'other',label:'未分类',rows:unclassified}]:[])];
      let page=1,active=filters[0];const tabs=node('div','screenshot-filter-tabs');tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','按章节筛选截图');
      const content=node('div','screenshot-content'),gallery=node('div','screenshot-gallery'),paginationSlot=node('div','screenshot-pagination-slot'),cards=new Map(),tabButtons=new Map();content.append(gallery,paginationSlot);panel.append(tabs,content);
      const updateTabs=()=>{for(const [filter,tab] of tabButtons){tab.setAttribute('aria-selected',String(filter===active));tab.tabIndex=filter===active?0:-1;}};
      for(const filter of filters){const tab=button(filter.label+' '+filter.rows.length,()=>{if(active===filter)return;active=filter;page=1;updateTabs();renderPage();},'screenshot-filter-tab');tab.setAttribute('role','tab');tabButtons.set(filter,tab);tabs.appendChild(tab);}updateTabs();
      const cardFor=row=>{
        if(cards.has(row.path))return cards.get(row.path);
        const card=button('',async()=>{try{await ipc.invoke('screenshots:open-viewer',{paths:active.rows.map(item=>item.path),current:row.path,scope:active.key==='all'?'all':'episode'});}catch(error){notice('图片浏览器启动失败，已改用应用内浏览：'+error.message);openViewer(active.rows,row,work);}},'screenshot-card'),image=node('img','screenshot-image');const time=positionLabel(row);image.alt=(work.Name||'')+' '+time;image.loading='lazy';image.dataset.source=pathToFileURL(row.path).href;imageObserver.observe(image);const meta=node('span','screenshot-meta');meta.append(node('strong','',time),node('small','',new Date(row.capturedAt).toLocaleString()));card.title=row.filename;card.append(image,meta);cards.set(row.path,card);return card;
      };
      const renderPage=()=>{
        const pageCount=Math.ceil(active.rows.length/PAGE_SIZE),pageRows=active.rows.slice((page-1)*PAGE_SIZE,page*PAGE_SIZE);gallery.replaceChildren(...pageRows.map(cardFor));paginationSlot.replaceChildren();
        if(pageCount>1){
          const pagination=node('nav','screenshot-pagination');pagination.setAttribute('aria-label','截图分页');
          const go=target=>{page=target;renderPage();tabs.scrollIntoView({block:'nearest'});};
          const previous=button('上一页',()=>go(page-1),'button quiet small');previous.disabled=page===1;pagination.appendChild(previous);
          const start=Math.max(1,Math.min(page-2,pageCount-4)),end=Math.min(pageCount,start+4);
          for(let number=start;number<=end;number++){const pageButton=button(String(number),()=>go(number),'button quiet small screenshot-page');pageButton.disabled=number===page;pageButton.setAttribute('aria-label','第 '+number+' 页');if(number===page)pageButton.setAttribute('aria-current','page');pagination.appendChild(pageButton);}
          const next=button('下一页',()=>go(page+1),'button quiet small');next.disabled=page===pageCount;pagination.append(next,node('span','screenshot-page-summary','第 '+page+' / '+pageCount+' 页'));
          paginationSlot.appendChild(pagination);
        }
      };renderPage();
    }catch(error){folder.textContent='读取失败';panel.appendChild(node('p','inline-note','截图索引读取失败：'+error.message));}
  }
  return {mount,summary};
}

module.exports={create,episodeGroups,groupLabel,positionLabel,PAGE_SIZE};
