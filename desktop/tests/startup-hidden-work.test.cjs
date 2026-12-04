const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname,'../app/app.js'),'utf8');
const extract = (start,end) => app.slice(app.indexOf(start),app.indexOf(end,app.indexOf(start)));

test('pending count skips nonpending rows before doing protection and sharing checks',()=>{
  const checked=[];
  const context=vm.createContext({
    checked,
    isReadOnlyTreeNode:node=>{checked.push(node.id);return node.readOnly;},
    isTreeNodeSharedForServer:node=>Boolean(node.shared),
  });
  const result=vm.runInContext(extract('function shouldCountPendingTreeSync(','function shouldTreeNodeSyncWithServer(')+`
    [
      {id:'clean',syncState:'synced'}, {id:'protected',syncState:'pending',readOnly:true,shared:true},
      {id:'shared',syncState:'pending',shared:true}, {id:'server',syncState:'pending',serverShared:true},
      {id:'private',syncState:'pending'}
    ].map(shouldCountPendingTreeSync);`,context);
  assert.deepEqual(Array.from(result),[false,false,true,true,false]);
  assert.deepEqual(checked,['protected','shared','server','private']);
});

test('desktop builds publish panel only while settings are visible, including when first opened',async()=>{
  let hidden=true,builds=0;
  const select={replaceChildren(){},value:''};
  const context=vm.createContext({
    isDesktopClient:()=>true,
    elements:{settingsView:{classList:{contains:()=>hidden,remove:()=>{hidden=false;},add:()=>{hidden=true;}}},
      publishBundleSelect:select,publishNodeList:{},publishPreview:{},publishTitleInput:{},publishDescriptionInput:{},publishPermalinkInput:{}},
    state:{data:{publishBundles:[]}},optionElement:()=>null,selectedPublishBundle:()=>null,
    renderPublishNodeList:()=>{builds++;},renderPublishPreview(){},
    closePopupLayers(){},renderWorkspacePanel(){},refreshMailSettingsStatus(){},refreshVaultStatus(){},
  });
  vm.runInContext(extract('async function toggleSettings(','async function refreshDesktopStorageInfo(')+
    extract('function renderPublishPanel(','function renderPublishNodeList('),context);
  vm.runInContext('renderPublishPanel()',context);
  assert.equal(builds,0);
  await vm.runInContext('toggleSettings()',context);
  assert.equal(builds,1);
  await vm.runInContext('toggleSettings()',context);
  vm.runInContext('renderPublishPanel()',context);
  assert.equal(builds,1);
});
