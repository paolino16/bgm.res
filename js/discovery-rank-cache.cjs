'use strict';

const RANK_CACHE_SIZE=1500;
const RETRY_DELAY=5*60*1000;
const rankDay=time=>new Date(time).toDateString();
const defaultRank=q=>q.mode!=='collection'&&!q.query&&!q.cat&&!q.year&&!q.month&&
  (!q.sort||q.sort==='rank')&&!Object.values(q.facets||{}).some(Boolean);

function rankCache({readPage,load,save,now,valid,force}){
  const day=rankDay(now()),previous=load();
  let snapshot=!force&&previous?.day===day?previous:null;
  // Keep the complete previous ranking readable until the new prefix is ready.
  let servingPrevious=!force&&!snapshot&&previous&&previous.rows.length>=Math.min(RANK_CACHE_SIZE,previous.total);
  const ids=new Set(snapshot?.rows.map(row=>row.id));
  const pending=new Map();
  let warming,retryAt=0;
  const current=()=>valid()&&rankDay(now())===day;
  function persist(){if(current()&&snapshot&&!servingPrevious)save(snapshot);}
  function read(offset){
    if(!pending.has(offset)){
      const task=readPage(offset).finally(()=>pending.delete(offset));
      pending.set(offset,task);
    }
    return pending.get(offset);
  }
  function append(batch,count){
    if(batch.total<0||batch.count!==count||batch.rows.length!==count||
        (snapshot&&batch.total!==snapshot.total))return false;
    const batchIds=new Set(batch.rows.map(row=>row.id));
    if(batchIds.size!==count||[...batchIds].some(id=>ids.has(id)))return false;
    snapshot??={day,total:batch.total,rows:[],step:count};
    for(const id of batchIds)ids.add(id);
    snapshot.rows.push(...batch.rows.slice(0,RANK_CACHE_SIZE-snapshot.rows.length));
    return true;
  }
  async function first(){
    const batch=await read(0);
    if(!snapshot&&current()&&!batch.changed&&!batch.expired&&
        (batch.count>0||batch.total===0)&&batch.count<=batch.total&&append(batch,batch.count))persist();
    return batch;
  }
  function slice(value,offset,size){
    if(!value||(offset>=value.rows.length&&value.rows.length<value.total))return null;
    const rows=value.rows.slice(offset,offset+size);
    return {rows,count:rows.length,total:value.total};
  }
  async function page(offset,size){
    if(servingPrevious){
      const stale=slice(previous,offset,size);
      if(stale)return retryAt?{...stale,retryAt}:stale;
    }
    const hit=slice(snapshot,offset,size);
    if(hit)return hit;
    const stale=!snapshot&&slice(previous,offset,size);
    if(stale&&now()<retryAt)return {...stale,retryAt};
    try{
      if(offset>0&&stale){
        const head=await first();
        if(head.changed||head.expired)return head;
      }
      const batch=await (offset===0?first():read(offset));
      if(batch.changed||batch.expired||size>=batch.count)return batch;
      return {...batch,rows:batch.rows.slice(0,size),count:size};
    }catch(error){
      const stale=slice(previous,offset,size);
      if(!stale||snapshot||!current())throw error;
      retryAt=now()+RETRY_DELAY;
      return {...stale,retryAt};
    }
  }
  function warm(){
    if(warming)return warming;
    if(now()<retryAt)return Promise.resolve();
    warming=(async()=>{
      if(!snapshot){
        const batch=await first();
        if(batch.changed||batch.expired)return batch;
      }
      if(!snapshot)return;
      const end=Math.min(RANK_CACHE_SIZE,snapshot.total);
      let saved=snapshot.rows.length;
      while(current()&&snapshot.rows.length<end){
        const offset=snapshot.rows.length,step=snapshot.step;
        const offsets=[offset,offset+step].filter(start=>start<end);
        const batches=await Promise.all(offsets.map(read));
        if(!current())return;
        for(const [index,batch] of batches.entries()){
          const start=offsets[index];
          if(batch.changed||batch.expired)return batch;
          if(!append(batch,Math.min(step,snapshot.total-start)))throw Error('Bangumi 排名在缓存更新期间发生变化');
        }
        if(snapshot.rows.length-saved>=250){persist();saved=snapshot.rows.length;}
      }
      if(!current())return;
      if(servingPrevious){
        servingPrevious=false;persist();return true;
      }
      if(snapshot.rows.length!==saved)persist();
    })().catch(()=>{retryAt=now()+RETRY_DELAY;}).finally(()=>{warming=null;});
    return warming;
  }
  return {day,page,warm};
}

module.exports={rankCache,rankDay,defaultRank};
