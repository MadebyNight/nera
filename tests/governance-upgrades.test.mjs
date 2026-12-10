import test from 'node:test';
import assert from 'node:assert/strict';
import { NeraStore } from '../cloud/db.mjs';
import {
  upsertRepoMemory,
  listRepoMemories,
  pruneRepoMemories,
  formatRepoMemoriesSection,
  extractRepoMemoriesFromSettlement
} from '../cloud/repo-memory.mjs';
import { assembleTaskContext } from '../cloud/task-context.mjs';
import { createScheduler, taskSlotCost } from '../cloud/scheduler.mjs';
import { createIssueIngress } from '../cloud/issue-ingress.mjs';
import { evaluateWorkerResult, createTaskSettlement } from '../cloud/task-settlement.mjs';
import { renderTopologyHtml } from '../cloud/topology-page.mjs';
import { createCloudServer } from '../cloud/server.mjs';

test('repo_memories deduplicates, increments confidence, prunes at 20, and injects <= 1500 chars into prompt', () => {
  const store = new NeraStore(':memory:');
  try {
    const first = upsertRepoMemory(store, {
      repo: 'MadebyNight/agent-memory',
      category: 'build_test',
      fact_key: 'npm_test',
      content: 'Run npm test before PR',
      evidence_task_id: 't_1'
    });
    assert.equal(first.confidence, 1);

    const second = upsertRepoMemory(store, {
      repo: 'MadebyNight/agent-memory',
      category: 'build_test',
      fact_key: 'npm_test',
      content: 'Run npm test (Node 24) before PR',
      evidence_task_id: 't_2'
    });
    assert.equal(second.confidence, 2);
    assert.equal(second.content, 'Run npm test (Node 24) before PR');

    for (let i = 1; i <= 25; i++) {
      upsertRepoMemory(store, {
        repo: 'MadebyNight/agent-memory',
        category: 'arch_rule',
        fact_key: `rule_${i}`,
        content: `Rule ${i}: ` + 'x'.repeat(180),
        evidence_task_id: `t_rule_${i}`
      });
    }
    pruneRepoMemories(store, 'MadebyNight/agent-memory', 20);
    const allRemaining = listRepoMemories(store, 'MadebyNight/agent-memory', { limit: 30, maxChars: 10000 });
    assert.equal(allRemaining.length, 20);
    const listed = listRepoMemories(store, 'MadebyNight/agent-memory', { limit: 15, maxChars: 1500 });
    const section = formatRepoMemoriesSection(listed, 1500);
    assert.ok(section.length <= 1500);
    assert.match(section, /## Repository Memory/);

    const prompt = assembleTaskContext({
      id: 't_prompt',
      title: 'Test prompt',
      body: 'Fix bug',
      workspace_mode: 'repository',
      target_repo: 'MadebyNight/agent-memory'
    }, { store });
    assert.match(prompt.text, /## Repository Memory/);
  } finally {
    store.close();
  }
});

test('extractRepoMemoriesFromSettlement extracts build_test from passing acceptance tests', async () => {
  const store = new NeraStore(':memory:');
  try {
    await extractRepoMemoriesFromSettlement({
      store,
      task: { id: 't_acc', source: 'github_issue', target_repo: 'MadebyNight/agent-memory', title: 'Fix' },
      passport: { id: 'pp_1', used_tokens: 1000 },
      row: {
        outcome: 'done',
        evidence_json: JSON.stringify({
          tests: [{ command: 'npm test', status: 'passed' }]
        })
      }
    });
    const rows = listRepoMemories(store, 'MadebyNight/agent-memory');
    assert.ok(rows.some((r) => r.category === 'build_test' && r.content.includes('npm test')));
  } finally {
    store.close();
  }
});

test('taskSlotCost, empty-node guarantee, and maxRepoConcurrency=2 work as specified', async () => {
  assert.equal(taskSlotCost({ model_group: 'group/coding-heavy' }, 'repository'), 3);
  assert.equal(taskSlotCost({ requires_acceptance: 1 }, 'repository'), 3);
  assert.equal(taskSlotCost({ priority: 1 }, 'repository'), 2);
  assert.equal(taskSlotCost({ source: 'infra_repair' }, 'host'), 1);
  assert.equal(taskSlotCost({ priority: 1 }, 'host'), 1);

  const store = new NeraStore(':memory:');
  try {
    store.registerNodeToken({ node_id: 'SMALL-NODE' });
    // Even with max_workers = 1, empty node accepts 1 heavy (cost=3) task
    const dispatched = [];
    const scheduler = createScheduler({
      store,
      lightWorker: {},
      getNodes: () => [{ node_id: 'SMALL-NODE', online: true, last_seen: Date.now(), active_workers: 0, max_workers: 1 }],
      sendToNode: (nodeId, msg) => { dispatched.push({ nodeId, msg }); return true; },
      maxRepoConcurrency: 2
    });
    for (let i = 1; i <= 3; i++) {
      store.createTask({
        id: `t_repo_${i}`,
        source: 'github_issue',
        title: `Repo task ${i}`,
        body: 'Body',
        target_repo: 'MadebyNight/demo',
        target_node: 'local',
        status: 'queued'
      });
    }
    await scheduler.tick();
    assert.equal(dispatched.length, 1);

    // Now test maxRepoConcurrency = 2 on a large node (max_workers = 10)
    const store2 = new NeraStore(':memory:');
    try {
      store2.registerNodeToken({ node_id: 'BIG-NODE' });
      const dispatched2 = [];
      const scheduler2 = createScheduler({
        store: store2,
        lightWorker: {},
        getNodes: () => [{ node_id: 'BIG-NODE', online: true, last_seen: Date.now(), active_workers: 0, max_workers: 10 }],
        sendToNode: (nodeId, msg) => { dispatched2.push({ nodeId, msg }); return true; },
        maxRepoConcurrency: 2
      });
      for (let i = 1; i <= 3; i++) {
        store2.createTask({
          id: `t_big_${i}`,
          source: 'github_issue',
          title: `Big repo task ${i}`,
          body: 'Body',
          target_repo: 'MadebyNight/demo',
          target_node: 'local',
          status: 'queued'
        });
      }
      await scheduler2.tick();
      assert.equal(dispatched2.length, 2);
      assert.equal(store2.getTask('t_big_3').status, 'queued');
    } finally {
      store2.close();
    }
  } finally {
    store.close();
  }
});

test('issueIngress defaults maxRepairAttempts=1, skips repair on product_questions, repairs technical gaps', async () => {
  const store = new NeraStore(':memory:');
  try {
    let auditVerdict = 'ask_human';
    let productQuestions = ['Which pricing tier?'];
    const ingress = createIssueIngress({
      store,
      gateRunner: {
        processIssue: async () => ({
          stage: 'l2_rejected',
          target_repo: 'MadebyNight/agent-memory',
          l2Result: { verdict: auditVerdict, product_questions: productQuestions, reason: 'missing info' }
        })
      },
      parseMeta: () => ({ priority: 1, isSelfIter: false, isLongRunning: 0, targetNode: 'local', engine: 'claude-p', modelGroup: 'group/coding-fast' }),
      emitTelemetry: () => {},
      stopped: () => false,
      notifyTask: () => {},
      schedule: () => {},
      syncLabel: async () => true
    });

    const issue1 = { number: 101, title: 'Product question', body: 'Need decision', html_url: 'https://github.com/MadebyNight/nera-tasks/issues/101', labels: [] };
    const r1 = await ingress.audit(issue1, 'MadebyNight/nera-tasks');
    assert.equal(r1.stage, 'l2_rejected');
    assert.equal(store.getTask('gate_MadebyNight_nera-tasks_101').status, 'waiting_clarification');

    productQuestions = [];
    auditVerdict = 'rejected';
    const issue2 = { number: 102, title: 'Format gap', body: 'Missing spec delta', html_url: 'https://github.com/MadebyNight/nera-tasks/issues/102', labels: [] };
    const r2 = await ingress.audit(issue2, 'MadebyNight/nera-tasks');
    assert.equal(r2.stage, 'repairing');
    assert.ok(r2.repair_task_id);
  } finally {
    store.close();
  }
});

test('evaluateWorkerResult catches unexecuted non-acceptance replies and settlement deduplicates telemetry across restarts', async () => {
  const res = evaluateWorkerResult(
    { id: 't_unexec', source: 'mailbox', title: 'Check server' },
    { id: 'pp_unexec' },
    {
      status: 'completed',
      exit_code: 0,
      execution: { status: 'completed' },
      accept_report: '缺少连接信息，无法执行本次任务。'
    }
  );
  assert.equal(res.outcome, 'failed');

  const store = new NeraStore(':memory:');
  try {
    store.createTask({ id: 't_dedup', source: 'github_issue', title: 'Fix', body: 'Fix', target_repo: 'MadebyNight/agent-memory', status: 'running' });
    const pp = store.createPassport({ task_id: 't_dedup', node_id: 'NODE-1', engine: 'claude-p', model_group: 'group/coding-fast' });
    const events = [];
    const emitTelemetry = (ev) => {
      const row = store.insertTelemetryEvent(ev);
      events.push(row);
      return row;
    };
    const s1 = createTaskSettlement({
      store,
      sendToNode: () => true,
      emitTelemetry,
      deliverGithub: async () => { throw new Error('temp_network_err'); },
      mailBridge: { send: async () => ({ ok: true }) },
      getNodes: () => []
    });
    await s1.receive(pp, { passport_id: pp.id, task_id: 't_dedup', status: 'completed', exit_code: 0, accept_report: 'missing accept.md' });
    // Second settlement instance simulates cloud restart before delivery completes
    const s2 = createTaskSettlement({
      store,
      sendToNode: () => true,
      emitTelemetry,
      deliverGithub: async () => {},
      mailBridge: { send: async () => ({ ok: true }) },
      getNodes: () => []
    });
    await s2.flush(pp.id);
    const acceptanceEvents = events.filter((e) => e.module === 'acceptance');
    assert.equal(acceptanceEvents.length, 1);
    assert.equal(acceptanceEvents[0].event, 'rejected');
  } finally {
    store.close();
  }
});

test('renderTopologyHtml and split cloudServer routes smoke test', async (t) => {
  const html = renderTopologyHtml();
  assert.match(html, /Nera 全链路网状拓扑监控台/);
  const app = createCloudServer({ dbPath: ':memory:', allowInsecureDev: true, schedulerIntervalMs: 60000 });
  const { port } = await app.start(0, '127.0.0.1');
  t.after(() => app.stop());

  const health = await fetch(`http://127.0.0.1:${port}/health`);
  assert.equal(health.status, 200);
  const mcpGet = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET' });
  assert.equal(mcpGet.status, 405);
  assert.equal(mcpGet.headers.get('allow'), 'POST');
  const snap = await fetch(`http://127.0.0.1:${port}/api/console/snapshot`);
  assert.equal(snap.status, 200);
});
