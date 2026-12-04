import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import {evaluate,freePort} from './check-desktop-storage.mjs';
import {createIsolatedRun,debuggerFor,projectRootFor,requestNormalQuit,waitFor,within} from './isolated-qa-lifecycle.mjs';

const repo=path.resolve(fileURLToPath(new URL('../..',import.meta.url)));
const canonical=projectRootFor(repo);
const nodeModules=path.join(canonical,'desktop','node_modules');
const documents=createRequire(import.meta.url)('../document-file.cjs');
const fixture=await createIsolatedRun({project:canonical,documents,label:'close-recovery-gui'});
const {directory:run,profile}=fixture;
const choices=path.join(run,'choices.log'),reportPath=run+'-result.json';
const bootstrap=path.join(run,'bootstrap.cjs');
await fs.writeFile(bootstrap,`const {app,dialog,session}=require('electron');
const fs=require('node:fs');
process.on('uncaughtException',error=>{fs.appendFileSync(${JSON.stringify(path.join(run,'error.log'))},error.stack+'\\n');});
const choices=${JSON.stringify(choices)};
const original=dialog.showMessageBox.bind(dialog);
dialog.showMessageBox=(window,options)=>{
  if(globalThis.qaNormalCleanup&&options?.buttons?.includes('그래도 종료'))return Promise.resolve({response:options.buttons.indexOf('그래도 종료')});
  if(options?.buttons?.[1]!=='복구 사본 보전 후 종료')return original(window,options);
  const count=fs.existsSync(choices)?fs.readFileSync(choices,'utf8').trim().split('\\n').length:0;
  fs.appendFileSync(choices,JSON.stringify({buttons:options.buttons,defaultId:options.defaultId,cancelId:options.cancelId})+'\\n');
  return Promise.resolve({response:${process.argv.includes('--ctrl-save')}?[0,2][count]??0:[0,1,2][count]??0});
};
app.whenReady().then(()=>session.defaultSession.webRequest.onBeforeRequest((details,callback)=>callback({cancel:!details.url.startsWith('file:')})));
const Module=require('node:module');
const fromInstalledDependencies=Module.createRequire(${JSON.stringify(path.join(canonical,'desktop','package.json'))});
const yamlPath=fromInstalledDependencies.resolve('js-yaml');
Module.registerHooks({resolve(specifier,context,next){
  return next(specifier==='js-yaml'?yamlPath:specifier,context);
}});
const productStore=require(${JSON.stringify(path.join(repo,'desktop','document-file.cjs'))});
globalThis.qaRejectedWrites=0;
for(const name of ['writeDesktopStartup','writeHistoryCompanion','writeKey','writeKeyWindow','writeKeyWindowV2','writeKeyPath','writeKeyPathV2']){
  const originalWrite=productStore[name];
  productStore[name]=(store,key,...args)=>{
    if(globalThis.qaRejectWrites&&store===${JSON.stringify(path.join(profile,'nownote-desktop-store.json'))}
      &&(name==='writeDesktopStartup'||['nownote.web.v1','nownote.history.v1'].includes(key))){
      globalThis.qaRejectedWrites++;
      throw Object.assign(new Error('QA simulated SQLite write rejection'),{code:'SQLITE_FULL'});
    }
    return originalWrite(store,key,...args);
  };
}
try{require(${JSON.stringify(path.join(repo,'desktop','main.cjs'))});}
catch(error){fs.appendFileSync(${JSON.stringify(path.join(run,'error.log'))},error.stack+'\\n');app.whenReady().then(()=>app.quit());}`);
const candidate=path.join(nodeModules,'electron','dist','electron.exe');
const dbFile=path.join(profile,'memo-close-recovery.sqlite');
const value='QA last edit: recovery text only';
const control='QA previously saved original';
const title='QA recovery title';

const until=waitFor;
let activeChild=null;
async function launch(){
  const port=await freePort(),inspectPort=await freePort();
  const env={...process.env,NODE_PATH:nodeModules,NOWNOTE_DESKTOP_USER_DATA_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
  const log=await fs.open(path.join(run,'electron.log'),'a');
  fixture.assertLaunchReady();
  const child=spawn(candidate,[`--remote-debugging-port=${port}`,`--inspect=127.0.0.1:${inspectPort}`,'--disable-gpu',bootstrap],{env,windowsHide:true,stdio:['ignore',log.fd,log.fd]});
  child.on('error',error=>console.error('Could not start isolated Electron:',error.message));
  fixture.track(child);activeChild={child,inspectPort,client:null,main:null};
  await log.close();
  child.unref();
  const client=activeChild.client=await debuggerFor(port,target=>target.type==='page'&&target.url.includes('/app/index.html'),'isolated app page');
  const main=activeChild.main=await debuggerFor(inspectPort,()=>true,'isolated main inspector');
  const page={send:(method,params)=>within(client.send(method,params),'isolated renderer operation')};
  await until(()=>evaluate(page,'typeof noteHistory!=="undefined"&&Boolean(noteHistoryStartupReady)'),'isolated full editor ready');
  return {child,client,page,main};
}
function setContent(body){
  return `(()=>{const editor=document.getElementById('treeContent');editor.value=${JSON.stringify(body)};editor.dispatchEvent(new Event('input',{bubbles:true}));return editor.value;})()`;
}
async function close(instance){
  await fixture.observeProcesses();
  await within(evaluate(instance.main,`(()=>{const e=process.getBuiltinModule('module').createRequire(process.execPath)('electron');setTimeout(()=>e.BrowserWindow.getAllWindows()[0].close(),0);return true;})()`),'memo window close');
}
async function exitNormally(instance){
  instance.main.close();
  await until(()=>instance.child.exitCode!==null,'normal Electron exit');
  assert.equal(instance.child.exitCode,0);instance.client.close();activeChild=null;
}
let instance,failure;
const report={sqliteV2BeforeLaunch:true,normalExit:false,cleaned:false};
try{
  if(process.argv.includes('--ctrl-save')){
    instance=await launch();
    const {page}=instance;
    const id=await evaluate(page,`(()=>{document.getElementById('addRootBtn').click();return getSelectedTreeNode().id;})()`);
    const save=()=>evaluate(page,`document.getElementById('treeContent').dispatchEvent(new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}))`);
    await evaluate(page,`(serverSyncRunning=true,true)`);
    assert.equal(await evaluate(page,setContent(control)),control);
    await save();
    assert.equal(await evaluate(page,`(async()=>typeof desktopManualSave!=="undefined"&&await desktopManualSave&&serverSyncRunning)()`),true);
    await close(instance);await exitNormally(instance);instance=null;
    await assert.rejects(fs.access(choices));
    try{
      assert.equal(documents.openProductStore(path.join(profile,'nownote-desktop-store.json'),{profileDirectory:profile}),2);
      const history=documents.readKeyPath(path.join(profile,'nownote-desktop-store.json'),'nownote.history.v1',['contexts','["","local_user"]','notes',id]).value;
      assert.equal(history.draft.content,control);
      assert.equal(history.revisions.at(-1).snapshot.note.content,control);
    }finally{documents.closeAll();}
    instance=await launch();
    const reopened=instance.page;
    assert.equal(await evaluate(reopened,`findTreeNode(state.data.tree,${JSON.stringify(id)})?.content`),control);
    Object.assign(report,{ctrlSVerifiedInSQLite:true,restoredAfterRestart:true,closedWhileSyncBusy:true});
    await evaluate(reopened,`(selectTreeNode(${JSON.stringify(id)}),true)`);
    await evaluate(instance.main,'(globalThis.qaRejectWrites=true,true)');
    assert.equal(await evaluate(reopened,setContent(value)),value);
    await evaluate(reopened,`document.getElementById('treeContent').dispatchEvent(new KeyboardEvent('keydown',{key:'s',ctrlKey:true,bubbles:true,cancelable:true}))`);
    assert.equal(await evaluate(reopened,'(async()=>await desktopManualSave)()'),false);
    assert.ok(await evaluate(instance.main,'globalThis.qaRejectedWrites')>0);
    await close(instance);
    await until(async()=>Boolean((await fs.readFile(choices,'utf8'))&&await evaluate(reopened,`!document.body.inert&&document.getElementById('treeContent').value===${JSON.stringify(value)}`)),'failed save warns and keeps draft');
    await close(instance);await exitNormally(instance);instance=null;
    try{
      const store=path.join(profile,'nownote-desktop-store.json');
      assert.equal(documents.openProductStore(store,{profileDirectory:profile}),2);
      assert.equal(documents.readKeyPath(store,'nownote.history.v1',['contexts','["","local_user"]','notes',id]).value.draft.content,control);
    }finally{documents.closeAll();}
    Object.assign(report,{failedSaveWarnedAndKeptDraft:true,failedSaveKeptPreviousSQLite:true});
  }else{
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
  Object.assign(report,result);
  }
} catch(error){failure=error;}
finally {
  activeChild?.client?.close();activeChild?.main?.close();
  try{
    if(activeChild?.child.pid&&activeChild.child.exitCode===null&&activeChild.child.signalCode===null){
      await fixture.observeProcesses().catch(()=>{});
      await requestNormalQuit(activeChild.inspectPort,profile,{syntheticRecoveryChoice:true});
      await until(()=>activeChild.child.exitCode!==null,'normal exit after test failure');
    }
    if(activeChild?.child.pid)assert.equal(activeChild.child.exitCode,0);
    report.normalExit=true;
    if(failure)for(const filename of ['electron.log','error.log']){
      const log=await fs.readFile(path.join(run,filename),'utf8').catch(()=>'');
      if(log)report[filename]=log;
    }
    report.cleaned=await fixture.clean({attempts:5});
  }catch(error){report.cleanupError=error.message;report.retainedPath=run;failure??=error;}
  if(failure)report.error=failure.message;
  await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({reportPath,...report}));
}
if(failure)throw failure;
