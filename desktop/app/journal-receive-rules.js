(() => {
  'use strict';
  const meaning=['note_type','title','content','parent_local_id','level','tags','source','deleted_at'];
  const supportedNote=id=>typeof id==='string'&&id.length>0&&id.length<=120&&!/^wiki(?:[-:]|$)/.test(id);
  const sameMeaning=(a,b)=>meaning.every(field=>(a?.[field]??null)===(b?.[field]??null));

  function clean(entry){
    return entry?.base?.crypto_epoch===0&&entry.dirty===false&&entry.replicaSelected===true
      &&!entry.localOnly&&!entry.conflict&&!entry.needsBaseline&&Array.isArray(entry.outbox)&&!entry.outbox.length
      &&Array.isArray(entry.revisions)&&entry.revisions.every(row=>row.imported===true)
      &&sameMeaning(entry.raw,entry.draft);
  }

  function applyCurrent(entry,remote,{owner,id}){
    const held={status:'held'};
    if(!clean(entry))return held;
    const note=remote?.snapshot?.note,base=entry.base;
    if(!supportedNote(id)||remote?.status!=='ok'||remote.snapshot?.schema_version!==1||remote.identity_state!=='coherent'
      ||remote.protection_state!=='legacy'||remote.crypto_epoch!==0||remote.replica_count!==1||remote.has_replica_variants!==false
      ||remote.crypto_transition!==undefined||note?.owner_id!==owner||note.local_id!==id||note.note_type!=='tree'||note.deleted_at!==null
      ||typeof note.title!=='string'||note.title.length>240||typeof note.content!=='string'||note.content.startsWith('NOW_ENCRYPTED_')
      ||String(note.source||'').startsWith('wiki')||note.parent_local_id!==entry.draft.parent_local_id||note.level!==entry.draft.level
      ||!Number.isSafeInteger(note.level)||note.level<1||note.level>3)return held;
    if(typeof remote.head_revision_id!=='string'||!remote.head_revision_id||!Array.isArray(remote.inventory_revision_ids)
      ||remote.inventory_revision_ids.length!==1||remote.inventory_revision_ids[0]!==remote.head_revision_id
      ||!Number.isSafeInteger(base.head_version)||!Number.isSafeInteger(base.history_generation)
      ||!Number.isSafeInteger(remote.head_version)||!Number.isSafeInteger(remote.history_generation)
      ||remote.head_version<base.head_version||remote.history_generation<base.history_generation)return held;
    if(remote.head_version===base.head_version){
      return remote.history_generation===base.history_generation&&remote.head_revision_id===base.head_revision_id
        &&Array.isArray(base.inventory_revision_ids)&&base.inventory_revision_ids.length===1
        &&base.inventory_revision_ids[0]===remote.head_revision_id&&sameMeaning(note,entry.raw)?{status:'unchanged'}:held;
    }
    if(remote.history_generation<=base.history_generation||remote.head_revision_id===base.head_revision_id)return held;
    const nextBase=Object.fromEntries(['head_version','head_revision_id','history_generation','inventory_revision_ids','replica_count',
      'identity_state','protection_state','crypto_epoch','has_replica_variants'].map(key=>[key,structuredClone(remote[key])]));
    return {status:'ready',next:{...entry,raw:structuredClone(note),draft:structuredClone(note),base:nextBase}};
  }
  const api={supportedNote,clean,applyCurrent};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(typeof window!=='undefined')window.NowJournalReceiveRules=api;
})();
