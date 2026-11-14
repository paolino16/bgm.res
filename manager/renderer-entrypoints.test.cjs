const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
test('browser renderer component imports resolve relative to desktop.html',()=>{
 const root=path.resolve(__dirname,'..'),source=fs.readFileSync(path.join(root,'js/library-desktop.cjs'),'utf8');
 const references=[...source.matchAll(/require\(['"](\.\/[^'"]+)['"]\)/g)].map(match=>match[1]);
 assert.ok(references.length>10);for(const reference of references)assert.doesNotThrow(()=>require.resolve(path.resolve(root,reference)),reference);
});
test('subtitle directory picker uses the folder icon with accessible label and tooltip behavior',()=>{
 const {actionStyle}=require('../js/desktop-chrome.cjs');assert.deepEqual(actionStyle('选择字幕目录'),['folder',true]);assert.deepEqual(actionStyle('选择目录'),['folder',true]);
 assert.deepEqual(actionStyle('用 qBittorrent 打开'),['qbit',true]);assert.deepEqual(actionStyle('用 115 下载'),['drive115',true]);
 assert.deepEqual(actionStyle('用 PikPak 下载'),['pikpak',true]);assert.deepEqual(actionStyle('切换到 PikPak'),['pikpak',true]);
});
test('media library exposes only the virtual poster grid',()=>{
 const root=path.resolve(__dirname,'..'),html=fs.readFileSync(path.join(root,'desktop.html'),'utf8'),source=fs.readFileSync(path.join(root,'js/library-desktop.cjs'),'utf8');
 assert.doesNotMatch(html,/id="(?:grid|list)-view"|class="view-switch"|列表视图/);
 assert.doesNotMatch(source,/state\.mode|library-list|list-work|library-view/);
 assert.match(source,/library-grid virtual-poster-grid/);
});
test('file problems use a conditional media-library indicator instead of a permanent navigation tab',()=>{
 const root=path.resolve(__dirname,'..'),html=fs.readFileSync(path.join(root,'desktop.html'),'utf8'),source=fs.readFileSync(path.join(root,'js/library-desktop.cjs'),'utf8');
 assert.match(html,/id="library-issues"[^>]+hidden/);assert.doesNotMatch(html,/data-nav="issues" class="nav-item"/);
 assert.match(source,/issueButton\.hidden=!issueCount/);assert.match(source,/if\(invalid\(work\)\.length\)tabEntries\.push/);
});
test('preferences avoid duplicate navigation and use shared setting rows',()=>{
 const root=path.resolve(__dirname,'..'),desktop=fs.readFileSync(path.join(root,'js/library-desktop.cjs'),'utf8'),qbit=fs.readFileSync(path.join(root,'js/qbit-ui.cjs'),'utf8'),subtitles=fs.readFileSync(path.join(root,'js/subtitle-sources-ui.cjs'),'utf8');
 assert.doesNotMatch(desktop,/posterSizeSetting|打开资源整理|renameData/);assert.doesNotMatch(subtitles,/返回字幕搜索/);
 assert.match(qbit,/settings-toggle-row/);assert.match(qbit,/settings-action-row/);assert.match(qbit,/正在测试/);
});
test('screenshot and MPC-HC settings stay above the long service settings',()=>{
 const source=fs.readFileSync(path.resolve(__dirname,'../js/library-desktop.cjs'),'utf8'),start=source.indexOf('function renderSettings'),end=source.indexOf("const storage=node('section','settings-card settings-storage')",start),settings=source.slice(start,end);
 assert.ok(settings.indexOf('截图与 MPC-HC')>0);assert.ok(settings.indexOf('截图与 MPC-HC')<settings.indexOf('resourceUI.settings'));
});
test('task-level deletion warns that screenshots can lose their work entry',()=>{
 const root=path.resolve(__dirname,'..'),organizer=fs.readFileSync(path.join(root,'js/organizer-desktop.cjs'),'utf8'),downloads=fs.readFileSync(path.join(root,'js/resource-search-main.cjs'),'utf8');
 for(const source of [organizer,downloads]){assert.match(source,/任务记录级删除/);assert.match(source,/截图文件不会删除/);assert.match(source,/可能.*作品页/);}
});
test('work details expose media cleanup with protected originals and retained records',()=>{
 const source=fs.readFileSync(path.resolve(__dirname,'../js/library-desktop.cjs'),'utf8');
 assert.match(source,/清理本地媒体/);assert.match(source,/同时回收已登记的原文件/);
 assert.match(source,/作品条目、章节与观看进度、截图、整理记录都会保留/);
 const {actionStyle}=require('../js/desktop-chrome.cjs');assert.deepEqual(actionStyle('清理本地媒体'),['trash',true]);
});
test('global screenshot inbox groups sources and requires a video version',()=>{
 const root=path.resolve(__dirname,'..'),desktop=fs.readFileSync(path.join(root,'js/library-desktop.cjs'),'utf8'),page=fs.readFileSync(path.join(root,'js/screenshot-library-page.cjs'),'utf8');
 assert.match(desktop,/screenshot-library-page\.cjs/);assert.match(desktop,/dataset\.nav='screenshots'/);
 assert.match(page,/待确认收件箱/);assert.match(page,/确认整组归档/);assert.match(page,/视频版本/);assert.match(page,/媒体库没有这部作品/);
});
