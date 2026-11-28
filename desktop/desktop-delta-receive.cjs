const {pullCandidates,utc}=require('./journal-receive.cjs');

function binding(server){
  if(server?.mode!=='server'||server.autoSync===false||!server.userToken||typeof server.url!=='string'
    ||typeof server.ownerId!=='string'||!server.ownerId||typeof server.deviceId!=='string'||!server.deviceId)return null;
  let url;
  try{url=new URL(server.url);}catch{return null;}
  if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)return null;
  const base=server.url.replace(/\/+$/,'');
  return {base,account:JSON.stringify([base,server.ownerId]),owner:server.ownerId,device:server.deviceId,
    cursor:server.lastSyncedAt,access:server.userToken,client:server.token||''};
}

async function requestJson(request,bound,check,path,method,body){
  check();
  const response=await request(bound.base+path,{method,redirect:'error',credentials:'omit',cache:'no-store',signal:AbortSignal.timeout(20000),headers:{
    'X-Now-User-Token':bound.access,...(bound.client?{Authorization:`Bearer ${bound.client}`}:{ }),
    ...(body?{'Content-Type':'application/json'}:{}),
  },...(body?{body:JSON.stringify(body)}:{})});
  check();
  if(!response.ok)throw Object.assign(Error(`동기화 응답을 확인하지 못했습니다. (HTTP ${response.status})`),{status:response.status});
  const payload=await response.json();check();return payload;
}

function createDesktopDeltaReceive({readServer,isManaged,request}){
  return async ({account,device,since})=>{
    const bound=binding(readServer());
    if(!bound||!since)return {status:'unavailable'};
    if(bound.account!==account||bound.device!==device||!bound.cursor||utc(bound.cursor)!==utc(since))return {status:'stale'};
    const identity=JSON.stringify(bound);
    const check=()=>{if(JSON.stringify(binding(readServer()))!==identity)throw Error('수신 중 계정, 기기 또는 기준점이 변경되었습니다.');};
    const send=(...args)=>requestJson(request,bound,check,...args);
    const payload=await send('/api/v1/sync','POST',{owner_id:bound.owner,device_id:bound.device,
      updated_after:since,include_deleted:true,notes:[]});
    if(!Array.isArray(payload?.pushed_notes)||payload.pushed_notes.length||!Array.isArray(payload.pulled_notes)
      ||payload.pulled_notes.some(row=>row?.owner_id!==bound.owner))throw Error('증분 수신의 계정 또는 응답 범위를 확인하지 못했습니다.');
    let candidates;
    try{candidates=pullCandidates(payload,{owner:bound.owner,since});}
    catch{return {status:'received',legacyNotes:payload.pulled_notes,heads:[],held:[]};}
    const heads=[],held=[],legacyNotes=[];
    for(const [index,id] of candidates.ids.entries()){
      check();
      if(!isManaged(bound.account,id)){legacyNotes.push(payload.pulled_notes[index]);continue;}
      try{
        const query=new URLSearchParams({owner_id:bound.owner,local_id:id});
        const head=await send('/api/v2/notes/current?'+query,'GET');
        if(head?.snapshot?.note?.owner_id!==bound.owner||head.snapshot.note.local_id!==id)throw Error('선택 현재본의 소유자 또는 ID가 다릅니다.');
        heads.push({id,head});
      }catch(error){
        check();
        if(![404,409,423].includes(error.status))throw error;
        held.push(id);
      }
    }
    return {status:'received',legacyNotes,heads,held};
  };
}

module.exports={createDesktopDeltaReceive,binding,requestJson};
