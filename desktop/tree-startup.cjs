const parts=require('./app/document-parts.js');

function readStartupMetadata(store,key){
  const visited=new Map(),treeNodes=[];
  function walk(descriptor,location){
    if(!descriptor||Object.keys(descriptor).length!==1)throw Error('Invalid startup descriptor');
    if(Object.hasOwn(descriptor,'value'))return;
    const ref=JSON.stringify(location);
    if(descriptor.ref!==ref||visited.has(ref))throw Error('Invalid startup reference');
    const node=location[0]==='tree'&&location.length>1&&location.length%2===0
      &&location.slice(1).every((item,i)=>i%2===0?/^\d+$/.test(item):item==='children');
    const row=node?store.treeMetadata(key,ref):store.read(key,ref)?.value;
    if(!row||!Array.isArray(row.entries)||!['array','object'].includes(row.type))throw Error('Missing startup part');
    if(node){
      const fields=new Map(row.entries);
      if(typeof fields.get('id')?.value!=='string'||!fields.has('children')||fields.get('groupSharedReadOnly')?.value
        ||fields.get('remoteOwnerId')?.value||['protection_record','protectionScope'].some(field=>fields.has(field)&&fields.get(field)?.value!==null))
        throw Error('Unsupported cached tree note');
    }
    visited.set(ref,row);
    for(const [field,child] of row.entries)walk(child,[...location,field]);
  }
  const root=store.read(key,'$root')?.value;
  if(root?.ref!=='[]')throw Error('No packed startup data');
  visited.set('$root',root);walk(root,[]);
  if(visited.size!==store.partCount(key))throw Error('Unexpected cached data outside the tree');
  const data=parts.decode(visited);
  if(!Array.isArray(data.tree)||!data.tree.length)throw Error('No cached tree');
  function verify(nodes,parentId,level){
    if(!Array.isArray(nodes)||level>4)throw Error('Unsupported cached hierarchy');
    for(const node of nodes){
      if(node.parentId!==parentId||node.level!==level||Object.hasOwn(node,'content'))throw Error('Invalid cached tree node');
      treeNodes.push(node);verify(node.children,node.id,level+1);
    }
  }
  verify(data.tree,null,1);
  return {data,treeNodes};
}

function validateStartupTree(treeNodes,current){
  if(!current?.supported||!current.syncSupported)return false;
  const drafts=new Map(Object.entries(current.notes).filter(([,item])=>item.draft?.note_type==='tree'));
  return treeNodes.every(node=>{
    const item=drafts.get(node.id);
    drafts.delete(node.id);
    return item&&!item.conflicted&&!item.draft.deleted_at&&node.parentId===item.draft.parent_local_id
      &&node.level===item.draft.level&&typeof item.draft.content==='string';
  })&&!drafts.size;
}

module.exports={readStartupMetadata,validateStartupTree};
