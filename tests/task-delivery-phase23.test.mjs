import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { NeraStore } from '../cloud/db.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createTaskSettlement } from '../cloud/task-settlement.mjs';
import { assembleTaskContext } from '../cloud/task-context.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { captureTaskArtifacts } from '../local/task-artifacts.mjs';
import { queryRepository, gitRead } from '../local/repo-query.mjs';
import { createRepoCache } from '../cloud/repo-cache.mjs';
import { createLocalDaemon } from '../local/daemon.mjs';
import { startPassportRunner } from '../local/runner.mjs';

const sha = 'a'.repeat(40);
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-phase23-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir;
}
function repository(t) {
  const root = directory(t);
  git(root, 'init', '-b', 'main'); git(root, 'config', 'user.email', 'fixture@example.invalid'); git(root, 'config', 'user.name', 'Fixture');
  fs.writeFileSync(path.join(root, 'source.txt'), 'needle first\nsecond\nneedle third\n');
  for (const name of ['.env', '.env.local', 'a.pem', 'a.key', 'my-secret.txt', 'tokens.json', 'credentials.md']) fs.writeFileSync(path.join(root, name), 'needle forbidden secret');
  fs.symlinkSync('/etc/passwd', path.join(root, 'escape'));
  fs.symlinkSync('.env', path.join(root, 'alias'));
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'fixture');
  git(root, 'remote', 'add', 'origin', 'https://github.com/Fixture/board.git');
  return root;
}
async function until(predicate) {
  for (let i = 0; i < 400; i++) { const value = predicate(); if (value) return value; await delay(5); }
  assert.fail('phase23 fixture timeout');
}
function appFixture(t, extra = {}) {
  const app = createCloudServer({ store: new NeraStore(':memory:'), memoryDir: directory(t), apiToken: 'fixture',
    schedulerIntervalMs: 60000, lightWorkerHandler: async () => '完成', gateRunner: { processIssue: async () => ({stage:'passed'}) },
    fetchImpl: async () => assert.fail('unexpected network'), ...extra });
  let stopped; const stop = app.stop; app.stop = () => stopped ??= stop();
  t.after(() => app.stop()); return app;
}
async function rpc(app, name, args = {}, method = 'tools/call') {
  const req = Readable.from([Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { name, arguments: args } }))]);
  Object.assign(req, { method:'POST', url:'/mcp', headers:{ host:'fixture.invalid', authorization:'Bearer fixture' } });
  const res = new EventEmitter();
  Object.assign(res, { writeHead() {}, end(value) { this.body = JSON.parse(value); } });
  await app.server.listeners('request')[0](req, res); return res.body;
}
const content = response => JSON.parse(response.result.content[0].text);
function node(app, id = 'node', type = 'local', registered = true) {
  if (registered && !app.store.listRegisteredNodes().some(n => n.node_id === id)) app.store.registerNodeToken({node_id:id,node_type:type});
  const ws = new EventEmitter(), messages = [];
  ws.readyState = 1; ws.send = raw => messages.push(JSON.parse(raw));
  ws.close = () => { ws.readyState = 3; ws.emit('close'); };
  app.wss.emit('connection', ws, { headers:{'x-node-type':type} }, id);
  ws.emit('message', Buffer.from(JSON.stringify({type:'node.heartbeat',node_type:type,os:'darwin',execution_ready:false,running_passports:[]})));
  return { ws, messages, emit: message => ws.emit('message', Buffer.from(JSON.stringify(message))) };
}
function passport(store, taskId, extra = {}) {
  return store.createPassport({task_id:taskId,node_id:'node',engine:'claude-p',model_group:'fixture',...extra});
}

test('thread context patches merge pins and constraints, retain omitted fields and survive database reopen', t => {
  const dbPath = path.join(directory(t), 'state.db');
  let store = new NeraStore(dbPath);
  assert.equal(store.getThreadContext('thread'), null);
  store.upsertThreadContext('thread',{pinned_files:['src/a'],constraints:['no deploy'],notes:'first'});
  store.upsertThreadContext('thread',{pinned_files:['src/a','src/b'],constraints:['test'],active_branch:'fix',last_commit_sha:sha,last_changed_files:['src/a']});
  store.close(); store = new NeraStore(dbPath); t.after(() => store.close());
  const result = store.getThreadContext('thread');
  assert.deepEqual(result.pinned_files,['src/a','src/b']); assert.deepEqual(result.constraints,['no deploy','test']);
  assert.equal(result.notes,'first'); assert.equal(result.active_branch,'fix'); assert.equal(result.last_commit_sha,sha);
  assert.deepEqual(result.last_changed_files,['src/a']);
  const prompt = assembleTaskContext({id:'next',thread_id:'thread',source:'mailbox',title:'next',body:'continue'}, {store,repoRoot:directory(t),includePersona:false}).text;
  assert.match(prompt,/线程共享上下文（硬性约束与上轮现场）/); assert.match(prompt,/no deploy/); assert.match(prompt,new RegExp(sha));
});

test('send_to_nera validates context_patch before creating tasks and passes shared context into the worker prompt', async t => {
  const app = appFixture(t);
  for (const context_patch of [null, [], {notes:3}, {pinned_files:'file'}, {constraints:[false]}, {other:'field'}])
    assert.equal((await rpc(app,'send_to_nera',{content:'inspect',context_patch})).error.code,-32602);
  assert.equal(app.store.db.prepare('SELECT count(*) n FROM tasks').get().n,0);
  const local = node(app);
  local.emit({type:'node.heartbeat',os:'darwin',execution_ready:true,active_workers:0,max_workers:3,running_passports:[]});
  const receipt = content(await rpc(app,'send_to_nera',{thread_id:'thread',content:'read source code',target_node:'local',target_repo:'Fixture/board',context_patch:{pinned_files:['source.txt'],constraints:['no deploy'],notes:'review'}}));
  for (let i = 0; i < 40 && !local.messages.find(m => m.type === 'task.dispatch'); i++) await new Promise(r => setTimeout(r, 10));
  const dispatch = local.messages.find(m => m.type === 'task.dispatch');
  assert.ok(dispatch); assert.match(dispatch.passport.prompt,/source.txt/); assert.match(dispatch.passport.prompt,/no deploy/);
  assert.equal(app.store.getThreadContext(receipt.thread_id).notes,'review');
});

test('artifacts are durable before cleanup ACK, update thread context and stale passport results cannot overwrite them', async t => {
  const store = new NeraStore(':memory:'); t.after(() => store.close());
  const task = store.createTask({id:'artifact-task',source:'mailbox',thread_id:'thread',title:'fixture',body:'fixture'});
  const pp = passport(store,task.id), acks = [];
  const settlement = createTaskSettlement({store,memoryDir:directory(t),emitTelemetry:()=>{},sendToNode:(_id,message)=> {
    acks.push(message); assert.equal(store.getTaskArtifacts(task.id).commit_sha,sha);
    assert.equal(store.getThreadContext('thread').last_commit_sha,sha);
  }});
  t.after(() => settlement.stop());
  const artifacts = {branch:'fix',commit_sha:sha,changed_files:['source.txt'],diff_stat:'1 file changed',diff_text:'改'.repeat(40000),test_summary:[{command:'node --test',status:'passed'}]};
  await settlement.receive(pp,{status:'completed',exit_code:0,accept_report:'complete',artifacts});
  assert.equal(acks[0].cleanup,true); assert.ok(store.getTaskArtifacts(task.id).diff_truncated);
  assert.ok(Buffer.byteLength(store.getTaskArtifacts(task.id).diff_text)<=65536);
  store.updateTaskStatus(task.id,'queued'); const newer = passport(store,task.id);
  store.updateTaskStatus(task.id,'running');
  const newest = passport(store,task.id);
  await settlement.receive(newer,{status:'completed',exit_code:0,accept_report:'late',artifacts:{commit_sha:'b'.repeat(40)}});
  assert.equal(store.getTask(task.id).status,'running'); assert.equal(store.getPassport(newest.id).status,'issued');
  assert.equal(store.getTaskArtifacts(task.id).commit_sha,sha); assert.equal(acks.at(-1).cleanup,false);
});

test('get_task_artifacts paginates a UTF-8 diff in 12 KB pages, supports metadata/events, validates options and handles no git artifacts', async t => {
  const app = appFixture(t), task = app.store.createTask({source:'mailbox',title:'fixture',body:'fixture'});
  const text = '🙂abcdef'.repeat(6000);
  app.store.saveTaskArtifacts(task.id,{diff_text:text,changed_files:['file'],test_summary:'passed'});
  app.store.insertTelemetryEvent({task_id:task.id,layer:'core',module:'fixture',event:'done',status:'idle'});
  let offset=0, all='';
  do {
    const page=content(await rpc(app,'get_task_artifacts',{task_id:task.id,diff_offset:offset}));
    assert.ok(Buffer.byteLength(page.artifacts.diff_text)<=12288); all+=page.artifacts.diff_text;
    offset=page.artifacts.next_diff_offset;
  } while(offset!==null);
  assert.equal(all,text);
  const meta=content(await rpc(app,'get_task_artifacts',{task_id:task.id,include_diff:false,include_events:true}));
  assert.equal(meta.artifacts.diff_text,undefined); assert.equal(meta.events.length,1);
  for(const args of [{},{task_id:'missing'},{task_id:task.id,diff_offset:-1},{task_id:task.id,include_events:'true'}]) assert.equal((await rpc(app,'get_task_artifacts',args)).error.code,-32602);
  const empty=app.store.createTask({source:'mailbox',title:'host',body:'host'});
  assert.equal(content(await rpc(app,'get_task_artifacts',{task_id:empty.id})).artifacts,null);
});

test('git artifact capture preserves committed and dirty file changes and caps large diffs before cleanup', t => {
  const root=repository(t), base=git(root,'rev-parse','HEAD');
  fs.appendFileSync(path.join(root,'source.txt'),'committed\n'); git(root,'add','source.txt'); git(root,'commit','-qm','change');
  fs.appendFileSync(path.join(root,'source.txt'),'dirty\n'); fs.writeFileSync(path.join(root,'new.txt'),'new');
  const artifacts=captureTaskArtifacts(root,{baseCommit:base,testSummary:'test passed'});
  assert.equal(artifacts.branch,'main'); assert.equal(artifacts.commit_sha,git(root,'rev-parse','HEAD'));
  assert.deepEqual(artifacts.changed_files.sort(),['new.txt','source.txt']);
  assert.match(artifacts.diff_text,/committed/); assert.match(artifacts.diff_text,/dirty/); assert.equal(artifacts.test_summary,'test passed');
  fs.appendFileSync(path.join(root,'source.txt'),'x'.repeat(100000));
  assert.equal(captureTaskArtifacts(root,{baseCommit:base}).diff_truncated,true);
  assert.equal(captureTaskArtifacts(directory(t)),null);
});

test('repo read/search return immutable commit provenance and respect line, glob, match and byte limits', async t => {
  const root=repository(t), commit=git(root,'rev-parse','HEAD');
  const found=await queryRepository(root,'repo_search',{query:'needle',glob:'**/*.txt'});
  assert.equal(found.commit_sha,commit); assert.deepEqual(found.matches.map(m=>m.line),[1,3]);
  assert.ok(found.matches.every(m=>m.path==='source.txt'));
  const read=await queryRepository(root,'repo_read',{path:'source.txt',start_line:2,end_line:2});
  assert.equal(read.content,'second'); assert.equal(read.commit_sha,commit);
  fs.writeFileSync(path.join(root,'source.txt'),'modified locally');
  assert.match((await queryRepository(root,'repo_read',{path:'source.txt'})).content,/needle first/);
  fs.writeFileSync(path.join(root,'huge.txt'),Array.from({length:1000},()=> 'needle '+'字'.repeat(300)).join('\n'));
  git(root,'add','huge.txt'); git(root,'commit','-qm','huge');
  const big=await queryRepository(root,'repo_read',{path:'huge.txt',start_line:1,end_line:400});
  assert.ok(Buffer.byteLength(JSON.stringify(big))<=24576); assert.ok(big.content.split('\n').length<=400); assert.equal(big.truncated,true);
  const search=await queryRepository(root,'repo_search',{query:'needle',max_results:100});
  assert.ok(Buffer.byteLength(JSON.stringify(search))<=8192); assert.equal(search.truncated,true);
  assert.equal((await queryRepository(root,'repo_search',{query:'needle',max_results:1})).matches.length,1);
});

for(const blocked of ['../source.txt','src/../source.txt','/etc/passwd','C:\\file.txt','C:/file.txt','\\\\host\\file','.git/config','.GIT/config','.env','.env.local','a.pem','a.key','my-secret.txt','tokens.json','credentials.md','escape','alias']) {
  test('repo_read blocks escaping, symlink or secret path '+blocked,async t=>{
    const root=repository(t);
    await assert.rejects(queryRepository(root,'repo_read',{path:blocked}),/repo_path_forbidden/);
  });
}
test('repo query rejects unsafe refs and excessive ranges and filters a tracked file replaced with an escaping symlink', async t=>{
  const root=repository(t);
  for(const ref of ['--exec','../main','HEAD:path','main~1','main;echo']) await assert.rejects(queryRepository(root,'repo_read',{path:'source.txt',ref}),/invalid_repo_ref/);
  for(const range of [{start_line:0},{start_line:2,end_line:1},{start_line:1,end_line:401}]) await assert.rejects(queryRepository(root,'repo_read',{path:'source.txt',...range}),/invalid_line_range/);
  await assert.rejects(queryRepository(root,'repo_search',{query:'needle',glob:'../*'}),/repo_path_forbidden/);
  fs.unlinkSync(path.join(root,'source.txt')); fs.symlinkSync('/etc/passwd',path.join(root,'source.txt'));
  await assert.rejects(queryRepository(root,'repo_read',{path:'source.txt'}),/repo_path_forbidden/);
  assert.deepEqual((await queryRepository(root,'repo_search',{query:'needle'})).matches,[]);
});

test('read-only cloud cache serializes fetches, uses fixed git argv, throttles for 60 seconds and reports commit SHA',async t=>{
  const source=repository(t),cacheDir=directory(t),calls=[]; let now=0;
  const cache=createRepoCache({cacheDir,nowFn:()=>now,getToken:async()=> 'credential',git:async(root,args,options)=>{
    calls.push(args);
    if(args[0]==='fetch') {
      assert.equal(args[1],'--depth=1'); assert.equal(args[3],'https://github.com/Fixture/board.git');
      assert.ok(options.env.GIT_CONFIG_VALUE_0.startsWith('AUTHORIZATION: basic '));
      return gitRead(root,args.map((arg,i)=>i===3?source:arg),options);
    }
    return gitRead(root,args,options);
  }});
  const [read,found]=await Promise.all([cache.query('repo_read',{target_repo:'Fixture/board',path:'source.txt'}),cache.query('repo_search',{target_repo:'Fixture/board',query:'needle'})]);
  assert.equal(read.commit_sha,found.commit_sha); assert.equal(calls.filter(a=>a[0]==='fetch').length,1);
  now=60000; await cache.query('repo_read',{target_repo:'Fixture/board',path:'source.txt',ref:'main'});
  assert.equal(calls.filter(a=>a[0]==='fetch').length,2);
  assert.equal((await cache.query('repo_read',{target_repo:'Fixture/board',path:'source.txt'})).commit_sha,read.commit_sha);
  await assert.rejects(cache.query('repo_read',{target_repo:'../../etc',path:'source.txt'}),/invalid_target_repo/);
});

test('runner snapshots its real worktree before cleanup and host/skipWorktree execution has no git artifacts',async t=>{
  const root=repository(t),workspace=directory(t),base=git(root,'rev-parse','HEAD');
  const spawnImpl=(_command,_args,{cwd})=>{
    const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();
    child.stdin.end=()=>setImmediate(()=>{
      if(fs.existsSync(path.join(cwd,'source.txt')))fs.appendFileSync(path.join(cwd,'source.txt'),'runner changed\n');
      child.stdout.emit('data',Buffer.from(JSON.stringify({type:'result',result:'Ran verification'})));child.emit('close',0);
    });return child;
  };
  const runner=startPassportRunner({id:'artifact-runner',task_id:'artifact-runner',repo_url:root,github_token:'fixture',base_commit:base,base_branch:'main',worktree_branch:'nera/artifact-runner',prompt:'fixture'},
    {workspaceRoot:workspace,spawnImpl});
  const result=await runner.promise;
  assert.equal(result.status,'completed',result.accept_report);assert.equal(result.artifacts.branch,'nera/artifact-runner');assert.equal(result.artifacts.commit_sha,base);
  assert.match(result.artifacts.diff_text,/runner changed/);assert.match(result.artifacts.test_summary.reported_summary,/verification/);
  assert.ok(fs.existsSync(runner.getCleanupRecord().worktree_dir));
  assert.equal(runner.cleanup(),false); // dirty evidence remains protected
  for(const extra of [{workspace_mode:'host'},{skipWorktree:true}]) {
    const host=startPassportRunner({id:'no-git-'+Object.keys(extra)[0],task_id:'no-git',github_token:'fixture',prompt:'fixture',...extra},{workspaceRoot:directory(t),spawnImpl,...extra});
    assert.equal((await host.promise).artifacts,undefined);
  }
});

test('escaped JSON text is truncated within repo_read byte budget and cache symlink escapes are rejected',async t=>{
  const root=repository(t);fs.writeFileSync(path.join(root,'quoted.txt'),'"\\\t'.repeat(15000));git(root,'add','quoted.txt');git(root,'commit','-qm','quotes');
  const read=await queryRepository(root,'repo_read',{path:'quoted.txt'});assert.equal(read.truncated,true);assert.ok(Buffer.byteLength(JSON.stringify(read))<=24576);
  const cacheDir=directory(t);fs.mkdirSync(path.join(cacheDir,'fixture'));fs.symlinkSync(root,path.join(cacheDir,'fixture','board'));
  const cache=createRepoCache({cacheDir,git:()=>assert.fail('escaped cache must not execute git')});
  await assert.rejects(cache.query('repo_read',{target_repo:'Fixture/board',path:'source.txt'}),/repo_cache_path_forbidden/);
});

test('MCP exposes three read-only tools and authenticates/validates optional local filesystem RPCs',async t=>{
  const app=appFixture(t,{fsQueryTimeoutMs:200});
  const tools=(await rpc(app,null,{},'tools/list')).result.tools;
  for(const name of ['get_task_artifacts','repo_read','repo_search']) assert.equal(tools.find(t=>t.name===name).annotations.readOnlyHint,true);
  const a=node(app,'A'),b=node(app,'B');
  const pending=rpc(app,'repo_read',{target_repo:'Fixture/board',path:'source.txt',node_id:'A'});
  const query=await until(()=>a.messages.find(m=>m.type==='rpc.fs_query'));
  b.emit({type:'rpc.fs_result',request_id:query.request_id,result:{commit_sha:sha,path:'source.txt',content:'forged'}});
  assert.equal(app.fsQueries.size,1);
  a.emit({type:'rpc.fs_result',request_id:query.request_id,result:{commit_sha:sha,path:'source.txt',content:'actual'}});
  assert.equal(content(await pending).content,'actual'); assert.equal(app.fsQueries.size,0);
  node(app,'cloud','cloud-worker'); node(app,'unregistered','local',false);
  for(const node_id of ['cloud','unregistered','offline']) assert.match((await rpc(app,'repo_read',{target_repo:'Fixture/board',path:'source.txt',node_id})).error.message,/local_node_unavailable/);
  assert.match((await rpc(app,'repo_read',{target_repo:'Fixture/board',path:'.env',node_id:'A'})).error.message,/repo_path_forbidden/);
});

for(const reason of ['timeout','disconnect','replacement','stop']) {
  test('rpc.fs_query releases its timeout and pending entry on '+reason,async t=>{
    const app=appFixture(t,{fsQueryTimeoutMs:30}),local=node(app);
    const pending=rpc(app,'repo_search',{target_repo:'Fixture/board',query:'needle',node_id:'node'});
    await until(()=>app.fsQueries.size===1);
    if(reason==='disconnect')local.ws.close();
    else if(reason==='replacement')node(app);
    else if(reason==='stop')await app.stop();
    const result=await pending; assert.ok(result.error); assert.equal(app.fsQueries.size,0);
    assert.match(result.error.message,/fs_query_timeout|local_node_disconnected|local_node_reconnected|control_plane_stopped/);
  });
}

test('real daemon serves bounded read-only fs RPCs from its configured repository without taking a worker slot',async t=>{
  const root=repository(t),app=appFixture(t);
  const registered=app.store.registerNodeToken({node_id:'daemon'});
  const {port}=await app.start(0);
  const daemon=createLocalDaemon({nodeId:'daemon',nodeSecret:registered.token,workDir:root,
    cloudWsUrl:'ws://127.0.0.1:'+port+'/ws/node',heartbeatIntervalMs:60000,idleDetector:async()=>0,
    runnerFactory:()=>assert.fail('read-only query dispatched worker')});
  t.after(()=>daemon.stop());daemon.start();
  await until(()=>app.getNodesSnapshot().find(n=>n.node_id==='daemon'&&n.online));
  const read=content(await rpc(app,'repo_read',{target_repo:'Fixture/board',path:'source.txt',node_id:'daemon'}));
  assert.match(read.content,/needle/);assert.equal(read.commit_sha,git(root,'rev-parse','HEAD'));assert.equal(daemon.getActiveCount(),0);
  const search=content(await rpc(app,'repo_search',{target_repo:'Fixture/board',query:'needle',node_id:'daemon'}));
  assert.ok(search.matches.every(m=>m.path==='source.txt'));
});

test('issuing a new passport revokes all issued/active predecessors atomically and aborts orphan node workers',async t=>{
  const app=appFixture(t), local=node(app);
  const task=app.store.createTask({source:'mailbox',title:'fixture',body:'fixture'});
  const first=passport(app.store,task.id); app.store.updatePassportStatus(first.id,'active');
  const second=passport(app.store,task.id);
  assert.equal(app.store.getPassport(first.id).status,'revoked');
  assert.ok(local.messages.some(m=>m.type==='task.abort'&&m.passport_id===first.id));
  assert.equal(app.store.countActivePassportsForNode('node'),1);
  assert.throws(()=>passport(app.store,task.id,{id:second.id}),/UNIQUE/);
  assert.equal(app.store.getPassport(second.id).status,'issued');
});

test('scheduler clears a queued task orphan reservation before redispatch on a capacity-one node',async t=>{
  const store=new NeraStore(':memory:');t.after(()=>store.close());
  const task=store.createTask({source:'mailbox',title:'read code',body:'read source code',target_node:'local'}),old=passport(store,task.id),sent=[];
  const scheduler=createScheduler({store,lightWorker:{},getNodes:()=>[{node_id:'node',online:true,last_seen:Date.now(),max_workers:1,active_workers:0}],sendToNode:(_id,msg)=>{sent.push(msg);return true;}});
  await scheduler.tick();
  assert.equal(store.getPassport(old.id).status,'revoked');assert.equal(sent[0].type,'task.abort');assert.ok(sent.find(m=>m.type==='task.dispatch'));
});
