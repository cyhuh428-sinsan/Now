const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const file=require('../document-file.cjs');
const {pullCandidates,applyCurrent}=require('../journal-receive.cjs');

const history='nownote.history.v1',settings='nownote.web.settings.v1',data='nownote.web.v1',owner='alice';
const url='https://notes.invalid',account=JSON.stringify([url,owner]),since='2026-11-28T00:00:00.000000Z';
const row=(id,content)=>({local_id:id,owner_id:owner,note_type:'tree',title:id,content,source:'manual',tags:null,
  parent_local_id:null,level:1,deleted_at:null});
function entry(id,content){
  const note=row(id,content);
  return {raw:note,draft:{...note},base:{crypto_epoch:0,head_version:1,head_revision_id:'local-1',history_generation:1,inventory_revision_ids:['local-1']},
    revisions:[{revision_id:'r1',imported:true,snapshot:{schema_version:1,note}}],receipts:[],outbox:[],conflict:null,dirty:false,
    localOnly:false,replicaSelected:true,needsBaseline:false};
}
const current=(id,content)=>({status:'ok',snapshot:{schema_version:1,note:row(id,content)},head_version:2,head_revision_id:'server-2',
  history_generation:2,inventory_revision_ids:['server-2'],identity_state:'coherent',crypto_epoch:0,protection_state:'legacy',
  replica_count:1,has_replica_variants:false});

function fixture(run,replace={}){
  const profileDirectory=fs.mkdtempSync(path.join(__dirname,'receive-window-'));
  const filename=path.join(profileDirectory,'nownote-desktop-store.json');
  const notes={a:entry('a','old a'),b:{...entry('b','old b'),...replace}};
  const before={schema_version:1,contexts:{[account]:{notes}}};
  const setting={server:{mode:'server',autoSync:true,url,ownerId:owner,deviceId:'desktop',userToken:'synthetic',lastSyncedAt:since}};
  try{
    file.initialize(filename);
    file.writeKey(filename,data,{tree:Object.values(notes).map(({draft})=>({id:draft.local_id,parentId:null,level:1,content:draft.content,children:[]}))},null);
    file.writeKey(filename,history,before,null);file.writeKey(filename,settings,setting,null);
    file.closeAll();file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>true});
    const read=(id='b')=>file.readDesktopReceiveTarget(filename,{account,id,stamp:file.journalCatalogStamp(filename,history,account)});
    run({filename,profileDirectory,read,before,setting});
  }finally{
    file.closeAll();for(const name of fs.readdirSync(profileDirectory))fs.unlinkSync(path.join(profileDirectory,name));
    fs.rmdirSync(profileDirectory);
  }
}

test('valid pull-only responses yield IDs, never advance the cursor or accept another owner, deletes or regressed dates',()=>{
  const payload={pushed_notes:[],pulled_notes:[{owner_id:owner,local_id:'b',note_type:'tree',updated_at:'2026-11-28T00:00:01.123456'}],
    server_time:'2026-11-28T00:00:02'};
  assert.deepEqual(pullCandidates(payload,{owner,since}),{ids:['b'],observedAt:'2026-11-28T00:00:02.000000Z'});
  for(const patch of [{owner_id:'other'},{deleted_at:since},{local_id:'wiki:x'},{updated_at:since},{updated_at:'2026-11-28T00:00:03Z'}]){
    assert.throws(()=>pullCandidates({...payload,pulled_notes:[{...payload.pulled_notes[0],...patch}]},{owner,since}),/응답 범위/);
  }
  assert.throws(()=>pullCandidates({...payload,pushed_notes:[{}]},{owner,since}),/응답 범위/);
  assert.throws(()=>pullCandidates({...payload,pulled_notes:[payload.pulled_notes[0],payload.pulled_notes[0]]},{owner,since}),/응답 범위/);
});

test('scoped receive applies one verified remote current body; restart and duplicate receipt preserve history and cursor',()=>fixture(({filename,profileDirectory,read,before,setting})=>{
  const target=read();assert.equal(target.status,'ready');
  const result=file.writeDesktopReceiveTarget(filename,target,current('b','remote b'));
  assert.equal(result.status,'applied');assert.notEqual(result.stamp,target.snapshot.catalogStamp);
  file.closeAll();file.openProductStore(filename,{profileDirectory});
  const saved=file.readKey(filename,history).contexts[account].notes;
  assert.deepEqual(saved.a,before.contexts[account].notes.a);
  assert.equal(saved.b.draft.content,'remote b');assert.equal(saved.b.raw.content,'remote b');
  assert.deepEqual(saved.b.revisions,before.contexts[account].notes.b.revisions);
  assert.ok(!saved.b.base.snapshot);
  assert.deepEqual(file.readKey(filename,settings),setting);
  const again=read();assert.deepEqual(file.writeDesktopReceiveTarget(filename,again,current('b','remote b')),{status:'unchanged'});
  assert.equal(file.journalCatalogStamp(filename,history,account),again.snapshot.catalogStamp);
}));

test('pending work and changes after selection block remote apply and retain the prior cursor',()=>{
  for(const patch of [{dirty:true},{outbox:[{sent:true,body:{mutation_id:'held'}}]},{localOnly:true}]){
    fixture(({filename,read,before,setting})=>{
      assert.deepEqual(read(),{status:'held'});
      assert.deepEqual(file.readKey(filename,history),before);assert.deepEqual(file.readKey(filename,settings),setting);
    },patch);
  }
  fixture(({filename,read,before,setting})=>{
    const target=read(),changed=structuredClone(before);
    changed.contexts[account].notes.b.draft.content='local edit';
    file.writeKey(filename,history,changed,before);
    assert.throws(()=>file.writeDesktopReceiveTarget(filename,target,current('b','remote b')),/변경되었습니다/);
    assert.deepEqual(file.readKey(filename,history),changed);assert.deepEqual(file.readKey(filename,settings),setting);
  });
});

test('foreign, older, conflicting, protected and moved heads cannot replace the selected memo',()=>{
  const remote=current('b','remote b'),old=entry('b','old b');
  for(const patch of [{crypto_epoch:1},{replica_count:2},{head_version:0},{history_generation:0},
    {snapshot:{schema_version:1,note:{...remote.snapshot.note,owner_id:'other'}}},
    {snapshot:{schema_version:1,note:{...remote.snapshot.note,parent_local_id:'a'}}},
    {snapshot:{schema_version:1,note:{...remote.snapshot.note,content:'NOW_ENCRYPTED_sample'}}}])
    assert.deepEqual(applyCurrent(old,{...remote,...patch},{owner,id:'b'}),{status:'held'});
});
