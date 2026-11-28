const assert=require('node:assert/strict');
const test=require('node:test');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const {createMemoCloseGuard}=require('../memo-close.cjs');
const documentFile=require('../document-file.cjs');

function setupClose(timeoutMs){
  const sends=[],resumes=[],rejections=[];
  const sender={send:(...message)=>sends.push(message)};
  const guard=createMemoCloseGuard({timeoutMs,resume:(...args)=>resumes.push(args),onRejected:value=>rejections.push(value)});
  let blocked=0;
  return {sender,guard,sends,resumes,rejections,request(quit){guard.request(sender,{preventDefault(){blocked++;}},quit);},blocked:()=>blocked};
}

test('close waits for this renderer and this request; an overlapping app quit does not start another save',()=>{
  const f=setupClose();
  f.request();assert.equal(f.blocked(),0);
  f.guard.ready(f.sender);
  f.request();f.request(true);
  assert.equal(f.blocked(),2);assert.equal(f.sends.length,1);
  const [[channel,id]]=f.sends;
  assert.equal(channel,'nownote:prepare-close');
  f.guard.acknowledge({},id,true);f.guard.acknowledge(f.sender,undefined,true);f.guard.acknowledge(f.sender,'stale',true);
  assert.deepEqual(f.resumes,[]);
  f.guard.acknowledge(f.sender,id,true);
  f.guard.acknowledge(f.sender,id,true);
  assert.deepEqual(f.resumes,[[f.sender,true]]);
});

test('failure, timeout and navigation do not close or accept a late acknowledgement',async()=>{
  const f=setupClose(15);
  f.guard.ready(f.sender);f.request();
  f.guard.acknowledge(f.sender,f.sends[0][1],false);
  f.request();await new Promise(resolve=>setTimeout(resolve,40));
  f.guard.acknowledge(f.sender,f.sends[1][1],true);
  f.request();f.guard.reset(f.sender);
  f.guard.acknowledge(f.sender,f.sends[2][1],true);
  assert.deepEqual(f.resumes,[]);assert.deepEqual(f.rejections,[f.sender,f.sender,f.sender]);
});

test('preload forwards the renderer result on the original request and resets a rejected close',async()=>{
  const listeners=new Map(),messages=[];
  const renderer={on:(channel,listener)=>listeners.set(channel,listener),send:(...args)=>messages.push(args)};
  let api,canceled=0,saved=false;
  vm.runInNewContext(fs.readFileSync(require.resolve('../preload.cjs'),'utf8'),{
    process:{platform:process.platform},
    require(name){assert.equal(name,'electron');return {ipcRenderer:renderer,contextBridge:{exposeInMainWorld(_key,value){api=value;}}};},
  });
  api.onPrepareClose(()=>saved,()=>{canceled++;});
  assert.deepEqual(messages,[['nownote:close-listener-ready']]);
  await listeners.get('nownote:prepare-close')(null,'failed');
  listeners.get('nownote:cancel-close')();
  saved=true;
  await listeners.get('nownote:prepare-close')(null,'saved');
  assert.deepEqual(messages.slice(1),[['nownote:close-ready','failed',false],['nownote:close-ready','saved',true]]);
  assert.equal(canceled,1);
});

test('migration rejects a non-file database path introduced during approval without changing the source',()=>{
  const dir=fs.mkdtempSync(path.join(__dirname,'sa3-connection-'));
  try{
    const filename=path.join(dir,'nownote-desktop-store.json'),db=filename+'.sqlite';
    const original=Buffer.from(JSON.stringify({version:1,updatedAt:null,values:{}}));
    fs.writeFileSync(filename,original);
    assert.throws(()=>documentFile.initialize(filename,{approveLegacy(){fs.mkdirSync(db);return true;}}),/단독 파일/);
    assert.deepEqual(fs.readFileSync(filename),original);
    assert.deepEqual(fs.readdirSync(db),[]);
    assert.equal(fs.existsSync(filename+'.original-v1.json'),false);
  }finally{
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const filename=path.join(dir,entry.name);
      if(entry.isDirectory())fs.rmdirSync(filename);else fs.unlinkSync(filename);
    }
    fs.rmdirSync(dir);
  }
});
