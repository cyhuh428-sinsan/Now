const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const file=require('../document-file.cjs');
const parts=require('../app/document-parts.js');
const {planAutomaticSync}=require('../journal-sync-plan.cjs');
const dispatch=require('../app/automatic-history-sync.js');

const key='nownote.history.v1',account=JSON.stringify(['https://notes.invalid','alice']);
function item(id,changes={}){
  const note={owner_id:'alice',local_id:id,note_type:'tree',source:'manual',content:'synthetic body '+id};
  return {raw:note,draft:{...note},base:{crypto_epoch:0,head_revision_id:'r1'},receipts:[],outbox:[],dirty:false,
    localOnly:false,replicaSelected:true,needsBaseline:false,conflict:null,
    revisions:[{revision_id:'r1',imported:true,snapshot:{note}}],...changes};
}
const pending=(imported=false,importRequest)=>({revision_id:'r2',imported,snapshot:{note:{content:'revision body'}},
  ...(importRequest?{import_request:{body:'previously issued'}}:{})});
const ledger=notes=>({schema_version:1,contexts:{[account]:{notes}}});

test('planner keeps clean bodies out, includes import-only work, and holds uncertain mutations',()=>{
  const before=ledger({clean:item('clean'),fresh:item('fresh',{outbox:[{sent:false,body:{text:'queued'}}]}),
    baseline:item('baseline',{replicaSelected:false,needsBaseline:true}),importOnly:item('importOnly',{revisions:[pending()]}),
    sent:item('sent',{outbox:[{sent:true,body:{text:'sent request'}}]}),
    lostImport:item('lostImport',{revisions:[pending(false,true)]}),local:item('local',{localOnly:true,dirty:true}),
    conflict:item('conflict',{conflict:{local:{content:'conflict body'}},dirty:true})});
  const reads=[],packed=parts.encode(before);
  const result=planAutomaticSync(id=>{reads.push(id);return packed.get(id);},account);
  assert.deepEqual(result,{status:'ready',ids:['fresh','baseline','importOnly'],held:['sent','lostImport']});
  assert.ok(!reads.some(id=>/"(?:raw|draft|snapshot|body|import_request)"/.test(id)),JSON.stringify(reads));
  assert.deepEqual(planAutomaticSync(id=>parts.encode({...before,protection_operations:{}}).get(id),account),{status:'unsupported'});
});

test('a new v2 history generation invalidates a previously rendered automatic plan',()=>{
  const profileDirectory=fs.mkdtempSync(path.join(__dirname,'automatic-plan-'));
  const filename=path.join(profileDirectory,'nownote-desktop-store.json');
  try{
    file.initialize(filename);
    const before=ledger({a:item('a')});file.writeKey(filename,key,before,null);
    file.closeAll();file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>true});
    const stamp=file.readKeyCurrent(filename,key,account).stamp;
    assert.deepEqual(file.automaticSyncPlan(filename,key,{account,stamp}),{status:'ready',stamp,ids:[],held:[]});
    file.writeKey(filename,key,ledger({a:item('a',{dirty:true})}),before);
    assert.deepEqual(file.automaticSyncPlan(filename,key,{account,stamp}),{status:'stale'});
  }finally{
    file.closeAll();for(const name of fs.readdirSync(profileDirectory))fs.unlinkSync(path.join(profileDirectory,name));
    fs.rmdirSync(profileDirectory);
  }
});

test('automatic dispatcher only runs approved batches and leaves held IDs out of network work',async()=>{
  const runs=[],ids=Array.from({length:31},(_,index)=>String(index));
  const history={syncSupported:()=>true,revision:()=>'r',sync:async opts=>{runs.push(opts);return {held:opts?.onlyIds.at(-1)==='30'?['30']:[]};}};
  const opts={history,active:()=>true};
  const held=await dispatch.run({...opts,readPlan:async stamp=>({status:'ready',stamp,ids,held:['uncertain']})});
  assert.deepEqual(held,['uncertain','30']);assert.deepEqual(runs.map(group=>group.onlyIds.length),[30,1]);
  assert.ok(runs.every(group=>group.automatic&&!group.onlyIds.includes('uncertain')));
  await assert.rejects(dispatch.run({...opts,readPlan:async()=>({status:'stale'})}),/동기화 기준/);
  assert.equal(runs.length,2);
  await dispatch.run({...opts,readPlan:async()=>({status:'unsupported'})});assert.equal(runs[2],undefined);
  await dispatch.run({...opts,readPlan:async stamp=>({status:'ready',stamp,ids:[],held:[]})});assert.equal(runs.length,3);
});
