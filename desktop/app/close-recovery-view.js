(() => {
  'use strict';
  const api=window.nownoteDesktop;
  function scope(server={}){
    return server.mode==='server'?JSON.stringify(['server',(server.url||'').replace(/\/+$/,''),server.ownerId||'',server.deviceId||'']):JSON.stringify(['local','','','']);
  }
  async function mount(getScope,allowed){
    const bound=getScope();
    const records=await api.recoveryList(bound);
    if(!records.length||bound!==getScope())return;
    const dialog=document.createElement('dialog');
    dialog.className='panel';dialog.style.width='min(760px, 92vw)';
    dialog.setAttribute('aria-label','종료 복구 사본');
    const title=document.createElement('h2');title.textContent='종료 복구 사본';
    const copies=document.createElement('select');copies.setAttribute('aria-label','보전 시각');
    for(const record of records){
      const option=document.createElement('option');option.value=record.id;
      option.textContent=new Date(record.created).toLocaleString();copies.append(option);
    }
    const notes=document.createElement('select');notes.setAttribute('aria-label','메모');
    const body=document.createElement('textarea');body.readOnly=true;body.rows=14;body.className='memo-textarea';body.style.width='100%';
    body.setAttribute('aria-label','복구 본문');
    const done=document.createElement('button');done.type='button';done.textContent='닫기';done.className='secondary-btn';
    let drafts=[],generation=0;
    function refresh(){body.value=bound===getScope()?drafts[Number(notes.value)]?.content||'':'';}
    async function load(){
      const request=++generation;drafts=[];body.value='';notes.replaceChildren();dialog.removeAttribute('data-ready');
      let recovered=null;
      try{if(bound===getScope())recovered=await api.recoveryRead(bound,copies.value);}catch{}
      if(request!==generation||bound!==getScope()||!dialog.open)return;
      drafts=(recovered||[]).filter(note=>allowed(note.id));
      for(const [index,draft] of drafts.entries()){
        const option=document.createElement('option');option.value=String(index);option.textContent=draft.title||draft.id;notes.append(option);
      }
      if(!drafts.length){const option=document.createElement('option');option.textContent='표시할 수 있는 사본이 없습니다';notes.append(option);}
      refresh();dialog.dataset.ready='true';
    }
    copies.addEventListener('change',()=>{void load();});notes.addEventListener('change',refresh);
    done.addEventListener('click',()=>dialog.close());
    dialog.addEventListener('close',()=>{generation++;drafts=[];body.value='';notes.replaceChildren();});
    dialog.append(title,copies,notes,body,done);document.body.append(dialog);
    const shortcut=document.createElement('button');shortcut.type='button';shortcut.textContent='복구 사본';
    shortcut.dataset.selectedControl='true';shortcut.className='secondary-btn';
    shortcut.addEventListener('click',()=>{if(bound===getScope()&&!dialog.open){dialog.showModal();void load();}});
    document.querySelector('#treeTitle')?.closest('header')?.querySelector('.header-actions')?.append(shortcut);
    shortcut.click();
  }
  window.NowCloseRecovery={scope,mount};
})();
