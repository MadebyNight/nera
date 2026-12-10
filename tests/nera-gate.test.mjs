import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseIssueSpec, SpecParseError } from '../nera_gate/parser.mjs';
import { getRepoCacheDir, stageSpecToTempWorkspace, cleanupTempWorkspace, syncRepoCache } from '../nera_gate/repo_manager.mjs';
import { runL1Gate } from '../nera_gate/gate_l1.mjs';
import { assembleL2Context, validateL2Output, runL2Audit } from '../nera_gate/gate_l2.mjs';
import { createGateRunner } from '../nera_gate/runner.mjs';

const VALID_ISSUE_BODY = `<!-- nera-meta
target_repo: MadebyNight/demo-app
base_branch: main
-->

## Proposal
**Why:** 需要为认证模块补充限流保护。
**What Changes:**
- 新增 \`auth/rate-limit.mjs\` 滑动窗口限流器

## Spec Delta: auth

### ADDED Requirements
#### Requirement: Login rate limiting
The system SHALL reject login attempts exceeding 5 failures per minute.

#### Scenario: Exceed limit
- **WHEN** a user fails login 6 times within 60 seconds
- **THEN** the system returns HTTP 429

## Spec Delta: telemetry

### ADDED Requirements
#### Requirement: Rate limit audit event
The system SHALL emit an audit event when rate limiting triggers.

#### Scenario: Emit event
- **WHEN** rate limit triggers
- **THEN** a telemetry event is recorded`;

function makeMockRepo(t, { withConstitution = true } = {}) {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-gate-test-'));
  t.after(() => fs.rmSync(workspaceDir, { recursive: true, force: true }));
  const repoDir = getRepoCacheDir(workspaceDir, 'MadebyNight/demo-app');
  fs.mkdirSync(path.join(repoDir, 'openspec', 'specs', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'openspec', 'specs', 'auth', 'spec.md'), '### Existing\nThe system SHALL log in.\n');
  if (withConstitution) {
    fs.writeFileSync(path.join(repoDir, 'constitution.md'), '# Constitution\n- 严禁在日志或报错中输出明文密码。\n');
  }
  return { workspaceDir, repoDir };
}

test('Stage 1: parser extracts multi-module deltas, nera-meta, SHA-256 hash & rejects missing blocks', () => {
  const parsed = parseIssueSpec(42, VALID_ISSUE_BODY);
  assert.equal(parsed.target_repo, 'MadebyNight/demo-app');
  assert.equal(parsed.base_branch, 'main');
  assert.equal(parsed.change_id, 'issue-42');
  assert.match(parsed.proposal_md, /认证模块补充限流保护/);
  assert.deepEqual(Object.keys(parsed.deltas), ['auth', 'telemetry']);
  assert.equal(parsed.content_hash.length, 64);

  const noBranch = parseIssueSpec(43, VALID_ISSUE_BODY.replace('base_branch: main\n', ''));
  assert.equal(noBranch.base_branch, null);

  assert.throws(() => parseIssueSpec(42, '## Proposal\nhi'), SpecParseError);
  assert.throws(() => parseIssueSpec(42, '<!-- nera-meta\ntarget_repo: a/b\n-->\n## Spec Delta: auth\nx'), SpecParseError);
  assert.throws(() => parseIssueSpec(42, '<!-- nera-meta\ntarget_repo: a/b\n-->\n## Proposal\nhi'), SpecParseError);
});

test('Stage 2: L1 runs in isolated temp OpenSpec workspace without touching target repo', (t) => {
  const { workspaceDir, repoDir } = makeMockRepo(t, { withConstitution: false });
  fs.rmSync(path.join(repoDir, 'openspec'), { recursive: true, force: true });
  const parsed = parseIssueSpec(7, VALID_ISSUE_BODY);

  const { l1Dir } = stageSpecToTempWorkspace(parsed, { baseDir: workspaceDir });
  t.after(() => cleanupTempWorkspace(l1Dir));
  assert.ok(fs.existsSync(path.join(l1Dir, 'openspec', 'specs')));
  assert.ok(fs.existsSync(path.join(l1Dir, 'openspec', 'changes', 'issue-7', 'proposal.md')));
  assert.ok(fs.existsSync(path.join(l1Dir, 'openspec', 'changes', 'issue-7', 'specs', 'auth', 'spec.md')));
  assert.equal(fs.existsSync(path.join(repoDir, 'openspec')), false);

  const passRes = runL1Gate(l1Dir, 'issue-7', {
    spawnSyncImpl: () => ({ status: 0, stdout: 'Validation passed', stderr: '' })
  });
  assert.equal(passRes.passed, true);

  const failRes = runL1Gate(l1Dir, 'issue-7', {
    spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'Missing WHEN/THEN scenario in delta' })
  });
  assert.equal(failRes.passed, false);
  assert.match(failRes.raw_output, /Missing WHEN\/THEN/);

  cleanupTempWorkspace(l1Dir);
  assert.equal(fs.existsSync(l1Dir), false);
});

test('Stage 3: gate_l2 assembles bounded context, catches constitution violations & retries invalid JSON once', async (t) => {
  const { repoDir } = makeMockRepo(t);
  const parsed = parseIssueSpec(8, VALID_ISSUE_BODY);
  const ctx = assembleL2Context(repoDir, parsed, { maxChars: 30000 });
  assert.match(ctx, /严禁在日志或报错中输出明文密码/);
  assert.match(ctx, /Existing Mainline Specs/);

  let calls = 0;
  const rejectRes = await runL2Audit(repoDir, parsed, { l2Model: 'claude-sonnet-4-5' }, {
    callModelImpl: async () => {
      calls += 1;
      if (calls === 1) return 'not-valid-json';
      return JSON.stringify({
        verdict: 'reject',
        summary: '违反 constitution.md 铁律',
        constitution_violations: ['不得记录明文密码'],
        codebase_conflicts: [],
        missing_tech_research: [],
        product_questions: []
      });
    }
  });
  assert.equal(calls, 2);
  assert.equal(rejectRes.verdict, 'ask_human');
  assert.deepEqual(rejectRes.constitution_violations, ['不得记录明文密码']);

  assert.throws(() => validateL2Output({ verdict: 'pass', summary: 'ok', constitution_violations: 'bad' }));
});

test('L2 trusts Nera verdict over optional diagnostics and caps autonomous research at three rounds', () => {
  const evidence = { summary: 'Nera reviewed the evidence', constitution_violations: ['Known issue'],
    codebase_conflicts: ['Needs attention'], product_questions: ['Choose a default'] };
  assert.equal(validateL2Output({ ...evidence, verdict: 'pass' }).verdict, 'pass');
  assert.equal(validateL2Output({ summary: 'Ready', verdict: 'pass' }).verdict, 'pass');
  const research = { ...evidence, verdict: 'research', research_brief: 'Read handler.mjs callsites and report exact file/line evidence.' };
  assert.equal(validateL2Output(research, { research_attempts: 2 }).verdict, 'research');
  assert.equal(validateL2Output(research, { research_attempts: 3 }).verdict, 'ask_human');
  assert.throws(() => validateL2Output({ ...research, research_brief: '  ' }), /research_brief/);
  assert.equal(validateL2Output({ ...evidence, verdict: 'ask_human' }).verdict, 'ask_human');
  assert.equal(validateL2Output({ ...evidence, verdict: 'reject' }).verdict, 'ask_human');
});

test('Stage 4: full gate lifecycle (L1 reject -> L2 reject -> pass) + label swap, SMTP email & hash dedup', async (t) => {
  const { workspaceDir } = makeMockRepo(t);
  const config = {
    githubToken: 'gh-test',
    neraTasksRepo: 'MadebyNight/nera-tasks',
    workspaceDir,
    stateFile: path.join(workspaceDir, 'state.json'),
    notifyToEmail: 'owner@example.com'
  };

  const ghCalls = [];
  const emails = [];
  let l1Mode = 'fail';
  let l2Mode = 'reject';

  const runner = createGateRunner({
    config,
    skipGit: true,
    spawnSyncImpl: () => (l1Mode === 'fail'
      ? { status: 1, stdout: '', stderr: 'Missing THEN clause' }
      : { status: 0, stdout: 'OK', stderr: '' }),
    callModelImpl: async () => (l2Mode === 'reject'
      ? JSON.stringify({
          verdict: 'reject',
          summary: '需要确认限流维度',
          constitution_violations: [],
          codebase_conflicts: [],
          missing_tech_research: [],
          product_questions: ['按 IP 还是按账号限流？']
        })
      : JSON.stringify({
          verdict: 'pass',
          summary: 'L2 审计通过',
          constitution_violations: [],
          codebase_conflicts: [],
          missing_tech_research: [],
          product_questions: []
        })),
    fetchImpl: async (url, init) => {
      ghCalls.push({ url, method: init?.method, body: init?.body ? JSON.parse(init.body) : null });
      return { ok: true, json: async () => ({}) };
    },
    mailBridge: {
      sendReply: async (mail) => {
        emails.push(mail);
        return { delivered: true };
      }
    }
  });

  // 1. L1 reject -> gate:needs-fix + email
  const res1 = await runner.processIssue({
    number: 99,
    title: '登录限流',
    labels: [{ name: 'gate:pending' }, { name: 'P1' }],
    body: VALID_ISSUE_BODY
  });
  assert.equal(res1.stage, 'l1_failed');
  assert.equal(res1.target_label, 'gate:needs-fix');
  assert.equal(res1.email_sent, true);
  assert.match(emails[0].subject, /^\[Nera-Gate-L1 #99\]/);
  assert.deepEqual(ghCalls.find(call=>call.method==='PATCH').body.labels, ['P1', 'gate:needs-fix']);

  // 2. Identical body -> skipped by content_hash idempotency
  const dup = await runner.processIssue({ number: 99, title: '登录限流', labels: [{ name: 'gate:pending' }], body: VALID_ISSUE_BODY });
  assert.equal(dup.skipped, true);

  // 3. Revised body -> L1 pass, L2 reject -> gate:needs-clarification + email
  l1Mode = 'pass';
  const res2 = await runner.processIssue({
    number: 99,
    title: '登录限流',
    labels: [{ name: 'gate:pending' }, { name: 'P1' }],
    body: `${VALID_ISSUE_BODY}\n<!-- rev 2 -->`
  });
  assert.equal(res2.stage, 'l2_rejected');
  assert.equal(res2.target_label, 'gate:needs-clarification');
  assert.match(emails[1].subject, /^\[Nera-Gate-L2 #99\]/);

  // 4. Clarified body -> L1 + L2 pass -> ready-for-dev (no email)
  l2Mode = 'pass';
  const res3 = await runner.processIssue({
    number: 99,
    title: '登录限流',
    labels: [{ name: 'gate:pending' }, { name: 'P1' }],
    body: `${VALID_ISSUE_BODY}\n<!-- rev 3: 按账号限流 -->`
  });
  assert.equal(res3.stage, 'passed');
  assert.equal(res3.target_label, 'ready-for-dev');
  assert.equal(res3.email_sent, false);
  assert.equal(emails.length, 2);
});

test('SMTP mail-bridge preserves +nera alias, Nera Gate From header & exact subject', async () => {
  const { createMailBridge } = await import('../cloud/mail-bridge.mjs');
  const sent = [];
  const bridge = createMailBridge({
    smtpHost: 'smtp.gmail.com',
    smtpPort: 587,
    smtpUser: 'owner@gmail.com',
    smtpPass: 'app-pass',
    fromAddr: 'owner@gmail.com',
    fromHeader: 'Nera Gate <owner@gmail.com>',
    transport: async (mail) => sent.push(mail)
  });
  await bridge.sendReply({
    to: 'owner+nera@gmail.com',
    subject: '[Nera-Gate-L1 #0] SMTP 连通性测试',
    content: 'test',
    preserveSubject: true
  });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].envelopeFrom, 'owner@gmail.com');
  assert.equal(sent[0].from, 'Nera Gate <owner@gmail.com>');
  assert.equal(sent[0].to, 'owner+nera@gmail.com');
  assert.equal(sent[0].subject, '[Nera-Gate-L1 #0] SMTP 连通性测试');
});

test('Stage 5: zero-intrusion target repo (no openspec/no constitution), master default branch & git failure notifier', async (t) => {
  const { workspaceDir } = makeMockRepo(t);
  const config = {
    githubToken: 'gh-test',
    neraTasksRepo: 'MadebyNight/nera-tasks',
    workspaceDir,
    stateFile: path.join(workspaceDir, 'state.json'),
    notifyToEmail: 'owner@example.com'
  };

  // 1. Git clone failure in L2 routes through L1 notifier (gate:needs-fix + comment + email)
  const emails = [];
  const runnerFailClone = createGateRunner({
    config,
    skipGit: false,
    spawnSyncImpl: (bin) => {
      if (bin === 'openspec') return { status: 0, stdout: 'OK', stderr: '' };
      return { status: 128, stdout: '', stderr: 'fatal: repository not found' };
    },
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    mailBridge: {
      sendReply: async (mail) => {
        emails.push(mail);
        return { delivered: true };
      }
    }
  });

  const cloneErrRes = await runnerFailClone.processIssue({
    number: 101,
    title: 'Clone failure test',
    labels: [{ name: 'gate:pending' }],
    body: VALID_ISSUE_BODY.replace('MadebyNight/demo-app', 'MadebyNight/missing-repo')
  });
  assert.equal(cloneErrRes.stage,'upstream_unavailable');
  assert.equal(cloneErrRes.retryable,true);
  assert.equal(emails.length,0);

  // 2. Target repo WITHOUT openspec/ and WITHOUT constitution.md + default branch master (no base_branch in nera-meta)
  const bareTarget = makeMockRepo(t, { withConstitution: false });
  fs.rmSync(path.join(bareTarget.repoDir, 'openspec'), { recursive: true, force: true });
  fs.writeFileSync(path.join(bareTarget.repoDir, 'index.js'), 'export const ok = true;\n');

  const gitInvocations = [];
  const bareConfig = {
    ...config,
    workspaceDir: bareTarget.workspaceDir,
    stateFile: path.join(bareTarget.workspaceDir, 'state.json')
  };

  // Verify syncRepoCache does NOT pass --branch when base_branch is omitted (supports master default branch)
  syncRepoCache(
    { target_repo: 'MadebyNight/demo-app', base_branch: null },
    bareConfig,
    {
      spawnSyncImpl: (bin, args) => {
        gitInvocations.push({ bin, args });
        return { status: 0, stdout: '', stderr: '' };
      }
    }
  );
  assert.equal(gitInvocations[0].bin, 'git');
  assert.equal(gitInvocations[0].args.includes('--branch'), false);

  const runnerZeroInit = createGateRunner({
    config: bareConfig,
    skipGit: true,
    spawnSyncImpl: () => ({ status: 0, stdout: 'Validation passed', stderr: '' }),
    callModelImpl: async () => JSON.stringify({
      verdict: 'pass',
      summary: '无 constitution.md 仓库代码审计通过',
      constitution_violations: ['ignored when no constitution'],
      codebase_conflicts: [],
      missing_tech_research: [],
      product_questions: []
    }),
    fetchImpl: async () => ({ ok: true, json: async () => ({}) }),
    mailBridge: { sendReply: async () => ({ delivered: true }) }
  });

  const zeroInitRes = await runnerZeroInit.processIssue({
    number: 102,
    title: 'Zero-init repo test',
    labels: [{ name: 'gate:pending' }],
    body: VALID_ISSUE_BODY.replace('base_branch: main\n', '')
  });
  assert.equal(zeroInitRes.stage, 'passed');
  assert.equal(zeroInitRes.target_label, 'ready-for-dev');
  assert.deepEqual(zeroInitRes.l2Result.constitution_violations, []);
  // Target repo must remain untouched (no openspec/ written)
  assert.equal(fs.existsSync(path.join(bareTarget.repoDir, 'openspec')), false);
});

test('Stage 6: parser keeps ## ADDED/MODIFIED/REMOVED/RENAMED Requirements inside Spec Delta', () => {
  const stdBody = `<!-- nera-meta
target_repo: MadebyNight/agent-memory
-->

## Proposal
**Why:** Standard H2 OpenSpec delta headers must not be stripped.
**What Changes:**
- Keep \`## ADDED Requirements\` inside delta.

## Spec Delta: cloud-task-routing

## ADDED Requirements

### Requirement: Cloud Execution for GitHub Issue Operations
The system SHALL execute pure GitHub Issue operations on cloud.

#### Scenario: Pure GitHub Issue task
- **WHEN** Nera receives a pure GitHub Issue task
- **THEN** it executes on cloud directly

## modified requirements

### Requirement: Existing Check
The system SHALL preserve modified sections too.`;

  const parsed = parseIssueSpec(4, stdBody);
  const delta = parsed.deltas['cloud-task-routing'];
  assert.ok(delta);
  assert.match(delta, /^## ADDED Requirements/m);
  assert.match(delta, /### Requirement: Cloud Execution for GitHub Issue Operations/);
  assert.match(delta, /#### Scenario: Pure GitHub Issue task/);
  assert.match(delta, /## modified requirements/);
});

test('Stage 7: pure GitHub Issue routing detection, credential guard & direct cloud execution', async () => {
  const { isPureGithubIssueTask, executeGithubIssueTask } = await import('../cloud/github-issue-executor.mjs');

  assert.equal(isPureGithubIssueTask('创建 Issue', '请在 MadebyNight/nera-tasks 创建一个新的 GitHub Issue 并打上 gate:pending 标签'), true);
  assert.equal(isPureGithubIssueTask('关闭 #4', '把 MadebyNight/nera-tasks 的 #4 issue 关闭并评论'), true);
  assert.equal(isPureGithubIssueTask('修复门禁 bug', '修改 nera_gate/parser.mjs 代码并跑单测，然后提 PR'), false);
  assert.equal(isPureGithubIssueTask('开发新工具', '在 worktree 里修改源码并执行 npm test'), false);

  await assert.rejects(
    () => executeGithubIssueTask(
      { id: 't_no_cred', title: '创建 Issue', body: '在 MadebyNight/nera-tasks 开一个 issue' },
      {
        getGithubToken: async () => '',
        magpieUrl: 'http://model.fixture',
        passport: { id: 'pp_1', model_group: 'group/nera-brain' },
        fetchImpl: async (url) => {
          assert.ok(url.endsWith('/v1/chat/completions'));
          return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '[{"action":"create_issue","title":"凭据检查"}]' } }] });
        }
      }
    ),
    /missing_github_credentials/
  );

  const calls = [];
  const res = await executeGithubIssueTask(
    { id: 't_ok', title: '给 #4 打标签', body: '给 MadebyNight/nera-tasks #4 添加 ready-for-dev 标签' },
    {
      getGithubToken: async () => 'ghs_test_token',
      magpieUrl: 'http://127.0.0.1:3425',
      passport: { id: 'pp_2', model_group: 'group/nera-brain' },
      fetchImpl: async (url, init) => {
        calls.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
        if (url.endsWith('/v1/chat/completions')) {
          return {
            ok: true,
            json: async () => ({
              choices: [{ message: { content: '[{"action":"add_labels","repo":"MadebyNight/nera-tasks","issue_number":4,"labels":["ready-for-dev"]}]' } }],
              usage: { prompt_tokens: 10, completion_tokens: 20 }
            })
          };
        }
        return { ok: true, json: async () => ([{ name: 'ready-for-dev' }]) };
      }
    }
  );
  assert.equal(res.tokens, 30);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /\/repos\/MadebyNight\/nera-tasks\/issues\/4\/labels$/);
  assert.deepEqual(calls[1].body, { labels: ['ready-for-dev'] });
});

test('Stage 8: CLOUD-WORKER fallback priority, 30s disconnect grace, target_node=local guard & idle exemption', async (t) => {
  const { NeraStore } = await import('../cloud/db.mjs');
  const { createScheduler } = await import('../cloud/scheduler.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-cw-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new NeraStore(path.join(dir, 'test.db'));
  t.after(() => store.close());

  let fakeNow = 1000000;
  let nodes = [
    { node_id: 'MAC-MAIN', node_type: 'local', online: true, active_workers: 0, max_workers: 6, last_seen: fakeNow, is_idle_ready: false, idle_seconds: 10 },
    { node_id: 'CLOUD-WORKER', node_type: 'cloud-worker', online: true, active_workers: 0, max_workers: 1, last_seen: fakeNow, is_idle_ready: false, idle_seconds: 0 }
  ];
  const dispatches = [];
  const scheduler = createScheduler({
    store,
    lightWorker: { runTask: async () => {} },
    getNodes: () => nodes,
    sendToNode: (nodeId, msg) => { dispatches.push({ nodeId, taskId: msg.passport.task_id }); return true; },
    nowFn: () => fakeNow,
    cloudFallbackGraceMs: 30000
  });

  // 1. local online & idle -> auto task goes ONLY to MAC-MAIN, never CLOUD-WORKER
  const t1 = store.createTask({ source: 'mailbox', parent_task_id: 'root_triage', title: 'Task 1', body: 'code', priority: 1, target_node: 'auto', status: 'queued' });
  await scheduler.tick();
  assert.equal(dispatches.length, 1);
  assert.equal(dispatches[0].nodeId, 'MAC-MAIN');
  assert.equal(dispatches[0].taskId, t1.id);

  // 2. local disconnected < 30s -> auto task stays queued, not grabbed by CLOUD-WORKER
  nodes[0].online = false;
  nodes[0].offline_since = fakeNow;
  fakeNow += 15000; // +15s (< 30s grace)
  nodes[1].last_seen = fakeNow;
  const t2 = store.createTask({ source: 'mailbox', parent_task_id: 'root_triage', title: 'Task 2', body: 'code', priority: 2, is_long_running: 1, target_node: 'auto', status: 'queued' });
  await scheduler.tick();
  assert.equal(dispatches.length, 1);
  assert.equal(store.getTask(t2.id).status, 'queued');

  // 3. local offline >= 30s -> auto P2/long_running task routes to CLOUD-WORKER (exempt from 900s idle check)
  fakeNow += 16000; // total +31s (>= 30s grace)
  nodes[1].last_seen = fakeNow;
  await scheduler.tick();
  assert.equal(dispatches.length, 2);
  assert.equal(dispatches[1].nodeId, 'CLOUD-WORKER');
  assert.equal(dispatches[1].taskId, t2.id);

  // 4. explicit target_node='local' NEVER falls back to CLOUD-WORKER even after grace period
  const t3 = store.createTask({ source: 'mailbox', title: 'Task 3', body: 'local only', priority: 1, target_node: 'local', status: 'queued' });
  await scheduler.tick();
  assert.equal(dispatches.length, 2);
  assert.equal(store.getTask(t3.id).status, 'queued');
});
