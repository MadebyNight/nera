import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classify, insideWorkspace, discover, COVERAGE, requireMonitor, guardedSend } from './session-coverage.mjs';
const t = {handle:'term-a',executionHostId:'local',worktreePath:'E:/工作空间/projects/demo',worktreeId:'w',agentIdentity:'codebuddy',connected:true,incarnationId:'i',tabId:'tab',leafId:'leaf'};
const wt = {worktreeId:'w',agents:[{paneKey:'tab:leaf',state:'working'}]};
const run = (ts=[t], ws=[wt], workers=[], runs=[])=>classify(ts,ws,workers,runs,'E:/工作空间');
test('path boundary and Windows case',()=>{assert.equal(insideWorkspace('e:\\工作空间\\projects','E:/工作空间'),true);assert.equal(insideWorkspace('E:/工作空间-other','E:/工作空间'),false);assert.equal(insideWorkspace('E:/工作空间/../private','E:/工作空间'),false);});
test('active independent agent gets stable incarnation key',()=>{assert.equal(run().candidates[0].key,'local/term-a/i');});
test('shell remote disconnected excluded; missing state remains unknown',()=>{for(const change of [{agentIdentity:null},{executionHostId:'remote'},{connected:false},{incarnationId:null}])assert.equal(run([{...t,...change}]).candidates.length,0);assert.equal(run([t],[]).candidates[0].state,'unknown');});
test('idle is not interrupted; permission waits remain eligible',()=>{assert.equal(run([t],[{...wt,agents:[{paneKey:'tab:leaf',state:'done'}]}]).candidates.length,0);assert.equal(run([t],[{...wt,agents:[{paneKey:'tab:leaf',state:'permission'}]}]).candidates.length,1);});
test('native workers and their supervisors never recursively enrolled',()=>{assert.equal(run([t],[wt],[{dispatchStatus:'dispatched',agentTerminalHandle:'term-a'}]).candidates.length,0);});
test('coverage coordinator is excluded and detected for precheck',()=>{const r=run([t],[wt],[],[{objective:COVERAGE,coordinator_handle:'term-a'}]);assert.equal(r.candidates.length,0);assert.deepEqual(r.activeControllers,['term-a']);});
test('complete paging across native runs and workers',()=>{let rp=0,wp=0;const call=args=>{if(args[0]==='automations')return {automations:[]};if(args[0]==='terminal')return {terminals:[t],hostScope:{omittedHostIds:['remote']}};if(args[0]==='worktree')return {worktrees:[wt]};if(args[1]==='run-list')return ++rp===1?{runs:[{id:'r1'}],nextCursor:'next'}:{runs:[{id:'r2'}],nextCursor:null};if(args[1]==='task-list')return {tasks:[]};if(args[1]==='worker-list'){wp++;return args.includes('cursor2')?{workers:[{dispatchStatus:'dispatched',agentTerminalHandle:'term-a'}],page:{hasMore:false}}:args.includes('r1')?{workers:[],page:{hasMore:true,nextCursor:'cursor2'}}:{workers:[],page:{hasMore:false}};}throw Error('unexpected');};const r=discover(call,'E:/工作空间');assert.equal(r.candidates.length,0);assert.equal(rp,2);assert.equal(wp,3);assert.deepEqual(r.omittedHosts,['remote']);});
test('truncated inventory fails closed',()=>assert.throws(()=>discover(args=>args[0]==='terminal'?{truncated:true}:{worktrees:[]},'E:/工作空间'),/Incomplete/));
const inventoryCall=overrides=>args=>{
  const command=args[0]==='orchestration'?args[1]:args[0];
  const handler=overrides[command];
  if(handler)return handler(args);
  return {terminal:{terminals:[t]},worktree:{worktrees:[wt]},automations:{automations:[]},'run-list':{runs:[{id:'explicit-run'}]},'task-list':{tasks:[mt],count:1},'worker-list':{workers:[monitor],page:{hasMore:false}}}[command];
};
test('incomplete task count and run/worker cursor failures refuse coverage claims',()=>{
  const cases=[
    {'task-list':()=>({tasks:[],count:1})},
    {'task-list':()=>({tasks:[],truncated:true})},
    {'run-list':()=>({runs:[],truncated:true})},
    {'worker-list':()=>({workers:[],page:{hasMore:true,nextCursor:null}})},
    {'worker-list':()=>({workers:[],truncated:true,page:{hasMore:false}})},
  ];
  for(const handlers of cases)assert.throws(()=>discover(inventoryCall(handlers),'E:/工作空间'),/Incomplete|cursor/);
});
test('pagination loops fail boundedly rather than rescan forever',()=>{
  for(const command of ['run-list','worker-list']){
    let reads=0;
    const call=inventoryCall({[command]:()=>{
      assert.ok(++reads<=3,'pagination must stop on repeated cursor');
      return command==='run-list'?{runs:[],nextCursor:'same'}:{workers:[],page:{hasMore:true,nextCursor:'same'}};
    }});
    assert.throws(()=>discover(call,'E:/工作空间'),/cursor/i);
    assert.equal(reads,2);
  }
});
test('scan cap is explicit and does not claim all Runs or old monitors were checked',()=>{
  let scanned=0;
  const runs=Array.from({length:81},(_,i)=>({id:'recent-'+i,updated_at:new Date().toISOString()}));
  runs.push({id:'old',updated_at:'2020-01-01T00:00:00Z'});
  const result=discover(inventoryCall({'run-list':()=>({runs}),'worker-list':()=>{scanned++;return {workers:[],page:{hasMore:false}};}}),'E:/工作空间');
  assert.equal(scanned,80);
  assert.equal(result.scanWindow.omittedEligibleRuns,1);
  assert.equal(result.scanWindow.outOfWindowRuns,1);
  assert.equal(result.scanWindow.withinWindowComplete,false);
  assert.doesNotMatch(result.scanWindow.note,/不可能/);
});

test('automation coordinator excluded before Run creation',()=>{const r=classify([t],[wt],[],[],'E:/工作空间',[{status:'dispatched',terminalPaneKey:'tab:leaf'}]);assert.equal(r.candidates.length,0);assert.deepEqual(r.activeControllers,['term-a']);});

const monitor = {dispatchId:'d',taskId:'mt',runId:'explicit-run',agentTerminalHandle:'monitor',dispatchStatus:'dispatched',terminalState:'active',projection:{liveness:{verdict:'live'},stage:{activity:'working'}}};
const mt = {id:'mt',run_id:'explicit-run',spec:'coverage-target=local/term-a/i。目标仅观察'};
const audit = (workers=[monitor],tasks=[mt],target=t,tree=wt)=>classify([target],[tree],workers,[],'E:/工作空间',[],tasks);
test('discovery requests full native records for self exclusion, pairing and bounded run selection',()=>{
  const supervisor={...t,handle:'monitor',incarnationId:'mi',tabId:'mtab',leafId:'mleaf'};
  const tree={...wt,agents:[...wt.agents,{paneKey:'mtab:mleaf',state:'working'}]};
  const calls=[];
  const result=discover(args=>{
    calls.push(args);
    const full=args.includes('--full');
    if(args[0]==='terminal')return {terminals:[t,supervisor]};
    if(args[0]==='worktree')return {worktrees:[tree]};
    if(args[0]==='automations')return {automations:[]};
    if(args[1]==='run-list')return {runs:[{id:'explicit-run',...(full?{updated_at:new Date().toISOString()}:{})},{id:'old',...(full?{updated_at:'2020-01-01T00:00:00Z'}:{})}]};
    if(args[1]==='task-list')return {tasks:full?[mt]:[{id:mt.id,status:'pending'}]};
    if(args[1]==='worker-list')return {workers:full?[monitor]:[{dispatchId:'d',taskId:'mt',state:'ready',terminal:'monitor',liveness:'live'}],page:{hasMore:false}};
    throw Error('unexpected '+args.join(' '));
  },'E:/工作空间');
  assert.deepEqual(result.candidates.map(c=>c.handle),['term-a']);
  assert.equal(result.coverage[0].status,'monitor-running');
  assert.equal(result.scanWindow.scannedRuns,1);
  for(const command of ['run-list','task-list','worker-list'])assert.ok(calls.filter(a=>a[1]===command).every(a=>a.includes('--full')),command);
});
test('live paired idle or done monitor stays pending instead of requesting another monitor',()=>{
  for(const activity of ['idle','done']){
    const result=audit([{...monitor,projection:{liveness:{verdict:'live'},stage:{activity}}}]);
    assert.equal(result.coverage[0].status,'monitor-unconfirmed');
    assert.deepEqual(result.gaps,[]);
    assert.deepEqual(result.pending.map(c=>c.handle),['term-a']);
    let calls=0;
    assert.throws(()=>guardedSend(()=>{calls++;},result,'term-a','continue'),/monitor-unconfirmed/);
    assert.equal(calls,0);
  }
});

function precheck(workers=[monitor],tasks=[mt],tree=wt){
  const inventory={terminal:{terminals:[t]},worktree:{worktrees:[tree]},automations:{automations:[]},'run-list':{runs:[{id:'explicit-run'}]},'task-list':{tasks,count:tasks.length},'worker-list':{workers,page:{hasMore:false}}};
  // Stub only the external Orca process; run discovery, classification and the real CLI entry point.
  const preload=`import child from 'node:child_process';import { syncBuiltinESMExports } from 'node:module';const inventory=${JSON.stringify(inventory)};child.execFileSync=(_file,args)=>{const key=args[0]==='orchestration'?args[1]:args[0];if(!inventory[key])throw Error('Unexpected Orca command: '+args.join(' '));return JSON.stringify({ok:true,result:inventory[key]});};syncBuiltinESMExports();`;
  const child=spawnSync(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(preload),fileURLToPath(new URL('./session-coverage.mjs',import.meta.url)),'--precheck'],{encoding:'utf8',timeout:10000,windowsHide:true,env:{...process.env,AGENT_MEMORY_WORKSPACE:'E:/工作空间'}});
  assert.ifError(child.error);
  assert.equal(child.stderr,'');
  return {exitCode:child.status,result:JSON.parse(child.stdout)};
}
test('consumer precheck does not wake coverage for live paired idle or done monitors',()=>{
  for(const activity of ['idle','done']){
    const result=precheck([{...monitor,projection:{liveness:{verdict:'live'},stage:{activity}}}]);
    assert.equal(result.exitCode,1,'pending activity is not a missing monitor');
    assert.equal(result.result.coverage[0].status,'monitor-unconfirmed');
    assert.deepEqual(result.result.gaps,[]);
    assert.deepEqual(result.result.pending.map(c=>c.handle),['term-a']);
  }
});

test('consumer precheck still reports real gaps, conflicts and uncertain identity or activity',()=>{
  const cases=[
    {name:'missing',workers:[],status:'missing-monitor'},
    {name:'conflict',workers:[monitor,{...monitor,dispatchId:'d2'}],status:'duplicate-monitors'},
    {name:'liveness unknown',workers:[{...monitor,projection:{liveness:{verdict:'unverifiable'},stage:{activity:'idle'}}}],status:'monitor-unconfirmed'},
    {name:'identity unknown',workers:[{...monitor,agentTerminalHandle:undefined}],status:'monitor-unconfirmed'},
    {name:'activity unknown',workers:[{...monitor,projection:{liveness:{verdict:'live'},stage:{activity:'unknown'}}}],status:'monitor-unconfirmed'},
    {name:'old incarnation',tasks:[{...mt,spec:'coverage-target=local/term-a/old'}],status:'missing-monitor'},
    {name:'target state unknown',workers:[{...monitor,projection:{liveness:{verdict:'live'},stage:{activity:'idle'}}}],tree:{...wt,agents:[]},status:'monitor-unconfirmed'},
  ];
  for(const fixture of cases){
    const {exitCode,result}=precheck(fixture.workers,fixture.tasks,fixture.tree);
    assert.equal(exitCode,0,fixture.name+' must still wake coverage');
    assert.equal(result.coverage[0].status,fixture.status,fixture.name);
    assert.equal(result.gaps.length,1,fixture.name);
    assert.deepEqual(result.pending,[],fixture.name);
    assert.throws(()=>requireMonitor(result,'term-a'),/gate blocked/,fixture.name);
  }
});
test('pending duplicate records do not hide different monitors or inconsistent native identity',()=>{
  const idle={...monitor,projection:{liveness:{verdict:'live'},stage:{activity:'idle'}}};
  const result=audit([idle,{...idle}]);
  assert.equal(result.coverage[0].monitors.length,1);
  assert.equal(result.gaps.length,0);
  assert.equal(result.pending.length,1);
  for(const workers of [[idle,{...idle,dispatchId:'d2'}],[idle,{...idle,agentTerminalHandle:'other'}],[idle,{...idle,projection:{liveness:{verdict:'unverifiable'},stage:{activity:'idle'}}}],[idle,{...idle,terminalState:'released'}]]){
    const uncertain=audit(workers);
    assert.equal(uncertain.gaps.length,1);
    assert.deepEqual(uncertain.pending,[]);
    assert.throws(()=>requireMonitor(uncertain,'term-a'),/gate blocked/);
  }
});

test('candidate without monitor is a gap',()=>assert.equal(run().gaps[0].status,'missing-monitor'));
test('explicit non-periodic Run monitor counts',()=>{assert.equal(audit().coverage[0].status,'monitor-running');assert.equal(audit().gaps.length,0);});
test('finished monitor does not cover target',()=>assert.equal(audit([{...monitor,dispatchStatus:'completed',terminalState:'released'}]).coverage[0].status,'missing-monitor'));
test('unverifiable monitor cannot pass gate',()=>assert.equal(audit([{...monitor,projection:{liveness:{verdict:'unverifiable'}}}]).coverage[0].status,'monitor-unconfirmed'));
test('native event-waiting monitor counts but readiness alone and done remain unconfirmed',()=>{
  const waiting=audit([{...monitor,projection:{liveness:{verdict:'live'},stage:{activity:'waiting'}}}]);
  assert.equal(requireMonitor(waiting,'term-a').status,'monitor-running');
  for(const activity of ['idle','done','unknown',undefined]){
    const result=audit([{...monitor,workerState:'ready',projection:{liveness:{verdict:'live'},stage:{worker:'ready',detail:'input_accepted',activity}}}]);
    assert.equal(result.coverage[0].status,'monitor-unconfirmed');
    assert.throws(()=>requireMonitor(result,'term-a'),/monitor-unconfirmed/);
  }
});
test('unknown target activity is retained but cannot authorize continuation',()=>{
  const result=audit([monitor],[mt],t,{...wt,agents:[]});
  assert.equal(result.candidates[0].state,'unknown');
  assert.equal(result.coverage[0].state,'unknown');
  assert.throws(()=>requireMonitor(result,'term-a'),/unknown/);
  const explicit=audit([monitor],[mt],t,{...wt,agents:[{paneKey:'tab:leaf',state:'unknown'}]});
  assert.equal(explicit.candidates[0]?.state,'unknown');
  assert.equal(explicit.coverage[0].state,'unknown');
  assert.throws(()=>requireMonitor(explicit,'term-a'),/unknown/);
});
test('idle supervisor cannot claim active supervision',()=>assert.equal(audit([{...monitor,projection:{liveness:{verdict:'live'},stage:{activity:'idle'}}}]).coverage[0].status,'monitor-unconfirmed'));
test('new target incarnation requires new pairing',()=>assert.equal(audit([monitor],[mt],{...t,incarnationId:'new'}).coverage[0].status,'missing-monitor'));
test('duplicate active supervisors flagged',()=>assert.equal(audit([monitor,{...monitor,dispatchId:'d2'}]).coverage[0].status,'duplicate-monitors'));
test('same Dispatch repeated across Run views counts once without hiding conflicting evidence',()=>{
  const result=audit([monitor,{...monitor}]);
  assert.equal(result.coverage[0].status,'monitor-running');
  assert.equal(result.coverage[0].monitors.length,1);
  const uncertain=audit([monitor,{...monitor,projection:{liveness:{verdict:'unverifiable'},stage:{activity:'working'}}}]);
  assert.equal(uncertain.coverage[0].status,'monitor-unconfirmed');
  assert.throws(()=>requireMonitor(uncertain,'term-a'),/monitor-unconfirmed/);
});
test('discovery reuses a monitor owned by another Run and deduplicates its repeated Dispatch',()=>{
  const result=discover(args=>{
    if(args[0]==='terminal')return {terminals:[t]};
    if(args[0]==='worktree')return {worktrees:[wt]};
    if(args[0]==='automations')return {automations:[]};
    if(args[1]==='run-list')return {runs:[{id:'current-run'},{id:'explicit-run'}]};
    if(args[1]==='task-list')return {tasks:[mt]};
    if(args[1]==='worker-list')return {workers:[monitor],page:{hasMore:false}};
    throw Error('unexpected');
  },'E:/工作空间');
  assert.equal(result.coverage[0].status,'monitor-running');
  assert.equal(result.coverage[0].monitors.length,1);
  assert.equal(result.gaps.length,0);
});
test('explicit monitor of idle target still visible',()=>assert.equal(audit([monitor],[mt],t,{...wt,agents:[{paneKey:'tab:leaf',state:'done'}]}).coverage[0].status,'monitor-running'));
test('unrelated task cannot bind a supervisor',()=>assert.equal(audit([monitor],[{...mt,run_id:'other'}]).coverage[0].status,'missing-monitor'));

test('continuation blocked before any send when monitor missing',()=>{let called=false;assert.throws(()=>guardedSend(()=>{called=true;},run(),'term-a','continue'),/gate blocked/);assert.equal(called,false);});
test('idle unassigned, unknown and old-incarnation targets never send continuation',()=>{
  const idleTree={...wt,agents:[{paneKey:'tab:leaf',state:'idle'}]};
  const results=[audit([],[],t,idleTree),audit([monitor],[mt],t,{...wt,agents:[]}),audit([monitor],[mt],{...t,incarnationId:'replacement'})];
  assert.deepEqual(results.map(r=>r.coverage[0].status),['idle-unassigned','monitor-running','missing-monitor']);
  for(const result of results){
    let calls=0;
    assert.throws(()=>guardedSend(()=>{calls++;},result,'term-a','continue'),/gate blocked/);
    assert.equal(calls,0);
  }
});
test('continuation blocked when target incarnation changed',()=>{const calls=[];assert.throws(()=>guardedSend(args=>{calls.push(args);return {terminal:{...t,incarnationId:'changed'}};},audit(),'term-a','continue'),/Target changed/);assert.equal(calls.length,1);});
test('continuation uses exactly one native send after verification',()=>{const calls=[];const receipt=guardedSend(args=>{calls.push(args);return args[1]==='show'?{terminal:t}:{send:{accepted:true}};},audit(),'term-a','continue');assert.equal(calls.length,2);assert.equal(calls[1][1],'send');assert.equal(receipt.send.accepted,true);});
test('gate rejects unknown target and duplicate monitors',()=>{assert.throws(()=>requireMonitor(audit(),'other'),/not-verifiable/);assert.throws(()=>requireMonitor(audit([monitor,{...monitor,dispatchId:'d2'}]),'term-a'),/duplicate/);});
