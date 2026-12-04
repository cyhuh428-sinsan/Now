(() => {
  'use strict';
  function mount({native,catalogue,drawRows,revealRow,saveDraft,openFull,sync,recoveryScope,parseLocalSearch,untitled,invalidSearchHint}){
    const $=id=>document.getElementById(id);
    const view=$('treeView'),editors={title:$('treeTitleInput'),content:$('treeContent')};
    const panel=$('treeEditor'),empty=$('emptyTreeEditor'),status=$('treeSavedLabel');
    const search=$('searchInput'),searchView=$('searchPopoverView'),results=$('searchPopoverResults'),count=$('searchPopoverCount');
    const positions=NowLazyEditorState.createPositionMemory();
    const items=new Map(catalogue.items.map(item=>[item.id,{...item}])),roots=[];
    const expanded=new Set();
    let stamp=catalogue.stamp,displayed=null,composing=null,timer,searchEpoch=0,leaving=false;
    let syncFlight=null,syncTimer,selectEpoch=0,compositionDone=null;
    for(const item of items.values())item.children=[];
    for(const item of items.values())(item.parentId===null?roots:items.get(item.parentId).children).push(item);
    const button=(label,action,css='secondary-btn')=>{
      const element=document.createElement('button');element.type='button';element.className=css;element.textContent=label;
      element.dataset.selectedControl='true';element.addEventListener('click',action);return element;
    };
    const links=$('backlinksPanel'),linkResults=document.createElement('div');
    links.replaceChildren(button('백링크',()=>{void lookup('backlinks');}),linkResults);
    $('treeTitle').closest('header').querySelector('.header-actions').append(button('전체 화면',()=>{void toFull();}));
    const syncStatus=sync?document.createElement('span'):null;
    if(syncStatus){syncStatus.setAttribute('role','status');syncStatus.dataset.selectedSync='';status.after(syncStatus);}
    $('searchPopoverEyebrow').textContent='지식 메모';
    const searchScope=$('searchScopeSelect'),searchSort=$('searchSortSelect');
    searchScope.disabled=!parseLocalSearch;searchSort.disabled=!parseLocalSearch;
    const panelToggle=$('toggleTreePanelBtn');panelToggle.dataset.selectedControl='true';
    const toggleLabel=()=>{
      const collapsed=document.documentElement.dataset.treePanel==='collapsed',label=collapsed?'목록 펼치기':'목록 접기';
      panelToggle.title=label;panelToggle.setAttribute('aria-label',label);
      panelToggle.setAttribute('aria-expanded',String(!collapsed));panelToggle.textContent=collapsed?'⇥':'⇤';
    };
    panelToggle.addEventListener('click',()=>{
      const root=document.documentElement;
      root.dataset.treePanel=root.dataset.treePanel==='collapsed'?'open':'collapsed';toggleLabel();
    });
    toggleLabel();
    const selection=NowLazyEditorState.createSelection({
      read:id=>native.read({id,stamp}),
      async save(request){
        const prepared=await native.prepare(request);
        if(prepared.unchanged)return {lease:request.lease};
        const receipt=prepared.localSeal
          ?await native.commit({id:request.id,lease:request.lease})
          :await saveDraft(request,prepared);
        stamp=receipt.stamp;
        if(Object.hasOwn(request.changes,'title')){
          items.get(request.id).title=request.changes.title;
          const label=document.querySelector(`#treeList [data-node-id="${CSS.escape(request.id)}"] .tree-label-btn`);
          if(label)label.textContent=request.changes.title;
        }
        scheduleSync(1500);
        return receipt;
      },
      changed:paint,
    });
    function paint(){
      const phase=selection.state(),note=selection.view();
      panel.classList.toggle('hidden',!note&&phase!=='loading');empty.classList.toggle('hidden',!!note||phase==='loading');
      for(const editor of Object.values(editors))editor.readOnly=phase!=='ready'||leaving;
      if(note&&['ready','readonly'].includes(phase)&&displayed!==note.id){
        displayed=note.id;editors.title.value=note.title;editors.content.value=note.content;
        positions.restore(note.id,editors);
        for(const row of $('treeList').querySelectorAll('.tree-node')){
          const active=row.dataset.nodeId===note.id;
          row.firstElementChild.classList.toggle('active',active);
          const label=row.querySelector('.tree-label-btn');
          if(active)label.setAttribute('aria-current','true');else label.removeAttribute('aria-current');
        }
      }
      if(phase==='unavailable'){
        displayed=null;editors.title.value=editors.content.value='';empty.querySelector('strong').textContent='본문을 열 수 없습니다';
      }
      status.textContent=phase==='failed'?(selection.pending()?'저장 실패 · 편집본 보존':'메모 판본 확인 필요'):phase==='loading'?'본문 읽는 중':
        phase==='readonly'?'읽기 전용':phase==='ready'?(selection.pending()?'저장 중':'저장됨'):'메모를 선택하세요';
    }
    async function flush({waitForSync=true}={}){
      clearTimeout(timer);
      if(waitForSync&&syncFlight)await syncFlight;
      if(composing)return false;
      if(selection.state()==='failed')return !selection.pending();
      const saved=!selection.view()||await selection.flush();paint();return saved;
    }
    async function select(id){
      const epoch=++selectEpoch;
      if(syncFlight)await syncFlight;
      if(epoch!==selectEpoch)return;
      if(leaving||composing)return;
      clearTimeout(timer);
      if(displayed&&selection.view()?.id===displayed&&selection.state()!=='loading')positions.remember(displayed,editors);
      searchEpoch++;linkResults.replaceChildren();displayed=null;
      return selection.open(id);
    }
    for(const [name,editor] of Object.entries(editors)){
      const capture=()=>{
        if(!composing&&!leaving&&selection.input(name,editor.value)){
          clearTimeout(timer);timer=setTimeout(()=>{void flush();},380);
        }
      };
      editor.addEventListener('compositionstart',()=>{composing=editor;clearTimeout(timer);});
      editor.addEventListener('compositionend',()=>{composing=null;capture();compositionDone?.();});
      editor.addEventListener('input',event=>{if(!event.isComposing)capture();});
    }
    const draw=()=>drawRows(roots,expanded,item=>{
      const wrapper=document.createElement('div');wrapper.className='tree-node';wrapper.dataset.nodeId=item.id;
      const row=document.createElement('div');row.className='tree-row';
      const isExpanded=expanded.has(item.id),active=selection.view()?.id===item.id;
      row.classList.toggle('active',active);
      const toggle=button(item.children.length?(isExpanded?'⌄':'›'):'',()=>{
        if(isExpanded)expanded.delete(item.id);else expanded.add(item.id);
        draw();
      },'tree-toggle');
      toggle.disabled=!item.children.length;toggle.title=isExpanded?'접기':'펼치기';
      if(item.children.length)toggle.setAttribute('aria-expanded',String(isExpanded));
      const label=button(item.title,()=>{void select(item.id);},'tree-label-btn selected-note-label');
      if(active)label.setAttribute('aria-current','true');label.title=item.title;
      const add=button('+',()=>{void toFull('all',item.id);},'small-btn');add.title='전체 화면에서 하위 메모 추가';add.disabled=item.level>=3;
      row.append(toggle,label,add);wrapper.append(row);return wrapper;
    });
    function scheduleSync(delay){
      if(!sync||leaving)return;
      clearTimeout(syncTimer);syncTimer=setTimeout(runSync,delay);
    }
    function runSync(){
      if(leaving||syncFlight)return;
      scheduleSync(15000);
      if(!navigator.onLine||composing||selection.pending()||!['ready','readonly'].includes(selection.state()))return;
      syncFlight=(async()=>{
        try{
          const result=await sync(stamp);
          if(leaving)return;
          syncStatus.textContent=result.held.length?' · 일부 동기화 보류':'';
          if(result.stamp===stamp)return;
        }catch{syncStatus.textContent=' · 동기화 확인 필요';}
        if(leaving)return;
        try{
          const next=await native.catalog();
          if(leaving)return;
          if(next.status!=='ready')throw Error('메모 목록 판본을 확인하지 못했습니다.');
          if(next.stamp===stamp)return;
          stamp=next.stamp;
          for(const {id,title} of next.items)if(items.has(id))items.get(id).title=title;
          const id=selection.view()?.id;
          if(id){
            const note=await native.read({id,stamp});
            if(leaving)return;
            if(composing)await new Promise(resolve=>{compositionDone=resolve;});
            compositionDone=null;
            selection.rebind(note,()=>{positions.remember(id,editors);displayed=null;});
          }
          draw();
        }catch{
          selection.rebind(null);
          syncStatus.textContent=' · 메모 판본 확인 필요';
        }
      })().finally(()=>{syncFlight=null;});
    }
    async function lookup(mode){
      const epoch=++searchEpoch;
      if(!await flush()||searchEpoch!==epoch)return;
      const id=selection.view()?.id,text=search.value.trim();
      if(mode==='backlinks'&&!id||mode==='body'&&!text)return;
      const target=mode==='body'?results:linkResults,label=mode==='body'?count:document.createElement('p');
      if(mode==='body'){
        searchView.classList.remove('hidden');
        if(parseLocalSearch)$('searchPopoverInput').value=text;
      }
      target.replaceChildren();label.textContent='찾는 중…';
      if(mode==='backlinks')target.append(label);
      try{
        const parsed=mode==='body'&&parseLocalSearch?parseLocalSearch(text,searchScope.value):null;
        if(parsed&&!parsed.valid){label.textContent=invalidSearchHint;return;}
        const found=await native.query(parsed?{mode:'scoped',scope:parsed.scope,text:parsed.text,sort:searchSort.value,untitled,stamp}:{mode,id,text,stamp});
        if(searchEpoch!==epoch||found.stamp!==stamp)return;
        target.replaceChildren(...found.items.map(item=>button(item.title,()=>{
          if(composing)return;
          for(let parent=items.get(item.parentId);parent;parent=items.get(parent.parentId))expanded.add(parent.id);
          draw();revealRow(item.id);searchView.classList.add('hidden');void select(item.id);
        })));
        label.textContent=`${mode==='body'?'지식 메모':'백링크'} ${found.items.length}건`;
        if(mode==='backlinks')target.prepend(label);
      }catch{if(searchEpoch===epoch)label.textContent='검색 결과를 확인하지 못했습니다.';}
    }
    async function toFull(action='all',id=selection.view()?.id){
      if(leaving||composing)return;
      leaving=true;paint();
      if(await flush()){openFull(action,id);return;}
      leaving=false;paint();
    }
    function searchKey(event){
      if(event.key==='Enter'&&!event.isComposing){event.preventDefault();search.value=event.target.value;void lookup('body');}
    }
    search.addEventListener('keydown',searchKey);$('searchPopoverInput').addEventListener('keydown',searchKey);
    if(parseLocalSearch){
      for(const select of [searchScope,searchSort])select.addEventListener('change',()=>{
        search.value=$('searchPopoverInput').value;void lookup('body');
      });
    }
    const closeSearch=$('searchPopoverCloseBtn');closeSearch.dataset.selectedControl='true';
    closeSearch.addEventListener('click',()=>{searchEpoch++;searchView.classList.add('hidden');});
    document.addEventListener('click',event=>{
      const target=event.target.closest('button:not([disabled])');
      if(!target||target.dataset.selectedControl)return;
      event.preventDefault();event.stopImmediatePropagation();
      const action=['settingsBtn','railSettingsBtn'].includes(target.id)?'settings':target.id==='railSearchBtn'?'search':'all';
      void toFull(action);
    },true);
    view.addEventListener('contextmenu',event=>{
      const row=event.target.closest('.tree-node');if(!row)return;
      event.preventDefault();void toFull('all',row.dataset.nodeId);
    });
    document.addEventListener('keydown',event=>{
      if(event.ctrlKey&&event.key.toLowerCase()==='s'&&!event.isComposing){event.preventDefault();void flush();}
    });
    window.addEventListener('nownote:menu-command',event=>{void toFull(event.detail==='search'?'search':'all');});
    window.nownoteDesktop.onSelectedOpenFull(action=>{void toFull(action);});
    window.nownoteDesktop.onWorkspaceNavigation(()=>{void toFull();});
    window.nownoteDesktop.onPrepareClose(async()=>{
      if(composing||leaving)return false;
      leaving=true;paint();return !selection.pending()||flush({waitForSync:false});
    },()=>{leaving=false;paint();scheduleSync(0);},()=>{
      const note=selection.view();
      if(composing||!note||note.readOnly||!recoveryScope)return null;
      leaving=true;paint();
      return {scope:recoveryScope,notes:[{id:note.id,title:note.title,content:note.content}]};
    });
    draw();paint();view.dataset.selectedNotes='active';
    if(roots.length)void select(roots[0].id);
    if(sync){window.addEventListener('online',()=>scheduleSync(0));scheduleSync(1600);}
  }
  window.NowSelectedNoteView={mount};
})();
