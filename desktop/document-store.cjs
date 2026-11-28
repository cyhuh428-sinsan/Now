const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs'),path=require('node:path');
const SCHEMA=[
  'CREATE TABLE documents(scope TEXT NOT NULL,id TEXT NOT NULL,payload TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>0),PRIMARY KEY(scope,id))',
  'CREATE TABLE revisions(scope TEXT NOT NULL,id TEXT NOT NULL,revision_id TEXT NOT NULL,seq INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(scope,id,revision_id),UNIQUE(scope,id,seq),FOREIGN KEY(scope,id) REFERENCES documents(scope,id))',
];
const canonicalSchema=sql=>sql.replace(/\s+/g,' ').replace(/\s*([(),])\s*/g,'$1').trim();
const GENERATION_SCHEMA=[
  'CREATE TABLE store_identity(singleton INTEGER PRIMARY KEY CHECK(singleton=1),format_version INTEGER NOT NULL CHECK(format_version=2),store_uuid TEXT NOT NULL,token_protocol INTEGER NOT NULL CHECK(token_protocol=2))',
  "CREATE TABLE scope_generations(scope TEXT PRIMARY KEY NOT NULL,generation INTEGER NOT NULL CHECK(typeof(generation)='integer' AND generation BETWEEN 1 AND 9007199254740991))",
];
for(const table of ['documents','revisions']){
  const advance=scope=>`INSERT INTO scope_generations(scope,generation) VALUES(${scope},1) ON CONFLICT(scope) DO UPDATE SET generation=generation+1;`;
  for(const event of ['INSERT','UPDATE','DELETE']){
    const action=event==='UPDATE'
      ?advance('OLD.scope')+"INSERT INTO scope_generations(scope,generation) SELECT NEW.scope,1 WHERE NEW.scope<>OLD.scope ON CONFLICT(scope) DO UPDATE SET generation=generation+1;"
      :advance(event==='DELETE'?'OLD.scope':'NEW.scope');
    GENERATION_SCHEMA.push(`CREATE TRIGGER generation_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN ${action} END`);
  }
}
const staleToken=()=>Object.assign(Error('Document journal token changed; reopen before saving'),{code:'STALE_TOKEN'});
function prefixUpper(prefix){
  const chars=Array.from(prefix);
  while(chars.length){
    const n=chars.pop().codePointAt(0);
    if(n<0x10ffff)return chars.join('')+String.fromCodePoint(n+1);
  }
  throw Error('Unsupported document prefix');
}
function assertProfileFile(filename,profileDirectory){
  if(filename===':memory:')return;
  if(typeof filename!=='string'||typeof profileDirectory!=='string'||!path.isAbsolute(filename)||!path.isAbsolute(profileDirectory))
    throw Error('V2 requires a known local profile directory');
  const same=(a,b)=>process.platform==='win32'?a.toLowerCase()===b.toLowerCase():a===b;
  const profile=path.resolve(profileDirectory),parent=path.dirname(path.resolve(filename));
  if(!same(profile,parent)||!same(profile,fs.realpathSync.native(profile)))throw Error('V2 profile path boundary rejected');
  for(const candidate of [filename,filename+'-wal',filename+'-shm',filename+'-journal']){
    const stat=fs.lstatSync(candidate,{throwIfNoEntry:false});
    if(!stat)continue;
    if(stat.isSymbolicLink()||!stat.isFile()||stat.nlink!==1)throw Error('V2 profile file links are not allowed');
  }
}

function identity(scope,id){
  if(typeof scope!=='string'||!scope||typeof id!=='string'||!id)throw Error('Document scope and id are required');
}
function json(value){
  const encoded=JSON.stringify(value);
  if(encoded===undefined)throw Error('Document value must be JSON');
  return encoded;
}
function createDocumentStore(filename,{schemaVersion=1,approveUpgrade=null,profileDirectory=null}={}){
  if(![1,2].includes(schemaVersion))throw Error('Unsupported document store version');
  if(schemaVersion===2)assertProfileFile(filename,profileDirectory);
  const db=new DatabaseSync(filename);
  let closed=false,initializing=false,inTransaction=false;
  const rangeIds=(scope,id,prefix)=>{
    identity(scope,id);
    if(typeof prefix!=='string'||!prefix)throw Error('Invalid document prefix');
    const rows=db.prepare('SELECT id FROM documents WHERE scope=? AND id>=? AND id<? ORDER BY id')
      .all(scope,prefix,prefixUpper(prefix)).map(row=>row.id);
    if(!rows.includes(id)&&db.prepare('SELECT 1 FROM documents WHERE scope=? AND id=?').get(scope,id))rows.push(id);
    return rows.sort();
  };
  const manifest=scope=>db.prepare('SELECT id,version FROM documents WHERE scope=?').all(scope).map(row=>[row.id,row.version]).sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0);
  function assertSchema(version){
    const expected=[...SCHEMA,...(version===2?GENERATION_SCHEMA:[])].map(canonicalSchema).sort();
    const actual=db.prepare("SELECT sql FROM sqlite_master WHERE substr(name,1,7) != 'sqlite_' AND type IN ('table','index','view','trigger')")
      .all().map(row=>canonicalSchema(row.sql)).sort();
    if(JSON.stringify(expected)!==JSON.stringify(actual))throw Error('Unsupported document store schema');
  }
  function readToken(scopes){
    if(!inTransaction)throw Error('Document token requires a snapshot transaction');
    if(schemaVersion!==2)throw Error('Document token requires schema version 2');
    if(!Array.isArray(scopes)||!scopes.length||scopes.some(s=>typeof s!=='string'||!s)
      ||new Set(scopes).size!==scopes.length)throw Error('Invalid token scopes');
    assertSchema(2);
    const row=storeIdentity();
    const dependencies=[...scopes].sort().map(scope=>{
      const generation=db.prepare('SELECT generation FROM scope_generations WHERE scope=?').get(scope)?.generation;
      if(generation===undefined){
        if(db.prepare('SELECT 1 FROM documents WHERE scope=? LIMIT 1').get(scope)
          ||db.prepare('SELECT 1 FROM revisions WHERE scope=? LIMIT 1').get(scope))throw Error('Missing scope generation');
        return {scope,state:'absent'};
      }
      if(!Number.isSafeInteger(generation)||generation<1)throw Error('Invalid scope generation');
      return {scope,state:'present',generation};
    });
    return {protocol:'journal_token_v2',storeId:row.store_uuid,dependencies};
  }
  function storeIdentity(){
    const identities=db.prepare('SELECT * FROM store_identity').all(),row=identities[0];
    if(identities.length!==1||row.singleton!==1||row.format_version!==2||row.token_protocol!==2
      ||!/^[-0-9a-f]{36}$/.test(row.store_uuid))throw Error('Unsupported document store identity');
    return row;
  }
  function checkToken(token){
    if(!token||typeof token!=='object'||Object.keys(token).sort().join(',')!=='dependencies,protocol,storeId'
      ||token.protocol!=='journal_token_v2'||typeof token.storeId!=='string'||!Array.isArray(token.dependencies)
      ||!token.dependencies.length)throw staleToken();
    const scopes=token.dependencies.map(item=>item?.scope);
    let actual;
    try{actual=readToken(scopes);}catch(error){
      if(/scope/.test(error.message))throw staleToken();
      throw error;
    }
    if(JSON.stringify(token)!==JSON.stringify(actual))throw staleToken();
  }
  try{
    db.exec('PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON;');
    db.exec('BEGIN IMMEDIATE');initializing=true;
    let version=db.prepare('PRAGMA user_version').get().user_version;
    if(![0,1,2].includes(version)||version===2&&schemaVersion!==2)throw Error('Unsupported document store version');
    const fresh=version===0;
    if(fresh){
      if(db.prepare("SELECT name FROM sqlite_master WHERE substr(name,1,7) != 'sqlite_'").all().length)throw Error('Existing database schema is not an empty NowNote document store');
      db.exec(SCHEMA.join(';')+';PRAGMA user_version=1;');
      version=1;
    }
    assertSchema(version);
    if(version===1&&schemaVersion===2){
      if(!fresh&&(typeof approveUpgrade!=='function'||approveUpgrade(Object.freeze({filename,from:1,to:2}))!==true))
        throw Object.assign(Error('Document schema upgrade requires explicit approval'),{code:'NOWNOTE_V2_DECLINED'});
      assertProfileFile(filename,profileDirectory);
      db.exec(GENERATION_SCHEMA.join(';')+';');
      db.prepare('INSERT INTO store_identity VALUES(1,2,?,2)').run(randomUUID());
      db.exec('INSERT INTO scope_generations(scope,generation) SELECT scope,1 FROM documents UNION SELECT scope,1 FROM revisions; PRAGMA user_version=2;');
      assertSchema(2);
    }
    if(schemaVersion===2)storeIdentity();
    db.exec('COMMIT');initializing=false;
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA secure_delete=ON;');
  }catch(error){
    if(initializing){try{db.exec('ROLLBACK');}catch{}}
    db.close();throw error;
  }
  let insert,update,advance,read,nextSeq,revision,exists,history,scan,remove,summary,treeMetadata;
  try{
    insert=db.prepare('INSERT INTO documents(scope,id,payload,version) VALUES(?,?,?,1) ON CONFLICT(scope,id) DO NOTHING');
    update=db.prepare('UPDATE documents SET payload=?,version=version+1 WHERE scope=? AND id=? AND version=?');
    advance=db.prepare('UPDATE documents SET version=version+1 WHERE scope=? AND id=? AND version=?');
    read=db.prepare('SELECT payload,version FROM documents WHERE scope=? AND id=?');
    treeMetadata=db.prepare(`SELECT json_group_array(json(e.value)) FILTER (WHERE json_extract(e.value,'$[0]')<>'content') AS entries,
      SUM(CASE WHEN json_extract(e.value,'$[0]')='content' AND json_type(e.value,'$[1].value')='text'
        AND substr(json_extract(e.value,'$[1].value'),1,14)<>'NOW_ENCRYPTED_' THEN 1 ELSE 0 END) AS plain,
      SUM(json_extract(e.value,'$[0]')='content') AS bodies,
      COUNT(e.key) AS fields,COUNT(DISTINCT json_extract(e.value,'$[0]')) AS unique_fields
      FROM documents d JOIN json_each(d.payload,'$.entries') e WHERE d.scope=? AND d.id=? AND json_extract(d.payload,'$.type')='object'`);
    summary=db.prepare(`SELECT COALESCE(json_group_array(json(e.value)) FILTER (
      WHERE json_extract(e.value,'$[0]') IN (SELECT value FROM json_each(?))),'[]') AS fields,
      MAX(CASE WHEN json_extract(e.value,'$[0]')='content' AND json_type(e.value,'$[1].value')='text'
        THEN CASE WHEN substr(json_extract(e.value,'$[1].value'),1,14)='NOW_ENCRYPTED_' THEN 2 ELSE 1 END ELSE 0 END) AS body_kind,
      COALESCE(SUM(json_extract(e.value,'$[0]')='content'),0) AS body_fields,
      COALESCE(MAX(json_extract(e.value,'$[0]') IN ('protection_record','protectionScope')
        AND json_type(e.value,'$[1].value') IS NOT 'null'),0) AS protected_fields,
      COUNT(e.key) AS field_count,COUNT(DISTINCT json_extract(e.value,'$[0]')) AS unique_fields,
      MIN(json_extract(d.payload,'$.type')) AS kind
      FROM documents d LEFT JOIN json_each(d.payload,'$.entries') e WHERE d.scope=? AND d.id=?`);
    scan=db.prepare('SELECT id,payload,version FROM documents WHERE scope=? ORDER BY id');
    remove=db.prepare('DELETE FROM documents WHERE scope=? AND id=? AND version=?');
    nextSeq=db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS seq FROM revisions WHERE scope=? AND id=?');
    revision=db.prepare('INSERT INTO revisions(scope,id,revision_id,seq,payload) VALUES(?,?,?,?,?)');
    exists=db.prepare('SELECT 1 FROM revisions WHERE scope=? AND id=? AND revision_id=?');
    history=db.prepare('SELECT revision_id,seq,payload FROM revisions WHERE scope=? AND id=? AND seq<? ORDER BY seq DESC LIMIT ?');
  }catch(error){db.close();throw error;}
  return {
    read(scope,id){
      identity(scope,id);const row=read.get(scope,id);
      return row?{version:row.version,value:JSON.parse(row.payload)}:null;
    },
    summarizeObject(scope,id,fields){
      identity(scope,id);
      const row=summary.get(JSON.stringify(fields),scope,id);
      if(row.kind!=='object'||row.field_count!==row.unique_fields)throw Error('Invalid packed summary record');
      const value=Object.create(null);
      for(const [field,descriptor] of JSON.parse(row.fields)){
        if(!descriptor||Object.keys(descriptor).length!==1||!Object.hasOwn(descriptor,'value'))throw Error('Invalid summary field');
        value[field]=descriptor.value;
      }
      return {value,bodyKind:row.body_kind,bodyFields:row.body_fields,protected:row.protected_fields>0};
    },
    treeMetadata(scope,id){
      identity(scope,id);
      const row=treeMetadata.get(scope,id);
      if(row.plain!==1||row.bodies!==1||row.fields!==row.unique_fields)throw Error('Unsupported tree metadata');
      return {type:'object',entries:JSON.parse(row.entries)};
    },
    scan(scope){
      identity(scope,'scan');
      return scan.all(scope).map(row=>({id:row.id,version:row.version,value:JSON.parse(row.payload)}));
    },
    manifest(scope){identity(scope,'manifest');return manifest(scope);},
    rangeIds(scope,id,prefix){return rangeIds(scope,id,prefix);},
    readToken(scopes){return readToken(scopes);},
    dataVersion(){return db.prepare('PRAGMA data_version').get().data_version;},
    partCount(scope){identity(scope,'count');return db.prepare('SELECT COUNT(*) AS count FROM documents WHERE scope=?').get(scope).count;},
    hasScope(scope){identity(scope,'scope');return Boolean(db.prepare('SELECT 1 FROM documents WHERE scope=? LIMIT 1').get(scope));},
    snapshot(read){
      db.exec('BEGIN');
      inTransaction=true;
      try{
        const result=read();
        if(result&&typeof result.then==='function')throw Error('A synchronous document read is required');
        return result;
      }finally{try{db.exec('ROLLBACK');}finally{inTransaction=false;}}
    },
    commit(changes,{checks=[],ranges=[],manifests=[],tokenChecks=[],receiptScopes=null}={}){
      if(!Array.isArray(changes)||!Array.isArray(checks)||!Array.isArray(ranges)
        ||!Array.isArray(tokenChecks)||!changes.length&&!checks.length&&!tokenChecks.length)throw Error('A nonempty document transaction is required');
      for(const check of checks){identity(check.scope,check.id);if(!Number.isSafeInteger(check.version)||check.version<1)throw Error('Invalid document check');}
      for(const range of ranges){identity(range.scope,range.id);if(typeof range.prefix!=='string'||!range.prefix||!Array.isArray(range.ids))throw Error('Invalid document range');}
      if(!Array.isArray(manifests))throw Error('Invalid document manifest');
      for(const item of manifests){identity(item.scope,'manifest');if(!Array.isArray(item.rows))throw Error('Invalid document manifest');}
      const encoded=changes.map(change=>{
        identity(change.scope,change.id);
        if(!['put','append','remove'].includes(change.kind)||!Number.isSafeInteger(change.expectedVersion)||change.expectedVersion<0)throw Error('Invalid document transaction');
        if(change.kind==='append'&&(typeof change.revisionId!=='string'||!change.revisionId))throw Error('Revision id is required');
        return change.kind==='remove'?null:json(change.value);
      });
      db.exec('BEGIN IMMEDIATE');
      inTransaction=true;
      let committed=false;
      try{
        if(schemaVersion===2){
          if(changes.length)readToken([...new Set(changes.map(change=>change.scope))]);
          else{assertSchema(2);storeIdentity();}
        }
        for(const token of tokenChecks)checkToken(token);
        for(const item of manifests)if(JSON.stringify(manifest(item.scope))!==JSON.stringify(item.rows))throw Error('Document journal changed; reopen before saving');
        for(const check of checks){
          const row=read.get(check.scope,check.id);
          if(!row||row.version!==check.version||row.payload!==json(check.value))throw Error('Document version conflict');
        }
        for(const range of ranges)if(JSON.stringify(rangeIds(range.scope,range.id,range.prefix))!==JSON.stringify(range.ids))throw Error('Document parts conflict');
        const versions=changes.map((change,index)=>{
          const {scope,id,expectedVersion}=change;
          if(change.kind==='put'){
            const result=expectedVersion===0?insert.run(scope,id,encoded[index]):update.run(encoded[index],scope,id,expectedVersion);
            if(result.changes!==1)throw Error('Document version conflict');
          }else if(change.kind==='remove'){
            if(remove.run(scope,id,expectedVersion).changes!==1)throw Error('Document version conflict');
          }else{
            if(exists.get(scope,id,change.revisionId))throw Error('Revision already exists');
            if(advance.run(scope,id,expectedVersion).changes!==1)throw Error('Document version conflict');
            revision.run(scope,id,change.revisionId,nextSeq.get(scope,id).seq,encoded[index]);
          }
          return expectedVersion+1;
        });
        const token=receiptScopes===null?null:readToken(receiptScopes);
        db.exec('COMMIT');committed=true;
        const checkpoint=db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
        if(checkpoint.busy!==0)throw Error('Document commit persisted, but storage cleanup is pending. Reopen to verify before completing protection.');
        return token?{versions,token}:versions;
      }catch(error){if(!committed)db.exec('ROLLBACK');else error.committed=true;throw error;}
      finally{inTransaction=false;}
    },
    history(scope,id,{limit=30,before=Number.MAX_SAFE_INTEGER}={}){
      identity(scope,id);
      if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('History limit must be between 1 and 100');
      if(!Number.isSafeInteger(before)||before<1)throw Error('History cursor is invalid');
      const rows=history.all(scope,id,before,limit+1),page=rows.slice(0,limit);
      return {items:page.map(row=>({revisionId:row.revision_id,sequence:row.seq,value:JSON.parse(row.payload)})),
        nextCursor:rows.length>limit?page.at(-1).seq:null};
    },
    close(){if(!closed){db.close();closed=true;}},
  };
}
module.exports={createDocumentStore,assertProfileFile};
