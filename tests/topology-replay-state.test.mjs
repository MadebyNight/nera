import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { renderTopologyHtml } from '../cloud/topology-page.mjs';

const script = [...renderTopologyHtml().matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].at(-1)[1];
function loadReplay() {
  const names = ['parsePayload', 'executionNodeId', 'resolveLocalNodeId', 'resolveEventNodeId',
    'orderTaskFlowEvents', 'taskFlowHops', 'edgeLogSteps', 'buildTaskUsedSet', 'buildFlowEdgesFromEvents', 'taskEdgeAppearance',
    'stopReplay', 'playTaskFlow', 'placeEdgeCounts', 'traceViewChanged', 'renderLiveTrace'];
  let now = 0, nextTimer = 0;
  const timers = new Map(), frames = [], settlements = [];
  const ctx = vm.createContext({
    NODE_NAMES: {'group/coding-fast': 'Fast', 'group/coding-heavy': 'Heavy'}, nodes: [],
    selectedTaskId: '', selectedEdge: null, replayCtrl: null, taskLayout: null, taskSelectionVersion: 0,
    speedIdx: 0, SPEED_PRESETS: [{ms: 1000}, {ms: 500}],
    reduceMotion: {matches: false}, performance: {now: () => now},
    setTimeout(fn, ms) { const id = ++nextTimer; timers.set(id, {fn, at: now + ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    syncExecutionDeviceNodes() {}, prepareTaskLayout() {}, updateReplayButtons() {},
    renderTrace(trace) { settlements.push(trace); },
    applyNodes(_nodes, _labels, _dimmed, edges) { frames.push(Array.from(edges, e => ({...e}))); }
  });
  for (const name of names) {
    const start = script.indexOf('      function ' + name + '(');
    const end = script.indexOf('\n      }\n', start);
    assert.notEqual(start, -1, name);
    vm.runInContext(script.slice(start, end + 8), ctx);
  }
  const advance = (ms) => {
    const end = now + ms;
    while (timers.size) {
      const [id, next] = [...timers.entries()].sort((a,b) => a[1].at-b[1].at)[0];
      if (next.at > end) break;
      now = next.at; timers.delete(id); next.fn();
    }
    now = end;
  };
  return {ctx, frames, settlements, advance};
}
function fixture() {
  const seq = [
    ['core', 'mcp-ingress', 'activated'],
    ['protocol', 'passport-p', 'activated'],
    ['gateway', 'nera-proxy', 'model_routed'],
    ['execution', 'LINUX-NODE', 'error'],
    ['execution', 'LINUX-NODE', 'completed'],
    ['gateway', 'nera-proxy', 'model_routed'],
    ['execution', 'LINUX-NODE', 'completed'],
    ['gateway', 'nera-proxy', 'completed'],
    ['delivery', 'mailbox-inbox', 'completed']
  ];
  return { task: {id: 'test', status: 'done'}, passport: {id:'pp', node_id:'LINUX-NODE', model_group:'group/coding-fast'},
    events: seq.map(([layer,module,event], i)=>({layer,module,event,ts:i+1,passport_id:'pp',status:event==='error'?'error':'idle',
      ...(layer==='gateway'?{payload:{model_group:'group/coding-fast'}}:{})})) };
}
function byDirection(edges, from, to) { return edges.find(e=>e.from===from && e.to===to); }
function isFlowing(ctx, edge) { return ctx.taskEdgeAppearance(edge).cls.split(/\s+/).includes('is-flowing'); }

test('the complete directed route counts revisits and preserves errors past a successful retry', () => {
  const {ctx}=loadReplay(), trace=fixture();
  const edges=ctx.buildFlowEdgesFromEvents(trace.events,trace.task,trace.passport);
  assert.equal(edges.length,5);
  const outbound=byDirection(edges,'group/coding-fast','local-node-LINUX-NODE');
  const returning=byDirection(edges,'local-node-LINUX-NODE','group/coding-fast');
  assert.deepEqual([outbound.count,outbound.state,outbound.reverse,outbound.errors],[2,'error',false,1]);
  assert.deepEqual([returning.count,returning.state,returning.reverse,returning.errors],[2,'visited',true,0]);
  assert.ok(edges.every(e=>!e.current));
  assert.ok(edges.every(e=>e.count>0 && isFlowing(ctx,e)), 'every completed direction keeps flowing');
  assert.match(ctx.taskEdgeAppearance(outbound).cls,/is-error/);
  assert.equal(ctx.taskEdgeAppearance(outbound).markerId,'arrow-task-error');
  assert.equal(ctx.taskEdgeAppearance(returning).markerId,'arrow-task-reverse');
  assert.equal(edges.some(e=>e.to==='github-pr'),false);
});

test('all and only the true edges remain present while a single current hop is highlighted', () => {
  const {ctx}=loadReplay(),t=fixture(), a='group/coding-fast', b='local-node-LINUX-NODE';
  const full=ctx.buildFlowEdgesFromEvents(t.events,t.task,t.passport);
  const first=ctx.buildFlowEdgesFromEvents(t.events,t.task,t.passport,0);
  assert.ok(first.every(e=>e.state==='upcoming' && e.count===0 && !e.current));
  const failure=ctx.buildFlowEdgesFromEvents(t.events,t.task,t.passport,3);
  const returned=ctx.buildFlowEdgesFromEvents(t.events,t.task,t.passport,4);
  const retry=ctx.buildFlowEdgesFromEvents(t.events,t.task,t.passport,5);
  const projection=x=>Array.from(x,e=>e.from+'|'+e.to);
  assert.deepEqual(projection(failure),projection(full)); assert.deepEqual(projection(retry),projection(full));
  assert.equal(failure.filter(e=>e.current).length,1);
  const failed=byDirection(failure,a,b);
  assert.equal(failed.state,'error'); assert.equal(failed.count,1); assert.equal(failed.current,true);
  const quiet=byDirection(returned,a,b);
  assert.equal(quiet.state,'trail'); assert.equal(quiet.current,false); assert.equal(quiet.errors,1);
  assert.equal(byDirection(returned,b,a).current,true);assert.equal(ctx.taskEdgeAppearance(byDirection(returned,b,a)).markerId,'arrow-task-reverse-step');
  assert.equal(byDirection(retry,a,b).count,2);assert.equal(byDirection(retry,a,b).state,'active');
  assert.equal(byDirection(retry,a,b).errors,1);assert.equal(ctx.taskEdgeAppearance(byDirection(retry,a,b)).markerId,'arrow-task-step');
  assert.ok(retry.every(e=>e.current||['trail','upcoming'].includes(e.state)));
});

test('every replay frame flows only along its current evidenced direction', () => {
  const {ctx}=loadReplay(), trace=fixture();
  const hops=ctx.taskFlowHops(trace.events,trace.task,trace.passport);
  const route=Array.from(ctx.buildFlowEdgesFromEvents(trace.events,trace.task,trace.passport),e=>[e.from,e.to]);
  for (let frame=0;frame<hops.length;frame++) {
    const edges=ctx.buildFlowEdgesFromEvents(trace.events,trace.task,trace.passport,frame,hops);
    const flowing=Array.from(edges).filter(e=>isFlowing(ctx,e));
    const hop=hops[frame];
    assert.deepEqual(Array.from(edges,e=>[e.from,e.to]),route,'complete route at frame '+frame);
    assert.deepEqual(flowing.map(e=>[e.from,e.to]),hop.from?[[hop.from,hop.node]]:[],'flow direction at frame '+frame);
    assert.ok(flowing.every(e=>e.current && e.count>0),'flow requires current evidence at frame '+frame);
    assert.ok(Array.from(edges).filter(e=>e.state==='trail' || e.count===0).every(e=>!isFlowing(ctx,e)),
      'past and future directions stay static at frame '+frame);
  }
});

test('zero-count directions stay static even with completed, error or current appearances', () => {
  const {ctx}=loadReplay();
  for (const [state,current] of [['upcoming',false],['visited',false],['error',false],['active',true],['error',true]]) {
    const edge={from:'runner',to:'gateway',state,current,count:0,reverse:true,errors:state==='error'?1:0};
    assert.equal(isFlowing(ctx,edge),false,state+' current='+current);
  }
});

test('a failed return stays red ahead of return and current colors, then flows in the complete route', () => {
  const {ctx}=loadReplay(), trace=fixture();
  trace.events[5]={...trace.events[5],status:'error'};
  const from='local-node-LINUX-NODE', to='group/coding-fast';
  const failedReturn=byDirection(ctx.buildFlowEdgesFromEvents(trace.events,trace.task,trace.passport,4),from,to);
  assert.equal(failedReturn.reverse,true);
  assert.equal(failedReturn.current,true);
  assert.equal(isFlowing(ctx,failedReturn),true);
  assert.equal(ctx.taskEdgeAppearance(failedReturn).markerId,'arrow-task-error');
  const trail=byDirection(ctx.buildFlowEdgesFromEvents(trace.events,trace.task,trace.passport,5),from,to);
  assert.equal(trail.state,'trail');
  assert.equal(isFlowing(ctx,trail),false);
  assert.equal(ctx.taskEdgeAppearance(trail).markerId,'arrow-task-error');
  const complete=byDirection(ctx.buildFlowEdgesFromEvents(trace.events,trace.task,trace.passport),from,to);
  assert.deepEqual([complete.count,complete.errors,complete.reverse,complete.current],[2,1,true,false]);
  assert.equal(isFlowing(ctx,complete),true);
  assert.equal(ctx.taskEdgeAppearance(complete).markerId,'arrow-task-error');
});

test('a lone assigned model, unknown module and distinct passport attempts do not fabricate paths',()=>{
  const {ctx}=loadReplay(),t=fixture(),start=t.events[0], assigned=t.passport;
  assert.equal(ctx.buildFlowEdgesFromEvents([],t.task,assigned).length,0);
  assert.equal(ctx.buildFlowEdgesFromEvents([start],t.task,assigned).length,0);
  assert.equal(ctx.buildFlowEdgesFromEvents([start,{ts:2,module:'unknown-source'},t.events.at(-1)],t.task,assigned).length,0);
  assert.equal(ctx.buildFlowEdgesFromEvents([start,{...t.events.at(-1),passport_id:'another-pp'}],t.task,assigned).length,0);
  assert.equal(ctx.resolveEventNodeId({layer:'gateway',passport_id:'unrelated',payload:{model:'upstream/model'}},t.task,assigned),'');
  const rejected=ctx.buildFlowEdgesFromEvents([start,{...t.events.at(-1),event:'l2_rejected',status:'idle'}],t.task,assigned)[0];
  assert.equal(rejected.state,'error');
});

test('pause, changed speed, resume, finish, reduced motion and task switches preserve their own timelines',()=>{
  const {ctx,frames,settlements,advance}=loadReplay(),t=fixture();
  ctx.selectedTaskId=t.task.id;ctx.playTaskFlow(t);
  assert.equal(frames.length,1);advance(250);ctx.replayCtrl.pause();
  advance(5000);assert.equal(frames.length,1);
  ctx.speedIdx=1;ctx.replayCtrl.changeSpeed();ctx.replayCtrl.resume();
  advance(374);assert.equal(frames.length,1);advance(1);assert.equal(frames.length,2);
  advance(250);ctx.speedIdx=0;ctx.replayCtrl.changeSpeed();advance(499);assert.equal(frames.length,2);
  advance(1);assert.equal(frames.length,3);
  const updated={...t,task:{...t.task,title:'最新终态'}};ctx.replayCtrl.trace=updated;
  ctx.replayCtrl.finish();assert.equal(settlements.at(-1),updated);assert.equal(ctx.replayCtrl,null);
  const settledCount=settlements.length;advance(16000);assert.equal(settlements.length,settledCount);
  ctx.playTaskFlow(t);ctx.stopReplay();ctx.selectedTaskId='another';advance(16000);assert.equal(settlements.length,settledCount);
  ctx.selectedTaskId=t.task.id;ctx.playTaskFlow(t);advance(8200);assert.equal(ctx.replayCtrl,null);assert.equal(settlements.at(-1),t);
  const before=frames.length;ctx.reduceMotion.matches=true;ctx.playTaskFlow(t);assert.equal(frames.length,before);assert.equal(ctx.replayCtrl,null);
});

test('a directed link opens the original arrival log for every occurrence that has played', () => {
  const {ctx} = loadReplay(), trace = fixture();
  const hops = ctx.taskFlowHops(trace.events, trace.task, trace.passport);
  const from = trace.passport.model_group, to = 'local-node-LINUX-NODE';
  const steps = ctx.edgeLogSteps(hops, from, to, Infinity);
  assert.deepEqual(Array.from(steps.keys()), [trace.events[3], trace.events[6]]);
  assert.deepEqual(Array.from(steps.values()), [3, 5]);
  assert.deepEqual(Array.from(ctx.edgeLogSteps(hops, from, to, 1).keys()), [trace.events[3]]);
  assert.deepEqual(Array.from(ctx.edgeLogSteps(hops, to, from, Infinity).keys()), [trace.events[5], trace.events[7]]);
  assert.equal(ctx.edgeLogSteps(hops, from, to, 0).size, 0);
});

test('an unchanged live poll preserves the SVG hit targets while an event, status or token change redraws them', () => {
  const {ctx} = loadReplay();
  const trace = { task: {id:'x',status:'running'}, passport: {id:'p',used_tokens:4}, events:[{id:32}] };
  assert.equal(ctx.traceViewChanged(null,trace),true);
  assert.equal(ctx.traceViewChanged(trace,JSON.parse(JSON.stringify(trace))),false);
  assert.equal(ctx.traceViewChanged(trace,{...trace,task:{...trace.task,status:'done'}}),true);
  assert.equal(ctx.traceViewChanged(trace,{...trace,passport:{...trace.passport,used_tokens:5}}),true);
  assert.equal(ctx.traceViewChanged(trace,{...trace,events:[{id:33}]}),true);
  assert.equal(ctx.traceViewChanged(trace,{...trace,events:[]}),true);
});

test('opposite repeated directions reserve disjoint badge rectangles even before the second badge is shown', () => {
  const {ctx} = loadReplay();
  const path = (x, end, y) => ({
    getTotalLength: () => Math.abs(end - x),
    getPointAtLength: d => ({x: x + Math.sign(end - x) * d, y})
  });
  const obstacles = [{x:0,y:25,w:100,h:56},{x:132,y:25,w:100,h:56}];
  const routes = [
    {edge:{from:'gate',to:'runner',totalCount:3,count:3},path:path(101,124,50)},
    {edge:{from:'runner',to:'gate',totalCount:2,count:2},path:path(131,108,56.5)}
  ];
  const place=()=>Array.from(ctx.placeEdgeCounts(routes,obstacles,{width:232,height:120}),p=>({...p.box}));
  const overlap=(a,b)=>Math.min(a.x+a.w,b.x+b.w)>Math.max(a.x,b.x)&&Math.min(a.y+a.h,b.y+b.h)>Math.max(a.y,b.y);
  const boxes=place();
  assert.equal(boxes.length,2);
  assert.equal(overlap(...boxes),false);
  assert.ok(boxes.every(b=>obstacles.every(o=>!overlap(b,o))));
  routes[1].edge.count=0;routes[0].edge.count=2;
  assert.deepEqual(place(),boxes);
});

test('a repeat badge leaves an unrelated line visible even when that line crosses its midpoint', () => {
  const {ctx} = loadReplay();
  const route = {
    edge: {from:'a', to:'b', totalCount:2, count:2},
    path: {getTotalLength: () => 180, getPointAtLength: n => ({x:10+n,y:65})},
    avoid: [{x:98,y:0,w:4,h:130}]
  };
  const [slot] = ctx.placeEdgeCounts([route],[],{width:200,height:130});
  assert.ok(slot);
  assert.ok(slot.box.x + slot.box.w < 98 || slot.box.x > 102);
});
