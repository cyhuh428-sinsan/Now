const parts=require('./app/document-parts.js');

const draftFields=['local_id','owner_id','note_type','title','parent_local_id','level','deleted_at','source'];
const rawFields=['local_id','owner_id','note_type','source'];
const unavailable=()=>Error('선택한 메모를 확인할 수 없습니다.');
const blockReference=/!\[\[nownote:([^/\n\]]+)\/([^#\n\]]+)#\^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\]\]/g;
function hasBacklink(content,term){
  const markdown=content.replace(/```[\s\S]*?(?:```|$)/g,'').replace(/`[^`]*`/g,'').replace(blockReference,'');
  for(const match of markdown.matchAll(/\[\[([^\]]+)\]\]/g))if(match[1].trim().toLowerCase()===term)return true;
  return false;
}

function accountDirectory(store,key,account){
  let identity;
  try{identity=JSON.parse(account);}catch{throw unavailable();}
  if(!Array.isArray(identity)||identity.length!==2||identity.some(value=>typeof value!=='string')
    ||!identity[1]||JSON.stringify(identity)!==account)throw unavailable();
  if(!store.hasScope(key))return {status:'missing'};
  // Reuse directory validation only inside this immutable storage snapshot.
  const validated=new Map(),rows=new Map();
  const readDirectory=path=>{
    const steps=parts.selectSteps(path,true,validated);
    let next=steps.next();
    while(!next.done){
      if(!rows.has(next.value))rows.set(next.value,store.read(key,next.value)?.value);
      next=steps.next(rows.get(next.value));
    }
    const part=next.value.part;
    return part?.type==='object'?new Map(part.entries):null;
  };
  const root=readDirectory([]);
  if(!root||root.size!==2||root.get('schema_version')?.value!==1||!root.has('contexts'))return {status:'unsupported'};
  const path=['contexts',account],context=readDirectory(path);
  if(!context)return {status:'missing'};
  if(!context.has('notes')||[...context.keys()].some(field=>!['notes','wiki_lifecycle','wiki_ingest_operations'].includes(field)))
    return {status:'unsupported'};
  const entries=readDirectory([...path,'notes']);
  return entries?{status:'ready',entries,readDirectory,path:[...path,'notes'],owner:identity[1],notesOnly:context.size===1}:{status:'unsupported'};
}

function summarizeNote(store,key,directory,id){
  if(!directory.entries.has(id)||/^wiki(?:[-:]|$)/.test(id))return null;
  const path=[...directory.path,id];
  const entry=directory.readDirectory(path);
  if(!entry||!entry.has('draft')||!entry.has('raw')||!entry.has('base')||!entry.has('outbox'))throw unavailable();
  const draft=store.summarizeObject(key,JSON.stringify([...path,'draft']),draftFields);
  const item=draft.value;
  if(item.local_id!==id||item.owner_id!==directory.owner)throw unavailable();
  if(item.note_type!=='tree'||String(item.source||'').startsWith('wiki'))return null;
  const raw=store.summarizeObject(key,JSON.stringify([...path,'raw']),rawFields);
  if(raw.value.local_id!==id||raw.value.owner_id!==directory.owner||raw.value.note_type!==item.note_type
    ||String(raw.value.source||'').startsWith('wiki'))throw unavailable();
  const base=store.summarizeObject(key,JSON.stringify([...path,'base']),['crypto_epoch']);
  if(!Number.isInteger(item.level)||item.level<1||typeof item.title!=='string'
    ||!(item.parent_local_id===null||typeof item.parent_local_id==='string')||item.parent_local_id===id
    ||!(item.deleted_at===null||item.deleted_at===undefined||typeof item.deleted_at==='string')
    ||draft.bodyFields!==1||raw.bodyFields!==1||!Number.isSafeInteger(base.value.crypto_epoch)||base.value.crypto_epoch<0)throw unavailable();
  const locked=draft.protected||raw.protected||draft.bodyKind!==1||raw.bodyKind!==1||base.protected||base.value.crypto_epoch!==0
    ||['protection_record','protectionScope'].some(field=>entry.has(field)&&entry.get(field)?.value!==null);
  const outbox=store.read(key,JSON.stringify([...path,'outbox']))?.value;
  if(outbox?.type!=='array'||!Array.isArray(outbox.entries))throw unavailable();
  const pending=outbox.entries.length;
  const conflict=entry.has('conflict')&&entry.get('conflict')?.value!==null;
  return {id,title:locked?null:item.title,parentId:item.parent_local_id,level:item.level,pending,
    status:locked?'locked':item.deleted_at?'deleted':conflict?'conflict':pending||entry.get('dirty')?.value===true?'pending':'ready'};
}

function readCatalog(store,key,account,stamp){
  const directory=accountDirectory(store,key,account);
  if(directory.status!=='ready'||!directory.notesOnly)return {status:'unsupported',items:[],stamp};
  try{
    const items=[];
    for(const id of directory.entries.keys()){
      const item=summarizeNote(store,key,directory,id);
      if(item)items.push(item);
    }
    return {status:'ready',items,stamp};
  }catch{return {status:'unsupported',items:[],stamp};}
}

function matchTree(store,key,items){
  const byId=new Map(items.map(item=>[item.id,item])),sort=[];
  if(!byId.size||items.some(item=>!['ready','pending'].includes(item.status)))return null;
  function walk(path,parentId,level){
    const part=store.read(key,JSON.stringify(path))?.value;
    if(part?.type!=='array'||!Array.isArray(part.entries)||level>4)throw unavailable();
    for(const [index,[name,descriptor]] of part.entries.entries()){
      const nodePath=[...path,String(index)],ref=JSON.stringify(nodePath);
      if(name!==String(index)||descriptor?.ref!==ref)throw unavailable();
      const summary=store.summarizeObject(key,ref,['id','groupSharedReadOnly','remoteOwnerId']);
      const source=summary.value,item=byId.get(source.id);
      if(!item||item.level!==level||item.parentId!==parentId||source.groupSharedReadOnly||source.remoteOwnerId
        ||summary.protected||summary.bodyKind!==1)throw unavailable();
      byId.delete(item.id);sort.push(item);
      walk([...nodePath,'children'],item.id,level+1);
    }
  }
  try{walk(['tree'],null,1);return byId.size?null:sort;}catch{return null;}
}

function readEditor(store,key,account,id,expected,stamp,items=null){
  if(typeof id!=='string'||!id)throw unavailable();
  const directory=items?null:accountDirectory(store,key,account);
  if(directory&&(directory.status!=='ready'||!directory.entries.has(id)))throw unavailable();
  if(expected!==stamp)throw Error('Document journal changed; reload the list before reading');
  const item=items?items.get(id):summarizeNote(store,key,directory,id);
  if(!item||['locked','deleted'].includes(item.status))throw unavailable();
  const draft=store.read(key,JSON.stringify(['contexts',account,'notes',id,'draft']))?.value;
  const content=draft?.type==='object'&&draft.entries.find(([field])=>field==='content')?.[1]?.value;
  if(typeof content!=='string'||content.startsWith('NOW_ENCRYPTED_'))throw unavailable();
  return {id,title:item.title,content,stamp,readOnly:item.status==='conflict'};
}

function editorWindowProof(store,key,account,id){
  const directory=accountDirectory(store,key,account);
  const item=directory.notesOnly?summarizeNote(store,key,directory,id):null;
  if(!item||!['ready','pending'].includes(item.status))throw unavailable();
  // This proves only the selected editor draft, never a sync or full-write baseline.
  return {account,supported:true,syncSupported:true,notes:{[id]:null}};
}

function queryCatalog(store,key,request,stamp){
  if(request.stamp!==stamp)throw Error('Document journal changed; reload the list before searching');
  const directory=accountDirectory(store,key,request.account);
  if(directory.status!=='ready')throw unavailable();
  let term;
  const links=request.mode==='backlinks';
  if(links){
    const target=summarizeNote(store,key,directory,request.id);
    if(!target||['locked','deleted'].includes(target.status))throw unavailable();
    term=target.title.trim().toLowerCase();
  }else if(request.mode==='body'&&typeof request.text==='string'&&request.text.length<=512){
    term=request.text.trim().toLowerCase();
  }else throw unavailable();
  const items=[];
  if(!term)return {stamp,items};
  for(const id of directory.entries.keys()){
    if(links&&id===request.id)continue;
    const item=summarizeNote(store,key,directory,id);
    if(!item||['locked','deleted'].includes(item.status))continue;
    // The packed draft is read one at a time; no body or new plaintext index is retained.
    const row=store.read(key,JSON.stringify([...directory.path,id,'draft']))?.value;
    const content=row?.entries.find(([field])=>field==='content')?.[1]?.value;
    if(typeof content!=='string'||content.startsWith('NOW_ENCRYPTED_'))throw unavailable();
    const matches=links?hasBacklink(content,term):item.title.toLowerCase().includes(term)||content.toLowerCase().includes(term);
    if(matches)items.push({id,title:item.title,parentId:item.parentId,level:item.level,status:item.status});
  }
  return {stamp,items};
}

module.exports={readCatalog,readEditor,queryCatalog,matchTree,editorWindowProof};
