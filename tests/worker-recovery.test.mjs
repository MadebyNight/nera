import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter,once } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { startPassportRunner,writeWorktreeHooks,reclaimWorktree,buildClaudePrompt } from '../local/runner.mjs';
import { createLocalDaemon,checkExecutionTools } from '../local/daemon.mjs';
import { getIdleSeconds } from '../local/idle-detector.mjs';
import { createWatchdog } from '../cloud/watchdog.mjs';
import { stageNodeUpdate,superviseNode,readNodeStatus,NODE_MODULES,checkpointInstalledNode,adoptNodeLauncher } from '../local/watchdog.mjs';

function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'nera-recovery-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
const git=(dir,...args)=>execFileSync('git',args,{cwd:dir,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
function makeRepo(root,owner) {
  const dir=path.join(root,owner,'board');fs.mkdirSync(dir,{recursive:true});
  git(dir,'init','-q','-b','develop');
  git(dir,'config','user.name','test');git(dir,'config','user.email','review@example.invalid');
  fs.writeFileSync(path.join(dir,'tag'),owner); git(dir,'add','tag');git(dir,'-c','commit.gpgsign=false','commit','-qm','base');return dir;
}
function fakeCli(onPrompt) {
  return (cmd,args,details)=>{
    const child=new EventEmitter();
    child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.stdin=new EventEmitter();
    child.stdin.end=text=>{setImmediate(()=>{
      const output=onPrompt(text,details);
      child.stdout.emit('data',Buffer.from(JSON.stringify({type:'result',result:output})));
      child.emit('close',0);
    });};return child;
  };
}
const passport=(id,repo,extra={})=>({id,task_id:id,repo_url:repo,github_token:'local-fixture',worktree_branch:'nera/'+id,prompt:'board',model_group:'group/demo',...extra});
async function wait(predicate,ms=4000) {
  const due=Date.now()+ms; while(!predicate()){if(Date.now()>due)throw Error('timeout');await delay(15);}
}
test('F02/F03/F12 separate origins, pinned base, independent reviewer and ownership-preserving cleanup',async t=>{
  const dir=fixture(t), client=path.join(dir,'nodes');
  const alpha=makeRepo(dir,'alpha'),beta=makeRepo(dir,'beta');
  for(const [repo,name] of [[alpha,'alpha'],[beta,'beta']]) {
    const pp=passport(name,repo,{requires_acceptance:true,base_commit:git(repo,'rev-parse','HEAD')});
    const steps=[];let selected;
    const runner=startPassportRunner(pp,{workspaceRoot:client,onStarted:d=>{selected=d;},spawnImpl:fakeCli((message,{cwd})=>{
      const actual=fs.readFileSync(path.join(cwd,'tag'),'utf8');assert.equal(actual,name);steps.push(message);
      if(steps.length===2)fs.writeFileSync(path.join(cwd,'accept.md'),JSON.stringify({verdict:'passed',passport_id:pp.id,tests:[{command:'node --test',status:'passed'}]}));
      return 'https://github.com/example/board/pull/5';
    })});
    const got=await runner.promise;assert.equal(got.status,'completed',got.accept_report);assert.equal(steps.length,2);
    assert.equal(got.acceptance.reviewer,'independent');assert.equal(got.acceptance.verdict,'passed');assert.equal(got.acceptance.commit,pp.base_commit);
    assert.equal(selected.actual_base_commit,pp.base_commit);assert.equal(selected.base_branch,'develop');
    const owner=runner.getCleanupRecord();assert.equal(reclaimWorktree(owner),true);assert.equal(fs.existsSync(owner.worktree_dir),false);
    // A conflict with a branch we did not create must preserve its commit.
    git(owner.repo_dir,'branch',pp.worktree_branch,pp.base_commit);
    const conflict=startPassportRunner({...pp,id:name+'-again'},{workspaceRoot:client});const failed=await conflict.promise;
    assert.equal(failed.status,'failed');assert.equal(git(owner.repo_dir,'rev-parse',pp.worktree_branch),pp.base_commit);
  }
});
test('F03 missing independent test artifact cannot pass',async t=>{
  const root=fixture(t),repo=makeRepo(root,'test');
  const runner=startPassportRunner(passport('accept-fails',repo,{requires_acceptance:true}),{workspaceRoot:path.join(root,'n'),spawnImpl:fakeCli(()=> 'https://github.com/example/board/pull/1')});
  const result=await runner.promise;assert.equal(result.status,'failed');assert.equal(result.acceptance.verdict,'failed');assert.equal(result.acceptance.tests.length,0);
});
test('F13 persisted cleanup receipt survives node restart and validates unchanged worktree ownership',async t=>{
  const root=fixture(t), repo=makeRepo(root,'test'),outbox=path.join(root,'pending.json');
  const wss=new WebSocketServer({host:'127.0.0.1',port:0});await once(wss,'listening');let connections=0,results=0,worktree;
  wss.on('connection',socket=>{const n=++connections;
    socket.on('message',raw=>{const msg=JSON.parse(raw);if(msg.type==='task.result'){results++;if(n>1)socket.send(JSON.stringify({type:'task.result.ack',passport_id:msg.passport_id,cleanup:true}));}});
    if(n===1)socket.send(JSON.stringify({type:'task.dispatch',passport:passport('pp-clean',repo)}));
  });
  const options={nodeId:'fixture',cloudWsUrl:'ws://127.0.0.1:'+wss.address().port+'/ws/node',workDir:path.join(root,'client'),outboxFile:outbox,heartbeatIntervalMs:500,idleDetector:async()=>0,
    runnerFactory:(pp,opts)=>startPassportRunner(pp,{...opts,spawnImpl:fakeCli((_,{cwd})=>{worktree=cwd;return 'success';})})};
  const old=createLocalDaemon(options);const resumed=createLocalDaemon(options);t.after(async()=>{old.stop();resumed.stop();for(const c of wss.clients)c.terminate();await new Promise(r=>wss.close(r));});
  old.start();await wait(()=>results===1);assert.ok(fs.existsSync(worktree));old.stop();resumed.start();await wait(()=>results===2 && !fs.existsSync(worktree));
  assert.deepEqual(JSON.parse(fs.readFileSync(outbox)),[]);
});
test('F32 HTTP 503 handshake reconnects, F06 pending result retries without disconnect',async t=>{
  const server=http.createServer();const wss=new WebSocketServer({noServer:true});let attempts=0,reports=0;
  server.on('upgrade',(r,s,h)=>{if(++attempts===1){s.end('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');return;}wss.handleUpgrade(r,s,h,ws=>wss.emit('connection',ws));});
  wss.on('connection',socket=>{socket.on('message',raw=>{const b=JSON.parse(raw);if(b.type==='task.result' && ++reports===2)socket.send(JSON.stringify({type:'task.result.ack',passport_id:b.passport_id,cleanup:true}));});
    socket.send(JSON.stringify({type:'task.dispatch',passport:{id:'p',task_id:'t'}}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  const daemon=createLocalDaemon({nodeId:'demo',nodeSecret:'fixture',cloudWsUrl:'ws://127.0.0.1:'+server.address().port+'/ws/node',heartbeatIntervalMs:50,idleDetector:async()=>0,
    runnerFactory:()=>({promise:Promise.resolve({task_id:'t',passport_id:'p',status:'completed',exit_code:0}),abort(){}})});
  t.after(async()=>{daemon.stop();for(const c of wss.clients)c.terminate();wss.close();server.closeAllConnections();await new Promise(r=>server.close(r));});
  daemon.start();await wait(()=>reports===2&&daemon.getPendingOutboxCount()===0);assert.equal(attempts,2);
});
test('F33/F35/F40 Linux local and headless idle, real tool readiness, existing hook preservation',async t=>{
  assert.equal(await getIdleSeconds('linux',async(c,args)=>({stdout:c==='cat'?'1200.10 80.22':'\n'})),1200);
  assert.equal(await getIdleSeconds('linux',async(c,args)=>({stdout:args[0]==='list-sessions'?'1 1 demo seat0 tty1':'Type=wayland\nRemote=no\nIdleHint=no\n'})),0);
  const info=await checkExecutionTools({...process.env,NERA_CLAUDE_BIN:path.join(fixture(t),'absent')});assert.equal(info.execution_ready,false);assert.deepEqual(info.missing_tools,['claude']);
  const root=fixture(t);fs.mkdirSync(path.join(root,'.claude'));const settings=path.join(root,'.claude/settings.local.json');fs.writeFileSync(settings,JSON.stringify({hooks:{PostToolUse:[{hooks:[{type:'command',command:'custom'}]}]}}));
  writeWorktreeHooks(root);writeWorktreeHooks(root);assert.deepEqual(JSON.parse(fs.readFileSync(settings)).hooks.PostToolUse.map(g=>g.hooks[0].command==='custom'),[true,false]);
});
test('F05 verified file baseline restores dirty deployed source including the previous working version; DB survives rollback',async t=>{
  const root=makeRepo(fixture(t),'service'),script=path.join(root,'cloud','server.mjs');fs.mkdirSync(path.dirname(script));fs.writeFileSync(script,'good deployed source');
  const checkpoint=path.join(root,'state','checkpoint');const config={repoRoot:root,entryScript:script,lastGoodFile:checkpoint,skipGitPull:true,probeIntervalMs:10,probeWindowMs:25,
    spawnImpl:()=>{const c=new EventEmitter();c.kill=()=>{c.killed=true;};return c;}};
  const good=createWatchdog({...config,probeFn:async()=>true});const accepted=await good.deployAndVerify();assert.equal(accepted.rolledBack,false);good.stop();
  fs.writeFileSync(script,'new broken source');const db=path.join(root,'cloud','data','production.db');fs.mkdirSync(path.dirname(db),{recursive:true});fs.writeFileSync(db,'new user data');
  const bad=createWatchdog({...config,probeFn:async()=>false});const outcome=await bad.startSupervisor();assert.equal(outcome.rolledBack,true);assert.equal(fs.readFileSync(script,'utf8'),'good deployed source');assert.equal(fs.readFileSync(db,'utf8'),'new user data');bad.stop();
});
test('F14 download manifest checks each file; bad packaged candidate switches back to previous verified release',async t=>{
  const root=fixture(t);const source=Object.fromEntries(NODE_MODULES.map(name=>[name,'// '+name]));let damaged=false;
  const downloader=async url=>url.endsWith('manifest.json')?Response.json({sha256:Object.fromEntries(Object.entries(source).map(([n,v])=>[n,crypto.createHash('sha256').update(v).digest('hex')]))}):new Response(damaged?'invalid':source[url.split('/').at(-1)]);
  const stable=await stageNodeUpdate(root,'http://fixture.test',downloader);fs.writeFileSync(path.join(root,'verified.json'),JSON.stringify({version:stable}));source['daemon.mjs']='// new candidate';damaged=true;
  await assert.rejects(stageNodeUpdate(root,'http://fixture.test',downloader),/hash_mismatch/);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'candidate.json'))).version,stable);
  damaged=false;const bad=await stageNodeUpdate(root,'http://fixture.test',downloader);const started=[],stop=new AbortController();
  await superviseNode(root,{signal:stop.signal,intervalMs:5,spawnImpl:(_program,args)=>{
    const child=new EventEmitter();child.kill=()=>{child.emit('exit',0)};started.push(path.basename(path.dirname(args[0])));
    if(started.length===1)setImmediate(()=>child.emit('exit',1));else setImmediate(()=>stop.abort());return child;
  }});
  assert.deepEqual(started,[bad,stable]);assert.equal(JSON.parse(fs.readFileSync(path.join(root,'candidate.json'))).version,stable);
  const statusFile=path.join(root,'custom-status');fs.writeFileSync(statusFile,JSON.stringify({connected:true,last_heartbeat_at:Date.now(),execution_ready:true}));
  assert.equal(readNodeStatus({NERA_LOCAL_STATUS_FILE:statusFile}).connected,true);
});
test('F36 uninstall acknowledges completed local action, reports failure and permits retry on the same connection',async t=>{
  const server=new WebSocketServer({host:'127.0.0.1',port:0});await once(server,'listening');
  let client,attempts=0;const acknowledgements=[];
  server.on('connection',ws=>{client=ws;ws.on('message',raw=>{const msg=JSON.parse(raw);if(msg.type==='node.uninstall.ack')acknowledgements.push(msg);});});
  const daemon=createLocalDaemon({nodeId:'local',cloudWsUrl:'ws://127.0.0.1:'+server.address().port,heartbeatIntervalMs:100,
    idleDetector:async()=>0,runnerFactory:()=>{},uninstallHandler:async()=>{attempts++;await delay(60);if(attempts===1)throw Error('service manager temporarily busy');}});
  t.after(async()=>{daemon.stop();for(const ws of server.clients)ws.terminate();await new Promise(r=>server.close(r));});
  daemon.start();await wait(()=>Boolean(client));
  const send=()=>client.send(JSON.stringify({type:'node.uninstall',request_id:'remove-1'}));send();await delay(15);assert.equal(acknowledgements.length,0);
  await wait(()=>acknowledgements.length===1);assert.equal(acknowledgements[0].ok,false);send();await wait(()=>acknowledgements.length===2);
  assert.deepEqual(acknowledgements[1],{type:'node.uninstall.ack',node_id:'local',request_id:'remove-1',ok:true});
});

test('adopting a pre-supervisor node snapshots actual bytes and preserves existing account, launcher environment and known-good pointer',async t=>{
  const base=fixture(t),root=path.join(base,'node with spaces');fs.mkdirSync(root);
  for (const name of NODE_MODULES.filter(n=>n!=='watchdog.mjs')) fs.writeFileSync(path.join(root,name),'// old '+name);
  const launcher=path.join(root,process.platform==='win32'?'run-daemon.ps1':'start.sh');
  const before='export CUSTOM_PROXY=preserved\nexec "/absolute/node" "'+path.join(root,'daemon.mjs')+'"\n';
  fs.writeFileSync(launcher,before,{mode:0o755});
  const status=path.join(base,'status.json');
  const env={NERA_LOCAL_STATUS_FILE:status,NERA_NODE_ID:'MAC-MAIN'};
  const writeStatus=id=>fs.writeFileSync(status,JSON.stringify({node_id:id,connected:true,last_heartbeat_at:Date.now(),active_workers:0,pending_outbox:0}));
  writeStatus('ANOTHER');
  assert.throws(()=>checkpointInstalledNode(root,root,env),/identity/);
  writeStatus('MAC-MAIN');
  const first=checkpointInstalledNode(root,root,env),initial=fs.readFileSync(path.join(root,'verified.json'),'utf8');
  fs.writeFileSync(path.join(root,'daemon.mjs'),'// changed after snapshot');
  assert.equal(fs.readFileSync(path.join(root,'releases',first,'daemon.mjs'),'utf8'),'// old daemon.mjs');
  const source=Object.fromEntries(NODE_MODULES.map(n=>[n,'// candidate '+n]));
  const manifest=Object.fromEntries(Object.entries(source).map(([n,v])=>[n,crypto.createHash('sha256').update(v).digest('hex')]));
  const fetcher=async url=>url.endsWith('manifest.json')?Response.json({sha256:manifest}):new Response(source[url.split('/').at(-1)]);
  await assert.rejects(stageNodeUpdate(root,'http://fixture.invalid',async url=>url.endsWith('manifest.json')?Response.json({sha256:manifest}):new Response('partial')),/hash_mismatch/);
  assert.equal(fs.readFileSync(launcher,'utf8'),before);assert.equal(fs.existsSync(path.join(root,'candidate.json')),false);
  const next=await stageNodeUpdate(root,'http://fixture.invalid',fetcher);
  assert.equal(checkpointInstalledNode(root,root,env),first);
  assert.equal(fs.readFileSync(path.join(root,'verified.json'),'utf8'),initial);
  assert.ok(adoptNodeLauncher(root,launcher));assert.equal(adoptNodeLauncher(root,launcher),false);
  assert.ok(fs.readFileSync(launcher,'utf8').includes('CUSTOM_PROXY=preserved'));
  assert.equal(fs.readFileSync(path.join(root,'launcher-before-supervisor'+path.extname(launcher)),'utf8'),before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root,'candidate.json'))).version,next);
  const stop=new AbortController();const chosen=[];
  await superviseNode(root,{signal:stop.signal,intervalMs:5,spawnImpl:(_cmd,args)=>{const c=new EventEmitter();c.kill=()=>c.emit('exit',0);chosen.push(path.basename(path.dirname(args[0])));setImmediate(()=>chosen.length===1?c.emit('exit',1):stop.abort());return c;}});
  assert.deepEqual(chosen,[next,first]);assert.equal(JSON.parse(fs.readFileSync(path.join(root,'candidate.json'))).version,first);
});
test('on first upgrade a legacy result is replayed even when an empty durable outbox already exists',async t=>{
  const base=fixture(t),legacy=path.join(base,'tmp-outbox.json'),outbox=path.join(base,'new-outbox.json');
  const result={type:'task.result',passport_id:'historical-p',task_id:'historical-t',status:'completed',exit_code:0};
  fs.writeFileSync(legacy,JSON.stringify([result]));fs.writeFileSync(outbox,'[]');
  const wss=new WebSocketServer({host:'127.0.0.1',port:0});await once(wss,'listening');const received=[];
  wss.on('connection',socket=>{socket.on('message',raw=>{const m=JSON.parse(raw);if(m.type==='task.result'){received.push(m);socket.send(JSON.stringify({type:'task.result.ack',passport_id:m.passport_id}));}});});
  const daemon=createLocalDaemon({nodeId:'old-account',cloudWsUrl:'ws://127.0.0.1:'+wss.address().port,runnerFactory:()=>{},idleDetector:async()=>0,outboxFile:outbox,legacyOutboxFile:legacy});
  t.after(async()=>{daemon.stop();for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));});
  daemon.start();await wait(()=>received.length && !daemon.getPendingOutboxCount());
  assert.deepEqual(received,[result]);assert.deepEqual(JSON.parse(fs.readFileSync(outbox)),[]);
  assert.ok(fs.readdirSync(base).some(n=>n.startsWith('tmp-outbox.json.migrated-')));
});
test('single-agent acceptance disallows team tools and triggers bounded in-place rework on structured failure',async t=>{
  const teamPrompt=buildClaudePrompt({engine:'claude-team',prompt:'fix bug'});
  assert.equal(teamPrompt.includes('`accept`'),false);
  const root=fixture(t),repo=makeRepo(root,'rework');
  const pp=passport('rework-pp',repo,{requires_acceptance:true,base_commit:git(repo,'rev-parse','HEAD')});
  const calls=[];
  const spawnImpl=(_cmd,args,opts)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    let msg='';child.stdin.on('data',c=>{msg+=c.toString();});
    child.stdin.on('end',()=>{
      calls.push({args,env:opts.env,cwd:opts.cwd,msg});
      const step=calls.length;
      if(step===1){
        child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'sess-dev-1234',result:'https://github.com/example/board/pull/9'})+'\n');
      }else if(step===2){
        fs.writeFileSync(path.join(opts.cwd,'accept.md'),'```json\n'+JSON.stringify({verdict:'failed',passport_id:pp.id,tests:[{command:'node --test',status:'failed'}]})+'\n```');
        child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'failed defect X'})+'\n');
      }else if(step===3){
        child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'sess-dev-1234',result:'fixed defect X'})+'\n');
      }else{
        fs.writeFileSync(path.join(opts.cwd,'accept.md'),'```json\n'+JSON.stringify({verdict:'passed',passport_id:pp.id,tests:[{command:'node --test',status:'passed'}]})+'\n```');
        child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'passed'})+'\n');
      }
      setImmediate(()=>child.emit('close',0));
    });
    return child;
  };
  const runner=startPassportRunner(pp,{workspaceRoot:path.join(root,'n'),spawnImpl});
  const got=await runner.promise;
  assert.equal(got.status,'completed',`calls=${calls.length} accept_report=${got.accept_report}`);assert.equal(got.acceptance.verdict,'passed');assert.equal(calls.length,4);
  assert.equal(calls[1].env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS,'0');
  assert.ok(calls[1].args.includes('--disallowedTools'));
  assert.ok(calls[2].args.includes('--resume'));assert.ok(calls[2].args.includes('sess-dev-1234'));
  assert.equal(calls[2].cwd,calls[0].cwd);
  assert.ok(calls[2].msg.includes('In-Place Rework #1'));
});
test('acceptance rejects tracked edits, policy denials, and falls back cleanly on missing resume session',async t=>{
  const root=fixture(t),repo=makeRepo(root,'guard');
  // 1) Acceptance editing tracked file without committing must fail
  const dirtyPp=passport('dirty-accept',repo,{requires_acceptance:true,base_commit:git(repo,'rev-parse','HEAD')});
  let step=0;
  const dirtyRunner=startPassportRunner(dirtyPp,{workspaceRoot:path.join(root,'n1'),spawnImpl:(_c,_a,opts)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.stdin.resume();
    child.stdin.on('end',()=>{
      step++;
      if(step===1){child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'https://github.com/example/board/pull/10'})+'\n');}
      else{fs.writeFileSync(path.join(opts.cwd,'tag'),'tampered');fs.writeFileSync(path.join(opts.cwd,'accept.md'),JSON.stringify({verdict:'passed',passport_id:dirtyPp.id,tests:[{command:'node --test',status:'passed'}]}));child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'passed'})+'\n');}
      setImmediate(()=>child.emit('close',0));
    });
    return child;
  }});
  const dirtyRes=await dirtyRunner.promise;assert.equal(dirtyRes.status,'failed');assert.equal(dirtyRes.acceptance.verdict,'failed');

  // 2) Missing resume session falls back with Brief, and final accept_report drops old failure text
  const fbPp=passport('resume-fallback',repo,{requires_acceptance:true,base_commit:git(repo,'rev-parse','HEAD'),prompt:'fix F1 cleanly'});
  const fbCalls=[];
  const fbRunner=startPassportRunner(fbPp,{workspaceRoot:path.join(root,'n2'),spawnImpl:(_c,args,opts)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    let msg='';child.stdin.on('data',c=>{msg+=c.toString();});
    child.stdin.on('end',()=>{
      fbCalls.push({args,msg});const n=fbCalls.length;
      if(n===1){child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'missing-sess-123',result:'测试失败：F1'})+'\n');setImmediate(()=>child.emit('close',0));}
      else if(n===2){fs.writeFileSync(path.join(opts.cwd,'accept.md'),JSON.stringify({verdict:'failed',passport_id:fbPp.id,tests:[{command:'node --test',status:'failed'}]}));child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'failed F1'})+'\n');setImmediate(()=>child.emit('close',0));}
      else if(n===3){child.stderr.end('No conversation found with session ID: missing-sess-123');child.stdout.end('');setImmediate(()=>child.emit('close',1));}
      else if(n===4){child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'fixed F1'})+'\n');setImmediate(()=>child.emit('close',0));}
      else{fs.writeFileSync(path.join(opts.cwd,'accept.md'),JSON.stringify({verdict:'passed',passport_id:fbPp.id,tests:[{command:'node --test',status:'passed'}]}));child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'all passed'})+'\n');setImmediate(()=>child.emit('close',0));}
    });
    return child;
  }});
  const fbRes=await fbRunner.promise;assert.equal(fbRes.status,'completed');assert.equal(fbCalls.length,5);
  assert.ok(fbCalls[3].msg.includes('fix F1 cleanly'));assert.equal(fbCalls[3].args.includes('--resume'),false);
  assert.equal(fbRes.accept_report,'all passed');

  // 3) Acceptance explicit is_error=true with exit=0 must fail without triggering rework
  const errPp=passport('err-accept',repo,{requires_acceptance:true,base_commit:git(repo,'rev-parse','HEAD')});
  let errCalls=0;
  const errRunner=startPassportRunner(errPp,{workspaceRoot:path.join(root,'n3'),spawnImpl:(_c,_a,opts)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.stdin.resume();
    child.stdin.on('end',()=>{
      errCalls++;
      if(errCalls===1){child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'https://github.com/example/board/pull/11'})+'\n');}
      else{fs.writeFileSync(path.join(opts.cwd,'accept.md'),JSON.stringify({verdict:'failed',passport_id:errPp.id,tests:[{command:'node --test',status:'failed'}]}));child.stdout.end(JSON.stringify({type:'result',subtype:'error_during_execution',is_error:true,result:'boom'})+'\n');}
      setImmediate(()=>child.emit('close',0));
    });
    return child;
  }});
  const errRes=await errRunner.promise;assert.equal(errRes.status,'failed');assert.equal(errCalls,2);

  // 4) Acceptance writing untracked probe script (.cache/probe.mjs) must fail
  const probePp=passport('probe-accept',repo,{requires_acceptance:true,base_commit:git(repo,'rev-parse','HEAD')});
  let probeCalls=0;
  const probeRunner=startPassportRunner(probePp,{workspaceRoot:path.join(root,'n4'),spawnImpl:(_c,_a,opts)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    child.stdin.resume();
    child.stdin.on('end',()=>{
      probeCalls++;
      if(probeCalls===1){child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'https://github.com/example/board/pull/12'})+'\n');}
      else{fs.mkdirSync(path.join(opts.cwd,'.cache'),{recursive:true});fs.writeFileSync(path.join(opts.cwd,'.cache/probe.mjs'),'// probe');fs.writeFileSync(path.join(opts.cwd,'accept.md'),JSON.stringify({verdict:'passed',passport_id:probePp.id,tests:[{command:'node --test',status:'passed'}]}));child.stdout.end(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'passed'})+'\n');}
      setImmediate(()=>child.emit('close',0));
    });
    return child;
  }});
  const probeRes=await probeRunner.promise;assert.equal(probeRes.status,'failed');
});
