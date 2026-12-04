const {createDocumentStore}=require('./document-store.cjs');
const parts=require('./app/document-parts.js');
const journalWindow=require('./app/journal-window.js');
const journalCatalog=require('./journal-catalog.cjs');
const {planAutomaticSync}=require('./journal-sync-plan.cjs');
const {readStartupMetadata,validateStartupTree}=require('./tree-startup.cjs');
const {createHash}=require('node:crypto');
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const stamp=rows=>createHash('sha256').update(JSON.stringify(rows)).digest('hex');

function createPartitionedStore(filename,options={}){
  const store=createDocumentStore(filename,options),cache=new Map();
  let version=store.dataVersion();
  let currentCertificate=null;
  let editorCatalog=null;
  const treeKey='value:nownote.web.v1',settingsKey='value:nownote.web.settings.v1';
  const editorScopes=key=>[key,'$file',treeKey,settingsKey];
  function treeOrderState({readOnly=false}={}){
    const read=(scope,segments)=>parts.select(segments,id=>store.read(scope,id)?.value).value;
    const file=read('$file',[]),all=file?.metadata?.treeOrders??[];
    if(readOnly&&file?.metadata&&Array.isArray(all)&&all.length===0)return {orders:[]};
    const server=read(settingsKey,['server']);
    if(!server||!['server','local'].includes(server.mode)||typeof server.ownerId!=='string'||!server.ownerId
      ||server.mode==='server'&&(typeof server.url!=='string'||!server.url||!(server.userToken||server.token)))
      throw Error('Memo account is not verified');
    const account=JSON.stringify([server.mode==='server'?server.url.replace(/\/+$/,''):'',server.ownerId]);
    if(!file?.metadata||!Array.isArray(all)||all.length>2000||all.some(entry=>!entry||typeof entry.account!=='string'
      ||entry.parentId!==null&&typeof entry.parentId!=='string'||!Array.isArray(entry.ids)||entry.ids.length>5000
      ||entry.ids.some(id=>typeof id!=='string')||new Set(entry.ids).size!==entry.ids.length))
      throw Error('Invalid local memo orders');
    return {account,file,all,orders:all.filter(entry=>entry.account===account).map(({parentId,ids})=>({parentId,ids}))};
  }
  const catalogStamp=(account,token)=>stamp([account,token]);
  function certificate(key,account,token){
    return currentCertificate?.key===key&&currentCertificate.account===account&&currentCertificate.stamp===token
      &&currentCertificate.dataVersion===store.dataVersion()?currentCertificate.view:null;
  }
  function certify(key,current,token){
    currentCertificate={key,account:current.account,stamp:token,dataVersion:store.dataVersion(),view:{projection:current.projection,
      supported:current.supported,account:current.account,syncSupported:current.syncSupported,
      notes:Object.fromEntries(Object.keys(current.notes||{}).map(id=>[id,null]))}};
  }
  const tokenStamp=(key,token)=>{
    const dependency=token.dependencies.find(item=>item.scope===key);
    if(!dependency)throw Error('Missing journal token scope');
    return 'jt2:'+stamp({protocol:token.protocol,storeId:token.storeId,dependencies:[dependency]});
  };
  function load(key){
    if(typeof key!=='string'||!key)throw Error('Storage key is required');
    const current=store.dataVersion();
    if(current!==version){cache.clear();version=current;}
    if(!cache.has(key)){
      const rows=store.scan(key),values=new Map(rows.map(row=>[row.id,row.value]));
      cache.set(key,{rows:new Map(rows.map(row=>[row.id,row.version])),parts:values,
        value:rows.length?parts.decode(values):null});
    }
    return cache.get(key);
  }
  function readCurrentV2(key,account){
    const token=store.readToken([key]),currentStamp=tokenStamp(key,token);
    if(!store.hasScope(key))return {projection:'journal_current_v1',supported:true,account,notes:{},stamp:currentStamp};
    const root=store.read(key,'$root')?.value,steps=parts.currentSteps(account);let step=steps.next();
    while(!step.done){
      step=steps.next(step.value==='$root'?root:store.read(key,step.value)?.value);
    }
    if(step.value.supported)certify(key,step.value,currentStamp);else currentCertificate=null;
    return {...step.value,stamp:currentStamp};
  }
  function buildEditorCatalog(key,account,current){
    const local=JSON.parse(account)[0]==='';
    const result=journalCatalog.readCatalog(store,key,account,current,local);
    const items=result.status==='ready'?journalCatalog.matchTree(store,treeKey,result.items,local):null;
    editorCatalog=items?{key,account,stamp:current,byId:new Map(items.map(item=>[item.id,item]))}:null;
    return items?{status:'ready',stamp:current,items,...(local?{localSearch:true}:{})}:{status:'unsupported'};
  }
  return {
    selectedAutomaticPlan(key,{account,stamp:expected}){return store.snapshot(()=>{
      const token=store.readToken(editorScopes(key)),current=catalogStamp(account,token);
      if(expected!==current)return {status:'stale'};
      const plan=planAutomaticSync(id=>store.read(key,id)?.value,account,{selectedTreeOnly:true});
      if(plan.status!=='ready')return plan;
      const ids=[],held=[...plan.held];
      for(const id of plan.ids){
        try{journalCatalog.editorWindowProof(store,key,account,id);ids.push(id);}
        catch{held.push(id);}
      }
      return {status:'ready',ids,held,stamp:current,journalStamp:tokenStamp(key,token)};
    });},
    readDesktopStartup(key,{account,device}){return store.snapshot(()=>{
      try{
        const settings=parts.selectSteps(['server']);let step=settings.next();
        while(!step.done)step=settings.next(store.read(settingsKey,step.value)?.value);
        const server=step.value.value;
        if(server?.mode!=='server'||server.autoSync===false||typeof server.url!=='string'||!server.url
          ||typeof server.ownerId!=='string'||!server.ownerId||!(server.userToken||server.token)||server.deviceId!==device
          ||JSON.stringify([server.url.replace(/\/+$/,''),server.ownerId])!==account)return {status:'unsupported'};
        const {data,treeNodes}=readStartupMetadata(store,treeKey);
        const current=readCurrentV2(key,account);
        if(!validateStartupTree(treeNodes,current))return {status:'unsupported'};
        return {status:'ready',data,current,grant:store.readToken([treeKey])};
      }catch{return {status:'unsupported'};}
    });},
    startupWriteBaseline(key,grant){return store.snapshot(()=>{
      if(key!==treeKey||!same(store.readToken([key]),grant))throw Error('목록을 연 뒤 다른 창에서 메모가 변경되었습니다.');
      const before=load(key).value;
      if(!before)throw Error('저장할 기존 자료를 확인하지 못했습니다.');
      return before;
    });},
    automaticSyncPlan(key,{account,stamp:expected}){return store.snapshot(()=>{
      const current=tokenStamp(key,store.readToken([key]));
      if(expected!==current)return {status:'stale'};
      if(!store.hasScope(key))return {status:'ready',stamp:current,ids:[],held:[]};
      return {...planAutomaticSync(id=>store.read(key,id)?.value,account),stamp:current};
    });},
    readJournalCatalog(key,account){return store.snapshot(()=>{
      const token=store.readToken(editorScopes(key)),current=catalogStamp(account,token);
      return buildEditorCatalog(key,account,current);
    });},
    journalCatalogStamp(key,account){return store.snapshot(()=>catalogStamp(account,store.readToken(editorScopes(key))));},
    readJournalEditor(key,{account,id,stamp:expected}){return store.snapshot(()=>{
      const token=store.readToken(editorScopes(key)),current=catalogStamp(account,token);
      const items=editorCatalog?.key===key&&editorCatalog.account===account&&editorCatalog.stamp===current?editorCatalog.byId:null;
      return {...journalCatalog.readEditor(store,key,account,id,expected,current,items),journalStamp:tokenStamp(key,token)};
    });},
    queryJournalCatalog(key,request){return store.snapshot(()=>{
      const {account}=request,stamp=catalogStamp(account,store.readToken(editorScopes(key)));
      if(request.mode!=='scoped')return journalCatalog.queryCatalog(store,key,request,stamp);
      const local=request.stamp===stamp&&JSON.parse(account)[0]==='';
      if(local&&(editorCatalog?.key!==key||editorCatalog.account!==account||editorCatalog.stamp!==stamp))
        buildEditorCatalog(key,account,stamp);
      return journalCatalog.queryScopedCatalog(store,key,request,stamp,local?editorCatalog?.byId.values():null);
    });},
    readCurrentV2(key,account){return store.snapshot(()=>readCurrentV2(key,account));},
    readWindowV2(key,request,{editorOnly=false,expectedCatalogStamp=null}={}){return store.snapshot(()=>{
      const token=store.readToken(editorOnly?editorScopes(key):[key,'$file']),currentStamp=tokenStamp(key,token);
      if(expectedCatalogStamp!==null?(!editorOnly||catalogStamp(request.account,token)!==expectedCatalogStamp):currentStamp!==request.stamp)
        throw Error('Document journal token changed; reopen before reading');
      const proof=editorOnly?journalCatalog.editorWindowProof(store,key,request.account,request.id):certificate(key,request.account,currentStamp);
      const cache=new Map(),steps=journalWindow.readSteps(request,proof,
        editorOnly?undefined:current=>certify(key,current,currentStamp));let step=steps.next();
      while(!step.done){
        if(!cache.has(step.value))cache.set(step.value,store.read(key,step.value)?.value);
        step=steps.next(cache.get(step.value));
      }
      return {window:step.value,token,stamp:currentStamp,...(editorOnly?{catalogStamp:catalogStamp(request.account,token)}:{})};
    });},
    writeWindowV2(key,request,options){
      const token=options?.token;
      if(!Array.isArray(token?.dependencies)||![key,'$file'].every(scope=>token.dependencies.some(row=>row.scope===scope)))
        throw Error('Missing selected journal or metadata token scope');
      return this.writePath(key,null,null,null,{...options,window:request});
    },
    readWindow(key,request){
      if(options.schemaVersion===2)return this.readWindowV2(key,request);
      return store.snapshot(()=>{
      const manifest=store.manifest(key),token=stamp(manifest);
      if(token!==request.stamp)throw Error('Document journal changed; reopen before reading');
      const cache=new Map(),steps=journalWindow.readSteps(request,certificate(key,request.account,token),current=>certify(key,current,token));let step=steps.next();
      while(!step.done){if(!cache.has(step.value))cache.set(step.value,store.read(key,step.value)?.value);step=steps.next(cache.get(step.value));}
      return {window:step.value,manifest,stamp:token};
    });},
    writeWindow(key,request,options){return this.writePath(key,null,null,null,{...options,window:request});},
    createWindow(key,request,{additional=[]}={}){
      if(options.schemaVersion===2){
        const token=store.snapshot(()=>{
          const token=store.readToken([key,'$file']);
          if(tokenStamp(key,token)!==request.stamp)throw Error('Document journal token changed; reopen before creating');
          return token;
        });
        return this.writePath(key,null,null,null,{token,additional,window:{...request,insert:true}});
      }
      const manifest=store.snapshot(()=>{const rows=store.manifest(key);if(stamp(rows)!==request.stamp)throw Error('Document journal changed; reopen before creating');return rows;});
      return this.writePath(key,null,null,null,{manifest,additional,window:{...request,insert:true}});
    },
    readHistoryPage(key,request){return store.snapshot(()=>{
      const currentStamp=options.schemaVersion===2?tokenStamp(key,store.readToken([key])):stamp(store.manifest(key));
      if(currentStamp!==request.stamp)throw Error('Document journal changed; reopen before paging');
      const cache=new Map(),steps=parts.historyPageSteps(request);let step=steps.next();
      while(!step.done){const id=step.value;if(!cache.has(id))cache.set(id,store.read(key,id)?.value);step=steps.next(cache.get(id));}
      return step.value;
    });},
    readNote(key,account,id,expectedStamp){return store.snapshot(()=>{
      const token=options.schemaVersion===2?store.readToken([key,'$file']):null;
      const manifest=token?null:store.manifest(key),currentStamp=token?tokenStamp(key,token):stamp(manifest);
      if(currentStamp!==expectedStamp)throw Error('Document journal changed; reopen before reading');
      const cache=new Map(),read=id=>{if(!cache.has(id))cache.set(id,store.read(key,id)?.value);return cache.get(id);};
      const steps=parts.currentSteps(account);let step=steps.next();while(!step.done)step=steps.next(read(step.value));
      if(!step.value.supported||!Object.hasOwn(step.value.notes,id))throw Error('선택 메모의 전체 상태를 먼저 확인하세요.');
      const selected=parts.select(['contexts',account,'notes',id],read);if(!selected.found)throw Error('Missing selected note');
      return {entry:selected.value,...(token?{token}:{manifest}),stamp:currentStamp};
    });},
    read(key){return structuredClone(load(key).value);},
    readCurrent(key,account){
      if(options.schemaVersion===2)return this.readCurrentV2(key,account);
      return store.snapshot(()=>{
      const steps=parts.currentSteps(account),cache=new Map();let step=steps.next();
      if(!store.hasScope(key))return {projection:'journal_current_v1',supported:true,account,notes:{},stamp:stamp([])};
      while(!step.done){const id=step.value;if(!cache.has(id))cache.set(id,store.read(key,id)?.value);step=steps.next(cache.get(id));}
      const token=stamp(store.manifest(key));certify(key,step.value,token);return {...step.value,stamp:token};
    });},
    readWriteToken(key){return store.snapshot(()=>store.readToken([key,'$file']));},
    readSnapshot(key){return store.snapshot(()=>{
      const rows=store.scan(key),manifest=rows.map(row=>[row.id,row.version]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
      const token=options.schemaVersion===2?store.readToken([key,'$file']):null;
      const currentStamp=token?tokenStamp(key,token):stamp(manifest);
      return {value:rows.length?parts.decode(new Map(rows.map(row=>[row.id,row.value]))):null,...(token?{token}:{manifest}),stamp:currentStamp};
    });},
    readPath(key,path,shallow=false){
      if(!Array.isArray(path)||path.some(key=>typeof key!=='string'))throw Error('Invalid document path');
      return store.snapshot(()=>{
        const steps=parts.selectSteps(path,shallow);let step=steps.next();
        const token=options.schemaVersion===2?store.readToken([key]):null;
        if(!store.hasScope(key))return {projection:'path_v1',stamp:token?tokenStamp(key,token):stamp([]),found:false,...(shallow&&!path.length?{partIds:[]}: {})};
        while(!step.done)step=steps.next(store.read(key,step.value)?.value);
        const manifest=!token||shallow&&!path.length?store.manifest(key):null;
        return {projection:'path_v1',stamp:token?tokenStamp(key,token):stamp(manifest),...step.value,...(shallow&&!path.length?{partIds:manifest.map(([id])=>id)}:{})};
      });
    },
    write(key,value,expected){return this.commit([{key,value,expected}]);},
    treeOrders(){return store.snapshot(()=>treeOrderState({readOnly:true}).orders);},
    swapTreeSiblings({parentId,ids,index,nextIndex,expected},verifyFile){
      const idOk=id=>typeof id==='string'&&id.length>0&&id.length<=256;
      if(options.schemaVersion!==2||parentId!==null&&!idOk(parentId)||!Array.isArray(ids)||ids.length>5000
        ||!ids.every(idOk)||new Set(ids).size!==ids.length||![index,nextIndex].every(i=>Number.isInteger(i)&&i>=0&&i<ids.length)
        ||Math.abs(index-nextIndex)!==1||!(expected===null||Array.isArray(expected)&&expected.length<=5000&&expected.every(idOk)))
        throw Error('Invalid sibling order request');
      const journal='value:nownote.history.v1';
      const plan=store.snapshot(()=>{
        const token=store.readToken(editorScopes(journal));
        const {account,file,orders,all}=treeOrderState();
        verifyFile(file);
        let check=journalWindow.settingsSteps(),step=check.next();
        while(!step.done)step=check.next(store.read(journal,step.value)?.value);
        const old=orders.find(entry=>entry.parentId===parentId);
        if(!same(old?.ids??null,expected))throw Error('Memo order changed');
        journalCatalog.treeOrderProof(store,journal,account,parentId,ids,index,nextIndex);
        const ordered=[...ids];
        [ordered[index],ordered[nextIndex]]=[ordered[nextIndex],ordered[index]];
        const updated=all.filter(entry=>entry.account!==account||entry.parentId!==parentId);
        if(updated.length>=2000)throw Error('Memo order limit reached');
        updated.push({account,parentId,ids:ordered});
        return {token,before:file.metadata,after:{...file.metadata,treeOrders:updated},ordered};
      });
      this.writePath('$file',['metadata'],plan.before,plan.after,{token:plan.token});
      return {ok:true,ids:plan.ordered};
    },
    writePath(key,path,expected,value,{manifest=null,token=null,additional=[],window=null,editorOnly=false}={}){
      let promotedCertificate=null;
      const plan=store.snapshot(()=>{
        if(window&&!manifest&&!token)throw Error('A journal Window requires a complete revision manifest or token');
        if(token&&!same(store.readToken(token.dependencies.map(row=>row.scope)),token))throw Error('Document journal token changed');
        if(editorOnly&&(!window||window.insert||!same(token?.dependencies.map(row=>row.scope),editorScopes(key).sort())))
          throw Error('선택 메모 전용 저장 기준이 필요합니다.');
        const currentStamp=window?(token?tokenStamp(key,token):stamp(manifest)):null;
        const proof=editorOnly?journalCatalog.editorWindowProof(store,key,window.account,window.id):window?certificate(key,window.account,currentStamp):null;
        const inspected=editorOnly?undefined:current=>certify(key,current,currentStamp);
        const checks=[],reads=new Map(),steps=window?(window.insert?journalWindow.insertSteps(window,proof,inspected):journalWindow.writeSteps(window,proof,inspected)):parts.replaceSteps(path,expected,value);let step=steps.next();
        while(!step.done){
          const id=step.value,row=reads.has(id)?reads.get(id):store.read(key,id);reads.set(id,row);
          if(!row)throw Error('Missing document part');
          checks.push({scope:key,id,...row});step=steps.next(row.value);
        }
        if(window){
          const range=step.value.range,ids=token?store.rangeIds(key,range.id,range.prefix)
            :manifest.map(([id])=>id).filter(id=>id===range.id||id.startsWith(range.prefix)).sort();
          if(!same(journalWindow.visibleIds(ids,range),range.ids))throw Error('Document Window parts conflict');
          range.ids=ids;
        }
        const extras=[];
        for(const update of additional){
          if(update.key===key)throw Error('Duplicate document scope');
          const rows=store.scan(update.key),before=new Map(rows.map(row=>[row.id,row.value]));
          if(!same(rows.length?parts.decode(before):null,update.expected))throw Error('Document metadata changed');
          checks.push(...rows.map(row=>({scope:update.key,...row})));
          extras.push(...parts.delta(before,parts.encode(update.value)).map(change=>({scope:update.key,id:change.id,kind:change.remove?'remove':'put',value:change.value,
            expectedVersion:rows.find(row=>row.id===change.id)?.version||0})));
        }
        return {...step.value,checks,extras};
      });
      const actions=plan.changes.map(change=>({scope:key,id:change.id,kind:change.remove?'remove':'put',value:change.value,
        expectedVersion:plan.checks.find(row=>row.scope===key&&row.id===change.id)?.version||0})).concat(plan.extras);
      try{
        const committed=store.commit(actions,{checks:plan.checks,ranges:[{scope:key,...plan.range}],manifests:manifest?[{scope:key,rows:manifest}]:[],
          ...(token?{tokenChecks:[token],receiptScopes:token.dependencies.map(row=>row.scope)}:{})});
        const versions=token?committed.versions:committed;
        const nextManifest=manifest?new Map(manifest):null;
        actions.forEach((action,i)=>{if(nextManifest&&action.scope===key)action.kind==='remove'?nextManifest.delete(action.id):nextManifest.set(action.id,versions[i]);});
        const rows=nextManifest?[...nextManifest].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0):null;
        const nextStamp=token?tokenStamp(key,committed.token):rows?stamp(rows):null;
        if(window&&!editorOnly&&currentCertificate){
          promotedCertificate={...currentCertificate,stamp:nextStamp,dataVersion:store.dataVersion(),view:{...currentCertificate.view,
            notes:window.insert?{...currentCertificate.view.notes,[window.id]:null}:currentCertificate.view.notes}};
        }
        return {projection:'path_write_v1',partsWritten:actions.length,bytesWritten:Buffer.byteLength(JSON.stringify(actions)),
          ...(editorOnly?{catalogStamp:catalogStamp(window.account,committed.token)}:{}),
          ...(token?{token:committed.token,stamp:nextStamp}:rows?{manifest:rows,stamp:nextStamp}:{})};
      }finally{cache.clear();currentCertificate=promotedCertificate;}
    },
    commit(updates,{journal=null,token=null,renewToken=false}={}){
      let guarded=null;
      if(journal)guarded=store.snapshot(()=>{
        const token=options.schemaVersion===2?store.readToken([...new Set([journal.key,...updates.map(item=>item.key)])]):null;
        const rows=token?null:store.manifest(journal.key);
        if(typeof journal.stamp!=='string'||(token?tokenStamp(journal.key,token):stamp(rows))!==journal.stamp)
          throw Error('Document journal changed; reopen before saving settings');
        const steps=journalWindow.settingsSteps();let step=steps.next();
        while(!step.done)step=steps.next(store.read(journal.key,step.value)?.value);
        return {scope:journal.key,rows,token};
      });
      if(!Array.isArray(updates)||new Set(updates.map(item=>item.key)).size!==updates.length)throw Error('Invalid storage transaction');
      const pending=[],actions=[];
      for(const {key,value,expected} of updates){
        const before=load(key);
        if(expected!==undefined&&!same(before.value,expected))throw Error('Storage changed in another window. No data was overwritten.');
        const after=parts.encode(value),changes=parts.delta(before.parts,after);
        for(const change of changes)actions.push({scope:key,id:change.id,kind:change.remove?'remove':'put',
          value:change.value,expectedVersion:before.rows.get(change.id)||0});
        pending.push({key,value,after,rows:new Map(before.rows)});
      }
      if(!actions.length&&!guarded&&!token)return {partsWritten:0,bytesWritten:0};
      let committed;
      try{committed=store.commit(actions,{manifests:guarded&&!guarded.token?[guarded]:[],tokenChecks:[...(guarded?.token?[guarded.token]:[]),...(token?[token]:[])],
        receiptScopes:renewToken?token.dependencies.map(row=>row.scope):null,
        checks:guarded?[{scope:guarded.scope,id:'$root',...store.read(guarded.scope,'$root')}]:[]});}catch(error){cache.clear();throw error;}
      const versions=renewToken?committed.versions:committed;
      actions.forEach((action,i)=>{
        const rows=pending.find(item=>item.key===action.scope).rows;
        action.kind==='remove'?rows.delete(action.id):rows.set(action.id,versions[i]);
      });
      for(const {key,value,after,rows} of pending)cache.set(key,{rows,parts:after,value:structuredClone(value)});
      return {partsWritten:actions.length,bytesWritten:Buffer.byteLength(JSON.stringify(actions)),...(renewToken?{token:committed.token}:{})};
    },
    inspect(key){return store.scan(key);},
    close(){cache.clear();currentCertificate=null;store.close();},
  };
}
module.exports={createPartitionedStore};
