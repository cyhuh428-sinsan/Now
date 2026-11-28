const {randomUUID}=require('node:crypto');

function createMemoCloseGuard({resume,onRejected,timeoutMs=10000}){
  const ready=new WeakSet(),pending=new WeakMap();
  function finish(sender,request,saved){
    if(pending.get(sender)!==request)return;
    clearTimeout(request.timer);pending.delete(sender);
    if(saved)resume(sender,request.quit);
    else onRejected(sender);
  }
  return {
    ready(sender){ready.add(sender);},
    reset(sender){
      ready.delete(sender);
      const request=pending.get(sender);
      if(request)finish(sender,request,false);
    },
    request(sender,event,quit=false){
      if(!sender||!ready.has(sender))return;
      event.preventDefault();
      const existing=pending.get(sender);
      if(existing){existing.quit||=quit;return;}
      const request={id:randomUUID(),quit};
      request.timer=setTimeout(()=>finish(sender,request,false),timeoutMs);
      pending.set(sender,request);
      try{sender.send('nownote:prepare-close',request.id);}
      catch{finish(sender,request,false);}
    },
    acknowledge(sender,id,saved){
      const request=pending.get(sender);
      if(request&&request.id===id)finish(sender,request,saved===true);
    },
  };
}

module.exports={createMemoCloseGuard};
