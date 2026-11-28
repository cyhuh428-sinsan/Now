const {createHash,randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {existsSync}=require('node:fs');
const path=require('node:path');
const {assertProfileFile}=require('./document-store.cjs');

function scopeFor(server={}){
  if(server.mode!=='server')return JSON.stringify(['local','','','']);
  if(!server.url||!server.ownerId||!server.deviceId||!(server.userToken||server.token))return null;
  return JSON.stringify(['server',server.url.replace(/\/+$/,''),server.ownerId,server.deviceId]);
}

function createCloseRecovery({filename,safeStorage,currentScope,allowed=()=>true}){
  const validateFiles=()=>{
    const parent=path.dirname(filename);
    for(const suffix of ['', '-journal', '-wal', '-shm'])assertProfileFile(filename+suffix,parent);
  };
  const match=scope=>typeof scope==='string'&&scope===currentScope();
  const key=scope=>createHash('sha256').update(scope).digest('hex');
  const valid=notes=>Array.isArray(notes)&&notes.length>0&&notes.length<=100&&new Set(notes.map(note=>note?.id)).size===notes.length
    &&notes.every(note=>note&&typeof note.id==='string'&&note.id.length>0&&note.id.length<256
      &&!/^wiki(?:[-:]|$)/.test(note.id)&&typeof note.title==='string'&&typeof note.content==='string')
    &&notes.every(note=>allowed(note.id));
  const usable=()=>safeStorage.isEncryptionAvailable()&&(process.platform!=='linux'||!['basic_text','unknown',undefined].includes(safeStorage.getSelectedStorageBackend?.()));
  function preserve(input){
    if(!match(input?.scope)||!valid(input.notes)||!usable())return false;
    const notes=input.notes.map(({id,title,content})=>({id,title,content}));
    const data=JSON.stringify(notes);
    if(Buffer.byteLength(data)>8*1024*1024)return false;
    const cipher=safeStorage.encryptString(data),id=randomUUID();
    if(safeStorage.decryptString(cipher)!==data)return false;
    validateFiles();
    const db=new DatabaseSync(filename);
    try{
      db.exec('PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS drafts(id TEXT PRIMARY KEY, scope TEXT NOT NULL, created TEXT NOT NULL, cipher BLOB NOT NULL)');
      db.prepare('INSERT INTO drafts VALUES(?,?,?,?)').run(id,key(input.scope),new Date().toISOString(),cipher);
    }finally{db.close();}
    return JSON.stringify(read(input.scope,id))===data;
  }
  function access(scope,callback,fallback){
    if(!match(scope)||!usable())return fallback;
    if(!existsSync(filename))return fallback;
    validateFiles();
    const db=new DatabaseSync(filename,{readOnly:true});
    try{return callback(db,key(scope));}finally{db.close();}
  }
  function read(scope,id){
    if(typeof id!=='string')return null;
    return access(scope,(db,k)=>{
      const row=db.prepare('SELECT cipher FROM drafts WHERE id=? AND scope=?').get(id,k);
      if(!row)return null;
      const notes=JSON.parse(safeStorage.decryptString(Buffer.from(row.cipher)));
      return valid(notes)?notes:null;
    },null);
  }
  return {preserve,read,list:scope=>access(scope,(db,k)=>db.prepare('SELECT id,created FROM drafts WHERE scope=? ORDER BY created DESC').all(k),[])};
}

module.exports={createCloseRecovery,scopeFor};
