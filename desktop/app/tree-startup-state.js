(() => {
  'use strict';
  function hydrate(result,account){
    if(result?.status!=='ready')return null;
    const {data,current}=result;
    if(current?.projection!=='journal_current_v1'||current.account!==account||current.supported!==true
      ||current.syncSupported!==true||typeof current.stamp!=='string'||!Array.isArray(data?.tree))return null;
    const drafts=new Map(Object.entries(current.notes||{}).filter(([,item])=>item?.draft?.note_type==='tree'));
    const replacements=[];
    function check(nodes){
      if(!Array.isArray(nodes))return false;
      return nodes.every(node=>{
        const draft=drafts.get(node?.id)?.draft;
        if(!draft||draft.deleted_at||draft.parent_local_id!==node.parentId||draft.level!==node.level
          ||typeof draft.content!=='string'||Object.hasOwn(node,'content'))return false;
        drafts.delete(node.id);replacements.push([node,draft.content]);
        return check(node.children);
      });
    }
    if(!check(data.tree)||drafts.size)return null;
    for(const [node,body] of replacements)node.content=body;
    return {data,current};
  }
  const api={hydrate};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(typeof window!=='undefined')window.NowDesktopTreeStartup=api;
})();
