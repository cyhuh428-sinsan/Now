const {supportedNote,clean,applyCurrent}=require('./app/journal-receive-rules.js');

const timestamp=/^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?Z?$/;
const scopeError=()=>Error('선택 수신 계정 또는 응답 범위가 일치하지 않습니다.');

function utc(value){
  const parts=typeof value==='string'?value.match(timestamp):null;
  if(!parts)throw scopeError();
  const date=new Date(parts[1]+'Z');
  if(!Number.isFinite(+date)||date.toISOString().slice(0,19)!==parts[1])throw scopeError();
  return `${parts[1]}.${(parts[2]||'').padEnd(6,'0')}Z`;
}

function pullCandidates(payload,{owner,since}){
  const after=utc(since),observedAt=utc(payload?.server_time);
  if(typeof owner!=='string'||!owner||observedAt<after||!Array.isArray(payload?.pushed_notes)||payload.pushed_notes.length
    ||!Array.isArray(payload.pulled_notes)||payload.pulled_notes.length>100)throw scopeError();
  const ids=new Set();
  for(const row of payload.pulled_notes){
    if(row?.owner_id!==owner||!supportedNote(row.local_id)||row.note_type!=='tree'||row.deleted_at!=null
      ||ids.has(row.local_id)||utc(row.updated_at)<=after||utc(row.updated_at)>observedAt)throw scopeError();
    ids.add(row.local_id);
  }
  // server_time is sampled after the server query; it is an observation, not a committed cursor.
  return {ids:[...ids],observedAt};
}

module.exports={pullCandidates,clean,applyCurrent,utc};
