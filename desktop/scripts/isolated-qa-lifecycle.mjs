import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {CdpClient,evaluate} from './check-desktop-storage.mjs';

const exec=promisify(execFile);
const storeName='nownote-desktop-store.json';
function inside(parent,target){
  const relative=path.relative(parent,target);
  return Boolean(relative)&&relative!=='..'&&!relative.startsWith('..'+path.sep)&&!path.isAbsolute(relative);
}
function directoryAt(dir){
  const item=fs.lstatSync(dir);
  if(!item.isDirectory()||item.isSymbolicLink()||path.relative(dir,fs.realpathSync.native(dir)))throw Error('Unexpected or linked QA directory: '+dir);
}
function refuseLinks(dir){
  directoryAt(dir);
  for(const item of fs.readdirSync(dir,{withFileTypes:true})){
    if(item.isSymbolicLink())throw Error('Linked QA entry: '+item.name);
    if(item.isDirectory())refuseLinks(path.join(dir,item.name));
  }
}
export async function windowsProcesses(){
  if(process.platform!=='win32')throw Error('Windows process verification is required');
  const powershell=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const result=await exec(powershell,['-NoProfile','-NonInteractive','-Command',
    "$ErrorActionPreference='Stop'; $rows=@(Get-CimInstance Win32_Process | ForEach-Object { @{id=$_.ProcessId;parent=$_.ParentProcessId;cmd=$_.CommandLine} }); ConvertTo-Json -InputObject $rows -Compress"],
  {windowsHide:true,timeout:6000,maxBuffer:8*1024*1024});
  const rows=JSON.parse(result.stdout);
  if(!Array.isArray(rows)||!rows.every(row=>Number.isSafeInteger(row.id)&&Number.isSafeInteger(row.parent)))throw Error('Could not verify Windows test processes');
  return rows;
}

export function projectRootFor(repo){
  return path.basename(path.dirname(repo))==='.worktrees'?path.resolve(repo,'../..'):repo;
}

export function within(promise,label,timeout=4000){
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(Error('Timed out: '+label)),timeout);
    Promise.resolve(promise).then(resolve,reject).finally(()=>clearTimeout(timer));
  });
}

export async function waitFor(callback,label,timeout=12000){
  const until=Date.now()+timeout;
  while(Date.now()<until){
    try{const result=await within(callback(),label,Math.min(2000,Math.max(1,until-Date.now())));if(result)return result;}catch{}
    await delay(75);
  }
  throw Error('Timed out: '+label);
}

export async function debuggerFor(port,match,label){
  const target=await waitFor(async()=>{
    const response=await fetch('http://127.0.0.1:'+port+'/json/list',{signal:AbortSignal.timeout(800)});
    return (await response.json()).find(match);
  },label);
  const endpoint=new URL(target.webSocketDebuggerUrl);
  if(endpoint.protocol!=='ws:'||endpoint.hostname!=='127.0.0.1'||Number(endpoint.port)!==port)throw Error('Unexpected QA debugger address');
  return within(CdpClient.connect(endpoint.href),label);
}

export async function requestNormalQuit(port,profile,{syntheticRecoveryChoice=false}={}){
  const inspector=await debuggerFor(port,()=>true,'isolated main inspector');
  try{
    const expected=JSON.stringify(profile);
    const result=await within(evaluate(inspector,`(()=>{
      const get=process.getBuiltinModule('node:module').createRequire(process.execPath);
      const app=get('electron').app,p=process.getBuiltinModule('node:path');
      if(p.relative(${expected},app.getPath('userData')))return false;
      ${syntheticRecoveryChoice?'globalThis.qaNormalCleanup=true;':''}
      setTimeout(()=>app.quit(),0);return true;
    })()`),'normal quit request');
    if(result!==true)throw Error('Target is not the owned isolated app');
  }finally{inspector.close();}
}

export function verifyPackagedExecutable(project,input){
  const file=path.resolve(input);
  if(!inside(project,file)||path.basename(file).toLowerCase()!=='nownote.exe'||path.basename(path.dirname(file))!=='win-unpacked')throw Error('A project-local win-unpacked/NowNote.exe is required');
  const info=fs.lstatSync(file);
  directoryAt(path.dirname(file));
  if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1||path.relative(file,fs.realpathSync.native(file)))throw Error('Linked or invalid QA executable');
  if(!fs.lstatSync(path.join(path.dirname(file),'resources','app.asar')).isFile())throw Error('The isolated package has no app.asar');
  return file;
}

export async function createIsolatedRun({project,documents,label='isolated-windows-qa'}){
  if(!/^[a-z0-9-]+$/.test(label))throw Error('Invalid QA run label');
  project=path.resolve(project);
  directoryAt(project);
  let parent=project;
  for(const part of ['docs','2.4.2','qa']){
    parent=path.join(parent,part);
    try{await fsp.mkdir(parent);}catch(error){if(error.code!=='EEXIST')throw error;}
    directoryAt(parent);
  }
  const directory=await fsp.mkdtemp(path.join(parent,label+'-'));
  const profile=path.join(directory,'profile'),store=path.join(profile,storeName),database=store+'.sqlite';
  const children=[],observed=new Set();
  const owned=()=>{if(!inside(parent,directory))throw Error('QA directory outside the project');directoryAt(parent);directoryAt(directory);};
  function assertLaunchReady(){
    owned();directoryAt(profile);
    for(const file of [store,database]){
      const item=fs.lstatSync(file);
      if(item.isSymbolicLink()||!item.isFile()||item.nlink!==1)throw Error('Unexpected or linked fixture file');
    }
    const marker=JSON.parse(fs.readFileSync(store,'utf8'));
    if(marker.storage_backend!=='nownote-sqlite-parts-v1')throw Error('Synthetic SQLite v2 profile required before launch');
    const db=new DatabaseSync(database,{readOnly:true});
    try{if(db.prepare('PRAGMA user_version').get().user_version!==2)throw Error('Synthetic SQLite v2 profile required before launch');}
    finally{db.close();}
  }
  function pending(rows){
    const ids=new Set([...observed,...children.map(child=>child.pid).filter(Boolean)]);
    const prefix=directory.toLowerCase();
    for(const row of rows)if(String(row.cmd||'').replaceAll('/',path.sep).toLowerCase().includes(prefix))ids.add(row.id);
    let size;
    do{
      size=ids.size;
      for(const row of rows)if(ids.has(row.parent))ids.add(row.id);
    }while(size!==ids.size);
    return rows.filter(row=>ids.has(row.id));
  }
  async function clean({processes=windowsProcesses,attempts=1}={}){
    owned();refuseLinks(directory);
    if(children.some(child=>child.exitCode!==0||child.signalCode!=null))throw Error('A test process has not exited normally');
    let remaining=[];
    if(children.length)for(let i=0;i<attempts;i++){
      remaining=pending(await processes());if(!remaining.length)break;
      if(i+1<attempts)await delay(250);
    }
    if(remaining.length)throw Error('Isolated process descendants remain: '+remaining.map(row=>row.id).join(', '));
    owned();refuseLinks(directory);
    await fsp.rm(directory,{recursive:true,force:false});
    if(fs.existsSync(directory))throw Error('Isolated QA folder still exists');
    return true;
  }
  try{
    await fsp.mkdir(profile);owned();directoryAt(profile);
    documents.initialize(store);
    documents.writeKey(store,'nownote.web.settings.v1',{server:{mode:'local'}},null);
    documents.writeKey(store,'nownote.history.v1',{schema_version:1,contexts:{}},null);
    documents.closeAll();
    // This callback can approve only the new v1 database created above, before any window exists.
    if(documents.openProductStore(store,{profileDirectory:profile,approveUpgrade:info=>
      info.filename===database&&info.from===1&&info.to===2})!==2)throw Error('Synthetic SQLite v2 preparation failed');
    documents.closeAll();assertLaunchReady();
  }catch(error){documents.closeAll();if(!children.length)await clean().catch(()=>{});throw error;}
  return {directory,profile,database,assertLaunchReady,track(child){children.push(child);},
    async observeProcesses(processes=windowsProcesses){for(const row of pending(await processes()))observed.add(row.id);},clean};
}
