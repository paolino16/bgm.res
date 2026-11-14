'use strict';

function create({ipc,node,button,beep=()=>{},document=globalThis.document}) {
  const queue=[];
  let active=false;

  function next() {
    if (active || !queue.length) return;
    active=true;
    const {options,resolve}=queue.shift();
    const dialog=node('dialog','settings-card app-dialog');
    const title=node('h3','',options.title || '请确认');
    title.id='app-dialog-title-'+Math.random().toString(36).slice(2);
    dialog.setAttribute('aria-labelledby',title.id);
    const content=node('div','app-dialog-content');
    content.id='app-dialog-content-'+Math.random().toString(36).slice(2);
    for (const text of String(options.detail || '').split(/\n{2,}/).filter(Boolean))
      content.appendChild(node('p','app-dialog-detail',text));
    if(content.children?.length||content.childElementCount)dialog.setAttribute('aria-describedby',content.id);
    const actions=node('div','organizer-actions app-dialog-actions');
    const choices=Array.isArray(options.buttons)&&options.buttons.length?options.buttons:[
      {label:'取消',value:false,kind:'quiet',autofocus:true},
      {label:'确认',value:true,kind:options.danger?'danger':'primary'}
    ];
    const shouldBeep=options.alert ?? choices.some(choice=>choice.kind==='danger');
    let settled=false;
    const cancel=choices.find(choice=>choice.cancel)?.value ?? choices[0]?.value ?? null;
    const finish=value=>{
      if(settled)return;
      settled=true;
      dialog.close();
      resolve(value);
    };
    for(const choice of choices){
      const control=button(choice.label,()=>finish(choice.value),'button '+(choice.kind||'quiet'));
      if(choice.autofocus)control.autofocus=true;
      actions.appendChild(control);
    }
    dialog.append(title,content,actions);
    dialog.oncancel=event=>{event.preventDefault();finish(cancel);};
    dialog.onclose=()=>{dialog.remove();if(!settled){settled=true;resolve(cancel);}active=false;queueMicrotask(next);};
    document.body.appendChild(dialog);
    if(shouldBeep)try{beep();}catch{}
    dialog.showModal();
  }

  function choose(options) {
    return new Promise(resolve=>{queue.push({options,resolve});next();});
  }

  function confirm({title='请确认',detail='',confirmLabel='确认',danger=false,alert}={}) {
    return choose({title,detail,danger,alert,buttons:[
      {label:'取消',value:false,kind:'quiet',cancel:true,autofocus:true},
      {label:confirmLabel,value:true,kind:danger?'danger':'primary'}
    ]});
  }

  ipc?.on?.('ui:dialog-request',(_event,{id,options})=>{
    choose(options).then(value=>ipc.send('ui:dialog-response',{id,value}));
  });
  return {choose,confirm};
}

module.exports={create};
