import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {createIsolatedRun} from '../scripts/isolated-qa-lifecycle.mjs';

const project=fileURLToPath(new URL('../..',import.meta.url));
const documents=createRequire(import.meta.url)('../document-file.cjs');

test('a new disposable profile starts as SQLite v2 without approving any app dialog',async()=>{
  const run=await createIsolatedRun({project,documents,label:'lifecycle-unit'});
  try{
    run.assertLaunchReady();
    const db=new DatabaseSync(run.database,{readOnly:true});
    try{assert.equal(db.prepare('PRAGMA user_version').get().user_version,2);}finally{db.close();}
    const writable=new DatabaseSync(run.database);
    try{writable.exec('PRAGMA user_version=1');}finally{writable.close();}
    assert.throws(()=>run.assertLaunchReady(),/SQLite v2/);
  }finally{await run.clean({processes:async()=>[]});}
  await assert.rejects(fs.access(run.directory),{code:'ENOENT'});
});

test('cleanup refuses an active test process and preserves its profile until normal exit',async()=>{
  const run=await createIsolatedRun({project,documents,label:'lifecycle-unit'});
  const child={pid:900001,exitCode:null,signalCode:null};
  run.track(child);
  await assert.rejects(run.clean({processes:async()=>[]}),/not exited/);
  await fs.access(run.profile);
  child.exitCode=0;
  await run.observeProcesses(async()=>[{id:900003,parent:900002},{id:900002,parent:child.pid}]);
  await assert.rejects(run.clean({processes:async()=>[{id:900003,parent:900002}]}),/descendants/);
  await fs.access(run.profile);
  await run.clean({processes:async()=>[]});
  await assert.rejects(fs.access(run.directory),{code:'ENOENT'});
});

test('a linked or externally supplied profile is never used for an isolated launch',async()=>{
  const run=await createIsolatedRun({project,documents,label:'lifecycle-unit'});
  try{
    await fs.rename(run.profile,path.join(run.directory,'original-profile'));
    await fs.symlink(path.join(run.directory,'original-profile'),run.profile,'junction');
    assert.throws(()=>run.assertLaunchReady(),/linked/i);
    await assert.rejects(run.clean({processes:async()=>[]}),/linked/i);
    await fs.unlink(run.profile);
  }finally{await run.clean({processes:async()=>[]});}
});
