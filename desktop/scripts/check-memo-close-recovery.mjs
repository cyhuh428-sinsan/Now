import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {CdpClient,evaluate,freePort} from './check-desktop-storage.mjs';

const repo=path.resolve(fileURLToPath(new URL('../..',import.meta.url)));
const canonical=path.resolve(repo,'../..');
const nodeModules=path.join(canonical,'desktop','node_modules');
const run=await fs.mkdtemp(path.join(canonical,'docs','2.4.2','qa','close-recovery-gui-'));
const profile=path.join(run,'profile'),choices=path.join(run,'choices.log');
await fs.mkdir(profile);
const documents=createRequire(import.meta.url)('../document-file.cjs');
const file=path.join(profile,'nownote-desktop-store.json');
documents.initialize(file);
documents.writeKey(file,'nownote.web.settings.v1',{server:{mode:'local'}},null);
documents.writeKey(file,'nownote.history.v1',{schema_version:1,contexts:{}},null);
documents.closeAll();
const bootstrap=path.join(run,'bootstrap.cjs');
await fs.writeFile(bootstrap,`const {app,dialog,session}=require('electron');
const fs=require('node:fs');
const syncDialog=dialog.showMessageBoxSync.bind(dialog);
dialog.showMessageBoxSync=options=>options?.title==='NowNote 저장소 형식 이전'&&options.buttons?.length===2?0:syncDialog(options);
process.on('uncaughtException',error=>{fs.appendFileSync(${JSON.stringify(path.join(run,'error.log'))},error.stack+'\\n');});
const choices=${JSON.stringify(choices)};
const original=dialog.showMessageBox.bind(dialog);
dialog.showMessageBox=(window,options)=>{
  if(options?.message==='복구 사본을 안전하게 보전하지 못해 종료하지 않았습니다.'){
    fs.appendFileSync(${JSON.stringify(path.join(run,'error.log'))},'Recovery refused.\\n');return Promise.resolve({response:0});
  }
  if(options?.buttons?.[1]!=='복구 사본 보전 후 종료')return original(window,options);
  const count=fs.existsSync(choices)?fs.readFileSync(choices,'utf8').trim().split('\\n').length:0;
  fs.appendFileSync(choices,JSON.stringify({buttons:options.buttons,defaultId:options.defaultId,cancelId:options.cancelId})+'\\n');
  return Promise.resolve({response:[0,1,2][count]??0});
};
app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith('file:')})));
const Module=require('node:module');
const fromInstalledDependencies=Module.createRequire(${JSON.stringify(path.join(canonical,'desktop','package.json'))});
const yamlPath=fromInstalledDependencies.resolve('js-yaml');
Module.registerHooks({resolve(specifier,context,next){
  return next(specifier==='js-yaml'?yamlPath:specifier,context);
}});
try{require(${JSON.stringify(path.join(repo,'desktop','main.cjs'))});}
catch(error){fs.appendFileSync(${JSON.stringify(path.join(run,'error.log'))},error.stack+'\\n');app.whenReady().then(()=>app.quit());}`);
const candidate=path.join(nodeModules,'electron','dist','electron.exe');
const dbFile=path.join(profile,'memo-close-recovery.sqlite');
const value='QA last edit: recovery text only';
const control='QA previously saved original';
const title='QA recovery title';

async function until(fn,label,ms=15000){
  const end=Date.now()+ms;
  while(Date.now()<end){try{const v=await fn();if(v)return v;}catch{}await delay(65);}
  throw Error(label);
}
async function launch(){
  const port=await freePort(),inspectPort=await freePort();
  const env={...process.env,NODE_PATH:nodeModules,NOWNOTE_DESKTOP_USER_DATA_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
  const log=await fs.open(path.join(run,'electron.log'),'a');
  const child=spawn(candidate,[`--remote-debugging-port=${port}`,`--inspect=127.0.0.1:${inspectPort}`,'--disable-gpu',bootstrap],{env,windowsHide:true,stdio:['ignore',log.fd,log.fd]});
  await log.close();
  child.unref();
  const target=await until(async()=>{
    const pages=await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    return pages.find(p=>p.type==='page'&&p.url.includes('/app/index.html'));
  },'isolated app page');
  const client=await CdpClient.connect(target.webSocketDebuggerUrl);
  const inspector=await until(async()=>{
    const targets=await (await fetch(`http://127.0.0.1:${inspectPort}/json/list`)).json();
    return targets[0];
  },'isolated main inspector');
  const main=await CdpClient.connect(inspector.webSocketDebuggerUrl);
  const page={send:(method,params)=>client.send(method,params)};
  await until(()=>evaluate(page,'typeof noteHistory!=="undefined"&&Boolean(noteHistoryStartupReady)'),'isolated full editor ready');
  return {child,client,page,main};
}
function setContent(body){
  return `(()=>{const editor=document.getElementById('treeContent');editor.value=${JSON.stringify(body)};editor.dispatchEvent(new Event('input',{bubbles:true}));return editor.value;})()`;
}
async function close(instance){
  await evaluate(instance.main,`(()=>{const e=process.getBuiltinModule('module').createRequire(process.execPath)('electron');setTimeout(()=>e.BrowserWindow.getAllWindows()[0].close(),0);return true;})()`);
}
async function exitNormally(instance){
  instance.main.close();
  await until(()=>instance.child.exitCode!==null,'normal Electron exit');
  assert.equal(instance.child.exitCode,0);instance.client.close();
}
let instance;
try{
  instance=await launch();
  const companion=await evaluate(instance.page,`(async()=>{
    const storage=window.nownoteDesktop.storage,key='nownote.library.v1';
    await settingsSaveTail;await noteHistory.localIdle();
    const opened=await storage.history.open();
    const current=await storage.read(key);
    const saved=await storage.write(key,{schema_version:1,contexts:{qa:{}}},{expectedValue:current});
    const journal=await storage.history.full({revision:opened.revision,next:opened.value});
    return {opened:opened.ok,library:saved.ok,journal:journal.ok};
  })()`);
  assert.deepEqual(companion,{opened:true,library:true,journal:true});
  await evaluate(instance.page,`(noteHistoryLastError='Document journal token changed',true)`);
  await close(instance);await exitNormally(instance);instance=null;
  await assert.rejects(fs.access(choices));
  instance=await launch();
  const page=instance.page;
  const noteId=await evaluate(page,`(()=>{document.getElementById('addRootBtn').click();const title=document.getElementById('treeTitleInput');title.value=${JSON.stringify(title)};title.dispatchEvent(new Event('input',{bubbles:true}));return getSelectedTreeNode().id;})()`);
  assert(noteId);
  assert.equal(await evaluate(page,setContent(control)),control);
  const before=await evaluate(page,`(async()=>{await noteHistoryCaptureChain;await noteHistory.localIdle();await Promise.all([...storagePendingWrites]);return {settingsSaveFailed,protectionBootstrapPending,failed:[...desktopFailedWrites]};})()`);
  assert.deepEqual(before,{settingsSaveFailed:false,protectionBootstrapPending:false,failed:[]});
  await evaluate(page,`(()=>{const original=persist;persist=()=>{desktopFailedWrites.add(STORAGE_KEY);};window.restoreProbePersist=()=>{persist=original;desktopFailedWrites.clear();};return true;})()`);
  assert.equal(await evaluate(page,setContent(value)),value);
  await close(instance);
  await until(async()=>{
    const transcript=await fs.readFile(choices,'utf8');
    return transcript.trim().split('\n').length===1&&await evaluate(page,'!document.body.inert&&document.getElementById("treeContent").value=== '+JSON.stringify(value));
  },'continue editing resumes with original draft');
  await assert.rejects(fs.access(dbFile));
  await close(instance);await exitNormally(instance);instance=null;
  const prompts=(await fs.readFile(choices,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(prompts.length,2);assert(prompts.every(p=>p.defaultId===0&&p.cancelId===0));
  const db=new DatabaseSync(dbFile,{readOnly:true});
  assert.equal(db.prepare('SELECT count(*) AS n FROM drafts').get().n,1);
  const cipher=Buffer.from(db.prepare('SELECT cipher FROM drafts').get().cipher);
  assert(!cipher.includes(Buffer.from(value)));db.close();
  instance=await launch();
  const reopened=instance.page;
  await until(()=>evaluate(reopened,`document.querySelector('dialog[data-ready] textarea')?.value===${JSON.stringify(value)}`),'recovery UI shows exact draft after restart');
  const recovered=await evaluate(reopened,`(async()=>({ title:document.querySelector('dialog[data-ready] select[aria-label="메모"] option').textContent,
    body:document.querySelector('dialog[data-ready] textarea').value,
    original:findTreeNode(state.data.tree,${JSON.stringify(noteId)})?.content,
    otherScope:await window.nownoteDesktop.recoveryList('["server","https://example.invalid","other","test"]')}))()`);
  assert.deepEqual(recovered,{title,body:value,original:control,otherScope:[]});
  await evaluate(reopened,`(document.querySelector('dialog[data-ready] button').click(),selectTreeNode(${JSON.stringify(noteId)}),noteHistory.idle=()=>new Promise(()=>{}),true)`);
  assert.equal(await evaluate(reopened,setContent(recovered.body)),value);
  await close(instance);await exitNormally(instance);instance=null;
  instance=await launch();
  assert.equal(await evaluate(instance.page,`findTreeNode(state.data.tree,${JSON.stringify(noteId)})?.content`),value);
  await evaluate(instance.page,`(()=>{document.querySelector('dialog[data-ready] button')?.click();selectTreeNode(${JSON.stringify(noteId)});persist=()=>{desktopFailedWrites.add(STORAGE_KEY);};return true;})()`);
  await evaluate(instance.page,setContent('Synthetic unsaved discard'));
  await close(instance);await exitNormally(instance);instance=null;
  const finalPrompts=(await fs.readFile(choices,'utf8')).trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(finalPrompts.length,3);assert.equal(finalPrompts[2].buttons[2],'그래도 종료');
  const result={sameWindowBackgroundLibraryWriteKeptJournalGrant:true,untouchedWithBackgroundErrorClosedWithoutPrompt:true,explicitExitWithFailedSave:true,continuedWithDraft:true,confirmedRecoveryBeforeNormalExit:true,reviewedAfterRestart:true,ciphertextOnly:true,otherScopeIsolated:true,originalUnchangedBeforeManualRestore:true,manualRestorePersistedAfterRestart:true,normalCloseWhileSyncIdleUnresolved:true};
  await fs.writeFile(path.join(run,'result.json'),JSON.stringify(result,null,2));
  console.log(JSON.stringify({run,...result}));
} finally {
  if(instance){instance.client.close();instance.main.close();}
  for(const filename of ['electron.log','error.log']){
    const log=await fs.readFile(path.join(run,filename),'utf8').catch(()=>'');
    if(log)console.log(log);
  }
  // A diagnosis failure must not force-close even the isolated app.
}
