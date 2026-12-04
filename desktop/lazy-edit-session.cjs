const {randomUUID}=require('node:crypto');

async function sealLocalDraft(ctx,id,before,changes){
  const {create}=require('./app/local-note-history.js');
  const [,owner]=JSON.parse(ctx.account);
  const draft={...before.draft,...changes,client_updated_at:new Date().toISOString()};
  if(Object.hasOwn(changes,'content')){
    const plain=changes.content.replace(/```[\s\S]*?(?:```|$)/g,'').replace(/`[^`]*`/g,'');
    draft.tags=[...new Set(Array.from(plain.matchAll(/(^|\s)#([0-9A-Za-z\uac00-\ud7a3_-]+)/g),match=>match[2]))].join(',');
  }
  let staged;
  const model=create({initial:{schema_version:1,contexts:{[ctx.account]:{notes:{[id]:before}}}},
    context:()=>({url:'',owner,device:ctx.device,enabled:true,online:false}),
    request(){throw Error('로컬 이력은 서버를 호출하지 않습니다.');},
    write:async snapshot=>{staged=snapshot.contexts[ctx.account].notes[id];}});
  await model.edit(draft);
  await model.seal(id);
  await model.localIdle();
  if(!staged||model.failure()||staged.revisions.length!==before.revisions.length+1)
    throw Error('로컬 메모의 수정 판본을 확인하지 못했습니다.');
  return staged;
}

function createLazyEditSession({binding,catalog,read,selectWindow,writeWindow,currentStamp,query}){
  const sessions=new WeakMap();
  const fail=()=>Error('선택한 메모의 저장 기준을 다시 확인해 주세요.');
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const local=ctx=>ctx.autoSync===false&&JSON.parse(ctx.account)[0]==='';
  function persist(sender,item,id,next){
    const {opened}=item.prepared;
    const receipt=writeWindow(sender,{account:item.ctx.account,id,revision:opened.revision,expected:opened.entry,next});
    const stamp=receipt?.catalogStamp;
    if(!stamp||currentStamp(item.ctx.account)!==stamp)throw fail();
    const view=read({account:item.ctx.account,id,stamp});
    const renewed=randomUUID();
    sessions.set(sender,{ctx:item.ctx,id,stamp,view,lease:renewed});
    return {lease:renewed,stamp};
  }
  return {
    reset(sender){sessions.delete(sender);},
    catalog(){return catalog(binding().account);},
    query(_sender,{stamp,mode,id,text,scope,sort,untitled}){
      return query({account:binding().account,stamp,mode,id,text,scope,sort,untitled});
    },
    read(sender,{id,stamp}){
      const ctx=binding();
      const view=read({account:ctx.account,id,stamp});
      const lease=randomUUID();
      sessions.set(sender,{ctx,id,stamp,lease,view});
      return {id,title:view.title,content:view.content,readOnly:view.readOnly,lease};
    },
    prepare(sender,{id,lease,changes}){
      const item=sessions.get(sender);
      const keys=Object.keys(changes||{});
      if(!item||item.id!==id||item.lease!==lease||item.view.readOnly||item.prepared||!same(item.ctx,binding())
        ||!keys.length||keys.some(key=>!['title','content'].includes(key)||typeof changes[key]!=='string'))throw fail();
      const view=item.view;
      if(keys.every(key=>changes[key]===view[key])){
        if(currentStamp(item.ctx.account)!==item.stamp)throw fail();
        return {unchanged:true};
      }
      const opened=selectWindow(sender,{account:item.ctx.account,id,stamp:view.journalStamp});
      if(opened.catalogStamp!==item.stamp||opened.entry.draft.title!==view.title||opened.entry.draft.content!==view.content||opened.entry.conflict)throw fail();
      if(local(item.ctx)&&opened.entry.localOnly!==true)throw fail();
      item.prepared={opened,changes:structuredClone(changes)};
      if(local(item.ctx))return {localSeal:true};
      return {account:item.ctx.account,device:item.ctx.device,entry:opened.entry};
    },
    commit(sender,{id,lease,next},active=()=>true){
      const item=sessions.get(sender);
      if(!active()||!item?.prepared||item.id!==id||item.lease!==lease||!same(item.ctx,binding()))throw fail();
      const {opened,changes}=item.prepared, before=opened.entry;
      if(local(item.ctx)){
        if(next!==undefined)throw fail();
        // Consume the lease before preparing a transaction whose acknowledgement may be lost.
        sessions.delete(sender);
        return sealLocalDraft(item.ctx,id,before,changes).then(value=>{
          if(!active()||sessions.has(sender)||!same(item.ctx,binding()))throw fail();
          return persist(sender,item,id,value);
        });
      }
      const stripDraft=({title,content,tags,client_updated_at,...rest})=>rest;
      const stripEntry=({draft,edit_generation,dirty,...rest})=>rest;
      if(!next?.draft||!same(stripEntry(next),stripEntry(before))
        ||!same(stripDraft(next.draft),stripDraft(before.draft))
        ||next.draft.title!==(changes.title??before.draft.title)
        ||next.draft.content!==(changes.content??before.draft.content)
        ||(!Object.hasOwn(changes,'content')&&!same(next.draft.tags,before.draft.tags))
        ||typeof next.draft.client_updated_at!=='string'
        ||next.edit_generation!==(before.edit_generation||0)+1||typeof next.dirty!=='boolean')throw fail();
      // Never reuse a lease after a write attempt with uncertain outcome.
      sessions.delete(sender);
      return persist(sender,item,id,next);
    },
  };
}

module.exports={createLazyEditSession};
