'use strict';
const fs=require('node:fs/promises'),path=require('node:path');
async function withMediaLock(renameDirectory,callback,{timeout=600000}={}){
  const folder=path.join(renameDirectory,'.media-write-lock'),owner=path.join(folder,'owner.json'),start=Date.now();await fs.mkdir(renameDirectory,{recursive:true});
  for(;;){try{await fs.mkdir(folder);try{await fs.writeFile(owner,JSON.stringify({pid:process.pid}),{flag:'wx'});}catch(e){await fs.rmdir(folder).catch(()=>{});throw e;}break;}catch(e){if(e.code!=='EEXIST')throw e;
      let stale=false;try{const data=JSON.parse(await fs.readFile(owner,'utf8'));try{process.kill(data.pid,0);}catch(check){if(check.code==='ESRCH')stale=true;}}catch(read){if(read.code==='ENOENT')try{stale=Date.now()-(await fs.stat(folder)).mtimeMs>5000;}catch{}}
      if(stale){await fs.unlink(owner).catch(()=>{});await fs.rmdir(folder).catch(()=>{});continue;}if(Date.now()-start>timeout)throw Error('其他整理操作仍在进行，请稍后重试');await new Promise(resolve=>setTimeout(resolve,100));
    }}
  try{return await callback();}finally{await fs.unlink(owner);await fs.rmdir(folder);}
}
module.exports={withMediaLock};
