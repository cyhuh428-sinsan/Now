const { app, BrowserWindow, Menu, dialog, ipcMain, net, shell, safeStorage } = require("electron");
const path = require("path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");
const { resolveDocumentPath, isRelativeDocumentReference } = require("./document-links.cjs");
const { createVaultService } = require("./vault-service.cjs");
const documentFile=require('./document-file.cjs');
const {createMemoCloseGuard}=require('./memo-close.cjs');
const {createCloseRecovery,scopeFor}=require('./memo-close-recovery.cjs');
const {createLazyEditSession}=require('./lazy-edit-session.cjs');
const {createDesktopDeltaReceive,binding:receiveBinding}=require('./desktop-delta-receive.cjs');
const {utc}=require('./journal-receive.cjs');
const {createSelectedAutoSync}=require('./selected-auto-sync.cjs');
const workspaceNavigation=require('./app/workspace-navigation.js');

const APP_TITLE = "NowNote";
const launchWorkspace=path.basename(process.execPath).toLowerCase()==='nownotewiki.exe'||process.argv.includes('--wiki')?'wiki':'note';
const APP_INDEX = path.join(__dirname, "app", "index.html");
const APP_WIKI = path.join(__dirname, "app", "wiki.html");
const APP_HELP = path.join(__dirname, "app", "help.html");
const RENDERER_STORE_KEYS = new Set(["nownote.web.v1", "nownote.web.settings.v1", "nownote.library.v1", "nownote.history.v1"]);

function assertRendererStoreKey(key) {
  if (!RENDERER_STORE_KEYS.has(key)) throw new Error("Desktop storage key is not available to the renderer");
}

if (process.env.NOWNOTE_DESKTOP_USER_DATA_DIR) {
  app.setPath("userData", path.resolve(process.env.NOWNOTE_DESKTOP_USER_DATA_DIR));
}

// 같은 물리 데이터 폴더는 별칭 경로로 실행해도 하나의 소유자만 둔다.
fs.mkdirSync(app.getPath("userData"), { recursive: true });
app.setPath("userData", fs.realpathSync.native(app.getPath("userData")));
let mainWindow = null;
let wikiWindow = null;
let desktopReady = false;
const activationPending = new Set();
let quitting = false;
const pendingNavigation=new WeakMap();
const selectedFrames=new WeakSet();
const selectedFrameEpochs=new WeakMap();
const primaryInstance = app.requestSingleInstanceLock({workspace:launchWorkspace});
if (!primaryInstance) app.quit();
else app.on("second-instance", (_event,_args,_cwd,data) => activateMainWindow(data?.workspace==='wiki'?'wiki':'note'));
let allowMemoClose=false,allowQuit=false;
const recoveryServer=()=>documentFile.readKeyPath(desktopStorePath(),'nownote.web.settings.v1',['server']).value||{};
const closeRecovery=createCloseRecovery({filename:path.join(app.getPath('userData'),'memo-close-recovery.sqlite'),safeStorage,
  currentScope:()=>scopeFor(recoveryServer()),
  allowed(id){
    const server=recoveryServer();
    const account=JSON.stringify([(server.url||'').replace(/\/+$/,''),server.ownerId||'local']);
    const lookup=field=>documentFile.readKeyPath(desktopStorePath(),'nownote.history.v1',['contexts',account,'notes',id,...field]).value;
    return !(lookup(['base','crypto_epoch'])>0||lookup(['protection_record'])||lookup(['protectionScope']));
  },
});
const memoClose=createMemoCloseGuard({
  resume(sender,quit){
    if(sender!==mainWindow?.webContents||mainWindow.isDestroyed())return;
    if(quit){allowQuit=true;app.quit();}
    else {allowMemoClose=true;mainWindow.close();}
  },
  async onRejected(sender){
    if(sender!==mainWindow?.webContents||sender.isDestroyed())return false;
    const answer=await dialog.showMessageBox(mainWindow,{type:'question',
      message:'편집본의 로컬 저장을 확인하지 못했습니다.',
      detail:'그래도 종료하면 이번에 저장하지 못한 변경을 잃을 수 있습니다.',
      buttons:['계속 편집','복구 사본 보전 후 종료','그래도 종료'],defaultId:0,cancelId:0,noLink:true});
    return answer.response===2?'exit':answer.response===1;
  },
  async onUnpreserved(sender){
    if(sender!==mainWindow?.webContents||sender.isDestroyed())return false;
    const answer=await dialog.showMessageBox(mainWindow,{type:'warning',
      message:'복구 사본을 안전하게 보전하지 못했습니다.',
      detail:'저장하지 못한 변경을 잃을 수 있습니다. 그래도 앱을 닫으시겠습니까?',
      buttons:['계속 편집','그래도 종료'],defaultId:0,cancelId:0,noLink:true});
    return answer.response===1;
  },
  preserve:draft=>closeRecovery.preserve(draft),
  onCanceled(sender){
    quitting=false;
    if(sender!==mainWindow?.webContents||sender.isDestroyed())return;
    sender.send('nownote:cancel-close');
  },
});
app.on('before-quit',event=>{
  quitting=true;
  if(!allowQuit)memoClose.request(mainWindow?.webContents,event,true);
});

function activateMainWindow(workspace=launchWorkspace) {
  if (quitting) return;
  if (!desktopReady) { activationPending.add(workspace); return; }
  const existing=workspace==='wiki'?wikiWindow:mainWindow;
  const window = existing && !existing.isDestroyed() ? existing : createMainWindow(APP_INDEX,workspace);
  if (window.isMinimized()) {
    window.once("restore", () => {
      if (!quitting && !window.isDestroyed()) { window.show(); window.focus(); }
    });
    window.restore();
  }
  window.show();
  window.focus();
  activationPending.delete(workspace);
}

function desktopStorePath() {
  return path.join(app.getPath("userData"), "nownote-desktop-store.json");
}

function assertTrustedStoreFrame(event){
  if(event.senderFrame?.parent||![APP_INDEX,APP_WIKI].some(file=>event.senderFrame?.url.split('?')[0]===pathToFileURL(file).href))
    throw Error('허용되지 않은 저장소 요청입니다.');
}

function registerMemoCloseHandlers(){
  const eligible=event=>event.sender===mainWindow?.webContents&&!event.senderFrame?.parent
    &&event.senderFrame?.url.split('?')[0]===pathToFileURL(APP_INDEX).href;
  ipcMain.on('nownote:close-listener-ready',event=>{if(eligible(event))memoClose.ready(event.sender);});
  ipcMain.on('nownote:close-ready',(event,id,saved)=>{if(eligible(event))memoClose.acknowledge(event.sender,id,saved);});
  ipcMain.on('nownote:preserve-close-ready',(event,id,draft)=>{if(eligible(event))memoClose.acknowledgeRecovery(event.sender,id,draft);});
  ipcMain.handle('nownote:close-recovery-list',(event,scope)=>eligible(event)?closeRecovery.list(scope):[]);
  ipcMain.handle('nownote:close-recovery-read',(event,scope,id)=>eligible(event)?closeRecovery.read(scope,id):null);
}

function notifyStoreChanged(sender,key){
  assertRendererStoreKey(key);
  for(const window of BrowserWindow.getAllWindows()){
    const target=window.webContents;if(target===sender||target.isDestroyed())continue;
    if(![APP_INDEX,APP_WIKI].some(file=>target.getURL().split('?')[0]===pathToFileURL(file).href))continue;
    try{target.send('nownote:storage-changed',{schema_version:1,key});}catch{}
  }
}
function storeMutation(sender,key,action){
  try{const result=action();notifyStoreChanged(sender,key);return result;}
  catch(error){if(error.committed===true)notifyStoreChanged(sender,key);throw error;}
}
function registerDesktopStorageHandlers() {
  const history=require('./history-session.cjs').createHistorySession(desktopStorePath);
  const historyKey='nownote.history.v1',settingsKey='nownote.web.settings.v1';
  const readServer=()=>documentFile.readKeyPath(desktopStorePath(),settingsKey,['server']).value;
  const catalogStamp=account=>documentFile.journalCatalogStamp(desktopStorePath(),historyKey,account);
  const readPlan=request=>documentFile.selectedAutomaticPlan(desktopStorePath(),historyKey,request);
  const request=(url,options)=>net.fetch(url,options);
  const binding=()=>{
    const file=desktopStorePath();
    if(documentFile.historyProtocol(file)!==2)throw Error('기존 메모 화면을 사용합니다.');
    const server=readServer();
    if(server?.mode!=='server'||!/^https?:\/\//i.test(server.url||'')
      ||typeof server.deviceId!=='string'||!server.deviceId||!/^[a-z0-9_-]+$/.test(server.ownerId||'')
      ||!(server.userToken||server.token))throw Error('기존 메모 화면을 사용합니다.');
    const autoSync=server.autoSync!==false;
    if(autoSync&&(!receiveBinding(server)||!utc(server.lastSyncedAt)))throw Error('기존 메모 화면을 사용합니다.');
    return {account:JSON.stringify([server.url.replace(/\/+$/,''),server.ownerId]),device:server.deviceId,autoSync};
  };
  const selected=createLazyEditSession({binding,
    catalog:account=>documentFile.readJournalCatalog(desktopStorePath(),historyKey,account),
    read:request=>documentFile.readJournalEditor(desktopStorePath(),historyKey,request),
    query:request=>documentFile.queryJournalCatalog(desktopStorePath(),historyKey,request),
    currentStamp:catalogStamp,
    selectWindow:(sender,request)=>history.selectWindow(sender,request,{editorOnly:true}),
    writeWindow:(sender,request)=>storeMutation(sender,historyKey,()=>history.noteWindow(sender,request)),
  });
  let receiving=null;
  const receiveDelta=createDesktopDeltaReceive({
    readServer,
    isManaged:(account,id)=>documentFile.readKeyPath(desktopStorePath(),historyKey,['contexts',account,'notes',id],true).found===true,
    request,
  });
  const syncHistory=require('./history-session.cjs').createHistorySession(desktopStorePath);
  const auto=createSelectedAutoSync({readServer,readPlan,currentStamp:catalogStamp,request,receive:receiveDelta,
    select:(sender,payload)=>syncHistory.selectWindow(sender,payload,{editorOnly:true}),
    write:(sender,payload)=>storeMutation(sender,historyKey,()=>syncHistory.noteWindow(sender,payload)),
    readTarget:payload=>documentFile.readDesktopReceiveTarget(desktopStorePath(),payload),
    writeTarget:(target,head)=>{
      const receipt=documentFile.writeDesktopReceiveTarget(desktopStorePath(),target,head);
      if(receipt.status==='applied')notifyStoreChanged(mainWindow.webContents,historyKey);
      return receipt;
    },
  });
  for(const method of ['plan','open','commit','request','finish','pull'])ipcMain.handle('nownote:selected-auto-'+method,async(event,payload)=>{
    assertTrustedStoreFrame(event);
    const {sender,senderFrame}=event;
    const active=()=>!sender.isDestroyed()&&sender===mainWindow?.webContents&&selectedFrames.has(sender)
      &&sender.mainFrame===senderFrame&&senderFrame.url.split('?')[0]===pathToFileURL(APP_INDEX).href;
    try{
      if(!active()||!binding().autoSync)throw Error('현재 화면의 자동 동기화 설정을 확인하세요.');
      return {ok:true,value:await auto[method](sender,payload??{},active)};
    }catch(error){return {ok:false,message:error.message,status:error.status};}
  });
  ipcMain.handle('nownote:history-receive-delta',(event,request)=>{
    assertTrustedStoreFrame(event);
    if(event.sender!==mainWindow?.webContents||event.senderFrame.url.split('?')[0]!==pathToFileURL(APP_INDEX).href
      ||selectedFrames.has(event.sender)||documentFile.historyProtocol(desktopStorePath())!==2)return {status:'unavailable'};
    if(receiving)return {status:'stale'};
    receiving=receiveDelta(request||{}).finally(()=>{receiving=null;});
    return receiving;
  });
  ipcMain.handle('nownote:history-automatic-plan',(event,request)=>{
    assertTrustedStoreFrame(event);
    if(event.sender!==mainWindow?.webContents||event.senderFrame.url.split('?')[0]!==pathToFileURL(APP_INDEX).href
      ||selectedFrames.has(event.sender)||typeof request?.stamp!=='string'||documentFile.historyProtocol(desktopStorePath())!==2)
      return {status:'unsupported'};
    const server=documentFile.readKeyPath(desktopStorePath(),settingsKey,['server']).value;
    if(server?.mode!=='server'||server.autoSync===false||typeof server.url!=='string'||!server.url
      ||typeof server.ownerId!=='string'||!server.ownerId||!(server.userToken||server.token))return {status:'stale'};
    const account=JSON.stringify([server.url.replace(/\/+$/,''),server.ownerId]);
    if(account!==request.account||server.deviceId!==request.device)return {status:'stale'};
    return documentFile.automaticSyncPlan(desktopStorePath(),historyKey,{account,stamp:request.stamp});
  });
  for(const method of ['catalog','read','prepare','commit','query'])ipcMain.handle('nownote:selected-'+method,(event,request)=>{
    assertTrustedStoreFrame(event);
    if(event.sender!==mainWindow?.webContents||event.senderFrame.url.split('?')[0]!==pathToFileURL(APP_INDEX).href)
      throw Error('현재 메모 창에서만 선택 본문을 사용할 수 있습니다.');
    if(method==='catalog'){
      if(pendingNavigation.has(event.sender))return {status:'unsupported'};
      try{
        const result=selected.catalog(),{autoSync,account}=binding();
        if(result.status!=='ready')return result;
        if(autoSync&&!selectedFrames.has(event.sender)&&readPlan({account,stamp:result.stamp}).status!=='ready')return {status:'unsupported'};
        selectedFrames.add(event.sender);
        return {...result,autoSync};
      }catch{return {status:'unsupported'};}
    }
    if(!selectedFrames.has(event.sender))throw Error('목록을 먼저 열어 주세요.');
    binding();
    if(method==='commit'){
      const {sender,senderFrame}=event,epoch=selectedFrameEpochs.get(sender);
      return selected.commit(sender,request,()=>!sender.isDestroyed()&&sender===mainWindow?.webContents
        &&sender.mainFrame===senderFrame&&selectedFrames.has(sender)&&selectedFrameEpochs.get(sender)===epoch);
    }
    return selected[method](event.sender,request);
  });
  for(const [route,method]of [['open','open'],['current','current'],['page','page'],['select','select'],['full','full'],['note','note'],['select-window','selectWindow'],['note-window','noteWindow'],['create-window','createWindow']])ipcMain.handle('nownote:history-'+route,(event,payload)=>{
    assertTrustedStoreFrame(event);assertRendererStoreKey('nownote.history.v1');
    if(selectedFrames.has(event.sender))throw Error('선택 목록은 전체 이력을 바꾸는 데 사용할 수 없습니다.');
    try{return {ok:true,...(['full','note','noteWindow','createWindow'].includes(method)?storeMutation(event.sender,'nownote.history.v1',()=>history[method](event.sender,payload)):history[method](event.sender,payload))};}
    catch(error){return {ok:false,message:error.message,committed:error.committed===true};}
  });
  const snapshots=new WeakMap();
  const startupGrants=new WeakMap();
  const remember=(sender,key,value)=>{
    if(!snapshots.has(sender))snapshots.set(sender,new Map());
    snapshots.get(sender).set(key,structuredClone(value));
  };
  ipcMain.handle("nownote:desktop-store-info", (event) => {
    assertTrustedStoreFrame(event);
    const store = documentFile.info(desktopStorePath());
    return {
      path: desktopStorePath()+'.sqlite',
      version: 2,
      workspaces:['note','wiki'],
      historySessions:true,
      historyProtocol:documentFile.historyProtocol(desktopStorePath()),
      historyWindows:true,
      guardedSettings:true,
      retainedOriginal:store.retainedOriginal,
      updatedAt: store.updatedAt,
      keys: store.keys,
    };
  });
  ipcMain.handle('nownote:desktop-tree-startup',(event,request)=>{
    assertTrustedStoreFrame(event);
    if(event.sender!==mainWindow?.webContents||event.senderFrame.url.split('?')[0]!==pathToFileURL(APP_INDEX).href
      ||selectedFrames.has(event.sender)||snapshots.get(event.sender)?.has('nownote.web.v1')
      ||typeof request?.account!=='string'||typeof request?.device!=='string'||documentFile.historyProtocol(desktopStorePath())!==2)
      return {status:'unsupported'};
    const {grant,...projection}=documentFile.readDesktopStartup(desktopStorePath(),historyKey,request);
    if(grant)startupGrants.set(event.sender,grant);else startupGrants.delete(event.sender);
    return projection;
  });

  ipcMain.handle("nownote:desktop-store-read", (event, key) => {
    assertTrustedStoreFrame(event);
    assertRendererStoreKey(key);
    const value=documentFile.readKey(desktopStorePath(),key);
    if(key==='nownote.web.v1')startupGrants.delete(event.sender);
    remember(event.sender,key,value);return value;
  });
  ipcMain.handle('nownote:desktop-store-read-path',(event,key,segments,shallow=false)=>{
    assertTrustedStoreFrame(event);assertRendererStoreKey(key);
    // A projection is not a full-store write baseline.
    if(typeof shallow!=='boolean')throw Error('Invalid document directory option');
    return documentFile.readKeyPath(desktopStorePath(),key,segments,shallow);
  });
  const assertOrderFrame=event=>{
    assertTrustedStoreFrame(event);
    if(event.sender!==mainWindow?.webContents||event.senderFrame.url.split('?')[0]!==pathToFileURL(APP_INDEX).href)
      throw Error('Invalid memo order request');
  };
  ipcMain.handle('nownote:desktop-tree-orders',event=>{
    assertOrderFrame(event);return documentFile.treeOrders(desktopStorePath());
  });
  ipcMain.handle('nownote:desktop-tree-swap',(event,request)=>{
    assertOrderFrame(event);
    if(selectedFrames.has(event.sender)||!request||Object.keys(request).sort().join(',')!=='expected,ids,index,nextIndex,parentId')
      throw Error('Invalid memo order request');
    return storeMutation(event.sender,'nownote.web.v1',()=>documentFile.swapTreeSiblings(desktopStorePath(),request));
  });

  function writeFrom(event,key,value,options){
    assertTrustedStoreFrame(event);
    assertRendererStoreKey(key);
    if(selectedFrames.has(event.sender))throw Error('선택 목록은 전체 저장 기준으로 사용할 수 없습니다.');
    const expected=options&&Object.hasOwn(options,'expectedValue')?options.expectedValue:snapshots.get(event.sender)?.get(key);
    if(expected===undefined&&key==='nownote.web.v1'&&startupGrants.has(event.sender)&&!options){
      const grant=startupGrants.get(event.sender);
      let result;
      try{result=storeMutation(event.sender,key,()=>documentFile.writeDesktopStartup(desktopStorePath(),value,grant));}
      catch(error){if(error.committed===true)startupGrants.delete(event.sender);throw error;}
      startupGrants.delete(event.sender);remember(event.sender,key,value);
      return {ok:true,path:desktopStorePath()+'.sqlite',updatedAt:result.updatedAt};
    }
    if(expected===undefined)throw Error('저장 기준을 먼저 읽어야 합니다. 원본은 변경하지 않았습니다.');
    const tokenStorage=documentFile.historyProtocol(desktopStorePath())===2;
    if(tokenStorage&&key==='nownote.history.v1')throw Error('이력은 판본이 확인된 저장 요청으로만 변경할 수 있습니다.');
    const result=storeMutation(event.sender,key,()=>tokenStorage&&options?.protectionOperationId!==undefined
      ?history.writeProtectionCopy(event.sender,key,value,expected,options.protectionOperationId)
      :tokenStorage&&['nownote.web.v1','nownote.web.settings.v1','nownote.library.v1'].includes(key)
        ?history.writeCompanion(event.sender,key,value,expected):documentFile.writeKey(desktopStorePath(),key,value,expected));
    remember(event.sender,key,value);return {ok:true,path:desktopStorePath()+'.sqlite',updatedAt:result.updatedAt};
  }

  ipcMain.handle("nownote:desktop-store-write", writeFrom);
  ipcMain.handle('nownote:settings-save',(event,request)=>{
    assertTrustedStoreFrame(event);
    const key='nownote.web.settings.v1',expected=snapshots.get(event.sender)?.get(key);
    if(expected===undefined||JSON.stringify(expected)!==JSON.stringify(request?.expected))throw Error('Settings baseline changed');
    const result=storeMutation(event.sender,key,()=>history.saveSettings(event.sender,request));
    remember(event.sender,key,request.next);return result;
  });
  ipcMain.handle('nownote:desktop-original-read',(event,key)=>{
    assertTrustedStoreFrame(event);assertRendererStoreKey(key);
    return documentFile.readOriginal(desktopStorePath(),key);
  });
  ipcMain.handle('nownote:desktop-original-write',(event,key,value,expected,operationId)=>{
    assertTrustedStoreFrame(event);assertRendererStoreKey(key);
    return storeMutation(event.sender,key,()=>documentFile.historyProtocol(desktopStorePath())===2&&operationId!==undefined
      ?history.writeProtectionCopy(event.sender,key,value,expected,operationId,{original:true})
      :documentFile.casOriginal(desktopStorePath(),key,value,expected));
  });

  ipcMain.on("nownote:desktop-store-write-sync", (event, key, value, options) => {
    try {
      event.returnValue = writeFrom(event,key,value,options);
    } catch (error) {
      event.returnValue = { ok: false, error: error.message };
    }
  });
}

function registerVaultHandlers() {
  const service = createVaultService({
    storePath: desktopStorePath(),
    backupDir: path.join(app.getPath("userData"), "vault-backups"),
  });
  ipcMain.handle("nownote:vault-choose", async () => {
    const focused = BrowserWindow.getFocusedWindow();
    const options = {
      title: "Obsidian Vault 선택",
      properties: ["openDirectory"],
    };
    const { canceled, filePaths } = focused ? await dialog.showOpenDialog(focused, options) : await dialog.showOpenDialog(options);
    if (canceled || !filePaths?.[0]) return null;
    return service.setVaultPath(filePaths[0]);
  });
  ipcMain.handle("nownote:vault-status", () => service.vaultStatus());
  ipcMain.handle("nownote:vault-preview", (_event, input) => {
    if (!input || !["toVault", "fromVault", "both"].includes(input.direction)) throw new Error("Invalid Vault direction");
    return service.previewVault({ direction: input.direction });
  });
  ipcMain.handle("nownote:vault-apply", (event, input) => {
    if (!input || typeof input.planId !== "string" || !Array.isArray(input.selections) || input.selections.length > 5000) {
      throw new Error("Invalid Vault selections");
    }
    return Promise.resolve(service.applyVault({ planId: input.planId, selections: input.selections })).then(result=>{
      notifyStoreChanged(event.sender,'nownote.history.v1');notifyStoreChanged(event.sender,'nownote.web.v1');return result;
    },error=>{if(error.committed===true){notifyStoreChanged(event.sender,'nownote.history.v1');notifyStoreChanged(event.sender,'nownote.web.v1');}throw error;});
  });
  ipcMain.handle("nownote:vault-recovery-status", () => service.recoveryStatus());
  ipcMain.handle("nownote:vault-confirm-recovery", (_event, input) => {
    if (!input || typeof input.operationId !== "string" || !/^[a-f0-9-]{36}$/i.test(input.operationId)) {
      throw new Error("Invalid Vault recovery operation ID");
    }
    return service.confirmRecovery({ operationId: input.operationId });
  });
}

function loadAppFile(filePath) {
  const [window] = BrowserWindow.getAllWindows();
  if (window) {
    if(selectedFrames.has(window.webContents)){
      window.webContents.send('nownote:selected-open-full',filePath===APP_HELP?'help':'all');
      return;
    }
    window.loadFile(filePath);
    window.focus();
  } else {
    createMainWindow(filePath);
  }
}

function sendAppCommand(command) {
  const [window] = BrowserWindow.getAllWindows();
  if (!window) return;
  window.webContents.executeJavaScript(
    `window.dispatchEvent(new CustomEvent("nownote:menu-command", { detail: ${JSON.stringify(command)} }))`,
  ).catch(() => {});
  window.focus();
}

function createMainWindow(startFile = APP_INDEX,workspace=launchWorkspace) {
  const iconPath = path.join(__dirname, "app", "icons", "nownote-icon.svg");
  const window = new BrowserWindow({
    title: workspace==='wiki'?'NowNote Wiki':APP_TITLE,
    width: 1280,
    height: 860,
    minWidth: 980,
    minHeight: 680,
    backgroundColor: "#0f1724",
    icon: iconPath,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.cjs"),
    },
  });
  if(workspace==='wiki')wikiWindow=window;else mainWindow = window;
  if(workspace==='note'){
    const sender=window.webContents;
    window.on('close',event=>{
      if(allowQuit||allowMemoClose){allowMemoClose=false;return;}
      memoClose.request(sender,event);
    });
    sender.on('did-start-navigation',(details,_url,inPlace,mainFrame)=>{
      if((details?.isMainFrame??mainFrame)&&!(details?.isInPlace??inPlace)){
        memoClose.reset(sender);selectedFrames.delete(sender);selectedFrameEpochs.set(sender,{});
      }
    });
    sender.once('destroyed',()=>memoClose.reset(sender));
  }
  window.on("closed", () => { if (mainWindow === window) mainWindow = null;if(wikiWindow===window)wikiWindow=null; });

  window.loadFile(workspace==='wiki'&&startFile===APP_INDEX?APP_WIKI:startFile);

  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("mailto:")) {
      shell.openExternal(url);
    }
    return { action: "deny" };
  });

  return window;
}

function createMenu() {
  return Menu.buildFromTemplate([
    {
      label: "파일",
      submenu: [
        { role: "reload", label: "다시 불러오기", accelerator: "Ctrl+R" },
        { type: "separator" },
        { role: "quit", label: "종료" },
      ],
    },
    {
      label: "편집",
      submenu: [
        { role: "undo", label: "실행 취소" },
        { role: "redo", label: "다시 실행" },
        { type: "separator" },
        {
          label: "검색",
          accelerator: "Ctrl+F",
          click: () => sendAppCommand("search"),
        },
        {
          label: "본문 찾기",
          accelerator: "Ctrl+Shift+F",
          click: () => sendAppCommand("noteFind"),
        },
        { type: "separator" },
        { role: "cut", label: "잘라내기" },
        { role: "copy", label: "복사" },
        { role: "paste", label: "붙여넣기" },
        { role: "selectAll", label: "전체 선택" },
      ],
    },
    {
      label: "보기",
      submenu: [
        { role: "zoomIn", label: "확대" },
        { role: "zoomOut", label: "축소" },
        { role: "resetZoom", label: "기본 크기" },
        { type: "separator" },
        { role: "togglefullscreen", label: "전체 화면" },
      ],
    },
    {
      label:'AI 지식 위키',
      submenu:[{label:'NowNote Wiki 열기',click:()=>activateMainWindow('wiki')}],
    },
    {
      label: "도움말",
      submenu: [
        {
          label: "NowNote 도움말",
          accelerator: "F1",
          click: () => loadAppFile(APP_HELP),
        },
        {
          label: "NowNote로 돌아가기",
          click: () => loadAppFile(APP_INDEX),
        },
      ],
    },
  ]);
}

function approveLegacyMigration(evidence){
  return dialog.showMessageBoxSync({type:'question',title:`NowNote ${app.getVersion()} 저장소 전환`,
    message:'기존 자료를 새 저장 형식으로 전환할까요?',
    detail:'원본은 별도 파일로 보존합니다. 전환 후 구버전은 같은 저장소에 쓸 수 없고, 원본으로 되돌리면 이후 변경은 자동 합쳐지지 않습니다.\n\n저장 위치: '+evidence.profileDirectory+'\n자료 크기: '+Math.ceil(evidence.byteLength/1024/1024)+' MiB',
    buttons:['전환하고 계속','취소'],defaultId:1,cancelId:1,noLink:true})===0;
}

function approveDocumentSchemaUpgrade({filename}){
  return dialog.showMessageBoxSync({type:'question',title:'NowNote 저장소 형식 이전',
    message:'이 저장소를 SQLite v2 형식으로 이전할까요?',
    detail:'메모·수정 이력과 기존 보존 원본은 유지합니다. 이전 후 구버전은 이 저장소를 열어 쓸 수 없습니다.\n\n저장 위치: '+filename,
    buttons:['이전하고 계속','기존 형식 사용'],defaultId:1,cancelId:1,noLink:true})===0;
}

if (primaryInstance) app.whenReady().then(() => {
  // Only the actual Electron single-instance owner can publish a storage marker.
  documentFile.openProductStore(desktopStorePath(),{profileDirectory:app.getPath('userData'),
    approveLegacy:approveLegacyMigration,approveUpgrade:approveDocumentSchemaUpgrade,
    onUpgradeBlocked:message=>dialog.showMessageBoxSync({type:'warning',title:'NowNote 저장소 형식 이전',message,
      detail:'기존 형식으로 엽니다.',buttons:['확인'],noLink:true})});
  registerMemoCloseHandlers();
  ipcMain.handle('nownote:open-workspace',(event,workspace,input=null)=>{
    assertTrustedStoreFrame(event);
    if(!['note','wiki'].includes(workspace))throw Error('Invalid workspace');
    if(input!==null&&workspace!=='note')throw Error('Invalid workspace navigation');
    const navigation=input===null?null:workspaceNavigation.shape(input);
    activateMainWindow(workspace);
    if(navigation){pendingNavigation.set(mainWindow.webContents,navigation);mainWindow.webContents.send('nownote:workspace-navigation');}
    return {opened:true};
  });
  ipcMain.handle('nownote:take-workspace-navigation',event=>{
    assertTrustedStoreFrame(event);
    if(event.senderFrame?.url.split('?')[0]!==pathToFileURL(APP_INDEX).href)throw Error('허용되지 않은 화면 이동 요청입니다.');
    const value=pendingNavigation.get(event.sender);pendingNavigation.delete(event.sender);
    if(!value)return null;try{return workspaceNavigation.shape(value);}catch{return null;}
  });
  ipcMain.handle("nownote:open-document-file", async (event, input) => {
    if (event.senderFrame?.parent || event.senderFrame?.url.split("?")[0] !== pathToFileURL(APP_INDEX).href) throw new Error("허용되지 않은 문서 요청입니다.");
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (isRelativeDocumentReference(input)) {
      const choice = await dialog.showOpenDialog(owner, {
        title: "상대 링크의 문서 선택: " + input,
        defaultPath: path.basename(input), properties: ["openFile"],
      });
      if (choice.canceled || !choice.filePaths[0]) return { opened: false };
      input = choice.filePaths[0];
    }
    const target = await resolveDocumentPath(input);
    const answer = await dialog.showMessageBox(owner, {
      type: "question", title: "로컬 문서 열기", message: "기본 프로그램으로 이 문서를 열까요?", detail: target,
      buttons: ["취소", "열기"], defaultId: 0, cancelId: 0,
    });
    if (answer.response !== 1) return { opened: false };
    // 확인을 기다리는 동안 경로가 바뀌었으면 다시 확인한다.
    if (await resolveDocumentPath(target) !== target) throw new Error("파일 경로가 변경되었습니다.");
    const error = await shell.openPath(target);
    if (error) throw new Error(error);
    return { opened: true };
  });
  registerDesktopStorageHandlers();
  registerVaultHandlers();
  Menu.setApplicationMenu(createMenu());
  desktopReady = true;
  createMainWindow();
  for(const workspace of activationPending)activateMainWindow(workspace);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
}).catch(error=>{if(error.code!=='NOWNOTE_MIGRATION_DECLINED')dialog.showErrorBox('NowNote 저장소 확인',error.message);app.quit();});

app.on('will-quit',()=>documentFile.closeAll());

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
