const {randomUUID}=require('node:crypto');

function createMemoCloseGuard({resume,onRejected,onCanceled=()=>{},preserve=()=>false,timeoutMs=10000}){
  const ready=new WeakSet(),pending=new WeakMap();
  function finish(sender,request,saved,reason){
    if(pending.get(sender)!==request)return;
    clearTimeout(request.timer);pending.delete(sender);
    if(saved)resume(sender,request.quit);
    else onCanceled(sender,reason);
  }
  async function uncertain(sender,request){
    if(pending.get(sender)!==request||request.phase!=='save')return;
    clearTimeout(request.timer);request.phase='choice';
    let accepted=false;
    try{accepted=await onRejected(sender)===true;}catch{}
    if(pending.get(sender)!==request)return;
    if(!accepted){finish(sender,request,false,'continue');return;}
    request.phase='recover';
    request.timer=setTimeout(()=>finish(sender,request,false,'unpreserved'),timeoutMs);
    try{sender.send('nownote:preserve-close',request.id);}
    catch{finish(sender,request,false,'unpreserved');}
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
      finish(sender,request,saved,'unpreserved');
    },
  };
}

module.exports={createMemoCloseGuard};
