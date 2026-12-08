import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createNeraProxy } from '../gateway/nera-proxy.mjs';

test('F45-F48 accurate HTTP outcomes, gzip body, upstream provenance and persistent final usage recovery',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'nera-gateway-check-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const upstream=http.createServer((req,res)=>{
    if(req.url.endsWith('/busy')){res.writeHead(503,{'Content-Type':'application/json'});res.end('{"error":"busy"}');return;}
    if(req.url.endsWith('/sse')){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write('data: {"type":"message_start","message":{"model":"real","usage":{"input_tokens":5}}}\n\n');res.end('data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n');return;}
    res.writeHead(200,{'Content-Type':'application/json','Content-Encoding':'gzip','X-Magpie-Provider':'example','X-Magpie-Fallback':'true'});
    res.end(zlib.gzipSync(JSON.stringify({model:'real',usage:{input_tokens:5,output_tokens:3}})));
  });upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  t.after(async()=>{upstream.closeAllConnections();await new Promise(r=>upstream.close(r));});
  const observed=[];let down=false;
  const options={spoolDir:root,retryIntervalMs:60000,upstreamUrl:'http://127.0.0.1:'+upstream.address().port,cloudUrl:'http://fixture.invalid',
    fetchImpl:async(url,req)=>{
      if(url.includes('/api/passports/'))return Response.json({status:'active',expires_at:Date.now()+10000,max_tokens:1000,used_tokens:0,task_id:'t'});
      if(url.includes('/api/telemetry/ingest')){const msg=JSON.parse(req.body);if(down && msg.event!=='model_routed')return new Response(null,{status:503});observed.push(msg);return new Response(null,{status:204});}
      return fetch(url,req);
    }};
  const first=createNeraProxy(options);const {port}=await first.start(0);const send=(kind)=>fetch('http://127.0.0.1:'+port+'/v1/'+kind,{method:'POST',headers:{'X-Nera-Passport-Id':'p','X-Nera-Task-Id':'t','X-Request-Id':kind},body:'{}'});
  let r=await send('gzip');assert.equal(r.headers.get('content-encoding'),null);assert.equal((await r.json()).model,'real');
  let event=observed.at(-1);assert.deepEqual([event.event,event.payload.provider,event.payload.fallback,event.payload.total_tokens],['completed','example',true,8]);
  r=await send('busy');assert.equal(r.status,503);await r.json();event=observed.at(-1);assert.deepEqual([event.event,event.status,event.payload.http_status],['error','error',503]);
  down=true;r=await send('sse');assert.match(await r.text(),/message_delta/);const files=fs.readdirSync(root);assert.equal(files.length,1);
  const stored=JSON.parse(fs.readFileSync(path.join(root,files[0])));assert.equal(stored.payload.total_tokens,8);assert.equal(stored.payload.request_id,'sse');
  assert.equal(stored.payload.provider,null);assert.equal(stored.payload.fallback,null);await first.stop();
  down=false;const next=createNeraProxy(options);await next.start(0);await next.replay();await next.stop();assert.deepEqual(fs.readdirSync(root),[]);
  assert.equal(observed.filter(x=>x.event==='completed' && x.payload.request_id==='sse').length,1);
});