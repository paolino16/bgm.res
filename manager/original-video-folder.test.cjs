const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const {resolveOriginalFolder}=require('../js/original-video-folder.cjs');
test('keeps an accessible original and falls back to the real video when the old source vanished',async t=>{
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'bgm-original-folder-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));const source=path.join(root,'original','old.mkv'),file=path.join(root,'current','video.mkv');await fs.mkdir(path.dirname(source));await fs.mkdir(path.dirname(file));await fs.writeFile(source,'old');await fs.writeFile(file,'video');assert.deepEqual(await resolveOriginalFolder({source,file}),{folder:path.dirname(source),fallback:false});await fs.unlink(source);const result=await resolveOriginalFolder({source,file});assert.equal(result.folder,path.dirname(await fs.realpath(file)));assert.equal(result.fallback,true);assert.match(result.warning,/原来源路径已失效/);
 await fs.unlink(file);await assert.rejects(resolveOriginalFolder({source,file}),/均不可访问/);
});
