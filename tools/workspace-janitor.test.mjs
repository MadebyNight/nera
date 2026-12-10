import test from 'node:test';
import assert from 'node:assert/strict';
import * as janitor from './workspace-janitor.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { advanceClock, recordHook, readSessionClock, hookIdentity, CLOCK_DIRECTORY, END_GRACE_MS } from './session-end-clock.mjs';
test('ordinary lifecycle sources classify exact checks and reused automation without automatic close', () => {
 const t={handle:'term-check',ptyId:'pty',incarnationId:'inc',worktreeId:'w',executionHostId:'local'};
 const check={kind:'startup-check',terminal:'term-check',identity:{runtimeId:'runtime',handle:'term-check',ptyId:'pty',incarnationId:'inc',worktreeId:'w',executionHostId:'local'},result:{checkTerminal:'term-check',exitCode:0}};
 const out=janitor.scanOrdinarySessions([t],[],{runtimeId:'runtime',checks:[check],automations:[],runs:[]});
 assert.equal(out.safe.length,0);assert.equal(out.review[0].source,'startup-check');assert.match(out.review[0].reason,/CAS|原子/);
 const automation={id:'auto',reuseSession:true};const runs=[{id:'r1',automationId:'auto',terminalPtyId:'pty',status:'completed'}];
 const reused=janitor.scanOrdinarySessions([t],[],{runtimeId:'runtime',checks:[],automations:[automation],runs});
 assert.equal(reused.safe.length,0);assert.equal(reused.review[0].source,'automation');assert.equal(reused.review[0].disposition,'review');assert.equal(reused.review[0].reuseConfigured,true);
 for(const change of [{runtimeId:'changed'},{checks:[{...check,identity:{...check.identity,incarnationId:'old'}}]}]){
  const unknown=janitor.scanOrdinarySessions([t],[],{runtimeId:'runtime',checks:[check],automations:[],runs:[],...change});
  assert.equal(unknown.safe.length,0);assert.equal(unknown.review[0].disposition,'unknown');
 }
 assert.equal(janitor.scanOrdinarySessions([t],[{terminal:'term-check'}],{checks:[check],runs:[],automations:[]}).review.length,0);
});
const now = Date.parse('2026-11-04T05:00:00Z');
const terminal = {handle:'term-test',ptyId:'workspace@@pty',incarnationId:'inc',worktreeId:'w',tabId:'tab',leafId:'leaf',executionHostId:'local',connected:true,lastOutputAt:now-3600000};
const agents = new Map([['w',[{paneKey:'tab:leaf',state:'done',hasLivePty:true}]]]);
const worker = {dispatchId:'d',runId:'r',agentTerminalHandle:'term-test',dispatchStatus:'completed',terminalState:'reclaimable',resource:{id:'resource',endpointId:'endpoint',worktreeId:'w',endpointIncarnation:'workspace@@pty:inc',ownershipState:'owned',ownerDispatchId:'d',originDispatchId:'d',terminalHandle:'term-test',releaseState:'not_requested'},projection:{evidence:{durable:true,liveStatus:'fresh'},host:{id:'local'},outcome:'succeeded',liveness:{verdict:'exited'},stage:{activity:'idle'}}};
const clockIdentity = { runtimeId:'runtime',sourceIncarnation:'runtime',handle:terminal.handle,
  executionHostId:'local',ptyId:terminal.ptyId,incarnationId:terminal.incarnationId,worktreeId:'w',paneKey:'tab:leaf' };
const event = (hook_event_name, generation_id='g1', extra={}) => ({session_id:'root',generation_id,hook_event_name,...extra});
const endedClock = advanceClock(advanceClock(null,clockIdentity,event('UserPromptSubmit'),'root',now-END_GRACE_MS-1000),clockIdentity,event('Stop'),'root',now-END_GRACE_MS);
const fixtureReader = () => ({clock:endedClock});
const scan = (rows=[worker], ts=[terminal], ps=agents) => janitor.scanSessions(ts,ps,rows,now,{runtimeId:'runtime',readClock:fixtureReader});
const release = (candidates,call,nowMs=now,readClock=fixtureReader) => janitor.releaseSessions(candidates,call,nowMs,readClock);
test('clock executable exits without waiting forever for stdin EOF', async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./session-end-clock.mjs', import.meta.url))], {
    env: { ...process.env, ORCA_TERMINAL_HANDLE: '' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  child.stdin.on('error', () => {});
  child.stdin.write('{}');
  const started = Date.now();
  const result = await new Promise(resolve => {
    const timeout = setTimeout(() => child.kill(), 2500);
    child.once('close', (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
  });
  child.stdin.destroy();
  assert.equal(result.code, 0, `hook exceeded its input budget: ${JSON.stringify(result)}`);
  assert.equal(result.signal, null);
  assert.ok(Date.now() - started < 2400);
});

test('trusted settled reclaimable owned terminal has a guarded release path',()=>assert.equal(scan().safe[0].dispatchId,'d'));
test('active or unsettled orphan/disconnected remains protected',()=>{
  for(const change of [{orphaned:true},{connected:false}])for(const rows of [[],[{terminal:'term-test',state:'ready',outcome:'in_progress'}],[{...worker,dispatchStatus:'dispatched'}]])assert.equal(scan(rows,[{...terminal,...change}]).safe.length,0);
});
test('historical settlement cannot override current active incarnation or duplicate ownership',()=>{
  assert.equal(scan([worker,{...worker,dispatchId:'active',dispatchStatus:'dispatched'}]).safe.length,0);
  assert.equal(scan([{...worker,resource:{...worker.resource,endpointIncarnation:'old'}},{...worker,dispatchStatus:'dispatched'}]).safe.length,0);
  assert.equal(scan([{...worker,resource:{...worker.resource,endpointIncarnation:'old'}}]).safe.length,0);
  assert.equal(scan([{...worker,resource:{...worker.resource,endpointIncarnation:'old'}},worker]).safe.length,1);
});
test('unknown state, personal, retained, released and replaced identity protect',()=>{
  for(const w of [{...worker,terminalState:'retained'},{...worker,projection:{}},{...worker,resource:{...worker.resource,ownerDispatchId:'other'}},{...worker,resource:null},{...worker,resource:{...worker.resource,releaseState:'unknown'}}])assert.equal(scan([w]).safe.length,0);
  for(const t of [{...terminal,incarnationId:null},{...terminal,executionHostId:'remote'}])assert.equal(scan([worker],[t]).safe.length,0);
  assert.equal(scan([], [terminal]).safe.length,0);
  assert.equal(scan([{...worker,projection:{...worker.projection,liveness:{verdict:'live'}}}],[terminal],new Map()).safe.length,0);
  assert.equal(scan([worker],[terminal],new Map([['w',[{paneKey:'tab:leaf',state:'working'}]]])).safe.length,0);
});
const inventoryCall = overrides => args => {
  const key=args[0]+':'+args[1];
  if(overrides[key])return {_meta:{runtimeId:'runtime'},...overrides[key](args)};
  return {'terminal:list':{_meta:{runtimeId:'runtime'},terminals:[terminal],totalCount:1,truncated:false},'worktree:ps':{worktrees:[{worktreeId:'w',agents:[{paneKey:'tab:leaf',state:'done'}]}],totalCount:1,truncated:false},'orchestration:worker-list':{workers:[worker],scope:{source:'all'},page:{total:1,hasMore:false}}}[key];
};
test('sessions-only integrates ordinary source classification but never releases it or claims incomplete sources complete',()=>{
 const t={...terminal,handle:'term-ordinary'};
 const base=inventoryCall({'terminal:list':()=>({terminals:[t],totalCount:1}),
  'orchestration:worker-list':()=>({workers:[],scope:{source:'all'},page:{total:0,hasMore:false}})});
 for(const incomplete of [false,true]){
  const effects=[];const call=args=>{
   effects.push(args);
   if(args[0]==='automations'&&args[1]==='list')return {automations:[{id:'a',reuseSession:true}],totalCount:1};
   if(args[0]==='automations'&&args[1]==='runs')return {runs:[{id:'r',automationId:'a',terminalPtyId:t.ptyId,status:'completed'}],...(incomplete?{truncated:true}:{})};
   return base(args);
  };
  const out=janitor.runJanitor({sessionsOnly:true,apply:true,call,nowMs:now,readClock:fixtureReader});
  assert.equal(out.safeCount,0);assert.equal(out.releases.length,0);assert.equal(out.coverage.ordinarySources.complete,!incomplete);
  assert.equal(out.plan.sessions.review[0].source,incomplete?'unknown':'automation');
  assert.ok(effects.every(a=>!['close','remove','worker-release'].includes(a[1])));
 }
});
test('full worker paging follows every page and preserves cross Run rows',()=>{
  const calls=[];const r=janitor.collectInventory(inventoryCall({'orchestration:worker-list':args=>{calls.push(args);return args.includes('--cursor')?{workers:[worker],scope:{source:'all'},page:{total:2,hasMore:false}}:{workers:[{...worker,dispatchId:'other',runId:'other'}],scope:{source:'all'},page:{total:2,hasMore:true,nextCursor:'next'}};}}));
  assert.equal(r.workers.length,2);assert.ok(calls.every(a=>a.includes('--full')));
});
test('incomplete inventory, failed API, missing cursor or cursor loops never permit fallback deletion',()=>{
  const cases=[{'terminal:list':()=>({terminals:[],truncated:true})},{'worktree:ps':()=>({worktrees:[],totalCount:1})},{'orchestration:worker-list':()=>({workers:[],scope:{source:'all'},page:{hasMore:true}})},{'orchestration:worker-list':()=>({workers:[],scope:{source:'all'},page:{total:1,hasMore:false}})},{'orchestration:worker-list':()=>{throw Error('API failed')}}];
  for(const c of cases)assert.throws(()=>janitor.collectInventory(inventoryCall(c)));
});

test('guarded release rechecks inventory and never falls back to terminal close',()=>{
  const candidate=scan().safe[0], effects=[];let released=false;
  const call=args=>{if(args[1]==='worker-release'){effects.push(args);released=true;return {dispatchId:'d',state:'released'};}
    return inventoryCall(released?{'terminal:list':()=>({terminals:[],totalCount:0}),
      'orchestration:worker-list':()=>({workers:[{...worker,terminalState:'released',resource:{...worker.resource,releaseState:'released'}}],scope:{source:'all'},page:{total:1,hasMore:false}})}:{})(args);};
  const r=release([candidate],call,now);
  assert.equal(r[0].status,'released');assert.deepEqual(effects,[['orchestration','worker-release','--dispatch','d','--full']]);
});
test('scan-to-release races: active, disappeared, replaced, reused and API failures skip release',()=>{
  const candidate=scan().safe[0];
  const variants=[
    {'terminal:list':()=>({terminals:[],totalCount:0})},
    {'terminal:list':()=>({terminals:[{...terminal,incarnationId:'new'}],totalCount:1})},
    {'orchestration:worker-list':()=>({workers:[{...worker,dispatchStatus:'dispatched'}],scope:{source:'all'},page:{total:1,hasMore:false}})},
    {'orchestration:worker-list':()=>({workers:[{...worker,resource:{...worker.resource,ownerDispatchId:'reuse'}}],scope:{source:'all'},page:{total:1,hasMore:false}})},
    {'terminal:list':()=>{throw Error('API unavailable')}},
  ];
  for(const v of variants){let effects=0;const call=args=>{if(args[1]==='worker-release'){effects++;return {};}return inventoryCall(v)(args);};const r=release([candidate],call,now);assert.equal(effects,0);assert.equal(r[0].status,'protected');}
});
test('guard retained, unknown, pending or failed response is not reported closed and never retried via raw close',()=>{
  for(const answer of [{terminalState:'retained'},{terminalState:'release_unknown'},{terminalState:'release_pending'},{}]){
    const effects=[]; const call=args=>{if(args[1]==='worker-release'){effects.push(args);return answer;}return inventoryCall({})(args);};
    assert.notEqual(release([scan().safe[0]],call,now)[0].status,'released');assert.equal(effects.length,1);
  }
});

test('bound caller enumerates all Runs including nested workers and every page',()=>{
  const calls=[];
  const call=inventoryCall({'orchestration:run-list':args=>args.includes('--cursor')?{runs:[{id:'nested'}],nextCursor:null}:{runs:[{id:'parent'}],nextCursor:'run-next'},'orchestration:worker-list':args=>{
    calls.push(args);const i=args.indexOf('--run');if(i<0)return {workers:[],scope:{source:'bound',run:'parent'},page:{total:0,hasMore:false}};
    const id=args[i+1];return {workers:[{...worker,dispatchId:id,runId:id}],scope:{source:'flag',run:id},page:{total:1,hasMore:false}};
  }});
  const r=janitor.collectInventory(call);assert.equal(r.workers.length,2);assert.equal(r.coverage.workerScope,'all-explicit-runs');assert.ok(calls.some(a=>a.includes('nested')));
});
test('cursor loop, scope drift, duplicate IDs and truncated worker pages fail closed',()=>{
  const cases=[
    ()=>({workers:[worker],scope:{source:'all'},page:{hasMore:true,nextCursor:'same'}}),
    ()=>({workers:[],scope:{source:'all'},truncated:true,page:{hasMore:false}}),
    ()=>({workers:[worker,worker],scope:{source:'all'},page:{total:2,hasMore:false}}),
    ()=>({workers:[],scope:{source:'unknown'},page:{hasMore:false}}),
  ];for(const response of cases)assert.throws(()=>janitor.collectInventory(inventoryCall({'orchestration:worker-list':response})),/cursor|Incomplete|identity|scope/);
});
test('different-incarnation unsettled records protect against stale/current handle confusion',()=>{
  const oldActive={...worker,dispatchId:'old',dispatchStatus:'dispatched',resource:{...worker.resource,endpointIncarnation:'old'}};
  assert.equal(scan([worker,oldActive]).safe.length,0);
});
test('worktree is protected by an orphaned or disconnected terminal even if session candidate was safe',()=>{
  const tree={id:'w',path:process.cwd(),git:{},lastActivityAt:1};
  for(const change of [{orphaned:true},{connected:false}]){
    const r=janitor.scanWorktrees([tree],[{...terminal,...change}],[]);
    assert.equal(r.safe.length,0);assert.match(r.review[0].reason,/活跃终端/);
  }
});
test('missing inventory terminal entry does not erase active worker protection for a worktree',()=>{
  const r=janitor.scanWorktrees([{id:'w',path:process.cwd(),git:{},lastActivityAt:1}],[],[{...worker,dispatchStatus:'dispatched',terminalState:'active'}]);
  assert.equal(r.safe.length,0);assert.match(r.review[0].reason,/Worker/);
});

test('missing metadata, partial/warnings and local host omission are not complete inventory',()=>{
  const variants=[
    {'orchestration:worker-list':()=>({workers:[worker],scope:{source:'all'}})},
    {'orchestration:worker-list':()=>({workers:[worker],scope:{source:'all'},partial:true,page:{total:1,hasMore:false}})},
    {'orchestration:worker-list':()=>({workers:[worker],scope:{source:'all'},warnings:['Remote status unavailable'],page:{total:1,hasMore:false}})},
    {'terminal:list':()=>({terminals:[terminal],partial:true,totalCount:1})},
    {'terminal:list':()=>({terminals:[terminal],warnings:['inventory unavailable'],totalCount:1})},
    {'terminal:list':()=>({terminals:[terminal],hostScope:{hostIds:[],omittedHostIds:['local']},totalCount:1})},
  ];for(const v of variants)assert.throws(()=>janitor.collectInventory(inventoryCall(v)));
});

test('native paging warning is informational only when a real continuation is followed',()=>{
  let n=0;const r=janitor.collectInventory(inventoryCall({'orchestration:worker-list':()=>++n===1?
    {workers:[worker],scope:{source:'all'},warnings:['Showing 1 of 2 Dispatches, newest first; more are on later pages. Follow page.nextCursor with --cursor.'],page:{total:2,hasMore:true,nextCursor:'next'}}:
    {workers:[{...worker,dispatchId:'last'}],scope:{source:'all'},page:{total:2,hasMore:false}}}));
  assert.equal(r.workers.length,2);
});
test('remote host omissions are explicit, never confused with local coverage',()=>{
  const r=janitor.collectInventory(inventoryCall({'terminal:list':()=>({terminals:[terminal],totalCount:1,hostScope:{hostIds:['local'],omittedHostIds:['remote']}})}));
  assert.equal(r.coverage.localComplete,true);assert.deepEqual(r.coverage.omittedHosts,['remote']);
});
test('unknown/stale liveness, missing durable settlement and incomplete ownership are protected',()=>{
  for(const projection of [{...worker.projection,liveness:{verdict:'unverifiable'}},{...worker.projection,evidence:{durable:false}},{...worker.projection,liveness:{verdict:'live'},evidence:{durable:true,liveStatus:'stale'}}])assert.equal(scan([{...worker,projection}]).safe.length,0);
  for(const change of [{id:null},{endpointId:null},{worktreeId:'other'},{retainedReason:'user_kept'}])assert.equal(scan([{...worker,resource:{...worker.resource,...change}}]).safe.length,0);
});
test('native certified exit permits reclaimable path without UI pane, but never with working pane',()=>{
  const exited={...worker,projection:{...worker.projection,liveness:{verdict:'exited'},stage:{activity:'unknown'}}};
  assert.equal(scan([exited],[terminal],new Map()).safe.length,1);
  assert.equal(scan([exited],[terminal],new Map([['w',[{paneKey:'tab:leaf',state:'working'}]]])).safe.length,0);
});

test('resource/endpoint replacement after scan is protected before the guarded release call',()=>{
  const candidate=scan().safe[0];let effects=0;
  const call=args=>{if(args[1]==='worker-release'){effects++;return {state:'released'};}return inventoryCall({'orchestration:worker-list':()=>({workers:[{...worker,resource:{...worker.resource,id:'replaced'}}],scope:{source:'all'},page:{total:1,hasMore:false}})})(args);};
  assert.equal(release([candidate],call,now)[0].status,'protected');assert.equal(effects,0);
});

test('release receipt alone cannot prove removal while exact identity is still inventoried',()=>{
  const call=args=>args[1]==='worker-release'?{dispatchId:'d',state:'released'}:inventoryCall({})(args);
  assert.equal(release([scan().safe[0]],call,now)[0].status,'not_released');
});
test('release receipt for a different Dispatch is never accepted as our release',()=>{
  const call=args=>args[1]==='worker-release'?{dispatchId:'wrong',state:'released'}:inventoryCall({})(args);
  assert.equal(release([scan().safe[0]],call,now)[0].status,'not_released');
});

// Three directed core behaviors use hook receipt times supplied by a fake clock; no real waiting/probe.
function clockHarness(t) {
  const directory=path.join(CLOCK_DIRECTORY,'test-'+randomUUID());
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const env={ORCA_TERMINAL_HANDLE:terminal.handle,ORCA_RUNTIME_SOURCE_INCARNATION:'runtime',ORCA_WORKTREE_ID:'w',ORCA_PANE_KEY:'tab:leaf'};
  const query=()=>({ok:true,_meta:{runtimeId:'runtime'},result:{terminal}});
  const readClock=()=>readSessionClock(terminal.handle,directory);
  const put=(payload,time)=>assert.equal(recordHook(payload,{env,directory,query,nowMs:time}),true);
  const check=(time,rows=[worker],ts=[terminal],ps=agents)=>janitor.scanSessions(ts,ps,rows,time,{runtimeId:'runtime',readClock});
  return {directory,env,query,readClock,put,check};
}
const liveWorker={...worker,projection:{...worker.projection,liveness:{verdict:'live'},stage:{activity:'idle'},attention:{requiresAction:false,categories:[]}}};
const liveAgents=new Map([['w',[{paneKey:'tab:leaf',state:'done',agentWait:null}]]]);

test('clock core 1: first paired end, duplicate Stop and 29:59/30:00 boundary including settled live TUI',t=>{
  const h=clockHarness(t), end=now+1000;
  h.put(event('UserPromptSubmit','g1',{prompt:'must-not-persist',transcript_path:'must-not-persist'}),now);
  h.put(event('PreToolUse','g1',{tool_name:'Read',tool_input:{file_path:'must-not-persist'}}),now+100);
  h.put(event('Stop'),end);
  const first=h.readClock().clock;
  h.put(event('Stop'),end+10*60000);
  assert.deepEqual(h.readClock().clock,first);
  assert.equal(h.check(end+END_GRACE_MS-1000).safe.length,0);
  assert.equal(h.check(end+END_GRACE_MS).safe.length,1);
  const live=h.check(end+END_GRACE_MS,[liveWorker],[terminal],liveAgents);
  assert.equal(live.safe.length,0);assert.match(live.review[0].reason,/当前原生/);
  assert.equal(h.check(end+END_GRACE_MS,[worker],[{...terminal,lastOutputAt:end+END_GRACE_MS+1}]).safe.length,1);
  assert.ok(!JSON.stringify(first).includes('must-not-persist'));
  assert.equal(first.sessionId,'root');
  const candidate=h.check(end+END_GRACE_MS,[worker],[terminal],liveAgents).safe[0];
  let released=false;const effects=[];
  const call=args=>{
    effects.push(args);
    if(args[1]==='worker-release'){released=true;return {dispatchId:'d',state:'released'};}
    return inventoryCall({'terminal:list':()=>({terminals:released?[]:[terminal],totalCount:released?0:1}),
      'worktree:ps':()=>({worktrees:[{worktreeId:'w',agents:liveAgents.get('w')}],totalCount:1}),
      'orchestration:worker-list':()=>({workers:[released?{...worker,terminalState:'released',resource:{...worker.resource,releaseState:'released'}}:worker],scope:{source:'all'},page:{total:1,hasMore:false}})})(args);
  };
  assert.equal(release([candidate],call,end+END_GRACE_MS,h.readClock)[0].status,'released');
  assert.ok(effects.filter(a=>a[1]==='ps').every(a=>a.includes('--agent-wait')));
  assert.equal(effects.filter(a=>a[1]==='worker-release').length,1);
  assert.ok(!effects.some(a=>a[1]==='close'));
});

test('clock core 2: activation at minute 29 cancels, late Stop cannot rearm, new end restarts thirty minutes',t=>{
  const h=clockHarness(t), end=now+1000, activation=end+29*60000;
  h.put(event('UserPromptSubmit'),now);h.put(event('Stop'),end);
  const candidate=h.check(end+END_GRACE_MS).safe[0];
  h.put(event('UserPromptSubmit','g2'),activation);
  h.put(event('Stop','g1'),activation+1);
  assert.equal(h.readClock().clock.endedObservedAt,null);
  let effects=0;
  const call=args=>{if(args[1]==='worker-release'){effects++;return {};}return inventoryCall({})(args);};
  assert.equal(release([candidate],call,end+END_GRACE_MS,h.readClock)[0].status,'protected');
  assert.equal(effects,0);
  h.put(event('Stop','g2'),activation+1000);
  const secondEnd=activation+1000;
  assert.equal(h.check(secondEnd+END_GRACE_MS-1000).safe.length,0);
  assert.equal(h.check(secondEnd+END_GRACE_MS).safe.length,1);
  // Even another eligible timer must not authorize the old session/generation/revision candidate.
  assert.equal(release([candidate],call,secondEnd+END_GRACE_MS,h.readClock)[0].status,'protected');
  assert.equal(effects,0);
  h.put(event('PreToolUse','g2',{tool_name:'Read',tool_input:{}}),secondEnd+29*60000);
  h.put(event('Stop','g2'),secondEnd+29*60000+1);
  assert.equal(h.check(secondEnd+60*60000).safe.length,0);
  h.put(event('UserPromptSubmit','g3'),secondEnd+60*60000);
  h.put(event('Stop','g3'),secondEnd+60*60000+1000);
  assert.equal(h.check(secondEnd+60*60000+1000+END_GRACE_MS).safe.length,1);
});

test('clock core 3: active waiting background unknown missing signals identities and sessions-only stay protected',t=>{
  const h=clockHarness(t), end=now+1000, eligible=end+END_GRACE_MS;
  assert.equal(h.check(eligible).safe.length,0); // No hooks: never lastOutputAt fallback.
  assert.equal(advanceClock(null,clockIdentity,event('Stop'),undefined,now).endedObservedAt,null);
  h.put(event('UserPromptSubmit'),now);h.put(event('Stop'),end);
  assert.equal(h.check(eligible).safe.length,1);
  assert.equal(h.check(eligible,[{...worker,dispatchStatus:'dispatched'}]).safe.length,0);
  assert.equal(h.check(eligible,[{...worker,resource:{...worker.resource,retainedReason:'user_requested'}}]).safe.length,0);
  const waiting=new Map([['w',[{paneKey:'tab:leaf',state:'idle',agentWait:{kind:'permission'}}]]]);
  assert.equal(h.check(eligible,[liveWorker],[terminal],waiting).safe.length,0);
  assert.equal(h.check(eligible,[liveWorker],[terminal],agents).safe.length,0); // agentWait absent is unknown.
  assert.equal(h.check(eligible,[liveWorker,{...worker,dispatchId:'child',creatorDispatchId:'d',dispatchStatus:'dispatched',agentTerminalHandle:'child'}],[terminal],liveAgents).safe.length,0);
  h.put(event('PreToolUse','g1',{tool_name:'Agent',tool_input:{}}),end+1000);
  h.put(event('UserPromptSubmit','g2'),end+2000);h.put(event('Stop','g2'),end+3000);
  assert.equal(h.readClock().clock.backgroundUnknown,true);
  assert.equal(h.check(eligible+3000).safe.length,0);
  const inherited=advanceClock(endedClock,clockIdentity,event('UserPromptSubmit','child',{session_id:'child-session'}),undefined,now);
  assert.equal(inherited.sessionId,'root');assert.equal(inherited.phase,'cancelled');
  assert.equal(advanceClock(endedClock,clockIdentity,event('Stop',undefined,{generation_id:undefined}),undefined,now).endedObservedAt,null);
  assert.equal(hookIdentity({ok:true,_meta:{runtimeId:'runtime'},result:{terminal:{...terminal,incarnationId:null}}},h.env),null);
  assert.equal(hookIdentity(h.query(),{...h.env,ORCA_RUNTIME_SOURCE_INCARNATION:'wrong-runtime'}),null);
  const running=advanceClock(null,clockIdentity,event('UserPromptSubmit'),undefined,now);
  assert.equal(advanceClock(running,clockIdentity,event('Stop','g1',{stop_hook_active:true}),undefined,end).endedObservedAt,null);
  const replaced=advanceClock(endedClock,{...clockIdentity,incarnationId:'new'},event('Stop'),undefined,now);
  assert.equal(replaced.endedObservedAt,null);
  assert.equal(janitor.scanSessions([terminal],agents,[worker],eligible,{runtimeId:'different-runtime',readClock:fixtureReader}).safe.length,0);
  const clockFile=fs.readdirSync(h.directory).find(name=>name.endsWith('.json'));
  const lock=path.join(h.directory,clockFile+'.lock');
  fs.mkdirSync(lock);
  assert.equal(recordHook(event('UserPromptSubmit','g3'),{env:h.env,directory:h.directory,query:h.query,nowMs:eligible}),false);
  fs.rmdirSync(lock); // The competing writer finishing must not restore its old timer.
  assert.match(h.readClock().reason,/失效/);
  const shows=[];
  const pending={dispatchId:'pending',runId:'other-run',dispatchStatus:'dispatched',agentTerminalHandle:'other-terminal'};
  const pendingCall=inventoryCall({'orchestration:worker-list':()=>({workers:[liveWorker,{...pending}],scope:{source:'all'},page:{total:2,hasMore:false}}),
    'orchestration:worker-show':args=>{shows.push(args);return {dispatch:{id:'pending',runId:'other-run',creatorDispatchId:null}};}});
  const inventory=janitor.collectInventory(pendingCall);
  assert.equal(shows.length,1);assert.equal(inventory.coverage.childLinkErrors.length,0);
  assert.equal(inventory.workers[1].creatorDispatchId,null); // No invented parent links for completed history.
  const guarded=janitor.scanSessions([terminal],liveAgents,inventory.workers,eligible,{runtimeId:'runtime',readClock:fixtureReader});
  assert.equal(guarded.safe.length,0);assert.match(guarded.review[0].reason,/当前原生/);
  const calls=[];
  const call=args=>{calls.push(args);return inventoryCall({})(args);};
  const out=janitor.runJanitor({sessionsOnly:true,apply:true,call,nowMs:eligible,readClock:h.readClock});
  assert.deepEqual(Object.keys(out.plan),['sessions']);assert.equal(out.safeCount,0);
  assert.ok(calls.every(a=>['terminal:list','worktree:ps','orchestration:worker-list','automations:list','automations:runs'].includes(a[0]+':'+a[1])));
  assert.ok(out.coverage.uncovered.some(text=>text.includes('auto-release')));
});
