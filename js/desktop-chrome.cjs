'use strict';
// Shared line icons and accessible hints for the compact desktop controls.
const paths={
 search:'<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/>',
 copy:'<rect x="8" y="8" width="12" height="13" rx="2"/><path d="M16 8V3H3v13h5"/>',
 download:'<path d="M12 3v12m-5-5 5 5 5-5M4 16v5h16v-5"/>',
 star:'<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>',
 starSelected:'<path fill="currentColor" d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z"/>',
 collection:'<rect x="7" y="7" width="14" height="14" rx="2"/><path d="M17 7V3H3v14h4m5-6 5 3-5 3z"/>',
 locate:'<circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/><path d="M12 2v4m0 12v4M2 12h4m12 0h4"/>',
 add:'<path d="M12 4v16M4 12h16"/>',
 down:'<path d="m6 9 6 6 6-6"/>',
 up:'<path d="m6 15 6-6 6 6"/>',
 clearRecord:'<path d="M6 3h8l4 4v4M14 3v5h4M6 3v18h5m4-6 6 6m0-6-6 6"/>',
 refresh:'<path d="M20 7v5h-5M4 17v-5h5"/><path d="M6 7a7 7 0 0 1 12-1l2 3M4 15l2 3a7 7 0 0 0 12-1"/>',
 folder:'<path d="M3 6h6l2 2h10v11H3z"/>',
 file:'<path d="M6 3h8l4 4v14H6zM14 3v5h4M9 13h6m-6 4h6"/>',
 scan:'<path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M7 12h10"/>',
 subtitles:'<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M6 11h5m3 0h4M6 15h3m3 0h6"/>',
 subtitleSearch:'<path d="M18 8V6a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h5M6 9h8m-8 4h3"/><circle cx="16" cy="15" r="4"/><path d="m19 18 3 3"/>',
 edit:'<path d="m15 4 5 5M4 20l5-1L20 8a2 2 0 0 0-5-5L4 14z"/>',
 trash:'<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7"/>',
 close:'<path d="m6 6 12 12M18 6 6 18"/>',
 back:'<path d="m10 5-7 7 7 7M3 12h18"/>',
 next:'<path d="m14 5 7 7-7 7M21 12H3"/>',
 check:'<path d="m5 12 4 4L19 6"/>',
 checks:'<path d="m2 12 4 4L16 6m-5 10 3 3L24 9"/>',
 external:'<path d="M14 3h7v7m0-7L10 14M9 3H3v18h18v-6"/>',
 settings:'<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="3"/><circle cx="15" cy="17" r="3"/>',
 spark:'<path d="m12 3 2.3 6.7L21 12l-6.7 2.3L12 21l-2.3-6.7L3 12l6.7-2.3z"/>',
 save:'<path d="M4 3h13l4 4v14H3V3zM7 3v6h9V3M7 21v-8h10v8"/>',
 play:'<path d="m8 4 12 8-12 8z"/>',
 pause:'<path d="M9 5v14m6-14v14"/>',
 clock:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
 comments:'<path d="M4 4h16v12H9l-5 4zM8 8h8m-8 4h5"/>',
 undo:'<path d="M4 4v6h6M4 10a8 8 0 1 1 1 8"/>',
 grid:'<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
 list:'<path d="M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1"/>',
 size:'<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6m-6 8h6"/>',
 archive:'<path d="M3 4h18v5H3zM5 9v12h14V9M9 13h6"/>',
 history:'<path d="M3 5v5h5M3 10a9 9 0 1 1 1 8m8-12v6l4 2"/>',
 skip:'<circle cx="12" cy="12" r="9"/><path d="M8 12h8"/>',
 selectAll:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="m8 12 3 3 5-6"/>',
 deselect:'<rect x="4" y="4" width="16" height="16" rx="2"/><path d="M8 12h8"/>',
 eye:'<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
 cinema:'<rect x="3" y="4" width="18" height="14" rx="2"/><path d="M8 21h8m-4-3v3m-2-13 5 3-5 3z"/>',
 validate:'<path d="M14 3H5v18h14V8l-5-5Zm0 0v5h5M8 14l3 3 5-6"/>',
 review:'<path d="M9 4H5v17h14V4h-4M9 3h6v4H9zM8 14l3 3 5-6"/>',
 inbox:'<path d="m3 14 3-9h12l3 9v6H3zM3 14h5l2 3h4l2-3h5"/>',
 compressed:'<path d="M14 3H5v18h14V8l-5-5Zm0 0v5h5M10 3v2m0 3v2m0 3v2m0 3v1m2-14v2m0 3v2m0 3v2"/>',
 extras:'<rect x="3" y="5" width="14" height="14" rx="2"/><path d="m7 9 5 3-5 3zM21 8v8m-2-4h4"/>',
 replace:'<path d="M3 7h17m-4-4 4 4-4 4M21 17H4m4-4-4 4 4 4"/>',
 import:'<path d="M3 14v7h18v-7M12 3v12m-4-4 4 4 4-4"/>',
 magnet:'<path d="M5 3v9a7 7 0 0 0 14 0V3h-5v9a2 2 0 0 1-4 0V3H5Zm0 5h5m4 0h5"/>',
 // Original outline from assets/qbittorrent.svg, scaled to the shared icon grid.
 qbit:'<g transform="scale(.09375)" fill="currentColor" stroke="none"><path d="M 128 24 C 70.65625 24 24 70.65625 24 128 C 24 185.34375 70.65625 232 128 232 C 185.34375 232 232 185.34375 232 128 C 232 70.65625 185.34375 24 128 24 Z M 128 40 C 176.695312 40 216 79.304688 216 128 C 216 176.695312 176.695312 216 128 216 C 79.304688 216 40 176.695312 40 128 C 40 79.304688 79.304688 40 128 40 Z M 136 64 L 136 168 L 144 168 L 147.734375 160.515625 C 153.28125 165.117188 160.289062 168 168 168 C 185.578125 168 200 153.578125 200 136 L 200 120 C 200 102.421875 185.578125 88 168 88 C 162.15625 88 156.734375 89.710938 152 92.484375 L 152 64 Z M 88 88 C 70.421875 88 56 102.421875 56 120 L 56 136 C 56 153.578125 70.421875 168 88 168 C 93.84375 168 99.265625 166.289062 104 163.515625 L 104 192 L 120 192 L 120 88 L 112 88 L 108.265625 95.484375 C 102.71875 90.882812 95.710938 88 88 88 Z M 88 104 C 96.933594 104 104 111.066406 104 120 L 104 136 C 104 144.933594 96.933594 152 88 152 C 79.066406 152 72 144.933594 72 136 L 72 120 C 72 111.066406 79.066406 104 88 104 Z M 168 104 C 176.933594 104 184 111.066406 184 120 L 184 136 C 184 144.933594 176.933594 152 168 152 C 159.066406 152 152 144.933594 152 136 L 152 120 C 152 111.066406 159.066406 104 168 104 Z M 168 104 "/></g>',
 drive115:'<path d="M3 9 5 7v10M8.5 9l2-2v10M21 7h-6v5h3.5a2.5 2.5 0 0 1 0 5H15"/>',
 pikpak:'<path d="M4 8 12 4l8 4v9l-8 4-8-4zM4 8l8 4 8-4m-8 4v9M8 6l8 4v4"/>',
 organize:'<path d="M3 7h7l2 2h9v12H3zM15 2v10m-3-3 3 3 3-3"/>',
 folderMove:'<path d="M3 7h7l2 2h9v12H3zM7 15h10m-3-3 3 3-3 3"/>',
 library:'<path d="M3 3h5v18H3zM8 3h5v18H8zM15 4l4-1 4 17-4 1zM3 7h10m-10 10h10"/>',
 compass:'<circle cx="12" cy="12" r="9"/><path d="m16 8-2.5 5.5L8 16l2.5-5.5z"/>',
 warning:'<path d="m12 3 10 18H2L12 3ZM12 9v5m0 3v1"/>',
 photo:'<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="2"/><path d="m5 17 4-4 3 3 2-2 5 3"/>'
};
function icon(document,name){const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');svg.setAttribute('class','ui-icon');svg.setAttribute('viewBox','0 0 24 24');svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','1.6');svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');svg.setAttribute('aria-hidden','true');svg.innerHTML=paths[name]||paths.file;return svg;}
function actionStyle(text){
 const label=String(text).trim();
 if(/^(设为默认发布组|默认发布组)$/.test(label))return [label==='默认发布组'?'starSelected':'star',true];
 if(/^(设为合集|合集设置 \/ 重命名)$/.test(label))return ['collection',true];
 if(label==='打开文件')return ['external',true];
 if(label==='定位')return ['locate',true];
 if(label==='删除文件')return ['trash',true];
 if(label==='清理本地媒体')return ['trash',true];
 if(/^(清除记录|清除本番记录|清除全部异常记录|删除记录|确认仅删除记录)$/.test(label))return ['clearRecord',true];
 if(/^(重试|重试核对|刷新删除清单)$/.test(label))return ['refresh',true];
 if(label==='添加归属')return ['add',true];
 if(label==='载入作品')return ['import',true];
 if(label==='预览条目目录迁移')return ['folderMove',true];
 if(label==='查看整理任务')return ['list',true];
 if(label==='审核并入库')return ['review',true];
 if(/^(开始识别|重试识别)$/.test(label))return [label==='开始识别'?'scan':'refresh',true];
 if(/^(取消跟踪|清理未添加记录)$/.test(label))return ['clearRecord',true];
 if(label==='连接设置')return ['settings',true];
 if(label==='打开所在目录')return ['folder',true];
 if(label==='确认全部')return ['checks',true];
 if(/^(展开|收起)$/.test(label))return [label==='展开'?'down':'up',true];
 if(/^(?:(?:↻\s*)?刷新(?:任务)?|检查文件中…)$/.test(label))return ['refresh',true];
 if(/^(?:←\s*)?返回/.test(label))return ['back',true];
 if(label==='关闭')return ['close',true];
 if(/^(取消选择|清空)$/.test(label))return ['deselect',true];
 if(/^(上一页|下一页)$/.test(label))return [label==='上一页'?'back':'next',true];
 if(/^(检测全库字幕|检测本剧字幕|重新检测|正在检测…|检测字幕 \d+\/\d+)/.test(label))return ['scan',true];
 if(/^(打开.*文件夹|选择(?:字幕|链接)?目录)$/.test(label))return ['folder',true];
 if(/^选择.*文件/.test(label))return ['file',true];
 if(/^(修改识别信息|编辑信息)$/.test(label))return ['edit',true];
 if(/^删除记录/.test(label))return ['trash',true];
 if(/^重新识别/.test(label))return ['refresh',true];
 if(/^(放弃此方案|取消本次重新识别)$/.test(label))return ['close',true];
 if(label==='找资源')return ['search',true];
 if(label==='找字幕')return ['subtitleSearch',true];
 if(label==='添加字幕版本')return ['add',true];
  if(['从已有版本复用字幕','从已有视频版本复用字幕'].includes(label))return ['copy',true];
 if(['替换字幕版本','替换外挂字幕'].includes(label))return ['replace',true];
 if(['移除字幕版本','移除外挂字幕'].includes(label))return ['trash',true];
 if(label==='查看字幕文件')return ['list',true];
 if(label==='应用字幕后缀')return ['edit',true];
 if(label==='字幕收件箱')return ['inbox',true];
 if(label==='打开下载目录')return ['folder',true];
 if(label==='选择字幕压缩包')return ['compressed',true];
 if(label==='继续导入')return ['next',true];
 if(label==='放弃剩余并清理')return ['trash',true];
 if(label==='重试清理')return ['refresh',true];
 if(label==='恢复字幕操作')return ['undo',true];
 if(label==='整理记录')return ['list',true];
 if(label==='用 qBittorrent 打开')return ['qbit',true];
 if(label==='用 115 下载')return ['drive115',true];
 if(label==='用 PikPak 下载'||label==='切换到 PikPak')return ['pikpak',true];
 if(label==='新增下载目录')return ['add',true];
 if(label==='选择下载目录')return ['folder',true];
 if(label==='移除下载目录')return ['trash',true];
 if(label==='保存 115 授权')return ['save',true];
 if(/^(设为默认下载目录|默认下载目录)$/.test(label))return [label==='默认下载目录'?'starSelected':'star',true];
 if(/^(选择下载文件|调整下载文件)$/.test(label))return ['list',true];
 if(/^(重试下载|重试云下载|刷新云下载状态)$/.test(label))return ['refresh',true];
 if(label==='暂停下载')return ['pause',true];
 if(label==='继续下载')return ['play',true];
 if(label==='切换到 115')return ['drive115',true];
 if(label==='切换到 qBittorrent')return ['qbit',true];
 if(/^(提交到 115|提交到 PikPak|开始下载)$/.test(label))return ['download',false];
 if(label==='复制磁链')return ['copy',true];
 if(/^Bangumi/.test(label))return ['external',true];
 if(/^(导入字幕|导入外挂字幕)$/.test(label))return ['subtitles',true];
 if(label==='结束追番'||label==='结束追番并转正')return ['check',true];
 if(label==='恢复追番')return ['undo',true];
 if(/^(全部标为看过|✓ 已看过|✓ 看过)$/.test(label))return ['eye',true];
 if(/^整理设置$/.test(label))return ['settings',true];
 if(/^整理任务$/.test(label))return ['list',false,'任务'];
 if(/^审核文件方案$/.test(label))return ['review',false,'核对方案'];
 if(/^识别并预览$/.test(label))return ['scan',false,'识别'];
 if(/^确认映射$|^已确认$/.test(label))return ['check',true];
 if(/^更新检查$/.test(label))return ['validate',true];
 if(/^AI (辅助映射|后台识别中)/.test(label))return ['spark',false,label.includes('后台')?'识别中…':'AI 映射'];
 if(/^(?:▶\s*)?(播放|继续播放)$/.test(label))return ['play',true];
 if(label==='鉴赏')return ['cinema',true];
 if(/^评论(?: ↗)?$/.test(label))return ['comments',true];
 if(/^看过$/.test(label))return ['eye',true];
 if(/^撤销已看$/.test(label))return ['undo',true];
 if(/^看到这里$/.test(label))return ['checks',true];
 if(/^确认并导入/.test(label))return ['import',false];
 if(/^保存/.test(label))return ['save',false];
 if(/^执行入库/.test(label))return ['archive',false];
 if(/^(匹配预览|重新预览)/.test(label))return ['scan',false,'预览'];
 if(/^全选/.test(label))return ['selectAll',true];
 if(/^查看最近 AI/.test(label))return ['history',true];
 if(/^归为附加/.test(label))return ['extras',true];
 if(label==='取消附加资源')return ['undo',true];
 if(/^跳过选中/.test(label))return ['skip',true];
 if(label==='跳过此视频及关联字幕')return ['skip',true];
 if(label==='恢复此视频及关联字幕')return ['undo',true];
 return null;
}
function decorateButton(el,text){const style=actionStyle(text);if(!style)return el;const [name,only,short]=style;const document=el.ownerDocument;el.dataset.uiIcon=name;if(only)el.dataset.iconOnly='';else delete el.dataset.iconOnly;el.setAttribute('aria-label',text);const conciseTooltip={'鉴赏':'拉片','看到这里':'看到'}[text];if(conciseTooltip)el.dataset.tooltip=conciseTooltip;const label=document.createElement('span');label.className='control-label';label.textContent=short||text;el.replaceChildren(icon(document,name),label);return el;}
function install({document,window}){
 const tooltip=document.createElement('div');tooltip.className='control-tooltip';tooltip.id='control-tooltip';tooltip.setAttribute('role','tooltip');tooltip.hidden=true;document.body.appendChild(tooltip);let active=null,timer=0,previousDescription=null;
 const migratedTitles=new WeakMap();
 function migrateTitle(el){if(!el.hasAttribute('title'))return;const text=el.getAttribute('title');if(text)el.dataset.tooltip=text;else if(el.dataset.tooltip===migratedTitles.get(el))delete el.dataset.tooltip;migratedTitles.set(el,text);el.removeAttribute('title');}
 function migrateTree(el){if(el.nodeType!==1)return;migrateTitle(el);for(const child of el.querySelectorAll('[title]'))migrateTitle(child);}
 function hide(){window.clearTimeout(timer);if(active){if(previousDescription)active.setAttribute('aria-describedby',previousDescription);else active.removeAttribute('aria-describedby');}active=null;previousDescription=null;tooltip.hidden=true;}
 function show(control,immediate=false){hide();if(!control)return;active=control;previousDescription=control.getAttribute('aria-describedby');timer=window.setTimeout(()=>{if(!control.isConnected)return;const label=control.dataset.tooltip||control.getAttribute('aria-label');if(!label)return;tooltip.textContent=label;tooltip.hidden=false;control.setAttribute('aria-describedby',[previousDescription,tooltip.id].filter(Boolean).join(' '));const box=control.getBoundingClientRect(),hint=tooltip.getBoundingClientRect(),rail=control.closest('.sidebar');let left=rail?box.right+12:box.left+(box.width-hint.width)/2,top=rail?box.top+(box.height-hint.height)/2:box.bottom+8;if(top+hint.height>window.innerHeight-8)top=box.top-hint.height-8;tooltip.style.left=Math.max(8,Math.min(left,window.innerWidth-hint.width-8))+'px';tooltip.style.top=Math.max(8,top)+'px';},immediate?0:350);}
 const find=target=>target?.closest?.('[data-icon-only],[data-tooltip],.scroll-float');
 document.addEventListener('pointerover',event=>{const control=find(event.target);if(control&&control!==active)show(control);});
 document.addEventListener('pointerout',event=>{if(active&&!active.contains(event.relatedTarget))hide();});
 document.addEventListener('focusin',event=>show(find(event.target),true));document.addEventListener('focusout',hide);document.addEventListener('pointerdown',hide);document.addEventListener('keydown',event=>{if(event.key==='Escape')hide();});window.addEventListener('blur',hide);document.addEventListener('scroll',hide,true);
 const navigationIcons={organizer:'organize',library:'library',screenshots:'photo',discovery:'compass',resources:'search','subtitle-search':'subtitleSearch',downloads:'download',settings:'settings'};
 for(const nav of document.querySelectorAll('[data-nav]')){nav.setAttribute('aria-label',nav.getAttribute('aria-label')||nav.textContent.replace(/\d+/g,'').trim());nav.dataset.tooltip=nav.getAttribute('aria-label');const name=navigationIcons[nav.dataset.nav],previous=nav.querySelector('svg');if(name&&previous){previous.replaceWith(icon(document,name));nav.dataset.uiIcon=name;}for(const child of [...nav.childNodes])if(child.nodeType===3){const label=document.createElement('span');label.className='nav-label';label.textContent=child.textContent;child.replaceWith(label);}}
 for(const control of document.querySelectorAll('#poster-size-control')){control.dataset.tooltip='海报大小';control.prepend(icon(document,'size'));}
 for(const el of document.querySelectorAll('.header-actions button,#library-back'))decorateButton(el,el.textContent);
 migrateTree(document.body);
 const observer=new window.MutationObserver(records=>{if(active&&!active.isConnected)hide();for(const record of records){const el=record.target;if(record.type==='attributes'){if(el.hasAttribute('title')){migrateTitle(el);if(active===el&&!tooltip.hidden)show(el,true);}continue;}for(const added of record.addedNodes)migrateTree(added);if(el.nodeType===1&&el.matches('button[data-ui-icon]')&&!el.querySelector('svg'))decorateButton(el,el.textContent);}});observer.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['title']});
 return {hide,destroy(){hide();observer.disconnect();tooltip.remove();}};
}
module.exports={icon,actionStyle,decorateButton,install};
