const fs=require('node:fs/promises'),path=require('node:path');
async function resolveOriginalFolder({source,file}){
  if(source)try{if((await fs.stat(source)).isFile())return {folder:path.dirname(source),fallback:false};}catch{}
  try{const actual=await fs.realpath(file);if(!(await fs.stat(actual)).isFile())throw Error('not a file');return {folder:path.dirname(actual),fallback:true,warning:'原来源路径已失效，已打开视频实际所在目录：'+path.dirname(actual)};}catch{throw Error('原来源路径与当前视频均不可访问：'+(source||file));}
}
module.exports={resolveOriginalFolder};
