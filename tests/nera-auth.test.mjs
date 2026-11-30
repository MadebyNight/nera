import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCloudServer } from '../cloud/server.mjs';
import { createTotpGate, base32Encode, generateTotpCode } from '../gateway/totp-gate.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nera-auth-'));
}

async function startCloud(t, options = {}) {
  const dir = makeTempDir();
  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    memoryDir: path.join(dir, 'memory'),
    apiToken: 'test-token',
    nodeSecret: 'node-secret',
    schedulerIntervalMs: 60000,
    ...options
  });
  const { port } = await server.start(0, '127.0.0.1');
  t.after(() => server.stop());
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function firstSetCookie(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  return list[0] || res.headers.get('set-cookie') || '';
}

test('2FA off by default: ?token= opens the console and issues a session cookie', async (t) => {
  const { baseUrl } = await startCloud(t, { totpEnabled: false });

  const unauth = await fetch(`${baseUrl}/`);
  assert.equal(unauth.status, 401);
  assert.match(await unauth.text(), /需要访问令牌/);

  const page = await fetch(`${baseUrl}/?token=test-token`);
  assert.equal(page.status, 200);
  const cookie = firstSetCookie(page).split(';')[0];
  assert.match(cookie, /^nera_2fa=/);

  const snapshot = await fetch(`${baseUrl}/api/console/snapshot`, {
    headers: { Cookie: cookie }
  });
  assert.equal(snapshot.status, 200);

  const login = await fetch(`${baseUrl}/_nera_auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=000000'
  });
  assert.equal(login.status, 404);
  assert.equal((await login.json()).error, 'totp_disabled');
});

test('2FA enabled: login page, valid code issues cookie, invalid code rejected', async (t) => {
  const secret = base32Encode(crypto.randomBytes(20));
  const { baseUrl } = await startCloud(t, { totpEnabled: true, totpSecret: secret });

  const unauth = await fetch(`${baseUrl}/`);
  assert.equal(unauth.status, 401);
  assert.match(await unauth.text(), /Nera 身份验证器/);

  const bad = await fetch(`${baseUrl}/_nera_auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'code=000000'
  });
  assert.equal(bad.status, 401);

  const login = await fetch(`${baseUrl}/_nera_auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `code=${generateTotpCode(secret)}`,
    redirect: 'manual'
  });
  assert.equal(login.status, 302);
  const cookie = firstSetCookie(login).split(';')[0];

  const page = await fetch(`${baseUrl}/`, { headers: { Cookie: cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Nera 全链路网状拓扑监控台/);
});

test('2FA switch fails fast when enabled without a secret or when the gate is disabled', async () => {
  const dir = makeTempDir();
  const server = createCloudServer({
    dbPath: path.join(dir, 'nera.db'),
    memoryDir: path.join(dir, 'memory'),
    apiToken: 'test-token',
    totpEnabled: true,
    totpSecret: ''
  });
  await assert.rejects(() => server.start(0, '127.0.0.1'), /NERA_TOTP_SECRET/);
  server.store.close();

  const gate = createTotpGate({ enabled: false });
  assert.equal(gate.enabled, false);
  await assert.rejects(() => gate.start(0, '127.0.0.1'), /disabled/);
});
