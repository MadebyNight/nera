import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NeraStore } from '../cloud/db.mjs';
import { createIssueIngress } from '../cloud/issue-ingress.mjs';
import { syncRepoCache } from '../nera_gate/repo_manager.mjs';
import { assembleL2Context } from '../nera_gate/gate_l2.mjs';
import { autonomyGuardrailReason, taskScopeDenial } from '../local/claude-hooks.mjs';

function issuePayload(repo, login, number = 1) {
  return {
    action: 'opened',
    repository: { full_name: repo, default_branch: 'main' },
    issue: { number, title: 'Task ' + number, body: 'Body', state: 'open', updated_at: new Date().toISOString(),
      labels: [], user: { login } }
  };
}

test('webhook allowlists reject unauthorized repo or author before any task mutation', () => {
  const store = new NeraStore(':memory:');
  const events = [];
  const ingress = createIssueIngress({
    store, gateRunner: {}, parseMeta: () => ({ priority: 1, targetNode: 'auto' }),
    emitTelemetry: event => { events.push(event); store.insertTelemetryEvent(event); },
    schedule: () => {}, abortWork: () => {}, stopped: () => false, configuredRepo: 'Owner/Repo',
    syncLabel: async () => {},
    allowedRepos: 'Owner/Repo', allowedAuthors: 'alice'
  });
  try {
    ingress.handle('issues', issuePayload('Other/Repo', 'alice', 1), 'delivery-1');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
    assert.ok(events.some(event => event.layer === 'ingress' && event.event === 'webhook_rejected'
      && event.payload?.reason === 'repo_not_allowed'));

    ingress.handle('issues', issuePayload('Owner/Repo', 'mallory', 2), 'delivery-2');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 0);
    assert.ok(events.some(event => event.event === 'webhook_rejected' && event.payload?.reason === 'author_not_allowed'));

    ingress.handle('issues', issuePayload('Owner/Repo', 'alice', 3), 'delivery-3');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM tasks').get().n, 1);
  } finally { store.close(); }
});

test('git sync authenticates through GIT_CONFIG extraheader and never embeds the token', () => {
  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-repo-manager-'));
  const invocations = [];
  try {
    syncRepoCache({ target_repo: 'Owner/Repo', base_branch: 'main' }, { workspaceDir, githubToken: 'super-secret-token' }, {
      spawnSyncImpl: (bin, args, options) => { invocations.push({ bin, args, options }); return { status: 0, stdout: '', stderr: '' }; }
    });
    assert.equal(invocations.length, 1);
    const { args, options } = invocations[0];
    assert.equal(args.join(' ').includes('super-secret-token'), false);
    assert.equal(args.includes('https://github.com/Owner/Repo.git'), true);
    assert.equal(options.env.GIT_CONFIG_COUNT, '1');
    assert.equal(options.env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
    assert.match(options.env.GIT_CONFIG_VALUE_0, /^AUTHORIZATION: basic /);
    assert.equal(Buffer.from(options.env.GIT_CONFIG_VALUE_0.split(' ').pop(), 'base64').toString('utf8'),
      'x-access-token:super-secret-token');
  } finally { fs.rmSync(workspaceDir, { recursive: true, force: true }); }
});

test('L2 context refuses symlinks that resolve outside the repository root', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-l2-symlink-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-l2-outside-'));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); fs.rmSync(outside, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, 'openspec', 'specs', 'auth'), { recursive: true });
  fs.writeFileSync(path.join(root, 'visible.js'), 'export const visible = true;\n');
  fs.writeFileSync(path.join(outside, 'secret.js'), 'HOST_SECRET_DO_NOT_LEAK\n');
  try {
    fs.symlinkSync(outside, path.join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  } catch {
    t.skip('symlinks are not permitted on this filesystem');
    return;
  }
  const parsed = { change_id: 'issue-1', proposal_md: 'Review visible.js and linked/secret.js for context.',
    deltas: { auth: '#### Requirement: Auth\n#### Scenario: Read linked/secret.js' } };
  const context = assembleL2Context(root, parsed, { maxChars: 60000 });
  assert.match(context, /visible\.js/);
  assert.equal(context.includes('HOST_SECRET_DO_NOT_LEAK'), false);
});

test('autonomous mode allows working-branch pushes but blocks protected-branch, force, PR merge and outside deletes', () => {
  const env = { NERA_AUTONOMY_MODE: 'autonomous', NERA_WORKTREE_ROOT: process.cwd() };
  const bash = command => ({ tool_name: 'Bash', tool_input: { command } });
  for (const command of ['npm test', 'git status --short', 'git push origin nera/task-17', 'rm -rf node_modules'])
    assert.equal(autonomyGuardrailReason(bash(command), env), null, command);
  assert.equal(autonomyGuardrailReason(bash('git push origin main'), env), 'protected_branch_push');
  assert.equal(autonomyGuardrailReason(bash('git push --force origin main'), env), 'protected_branch_push');
  assert.equal(autonomyGuardrailReason(bash('git push -f origin nera/task-17'), env), 'force_push');
  assert.equal(autonomyGuardrailReason(bash('gh pr merge 17 --squash'), env), 'pr_merge');
  const outside = path.join(os.tmpdir(), 'nera-outside-' + process.pid);
  assert.equal(autonomyGuardrailReason(bash('rm -rf ' + outside), env), 'destructive_outside_worktree');
  assert.equal(autonomyGuardrailReason(bash('git push origin main'), { ...env, NERA_AUTONOMY_MODE: 'restricted' }), null);
  // Read-only scope remains enforced alongside the default autonomous guardrail.
  assert.equal(taskScopeDenial(bash('npm test'), { NERA_TASK_SCOPE: 'read_only' }), 'unrequested_tests');
  assert.equal(taskScopeDenial(bash('git push origin nera/task-17'), { NERA_TASK_SCOPE: 'read_only' }), 'repository_write');
});
