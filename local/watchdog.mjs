import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

const dir = path.dirname(fileURLToPath(import.meta.url));
export const NODE_MODULES = ['daemon.mjs','runner.mjs','claude-hooks.mjs','idle-detector.mjs','device-control.mjs','watchdog.mjs','repo-query.mjs','task-artifacts.mjs'];
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
function readJson(file) { try { return JSON.parse(fs.readFileSync(file,'utf8')); } catch { return null; } }
function syncDirectory(folder) {
  if (process.platform === 'win32') return;
  const fd = fs.openSync(folder,'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function atomicWrite(file, bytes, mode=0o600) {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const temp = file + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temp,'wx',mode);
  try { fs.writeFileSync(fd,bytes); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(temp,file); syncDirectory(path.dirname(file)); }
  finally { if(fs.existsSync(temp))fs.unlinkSync(temp); }
}

function writeJson(file,data) { atomicWrite(file,JSON.stringify(data)); }

function pinnedRelease(root,version) {
  if (!/^[a-f0-9]{64}$/.test(version || '')) return false;
  const release=path.join(root,'releases',version);
  const manifest=readJson(path.join(release,'manifest.json'));
  if (!manifest?.sha256) return false;
  // Verified releases from before an optional module was added remain valid.
  // Their own manifest pins the exact immutable module set and hash order.
  const files=NODE_MODULES.filter(n => Object.hasOwn(manifest.sha256,n) && (manifest.legacy !== true || n!=='watchdog.mjs'));
  if(!['daemon.mjs','runner.mjs','idle-detector.mjs','claude-hooks.mjs'].every(n=>files.includes(n))) return false;
  return digest(files.map(n=>n+' '+manifest.sha256[n]).join('\n'))===version && files.every(name=>{
    try {return digest(fs.readFileSync(path.join(release,name)))===manifest.sha256[name];} catch{return false;}
  });
}

export async function runningWorkerEvidence(nodeId, pid, source, api, apiToken, fetchImpl=fetch) {
  if (process.platform!=='linux' || !Number.isInteger(pid) || pid<=0) throw Error('worker_process_not_identified');
  const args = fs.readFileSync('/proc/'+pid+'/cmdline').toString().split('\0');
  if (!args.some(arg=>path.isAbsolute(arg) && path.resolve(arg)===path.join(path.resolve(source),'daemon.mjs'))) throw Error('worker_entry_mismatch');
  const env = fs.readFileSync('/proc/'+pid+'/environ').toString().split('\0');
  if (!env.includes('NERA_NODE_ID='+nodeId)) throw Error('worker_process_identity_mismatch');
  const response = await fetchImpl(new URL('/api/console/snapshot',api),{headers:{Authorization:'Bearer '+apiToken},signal:AbortSignal.timeout(4000)});
  if(!response.ok) throw Error('cloud_snapshot_http_'+response.status);
  const snap=await response.json();const device=snap.nodes?.find(n=>n.node_id===nodeId);
  if(!device?.online || !Number.isFinite(device.last_seen) || Date.now()-device.last_seen>30000 || Date.now()<device.last_seen-1000) throw Error('cloud_heartbeat_unverified');
  if(device.occupied_workers || device.active_workers || device.running_passports?.length)throw Error('node_busy_before_upgrade');
  return {node_id:nodeId,connected:true,last_heartbeat_at:device.last_seen,active_workers:0,pending_outbox:0};
}

export function checkpointInstalledNode(root,source,env=process.env,observation) {
  const verified=path.join(root,'verified.json');
  const old=readJson(verified);
  if (old?.version && pinnedRelease(root,old.version)) return old.version;
  if (old && old.version!=='legacy') throw Error('existing_verified_checkpoint_corrupt');
  const status=observation || readNodeStatus(env);
  if (!status.connected || !env.NERA_NODE_ID || status.node_id!==env.NERA_NODE_ID) throw Error('legacy_online_identity_unverified');
  if (status.active_workers || status.pending_outbox) throw Error('node_busy_before_upgrade');
  const files=NODE_MODULES.filter(name=>name!=='watchdog.mjs' && fs.existsSync(path.join(source,name)));
  if (!['daemon.mjs','runner.mjs','idle-detector.mjs','claude-hooks.mjs'].every(n=>files.includes(n))) throw Error('incomplete_legacy_release');
  const bytes = Object.fromEntries(files.map(name=>[name,fs.readFileSync(path.join(source,name))]));
  const hashes=Object.fromEntries(files.map(name=>[name,digest(bytes[name])]));
  const version=digest(files.map(name=>name+' '+hashes[name]).join('\n'));
  const releases=path.join(root,'releases');
  fs.mkdirSync(releases,{recursive:true});
  const destination=path.join(releases,version);
  if (!pinnedRelease(root,version)) {
    if(fs.existsSync(destination)) throw Error('legacy_release_directory_corrupt');
    const stage=fs.mkdtempSync(path.join(releases,'baseline-'));
    try {
      for (const name of files) atomicWrite(path.join(stage,name),bytes[name]);
      writeJson(path.join(stage,'manifest.json'),{legacy:true,sha256:hashes});
      fs.renameSync(stage,destination); syncDirectory(releases);
    } finally {if(fs.existsSync(stage))fs.rmSync(stage,{recursive:true,force:true});}
  }
  writeJson(verified,{version,verified_at:Date.now(),node_id:status.node_id,source:'running_legacy'});
  return version;
}

export function adoptNodeLauncher(root,launcher,bootstrap= fileURLToPath(import.meta.url)) {
  const ext=path.extname(launcher).toLowerCase();
  const watchdog=path.join(root,'watchdog.mjs');
  const old=fs.readFileSync(launcher);
  const text=old.toString('utf8');
  const match=text.match(/(["'])([^"'\r\n]*[\\/]daemon\.mjs)\1/g) || [];
  if (text.includes(watchdog) && text.includes('--supervise')) return false;
  if (match.length!==1 || !['.sh','.ps1'].includes(ext)) throw Error('unsupported_launcher_shape');
  const installFile=readJson(path.join(root,'verified.json'));
  if (!pinnedRelease(root,installFile?.version)) throw Error('cannot_switch_without_verified_checkpoint');
  const source=path.join(root,'launcher-before-supervisor'+ext);
  if(!fs.existsSync(source)) atomicWrite(source,old,fs.statSync(launcher).mode&0o777);
  if(!fs.existsSync(watchdog)) atomicWrite(watchdog,fs.readFileSync(bootstrap));
  const quote=match[0][0];
  const change=quote+watchdog+quote+' --supervise';
  atomicWrite(launcher,text.replace(match[0],()=>change),fs.statSync(launcher).mode&0o777);
  return true;
}

export async function stageNodeUpdate(root,baseUrl,fetchImpl=fetch) {
  const base=baseUrl.replace(/\/$/,'') + '/nera-node/';
  const response=await fetchImpl(base+'manifest.json',{signal:AbortSignal.timeout(10000)});
  if (!response.ok) throw Error('node_manifest_http_' + response.status);
  const manifest=(await response.json()).sha256;
  if (!manifest || !NODE_MODULES.every(n=>typeof manifest[n]==='string' && /^[a-f0-9]{64}$/.test(manifest[n]))) throw Error('invalid_node_manifest');
  const version=digest(NODE_MODULES.map(n=>n+' '+manifest[n]).join('\n'));
  const release=path.join(root,'releases',version);
  if (fs.existsSync(path.join(root,'daemon.mjs')) && !pinnedRelease(root,readJson(path.join(root,'verified.json'))?.version)) checkpointInstalledNode(root,root);
  const valid = NODE_MODULES.every(n=>{try{return digest(fs.readFileSync(path.join(release,n)))===manifest[n];}catch{return false;}});
  if (!valid) {
    fs.mkdirSync(path.dirname(release),{recursive:true});
    const staged=fs.mkdtempSync(path.join(path.dirname(release),'incoming-'));
    try {
      for (const name of NODE_MODULES) {
        const download=await fetchImpl(base+name,{signal:AbortSignal.timeout(15000)});
        if (!download.ok) throw Error('node_download_' + name + '_' + download.status);
        const bytes=Buffer.from(await download.arrayBuffer());
        if(digest(bytes)!==manifest[name]) throw Error('node_hash_mismatch_' + name);
        atomicWrite(path.join(staged,name),bytes);
      }
      writeJson(path.join(staged,'manifest.json'),{sha256:manifest});
      if (fs.existsSync(release)) throw Error('existing_node_release_corrupt');
      fs.renameSync(staged,release);
      syncDirectory(path.dirname(release));
    } finally { if(fs.existsSync(staged))fs.rmSync(staged,{recursive:true,force:true}); }
  }
  writeJson(path.join(root,'update-source.json'),{origin:new URL(baseUrl).origin});
  writeJson(path.join(root,'candidate.json'),{version});
  return version;
}

export function readNodeStatus(env=process.env) {
  const persistent=env.NERA_NODE_DIR && path.join(env.NERA_NODE_DIR,'node-status.json');
  const file=env.NERA_LOCAL_STATUS_FILE || (persistent && fs.existsSync(persistent) ? persistent : path.join(os.tmpdir(),'nera-local-daemon-status.json'));
  const state=readJson(file);
  const age=Date.now()-Number(state?.last_heartbeat_at);
  const fresh=Boolean(state?.connected && age>=-1000 && age<=30000);
  return {status_file:file, node_id:state?.node_id || null, connected:fresh, execution_ready:state?.execution_ready ?? null, missing_tools:state?.missing_tools || [],
    instance_id:state?.instance_id || null, update_protocol:state?.update_protocol || 0, update_draining:Boolean(state?.update_draining),
    last_heartbeat_at:state?.last_heartbeat_at || null, active_workers:state?.active_workers || 0, pending_outbox:state?.pending_outbox || 0};
}

export async function drainNodeForUpdate(child, { instanceId, timeoutMs = 30000, signal } = {}) {
  if (typeof child?.send !== 'function' || child.connected === false || !instanceId) return false;
  const requestId = crypto.randomUUID();
  const deadline = Date.now() + Math.min(Math.max(1, Number(timeoutMs) || 30000), 30000);
  const send = type => child.send({ type, request_id: requestId }, () => {});
  const exchange = (type, expected) => new Promise(resolve => {
    const finish = message => {
      clearTimeout(timer);
      child.off('message', onMessage); child.off('exit', onExit); child.off('error', onExit);
      signal?.removeEventListener('abort', onExit);
      resolve(message);
    };
    const onMessage = message => {
      if (message?.request_id === requestId && message.instance_id === instanceId && [expected, 'node.update.busy'].includes(message.type)) finish(message);
    };
    const onExit = () => finish(null);
    const timer = setTimeout(onExit, Math.max(1, deadline - Date.now()));
    child.on('message', onMessage); child.once('exit', onExit); child.once('error', onExit);
    if (signal?.aborted) { finish(null); return; }
    signal?.addEventListener('abort', onExit, { once: true });
    try { send(type); } catch { finish(null); }
  });
  const drained = await exchange('node.update.prepare', 'node.update.drained');
  if (drained?.type === 'node.update.drained') {
    const committed = await exchange('node.update.commit', 'node.update.committed');
    if (committed?.type === 'node.update.committed') return true;
  }
  try { send('node.update.resume'); } catch {}
  return false;
}

export async function superviseNode(root,options={}) {
  const env = options.env ?? process.env;
  const stableFile=path.join(root,'verified.json');
  let pending=readJson(path.join(root,'candidate.json'))?.version;
  let stable=readJson(stableFile)?.version;
  const marker=v=>typeof v==='string' && /^[a-f0-9]{64}$/.test(v);
  const releaseDir=v=>v==='legacy'?root:path.join(root,'releases',v);
  let running=false,child,exited,stopped=false;
  const drain = async (ms=30000) => { const until=Date.now()+ms; while(running && Date.now()<until) await delay(25); };
  const stop=()=>{ stopped=true; if(running)child.kill('SIGTERM'); };
  options.signal?.addEventListener('abort',stop,{once:true});
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
  try {
    for (;;) {
      let version=marker(pending)?pending:stable;
      if(!marker(version) && version!=='legacy') version='legacy';
      try {
        if(version!=='legacy' && !pinnedRelease(root,version)) throw Error('node_release_hash_mismatch');
      } catch(error) {
        if (stable && stable!==version) { pending=stable; writeJson(path.join(root,'candidate.json'),{version:stable}); continue; }
        throw error;
      }
      const statusFile=env.NERA_LOCAL_STATUS_FILE || path.join(root,'node-status.json');
      const started=Date.now();
      let lastUpdateCheck=started;
      child=(options.spawnImpl || spawn)(process.execPath,[path.join(releaseDir(version),'daemon.mjs')],{cwd:root,stdio:['inherit','inherit','inherit','ipc'],env:{...env,NERA_NODE_DIR:root,NERA_SUPERVISOR_PID:String(process.pid),NERA_LOCAL_STATUS_FILE:statusFile}});
      running=true;exited=false;
      child.once('error',()=>{exited=true;running=false;});
      child.once('exit',()=>{exited=true;running=false;});
      let validSince=0;
      let stagedRevision=null;
      for (;;) {
        if(stopped) { await drain(); if(running)child.kill('SIGKILL'); return; }
        const status=readNodeStatus({...env,NERA_LOCAL_STATUS_FILE:statusFile});
        const healthy=!exited && status.connected && status.last_heartbeat_at >= started && (!env.NERA_NODE_ID || status.node_id===env.NERA_NODE_ID);
        if(healthy && !validSince)validSince=Date.now();
        if(!healthy)validSince=0;
        const provisional=stable!==version;
        const updateOrigin=env.NERA_BASE_URL || readJson(path.join(root,'update-source.json'))?.origin || env.NERA_LOCAL_CONTROL_ORIGIN;
        const idle=healthy && !status.active_workers && !status.pending_outbox;
        if (!provisional && idle && updateOrigin && Date.now()-lastUpdateCheck >= (options.updateIntervalMs ?? 3600000)) {
          lastUpdateCheck=Date.now();
          try {
            const revision=await stageNodeUpdate(root,updateOrigin,options.fetchImpl || fetch);
            if (revision!==version) stagedRevision=revision;
          } catch(error) { console.error('[nera-node] update check:',error.message); }
        }
        if (stagedRevision && !stopped && !exited) {
          // Downloads run with the old daemon online. Re-read state, then ask that
          // exact process to close intake and drain every result before switching.
          const current=readNodeStatus({...env,NERA_LOCAL_STATUS_FILE:statusFile});
          if(current.connected && current.last_heartbeat_at>=started && (!env.NERA_NODE_ID || current.node_id===env.NERA_NODE_ID) && !current.active_workers && !current.pending_outbox
            && current.update_protocol>=1 && current.instance_id
            && await drainNodeForUpdate(child,{instanceId:current.instance_id,timeoutMs:options.updateDrainTimeoutMs ?? 30000,signal:options.signal})) {
            if(stopped)return;
            pending=stagedRevision;
            const closed=once(child,'exit').catch(()=>{}); child.kill('SIGTERM'); await Promise.race([closed,drain(2500)]);
            if(running)child.kill('SIGKILL');
            break;
          }
        }
        if(provisional && validSince && Date.now()-validSince >= (options.verifyWindowMs ?? 60000)) {
          writeJson(stableFile,{version,verified_at:Date.now()}); stable=version;
        }
        if(exited || (provisional && Date.now()-started > (options.candidateTimeoutMs ?? 90000) && !healthy)) {
          if(running) { const closed=once(child,'exit').catch(()=>{}); child.kill('SIGTERM'); await Promise.race([closed,drain(2500)]); if(running)child.kill('SIGKILL'); }
          if(provisional && stable) { pending=stable; writeJson(path.join(root,'candidate.json'),{version:stable}); }
          else if (provisional && !stable) throw Error('no_verified_node_release');
          if(stopped)return;
          await delay(options.intervalMs || 1000); break;
        }
        await delay(options.intervalMs || 1000);
      }
    }
  } finally { options.signal?.removeEventListener('abort',stop); process.off('SIGINT',stop); process.off('SIGTERM',stop); }
}

async function uninstall(root,requestId) {
  const { WebSocket }=await import('ws');
  const env=process.env, home=os.homedir();
  const node=env.NERA_NODE_ID || os.hostname();
  const ws=new WebSocket(env.NERA_CLOUD_WS_URL,{headers:{'X-Node-Id':node, Authorization:'Bearer '+(env.NERA_NODE_SECRET || '')},handshakeTimeout:10000});
  await once(ws,'open');
  // Older nodes may still have a live socket. This connection only delivers the uninstall receipt.
  ws.on('error',()=>{});
  async function ack(ok,error) {
    await new Promise((resolve,reject)=>ws.send(JSON.stringify({type:'node.uninstall.ack',node_id:node,request_id:requestId,ok,...(error?{error}:{})}),err=>err?reject(err):resolve()));
    ws.close();
  }
  const run=(command,args)=>{const res=spawnSync(command,args,{encoding:'utf8',timeout:10000,windowsHide:true});if(res.status!==0)throw Error(command + ': ' + (res.stderr || res.error || res.status));};
  try {
    if(process.platform==='darwin'){
      const plist=path.join(home,'Library','LaunchAgents','top.madebynight.nera-node.plist');
      if(fs.existsSync(plist)){run('launchctl',['unload','-w',plist]);fs.unlinkSync(plist);}
    } else if(process.platform==='win32'){
      if(spawnSync('schtasks',['/Query','/TN','NeraNodeDaemon'],{windowsHide:true}).status===0) run('schtasks',['/Delete','/TN','NeraNodeDaemon','/F']);
      if(env.NERA_SUPERVISOR_PID)spawnSync('taskkill',['/PID',env.NERA_SUPERVISOR_PID,'/T','/F'],{windowsHide:true});
      if(env.NERA_DAEMON_PID)spawnSync('taskkill',['/PID',env.NERA_DAEMON_PID,'/F'],{windowsHide:true});
    } else {
      const mode=readJson(path.join(root,'service-mode.json'))?.mode;
      for(const [unit,args] of [[path.join(home,'.config/systemd/user/nera-node.service'),['--user']],['/etc/systemd/system/nera-node.service',[]]]) {
        if(!fs.existsSync(unit)||!fs.readFileSync(unit,'utf8').includes(root + '/start.sh'))continue;
        if(!args.length && process.getuid?.()!==0) continue;
        run('systemctl',[...args,'disable','--now','nera-node']);
        // Keep this detached acknowledger alive when the parent unit stops.
        fs.unlinkSync(unit);run('systemctl',[...args,'daemon-reload']);
      }
      if(mode==='nohup' || env.NERA_DAEMON_PID)try{process.kill(Number(env.NERA_DAEMON_PID),'SIGTERM');}catch{}
    }
    if(env.NERA_SUPERVISOR_PID)try{process.kill(Number(env.NERA_SUPERVISOR_PID),'SIGTERM');}catch{}
    if(env.NERA_DAEMON_PID)try{process.kill(Number(env.NERA_DAEMON_PID),'SIGTERM');}catch{}
    for(const file of [path.join(home,'.local','bin','nera-node'), path.join(home,'.config','nera','node-settings.json'),path.join(home,'.config','nera','node-status.json'),path.join(home,'.config','nera','local-daemon.env')]) fs.rmSync(file,{force:true});
    fs.rmSync(root,{recursive:true,force:true});
    await ack(true);
  } catch(error) {await ack(false,error.message);}
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const command=process.argv[2];
  const root=path.resolve(process.env.NERA_NODE_DIR || (command==='--uninstall' ? path.join(os.homedir(),'.nera-node') : dir));
  try {
    if(command==='--checkpoint-installed') {
      const source=process.argv[3] || root, pid=Number(process.env.NERA_LEGACY_PID || 0);
      const verifiedState=pid ? await runningWorkerEvidence(process.env.NERA_NODE_ID,pid,source,process.env.NERA_CLOUD_URL,process.env.NERA_API_TOKEN) : null;
      console.log('verified=' + checkpointInstalledNode(root,source,process.env,verifiedState));
    }
    else if(command==='--adopt') {
      const origin=process.argv[3] || process.env.NERA_BASE_URL || process.env.NERA_LOCAL_CONTROL_ORIGIN;
      const launcher=process.argv[4];
      if(!origin || !launcher) throw Error('usage: --adopt BASE_URL EXISTING_LAUNCHER [SOURCE_DIR]');
      const state=readNodeStatus();
      if(!state.connected || state.node_id!==process.env.NERA_NODE_ID) throw Error('node_online_identity_unverified');
      if(state.active_workers || state.pending_outbox)throw Error('node_busy_before_upgrade');
      checkpointInstalledNode(root,process.argv[5] || root);
      const version=await stageNodeUpdate(root,origin);
      // The legacy launcher and service identity are kept intact; only the process entry changes.
      adoptNodeLauncher(root,launcher);
      console.log('staged=' + version);
    }
    else if(command==='--update') await stageNodeUpdate(root,process.argv[3] || process.env.NERA_BASE_URL || readJson(path.join(root,'update-source.json'))?.origin || process.env.NERA_LOCAL_CONTROL_ORIGIN);
    else if(command==='--status') {const status=readNodeStatus();console.log(JSON.stringify(status));process.exitCode=status.connected && status.execution_ready!==false?0:1;}
    else if(command==='--uninstall') await uninstall(root,process.argv[3]);
    else await superviseNode(root);
  } catch(error) {console.error('[nera-node]',error.message);process.exitCode=1;}
}
