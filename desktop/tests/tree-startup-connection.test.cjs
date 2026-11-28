const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const file=require('../document-file.cjs');
const {hydrate}=require('../app/tree-startup-state.js');

const journal='nownote.history.v1',tree='nownote.web.v1',settings='nownote.web.settings.v1';
const server={mode:'server',autoSync:true,ownerId:'alice',deviceId:'desktop',url:'https://notes.invalid',userToken:'synthetic'};
const request={account:JSON.stringify([server.url,server.ownerId]),device:server.deviceId};
const dto={local_id:'a',owner_id:'alice',parent_local_id:null,level:1,note_type:'tree',title:'Alpha',source:'manual',content:'journal body'};
const entry={raw:dto,draft:{...dto},base:{crypto_epoch:0,head_revision_id:'r1',inventory_revision_ids:[]},outbox:[],receipts:[],
  revisions:[],replicaSelected:true,localOnly:false,conflict:null,needsBaseline:false,dirty:false};
const legacy={tree:[{id:'a',parentId:null,level:1,title:'Alpha',content:'old cache',favorite:true,tags:['tag'],children:[]}],
  daily:{'2026-11-27':{content:'keep daily unchanged'}}};

function fixture(run,cache=legacy){
  const profileDirectory=fs.mkdtempSync(path.join(__dirname,'tree-startup-'));
  const filename=path.join(profileDirectory,'nownote-desktop-store.json');
  try{
    file.initialize(filename);
    file.writeKey(filename,tree,cache,null);
    file.writeKey(filename,journal,{schema_version:1,contexts:{[request.account]:{notes:{a:entry}}}},null);
    file.writeKey(filename,settings,{server},null);
    file.closeAll();file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>true});
    run(filename);
  }finally{
    file.closeAll();for(const name of fs.readdirSync(profileDirectory))fs.unlinkSync(path.join(profileDirectory,name));
    fs.rmdirSync(profileDirectory);
  }
}

test('automatic ON startup keeps tree metadata and supplies the body only from the same journal snapshot',()=>fixture(filename=>{
  const projection=file.readDesktopStartup(filename,journal,request);
  assert.equal(projection.status,'ready');
  assert.ok(!Object.hasOwn(projection.data.tree[0],'content'));assert.ok(!JSON.stringify(projection).includes('old cache'));
  assert.deepEqual(projection.data.daily,legacy.daily);
  const current=hydrate(projection,request.account);
  assert.deepEqual(current.data.tree[0],{...legacy.tree[0],content:'journal body'});
  assert.equal(file.readKey(filename,tree).tree[0].content,'old cache');
  const edited=structuredClone(current.data);edited.tree[0].favorite=false;
  file.writeDesktopStartup(filename,edited,projection.grant);
  assert.deepEqual(file.readKey(filename,tree),edited);
  assert.throws(()=>file.writeDesktopStartup(filename,current.data,projection.grant),/변경되었습니다/);
}));

test('startup cache changed after projection, or differs from the journal, is never overwritten',()=>{
  fixture(filename=>{
    const projected=file.readDesktopStartup(filename,journal,request);
    const changed={...legacy,tree:[{...legacy.tree[0],content:'another writer'}]};
    file.writeKey(filename,tree,changed,legacy);
    assert.throws(()=>file.writeDesktopStartup(filename,hydrate(projected,request.account).data,projected.grant),/변경되었습니다/);
    assert.deepEqual(file.readKey(filename,tree),changed);
    assert.deepEqual(file.readDesktopStartup(filename,journal,{...request,device:'different'}),{status:'unsupported'});
  });
  for(const change of [{id:'unmanaged'},{groupSharedReadOnly:true},{content:'NOW_ENCRYPTED_example'}]){
    const cache={...legacy,tree:[{...legacy.tree[0],...change}]};
    fixture(filename=>{
      assert.deepEqual(file.readDesktopStartup(filename,journal,request),{status:'unsupported'});
      assert.deepEqual(file.readKey(filename,tree),cache);
    },cache);
  }
});

test('renderer rejects a partial or wrong-account startup without inserting an empty body',()=>{
  const metadata={id:'a',level:1,parentId:null,children:[]};
  const projection={status:'ready',data:{tree:[metadata]},current:{projection:'journal_current_v1',account:request.account,
    stamp:'jt2:test',supported:true,syncSupported:true,notes:{}}};
  assert.equal(hydrate(projection,request.account),null);assert.equal(hydrate(projection,'wrong'),null);
  assert.equal(Object.hasOwn(metadata,'content'),false);
});
