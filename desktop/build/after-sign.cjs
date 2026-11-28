const fs=require('node:fs/promises');
const path=require('node:path');
module.exports=async function afterSign(context){
  if(context.electronPlatformName!=='win32')return;
  // Copy after Electron Builder stamps the product version and integrity data.
  const source=path.join(context.appOutDir,'NowNote.exe');
  await fs.copyFile(source,path.join(context.appOutDir,'NowNoteWiki.exe'));
};
