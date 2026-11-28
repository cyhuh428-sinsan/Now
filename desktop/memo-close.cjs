const {randomUUID}=require('node:crypto');

function createMemoCloseGuard({resume,onRejected,onUnpreserved=()=>false,onCanceled=()=>{},preserve=()=>false,timeoutMs=10000}){
  const ready=new WeakSet(),pending=new WeakMap();
  function finish(sender,request,saved,reason){
    if(pending.get(sender)!==request)return;
    clearTimeout(request.timer);pending.delete(sender);
    if(saved)resume(sender,request.quit);
    else onCanceled(sender,reason);
  }
  async function unpreserved(sender,request){
    if(pending.get(sender)!==request||request.phase!=='recover')return;
    clearTimeout(request.timer);request.phase='final-choice';
    let close=false;
    try{close=await onUnpreserved(sender)===true;}catch{}
    finish(sender,request,close,'unpreserved');
  }
  async function uncertain(sender,request){
    if(pending.get(sender)!==request||request.phase!=='save')return;
    clearTimeout(request.timer);request.phase='choice';
    let decision;
    try{decision=await onRejected(sender);}catch{}
    if(pending.get(sender)!==request)return;
    if(decision==='exit'){finish(sender,request,true);return;}
    if(decision!==true){finish(sender,request,false,'continue');return;}
    request.phase='recover';
    request.timer=setTimeout(()=>{void unpreserved(sender,request);},timeoutMs);
    try{sender.send('nownote:preserve-close',request.id);}
    catch{void unpreserved(sender,request);}
  }
  return {
    ready(sender){ready.add(sender);},
    reset(sender){
      ready.delete(sender);
      const request=pending.get(sender);
      if(request)finish(sender,request,false,'reset');
    },
    request(sender,event,quit=false){
      if(!sender||!ready.has(sender))return;
      event.preventDefault();
      const existing=pending.get(sender);
      if(existing){existing.quit||=quit;return;}
      const request={id:randomUUID(),quit,phase:'save'};
      request.timer=setTimeout(()=>{void uncertain(sender,request);},timeoutMs);
      pending.set(sender,request);
      try{sender.send('nownote:prepare-close',request.id);}
      catch{void uncertain(sender,request);}
    },
    acknowledge(sender,id,saved){
      const request=pending.get(sender);
      if(!request||request.id!==id||request.phase!=='save')return;
      if(saved===true)finish(sender,request,true);
      else void uncertain(sender,request);
    },
    acknowledgeRecovery(sender,id,draft){
      const request=pending.get(sender);
      if(!request||request.id!==id||request.phase!=='recover')return;
      let saved=false;
      try{saved=preserve(draft)===true;}catch{}
      if(saved)finish(sender,request,true);
      else void unpreserved(sender,request);
    },
  };
}

module.exports={createMemoCloseGuard};
