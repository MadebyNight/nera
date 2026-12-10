import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { REPO_ROOT } from '../db.mjs';
import { renderTopologyHtml } from '../topology-page.mjs';
import { verifyTotpCode, LOGIN_HTML } from '../../gateway/totp-gate.mjs';
import { readBody, sendJson } from './http-utils.mjs';

export function sendHtml(req, res, status, html) {
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (/\bgzip\b/i.test(acceptEnc)) {
    const gz = zlib.gzipSync(Buffer.from(html, 'utf8'));
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    res.end(gz);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function monitorDestination(url) {
  if (url.pathname === '/nodes' || url.pathname === '/devices' || url.searchParams.get('view') === 'devices') return '/devices';
  if (url.pathname === '/gateway' || url.searchParams.get('view') === 'gateway') return '/gateway';
  const taskId = url.searchParams.get('task');
  return taskId ? '/?task=' + encodeURIComponent(taskId) : '/';
}

export async function handleStaticAuthRoutes(req, res, pathname, urlObj, ctx) {
  const {
    store,
    longTasks,
    getNodesSnapshot,
    apiToken,
    totpSecret,
    totpFailures,
    issue2faCookieHeader,
    verify2faCookie,
    checkBearer,
    magpieProxy
  } = ctx;

  function renderMonitorPage(view) {
    return renderTopologyHtml({
      activeTasks: store.listActiveTasks(),
      recentTasks: store.listRecentTasks(24),
      layerStates: store.getLayerStates(),
      recentEvents: store.getRecentTelemetryEvents(50),
      longTasks: longTasks.list(),
      view,
      nodes: getNodesSnapshot()
    });
  }

  if (req.method === 'GET' && pathname === '/health') {
    sendJson(res, 200, { ok: true, db: 'ok', uptime: process.uptime() });
    return true;
  }

  if (req.method === 'GET' && (pathname === '/install.sh' || pathname === '/install.ps1')) {
    const file = pathname === '/install.sh' ? 'install.sh' : 'install.ps1';
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(fs.readFileSync(path.join(REPO_ROOT, 'local', file), 'utf8'));
    return true;
  }

  if (req.method === 'GET' && pathname.startsWith('/assets/icons/')) {
    const name = pathname.slice('/assets/icons/'.length);
    const iconTypes = {
      'claude.svg': 'image/svg+xml; charset=utf-8',
      'codex.svg': 'image/svg+xml; charset=utf-8',
      'opencode.svg': 'image/svg+xml; charset=utf-8',
      'vibe.svg': 'image/svg+xml; charset=utf-8',
      'antigravity.png': 'image/png',
      'orca.png': 'image/png',
      'multica.png': 'image/png'
    };
    if (!iconTypes[name]) {
      sendJson(res, 404, { error: 'not_found' });
      return true;
    }
    try {
      const data = fs.readFileSync(path.join(REPO_ROOT, 'cloud', 'assets', 'icons', name));
      res.writeHead(200, { 'Content-Type': iconTypes[name], 'Cache-Control': 'public, max-age=86400' });
      res.end(data);
    } catch {
      sendJson(res, 404, { error: 'not_found' });
    }
    return true;
  }

  if (req.method === 'GET' && pathname.startsWith('/nera-node/')) {
    const name = pathname.slice('/nera-node/'.length);
    const files = ['watchdog.mjs', 'device-control.mjs', 'daemon.mjs', 'idle-detector.mjs', 'runner.mjs', 'claude-hooks.mjs', 'repo-query.mjs', 'task-artifacts.mjs'];
    if (name === 'manifest.json') {
      const sha256 = Object.fromEntries(files.map((file) => [file, crypto.createHash('sha256').update(fs.readFileSync(path.join(REPO_ROOT, 'local', file))).digest('hex')]));
      sendJson(res, 200, { sha256 });
      return true;
    }
    if (!files.includes(name)) {
      sendJson(res, 404, { error: 'not_found' });
      return true;
    }
    res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
    res.end(fs.readFileSync(path.join(REPO_ROOT, 'local', name), 'utf8'));
    return true;
  }

  if (req.method === 'POST' && pathname === '/_nera_auth/login') {
    const fields = new URLSearchParams((await readBody(req)).toString('utf8'));
    const code = fields.get('code') || '';
    const target = monitorDestination(new URL('/?' + (fields.get('destination') || ''), 'http://localhost'));
    const loginOptions = { product: 'Nera 监控台', destination: target.split('?')[1] || (target === '/devices' ? 'view=devices' : (target === '/gateway' ? 'view=gateway' : '')) };
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';
    const state = totpFailures.get(ip) || { count: 0, lockedUntil: 0 };
    if (state.lockedUntil > Date.now()) {
      sendHtml(req, res, 429, LOGIN_HTML('尝试次数过多，请 5 分钟后再试', loginOptions));
      return true;
    }
    if (totpSecret && verifyTotpCode(totpSecret, code)) {
      totpFailures.delete(ip);
      const cookieHeader = issue2faCookieHeader();
      if (req.headers['x-nera-inline'] === '1') {
        res.setHeader('Set-Cookie', cookieHeader);
        res.setHeader('X-Nera-Target', target);
        sendHtml(req, res, 200, renderMonitorPage(target === '/devices' ? 'devices' : (target === '/gateway' ? 'gateway' : 'tasks')));
        return true;
      }
      res.writeHead(302, { 'Set-Cookie': cookieHeader, Location: target });
      res.end();
      return true;
    }
    state.count += 1;
    if (state.count >= 5) {
      state.lockedUntil = Date.now() + 5 * 60 * 1000;
      state.count = 0;
    }
    totpFailures.set(ip, state);
    sendHtml(req, res, 401, LOGIN_HTML('验证码无效或已过期', loginOptions));
    return true;
  }

  if (pathname === '/_magpie' || pathname.startsWith('/_magpie/')) {
    if (!checkBearer(req, urlObj) && !verify2faCookie(req.headers.cookie)) {
      sendJson(res, 401, { error: 'unauthorized' });
      return true;
    }
    await magpieProxy.proxyHttp(req, res, urlObj);
    return true;
  }

  if (req.method === 'GET' && pathname === '/nodes') {
    res.writeHead(302, { Location: '/?view=devices', 'Cache-Control': 'no-store' });
    res.end();
    return true;
  }

  if (req.method === 'GET' && (pathname === '/' || pathname === '/tasks' || pathname === '/devices' || pathname === '/gateway')) {
    const view = (pathname === '/devices' || urlObj.searchParams.get('view') === 'devices') ? 'devices' : ((pathname === '/gateway' || urlObj.searchParams.get('view') === 'gateway') ? 'gateway' : 'tasks');
    const queryToken = urlObj.searchParams.get('token');
    if (apiToken && queryToken === apiToken && !verify2faCookie(req.headers.cookie)) {
      const cleanUrl = new URL(urlObj.toString());
      cleanUrl.searchParams.delete('token');
      res.writeHead(302, { 'Set-Cookie': issue2faCookieHeader(), Location: cleanUrl.pathname + (cleanUrl.search || ''), 'Cache-Control': 'no-store' });
      res.end();
      return true;
    }
    if (!checkBearer(req, urlObj) && !verify2faCookie(req.headers.cookie)) {
      const dest = monitorDestination(urlObj);
      const destination = dest.includes('?') ? dest.split('?')[1] : (view === 'devices' ? 'view=devices' : (view === 'gateway' ? 'view=gateway' : ''));
      sendHtml(req, res, 401, LOGIN_HTML('', { product: 'Nera 监控台', destination }));
      return true;
    }
    sendHtml(req, res, 200, renderMonitorPage(view));
    return true;
  }

  return false;
}
