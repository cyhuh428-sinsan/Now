const test=require('node:test');
const assert=require('node:assert/strict');
const {createDesktopDeltaReceive}=require('../desktop-delta-receive.cjs');

const since='2026-11-28T00:00:00Z',url='https://notes.invalid';
const owner='alice',device='desk',account=JSON.stringify([url,owner]);
const settings={mode:'server',autoSync:true,url,ownerId:owner,deviceId:device,userToken:'synthetic',lastSyncedAt:since};
const row=(id,owner_id=owner)=>({local_id:id,owner_id,note_type:'tree',deleted_at:null,updated_at:'2026-11-28T00:00:01Z'});
const payload=rows=>({pushed_notes:[],pulled_notes:rows,server_time:'2026-11-28T00:00:03Z'});
const response=(value,status=200)=>({ok:status===200,status,json:async()=>value});

test('authenticated product receive uses the existing device-scoped pull and reads only managed heads',async()=>{
  const requests=[];
  const receive=createDesktopDeltaReceive({readServer:()=>settings,isManaged:(_,id)=>id==='a',request:async (endpoint,options)=>{
    requests.push({endpoint,options});
    return options.method==='POST'?response(payload([row('a'),row('new')])):response({snapshot:{note:row('a')}});
  }});
  const result=await receive({account,device,since});
  assert.equal(result.status,'received');assert.deepEqual(result.legacyNotes,[row('new')]);assert.deepEqual(result.heads.map(x=>x.id),['a']);
  assert.deepEqual(JSON.parse(requests[0].options.body),{owner_id:owner,device_id:device,updated_after:since,include_deleted:true,notes:[]});
  assert.equal(requests[1].endpoint,`${url}/api/v2/notes/current?owner_id=alice&local_id=a`);
  assert.ok(requests.every(r=>r.options.headers['X-Now-User-Token']==='synthetic'&&r.options.redirect==='error'&&r.options.credentials==='omit'));
  assert.equal(settings.lastSyncedAt,since);
});

test('wrong device or another owner cannot start head fetch; settings changes stop in-flight receive',async()=>{
  let active={...settings},count=0;
  const receive=createDesktopDeltaReceive({readServer:()=>active,isManaged:()=>true,request:async()=>{
    count++;return response(payload([row('a','other')]));
  }});
  assert.deepEqual(await receive({account,device:'other',since}),{status:'stale'});assert.equal(count,0);
  await assert.rejects(receive({account,device,since}),/계정 또는 응답/);assert.equal(count,1);
  const interrupted=createDesktopDeltaReceive({readServer:()=>active,isManaged:()=>true,request:async()=>{
    active={...active,userToken:'changed'};return response(payload([row('a')]));
  }});
  await assert.rejects(interrupted({account,device,since}),/변경되었습니다/);
});
