import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { NeraStore } from '../cloud/db.mjs';
import { createIssueIngress } from '../cloud/issue-ingress.mjs';
import { createTaskSettlement } from '../cloud/task-settlement.mjs';
import { createPrCiWatcher } from '../cloud/pr-ci-watch.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { createGateRunner } from '../nera_gate/runner.mjs';
import { getRepoCacheDir } from '../nera_gate/repo_manager.mjs';
import { canAutoResearch } from '../nera_gate/gate_l2.mjs';
import { fallbackCiAction } from '../cloud/nera-decisions.mjs';

const sha = 'a'.repeat(40), prUrl = 'https://github.com/Fixture/board/pull/7';
const l2 = (changes = {}) => ({verdict:'research',research_brief:'Find current callsites in source.mjs and report file/line evidence.',summary:'Missing code facts',constitution_violations:[],product_questions:[],missing_tech_research:['Find current callsites'],codebase_conflicts:[],...changes});
const issue = {number:42,title:'Fix board',body:'proposal',html_url:'https://github.com/Fixture/tasks/issues/42',labels:['gate:pending'],state:'open'};
function dir(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(),'nera-gate-ci-')); t.after(()=>fs.rmSync(root,{recursive:true,force:true})); return root; }
async function until(predicate) { for(let i=0;i<400;i++){ if(predicate())return;await delay(5); } assert.fail('gate/CI fixture timeout'); }
function ingressFixture(t, processIssue) {
  const store = new NeraStore(':memory:'),notifications=[],labels=[],audits=[];t.after(()=>store.close());
  const ingress=createIssueIngress({store,gateRunner:{processIssue:async request=>{audits.push(request);return processIssue(request);}},
    parseMeta:()=>({targetNode:'auto',priority:1,isLongRunning:0,engine:null,modelGroup:null}),
    emitTelemetry:()=>{},schedule:()=>{},abortWork:()=>{},stopped:()=>false,syncLabel:async(ref,label)=>labels.push(label),
    notifyTask:task=>notifications.push(task)});
  return {store,ingress,notifications,labels,audits};
}
const rejected=(extra={})=>({stage:'l2_rejected',target_repo:'Fixture/board',base_branch:'main',base_commit:sha,target_label:'gate:needs-clarification',l2Result:l2(),...extra});

test('gate research follows Nera verdict and brief, independently of diagnostics, for at most three rounds',()=>{
  assert.equal(canAutoResearch(l2(),0),true);assert.equal(canAutoResearch(l2({missing_tech_research:[],codebase_conflicts:['Investigate interface']}),1),true);
  for(const result of [l2({constitution_violations:['Known issue']}),l2({product_questions:['Choose pricing']}),l2({missing_tech_research:[]})])assert.equal(canAutoResearch(result,0),true);
  for(const result of [l2({verdict:'ask_human'}),l2({research_brief:''}),{verdict:'reject'}])assert.equal(canAutoResearch(result,0),false);
  assert.equal(canAutoResearch(l2(),2),true);assert.equal(canAutoResearch(l2(),3),false);
});

test('Nera research dispatches her brief as structured read_only work, then settlement automatically passes L2',async t=>{
  const fixture=ingressFixture(t,async request=>request.research_context?{stage:'passed',target_repo:'Fixture/board',base_branch:'main',base_commit:sha,target_label:'ready-for-dev'}:rejected());
  const {store,ingress,audits}=fixture;
  const first=await ingress.audit(issue,'Fixture/tasks');assert.equal(first.stage,'researching');
  const research=store.getTask(first.research_task_id);
  assert.equal(research.source,'gate_research');assert.equal(research.target_repo,'Fixture/board');assert.deepEqual(JSON.parse(research.task_scope),{mode:'read_only'});
  assert.ok(research.body.endsWith(l2().research_brief));
  assert.equal(store.db.prepare('SELECT auto_research_attempts FROM gate_revisions').get().auto_research_attempts,1);
  const dispatches=[];
  const scheduler=createScheduler({store,lightWorker:{runTask:()=>assert.fail('research needs repository tools')},
    getNodes:()=>[{node_id:'research-node',online:true,last_seen:Date.now(),max_workers:1,active_workers:0}],
    sendToNode:(_node,message)=>{dispatches.push(message);return true;}});
  await scheduler.tick();
  assert.equal(dispatches[0].passport.task_scope.mode,'read_only');assert.equal(dispatches[0].passport.requires_acceptance,false);
  const pp=store.createPassport({task_id:research.id,node_id:'research-node',engine:'claude-p',model_group:'fixture'});
  const settlement=createTaskSettlement({store,memoryDir:dir(t),sendToNode:()=>{},emitTelemetry:()=>{},onResearchSettled:ingress.researchSettled});
  t.after(()=>settlement.stop());
  await settlement.receive(pp,{status:'completed',exit_code:0,accept_report:'source.mjs:12 at '+sha+' calls handler()'});
  assert.equal(audits.length,2);assert.match(audits[1].research_context,/source.mjs:12/);
  assert.equal(audits[1].research_attempts,1);
  assert.equal(store.getTask('gate_Fixture_tasks_42').status,'done');assert.equal(store.getTask('gh_Fixture_tasks_42').status,'queued');
  assert.equal(fixture.notifications.length,0);
  await settlement.receive(pp,{status:'completed',exit_code:0,accept_report:'duplicate'});
  assert.equal(audits.length,2);
});

test('three research rounds trip the safety cap and produce one desktop notice',async t=>{
  const {store,ingress,notifications,audits}=ingressFixture(t,async()=>rejected());
  let result=await ingress.audit(issue,'Fixture/tasks');
  for(let round=1;round<=3;round++) {
    const task=store.getTask(result.research_task_id);store.updateTaskStatus(task.id,'done','facts '+round);
    result=await ingress.researchSettled(task,{outcome:'done',summary:'facts '+round});
  }
  assert.equal(result.stage,'l2_rejected');assert.equal(audits.length,4);
  assert.equal(store.db.prepare("SELECT count(*) n FROM tasks WHERE source='gate_research'").get().n,3);
  assert.equal(store.getTask('gate_Fixture_tasks_42').status,'waiting_clarification');assert.equal(notifications.length,1);
  assert.equal(notifications[0].result_summary,'gate:needs-clarification');
  await ingress.audit(issue,'Fixture/tasks');assert.equal(audits.length,4);assert.equal(notifications.length,1);
});

for(const reason of ['constitution_violations','product_questions']) {
  test('Nera ask_human with '+reason+' evidence notifies the desktop',async t=>{
    const {store,ingress,notifications}=ingressFixture(t,async()=>rejected({l2Result:l2({verdict:'ask_human',[reason]:['Human decision required']})}));
    await ingress.audit(issue,'Fixture/tasks');
    assert.equal(store.db.prepare("SELECT count(*) n FROM tasks WHERE source='gate_research'").get().n,0);
    assert.equal(store.getTask('gate_Fixture_tasks_42').status,'waiting_clarification');assert.equal(notifications.length,1);
  });
}

test('failed research goes back to Nera and stale findings after proposal edit stay fenced',async t=>{
  const {store,ingress,notifications,audits}=ingressFixture(t,async request=>rejected({l2Result:l2({verdict:request.research_context?'ask_human':'research'})}));
  const first=await ingress.audit(issue,'Fixture/tasks');
  const old=store.getTask(first.research_task_id);
  await ingress.audit({...issue,body:'new proposal'},'Fixture/tasks');
  await ingress.researchSettled(old,{outcome:'done',summary:'stale facts'});
  assert.equal(store.db.prepare('SELECT research_context FROM gate_revisions').get().research_context,'');
  const current=store.db.prepare('SELECT research_task_id FROM gate_revisions').get();
  await ingress.researchSettled(store.getTask(current.research_task_id),{outcome:'failed',summary:'cannot read'});
  assert.equal(store.getTask('gate_Fixture_tasks_42').status,'waiting_clarification');assert.equal(notifications.length,1);
  assert.match(audits.at(-1).research_context,/outcome: failed/);
});

test('gate runner does not publish a clarification prematurely, invalidates its content cache for findings and feeds real L2 prompts',async t=>{
  const root=dir(t),repo=getRepoCacheDir(root,'Fixture/board');fs.mkdirSync(repo,{recursive:true});
  const body='<!-- nera-meta\ntarget_repo: Fixture/board\nbase_branch: main\n-->\n## Proposal\n**Why:** inspect implementation.\n**What Changes:** fix handler.\n## Spec Delta: board\n### ADDED Requirements\n#### Requirement: Handle requests\nThe system SHALL handle requests.\n#### Scenario: Receive request\n- **WHEN** request arrives\n- **THEN** respond';
  const requests=[],prompts=[];
  const runner=createGateRunner({skipGit:true,config:{workspaceDir:root,stateFile:path.join(root,'state.json'),githubToken:'fixture',neraTasksRepo:'Fixture/tasks'},
    spawnSyncImpl:()=>({status:0,stdout:'passed'}),fetchImpl:async(url,init={})=>{requests.push([url,init]);return Response.json(url.includes('comments?')?[]:{});},
    callModelImpl:async({userPrompt})=>{prompts.push(userPrompt);return JSON.stringify(prompts.length===1?l2():l2({verdict:'pass',summary:'Facts verified',missing_tech_research:[]}));}});
  const first=await runner.processIssue({...issue,body,auto_research:true,auto_research_attempts:0});
  assert.equal(first.stage,'researching');assert.equal(first.target_label,'gate:pending');assert.equal(requests.length,0);
  const second=await runner.processIssue({...issue,body,auto_research:true,auto_research_attempts:1,research_context:'source.mjs:12 calls handler'});
  assert.equal(second.stage,'passed');assert.equal(prompts.length,2);assert.match(prompts[1],/source.mjs:12 calls handler/);
  assert.match(prompts[1],/research_attempts: 1/);
  assert.ok(requests.some(([,init])=>init.method==='PATCH'&&init.body.includes('ready-for-dev')));
});

function ciFixture(t,{autoMerge=false,attempts=0,decideCiAction=null,decisionTimeoutMs}={}) {
  const store=new NeraStore(':memory:'),notifications=[],requests=[],decisions=[];let scheduled=0;
  t.after(()=>store.close());
  const task=store.createTask({id:'gh_Fixture_tasks_42',source:'github_issue',external_ref:issue.html_url,target_repo:'Fixture/board',base_branch:'main',title:'Fix board',body:'original objective',status:'running'});
  store.db.prepare('UPDATE tasks SET ci_fix_attempts=? WHERE id=?').run(attempts,task.id);
  const pp=store.createPassport({task_id:task.id,node_id:'node',engine:'claude-p',model_group:'fixture',repo_url:'https://github.com/Fixture/board.git',status:'active'});
  const state={pr:{state:'open',head:{sha,ref:'fix-branch'},base:{repo:{full_name:'Fixture/board'},ref:'main'},mergeable:true,mergeable_state:'clean'},
    checks:[{name:'unit tests',status:'completed',conclusion:'success',html_url:'https://checks.invalid/1'}],status:{state:'success',total_count:0,statuses:[]}};
  const watcher=createPrCiWatcher({store,autoMerge,pollMs:0,decisionTimeoutMs,
    decideCiAction:async context=>{decisions.push(context);return decideCiAction?decideCiAction(context):fallbackCiAction(context);},request:async(url,init={})=>{
    requests.push({url,...init});
    if(url.endsWith('/merge'))return Response.json({merged:true,sha});
    if(url.endsWith('/update-branch'))return Response.json({message:'Updating branch'}, {status:state.updateStatus || 202});
    if(url.includes('/check-runs?'))return Response.json({check_runs:state.checks});
    if(url.includes('/status?'))return Response.json(state.status);
    return Response.json(state.pr);
  },notifyTask:task=>notifications.push(task),schedule:()=>scheduled++});
  const acks=[];
  const settlement=createTaskSettlement({store,memoryDir:dir(t),sendToNode:(_node,message)=>acks.push(message),emitTelemetry:()=>{},deliverGithub:()=>assert.fail('CI watch must not close Issue early'),
    watchPr:(...args)=>watcher.start(...args)});
  t.after(()=>{settlement.stop();watcher.stop();});
  const result={status:'completed',exit_code:0,pr_url:prUrl,accept_report:'Independent review passed',acceptance:{verdict:'passed',reviewer:'independent',artifact:'accept.md',repo_url:'https://github.com/Fixture/board.git',commit:sha,pr_url:prUrl,tests:[{command:'node --test',status:'passed'}]}};
  return {store,watcher,settlement,task,pp,result,state,notifications,requests,decisions,acks,scheduled:()=>scheduled};
}

test('PR completion enters ci_watching, durably releases worker slot/cleanup immediately and green checks auto merge to done',async t=>{
  const f=ciFixture(t,{autoMerge:true});await f.settlement.receive(f.pp,f.result);
  assert.equal(f.store.getTask(f.task.id).status,'ci_watching');assert.equal(f.store.countActivePassportsForNode('node'),0);
  assert.equal(f.store.getPassport(f.pp.id).status,'completed');assert.equal(f.acks[0].cleanup,true);
  await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'done');assert.equal(f.notifications.length,1);
  assert.ok(f.requests.some(r=>r.method==='PUT'&&JSON.parse(r.body).sha===sha));
  assert.equal(f.decisions.length,0);
  await f.watcher.poll(f.task.id);assert.equal(f.requests.filter(r=>r.method==='PUT').length,1);
});

test('manual PR merge mode notifies once when green and settles only after GitHub confirms merged',async t=>{
  const f=ciFixture(t);await f.settlement.receive(f.pp,f.result);
  await f.watcher.poll(f.task.id);await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'ci_watching');assert.equal(f.notifications.length,1);assert.equal(f.requests.some(r=>r.method==='PUT'),false);
  f.state.pr.merged=true;await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'done');assert.equal(f.notifications.length,2);
});

for(const failure of ['check','status','conflict']) {
  test('CI '+failure+' failure queues a bounded fix round with evidence and preserved PR branch',async t=>{
    const f=ciFixture(t);await f.settlement.receive(f.pp,f.result);
    if(failure==='check')f.state.checks[0]={...f.state.checks[0],conclusion:'failure',output:{summary:'Assertion failed at source:12'}};
    if(failure==='status')f.state.status={state:'failure',total_count:1,statuses:[{context:'build',state:'failure',description:'build failed'}]};
    if(failure==='conflict'){f.state.pr.mergeable=false;f.state.pr.mergeable_state='dirty';}
    await f.watcher.poll(f.task.id);
    const next=f.store.getTask(f.task.id);assert.equal(next.status,'queued');assert.equal(next.ci_fix_attempts,1);assert.equal(next.version,2);
    assert.equal(next.base_commit,sha);assert.equal(next.base_branch,'main');assert.equal(next.body,'original objective');assert.match(next.ci_context,new RegExp(prUrl));assert.match(next.ci_context,/fix-branch/);
    assert.equal(f.scheduled(),1);await f.watcher.poll(f.task.id);assert.equal(f.scheduled(),1);
  });
}

test('CI max attempts settles failed and notifies after three fixes',async t=>{
  const f=ciFixture(t,{attempts:3});await f.settlement.receive(f.pp,f.result);f.state.checks[0].conclusion='failure';
  await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'failed');assert.equal(f.store.getTask(f.task.id).ci_fix_attempts,3);
  assert.equal(f.notifications.length,1);assert.match(f.notifications[0].result_summary,/已达 3 次/);assert.equal(f.scheduled(),0);
  assert.equal(f.decisions.length,0);
});

test('Nera supplies the exact CI fix instruction and can use the third fix round',async t=>{
  const f=ciFixture(t,{attempts:2,decideCiAction:context=>{
    assert.equal(context.ci_state,'FAILURE');assert.equal(context.ci_fix_attempts,2);
    assert.equal(context.failed_checks[0].name,'unit tests');
    return {action:'fix',reason:'The parser assertion is actionable',instruction:'Repair parsePayload in source.mjs and rerun the failed parser check.'};
  }});
  await f.settlement.receive(f.pp,f.result);f.state.checks[0].conclusion='failure';await f.watcher.poll(f.task.id);
  const task=f.store.getTask(f.task.id);
  assert.equal(task.ci_fix_attempts,3);assert.match(task.ci_context,/Repair parsePayload/);assert.equal(f.notifications.length,0);
});

test('Nera updates the PR branch, waits without model calls, and follows its expected new head',async t=>{
  const f=ciFixture(t,{autoMerge:true,decideCiAction:()=>({action:'update_branch',reason:'Refresh the base before retrying CI'})});
  await f.settlement.receive(f.pp,f.result);f.state.checks[0].conclusion='failure';await f.watcher.poll(f.task.id);
  const update=f.requests.find(r=>r.url.endsWith('/update-branch'));
  assert.equal(update.method,'PUT');assert.equal(JSON.parse(update.body).expected_head_sha,sha);
  assert.equal(f.store.getTask(f.task.id).status,'ci_watching');assert.equal(f.store.getTask(f.task.id).ci_fix_attempts,0);
  await f.watcher.poll(f.task.id);assert.equal(f.decisions.length,1);
  f.state.pr.head.sha='b'.repeat(40);f.state.checks[0].conclusion='success';await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'done');assert.equal(f.decisions.length,1);
});

test('GitHub update-branch conflict falls back to a fix with Nera instruction',async t=>{
  const f=ciFixture(t,{decideCiAction:()=>({action:'update_branch',reason:'Refresh base',instruction:'Preserve the existing API while updating.'})});
  await f.settlement.receive(f.pp,f.result);f.state.pr.mergeable=false;f.state.updateStatus=422;await f.watcher.poll(f.task.id);
  const task=f.store.getTask(f.task.id);assert.equal(task.status,'queued');assert.equal(task.ci_fix_attempts,1);
  assert.match(task.ci_context,/Preserve the existing API/);assert.match(task.ci_context,/合并冲突/);assert.equal(f.notifications.length,0);
});

test('Nera ask_human settles clarification once and never queues a CI fix',async t=>{
  const f=ciFixture(t,{decideCiAction:()=>({action:'ask_human',reason:'The deployment approval needs the owner.'})});
  await f.settlement.receive(f.pp,f.result);f.state.checks[0].conclusion='action_required';await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'waiting_clarification');assert.match(f.notifications[0].result_summary,/deployment approval/);
  await f.watcher.poll(f.task.id);assert.equal(f.notifications.length,1);assert.equal(f.scheduled(),0);
});

test('unexpected PR head changes go to Nera, who can require fresh independent review',async t=>{
  const f=ciFixture(t,{autoMerge:true,decideCiAction:context=>{
    assert.equal(context.head_changed,true);assert.equal(context.previous_head_sha,sha);
    return {action:'fix',reason:'Recheck changed implementation',instruction:'Independently review the new head before delivery.'};
  }});
  await f.settlement.receive(f.pp,f.result);f.state.pr.head.sha='b'.repeat(40);await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'queued');assert.match(f.store.getTask(f.task.id).ci_context,/Independently review/);
  assert.equal(f.requests.some(r=>r.url.endsWith('/merge')),false);
});

test('Nera can approve a changed head for merge when CI is green and the PR is mergeable',async t=>{
  const f=ciFixture(t,{autoMerge:true,decideCiAction:()=>({action:'merge',reason:'The changed head is ready'})});
  await f.settlement.receive(f.pp,f.result);f.state.pr.head.sha='b'.repeat(40);await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'done');assert.equal(f.decisions.length,1);
});

test('unavailable CI decisions use a bounded deterministic fix fallback',async t=>{
  const f=ciFixture(t,{decisionTimeoutMs:10,decideCiAction:()=>new Promise(()=>{})});
  await f.settlement.receive(f.pp,f.result);f.state.checks[0].conclusion='failure';await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'queued');assert.equal(f.store.getTask(f.task.id).ci_fix_attempts,1);
});

test('pending/absent checks and unknown mergeability cannot merge and a changed PR head requires clarification',async t=>{
  const f=ciFixture(t,{autoMerge:true});await f.settlement.receive(f.pp,f.result);
  f.state.checks=[];await f.watcher.poll(f.task.id);assert.equal(f.store.getTask(f.task.id).status,'ci_watching');
  f.state.checks=[{status:'in_progress',conclusion:null}];await f.watcher.poll(f.task.id);
  f.state.checks=[{status:'completed',conclusion:'success'}];f.state.pr.mergeable=null;await f.watcher.poll(f.task.id);
  assert.equal(f.requests.some(r=>r.method==='PUT'),false);
  assert.equal(f.decisions.length,0);
  f.state.pr.head.sha='b'.repeat(40);await f.watcher.poll(f.task.id);
  assert.equal(f.store.getTask(f.task.id).status,'waiting_clarification');assert.equal(f.notifications.length,1);
});

test('CI polling remains bounded on a hung provider and its durable watch resumes after server restart',async t=>{
  const store=new NeraStore(path.join(dir(t),'state.db'));t.after(()=>store.close());
  const task=store.createTask({id:'gh_restart',source:'github_issue',title:'restart',body:'restart',status:'ci_watching'});
  const pp=store.createPassport({task_id:task.id,node_id:'node',engine:'claude-p',model_group:'fixture'});
  const row={pr_url:prUrl,evidence_json:JSON.stringify({commit:sha})};
  const hung=createPrCiWatcher({store,timeoutMs:15,pollMs:0,request:()=>new Promise(()=>{})});
  hung.start(task,row,pp);await hung.poll(task.id);
  assert.equal(store.db.prepare('SELECT last_error FROM pr_watches').get().last_error,'ci_watch_timeout');hung.stop();
  const notices=[];
  const resumed=createPrCiWatcher({store,notifyTask:t=>notices.push(t),request:async()=>Response.json({merged:true})});
  await resumed.poll(task.id);resumed.stop();
  assert.equal(store.getTask(task.id).status,'done');assert.equal(notices.length,1);
});

test('GitHub webhook and zero-token tick trigger CI checks, while cancelled/superseded tasks stay fenced',async t=>{
  const f=ciFixture(t);await f.settlement.receive(f.pp,f.result);
  f.watcher.handle('check_run',{repository:{full_name:'Other/repo'}});assert.equal(f.requests.length,0);
  f.watcher.handle('check_run',{repository:{full_name:'Fixture/board'}});await until(()=>f.notifications.length===1);
  f.state.pr.merged=true;f.watcher.tick();await until(()=>f.store.getTask(f.task.id).status==='done');
  assert.equal(f.notifications.length,2);
  const other=ciFixture(t,{autoMerge:true});await other.settlement.receive(other.pp,other.result);other.store.updateTaskStatus(other.task.id,'cancelled');
  await other.watcher.poll(other.task.id);assert.equal(other.requests.length,0);assert.equal(other.store.getTask(other.task.id).status,'cancelled');
});

for(const mode of ['green','repair']) {
  test('server CI integration preserves the Issue until merge and validates '+mode+' delivery against the original base branch',async t=>{
    const oldToken=process.env.GITHUB_TOKEN;process.env.GITHUB_TOKEN='test-credential';
    t.after(()=>{if(oldToken===undefined)delete process.env.GITHUB_TOKEN;else process.env.GITHUB_TOKEN=oldToken;});
    const requests=[],notifications=[];let head=sha,red=mode==='repair',merged=false,closed=false;
    const app=createCloudServer({store:new NeraStore(':memory:'),memoryDir:dir(t),apiToken:'fixture',ciWatchEnabled:true,prAutoMerge:true,ciPollMs:0,
      gateRunner:{processIssue:async()=>({stage:'passed'})},fetchImpl:async(url,init={})=>{
        requests.push({url,...init});
        assert.equal(init.headers.Authorization,'Bearer test-credential');
        if(url.endsWith('/merge')){merged=true;return Response.json({merged:true,sha:head});}
        if(url.includes('/pulls/'))return Response.json({merged,state:merged?'closed':'open',head:{sha:head,ref:'existing-pr'},base:{repo:{full_name:'Fixture/board'},ref:'main'},mergeable:true});
        if(url.includes('/check-runs?'))return Response.json({check_runs:[{name:'unit',status:'completed',conclusion:red?'failure':'success'}]});
        if(url.includes('/status?'))return Response.json({state:'success',total_count:0,statuses:[]});
        if(url.includes('/comments?'))return Response.json([]);
        if(init.method==='PATCH') {
          const patch=JSON.parse(init.body);
          if(patch.state==='closed') {
            closed=true;
            app.issueIngress.handle('issues',{action:'closed',repository:{full_name:'Fixture/tasks'},issue:{...issue,state:'closed',state_reason:'completed'}},'auto-close-during-delivery');
          }
          return Response.json({});
        }
        return Response.json({labels:['ready-for-dev']});
      }});
    t.after(()=>app.stop());
    app.store.registerNodeToken({node_id:'desktop'});
    const ws=new EventEmitter();ws.readyState=1;ws.send=raw=>{const msg=JSON.parse(raw);if(msg.type==='task.notify')notifications.push(msg.payload);};
    app.wss.emit('connection',ws,{headers:{}},'desktop');
    ws.emit('message',Buffer.from(JSON.stringify({type:'node.heartbeat',os:'darwin',execution_ready:false,running_passports:[]})));
    const task=app.store.createTask({id:'gh_Fixture_tasks_42',source:'github_issue',external_ref:issue.html_url,target_repo:'Fixture/board',target_node:'local',base_branch:'main',title:'Fix board',body:'original',status:'running'});
    async function complete() {
      const pp=app.store.createPassport({task_id:task.id,node_id:'desktop',engine:'claude-p',model_group:'fixture',repo_url:'https://github.com/Fixture/board.git',base_branch:'main',status:'active'});
      ws.emit('message',Buffer.from(JSON.stringify({type:'task.result',task_id:task.id,passport_id:pp.id,status:'completed',exit_code:0,pr_url:prUrl,accept_report:'independent acceptance passed',
        acceptance:{verdict:'passed',reviewer:'independent',artifact:'accept.md',repo_url:'https://github.com/Fixture/board.git',commit:head,pr_url:prUrl,tests:[{command:'node --test',status:'passed'}]}})));
      await until(()=>app.store.getTask(task.id).status==='ci_watching');
      assert.equal(app.store.countActivePassportsForNode('desktop'),0);
    }
    await complete();assert.equal(closed,false);
    if(red) {
      await app.prCiWatcher.poll(task.id);assert.equal(app.store.getTask(task.id).status,'queued');
      assert.equal(app.store.getTask(task.id).base_branch,'main');assert.equal(closed,false);
      head='b'.repeat(40);red=false;await complete();
    }
    await app.prCiWatcher.poll(task.id);
    assert.equal(app.store.getTask(task.id).status,'done');assert.equal(merged,true);assert.equal(closed,true);
    assert.ok(notifications.some(n=>n.status==='done'));
    assert.equal(requests.filter(r=>r.method==='PUT').length,1);
  });
}
