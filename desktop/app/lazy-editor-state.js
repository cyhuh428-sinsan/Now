(() => {
  'use strict';
  function createPositionMemory(){
    const positions=new Map();
    return {
      remember(id,editors){
        if(!id)return;
        positions.set(id,Object.fromEntries(Object.entries(editors).map(([field,editor])=>[field,{
          start:editor.selectionStart,end:editor.selectionEnd,direction:editor.selectionDirection,
          top:editor.scrollTop,left:editor.scrollLeft,
        }])));
      },
      restore(id,editors){
        const saved=positions.get(id);
        if(!saved)return;
        for(const [field,editor] of Object.entries(editors)){
          const point=saved[field];
          if(!point)continue;
          if(Number.isInteger(point.start)&&Number.isInteger(point.end))
            editor.setSelectionRange(Math.min(point.start,editor.value.length),Math.min(point.end,editor.value.length),point.direction??'none');
          editor.scrollTop=point.top;editor.scrollLeft=point.left;
        }
      },
    };
  }
  function createSelection({read,save,changed=()=>{}}){
    let generation=0,active=null,baseline=null,phase='empty',changes={},flight=null,failed=false;
    const set=value=>{phase=value;changed();};
    async function flush(){
      if(failed||!active)return false;
      if(flight)return flight;
      flight=(async()=>{
        let attempted={};
        try{
          while(Object.keys(changes).length){
            const pending=attempted=changes;changes={};
            const receipt=await save({id:active.id,lease:active.lease,changes:pending});
            if(typeof receipt?.lease!=='string'||!receipt.lease)throw Error('Unconfirmed save');
            baseline={...baseline,...pending};
            active={...active,...pending,...changes,lease:receipt.lease};
            attempted={};
            changed();
          }
          return true;
        }catch{
          changes={...attempted,...changes};
          failed=true;set('failed');return false;
        }
      })();
      try{return await flight;}finally{flight=null;}
    }
    return {
      async open(id){
        if(failed)return false;
        const request=++generation;
        set('loading');
        if(active&&(flight||Object.keys(changes).length)&&!await flush())return false;
        if(request!==generation)return false;
        active=null;
        try{
          const note=await read(id);
          if(request!==generation)return false;
          if(note?.id!==id||typeof note.title!=='string'||typeof note.content!=='string'
            ||typeof note.lease!=='string'||!note.lease)throw Error('Missing editor baseline');
          active=baseline=note;set(note.readOnly?'readonly':'ready');return true;
        }catch{
          if(request===generation)set('unavailable');
          return false;
        }
      },
      input(field,value){
        if(phase!=='ready'||!active||active.readOnly||!['title','content'].includes(field)||typeof value!=='string')return false;
        if(active[field]===value)return true;
        active={...active,[field]:value};changes={...changes,[field]:value};changed();return true;
      },
      rebind(note,beforePaint=()=>{}){
        if(!active||flight||failed)return false;
        const edited=Object.keys(changes).length>0;
        const valid=note?.id===active.id&&typeof note.lease==='string'&&typeof note.title==='string'&&typeof note.content==='string';
        const replaced=valid&&(note.title!==baseline.title||note.content!==baseline.content);
        if(!valid||edited&&(replaced||note.readOnly)){
          failed=true;set('failed');return false;
        }
        baseline=note;active={...note,...changes};
        if(replaced)beforePaint();
        set(note.readOnly?'readonly':'ready');return true;
      },
      flush,
      view:()=>active&&{...active},
      state:()=>phase,
      pending:()=>Boolean(flight||Object.keys(changes).length),
    };
  }
  const api={createSelection,createPositionMemory};
  if(typeof module!=='undefined'&&module.exports)module.exports=api;
  if(typeof window!=='undefined')window.NowLazyEditorState=api;
})();
