(() => {
  'use strict';
  const changed=()=>Error('동기화 기준이 변경되었습니다. 저장된 기록을 다시 확인하세요.');
  async function run({history,readPlan,active}){
    if(!history)return [];
    if(!readPlan||!history.syncSupported?.()||!history.revision?.()){
      if(active())await history.sync();return [];
    }
    const stamp=history.revision(),plan=await readPlan(stamp);
    if(!active())return [];
    if(plan?.status==='unsupported'){
      if(history.revision()!==stamp)throw changed();
      await history.sync();return [];
    }
    const valid=ids=>Array.isArray(ids)&&ids.every(id=>typeof id==='string'&&id)&&new Set(ids).size===ids.length;
    if(plan?.status!=='ready'||plan.stamp!==stamp||history.revision()!==stamp||!valid(plan.ids)||!valid(plan.held)
      ||plan.held.some(id=>plan.ids.includes(id)))throw changed();
    const held=new Set(plan.held);
    for(let i=0;i<plan.ids.length;i+=30){
      if(!active())return [];
      const result=await history.sync({onlyIds:plan.ids.slice(i,i+30),automatic:true});
      for(const id of result?.held||[])held.add(id);
    }
    return [...held];
  }
  const api={run};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(typeof window!=='undefined')window.NowAutomaticHistorySync=api;
})();
