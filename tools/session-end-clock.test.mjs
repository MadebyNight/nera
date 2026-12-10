import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {advanceClock,readSessionClock,clockReviewReason,END_GRACE_MS} from './session-end-clock.mjs';
import {scanSessions,releaseSessions} from './workspace-janitor.mjs';
const entry=fileURLToPath(new URL('./session-end-clock.mjs',import.meta.url));
const terminal={handle:'term_clock-test',ptyId:'pty',incarnationId:'inc',worktreeId:'w',tabId:'tab',leafId:'leaf',executionHostId:'local'};
const fixture={ok:true,_meta:{runtimeId:'runtime'},result:{terminal}};
async function run(t,mode,{eof=true}={}){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'clock-bounded-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const identity={runtimeId:'runtime',sourceIncarnation:'runtime',handle:terminal.handle,executionHostId:'local',ptyId:'pty',incarnationId:'inc',worktreeId:'w',paneKey:'tab:leaf'};
 const old=Date.now()-END_GRACE_MS-1000,ev=name=>({hook_event_name:name,session_id:'root',generation_id:'old'});
 const clock=advanceClock(advanceClock(null,identity,ev('UserPromptSubmit'),'root',old-1000),identity,ev('Stop'),'root',old);
 const file=path.join(dir,createHash('sha256').update(terminal.handle).digest('hex')+'.json');fs.writeFileSync(file,JSON.stringify(clock));
 assert.equal(clockReviewReason(clock,terminal,'runtime',Date.now()),null);
 if(mode==='corrupt')fs.writeFileSync(file,'{');
 if(mode==='lock-contended')fs.mkdirSync(file+'.lock');
 // Redirect only clock storage, not the identity boundary, and simulate stalled filesystem/CLI transport.
 const preload=`import fs from 'node:fs';import fsp from 'node:fs/promises';import cp from 'node:child_process';import{syncBuiltinESMExports}from'node:module';
 const rewrite=p=>typeof p==='string'&&p.includes('.cache')&&p.includes('session-end-clock')?p.replace(/^.*[\\\\/]\\.cache[\\\\/]session-end-clock/,${JSON.stringify(dir)}):p;
 for(const k of ['mkdirSync','existsSync','readFileSync','writeFileSync','renameSync','rmdirSync','unlinkSync']){const r=fs[k];fs[k]=(...a)=>{a[0]=rewrite(a[0]);if(k==='renameSync')a[1]=rewrite(a[1]);if(${JSON.stringify(mode)}==='sync-stall'&&k==='mkdirSync')Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,4500);return r(...a)}};
 for(const k of ['mkdir','readFile','writeFile','rename','rmdir','unlink','access']){const r=fsp[k];fsp[k]=(...a)=>{a[0]=rewrite(a[0]);if(k==='rename')a[1]=rewrite(a[1]);if((${JSON.stringify(mode)}==='async-stall'&&k==='writeFile')||(${JSON.stringify(mode)}==='read-stall'&&k==='readFile')||(${JSON.stringify(mode)}==='first-mkdir-stall'&&k==='mkdir'))return new Promise(()=>{});return r(...a)}};
 cp.execFile=(exe,args,opt,cb)=>{if(${JSON.stringify(mode)}!=='cli-stall')setImmediate(()=>cb(null,JSON.stringify(${JSON.stringify(mode==='runtime-change'?{...fixture,_meta:{runtimeId:'changed'}}:fixture)})));return {kill(){}}};syncBuiltinESMExports();`;
 const start=Date.now(),child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),entry],{env:{...process.env,ORCA_TERMINAL_HANDLE:terminal.handle,ORCA_PANE_KEY:'tab:leaf',ORCA_WORKTREE_ID:'w',ORCA_RUNTIME_SOURCE_INCARNATION:'runtime'},stdio:['pipe','pipe','pipe'],windowsHide:true});
 child.stdin.on('error',()=>{});child.stdout.resume();let stderr='';child.stderr.on('data',b=>stderr+=b);
 child.stdin.write(JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:'root',generation_id:'g'}));if(eof)child.stdin.end();
 const timer=setTimeout(()=>child.kill(),6500),result=await new Promise(resolve=>child.once('close',(code,signal)=>resolve({code,signal})));clearTimeout(timer);child.stdin.destroy();
 const observed=readSessionClock(terminal.handle,dir);
 const reason=observed.reason||clockReviewReason(observed.clock,terminal,'runtime',Date.now());
 return {...result,ms:Date.now()-start,stderr,files:fs.readdirSync(dir),dir,reason,observed};
}
for(const mode of ['normal','sync-stall','async-stall','read-stall','cli-stall','lock-contended','corrupt','runtime-change'])test('clock executable bounded '+mode,async t=>{
 const r=await run(t,mode);assert.equal(r.code,0,r.stderr);assert.equal(r.signal,null);assert.ok(r.ms<4200,`${mode} took ${r.ms}ms`);
 assert.notEqual(r.reason,null,'an old eligible ended clock must never survive an unknown hook result');
 if(mode==='normal')assert.ok(r.files.some(n=>n.endsWith('.json')));
 if(mode==='async-stall')assert.ok(r.files.some(n=>n.endsWith('.lock')||n.endsWith('.invalid')),'failed work must remain ineligible');
 if(mode==='runtime-change'){const file=r.files.find(n=>n.endsWith('.json'));if(file)assert.equal(JSON.parse(fs.readFileSync(path.join(r.dir,file))).phase,'cancelled');}
});
test('clock executable does not require stdin EOF with real identity fields',async t=>{const r=await run(t,'normal',{eof:false});assert.equal(r.code,0,r.stderr);assert.ok(r.ms<4200);});

test('first persistent I/O failure cannot authorize live release from a surviving old ended clock',async t=>{
 const r=await run(t,'first-mkdir-stall');assert.equal(r.code,0,r.stderr);assert.ok(r.ms<4200);
 // Clock-level gap is preserved in clock-isolated-results.json; safety is enforced at the final release boundary.
 const w={dispatchId:'d',runId:'r',agentTerminalHandle:terminal.handle,dispatchStatus:'completed',terminalState:'reclaimable',
  resource:{id:'resource',endpointId:'endpoint',worktreeId:'w',endpointIncarnation:'pty:inc',ownershipState:'owned',ownerDispatchId:'d',originDispatchId:'d',terminalHandle:terminal.handle,releaseState:'not_requested'},
  projection:{evidence:{durable:true},host:{id:'local'},outcome:'succeeded',liveness:{verdict:'live'},stage:{activity:'idle'},attention:{requiresAction:false,categories:[]}}};
 const agents=new Map([['w',[{paneKey:'tab:leaf',state:'idle',agentWait:null}]]]),readClock=()=>readSessionClock(terminal.handle,r.dir);
 const out=scanSessions([terminal],agents,[w],Date.now(),{runtimeId:'runtime',readClock});
 assert.equal(out.safe.length,0);assert.match(out.review[0].reason,/当前原生/);
 let releases=0;
 const call=args=>{
  const key=args.slice(0,2).join(':');
  if(key==='orchestration:worker-release'){releases++;return {dispatchId:'d',state:'released'};}
  return {'terminal:list':{_meta:{runtimeId:'runtime'},terminals:[terminal],totalCount:1},'worktree:ps':{worktrees:[{worktreeId:'w',agents:agents.get('w')}],totalCount:1},'orchestration:worker-list':{workers:[w],scope:{source:'all'},page:{total:1,hasMore:false}}}[key];
 };
 const old=r.observed.clock;
 const staleCandidate={handle:terminal.handle,dispatchId:'d',identity:'pty:inc',resourceId:'resource',endpointId:'endpoint',runtimeId:'runtime',sessionId:old?.sessionId,generationId:old?.generationId,clockRevision:old?.revision,endedObservedAt:old?.endedObservedAt};
 assert.equal(releaseSessions([staleCandidate],call,Date.now(),readClock)[0].status,'protected');assert.equal(releases,0);
});
