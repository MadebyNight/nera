import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveTaskScope } from '../cloud/task-context.mjs';
import { resolveTaskExecution } from '../cloud/task-capabilities.mjs';
import { createScheduler } from '../cloud/scheduler.mjs';
import { NeraStore } from '../cloud/db.mjs';
import { startPassportRunner } from '../local/runner.mjs';
import { reportClaudeHook, taskScopeDenial } from '../local/claude-hooks.mjs';

const inventory = '请执行一次只读盘点，同步 MadebyNight/agent-memory 最新代码与架构，不要修改任何代码或配置。查看最近15条 git log --oneline，梳理核心模块与调度链路。如有待配置或测试覆盖短板，一并列出。请只读关键文件，精炼摘要回传即可。';
const readOnlyEnv = { NERA_TASK_SCOPE: 'read_only' };

test('a read-only inventory does not interpret coverage questions or version commands as test authorization', () => {
  assert.deepEqual(resolveTaskScope({ body: inventory }), { mode: 'read_only', allow_tests: false, allow_install: false, allow_build: false });
  for (const body of ['只读检查，运行 node -v 和 git --version。', '只读检查，不要运行测试，也不要安装依赖。', 'Read-only review. Do not run tests or install dependencies.']) {
    const scope = resolveTaskScope({ body });
    assert.equal(scope.mode, 'read_only');
    assert.equal(scope.allow_tests, false, body);
    assert.equal(scope.allow_install, false, body);
  }
  for (const body of ['只读代码，运行 npm test 并回报结果。', '只读，允许 npm test', 'Read-only verification: run tests and report output.', 'Read-only review. Do not edit source, but run tests and build.']) {
    assert.equal(resolveTaskScope({ body }).allow_tests, true, body);
  }
  assert.equal(resolveTaskScope({ body: '只读检查，请安装依赖后执行 npm test 和构建验证。' }).allow_install, true);
  assert.equal(resolveTaskScope({ body: '只读检查，运行构建验证。' }).allow_build, true);
  assert.equal(resolveTaskScope({ body: '只读，允许 npm run build' }).allow_build, true);
  assert.deepEqual(resolveTaskScope({ body: '修复执行器，补测试。' }), { mode: 'standard' });
});

test('read-only scope follows user continuations without inheriting an assistant instruction to run tests', () => {
  const task = { id: 'next', thread_id: 'thread', title: '继续', body: '继续，回传摘要。' };
  const previousTasks = [{ id: 'prior', thread_id: 'thread', title: '盘点', body: inventory }];
  const history = [{ direction: 'outbound', content: '我会安装依赖并运行 npm test。' }];
  const execution = resolveTaskExecution(task, { history, previousTasks });
  assert.equal(execution.task_scope.mode, 'read_only');
  assert.equal(execution.task_scope.allow_tests, false);
  assert.equal(resolveTaskExecution({ ...task, body: '新任务：修复执行器。' }, { history, previousTasks }).task_scope.mode, 'standard');
  assert.equal(resolveTaskExecution({ ...task, body: '继续，现在修改代码修复问题。' }, { history, previousTasks }).task_scope.mode, 'standard');
  assert.equal(resolveTaskExecution({ ...task, body: '继续，不允许修改任何文件，只要摘要。' }, { history, previousTasks }).task_scope.mode, 'read_only');
  const priorTest = [{ ...previousTasks[0], body: '只读代码，运行 npm test。' }];
  assert.equal(resolveTaskExecution({ ...task, body: '继续只读，禁止测试。' }, { history, previousTasks: priorTest }).task_scope.allow_tests, false);
});

test('scheduler dispatches a read-only inventory with its scope, supervision checkpoint and a single inspection engine', async t => {
  const store = new NeraStore(':memory:');
  t.after(() => store.close());
  const task = store.createTask({ source: 'diagnostic', title: '同步架构', body: inventory, priority: 0, target_node: 'auto' });
  let dispatched;
  const scheduler = createScheduler({ store, getNodes: () => [{ node_id: 'fixture', online: true, last_seen: Date.now(), max_workers: 1 }],
    sendToNode: (_id, message) => { dispatched = message.passport; return true; },
    lightWorker: { runTask: async () => assert.fail('source inspection reached the answer-only worker') }
  });
  await scheduler.tick();
  assert.equal(dispatched.task_id, task.id);
  assert.equal(dispatched.task_scope.mode, 'read_only');
  assert.equal(dispatched.task_scope.allow_tests, false);
  assert.equal(dispatched.engine, 'claude-p');
  assert.equal(dispatched.max_duration_sec, 1800);
  assert.equal(dispatched.max_tokens, 0);
  assert.equal(dispatched.timeout_policy, 'supervised');
  assert.equal(dispatched.expires_at, store.getPassport(dispatched.id).expires_at);
});

test('scope corrections stop unsolicited test/install workflows but preserve reads and explicitly requested verification', () => {
  for (const command of ['npm test 2>&1 | tail -20', 'cd repo && npm ci --no-audit', 'timeout 240 npm run test:unit', 'env CI=1 bash -lc "node --test tests/unit.mjs"', 'npx vitest run', 'python3 -m pytest', 'go test ./...']) {
    assert.ok(taskScopeDenial({ tool_name: 'Bash', tool_input: { command } }, readOnlyEnv), command);
  }
  for (const command of ['git log --oneline -15', 'git status --short', 'git grep -n "commit"', 'git log --grep "merge"', 'git show --format=%s commit', 'go help test', 'cat package.json', 'rg "npm test" README.md', 'printf "example; npm test"', 'node -v', 'npm ls --depth=0']) {
    assert.equal(taskScopeDenial({ tool_name: 'Bash', tool_input: { command } }, readOnlyEnv), null, command);
  }
  assert.equal(taskScopeDenial({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, { ...readOnlyEnv, NERA_SCOPE_ALLOW_TESTS: '1' }), null);
  assert.equal(taskScopeDenial({ tool_name: 'Bash', tool_input: { command: 'npm ci' } }, { ...readOnlyEnv, NERA_SCOPE_ALLOW_INSTALL: '1' }), null);
  assert.equal(taskScopeDenial({ tool_name: 'Bash', tool_input: { command: 'npm run build' } }, { ...readOnlyEnv, NERA_SCOPE_ALLOW_BUILD: '1' }), null);
  assert.equal(taskScopeDenial({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, {}), null);
  const scope = resolveTaskScope({ body: '只读源码，把报告写到 .cache/review.md' });
  assert.deepEqual(scope.report_paths, ['.cache/review.md']);
  const reportEnv = { ...readOnlyEnv, NERA_SCOPE_REPORT_PATHS: JSON.stringify([path.resolve('.cache/review.md')]) };
  assert.equal(taskScopeDenial({ tool_name: 'Write', tool_input: { file_path: path.resolve('.cache/review.md') } }, reportEnv), null);
  assert.equal(taskScopeDenial({ tool_name: 'Write', tool_input: { file_path: path.resolve('cloud/server.mjs') } }, reportEnv), 'file_write');
  const finalizing = { ...reportEnv, NERA_SCOPE_DEADLINE_AT: String(Date.now() + 30000) };
  assert.equal(taskScopeDenial({ tool_name: 'Read', tool_input: { file_path: 'cloud/server.mjs' } }, finalizing), null);
  assert.equal(taskScopeDenial({ tool_name: 'Write', tool_input: { file_path: path.resolve('.cache/review.md') } }, finalizing), null);
});

test('the installed hook emits a recoverable scope decision even if telemetry is unavailable', () => {
  const hook = fileURLToPath(new URL('../local/claude-hooks.mjs', import.meta.url));
  const processResult = spawnSync(process.execPath, [hook], { encoding: 'utf8', timeout: 4000,
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm ci' } }),
    env: { ...process.env, ...readOnlyEnv, NERA_CLOUD_URL: 'http://127.0.0.1:1' }
  });
  assert.equal(processResult.status, 0, processResult.stderr);
  const output = JSON.parse(processResult.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, 'PreToolUse');
  assert.equal(output.permissionDecision, 'deny');
  assert.match(output.permissionDecisionReason, /dependency_install/);
});

test('runner preserves the answer after a scope correction and excludes parent daemon state paths', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-read-only-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keys = ['NERA_LOCAL_STATUS_FILE','NERA_LOCAL_OUTBOX_FILE','NERA_NODE_DIR','NERA_SUPERVISOR_PID'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const key of keys) process.env[key] = path.join(root, 'parent-' + key);
  t.after(() => { for (const key of keys) if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; });
  for (const mode of ['scope-correction', 'other-denial', 'standard']) {
    const readOnly = mode !== 'standard';
    let captured;
    const runner = startPassportRunner({ id: 'fixture-' + readOnly, task_id: 'fixture-task', prompt: inventory,
      ...(readOnly ? { task_scope: resolveTaskScope({ body: inventory }) } : {}), max_duration_sec: 5 }, {
      workspaceRoot: root, skipWorktree: true, apiToken: 'fixture-hook-token',
      spawnImpl: (_command, args, options) => {
        captured = { args, env: options.env };
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
        child.stdin.end = () => setImmediate(async () => {
          const denied = { tool_name: 'Bash', tool_use_id: 'scope-fixture', tool_input: { command: 'npm test' } };
          if (mode === 'scope-correction') {
            let telemetry;
            const result = await reportClaudeHook(JSON.stringify({ hook_event_name: 'PreToolUse', ...denied }), options.env,
              async (_url, init) => { telemetry = JSON.parse(init.body); return new Response(null, { status: 204 }); });
            assert.equal(result.hookSpecificOutput.permissionDecision, 'deny');
            assert.equal(telemetry.event, 'scope_redirected');
          }
          child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'Requested source summary, with tests not run.', permission_denials: [denied] })));
          child.emit('close', 0);
        });
        return child;
      }
    });
    const result = await runner.promise;
    assert.equal(result.status, mode === 'scope-correction' ? 'completed' : 'failed');
    assert.equal(captured.args.includes('--append-system-prompt'), readOnly);
    for (const key of keys) assert.equal(captured.env[key], undefined, key);
    assert.equal(captured.env.NERA_TASK_ID, 'fixture-task');
    assert.equal(captured.env.NERA_API_TOKEN, 'fixture-hook-token');
  }
});

test('runner treats explicit stream-json success result as completed even if CLI teardown exits non-zero', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-stream-success-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const runCase = async (eventObj, exitCode) => {
    const runner = startPassportRunner({ id: 'pp-stream-' + exitCode, task_id: 'task-stream-' + exitCode, prompt: 'read-only check', max_duration_sec: 5 }, {
      workspaceRoot: root, skipWorktree: true, apiToken: 'fixture-hook-token',
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.stdin = new EventEmitter();
        child.stdin.end = () => setImmediate(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify(eventObj) + '\n'));
          child.emit('close', exitCode);
        });
        return child;
      }
    });
    return runner.promise;
  };
  const okRes = await runCase({ type: 'result', subtype: 'success', is_error: false, result: '完整只读盘点报告' }, 1);
  assert.equal(okRes.status, 'completed');
  assert.equal(okRes.exit_code, 0);
  assert.equal(okRes.accept_report, '完整只读盘点报告');

  const errRes = await runCase({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'failed' }, 1);
  assert.equal(errRes.status, 'failed');
  assert.equal(errRes.exit_code, 1);
});
