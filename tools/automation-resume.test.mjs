import test from 'node:test';
import assert from 'node:assert/strict';
import { resumeAutomations } from './automation-resume.mjs';
const janitor = {id:'e1dd0476-2cf8-4e40-9013-ae8aa3a939ac',name:'工作空间清理巡检',enabled:false};
const other = {id:'other',name:'日报任务',enabled:false};
const fixture = (readMaintenance, apply=true) => {
  const edits=[];
  const result=resumeAutomations(args=>args[1]==='list'?{automations:[janitor,other]}:(edits.push(args[2]),{}),{apply,readMaintenance});
  return {result,edits};
};
test('maintenance pause preserves disabled janitor and normal other resumes',()=>{
  const r=fixture(()=>({version:1,paused:[janitor.id]}));
  assert.deepEqual(r.edits,['other']);
  assert.deepEqual(r.result.maintenance,[janitor.name]);
});
test('not under maintenance keeps normal resume behavior',()=>assert.deepEqual(fixture(()=>({version:1,paused:[]})).edits,[janitor.id,'other']));
test('pause arriving after scan is re-read before resume',()=>{
  let n=0; const r=fixture(()=>({version:1,paused:++n===1?[]:[janitor.id]}));
  assert.deepEqual(r.edits,['other']);
});
test('unreadable or unknown marker protects janitor only, including precheck',()=>{
  for(const read of [()=>{throw Error('EACCES')},()=>({version:99,paused:[]}),()=>({version:1,paused:'bad'})]){
    assert.deepEqual(fixture(read).edits,['other']);
    assert.deepEqual(fixture(read,false).result.off,[other.name]);
  }
});
