import crypto from 'node:crypto';
import fs from 'node:fs';
import { repositoryName } from './task-context.mjs';
import { withAbortDeadline } from './task-settlement.mjs';

export const STATE_LABELS = ['状态：已完成', '状态：待澄清', '状态：排队中', '状态：执行中', '状态：验收中', '状态：待人工介入', '状态：已暂停'];

let appTokenCache = { token: '', expiresAt: 0, keyId: '' };

export function verifyGithubSignature(rawBody, signatureHeader, secret, allowInsecureDev = false) {
  if (!secret) return allowInsecureDev;
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(signatureHeader);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function parseIssueMeta(labels = [], repoFull = '') {
  const rawNames = labels.map((l) => (typeof l === 'string' ? l : l?.name || '').trim());
  const lower = rawNames.map((n) => n.toLowerCase());

  let priority = 1;
  if (lower.includes('prio:p0') || lower.includes('p0') || rawNames.includes('P0-紧急')) priority = 0;
  else if (lower.includes('prio:p2') || lower.includes('p2') || rawNames.includes('P2-闲时')) priority = 2;

  const isSelfIter = repositoryName(repoFull)?.toLowerCase()
    === repositoryName(process.env.NERA_ENGINE_REPO || 'MadebyNight/agent-memory')?.toLowerCase();
  const isLongRunning = (lower.includes('type:long-running') || rawNames.includes('长期挂载')) ? 1 : 0;

  let targetNode = 'local';
  let engine = priority === 0 ? 'claude-team' : 'claude-p';
  let modelGroup = priority === 0 ? 'group/coding-heavy' : 'group/coding-fast';

  if (rawNames.includes('功能开发') || rawNames.includes('重构优化') || rawNames.includes('自身迭代')) {
    modelGroup = 'group/coding-heavy';
  } else if (rawNames.includes('问题修复') || rawNames.includes('运维部署')) {
    modelGroup = 'group/coding-fast';
  } else if (rawNames.includes('调研方案')) {
    targetNode = 'cloud';
    engine = 'cloud-light';
    modelGroup = 'group/nera-brain';
  }

  if (rawNames.includes('团队协作')) engine = 'claude-team';
  if (rawNames.includes('仅云端执行')) {
    targetNode = 'cloud';
    engine = 'cloud-light';
    modelGroup = 'group/nera-brain';
  }

  return { priority, isSelfIter, isLongRunning, targetNode, engine, modelGroup };
}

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

export async function getGithubAppInstallationToken(fetchImpl = globalThis.fetch, env = process.env, {
  signal,
  timeoutMs = 10000,
  throwOnTransient = false
} = {}) {
  const appId = env.GITHUB_APP_ID || '';
  const installId = env.GITHUB_APP_INSTALLATION_ID || '';
  const pemPath = env.GITHUB_APP_PRIVATE_KEY_PATH || '/etc/nera/github-app.pem';
  if (!appId || !installId) return '';
  const keyId = `${appId}:${installId}:${pemPath}`;
  if (appTokenCache.token && appTokenCache.keyId === keyId && Date.now() < appTokenCache.expiresAt - 5 * 60 * 1000) {
    return appTokenCache.token;
  }
  let pem = env.GITHUB_APP_PRIVATE_KEY || '';
  if (!pem && fs.existsSync(pemPath)) {
    pem = fs.readFileSync(pemPath, 'utf8');
  }
  if (!pem) return '';
  try {
    const jwt = createGithubAppJwt(appId, pem);
    const data = await withAbortDeadline(async (requestSignal) => {
      const res = await fetchImpl(`https://api.github.com/app/installations/${installId}/access_tokens`, {
        method: 'POST',
        signal: requestSignal,
        headers: {
          Authorization: `Bearer ${jwt}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'nera-cloud'
        }
      });
      if (!res.ok) {
        if ([408, 425, 429].includes(res.status) || res.status >= 500) {
          throw Object.assign(new Error('GitHub token HTTP ' + res.status), { retryable: true });
        }
        return null;
      }
      return res.json();
    }, {
      signal,
      timeoutMs,
      timeoutCode: 'github_token_timeout'
    });
    if (!data?.token) return '';
    appTokenCache = {
      token: data.token,
      expiresAt: data.expires_at ? Date.parse(data.expires_at) : (Date.now() + 50 * 60 * 1000),
      keyId
    };
    return data.token;
  } catch (error) {
    if (throwOnTransient && (signal?.aborted || error.retryable || error instanceof TypeError || error instanceof SyntaxError)) {
      error.retryable = true;
      throw error;
    }
    return '';
  }
}

export function resolveGithubTokenCandidates(ownerRepo, env = process.env) {
  const owner = String(ownerRepo || '').split('/')[0].toLowerCase();
  const personalOwner = (env.GITHUB_PERSONAL_OWNER || 'madebynight').toLowerCase();
  const botToken = env.GITHUB_BOT_TOKEN || '';
  const personalToken = env.GITHUB_TOKEN || '';
  if (owner === personalOwner && botToken) {
    return personalToken && personalToken !== botToken ? [botToken, personalToken] : [botToken];
  }
  return personalToken ? [personalToken] : [];
}

export function resolveGithubToken(ownerRepo, env = process.env) {
  return resolveGithubTokenCandidates(ownerRepo, env)[0] || '';
}

export async function resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl = globalThis.fetch, env = process.env, requestOptions = {}) {
  const owner = String(ownerRepo || '').split('/')[0].toLowerCase();
  const personalOwner = (env.GITHUB_PERSONAL_OWNER || 'madebynight').toLowerCase();
  let botToken = env.GITHUB_BOT_TOKEN || '';
  if (owner === personalOwner && !botToken && env.GITHUB_APP_ID && env.GITHUB_APP_INSTALLATION_ID) {
    try { botToken = await getGithubAppInstallationToken(fetchImpl, env, requestOptions); }
    catch (error) { if (!env.GITHUB_TOKEN) throw error; }
  }
  const personalToken = env.GITHUB_TOKEN || '';
  if (owner === personalOwner && botToken) {
    return personalToken && personalToken !== botToken ? [botToken, personalToken] : [botToken];
  }
  return personalToken ? [personalToken] : [];
}

export async function resolveWorkingGithubToken(ownerRepo, fetchImpl = globalThis.fetch, env = process.env, requestOptions = {}) {
  const candidates = await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl, env, requestOptions);
  if (candidates.length <= 1 || !ownerRepo || !ownerRepo.includes('/')) return candidates[0] || '';
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${ownerRepo}`, {
      method: 'GET',
      signal: requestOptions.signal,
      headers: {
        Authorization: `Bearer ${candidates[0]}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'nera-cloud'
      }
    });
    if (res.status === 403 || res.status === 404) return candidates[1];
  } catch {}
  return candidates[0];
}

export async function githubFetchWithFallback(url, init, ownerRepo, fetchImpl = globalThis.fetch, requestOptions = {}) {
  const signal = init.signal || requestOptions.signal;
  const tokens = await resolveGithubTokenCandidatesAsync(ownerRepo, fetchImpl, process.env, { ...requestOptions, signal });
  let lastRes = null;
  for (let i = 0; i < tokens.length; i += 1) {
    const headers = {
      ...(init.headers || {}),
      Authorization: `Bearer ${tokens[i]}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'nera-cloud',
      'Content-Type': 'application/json'
    };
    const res = await withAbortDeadline(async (requestSignal) => {
      const response = await fetchImpl(url, { ...init, headers, signal: requestSignal });
      // Include body reads in the HTTP deadline; headers alone are not delivery.
      const body = typeof response.text === 'function'
        ? await response.text()
        : JSON.stringify(await response.json());
      return new Response([204, 205, 304].includes(response.status) ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers
      });
    }, { ...requestOptions, signal, timeoutCode: 'github_http_timeout' });
    if (res.ok) return res;
    lastRes = res;
    if (![401, 403, 404].includes(res.status)) return res;
  }
  return lastRes;
}

export async function syncGithubIssueStateLabel(externalRef, nextLabel, fetchImpl = globalThis.fetch, requestOptions = {}) {
  if (typeof externalRef !== 'string') return false;
  const match = externalRef.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+)/);
  if (!match) return false;
  const [, owner, repo, number] = match;
  const ownerRepo = `${owner}/${repo}`;
  try {
    const issueRes = await githubFetchWithFallback(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, { method: 'GET' }, ownerRepo, fetchImpl, requestOptions);
    if (!issueRes || !issueRes.ok) return false;
    const issue = await issueRes.json();
    const kept = (issue.labels || [])
      .map((l) => (typeof l === 'string' ? l : l?.name))
      .filter((n) => n && !STATE_LABELS.includes(n) && (!nextLabel?.startsWith('gate:') || (!n.startsWith('gate:') && n !== 'ready-for-dev')));
    if (nextLabel) kept.push(nextLabel);
    const patchRes = await githubFetchWithFallback(`https://api.github.com/repos/${owner}/${repo}/issues/${number}`, {
      method: 'PATCH',
      body: JSON.stringify({ labels: kept })
    }, ownerRepo, fetchImpl, requestOptions);
    return Boolean(patchRes && patchRes.ok);
  } catch {
    return false;
  }
}

export function createGithubDelivery({ store, fetchImpl, githubRequestOptions }) {
  return async function deliverGithub(task, row, pp, { signal, watchOnly = false, ciFinal = false } = {}) {
    const match = String(task.external_ref).match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)\/?$/i);
    if (!match) throw new Error('github_issue_reference_missing');
    const [, repo, number] = match;
    const url = 'https://api.github.com/repos/' + repo + '/issues/' + number;
    const assertCurrent = () => {
      signal?.throwIfAborted();
      const current = store.getTask(task.id);
      const result = store.db.prepare('SELECT outcome FROM task_results WHERE passport_id=?').get(pp.id);
      if (!current || current.version !== task.version || current.status === 'cancelled'
        || (!ciFinal && result?.outcome !== row.outcome)
        || (ciFinal && result && result.outcome !== 'done')
        || (!ciFinal && row.outcome === 'done' && store.getPassport(pp.id)?.status === 'revoked')) {
        throw new Error('github_delivery_superseded');
      }
    };
    const currentFetch = (target, init) => { assertCurrent(); return fetchImpl(target, init); };
    const request = async (target, init = {}) => {
      assertCurrent();
      const response = await githubFetchWithFallback(target, { ...init, signal }, repo, currentFetch, githubRequestOptions);
      assertCurrent();
      if (!response?.ok) throw new Error('github_delivery_failed_' + (response?.status || 'no_credentials'));
      return response;
    };
    if (row.outcome === 'done' && pp.node_id !== 'cloud') {
      const pr = String(row.pr_url || '').match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?$/i);
      const evidence = JSON.parse(row.evidence_json || '{}');
      const response = pr && await githubFetchWithFallback('https://api.github.com/repos/' + pr[1] + '/pulls/' + pr[2], { method: 'GET', signal }, pr[1], currentFetch, githubRequestOptions);
      assertCurrent();
      if (!response || (!response.ok && response.status !== 404)) throw new Error('github_pr_verification_unavailable');
      const posted = response.ok && await response.json();
      const headMatches = ciFinal && (posted?.merged || posted?.merged_at)
        ? true
        : (evidence?.commit && posted?.head?.sha?.toLowerCase() === evidence.commit.toLowerCase());
      if (!posted || !headMatches
        || posted.base?.repo?.full_name?.toLowerCase() !== pr[1].toLowerCase() || (pp.base_branch && posted.base?.ref !== pp.base_branch)) {
        assertCurrent();
        store.db.prepare("UPDATE task_results SET outcome='waiting_clarification',summary=? WHERE passport_id=? AND delivered_at IS NULL")
          .run('GitHub PR 的仓库、基准分支或实际提交与独立验收不一致，待复核。', pp.id);
        store.updateTaskStatus(task.id, 'waiting_clarification', 'GitHub PR 与独立验收不一致');
        return;
      }
    }
    if (watchOnly) return;
    const marker = '<!-- nera-result:' + row.passport_id + (ciFinal ? ':ci:' + task.version + ':' + row.outcome : '') + ' -->';
    let commentsUrl = url + '/comments?per_page=100';
    let posted = false;
    while (commentsUrl && !posted) {
      signal?.throwIfAborted();
      const res = await request(commentsUrl);
      const items = await res.json();
      posted = Array.isArray(items) && items.some((c) => String(c.body).includes(marker));
      commentsUrl = res.headers?.get?.('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
    }
    if (!posted) await request(url + '/comments', { method: 'POST', body: JSON.stringify({ body: [marker, 'Nera · ' + row.outcome, row.summary, row.pr_url].filter(Boolean).join('\n\n') }) });
    const issue = await (await request(url)).json();
    const labels = (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter((l) => !STATE_LABELS.includes(l));
    const isLong = Boolean(task.is_long_running || task.long_task_id);
    const next = row.outcome === 'done' ? (isLong ? '状态：排队中' : '状态：已完成') : (row.outcome === 'waiting_clarification' ? '状态：待澄清' : '状态：待人工介入');
    await request(url, { method: 'PATCH', body: JSON.stringify({ labels: [...labels, next], ...(row.outcome === 'done' && !isLong ? { state: 'closed' } : {}) }) });
  };
}
