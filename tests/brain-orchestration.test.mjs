import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { NeraStore } from '../cloud/db.mjs';
import { createCloudServer } from '../cloud/server.mjs';
import { createScheduler, resolveRequiresAcceptance, taskSlotCost } from '../cloud/scheduler.mjs';
import { createTaskSettlement, evaluateWorkerResult } from '../cloud/task-settlement.mjs';
import { createLightWorker } from '../cloud/light-worker.mjs';
import { createBrainToolBroker } from '../cloud/brain-tool-broker.mjs';
import { createIssueIngress } from '../cloud/issue-ingress.mjs';
import { startPassportRunner } from '../local/runner.mjs';

test('explicit requires_acceptance=0 overrides github_issue/self_iter defaults for slot cost and settlement', () => {
  const ghTask = { id: 'gh_repo_1', source: 'github_issue', target_repo: 'MadebyNight/agent-memory', workspace_mode: 'repository', requires_acceptance: 0 };
  assert.equal(resolveRequiresAcceptance(ghTask), false);
  assert.equal(taskSlotCost(ghTask, 'repository'), 1);

  const defaultGh = { id: 'gh_repo_2', source: 'github_issue', target_repo: 'MadebyNight/agent-memory', workspace_mode: 'repository' };
  assert.equal(resolveRequiresAcceptance(defaultGh), true);
  assert.equal(taskSlotCost(defaultGh, 'repository'), 3);

  const evalSkip = evaluateWorkerResult(ghTask, { requires_acceptance: 0 }, { status: 'completed', exit_code: 0, accept_report: 'Fixed without PR/accept.md.' });
  assert.equal(evalSkip.outcome, 'done');

  const evalStrict = evaluateWorkerResult(defaultGh, {}, { status: 'completed', exit_code: 0, accept_report: 'Fixed without PR/accept.md.' });
  assert.equal(evalStrict.outcome, 'waiting_clarification');
});

test('explicit watch_pr=1 enables watchPr for sub_* tasks and watch_pr=0 skips it for gh_* tasks', async () => {
  const store = new NeraStore(':memory:');
  const watched = [];
  const settlement = createTaskSettlement({
    store, sendToNode: () => true, emitTelemetry: () => {}, stopped: () => false,
    deliverGithub: async () => {},
    watchPr: async (task) => { watched.push(task.id); },
    memoryDir: os.tmpdir()
  });
  try {
    const subTask = store.createTask({
      id: 'sub_pr_1', source: 'mailbox', title: 'Sub PR', body: 'Open PR',
      target_repo: 'MadebyNight/agent-memory', watch_pr: 1, requires_acceptance: 0
    });
    const ppSub = store.createPassport({ task_id: subTask.id, node_id: 'n1', engine: 'claude-p', model_group: 'group/coding-fast', status: 'active' });
    await settlement.receive(store.getPassport(ppSub.id), {
      status: 'completed', exit_code: 0, pr_url: 'https://github.com/MadebyNight/agent-memory/pull/101', accept_report: 'Opened PR'
    });
    assert.deepEqual(watched, ['sub_pr_1']);

    const ghTask = store.createTask({
      id: 'gh_repo_99', source: 'github_issue', title: 'GH skip watch', body: 'Skip CI watch',
      target_repo: 'MadebyNight/agent-memory', watch_pr: 0, requires_acceptance: 0
    });
    const ppGh = store.createPassport({ task_id: ghTask.id, node_id: 'n1', engine: 'claude-p', model_group: 'group/coding-fast', status: 'active' });
    await settlement.receive(store.getPassport(ppGh.id), {
      status: 'completed', exit_code: 0, pr_url: 'https://github.com/MadebyNight/agent-memory/pull/102', accept_report: 'Opened PR'
    });
    assert.deepEqual(watched, ['sub_pr_1']);
  } finally {
    settlement.stop();
    store.close();
  }
});

test('scheduler filters nodes by node_selector_json and emits node_selector_unmatched without silent fallback', async () => {
  const store = new NeraStore(':memory:');
  try {
    const dispatched = [];
    const events = [];
    const nodes = [
      { node_id: 'WIN-WORK', os: 'win32', arch: 'x64', node_type: 'local', online: true, last_seen: Date.now(), max_workers: 6, weight: 10 },
      { node_id: 'LINUX-NODE', os: 'linux', arch: 'x64', node_type: 'local', online: true, last_seen: Date.now(), max_workers: 6, weight: 10 }
    ];
    const scheduler = createScheduler({
      store,
      getNodes: () => nodes,
      sendToNode: (nodeId, msg) => { dispatched.push({ nodeId, taskId: msg.passport.task_id, nodeKind: msg.passport.node_kind, reqAcc: msg.passport.requires_acceptance }); return true; },
      emitTelemetry: ev => events.push(ev),
      lightWorker: { runTask: async () => {} }
    });

    const linuxTask = store.createTask({
      source: 'mailbox', title: 'Linux only', body: 'Run on linux',
      target_node: 'auto', node_selector: { os: 'linux' }, requires_acceptance: 0
    });
    await scheduler.tick();
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].nodeId, 'LINUX-NODE');
    assert.equal(dispatched[0].reqAcc, false);

    const gpuTask = store.createTask({
      source: 'mailbox', title: 'GPU only', body: 'Need GPU',
      target_node: 'auto', node_selector: { os: 'darwin', has_gpu: true }
    });
    await scheduler.tick();
    assert.equal(dispatched.length, 1);
    assert.equal(store.getTask(gpuTask.id).status, 'queued');
    assert.ok(events.some(e => e.task_id === gpuTask.id && e.event === 'node_selector_unmatched'));
  } finally { store.close(); }
});

test('light-worker runs with purpose=triage and spawns cross-node subtask graph via graph_mutate', async () => {
  const store = new NeraStore(':memory:');
  try {
    const task = store.createTask({
      source: 'mailbox', target_node: 'cloud', target_repo: 'MadebyNight/agent-memory',
      title: 'Cross-node build & test', body: 'Build on Windows then test on Linux'
    });
    const purposes = [];
    const settled = [];
    const lightWorker = createLightWorker({
      store,
      magpieUrl: 'http://magpie.test',
      brainToolBrokerFactory: ({ task: t, passport: p, purpose }) => {
        purposes.push(purpose);
        return createBrainToolBroker({
          store, task: t, passport: p, purpose,
          getNodes: () => [
            { node_id: 'WIN-WORK', os: 'win32', arch: 'x64', node_type: 'local', online: true, max_workers: 6 },
            { node_id: 'LINUX-NODE', os: 'linux', arch: 'x64', node_type: 'local', online: true, max_workers: 6 }
          ]
        });
      },
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body);
        const last = body.messages.at(-1);
        if (last.role === 'user') {
          return Response.json({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'graph_mutate',
                    arguments: JSON.stringify({
                      operation: 'spawn',
                      subtasks: [
                        { key: 'build', title: 'Win Build', body: 'Build', target_node: 'WIN-WORK', node_kind: 'exec', requires_acceptance: 0 },
                        { key: 'verify', title: 'Linux Test', body: 'Test', depends_on: ['build'], node_selector: { os: 'linux' }, node_kind: 'exec', requires_acceptance: 0 }
                      ]
                    })
                  }
                }]
              }
            }]
          });
        }
        return Response.json({ choices: [{ message: { content: 'Spawned build (WIN-WORK) -> verify (linux).' } }] });
      },
      settlement: {
        record: (_pp, outcome, summary) => { settled.push({ outcome, summary }); },
        flush: async () => {}
      }
    });

    await lightWorker.runTask(task);
    assert.deepEqual(purposes, ['triage']);
    assert.equal(settled[0]?.outcome, 'done');

    const children = store.db.prepare('SELECT * FROM tasks WHERE parent_task_id=? ORDER BY created_at').all(task.id);
    assert.equal(children.length, 2);
    assert.equal(children[0].target_node, 'WIN-WORK');
    assert.equal(children[0].requires_acceptance, 0);
    assert.equal(children[1].target_node, 'auto');
    assert.equal(JSON.parse(children[1].node_selector_json).os, 'linux');
  } finally { store.close(); }
});

test('accept operator runs independent acceptance directly and spec_audit operator runs gateRunner on cloud', async t => {
  // 1. spec_audit operator via server scheduler
  const store = new NeraStore(':memory:');
  const app = createCloudServer({
    store, apiToken: 'tok', nodeSecret: 'sec', schedulerIntervalMs: 60000, signalBus: false,
    gateRunner: {
      processIssue: async (issue) => ({ stage: 'passed', reason: 'L1+L2 ok for ' + issue.number, l1Result: { passed: true }, l2Result: { verdict: 'pass' } }),
      pollPending: async () => []
    }
  });
  t.after(() => app.stop());

  const auditTask = store.createTask({
    source: 'github_issue', target_node: 'cloud', node_kind: 'spec_audit',
    target_repo: 'MadebyNight/agent-memory', external_ref: 'https://github.com/MadebyNight/nera-tasks/issues/17',
    title: 'Audit #17', body: 'Audit OpenSpec'
  });
  await app.scheduler.tick();
  await new Promise(r => setTimeout(r, 40));
  const finishedAudit = store.getTask(auditTask.id);
  assert.equal(finishedAudit.status, 'done');
  assert.equal(JSON.parse(finishedAudit.handoff_json).stage, 'passed');

  // 2. accept operator in local/runner.mjs skips coding run and executes independent acceptance directly
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-accept-op-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bare = path.join(root, 'origin.git');
  const seed = path.join(root, 'seed');
  const git = (args, cwd) => {
    const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${res.stderr}`);
    return res.stdout;
  };
  git(['init', '--bare', bare], root);
  git(['clone', bare, seed], root);
  git(['config', 'user.email', 'test@example.com'], seed);
  git(['config', 'user.name', 'Test'], seed);
  fs.writeFileSync(path.join(seed, 'README.md'), 'init\n');
  git(['add', '.'], seed);
  git(['commit', '-m', 'init'], seed);
  git(['branch', '-M', 'main'], seed);
  git(['push', '-u', 'origin', 'main'], seed);

  const calls = [];
  const runner = startPassportRunner({
    id: 'pp_acc_1', task_id: 't_acc_1', node_kind: 'accept',
    repo_url: bare, base_branch: 'main',
    prompt: 'Verify PR https://github.com/MadebyNight/agent-memory/pull/18',
    workspace_mode: 'repository', max_duration_sec: 10
  }, {
    workspaceRoot: path.join(root, 'workspaces'),
    spawnImpl: (_cmd, args, opts) => {
      calls.push(args);
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
      child.stdin.end = () => setImmediate(() => {
        const verdict = { passport_id: 'pp_acc_1', verdict: 'passed', tests: [{ command: 'npm test', status: 'passed' }] };
        const reportMd = `Verified.\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``;
        if (opts?.cwd) fs.writeFileSync(path.join(opts.cwd, 'accept.md'), reportMd);
        child.stdout.emit('data', Buffer.from(JSON.stringify({
          type: 'result',
          result: reportMd
        }) + '\n'));
        child.emit('close', 0);
      });
      return child;
    }
  });
  const accRes = await runner.promise;
  assert.equal(accRes.status, 'completed');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('--disallowedTools'));
});

test('NERA_GATE_MODE=triage routes new Issues to Brain Triage instead of locking gate_pending, while strict keeps gate_pending', async () => {
  const storeStrict = new NeraStore(':memory:');
  const storeTriage = new NeraStore(':memory:');
  try {
    const strictIngress = createIssueIngress({
      store: storeStrict, gateRunner: { processIssue: async () => ({ stage: 'l1_failed', l1Result: { passed: false, errors: ['missing scenario'] } }), pollPending: async () => [] },
      parseMeta: () => ({ priority: 1, isSelfIter: false, isLongRunning: 0, targetNode: 'local', engine: 'claude-p', modelGroup: 'group/coding-fast' }),
      emitTelemetry: () => {}, schedule: () => {}, abortWork: () => {}, stopped: () => false,
      configuredRepo: 'MadebyNight/nera-tasks', gateMode: 'strict'
    });
    const triageIngress = createIssueIngress({
      store: storeTriage, gateRunner: { processIssue: async () => ({ stage: 'passed' }), pollPending: async () => [] },
      parseMeta: () => ({ priority: 1, isSelfIter: false, isLongRunning: 0, targetNode: 'local', engine: 'claude-p', modelGroup: 'group/coding-fast' }),
      emitTelemetry: () => {}, schedule: () => {}, abortWork: () => {}, stopped: () => false,
      configuredRepo: 'MadebyNight/nera-tasks', gateMode: 'triage'
    });

    const payload = {
      action: 'opened',
      repository: { full_name: 'MadebyNight/nera-tasks', default_branch: 'main' },
      issue: { number: 42, title: 'Small fix', body: 'Fix typo', state: 'open', labels: [{ name: 'gate:pending' }], user: { login: 'MadebyNight' } }
    };

    await strictIngress.handle('issues', payload, 'deliv-1');
    assert.equal(storeStrict.getTask('gh_MadebyNight_nera-tasks_42').status, 'gate_pending');

    await triageIngress.handle('issues', payload, 'deliv-2');
    assert.equal(storeTriage.getTask('gh_MadebyNight_nera-tasks_42'), null);
    const triageTask = storeTriage.getTask('triage_MadebyNight_nera-tasks_42');
    assert.ok(triageTask);
    assert.equal(triageTask.target_node, 'cloud');
    assert.equal(triageTask.requires_acceptance, 0);
  } finally {
    storeStrict.close();
    storeTriage.close();
  }
});

test('explicit target_node=cloud is never hijacked to cloud-worker even when body mentions repo/PR keywords', async () => {
  const store = new NeraStore(':memory:');
  try {
    const { resolveMailboxTarget } = await import('../cloud/scheduler.mjs');
    assert.equal(resolveMailboxTarget('cloud', '跨节点验证', '无需提 PR，请在 LINUX-NODE 和 WIN-WORK 运行 npm test', []), 'cloud');

    const task = store.createTask({
      source: 'mailbox', target_node: 'cloud', target_repo: 'MadebyNight/agent-memory',
      title: '跨节点验证', body: '无需提 PR，直接用 graph_mutate 编排'
    });
    const lightCalls = [];
    const scheduler = createScheduler({
      store,
      getNodes: () => [{ node_id: 'CLOUD-WORKER', node_type: 'cloud-worker', online: true, execution_ready: true, last_seen: Date.now(), max_workers: 1 }],
      lightWorker: { runTask: async (t) => { lightCalls.push(t.id); } },
      sendToNode: () => { throw new Error('should not dispatch cloud-worker directly'); }
    });
    await scheduler.tick();
    assert.deepEqual(lightCalls, [task.id]);
    assert.equal(store.getTask(task.id).target_node, 'cloud');
  } finally { store.close(); }
});

test('root task with default target_node=auto routes to Brain Triage while spawned auto subtask with node_selector dispatches to worker', async () => {
  const store = new NeraStore(':memory:');
  try {
    const { resolveMailboxTarget } = await import('../cloud/scheduler.mjs');
    const { spawnSubtasks } = await import('../cloud/task-graph.mjs');
    assert.equal(resolveMailboxTarget(undefined, '新需求', '帮我改代码并在 Linux 验证', []), 'cloud');

    const rootTask = store.createTask({
      source: 'mailbox', target_node: 'auto', target_repo: 'MadebyNight/agent-memory',
      title: 'Root auto task', body: 'Needs Brain Triage first'
    });
    const [subTask] = spawnSubtasks(store, rootTask, [{
      title: 'Linux sub', body: 'Run on linux', node_selector: { os: 'linux' }, requires_acceptance: 0
    }]);
    assert.equal(subTask.target_node, 'auto');
    assert.equal(subTask.parent_task_id, rootTask.id);

    const lightCalls = [];
    const dispatched = [];
    const scheduler = createScheduler({
      store,
      getNodes: () => [{ node_id: 'LINUX-NODE', os: 'linux', node_type: 'local', online: true, execution_ready: true, last_seen: Date.now(), max_workers: 6 }],
      lightWorker: { runTask: async (t) => { lightCalls.push(t.id); } },
      sendToNode: (nodeId, msg) => { dispatched.push({ nodeId, taskId: msg.passport.task_id }); return true; }
    });
    await scheduler.tick();
    assert.deepEqual(lightCalls, [rootTask.id]);
    assert.deepEqual(dispatched, [{ nodeId: 'LINUX-NODE', taskId: subTask.id }]);
  } finally { store.close(); }
});
