#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ENV_FILES = ['/etc/nera/worker.env', '/etc/nera/cloud.env'];
let appTokenCache = { token: '', expiresAt: 0, keyId: '' };

function base64UrlEncode(input) {
  return Buffer.from(input).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

export function createGithubAppJwt(appId, privateKeyPem, nowSec = Math.floor(Date.now() / 1000)) {
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = base64UrlEncode(JSON.stringify({ iat: nowSec - 60, exp: nowSec + 540, iss: String(appId) }));
  const data = `${header}.${payload}`;
  const sig = crypto.createSign('RSA-SHA256').update(data).sign(privateKeyPem);
  return `${data}.${base64UrlEncode(sig)}`;
}

export function parseEnvContent(content) {
  const parsed = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    parsed[key] = val;
  }
  return parsed;
}

export function loadEnvFiles(env = { ...process.env }, envFiles = null) {
  const target = { ...env };
  const files = envFiles || (target.NERA_ENV_FILE ? [target.NERA_ENV_FILE] : DEFAULT_ENV_FILES);
  for (const filePath of files) {
    if (!filePath) continue;
    try {
      if (!fs.existsSync(filePath)) continue;
      const parsed = parseEnvContent(fs.readFileSync(filePath, 'utf8'));
      for (const [k, v] of Object.entries(parsed)) {
        if (!target[k] && v) {
          target[k] = v;
        }
      }
    } catch {
      // Ignore unreadable env files (e.g. cloud.env when running as non-root worker)
    }
  }
  return target;
}

export async function getGithubAppInstallationToken(fetchImpl = globalThis.fetch, env = process.env) {
  const appId = env.GITHUB_APP_ID || '';
  const installId = env.GITHUB_APP_INSTALLATION_ID || '';
  const pemPath = env.GITHUB_APP_PRIVATE_KEY_PATH || '/etc/nera/github-app.pem';
  if (!appId || !installId) return '';

  const keyId = `${appId}:${installId}:${pemPath}`;
  if (appTokenCache.token && appTokenCache.keyId === keyId && Date.now() < appTokenCache.expiresAt - 5 * 60 * 1000) {
    return appTokenCache.token;
  }

  let pem = env.GITHUB_APP_PRIVATE_KEY || '';
  if (!pem && pemPath) {
    try {
      if (fs.existsSync(pemPath)) {
        pem = fs.readFileSync(pemPath, 'utf8');
      }
    } catch {
      return '';
    }
  }
  if (!pem) return '';

  try {
    const jwt = createGithubAppJwt(appId, pem);
    const res = await fetchImpl(`https://api.github.com/app/installations/${installId}/access_tokens`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'nera-cloud'
      }
    });
    if (!res.ok) return '';
    const data = await res.json();
    if (!data?.token) return '';
    appTokenCache = {
      token: data.token,
      expiresAt: data.expires_at ? Date.parse(data.expires_at) : (Date.now() + 50 * 60 * 1000),
      keyId
    };
    return data.token;
  } catch {
    return '';
  }
}

export function extractOwnerRepoFromUrl(repoUrl) {
  const raw = String(repoUrl || '').trim();
  if (!raw) return '';
  const m = raw.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/i);
  if (m) return m[1];
  if (/^[^/]+\/[^/]+$/.test(raw)) return raw.replace(/\.git$/, '');
  return '';
}

export async function resolveGithubTokenAsync({
  ownerRepo = '',
  repoUrl = '',
  fetchImpl = globalThis.fetch,
  env = process.env,
  envFiles = null
} = {}) {
  const resolvedEnv = loadEnvFiles(env, envFiles);
  const targetRepo = ownerRepo || extractOwnerRepoFromUrl(repoUrl);
  const owner = String(targetRepo || '').split('/')[0].toLowerCase();
  const personalOwner = (resolvedEnv.GITHUB_PERSONAL_OWNER || 'madebynight').toLowerCase();
  const useAppFirst = !owner || owner === personalOwner;

  if (useAppFirst) {
    let botToken = resolvedEnv.GITHUB_BOT_TOKEN || '';
    if (!botToken && resolvedEnv.GITHUB_APP_ID && resolvedEnv.GITHUB_APP_INSTALLATION_ID) {
      botToken = await getGithubAppInstallationToken(fetchImpl, resolvedEnv);
    }
    if (botToken) return botToken;
  }

  return resolvedEnv.GITHUB_TOKEN || '';
}

export function parseGitCredentialInput(stdinText) {
  const attrs = {};
  for (const rawLine of String(stdinText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    attrs[key] = val;
  }
  return attrs;
}

export function formatGitCredentialResponse(token, host = 'github.com') {
  if (!token) return '';
  return [
    'protocol=https',
    `host=${host}`,
    'username=x-access-token',
    `password=${token}`,
    ''
  ].join('\n');
}

export function resetAppTokenCacheForTests() {
  appTokenCache = { token: '', expiresAt: 0, keyId: '' };
}

export async function runCli({
  argv = process.argv.slice(2),
  stdinText = '',
  env = process.env,
  envFiles = null,
  fetchImpl = globalThis.fetch,
  stdout = process.stdout
} = {}) {
  const cmd = argv[0] || '';
  if (cmd === '--raw-token') {
    const token = await resolveGithubTokenAsync({ env, envFiles, fetchImpl });
    if (!token) return 1;
    stdout.write(`${token}\n`);
    return 0;
  }

  if (cmd === 'get') {
    const attrs = parseGitCredentialInput(stdinText);
    const host = (attrs.host || 'github.com').toLowerCase();
    if (host !== 'github.com') return 0;
    const ownerRepo = attrs.path ? attrs.path.replace(/\.git$/, '').replace(/^\/+/, '') : '';
    const token = await resolveGithubTokenAsync({ ownerRepo, env, envFiles, fetchImpl });
    if (!token) return 1;
    stdout.write(formatGitCredentialResponse(token, 'github.com'));
    return 0;
  }

  if (cmd === 'store' || cmd === 'erase') {
    return 0;
  }

  return 1;
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const chunks = [];
  if (process.argv[2] === 'get' && !process.stdin.isTTY) {
    for await (const chunk of process.stdin) {
      chunks.push(chunk);
    }
  }
  const stdinText = Buffer.concat(chunks).toString('utf8');
  const code = await runCli({ argv: process.argv.slice(2), stdinText });
  process.exit(code);
}
