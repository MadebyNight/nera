import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { createCloudServer } from '../cloud/server.mjs';
import { NeraStore } from '../cloud/db.mjs';
import { startPassportRunner } from '../local/runner.mjs';

test('POST /api/nodes/github-token authenticates node + active passport and returns a fresh token', async t => {
  const prevToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'fresh-installation-token';
  t.after(() => { if (prevToken === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = prevToken; });

  const store = new NeraStore(':memory:');
  const app = createCloudServer({ store, apiToken: 'admin-tok', nodeSecret: 'node-sec', schedulerIntervalMs: 60000 });
  t.after(() => app.stop());

  const { token: nodeToken } = store.registerNodeToken({ node_id: 'NODE-A', os: 'win32', work_dir: 'E:/tmp' });
  const { token: otherToken } = store.registerNodeToken({ node_id: 'NODE-B', os: 'linux', work_dir: '/tmp' });
  const task = store.createTask({ source: 'github_issue', target_repo: 'MadebyNight/agent-memory', title: 'Test', body: 'Body' });
  const pp = store.createPassport({ task_id: task.id, node_id: 'NODE-A', engine: 'claude-p', model_group: 'group/coding-fast', status: 'active' });

  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const unauth = await fetch(`${baseUrl}/api/nodes/github-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-nera-node-id': 'NODE-A', Authorization: 'Bearer wrong' },
    body: JSON.stringify({ passport_id: pp.id })
  });
  assert.equal(unauth.status, 401);

  const foreign = await fetch(`${baseUrl}/api/nodes/github-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-nera-node-id': 'NODE-B', Authorization: `Bearer ${otherToken}` },
    body: JSON.stringify({ passport_id: pp.id })
  });
  assert.equal(foreign.status, 403);

  const ok = await fetch(`${baseUrl}/api/nodes/github-token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-nera-node-id': 'NODE-A', Authorization: `Bearer ${nodeToken}` },
    body: JSON.stringify({ passport_id: pp.id })
  });
  assert.equal(ok.status, 200);
  const data = await ok.json();
  assert.equal(data.token, 'fresh-installation-token');
  assert.equal(data.expires_in_sec, 3600);
});

test('runner configures dynamic git credential helper and resumes from unpushed prior version branch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-resume-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const originDir = path.join(root, 'origin.git');
  const seedDir = path.join(root, 'seed');
  spawnSync('git', ['init', '--bare', originDir], { encoding: 'utf8' });
  spawnSync('git', ['init', '-b', 'main', seedDir], { encoding: 'utf8' });
  spawnSync('git', ['-C', seedDir, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
  spawnSync('git', ['-C', seedDir, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
  fs.writeFileSync(path.join(seedDir, 'README.md'), 'init\n');
  spawnSync('git', ['-C', seedDir, 'add', 'README.md'], { encoding: 'utf8' });
  spawnSync('git', ['-C', seedDir, 'commit', '-m', 'init'], { encoding: 'utf8' });
  spawnSync('git', ['-C', seedDir, 'remote', 'add', 'origin', originDir], { encoding: 'utf8' });
  spawnSync('git', ['-C', seedDir, 'push', '-u', 'origin', 'main'], { encoding: 'utf8' });

  const workspaceRoot = path.join(root, 'ws');
  // First run creates an unpushed commit on self-iter/task-17-v1
  const firstRunner = startPassportRunner({
    id: 'pp_retry_1',
    task_id: 'task-17',
    repo_url: originDir,
    worktree_branch: 'self-iter/task-17-v1',
    github_token: 'initial-1h-token',
    prompt: 'Start task 17',
    workspace_mode: 'repository',
    max_duration_sec: 10
  }, {
    workspaceRoot,
    nodeId: 'NODE-A',
    cloudUrl: 'http://127.0.0.1:8787',
    apiToken: 'node-secret-tok',
    spawnImpl: () => {
      const wt = path.join(workspaceRoot, 'worktrees', 'pp_retry_1');
      spawnSync('git', ['-C', wt, 'config', 'user.email', 'test@example.com'], { encoding: 'utf8' });
      spawnSync('git', ['-C', wt, 'config', 'user.name', 'Test'], { encoding: 'utf8' });
      fs.writeFileSync(path.join(wt, 'work.txt'), 'prior progress\n');
      spawnSync('git', ['-C', wt, 'add', 'work.txt'], { encoding: 'utf8' });
      spawnSync('git', ['-C', wt, 'commit', '-m', 'prior progress'], { encoding: 'utf8' });
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.write = () => {};
      child.stdin.end = () => setImmediate(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'Push failed' }) + '\n'));
        child.emit('close', 1);
      });
      return child;
    }
  });
  await firstRunner.promise;

  let capturedEnv;
  let capturedPrompt = '';
  const runner = startPassportRunner({
    id: 'pp_retry_2',
    task_id: 'task-17',
    repo_url: originDir,
    worktree_branch: 'self-iter/task-17-v2',
    github_token: 'initial-1h-token',
    prompt: 'Finish task 17',
    workspace_mode: 'repository',
    max_duration_sec: 10
  }, {
    workspaceRoot,
    nodeId: 'NODE-A',
    cloudUrl: 'http://127.0.0.1:8787',
    apiToken: 'node-secret-tok',
    spawnImpl: (_cmd, _args, options) => {
      capturedEnv = options.env;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = new EventEmitter();
      child.stdin.write = chunk => { if (chunk) capturedPrompt += chunk.toString('utf8'); };
      child.stdin.end = chunk => {
        if (chunk) capturedPrompt += chunk.toString('utf8');
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'Done' }) + '\n'));
          child.emit('close', 0);
        });
      };
      return child;
    }
  });

  const res = await runner.promise;
  assert.equal(res.status, 'completed');
  assert.equal(capturedEnv.GIT_CONFIG_KEY_0, 'credential.https://github.com.helper');
  assert.match(capturedEnv.GIT_CONFIG_VALUE_0, /\.nera-cred-pp_retry_2\.mjs/);
  assert.match(capturedPrompt, /\[Nera Resume\].*self-iter\/task-17-v1/);
  // Verify prior commit's file was inherited into the new worktree
  assert.equal(fs.existsSync(path.join(workspaceRoot, 'worktrees', 'pp_retry_2', 'work.txt')), true);
});
