'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {create}=require('../js/app-dialog.cjs');

class Element {
  constructor(tag,cls='',text=''){this.tag=tag;this.className=cls;this.textContent=text;this.children=[];}
  append(...items){this.children.push(...items);}
  appendChild(item){this.children.push(item);return item;}
  setAttribute(name,value){this[name]=value;}
  showModal(){this.open=true;}
  close(){this.open=false;this.onclose?.();}
  remove(){this.removed=true;}
}

test('danger dialogs use one warning sound and resolve through their themed controls',async()=>{
  const body=new Element('body'),document={body},node=(...args)=>new Element(...args);
  const button=(label,action,cls)=>Object.assign(new Element('button',cls,label),{onclick:action});
  let beeps=0;
  const dialogs=create({node,button,document,beep:()=>beeps++});
  const result=dialogs.choose({title:'删除？',detail:'将删除关联内容。',buttons:[
    {label:'取消',value:false,kind:'quiet',cancel:true,autofocus:true},
    {label:'删除',value:true,kind:'danger'}
  ]});
  const dialog=body.children[0],actions=dialog.children[2];
  assert.equal(beeps,1);
  assert.equal(dialog.open,true);
  actions.children[0].onclick();
  assert.equal(await result,false);
  assert.equal(dialog.removed,true);
});

test('discarding unsaved settings can stay silent while retaining danger hierarchy',async()=>{
  const body=new Element('body'),document={body},node=(...args)=>new Element(...args);
  const button=(label,action,cls)=>Object.assign(new Element('button',cls,label),{onclick:action});let beeps=0;
  const dialogs=create({node,button,document,beep:()=>beeps++});
  const result=dialogs.confirm({title:'放弃未保存的修改？',detail:'修改将丢失。',confirmLabel:'放弃修改',danger:true,alert:false});
  const actions=body.children[0].children[2];assert.equal(beeps,0);assert.match(actions.children[1].className,/danger/);
  actions.children[0].onclick();assert.equal(await result,false);
});
