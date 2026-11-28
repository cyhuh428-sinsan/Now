const {binding,requestJson}=require('./desktop-delta-receive.cjs');

const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const stale=()=>Error('자동 동기화의 계정·기기 또는 메모 판본이 변경되었습니다.');

function createSelectedAutoSync({readServer,readPlan,currentStamp,select,write,receive,readTarget,writeTarget,request}){
  const windows=new WeakMap(),pulls=new WeakSet();
  const bound=()=>{
    const scope=binding(readServer());
    if(!scope?.cursor)throw stale();
    return scope;
  };
  function verify(item,active){
    if(!active()||!same(item.scope,bound())||currentStamp(item.scope.account)!==item.stamp)throw stale();
  }
  function windowFor(sender,id,revision,active){
    const item=windows.get(sender);
    if(!item||item.id!==id||item.revision!==revision)throw stale();
    verify(item,active);return item;
  }
  return {
    plan(_sender,{stamp}){
      const scope=bound();return readPlan({account:scope.account,stamp});
    },
    open(sender,{id,stamp}){
      if(windows.has(sender)||pulls.has(sender))throw stale();
      const scope=bound(),plan=readPlan({account:scope.account,stamp});
      if(plan.status!=='ready'||!plan.ids.includes(id))throw stale();
      const opened=select(sender,{account:scope.account,id,stamp:plan.journalStamp});
      if(opened.catalogStamp!==stamp)throw stale();
      windows.set(sender,{scope,id,stamp,revision:opened.revision,entry:opened.entry,attempted:new Set()});
      return {account:scope.account,device:scope.device,revision:opened.revision,entry:opened.entry};
    },
    commit(sender,{id,revision,next},active){
      const item=windowFor(sender,id,revision,active);
      windows.delete(sender);
      const receipt=write(sender,{account:item.scope.account,id,revision,expected:item.entry,next});
      windows.set(sender,{...item,entry:structuredClone(next),revision:receipt.revision,stamp:receipt.catalogStamp});
      return {revision:receipt.revision,stamp:receipt.catalogStamp};
    },
    async request(sender,{id,revision,route,method,body},active){
      const item=windowFor(sender,id,revision,active),{scope,entry}=item;
      if(body?.local_id!==id||typeof body.mutation_id!=='string'||item.attempted.has(body.mutation_id))throw stale();
      const check=()=>verify(item,active);
      if(body.owner_id!==scope.owner||body.device_id!==scope.device)throw stale();
      const op=entry.outbox[0];
      const validMutation=op?.sent===true&&!op.waiting_for&&same(op.body,body)
        &&(op.operation==='restore'?route==='restore'&&method==='POST':op.operation==='put'&&route==='current'&&method==='PUT');
      const validImport=route==='revisions/import'&&method==='POST'&&entry.revisions.some(revision=>!revision.imported&&same(revision.import_request,body));
      if(!validMutation&&!validImport)throw stale();
      item.attempted.add(body.mutation_id);
      return requestJson(request,scope,check,`/api/v2/notes/${route}`,method,body);
    },
    finish(sender){windows.delete(sender);},
    async pull(sender,{stamp},active){
      if(pulls.has(sender)||windows.has(sender))throw stale();
      const work={scope:bound(),stamp},check=()=>verify(work,active);
      pulls.add(sender);
      try{
        check();
        const {account,device,cursor:since}=work.scope;
        const delta=await receive({account,device,since});
        check();if(delta.status!=='received')throw stale();
        const held=new Set(delta.held),applied=[];
        for(const row of delta.legacyNotes)held.add(row.local_id);
        for(const {id,head} of delta.heads){
          check();
          const target=readTarget({account,id,stamp:work.stamp});
          const receipt=writeTarget(target,head);
          if(receipt.status==='applied'){work.stamp=receipt.stamp;applied.push(id);}
          else if(receipt.status!=='unchanged')held.add(id);
        }
        return {applied,held:[...held],stamp:work.stamp};
      }finally{pulls.delete(sender);}
    },
  };
}

module.exports={createSelectedAutoSync};
