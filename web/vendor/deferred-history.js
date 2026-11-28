/* A current projection never authorizes a journal write or a complete export. */
(() => {
  'use strict';
  const copy=value=>structuredClone(value);
  function create({initial,context,contextKey,accountKey,load,build,select=null,saveNote=null,selectWindow=null,saveWindow=null,createWindow=null,readPage=null,request=null,ready=()=>{},change=()=>{}}){
    let full=null,preview=null,bound='',epoch=0,loading=null,failed=null,suspended=false,selectedTail=Promise.resolve(),selectedView=null,browseIndex=null;
    const stale=()=>Error('이력을 읽는 중 계정 또는 저장 기준이 변경되었습니다. 편집본을 보존했으며 다시 확인하세요.');
    const visible=()=>!suspended&&bound===contextKey()&&context().enabled;
    function reset(initial){
      const next=initial.preview;
      if(next&&(next.projection!=='journal_current_v1'||next.supported!==true||typeof next.stamp!=='string'||next.account!==accountKey()))throw stale();
      full?.suspend();epoch++;bound=contextKey();loading=null;failed=null;suspended=false;selectedView=null;browseIndex=null;selectedTail=Promise.resolve();
      preview=next?copy(next):null;full=next?null:build(initial.snapshot);
    }
    reset(initial);
    const canSelect=id=>Boolean(select&&saveNote&&preview&&Object.hasOwn(preview.notes,id));
    const canCreate=id=>Boolean(createWindow&&visible()&&preview?.syncSupported===true&&!loading&&!failed&&typeof id==='string'&&!Object.hasOwn(preview.notes,id));
    function inserted(args){
      const captured=copy(args),generation=epoch,key=bound;let selection=null;
      const active=()=>generation===epoch&&key===contextKey()&&!suspended&&context().enabled&&(!selection||preview===selection&&!full);
      const run=selectedTail.catch(()=>{}).then(async()=>{
        if(!active()||failed)throw failed||stale();
        if(full)return full.track(...captured);
        const id=captured[0].local_id,account=accountKey();selection=preview;
        if(!selection||selection.syncSupported!==true)throw stale();
        if(Object.hasOwn(selection.notes,id))return;
        let committed=false;
        const store=NowNoteHistory.create({initial:{schema_version:1,contexts:{[account]:{notes:{}}}},context,request,
          write:async value=>{
            if(!active()||Object.keys(value).sort().join(',')!=='contexts,schema_version'||Object.keys(value.contexts).length!==1
              ||Object.keys(value.contexts[account]||{}).join()!=='notes'||Object.keys(value.contexts[account].notes).length!==1
              ||!Object.hasOwn(value.contexts[account].notes,id))throw stale();
            const next=value.contexts[account].notes[id];
            const result=await createWindow({account,id,stamp:selection.stamp,next},{active});
            if(!active()||typeof result?.stamp!=='string'||typeof result.revision!=='string')throw Object.assign(stale(),{committed:true});
            committed=true;selection.stamp=result.stamp;
          }});
        await store.track(...captured);await store.idle();
        if(!active()||!committed)throw stale();
        Object.defineProperty(selection.notes,id,{value:store.currentView(id),enumerable:true,writable:true,configurable:true});
        selectedView=null;
      }).catch(error=>{if(active()){failed=error;change(error);}throw error;});
      selectedTail=run;return run;
    }
    function selected(id,action,window=false){
      const generation=epoch,key=bound,materialization=loading;let selection=null;
      const active=()=>generation===epoch&&key===contextKey()&&!suspended&&context().enabled
        &&(!selection||preview===selection&&!full);
      const run=selectedTail.catch(()=>{}).then(async()=>{
        if(!active()||failed)throw failed||stale();
        // Only later selections wait: earlier ones are already awaited by ensure().
        if(materialization){await materialization;if(!active()||failed)throw failed||stale();}
        if(full)return action(full);
        selection=preview;
        if(!selection)throw stale();
        const account=accountKey(),stamp=preview.stamp;
        try{
          const useWindow=Boolean(window&&selectWindow&&saveWindow&&preview.syncSupported===true);
          const opened=await (useWindow?selectWindow:select)({account,id,stamp},{active});
          if(!active()||opened.stamp!==stamp)throw stale();
          if(useWindow&&opened.window?.projection!=='journal_window_v1')throw stale();
          let baseline=copy(opened.entry),revision=opened.revision;
          const initial={schema_version:1,contexts:{[account]:{notes:{[id]:baseline}}}};
          if(!NowJournalWrites.eligible(initial,account,id,baseline))throw stale();
          const persist=async(value,guard)=>{
            if(!active()||guard?.active&&!guard.active())throw stale();
            if(Object.keys(value).sort().join(',')!=='contexts,schema_version'||Object.keys(value.contexts).length!==1||!Object.hasOwn(value.contexts,account)
              ||Object.keys(value.contexts[account]).join()!=='notes'||Object.keys(value.contexts[account].notes).length!==1||!Object.hasOwn(value.contexts[account].notes,id))throw stale();
            const next=value.contexts[account].notes[id];
            if(!NowJournalWrites.eligible(initial,account,id,next))throw stale();
            const receipt=await (useWindow?saveWindow:saveNote)({account,id,expected:baseline,next,revision,
              ...(useWindow?{window:opened.window}:{})},{active});
            if(!active())throw Object.assign(stale(),{committed:true});
            if(typeof receipt?.stamp!=='string'||typeof receipt.revision!=='string')throw Object.assign(stale(),{committed:true});
            baseline=copy(next);revision=receipt.revision;preview.stamp=receipt.stamp;
          };
          const store=NowNoteHistory.create({initial,context,request:async(...args)=>{
            if(!request||!active())throw stale();const result=await request(...args);if(!active())throw stale();return result;
          },write:persist});
          if(store.status().unsupported)throw stale();
          const result=await action(store);await store.idle();
          if(!active())throw stale();
          preview.notes[id]={...store.currentView(id),conflicted:store.status().conflicts>0};selectedView={id,store};return result;
        }catch(error){if(active()){failed=error;change(error);}throw error;}
      });
      selectedTail=run;return run;
    }
    async function ensure(id=null){
      if(id!==null&&canSelect(id)&&!loading)return selected(id,store=>store);
      if(!visible())throw stale();
      if(failed)throw failed;
      if(full)return full;
      if(loading)return loading;
      const generation=epoch,key=bound,active=()=>generation===epoch&&key===contextKey()&&!suspended;
      const attempt=(async()=>{
        try{
          await selectedTail;
          if(!active()||failed)throw failed||stale();
          const stamp=preview.stamp;
          const snapshot=await load({active});
          if(!active())throw stale();
          if(snapshot.stamp!==stamp)throw stale();
          const candidate=build(snapshot);
          if(candidate.status().unsupported)throw Error('전체 이력을 확인하지 못했습니다. 원본과 편집본을 보존했습니다.');
          if(!active()){candidate.suspend();throw stale();}
          full=candidate;preview=null;selectedView=null;ready();return full;
        }catch(error){if(active()){failed=error;change(error);}throw error;}
      })();
      loading=attempt;
      try{return await attempt;}finally{if(loading===attempt)loading=null;}
    }
    const current=(id)=>visible()?copy(preview?.notes[id]||null):null;
    const api={
      ensure,reset,matches:()=>bound===contextKey(),deferred:()=>Boolean(preview),selectable:id=>visible()&&canSelect(id),creatable:canCreate,
      revision:()=>visible()&&preview&&!failed?preview.stamp:null,
      syncSupported:()=>visible()&&preview?.syncSupported===true&&!full&&!loading&&!failed,
      async receiveSelected(heads,active){
        const applied=[],held=[];
        for(const {id,head} of heads){
          if(!active()||!api.syncSupported()||!canSelect(id)){held.push(id);continue;}
          const result=await selected(id,store=>store.receiveCurrent(id,head,{active}),true);
          if(result.status==='applied')applied.push(id);
          else if(result.status!=='unchanged')held.push(id);
        }
        return {applied,held};
      },
      wikiIndex:()=>visible()&&preview&&!failed&&(preview.wikiIndexSupported!==false||browseIndex?.stamp===preview.stamp)
        ?{projection:'wiki_index_v1',stamp:preview.stamp,ids:copy(preview.wikiIds||[]),...(browseIndex?.stamp===preview.stamp?{lifecycle:copy(browseIndex.lifecycle),blocked:copy(browseIndex.blocked)}:{})}:null,
      prepareWikiIndex(read){
        if(api.wikiIndex())return Promise.resolve(true);
        if(!visible()||!preview||full||loading||!Array.isArray(preview.wikiIndexMetadata)||!preview.wikiIndexMetadata.length)return Promise.resolve(false);
        const generation=epoch,key=bound,active=()=>generation===epoch&&key===contextKey()&&visible();
        const run=selectedTail.catch(()=>{}).then(async()=>{
          if(!active()||failed)throw failed||stale();if(full||loading)return false;
          const stamp=preview.stamp,result=await read({stamp,account:accountKey(),metadata:copy(preview.wikiIndexMetadata),guard:{active}});
          if(!active()||preview.stamp!==stamp)throw stale();
          if(result===null)return false;
          if(!result?.lifecycle||typeof result.lifecycle!=='object'||Array.isArray(result.lifecycle))throw stale();
          if(result.blocked!==undefined&&(!Array.isArray(result.blocked)||result.blocked.some(id=>typeof id!=='string')))throw stale();
          browseIndex={stamp,lifecycle:copy(result.lifecycle),blocked:copy(result.blocked||[])};return true;
        });
        selectedTail=run.then(()=>{},error=>{if(active()){failed=error;change(error);}});return run;
      },
      page(id,cursor=null,limit=50){
        if(!readPage||!canSelect(id)||full||loading)return Promise.resolve(null);
        const generation=epoch,key=bound,account=accountKey(),active=()=>generation===epoch&&key===contextKey()&&visible();
        const run=selectedTail.catch(()=>{}).then(async()=>{
          if(!active()||failed)throw failed||stale();if(full||loading)return null;
          const stamp=preview.stamp,result=await readPage({account,id,stamp,cursor,limit},{active});
          if(!active()||result.projection!=='history_page_v1'||result.account!==account||result.id!==id||result.stamp!==stamp)throw stale();
          return result;
        });
        selectedTail=run.then(()=>{},error=>{if(active()){failed=error;change(error);}});return run;
      },
      archive(read){
        if(!preview||full||loading)return Promise.resolve(null);
        const generation=epoch,key=bound,active=()=>generation===epoch&&key===contextKey()&&visible();
        const run=selectedTail.catch(()=>{}).then(async()=>{
          if(!active()||failed)throw failed||stale();
          if(full||loading)return null;
          const value=await read({stamp:preview.stamp,guard:{active}});if(!active())throw stale();return value;
        });
        selectedTail=run.then(()=>{},()=>{});return run;
      },
      currentView:id=>!visible()?null:full?full.currentView(id):current(id),
      currentEntries:options=>!visible()?{}:full?full.currentEntries(options):copy(preview?.notes||{}),
      issues:()=>!visible()?[]:full?full.issues():Object.entries(preview?.notes||{}).map(([id,item])=>NowNoteHistory.issueSummary(id,item)).filter(Boolean),
      entryIds:options=>!visible()?[]:full?full.entryIds(options):Object.keys(preview?.notes||{}),
      manages:id=>visible()&&(full?full.manages(id):Boolean(preview?.notes[id])),
      blocked:id=>!visible()||Boolean(full?.blocked(id)),
      legacyPending:()=>visible()&&full?full.legacyPending():null,
      protectionOperations:()=>visible()&&full?full.protectionOperations():{},
      failure:()=>failed?.message||full?.failure()||'',
      status(){
        if(!visible())return {pending:0,conflicts:0,revisions:null,failed:Boolean(failed),unsupported:!suspended&&bound!==contextKey()};
        if(full)return full.status();
        const notes=visible()?Object.values(preview?.notes||{}):[];
        return {pending:notes.filter(n=>!n.localOnly&&(n.dirty||n.pending)).length,
          dirty:notes.filter(n=>n.dirty||n.pending).length,conflicts:notes.filter(n=>!n.localOnly&&n.conflicted).length,
          errors:notes.filter(n=>!n.localOnly&&n.error&&NowNoteHistory.issueSummary('',n).active).length,revisions:null,deferred:Boolean(preview),
          failed:Boolean(failed),unsupported:!suspended&&bound!==contextKey()};
      },
      idle:()=>full?full.idle():loading?loading.then(store=>store.idle()):selectedTail.then(()=>{}),
      localIdle:()=>full?full.localIdle():loading?loading.then(store=>store.localIdle()):selectedTail.then(()=>{}),
      suspend(){epoch++;suspended=true;full?.suspend();full=null;preview=null;selectedView=null;browseIndex=null;loading=null;failed=null;selectedTail=Promise.resolve();},
      suspended:()=>suspended,
      invalidate(){epoch++;full?.invalidate();loading=null;},
    };
    for(const name of ['view','entries','export','validateImport'])api[name]=(...args)=>{
      if(name==='view'&&visible()&&!full&&selectedView?.id===args[0])return selectedView.store.view(args[0]);
      if(!full||!visible())throw Error('전체 이력을 먼저 불러와 확인하세요. 현재본만 내보내거나 변경하지 않았습니다.');
      return full[name](...args);
    };
    for(const name of ['track','edit','seal','sync','compare','importPending','restore','restoreLocal','bindBaseline','saveProtection',
      'replaceProtectionStore','beginLegacy','completeLegacy','selectReplica','localOnly','import'])api[name]=async(...args)=>{
      if(name==='sync'&&(!context().enabled||suspended))return;
      if(name==='track'&&visible()&&preview?.syncSupported===true&&Object.hasOwn(preview.notes,args[0]?.local_id)){
        if(args[0]?.owner_id!==context().owner)throw Error('이력 소유자가 현재 계정과 다릅니다.');
        return;
      }
      if(name==='track'&&canCreate(args[0]?.local_id)&&['tree','daily','worklog'].includes(args[0]?.note_type)
        &&!String(args[0]?.source||'').startsWith('wiki')&&!String(args[0]?.content||'').startsWith('NOW_ENCRYPTED_'))return inserted(args);
      if(name==='sync'&&!full&&preview&&request&&!loading&&(args[0]?.onlyIds!==undefined||preview.syncSupported===true)){
        const ids=args[0]?.onlyIds;
        if(ids!==undefined&&(!Array.isArray(ids)||ids.length>30||ids.some(id=>typeof id!=='string')||new Set(ids).size!==ids.length))throw Error('동기화할 메모 ID를 확인하세요.');
        const targets=ids?[...ids]:Object.keys(preview.notes);
        if(targets.every(canSelect)){
          const generation=epoch,key=bound;
          const held=[];
          for(const id of targets){
            if(generation!==epoch||key!==contextKey()||!visible())throw stale();
            if(preview.notes[id]?.skipAutomaticSync===true)continue;
            const outcome=await selected(id,store=>store.sync({onlyIds:[id],automatic:args[0]?.automatic===true}),true);
            if(outcome?.held?.length)held.push(...outcome.held);
          }
          return {held};
        }
      }
      const id=name==='edit'?args[0]?.local_id:args[0];
      const selectedAction=['edit','seal','localOnly'].includes(name)
        ||['compare','restore','restoreLocal','importPending'].includes(name)&&preview?.wikiIndexSupported!==false;
      if(selectedAction&&canSelect(id)&&!loading){const captured=copy(args);return selected(id,store=>store[name](...captured),['edit','seal','localOnly'].includes(name));}
      const generation=epoch,store=await ensure();if(generation!==epoch||!visible())throw stale();return store[name](...args);
    };
    return api;
  }
  globalThis.NowDeferredHistory={create};
  if(typeof module!=='undefined'&&module.exports)module.exports=globalThis.NowDeferredHistory;
})();
