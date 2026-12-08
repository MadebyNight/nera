import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  resetAppTokenCacheForTests,
  resolveGithubTokenAsync,
  runCli
} from '../cloud/github-credential-helper.mjs';
import { startPassportRunner } from '../local/runner.mjs';

function makeStdout() {
  let buf = '';
  return {
    write(chunk) { buf += String(chunk); },
    text() { return buf; }
  };
}

test('github-credential-helper: get protocol outputs GitHub App installation token', async () => {
  resetAppTokenCacheForTests();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-cred-test-'));
  try {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pemPath = path.join(tmpDir, 'github-app.pem');
    fs.writeFileSync(pemPath, privateKey.export({ type: 'pkcs1', format: 'pem' }), 'utf8');

    const envFile = path.join(tmpDir, 'worker.env');
    fs.writeFileSync(envFile, [
      'GITHUB_APP_ID=123456',
      'GITHUB_APP_INSTALLATION_ID=987654',
      `GITHUB_APP_PRIVATE_KEY_PATH=${pemPath}`,
      'GITHUB_TOKEN=ghp_fallback_token'
    ].join('\n'));

    let calledUrl = '';
    const fetchImpl = async (url, init) => {
      calledUrl = url;
      assert.equal(init.method, 'POST');
      assert.match(init.headers.Authorization, /^Bearer [A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
      return {
        ok: true,
        async json() {
          return {
            token: 'ghs_app_install_token_123',
            expires_at: new Date(Date.now() + 3600 * 1000).toISOString()
          };
        }
      };
    };

    const out = makeStdout();
    const code = await runCli({
      argv: ['get'],
      stdinText: 'protocol=https\nhost=github.com\n',
      env: {},
      envFiles: [envFile],
      fetchImpl,
      stdout: out
    });

    assert.equal(code, 0);
    assert.equal(calledUrl, 'https://api.github.com/app/installations/987654/access_tokens');
    assert.equal(
      out.text(),
      'protocol=https\nhost=github.com\nusername=x-access-token\npassword=ghs_app_install_token_123\n'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    resetAppTokenCacheForTests();
  }
});

test('github-credential-helper: --raw-token outputs plain token and falls back to GITHUB_TOKEN', async () => {
  resetAppTokenCacheForTests();
  const out = makeStdout();
  const code = await runCli({
    argv: ['--raw-token'],
    env: { GITHUB_TOKEN: 'ghp_personal_fallback_456' },
    envFiles: ['/nonexistent/worker.env'],
    stdout: out
  });
  assert.equal(code, 0);
  assert.equal(out.text(), 'ghp_personal_fallback_456\n');
});

test('github-credential-helper: ignores non-github hosts and handles store/erase', async () => {
  resetAppTokenCacheForTests();
  const out = makeStdout();
  const codeOther = await runCli({
    argv: ['get'],
    stdinText: 'protocol=https\nhost=gitlab.com\n',
    env: { GITHUB_TOKEN: 'ghp_should_not_leak' },
    envFiles: [],
    stdout: out
  });
  assert.equal(codeOther, 0);
  assert.equal(out.text(), '');

  assert.equal(await runCli({ argv: ['store'], env: {}, envFiles: [], stdout: makeStdout() }), 0);
  assert.equal(await runCli({ argv: ['erase'], env: {}, envFiles: [], stdout: makeStdout() }), 0);
});

test('github-credential-helper: non-personal owner uses GITHUB_TOKEN fallback', async () => {
  resetAppTokenCacheForTests();
  const token = await resolveGithubTokenAsync({
    repoUrl: 'https://github.com/other-org/some-repo.git',
    env: {
      GITHUB_APP_ID: '123',
      GITHUB_APP_INSTALLATION_ID: '456',
      GITHUB_TOKEN: 'ghp_other_org_token'
    },
    envFiles: [],
    fetchImpl: async () => {
      throw new Error('should not call GitHub App API for non-personal owner');
    }
  });
  assert.equal(token, 'ghp_other_org_token');
});

test('runner: injects dynamic GH_TOKEN into claude child env when passport.github_token is unset', async () => {
  const prevNodeType = process.env.NERA_NODE_TYPE;
  const prevGithubToken = process.env.GITHUB_TOKEN;
  const prevGhToken = process.env.GH_TOKEN;
  process.env.NERA_NODE_TYPE = 'cloud-worker';
  process.env.GITHUB_TOKEN = 'ghp_dynamic_runner_token';
  delete process.env.GH_TOKEN;

  try {
    let capturedEnv = null;
    const fakeSpawn = (_cmd, _args, opts) => {
      capturedEnv = opts.env;
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.pid = 99999;
      child.killed = false;
      child.kill = () => { child.killed = true; };
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'result', result: 'ok' }) + '\n'));
        child.emit('close', 0);
      });
      return child;
    };

    const runner = startPassportRunner(
      {
        id: 'pp_test_token_inject',
        task_id: 'task_test_token_inject',
        repo_url: 'https://github.com/MadebyNight/nera-tasks.git',
        prompt: 'test prompt',
        model_group: 'group/coding-fast'
      },
      {
        skipWorktree: true,
        spawnImpl: fakeSpawn
      }
    );

    const res = await runner.promise;
    assert.equal(res.status, 'completed');
    assert.equal(capturedEnv.GH_TOKEN, 'ghp_dynamic_runner_token');
    assert.equal(capturedEnv.GITHUB_TOKEN, 'ghp_dynamic_runner_token');
    assert.equal(capturedEnv.GIT_TERMINAL_PROMPT, '0');
  } finally {
    if (prevNodeType === undefined) delete process.env.NERA_NODE_TYPE;
    else process.env.NERA_NODE_TYPE = prevNodeType;
    if (prevGithubToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGithubToken;
    if (prevGhToken === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = prevGhToken;
  }
});
