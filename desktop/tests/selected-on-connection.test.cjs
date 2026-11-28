const assert=require('node:assert/strict');
const test=require('node:test');
const {createSelection}=require('../app/lazy-editor-state.js');
const {createSelectedAutoSync}=require('../selected-auto-sync.cjs');

const note={id:'a',title:'A',content:'base',lease:'before'};
test('a sync lease renewal preserves input; replacement of its baseline cannot erase the draft',async()=>{
  const writes=[];
  const editor=createSelection({read:async()=>note,save:async request=>{writes.push(request);return {lease:'saved'};}});
  assert.equal(await editor.open('a'),true);
  editor.input('content','draft');
  assert.equal(editor.rebind({...note,lease:'synced'}),true);
  assert.equal(await editor.flush(),true);
  assert.deepEqual(writes,[{id:'a',lease:'synced',changes:{content:'draft'}}]);
  editor.input('content','next draft');
  assert.equal(editor.rebind({...note,content:'remote',lease:'remote'}),false);
  assert.equal(editor.state(),'failed');
  assert.equal(editor.view().content,'next draft');
  assert.equal(editor.pending(),true);
  assert.equal(await editor.flush(),false);
  assert.equal(writes.length,1);
});

test('a failed selected save keeps the draft marked as pending',async()=>{
  const editor=createSelection({read:async()=>note,save:async()=>{throw Error('unconfirmed');}});
  await editor.open('a');editor.input('title','draft');
  assert.equal(await editor.flush(),false);
  assert.equal(editor.pending(),true);
  assert.equal(editor.view().title,'draft');
});

test('selected automatic IPC only sends the bound persisted operation once and checks identity on response',async()=>{
  const server={mode:'server',autoSync:true,url:'http://127.0.0.1',userToken:'synthetic',ownerId:'alice',deviceId:'test',lastSyncedAt:'2026-11-27T00:00:00Z'};
  const sender={},body={owner_id:'alice',device_id:'test',local_id:'a',mutation_id:'mutation-a'};
  const entry={outbox:[{operation:'put',sent:true,body}],revisions:[]};
  const calls=[];
  const api=createSelectedAutoSync({readServer:()=>server,currentStamp:()=> 'stamp',
    readPlan:()=>({status:'ready',ids:['a'],held:[],journalStamp:'journal'}),
    select:()=>({entry,catalogStamp:'stamp',revision:'revision'}),request:async(url,options)=>{
      calls.push({url,options});server.deviceId='changed';return {ok:true,json:async()=>({})};
    }});
  const active=()=>true;
  api.open(sender,{id:'a',stamp:'stamp'});
  const request={id:'a',revision:'revision',route:'current',method:'PUT',body};
  await assert.rejects(api.request(sender,{...request,body:{...body,owner_id:'other'}},active));
  assert.equal(calls.length,0);
  await assert.rejects(api.request(sender,request,active));
  assert.equal(calls.length,1);
  assert.equal(calls[0].options.headers['X-Now-User-Token'],'synthetic');
  server.deviceId='test';
  await assert.rejects(api.request(sender,request,active));
  assert.equal(calls.length,1);
});
