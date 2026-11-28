const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const test=require('node:test');
const file=require('../document-file.cjs');
const {createLazyEditSession}=require('../lazy-edit-session.cjs');
const {createHistorySession}=require('../history-session.cjs');
const {createSelection}=require('../app/lazy-editor-state.js');

const journalKey='nownote.history.v1',settingsKey='nownote.web.settings.v1',treeKey='nownote.web.v1';
const account=JSON.stringify(['https://notes.invalid','alice']);
function entry(id,title,content){
  const dto={local_id:id,owner_id:'alice',parent_local_id:null,note_type:'tree',title,content,level:1,source:'manual',deleted_at:null};
  return {raw:dto,draft:{...dto},base:{crypto_epoch:0,inventory_revision_ids:[],head_revision_id:'r1'},
    revisions:[{revision_id:'r1',imported:true,snapshot:{note:dto}}],receipts:[],outbox:[],conflict:null,dirty:false,
    localOnly:false,replicaSelected:true,needsBaseline:false};
}
function fixture(run){
  const profileDirectory=fs.mkdtempSync(path.join(__dirname,'selected-notes-'));
  const filename=path.join(profileDirectory,'nownote-desktop-store.json');
  const existing={a:entry('a','First','original'),b:entry('b','Second','unopened needle [[First]]')};
  const tree=Object.values(existing).map(({draft})=>({id:draft.local_id,level:1,title:draft.title,content:draft.content,children:[]}));
  const initial={schema_version:1,contexts:{[account]:{notes:existing}}};
  try{
    file.initialize(filename);
    file.writeKey(filename,treeKey,{tree},null);
    file.writeKey(filename,journalKey,initial,null);
    file.closeAll();file.openProductStore(filename,{profileDirectory,approveUpgrade:()=>true});
    const history=createHistorySession(()=>filename);
    const session=createLazyEditSession({binding:()=>({account,device:'desktop'}),
      catalog:scope=>file.readJournalCatalog(filename,journalKey,scope),
      read:request=>file.readJournalEditor(filename,journalKey,request),
      query:request=>file.queryJournalCatalog(filename,journalKey,request),
      currentStamp:scope=>file.journalCatalogStamp(filename,journalKey,scope),
      selectWindow:(sender,request)=>history.selectWindow(sender,request,{editorOnly:true}),
      writeWindow:(sender,request)=>history.noteWindow(sender,request),
    });
    run({filename,session,initial,tree});
  }finally{
    file.closeAll();
    for(const name of fs.readdirSync(profileDirectory))fs.unlinkSync(path.join(profileDirectory,name));
    fs.rmdirSync(profileDirectory);
  }
}

test('product catalogue carries no body, searches unopened records and writes only a read memo',()=>fixture(({filename,session,initial})=>{
  const catalogue=session.catalog(),stamp=catalogue.stamp,sender={};
  assert.equal(catalogue.status,'ready');assert.deepEqual(catalogue.items.map(item=>item.id),['a','b']);
  assert.ok(catalogue.items.every(item=>!Object.hasOwn(item,'content')));
  assert.deepEqual(session.query(sender,{mode:'body',text:'needle',stamp}).items.map(item=>item.id),['b']);
  assert.deepEqual(session.query(sender,{mode:'backlinks',id:'a',stamp}).items.map(item=>item.id),['b']);
  assert.throws(()=>session.prepare(sender,{id:'a',lease:'none',changes:{content:''}}),/저장 기준/);
  const selected=session.read(sender,{id:'a',stamp});assert.equal(selected.content,'original');
  assert.throws(()=>session.prepare(sender,{id:'b',lease:selected.lease,changes:{content:''}}),/저장 기준/);
  const {entry}=session.prepare(sender,{id:'a',lease:selected.lease,changes:{content:'after'}});
  const next={...entry,edit_generation:1,dirty:true,draft:{...entry.draft,content:'after',client_updated_at:'2026-11-27T00:00:00Z'}};
  const saved=session.commit(sender,{id:'a',lease:selected.lease,next});assert.notEqual(stamp,saved.stamp);
  assert.throws(()=>session.commit(sender,{id:'a',lease:selected.lease,next}),/저장 기준/);
  const notes=file.readKey(filename,journalKey).contexts[account].notes;
  assert.equal(notes.a.draft.content,'after');assert.deepEqual(notes.a.revisions,initial.contexts[account].notes.a.revisions);
  assert.deepEqual(notes.b,initial.contexts[account].notes.b);
}));

test('settings changes invalidate leases and a cache-only memo prevents a partial catalogue',()=>fixture(({filename,session,tree})=>{
  const stamp=session.catalog().stamp,sender={},view=session.read(sender,{id:'a',stamp});
  file.writeKey(filename,settingsKey,{server:{autoSync:true}},null);
  assert.throws(()=>session.prepare(sender,{id:'a',lease:view.lease,changes:{content:'after'}}),/changed|저장 기준/);
  file.writeKey(filename,treeKey,{tree:[...tree,{id:'unindexed',level:1,title:'Other',content:'preserve',children:[]}]},{tree});
  assert.deepEqual(session.catalog(),{status:'unsupported'});
}));

test('renderer declines loading edits and ignores the late B response in A to B to A',async()=>{
  const reads=[];let saves=0;
  const selection=createSelection({read:id=>new Promise(resolve=>reads.push({id,resolve})),save:async()=>{saves++;}});
  const openA=selection.open('a');
  assert.equal(selection.input('content',''),false);assert.equal(await selection.flush(),false);
  reads.shift().resolve({id:'a',title:'A',content:'first',lease:'a-first'});await openA;
  const openB=selection.open('b'),lastA=selection.open('a');
  assert.equal(selection.input('content',''),false);
  reads[1].resolve({id:'a',title:'A',content:'latest',lease:'a-latest'});assert.equal(await lastA,true);
  reads[0].resolve({id:'b',title:'B',content:'late',lease:'b-late'});assert.equal(await openB,false);
  assert.equal(selection.view().content,'latest');assert.equal(saves,0);
});
