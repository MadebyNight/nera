import { verifyGithubSignature } from '../github-helpers.mjs';
import { readBody, sendJson } from './http-utils.mjs';

export async function handleWebhookRoutes(req, res, pathname, ctx) {
  const { githubSecret, allowInsecureDev, issueIngress } = ctx;
  if (req.method !== 'POST' || pathname !== '/api/webhooks/github') return false;

  const raw = await readBody(req);
  const sig = req.headers['x-hub-signature-256'];
  if (!verifyGithubSignature(raw, sig, githubSecret, allowInsecureDev)) {
    sendJson(res, 401, { error: 'invalid_signature' });
    return true;
  }
  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8') || '{}');
  } catch {
    sendJson(res, 400, { error: 'invalid_json' });
    return true;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    sendJson(res, 400, { error: 'invalid_payload' });
    return true;
  }

  const eventType = req.headers['x-github-event'] || 'issues';
  if (['issues', 'issue_comment'].includes(eventType) && !payload.issue) {
    sendJson(res, 400, { error: 'missing_issue' });
    return true;
  }
  issueIngress.handle(eventType, payload, req.headers['x-github-delivery']);
  res.writeHead(202);
  res.end();
  return true;
}
