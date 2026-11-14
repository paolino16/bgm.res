'use strict';
const prefixes=['EP','SP','OP','ED','PV','MAD','OTHER'];
function collectionRange(episodes){
  const groups=new Map();
  for(const episode of episodes){
    const type=Number(episode.type),sort=Number(episode.sort);
    if(!Number.isInteger(type)||!prefixes[type]||episode.sort==null||String(episode.sort).trim()===''||!Number.isFinite(sort)||sort<0)throw Error('合集章节编号无效');
    if(!groups.has(type))groups.set(type,new Set());groups.get(type).add(sort);
  }
  const format=n=>{const [whole,fraction]=String(n).split('.');return whole.padStart(2,'0')+(fraction?'.'+fraction:'');};
  const result=[];
  for(const [type,numbers]of [...groups].sort(([a],[b])=>a-b)){
    const sorted=[...numbers].sort((a,b)=>a-b);
    for(let i=0;i<sorted.length;i++){
      const first=sorted[i];let last=first;
      while(i+1<sorted.length&&Number.isInteger(last)&&Number.isInteger(sorted[i+1])&&sorted[i+1]===last+1)last=sorted[++i];
      result.push(prefixes[type]+format(first)+(last!==first?'-'+format(last):''));
    }
  }
  if(!result.length)throw Error('合集缺少章节编号');return result.join('+');
}
function sanitize(value){const chars={'/':'／','\\':'＼',':':'：','*':'＊','?':'？','"':'＂','<':'＜','>':'＞','|':'｜'};return String(value||'').replace(/[<>:"/\\|?*]/g,char=>chars[char]).replace(/[\x00-\x1f]/g,'_').replace(/[. ]+$/,'')||'_';}
function collectionLabel(slot,episodes,filename=''){
  const ids=slot.EpisodeIDs||[],selected=ids.map(id=>episodes?.find(ep=>String(ep.id)===String(id)));
  if(selected.length>=2&&selected.every(Boolean))try{return collectionRange(selected);}catch{}
  const stem=filename.replace(/\.[^.]+$/,'').replace(/ \[[^\]]+\]$/,'');
  const range=stem.match(/ ((?:EP|SP|OP|ED|PV|MAD|OTHER)\d[\d.+A-Z-]*)$/)?.[1];
  return range|| (ids.length?ids.length+' 章':'章节待确认');
}
module.exports={collectionRange,collectionLabel,sanitize};
