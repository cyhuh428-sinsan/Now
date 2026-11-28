const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const {DatabaseSync}=require('node:sqlite');
const file=require('../document-file.cjs');
const {createDocumentStore}=require('../document-store.cjs');
const {createHistorySession}=require('../history-session.cjs');

const KEY='nownote.history.v1',SETTINGS='nownote.web.settings.v1';
const journal={schema_version:1,contexts:{},fixture:{revisions:[{id:'r1',content:'saved revision'}]}};

function withProfile(run,history=journal){
  const profileDirectory=fs.mkdtempSync(path.join(__dirname,'product-token-'));
  const filename=path.join(profileDirectory,'nownote-desktop-store.json');
  const original=Buffer.from(JSON.stringify({version:1,updatedAt:null,values:{[KEY]:history,[SETTINGS]:{theme:'dark'}}}));
  try{
    fs.writeFileSync(filename,original);
    file.initialize(filename,{approveLegacy:()=>true});file.closeAll();
    run({filename,original,profileDirectory,dbName:filename+'.sqlite',retained:filename+'.original-v1.json'});
  }finally{
    file.closeAll();
    for(const name of fs.readdirSync(profileDirectory))fs.unlinkSync(path.join(profileDirectory,name));
    fs.rmdirSync(profileDirectory);
  }
}

function inspection(dbName){
  const db=new DatabaseSync(dbName,{readOnly:true});
  try{return {version:db.prepare('PRAGMA user_version').get().user_version,
    rows:db.prepare('SELECT * FROM documents ORDER BY scope,id').all(),
    revisions:db.prepare('SELECT * FROM revisions ORDER BY scope,id,seq').all()};}
  finally{db.close();}
}

test('product startup stays on v1 on cancellation, migrates only on approval, and reopens v2 without another prompt',()=>{
  withProfile(({filename,profileDirectory,dbName,original,retained})=>{
    const prior=inspection(dbName),marker=fs.readFileSync(filename);
    assert.equal(prior.version,1);
    assert.equal(file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>false}),1);
    assert.deepEqual(inspection(dbName),prior);file.closeAll();
    assert.equal(file.openProductStore(filename,{profileDirectory,approveUpgrade:evidence=>{
      assert.deepEqual(evidence,{filename:dbName,from:1,to:2});return true;
    }}),2);
    assert.deepEqual(inspection(dbName),{...prior,version:2});
    assert.deepEqual(fs.readFileSync(retained),original);assert.deepEqual(fs.readFileSync(filename),marker);
    file.closeAll();
    assert.throws(()=>createDocumentStore(dbName),/Unsupported document store version/);
    assert.deepEqual(inspection(dbName),{...prior,version:2});
    assert.equal(file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>assert.fail('unexpected repeat approval')}),2);
    assert.deepEqual(file.readKey(filename,KEY),journal);
  });
});

test('the product history session rejects a stale v2 receipt and only writes after reopening',()=>{
  withProfile(({filename,profileDirectory,dbName})=>{
    file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>true});
    const first=createHistorySession(()=>filename),other=createHistorySession(()=>filename),sender={};
    const opened=first.open(sender),before=file.readKey(filename,SETTINGS);
    other.writeCompanion({},SETTINGS,{theme:'light'},before);
    const checkpoint=inspection(dbName),edited={...journal,fixture:{revisions:[...journal.fixture.revisions,{id:'r2',content:'new revision'}]}};
    assert.throws(()=>first.full(sender,{revision:opened.revision,next:edited}),/token changed/);
    assert.deepEqual(inspection(dbName),checkpoint);
    const fresh=first.open(sender),saved=first.full(sender,{revision:fresh.revision,next:edited});
    assert.ok(saved.revision);
    file.closeAll();file.openProductStore(filename,{profileDirectory});
    assert.deepEqual(file.readKey(filename,KEY),edited);
  });
});

test('v2 selected memo saves through a main-owned token without replacing hidden revisions',()=>{
  const account=JSON.stringify(['https://qa.invalid','alice']),id='memo';
  const note={owner_id:'alice',local_id:id,note_type:'tree',source:'manual',content:'before'};
  const revisions=[0,1,2].map(i=>({revision_id:'r'+i,imported:true,snapshot:{note:{...note,content:'revision '+i}}}));
  const entry={raw:note,draft:{...note},base:{crypto_epoch:0,inventory_revision_ids:[],head_revision_id:'r2'},revisions,
    outbox:[],receipts:[],dirty:false,localOnly:false,replicaSelected:true,needsBaseline:false};
  const initial={schema_version:1,contexts:{[account]:{notes:{[id]:entry}}}};
  withProfile(({filename,profileDirectory,dbName})=>{
    file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>true});
    const svc=createHistorySession(()=>filename),sender={};
    const select=()=>svc.selectWindow(sender,{account,id,stamp:svc.current(sender,account).stamp});
    const save=selected=>{
      assert.equal(selected.entry.revisions.length,1);assert.equal(selected.token,undefined);
      const next=structuredClone(selected.entry);next.draft.content='after';next.dirty=true;
      return svc.noteWindow(sender,{revision:selected.revision,account,id,expected:selected.entry,next});
    };
    const stale=select();svc.writeCompanion({},SETTINGS,{theme:'light'},{theme:'dark'});
    const checkpoint=inspection(dbName);
    assert.throws(()=>save(stale),/token changed/);assert.deepEqual(inspection(dbName),checkpoint);
    const sameWindow=select();
    svc.writeCompanion(sender,SETTINGS,{theme:'system'},{theme:'light'});
    assert.ok(save(sameWindow).revision);
    const library='nownote.library.v1',afterSettings=select();
    const beforeSync=file.readKey(filename,library);
    // Background library sync used the generic writer, which advances $file without renewing this window.
    file.writeKey(filename,library,{schema_version:1,contexts:{}},beforeSync);
    assert.throws(()=>save(afterSettings),/Document journal token changed/);
    const beforeLibraryWrite=select(),libraryBefore=file.readKey(filename,library);
    svc.writeCompanion(sender,library,{...libraryBefore,contexts:{qa:{}}},libraryBefore);
    assert.ok(save(beforeLibraryWrite).revision);
    const beforeGuardedSettings=select(),settingsBefore=file.readKey(filename,SETTINGS);
    svc.saveSettings(sender,{stamp:beforeGuardedSettings.stamp,expected:settingsBefore,next:{...settingsBefore,fontSize:'small'}});
    assert.ok(save(beforeGuardedSettings).revision);
    const beforeAnotherWindow=select(),currentLibrary=file.readKey(filename,library);
    svc.writeCompanion({},library,{...currentLibrary,contexts:{other:{}}},currentLibrary);
    assert.throws(()=>save(beforeAnotherWindow),/Document journal token changed/);
    const saved=file.readKey(filename,KEY).contexts[account].notes[id];
    assert.equal(saved.draft.content,'after');assert.deepEqual(saved.revisions,revisions);
  },initial);
});

test('a changed retained original or unfinished protection prevents product migration before approval',()=>{
  withProfile(({filename,profileDirectory,dbName,retained})=>{
    const before=inspection(dbName);fs.appendFileSync(retained,' ');
    const changed=fs.readFileSync(retained);
    const warnings=[];
    assert.equal(file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>assert.fail('unsafe approval'),onUpgradeBlocked:message=>warnings.push(message)}),1);
    assert.match(warnings[0],/보존 원본/);
    assert.deepEqual(inspection(dbName),before);assert.deepEqual(fs.readFileSync(retained),changed);
  });
  withProfile(({filename,profileDirectory,dbName})=>{
    const awaiting={...journal,protection_operations:{pending:{phase:'applying'}}};
    file.initialize(filename);file.writeKey(filename,KEY,awaiting,journal);file.closeAll();
    const before=inspection(dbName);
    const warnings=[];
    assert.equal(file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>assert.fail('unsafe approval'),onUpgradeBlocked:message=>warnings.push(message)}),1);
    assert.match(warnings[0],/보호 전환/);
    assert.deepEqual(inspection(dbName),before);
  });
});
