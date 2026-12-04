const fs=require('node:fs');
const path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {createPartitionedStore}=require('./partitioned-store.cjs');
const {assertProfileFile}=require('./document-store.cjs');
const {DatabaseSync}=require('node:sqlite');
const parts=require('./app/document-parts.js');
const {isDeepStrictEqual}=require('node:util');
const receive=require('./journal-receive.cjs');
const FORMAT='nownote-sqlite-parts-v1',META='$file';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const databases=new Map();
const storageOptions=new Map();
const markerPath=storePath=>`${storePath}.sqlite`;
function assertTokenProfilePath(storePath,profileDirectory){
  for(const filename of [storePath,markerPath(storePath),storePath+'.original-v1.json'])assertProfileFile(filename,profileDirectory);
}
function sha256File(filename){
  const digest=createHash('sha256'),buffer=Buffer.allocUnsafe(256*1024),fd=fs.openSync(filename,'r');
  try{
    for(let count;(count=fs.readSync(fd,buffer,0,buffer.length,null))>0;)digest.update(buffer.subarray(0,count));
    return digest.digest('hex');
  }finally{fs.closeSync(fd);}
}
function assertTokenUpgradeReady(storePath){
  const filename=markerPath(storePath);
  const blocked=message=>Object.assign(Error(message),{code:'NOWNOTE_V2_PREFLIGHT_BLOCKED'});
  const db=new DatabaseSync(filename,{readOnly:true});
  try{
    db.exec('BEGIN');
    const query=db.prepare('SELECT payload FROM documents WHERE scope=? AND id=?');
    const read=(scope,path,shallow=false)=>{
      if(!db.prepare('SELECT 1 FROM documents WHERE scope=? LIMIT 1').get(scope))return {found:false};
      const steps=parts.selectSteps(path,shallow);let step=steps.next();
      while(!step.done){
        const row=query.get(scope,step.value);
        step=steps.next(row?JSON.parse(row.payload):undefined);
      }
      return step.value;
    };
    const metadata=read(META,[]);
    if(!metadata.found||!metadata.value)throw Error('Missing document file metadata');
    const original=originalState(metadata.value),copy=storePath+'.original-v1.json';
    if(original.pending)throw blocked('보호 전환을 마친 뒤 저장소를 이전할 수 있습니다.');
    if(original.required!==fs.existsSync(copy)||original.required&&sha256File(copy)!==original.hash)
      throw blocked('보존 원본을 확인하지 못해 저장 형식을 이전하지 않았습니다.');
    const scope='value:nownote.history.v1',operations=read(scope,['protection_operations'],true);
    if(operations.found){
      if(operations.part?.type!=='object')throw blocked('보호 전환 기록을 복구한 뒤 저장소를 이전할 수 있습니다.');
      for(const [id] of operations.part.entries){
        if(read(scope,['protection_operations',id,'phase']).value!=='complete')
          throw blocked('보호 전환을 마친 뒤 저장소를 이전할 수 있습니다.');
      }
    }
  }finally{db.close();}
}
function openProductStore(storePath,{profileDirectory,approveLegacy,approveUpgrade,onUpgradeBlocked}={}){
  const filename=markerPath(storePath);
  assertTokenProfilePath(storePath,profileDirectory);
  const pointer=fs.existsSync(storePath)&&fs.statSync(storePath).size<=256?fs.readFileSync(storePath):null;
  if(!pointer||JSON.parse(pointer.toString('utf8')).storage_backend!==FORMAT){
    initialize(storePath,{approveLegacy});
    return historyProtocol(storePath);
  }
  if(!fs.existsSync(filename))throw Error('Document database is missing; original files were not replaced.');
  const probe=new DatabaseSync(filename,{readOnly:true});
  let version;
  try{version=probe.prepare('PRAGMA user_version').get().user_version;}finally{probe.close();}
  if(![1,2].includes(version))throw Error('Unsupported document store version');
  if(databases.has(filename))throw Error('저장소가 이미 열려 있어 이전할 수 없습니다.');
  storageOptions.set(filename,{schemaVersion:2,profileDirectory,approveUpgrade:evidence=>{
    assertTokenUpgradeReady(storePath);
    if(typeof approveUpgrade!=='function'||approveUpgrade(evidence)!==true)return false;
    assertTokenProfilePath(storePath,profileDirectory);
    if(fs.statSync(storePath).size!==pointer.length||!pointer.equals(fs.readFileSync(storePath)))throw Error('이전 승인 중 저장소가 변경되어 중단했습니다.');
    assertTokenUpgradeReady(storePath);
    return true;
  }});
  try{
    initialize(storePath,{approveLegacy});
    storageOptions.set(filename,{schemaVersion:2,profileDirectory});
    return 2;
  }catch(error){
    storageOptions.delete(filename);
    if(!['NOWNOTE_V2_DECLINED','NOWNOTE_V2_PREFLIGHT_BLOCKED'].includes(error.code))throw error;
    if(error.code==='NOWNOTE_V2_PREFLIGHT_BLOCKED')onUpgradeBlocked?.(error.message);
    initialize(storePath,{approveLegacy});
    return 1;
  }
}
function historyProtocol(storePath){return storageOptions.get(markerPath(storePath))?.schemaVersion===2?2:1;}
function open(storePath){
  const filename=markerPath(storePath);
  if(historyProtocol(storePath)===2)assertTokenProfilePath(storePath,storageOptions.get(filename).profileDirectory);
  if(!fs.existsSync(filename))throw Error('Document database is missing; original files were not replaced.');
  if(!databases.has(filename))databases.set(filename,createPartitionedStore(filename,storageOptions.get(filename)));
  return databases.get(filename);
}
function atomic(filename,bytes,temp=`${filename}.${randomUUID()}.tmp`){
  let owned=null;
  try{
    const fd=fs.openSync(temp,'wx');try{owned=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    fs.renameSync(temp,filename);
  }finally{
    if(owned){
      try{
        const current=fs.lstatSync(temp,{bigint:true});
        if(!current.isSymbolicLink()&&current.dev===owned.dev&&current.ino===owned.ino)fs.unlinkSync(temp);
      }catch(error){if(error.code!=='ENOENT')throw error;}
    }
  }
}
function assertLegacyProtectionSettled(values){
  const fail=()=>Error('기존 보호 전환을 먼저 완료한 뒤 저장 형식을 이전하세요. 원본과 원작업은 변경하지 않았습니다.');
  const pending=Object.entries(values).map(([key,value])=>{
    if(typeof value!=='string')return value;
    try{return JSON.parse(value);}catch{if(key==='nownote.history.v1')throw fail();return null;}
  });
  while(pending.length){
    const value=pending.pop();if(!value||typeof value!=='object')continue;
    if(Object.hasOwn(value,'protection_operations')){
      const operations=value.protection_operations;
      if(!operations||typeof operations!=='object'||Array.isArray(operations)
        ||Object.values(operations).some(marker=>!marker||marker.phase!=='complete'))throw fail();
    }
    for(const child of Object.values(value))if(child&&typeof child==='object')pending.push(child);
  }
}
function assertMigrationFiles(storePath){
  const database=markerPath(storePath);
  for(const filename of [storePath,storePath+'.original-v1.json',database,...['-wal','-shm','-journal'].map(ext=>database+ext)]){
    const file=fs.lstatSync(filename,{throwIfNoEntry:false});
    if(file&&(!file.isFile()||file.isSymbolicLink()||file.nlink!==1))
      throw Error('저장소 이전 파일이 일반 단독 파일이 아닙니다. 기존 자료는 보존했습니다.');
  }
}
function initialize(storePath,{syntheticLegacy=false,approveLegacy=null}={}){
  fs.mkdirSync(path.dirname(storePath),{recursive:true});
  assertMigrationFiles(storePath);
  const exists=fs.existsSync(storePath),bytes=exists?fs.readFileSync(storePath):null;
  const original=exists?JSON.parse(bytes.toString('utf8')):{version:1,updatedAt:null,values:{}};
  if(original.storage_backend===FORMAT){open(storePath);return;}
  if(!original.values||typeof original.values!=='object'||Array.isArray(original.values))throw Error('Invalid legacy desktop store');
  if(exists){
    const qa=path.resolve('D:/tmp/nownote-241-migration');
    const resolved=fs.realpathSync.native(path.dirname(storePath));
    const relative=path.relative(qa,resolved);
    const synthetic=syntheticLegacy&&relative&&!relative.startsWith('..')&&!path.isAbsolute(relative);
    if(!synthetic){
      const evidence=Object.freeze({profileDirectory:resolved,sourceSha256:hash(bytes),byteLength:bytes.length});
      if(typeof approveLegacy!=='function'||approveLegacy(evidence)!==true){
        const error=Error('Existing profile migration is not enabled. 원본을 보존했으며 전환 승인이 필요합니다.');
        if(typeof approveLegacy==='function')error.code='NOWNOTE_MIGRATION_DECLINED';
        throw error;
      }
      assertMigrationFiles(storePath);
      if(hash(fs.readFileSync(storePath))!==evidence.sourceSha256)throw Error('Migration source changed while approval was pending; original preserved.');
    }
    // Old encrypted bundles bind their exact store inventory; a retained copy cannot be appended to them.
    assertLegacyProtectionSettled(original.values);
  }
  const filename=markerPath(storePath);
  const database=createPartitionedStore(filename);
  try{
    const digest=hash(bytes||Buffer.from('new profile'));
    const previous=database.read(META);
    if(previous){if(previous.importHash!==digest)throw Error('Migration source changed; database preserved.');}
    else{
      const {values,...metadata}=original;
      const updates=Object.entries(values).map(([key,value])=>({key:`value:${key}`,value,expected:null}));
      updates.push({key:META,value:{metadata,keys:Object.keys(values),importHash:digest,
        original:{required:Boolean(bytes),hash:bytes?digest:null,pending:null}},expected:null});
      database.commit(updates);
    }
    const reconstructed=snapshot(database).store;
    if(!isDeepStrictEqual(reconstructed,original))throw Error('Migration verification failed; original preserved.');
    if(bytes){
      assertMigrationFiles(storePath);
      const backup=`${storePath}.original-v1.json`;
      if(fs.existsSync(backup)){if(hash(fs.readFileSync(backup))!==digest)throw Error('Original backup changed');}
      else{
        const fd=fs.openSync(backup,'wx');try{fs.writeFileSync(fd,bytes);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
      }
      if(hash(fs.readFileSync(storePath))!==digest)throw Error('Legacy writer changed the source; migration not published.');
    }
    atomic(storePath,Buffer.from(JSON.stringify({storage_backend:FORMAT,version:2})));
  }finally{database.close();}
}
function snapshot(database){
  const file=database.read(META);if(!file)throw Error('Missing document file metadata');
  const store={...file.metadata,values:{}};
  for(const key of file.keys)Object.defineProperty(store.values,key,{value:database.read(`value:${key}`),enumerable:true,writable:true,configurable:true});
  return {store,hash:hash(JSON.stringify(store))};
}
function read(storePath){return snapshot(open(storePath));}
function originalState(file){
  const state=file.original||{required:file.importHash!==hash(Buffer.from('new profile')),hash:file.importHash,pending:null};
  const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
  if(typeof state.required!=='boolean'||state.required&&!digest(state.hash)||!state.required&&state.pending
    ||state.pending&&(!digest(state.pending.before)||!digest(state.pending.after)||state.pending.before!==state.hash))
    throw Error('Invalid retained original state; original preserved.');
  return state;
}
function info(storePath){
  const row=open(storePath).read(META);if(!row)throw Error('Missing document file metadata');
  return {...row.metadata,keys:row.keys,retainedOriginal:originalState(row).required||fs.existsSync(storePath+'.original-v1.json')};
}
function retained(storePath){
  const database=open(storePath),file=database.read(META),state=originalState(file),filename=storePath+'.original-v1.json';
  const prefix=path.basename(filename)+'.',temporary=state.pending?.temporary;
  if(temporary!==undefined&&(typeof temporary!=='string'||!temporary.startsWith(prefix)
    ||!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.tmp$/.test(temporary.slice(prefix.length))))
    throw Error('Invalid original temporary receipt; copies preserved.');
  const fold=name=>name.toLowerCase();
  const candidates=fs.readdirSync(path.dirname(filename)).filter(name=>fold(name).startsWith(fold(prefix))&&fold(name).endsWith('.tmp'));
  if(candidates.some(name=>!temporary||fold(name)!==fold(temporary)))throw Error('Untracked original temporary copy; inspection required.');
  if(!state.required){if(fs.existsSync(filename))throw Error('Unexpected retained original; inspection required.');return null;}
  let bytes;
  try{
    if(fs.lstatSync(filename).isSymbolicLink())throw Error('Original cannot be a link');
    bytes=fs.readFileSync(filename);
  }catch{throw Error('Retained original is missing or unreadable; protection cannot complete.');}
  const digest=hash(bytes);
  if(state.pending){
    if(digest!==state.pending.before&&digest!==state.pending.after)throw Error('Retained original changed during protection; original preserved.');
    const actual=temporary&&candidates.find(name=>fold(name)===fold(temporary));
    if(actual){
      const candidate=path.join(path.dirname(filename),actual);
      if(historyProtocol(storePath)===2)assertProfileFile(candidate,storageOptions.get(markerPath(storePath)).profileDirectory);
      if(fs.lstatSync(candidate).isSymbolicLink()||hash(fs.readFileSync(candidate))!==state.pending.after
        ||hash(fs.readFileSync(filename))!==digest)throw Error('Original temporary copy changed; all copies preserved.');
      fs.unlinkSync(candidate);
    }
    database.write(META,{...file,original:{required:true,hash:digest,pending:null}},file);
  }else if(digest!==state.hash)throw Error('Retained original changed; original preserved.');
  let value;
  try{value=JSON.parse(bytes.toString('utf8'));}catch{throw Error('Retained original is invalid; original preserved.');}
  if(!value||typeof value!=='object'||!value.values||typeof value.values!=='object'||Array.isArray(value.values))throw Error('Retained original is invalid; original preserved.');
  return {database,filename,bytes,digest,value};
}
function originalValue(value){
  if(value==null)return null;
  if(typeof value==='string'){
    try{value=JSON.parse(value);}catch{throw Error('Unsupported original JSON encoding; original preserved.');}
  }
  if(!value||Object.prototype.toString.call(value)!=='[object Object]')throw Error('Unsupported original JSON root; original preserved.');
  return value;
}
function readOriginal(storePath,key){
  const copy=retained(storePath);return copy?originalValue(copy.value.values[key]):null;
}
function casOriginal(storePath,key,value,expected,token=null){
  if(expected===undefined)throw Error('Original comparison is required');
  if(!value||Object.prototype.toString.call(value)!=='[object Object]'||typeof value.toJSON==='function')throw Error('Original replacement must be a JSON object');
  const copy=retained(storePath);if(!copy)throw Error('No retained original exists');
  if(JSON.stringify(originalValue(copy.value.values[key]))!==JSON.stringify(expected))throw Error('Retained original changed; no data was overwritten.');
  const replacement=typeof copy.value.values[key]==='string'?JSON.stringify(value):value;
  const next={...copy.value,values:{...copy.value.values,[key]:replacement}},bytes=Buffer.from(JSON.stringify(next,null,2)+'\n'),after=hash(bytes);
  if(token&&!isDeepStrictEqual(copy.database.readWriteToken('value:nownote.history.v1'),token))
    throw Error('Document journal token changed');
  if(after===copy.digest)return {ok:true};
  const temporary=path.basename(copy.filename)+'.'+randomUUID()+'.tmp';
  const file=copy.database.read(META),pending={...file,original:{required:true,hash:copy.digest,pending:{before:copy.digest,after,temporary}}};
  const prepared=copy.database.commit([{key:META,value:pending,expected:file}],{token,renewToken:Boolean(token)});
  if(hash(fs.readFileSync(copy.filename))!==copy.digest)throw Error('Retained original changed; no data was overwritten.');
  atomic(copy.filename,bytes,path.join(path.dirname(copy.filename),temporary));
  const completed=copy.database.commit([{key:META,value:{...pending,original:{required:true,hash:after,pending:null}},expected:pending}],
    {token:prepared.token??null,renewToken:Boolean(token)});
  return {ok:true,...(completed.token?{token:completed.token}:{})};
}
function readKey(storePath,key){return open(storePath).read(`value:${key}`);}
function readKeyPath(storePath,key,segments,shallow=false){return open(storePath).readPath(`value:${key}`,segments,shallow);}
function readKeySnapshot(storePath,key){return open(storePath).readSnapshot(`value:${key}`);}
function readKeyCurrent(storePath,key,account){return open(storePath).readCurrent(`value:${key}`,account);}
function readKeyNote(storePath,key,account,id,stamp){return open(storePath).readNote(`value:${key}`,account,id,stamp);}
function readKeyHistoryPage(storePath,key,request){return open(storePath).readHistoryPage(`value:${key}`,request);}
function readKeyWindow(storePath,key,request,{editorOnly=false}={}){
  const db=open(storePath);
  if(!editorOnly)return db.readWindow(`value:${key}`,request);
  if(historyProtocol(storePath)!==2)throw Error('선택 메모는 SQLite v2 저장소에만 지원됩니다.');
  return db.readWindowV2(`value:${key}`,request,{editorOnly});
}
function writeKeyWindow(storePath,key,request,manifest){
  const database=open(storePath),file=database.read(META);
  if(!file.keys.includes(key))throw Error('History storage must be initialized first');
  const next={...file,metadata:{...file.metadata,updatedAt:new Date().toISOString()}};
  return database.writeWindow(`value:${key}`,request,{manifest,additional:[{key:META,expected:file,value:next}]});
}
function writeKeyWindowV2(storePath,key,request,token,{editorOnly=false}={}){
  if(historyProtocol(storePath)!==2)throw Error('Native token protocol is not enabled');
  const database=open(storePath),file=database.read(META);
  if(!file.keys.includes(key))throw Error('History storage must be initialized first');
  const next={...file,metadata:{...file.metadata,updatedAt:new Date().toISOString()}};
  return database.writeWindowV2(`value:${key}`,request,{token,editorOnly,additional:[{key:META,expected:file,value:next}]});
}
function readDesktopReceiveTarget(storePath,{account,id,stamp}){
  if(historyProtocol(storePath)!==2||typeof stamp!=='string'||!stamp)return {status:'unsupported'};
  const identity=JSON.parse(account);
  if(!Array.isArray(identity)||identity.length!==2||!identity.every(value=>typeof value==='string'&&value)
    ||JSON.stringify(identity)!==account)throw Error('선택 수신 계정을 확인하세요.');
  const key='value:nownote.history.v1';
  const snapshot=open(storePath).readWindowV2(key,{account,id},{editorOnly:true,expectedCatalogStamp:stamp});
  if(!receive.clean(snapshot.window.entry))return {status:'held'};
  return {status:'ready',account,owner:identity[1],id,snapshot};
}
function writeDesktopReceiveTarget(storePath,target,remote){
  if(target?.status!=='ready')return {status:'held'};
  const {account,owner,id,snapshot}=target,key='nownote.history.v1';
  if(open(storePath).journalCatalogStamp(`value:${key}`,account)!==snapshot.catalogStamp)
    throw Error('수신 전에 메모 또는 저장 기준이 변경되었습니다.');
  const applied=receive.applyCurrent(snapshot.window.entry,remote,{owner,id});
  if(applied.status!=='ready')return applied;
  const receipt=writeKeyWindowV2(storePath,key,{account,id,expected:snapshot.window,next:applied.next},snapshot.token,{editorOnly:true});
  return {status:'applied',stamp:receipt.catalogStamp};
}
function createKeyWindow(storePath,key,request){
  const database=open(storePath),file=database.read(META);
  if(!file.keys.includes(key))throw Error('History storage must be initialized first');
  const next={...file,metadata:{...file.metadata,updatedAt:new Date().toISOString()}};
  return database.createWindow(`value:${key}`,request,{additional:[{key:META,expected:file,value:next}]});
}
function writeKeyPath(storePath,key,segments,expected,value,manifest){
  const database=open(storePath),file=database.read(META);
  if(!file.keys.includes(key))throw Error('History storage must be initialized first');
  const next={...file,metadata:{...file.metadata,updatedAt:new Date().toISOString()}};
  return database.writePath(`value:${key}`,segments,expected,value,{manifest,additional:[{key:META,expected:file,value:next}]});
}
function writeKeyPathV2(storePath,key,segments,expected,value,token){
  if(historyProtocol(storePath)!==2)throw Error('Native token protocol is not enabled');
  const database=open(storePath),file=database.read(META);
  if(!file.keys.includes(key))throw Error('History storage must be initialized first');
  const next={...file,metadata:{...file.metadata,updatedAt:new Date().toISOString()}};
  return database.writePath(`value:${key}`,segments,expected,value,{token,additional:[{key:META,expected:file,value:next}]});
}
function writeKey(storePath,key,value,expected,token=null,renewToken=false){
  const database=open(storePath),file=database.read(META);
  const next={...file,metadata:{...file.metadata,updatedAt:new Date().toISOString()},keys:file.keys.includes(key)?file.keys:[...file.keys,key]};
  const result=database.commit([{key:`value:${key}`,value,expected},{key:META,value:next,expected:file}],{token,renewToken});
  return {...result,updatedAt:next.metadata.updatedAt};
}
function writeHistoryCompanion(storePath,key,value,expected,token){
  if(!['nownote.web.settings.v1','nownote.web.v1','nownote.library.v1'].includes(key))throw Error('Unsupported journal companion key');
  const database=open(storePath),journal='value:nownote.history.v1';
  // Renew only an exact current journal/metadata grant, inside the companion transaction.
  const current=token&&isDeepStrictEqual(database.readWriteToken(journal),token);
  if(!current||originalState(database.read(META)).pending)return writeKey(storePath,key,value,expected);
  return writeKey(storePath,key,value,expected,token,true);
}
function writeSettings(storePath,request,token=null){
  if(!request||Object.keys(request).sort().join(',')!=='expected,next,stamp'||request.expected===undefined
    ||!request.next||typeof request.next!=='object'||Array.isArray(request.next))throw Error('Invalid settings save request');
  const database=open(storePath),file=database.read(META),key='nownote.web.settings.v1';
  if(originalState(file).pending)throw Error('Protection transition prevents settings save');
  const next={...file,metadata:{...file.metadata,updatedAt:new Date().toISOString()},keys:file.keys.includes(key)?file.keys:[...file.keys,key]};
  const journalKey='value:nownote.history.v1';
  const current=token&&isDeepStrictEqual(database.readWriteToken(journalKey),token)?token:null;
  const saved=database.commit([{key:`value:${key}`,value:request.next,expected:request.expected},{key:META,value:next,expected:file}],
    {journal:{key:journalKey,stamp:request.stamp},token:current,renewToken:Boolean(current)});
  return {ok:true,updatedAt:next.metadata.updatedAt,...(saved.token?{token:saved.token}:{})};
}
function update(storePath,transform,expectedHash){
  const database=open(storePath),before=snapshot(database);
  if(expectedHash!==undefined&&expectedHash!==before.hash)throw Error('NowNote store changed since preview');
  const after=transform(structuredClone(before.store));after.updatedAt=new Date().toISOString();
  const file=database.read(META),{values,...metadata}=after;
  if(file.keys.some(key=>!Object.hasOwn(values,key)))throw Error('Removing storage keys requires explicit migration');
  database.commit([...Object.entries(values).map(([key,value])=>({key:`value:${key}`,value,expected:before.store.values[key]??null})),
    {key:META,value:{...file,metadata,keys:Object.keys(values)},expected:file}]);
  return snapshot(database);
}
function closeAll(){for(const database of databases.values())database.close();databases.clear();storageOptions.clear();}
module.exports={FORMAT,initialize,read,readKey,readKeyPath,readKeySnapshot,readKeyCurrent,readKeyNote,readKeyHistoryPage,readKeyWindow,writeKeyWindow,createKeyWindow,writeKeyPath,writeKey,writeHistoryCompanion,writeSettings,readOriginal,casOriginal,info,update,closeAll,
  openProductStore,historyProtocol,writeKeyWindowV2,writeKeyPathV2,
  treeOrders(file){return historyProtocol(file)===2?open(file).treeOrders():[];},
  swapTreeSiblings(file,request){
    if(historyProtocol(file)!==2)throw Error('SQLite v2 is required');
    return open(file).swapTreeSiblings(request,metadata=>{
      if(originalState(metadata).pending)throw Error('Protection transition prevents reorder');
    });
  },
  readDesktopReceiveTarget,writeDesktopReceiveTarget,
  automaticSyncPlan:(file,key,request)=>open(file).automaticSyncPlan(`value:${key}`,request),
  selectedAutomaticPlan:(file,key,request)=>open(file).selectedAutomaticPlan(`value:${key}`,request),
  readDesktopStartup:(file,key,request)=>open(file).readDesktopStartup(`value:${key}`,request),
  writeDesktopStartup(file,value,grant){
    const key='nownote.web.v1',expected=open(file).startupWriteBaseline(`value:${key}`,grant);
    return writeKey(file,key,value,expected,grant);
  },
  readJournalCatalog:(file,key,account)=>open(file).readJournalCatalog(`value:${key}`,account),
  readJournalEditor:(file,key,request)=>open(file).readJournalEditor(`value:${key}`,request),
  journalCatalogStamp:(file,key,account)=>open(file).journalCatalogStamp(`value:${key}`,account),
  queryJournalCatalog:(file,key,request)=>open(file).queryJournalCatalog(`value:${key}`,request)};
