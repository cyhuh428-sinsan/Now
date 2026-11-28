import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {evaluate,freePort} from './check-desktop-storage.mjs';
import {createIsolatedRun,debuggerFor,projectRootFor,requestNormalQuit,verifyPackagedExecutable,waitFor} from './isolated-qa-lifecycle.mjs';

if(process.platform!=='win32'||process.argv.length!==3)throw Error('Usage on Windows: node desktop/scripts/check-packaged-startup.mjs <project-local win-unpacked/NowNote.exe>');
const project=projectRootFor(path.resolve(fileURLToPath(new URL('../..',import.meta.url))));
const binary=verifyPackagedExecutable(project,process.argv[2]);
const documents=createRequire(import.meta.url)('../document-file.cjs');
const run=await createIsolatedRun({project,documents,label:'packaged-startup'});
const reportPath=run.directory+'-result.json';
const report={sqliteV2BeforeLaunch:false,startup:false,normalExit:false,cleaned:false};
let child,page,inspect,failure;

try{
  const pagePort=await freePort();inspect=await freePort();
  run.assertLaunchReady();report.sqliteV2BeforeLaunch=true;
  const env={...process.env,NOWNOTE_DESKTOP_USER_DATA_DIR:run.profile};delete env.ELECTRON_RUN_AS_NODE;
  child=spawn(binary,[`--inspect=127.0.0.1:${inspect}`,`--remote-debugging-port=${pagePort}`,'--disable-gpu'],{env,windowsHide:true,stdio:'ignore'});
  child.on('error',error=>{report.spawnError=error.message;});
  run.track(child);child.unref();
  page=await debuggerFor(pagePort,target=>target.url.includes('/app/index.html'),'packaged memo window');
  await waitFor(()=>evaluate(page,'typeof noteHistoryStartupReady!=="undefined"&&noteHistoryStartupReady'),'packaged memo startup');
  report.startup=true;
}catch(error){failure=error;}
finally{
  page?.close();
  try{
    if(child?.pid&&child.exitCode===null&&child.signalCode===null){
      await run.observeProcesses().catch(()=>{});
      await requestNormalQuit(inspect,run.profile);
    }
    if(child?.pid){
      await waitFor(()=>child.exitCode!==null||child.signalCode!==null,'packaged normal exit');
      assert.equal(child.exitCode,0);assert.equal(child.signalCode,null);report.normalExit=true;
    }
    report.cleaned=await run.clean({attempts:5});
  }catch(error){report.cleanupError=error.message;report.retainedPath=run.directory;failure??=error;}
  if(failure)report.error=failure.message;
  await fs.writeFile(reportPath,JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify({reportPath,...report}));
}
if(failure)throw failure;
