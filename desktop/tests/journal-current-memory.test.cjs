const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {test}=require('node:test');
const vm=require('node:vm');
const desktopParts=require('../app/document-parts.js');
const browserParts=require('../../web/vendor/document-parts.js');
const source=fs.readFileSync(path.join(__dirname,'../app/document-parts.js'),'utf8');
const account=JSON.stringify(['','qa']);

function fixture(count){
  const notes=Object.fromEntries(Array.from({length:count},(_,index)=>{
    const id='note-'+index;
    const raw={local_id:id,owner_id:'qa',note_type:'tree',title:id,content:'original'};
    return [id,{raw,draft:{...raw,content:'edited '+id},base:{crypto_epoch:0,head_revision_id:null},revisions:[
      {snapshot:{note:{content:'past body'}}}],outbox:[],receipts:[],localOnly:true,dirty:false,conflict:null}];
  }));
  return {schema_version:1,contexts:{[account]:{notes}}};
}

function drive(parts,physical){
  const steps=parts.currentSteps(account),ids=[];
  let next=steps.next();
  while(!next.done){ids.push(next.value);next=steps.next(physical.get(next.value));}
  return {ids,result:JSON.stringify(next.value)};
}

test('desktop bounds validated fragments to one note without rereading shared parts',()=>{
  let maxCache=0;
  class TrackingMap extends Map {
    set(key,value){
      super.set(key,value);
      if(value?.part&&value?.fields)maxCache=Math.max(this.size,maxCache);
      return this;
    }
  }
  const context=vm.createContext({Map:TrackingMap});
  vm.runInContext(source,context);
  const physical=desktopParts.encode(fixture(120));
  const actual=drive(context.NowDocumentParts,physical);
  assert.deepEqual(actual,drive(desktopParts,physical));
  const partIds=actual.ids.filter(id=>id!=='$root');
  assert.equal(new Set(partIds).size,partIds.length);
  assert.ok(maxCache<=10,'validated fragments accumulated: '+maxCache);
});

test('a corrupted later note fails closed after earlier fragments have been released',()=>{
  const root=fixture(3);
  root.contexts[account].notes['note-2'].draft.owner_id='wrong account';
  assert.deepEqual(drive(desktopParts,desktopParts.encode(root)),
    drive(browserParts,browserParts.encode(root)));
  assert.equal(JSON.parse(drive(desktopParts,desktopParts.encode(root)).result).supported,false);
});
