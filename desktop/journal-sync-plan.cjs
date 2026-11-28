const parts=require('./app/document-parts.js');

const unsupported=Object.freeze({status:'unsupported'});
const fields=new Set(['raw','draft','base','revisions','outbox','receipts','conflict','dirty','localOnly','needsBaseline',
  'replicaSelected','edit_generation','completed_outbox','archived_outbox','comparison','error']);

function planAutomaticSync(read,account,{selectedTreeOnly=false}={}){
  try{
    const validated=new Map(),loaded=new Map(),ready=[],held=[];
    function directory(path,type){
      const steps=parts.selectSteps(path,true,validated);
      let step=steps.next();
      while(!step.done){
        if(!loaded.has(step.value))loaded.set(step.value,read(step.value));
        step=steps.next(loaded.get(step.value));
      }
      if(step.value.part?.type!==type)throw Error('Unexpected journal directory');
      return new Map(step.value.part.entries);
    }
    const root=directory([],'object');
    if(root.size!==2||root.get('schema_version')?.value!==1||!root.has('contexts'))return unsupported;
    const contexts=directory(['contexts'],'object');
    if(!contexts.has(account))return {status:'ready',ids:ready,held};
    const bucket=directory(['contexts',account],'object');
    if(bucket.size!==1||!bucket.has('notes'))return unsupported;
    const notesPath=['contexts',account,'notes'];
    for(const id of directory(notesPath,'object').keys()){
      if(/^wiki(?:[-:]|$)/.test(id))return unsupported;
      const path=[...notesPath,id],entry=directory(path,'object');
      if([...entry.keys()].some(key=>!fields.has(key))||['raw','draft','base','outbox','receipts','revisions'].some(k=>!entry.has(k)))return unsupported;
      if(directory([...path,'base'],'object').get('crypto_epoch')?.value!==0)return unsupported;
      for(const field of ['dirty','localOnly','replicaSelected','needsBaseline']){
        if(entry.has(field)&&typeof entry.get(field).value!=='boolean')return unsupported;
      }
      const baseline=entry.get('needsBaseline')?.value===true;
      if(selectedTreeOnly&&baseline){held.push(id);continue;}
      if(!baseline&&(entry.get('localOnly')?.value===true||entry.get('replicaSelected')?.value!==true
        ||entry.has('conflict')&&entry.get('conflict').value!==null))continue;
      const outbox=directory([...path,'outbox'],'array');
      let uncertain=false,hasUnimported=false;
      for(const index of outbox.keys()){
        const op=directory([...path,'outbox',index],'object');
        if(typeof op.get('sent')?.value!=='boolean')return unsupported;
        if(op.get('sent').value)uncertain=true;
      }
      for(const index of directory([...path,'revisions'],'array').keys()){
        const revision=directory([...path,'revisions',index],'object');
        if(!revision.has('snapshot')||revision.has('imported')&&typeof revision.get('imported').value!=='boolean')return unsupported;
        if(revision.get('imported')?.value===true)continue;
        hasUnimported=true;
        if(revision.has('import_request')&&revision.get('import_request').value!==null)uncertain=true;
      }
      if(uncertain)held.push(id);
      else if(baseline||outbox.size||hasUnimported||entry.get('dirty')?.value===true)ready.push(id);
    }
    return {status:'ready',ids:ready,held};
  }catch{return unsupported;}
}

module.exports={planAutomaticSync};
