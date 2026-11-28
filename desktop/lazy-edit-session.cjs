const {randomUUID}=require('node:crypto');

function createLazyEditSession({binding,catalog,read,selectWindow,writeWindow,currentStamp,query}){
  const sessions=new WeakMap();
  const fail=()=>Error('선택한 메모의 저장 기준을 다시 확인해 주세요.');
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  return {
    reset(sender){sessions.delete(sender);},
    catalog(){return catalog(binding().account);},
    query(_sender,{stamp,mode,id,text}){return query({account:binding().account,stamp,mode,id,text});},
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
      item.prepared={opened,changes:structuredClone(changes)};
      return {account:item.ctx.account,device:item.ctx.device,entry:opened.entry};
    },
    commit(sender,{id,lease,next}){
      const item=sessions.get(sender);
      if(!item?.prepared||item.id!==id||item.lease!==lease||!same(item.ctx,binding()))throw fail();
      const {opened,changes}=item.prepared, before=opened.entry;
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
      const receipt=writeWindow(sender,{account:item.ctx.account,id,revision:opened.revision,expected:before,next});
      const stamp=receipt?.catalogStamp;
      if(!stamp||currentStamp(item.ctx.account)!==stamp)throw fail();
      const view=read({account:item.ctx.account,id,stamp});
      const renewed=randomUUID();
      sessions.set(sender,{ctx:item.ctx,id,stamp,view,lease:renewed});
      return {lease:renewed,stamp};
    },
  };
}

module.exports={createLazyEditSession};
