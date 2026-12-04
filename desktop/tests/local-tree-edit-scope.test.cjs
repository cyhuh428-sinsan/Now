const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const app = fs.readFileSync(path.join(__dirname, '../app/app.js'), 'utf8');
const capture = app.slice(app.indexOf('function noteHistoryCaptureDrafts('), app.indexOf('async function noteHistoryFlush('));
const persist = app.slice(app.indexOf('function persist({journalId='), app.indexOf('function scheduleServerSync('));
function exercise({edits = true, mode = 'local', selectable = true, sharingChanged = false} = {}) {
  const a = {id:'a', content:'new A', title:'A'}, b = {id:'b', content:'B', title:'B'};
  const state = {data:{tree:[a,b]}, settings:{server:{mode}}};
  const wire = node => ({local_id:node.id, owner_id:'owner', note_type:'tree', source:'web-tree', content:node.content});
  const entries = {a:{draft:{...wire(a), content:'old A'}, raw:{}, localOnly:sharingChanged},
    b:{draft:wire(b), raw:{}, localOnly:true}};
  const calls = {whole:0, edits:[], sharing:[], writes:0};
  const context = vm.createContext({
    state,a,edits, vaultHistoryApplying:false, noteHistoryProjection:false, noteHistoryStartupReady:true,
    noteHistoryProjectionScope:'account', noteHistoryCaptureEpoch:0, noteHistoryCaptureChain:Promise.resolve(),
    noteHistoryLastError:'', noteHistoryEnrolling:new Set(), noteHistoryTimers:new Map([['a',1],['b',1]]),
    noteHistoryContext:()=>({owner:'owner',enabled:true,auth:'auth',online:false}),
    noteHistory:{deferred:()=>true, selectable:()=>selectable, creatable:()=>false,
      currentEntries:()=>entries, currentView:id=>entries[id],
      edit:async draft=>{calls.edits.push(draft.local_id);entries[draft.local_id].draft=draft;},
      localOnly:async (id,value)=>calls.sharing.push([id,value])},
    NowNoteHistory:{key:()=> 'account', same:(x,y)=>x.content===y.content, meaning:value=>value},
    noteHistoryWireNotes:()=>{calls.whole++;return [wire(a),wire(b)];},
    getSelectedTreeNode:()=>a, findTreeNode:(_,id)=>id==='a'?a:b,
    isDesktopClient:()=>true, isHostedWebClient:()=>false, isEncryptedContent:()=>false,
    isReadOnlyTreeNode:()=>false, isTreeNodeSharedForServer:()=>true, noteProtectionBlocked:()=>false,
    treeNodeToServerNote:wire, tagsFromServerNote:()=>[], noteTitle:title=>title,
    scheduleServerSync:()=>{}, STORAGE_KEY:'tree', writeStorage:()=>{calls.writes++;},
  });
  return {calls, ready:vm.runInContext(capture+persist+
    '\npersist({journalId:edits?"a":null,editedTreeNode:edits?a:null});noteHistoryCaptureChain;',context)};
}

test('a selectable body edit does not reconcile unrelated notes in local or server mode', async()=>{
  for(const mode of ['local','server']){
    const {calls,ready}=exercise({mode});
    await ready;
    assert.deepEqual(calls,{whole:0,edits:['a'],sharing:[['a',false]],writes:0});
  }
});

test('bulk work, changed sharing and unsupported edits retain whole-tree reconciliation', async()=>{
  for(const options of [{edits:false},{mode:'server',sharingChanged:true},{selectable:false}]){
    const {calls,ready}=exercise(options);
    await ready;
    assert.equal(calls.whole,1);
    assert.deepEqual(calls.edits,['a','b']);
    assert.deepEqual(calls.sharing,[['a',false],['b',false]]);
  }
});

test('desktop sibling reorder saves the tree without scanning or rewriting journal entries',async()=>{
  const move=app.slice(app.indexOf('async function moveSelectedTreeNode(direction)'),app.indexOf('function findTreeNode(nodes'));
  const a={id:'a'},b={id:'b'},siblings=[a,b],calls=[];
  const context=vm.createContext({getSelectedTreeNode:()=>b,treeSiblingPosition:()=>({siblings,index:siblings.indexOf(b)}),
    markTreeNodeChanged:()=>{},isDesktopClient:()=>true,isHostedWebClient:()=>false,
    desktopStorageInfo:{historyProtocol:1},
    state:{data:{tree:siblings}},STORAGE_KEY:'tree',writeStorage:(_,value)=>calls.push(value.tree.map(n=>n.id)),
    noteHistoryCaptureDrafts:()=>{throw Error('Reorder entered whole-journal capture');},scheduleServerSync:()=>{},
    renderTree:()=>{}});
  await vm.runInContext(persist+move+'\n(async()=>{await moveSelectedTreeNode(-1);await moveSelectedTreeNode(1)})();',context);
  assert.deepEqual(calls,[['b','a'],['a','b']]);
});

test('ordinary desktop navigation saves only the departing draft and retains the protected and Web paths',()=>{
  const select=app.slice(app.indexOf('function selectTreeNode(id)'),app.indexOf('function closeSelectionOverlays()'));
  for(const [desktop,protectedNote,tracked,expected] of [
    [true,false,true,['save:a','show:b']],
    [true,false,false,['show:b']],
    [true,true,true,['flush','show:b']],
    [false,false,true,['flush','show:b']],
  ]){
    const calls=[],state={selectedTreeId:'a'};
    const context=vm.createContext({state,getSelectedTreeNode:()=>({id:state.selectedTreeId,content:'body'}),
      isDesktopClient:()=>desktop,isReadOnlyTreeNode:()=>protectedNote,isEncryptedContent:()=>false,
      desktopCloseDrafts:new Map(tracked?[['a',{}]]:[]),saveDesktopMemoLocally:id=>calls.push('save:'+id),
      noteHistoryFlush:async()=>{calls.push('flush');},expandAncestors:()=>{},closeSelectionOverlays:()=>{},
      setView:()=>calls.push('show:'+state.selectedTreeId),revealVirtualTreeRow:()=>{}});
    vm.runInContext(select+"\nselectTreeNode('b');",context);
    assert.deepEqual(calls,expected);
  }
});
