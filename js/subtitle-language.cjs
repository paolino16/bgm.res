// Exclude only languages we can positively identify; retain unknown subtitles.
const path=require('node:path');
const chinese=/(?:^|[^a-z])(?:zh(?:[-_]?(?:cn|tw|hk|hans|hant))?|zho|chi|chs|cht|sc|tc|jpsc|jptc|gb|big5|chinese)(?=$|[^a-z])|中文|简体|簡體|繁体|繁體|简中|簡中|繁中|中日|日中|中英|双语|雙語/i;
const foreign=/(?:^|[^a-z])(?:en|eng|english|ja|jpn|jap|japanese|ko|kor|korean|fr|fra|fre|french|de|deu|ger|german|es|spa|spanish|ru|rus|russian|it|ita|pt|por|ar|ara|th|tha|vi|vie|id|ind|ms|msa|may|tr|tur|pl|pol|nl|nld|dut)(?=$|[^a-z])|英语|英語|日语|日語|日本語|韩语|韓語|法语|法語|德语|德語|俄语|俄語/i;
function keepSubtitle(track){const text=[track.language||'',track.title||''].join(' ');return chinese.test(text)||!foreign.test(text);}
function keepExternal(file,video){const name=path.basename(file,path.extname(file)),base=path.basename(video,path.extname(video));const suffix=name.toLowerCase().startsWith(base.toLowerCase())?name.slice(base.length):'';return keepSubtitle({language:suffix});}
function visible(info){if(!info)return info;return {...info,internal:(info.internal||[]).filter(keepSubtitle),external:(info.external||[]).filter(file=>keepExternal(file,info.path||''))};}
module.exports={keepSubtitle,keepExternal,visible};
