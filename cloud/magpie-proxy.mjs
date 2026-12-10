import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';

const MAX_REPLAY_BODY_BYTES = 2 * 1024 * 1024;

function bufferRequestBody(req, signal) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onError = error => { cleanup(); reject(error); };
    const onAbort = () => onError(signal.reason);
    const tooLarge = () => {
      onError(Object.assign(new Error('Magpie request body exceeds 2 MB'), { statusCode: 413 }));
      req.resume();
    };
    const onData = chunk => {
      size += chunk.length;
      if (size > MAX_REPLAY_BODY_BYTES) return tooLarge();
      chunks.push(chunk);
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks, size)); };
    if (signal.aborted) return onAbort();
    if (Number(req.headers['content-length']) > MAX_REPLAY_BODY_BYTES) return tooLarge();
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('error', onError);
  });
}

const NERA_MAGPIE_SHIM = `<script>
(function () {
  function rewrite(u) {
    if (typeof u === 'string') {
      if (u.startsWith('/api/') || u.startsWith('/v1/')) return '/_magpie' + u;
      if (u.startsWith(location.origin + '/api/') || u.startsWith(location.origin + '/v1/')) {
        return location.origin + '/_magpie' + u.slice(location.origin.length);
      }
    }
    return u;
  }
  var origFetch = window.fetch;
  if (origFetch) {
    window.fetch = function (input, init) {
      if (typeof input === 'string') input = rewrite(input);
      else if (input && typeof input.url === 'string') {
        var nextUrl = rewrite(input.url);
        if (nextUrl !== input.url) input = new Request(nextUrl, input);
      }
      return origFetch.call(this, input, init);
    };
  }
  var OrigES = window.EventSource;
  if (OrigES) {
    window.EventSource = function (url, cfg) {
      return new OrigES(rewrite(url), cfg);
    };
    window.EventSource.prototype = OrigES.prototype;
  }
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var args = Array.prototype.slice.call(arguments);
    args[1] = rewrite(url);
    return origOpen.apply(this, args);
  };
}());
</script>`;

const NERA_MAGPIE_THEME_CSS = `<style id="nera-magpie-theme">
:root {
  color-scheme: light dark;
  --hig-bg: transparent;
  --hig-glass-bg: rgba(255, 255, 255, 0.72);
  --hig-glass-border: rgba(60, 60, 67, 0.14);
  --hig-control-bg: rgba(255, 255, 255, 0.62);
  --hig-control-border: rgba(60, 60, 67, 0.16);
  --hig-text: rgba(0, 0, 0, 0.88);
  --hig-text-secondary: rgba(60, 60, 67, 0.68);
  --hig-accent: #007aff;
  --hig-accent-soft: rgba(0, 122, 255, 0.12);
  --hig-font: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Helvetica Neue", sans-serif;

  --bg: transparent !important;
  --card: var(--hig-glass-bg) !important;
  --card-2: rgba(255, 255, 255, 0.54) !important;
  --pill: var(--hig-control-bg) !important;
  --pill-hover: rgba(255, 255, 255, 0.86) !important;
  --seg-track: var(--hig-control-bg) !important;
  --seg-thumb: #ffffff !important;
  --ctl-fg: var(--hig-text-secondary) !important;
  --line: var(--hig-glass-border) !important;
  --line-2: rgba(60, 60, 67, 0.08) !important;
  --fg: var(--hig-text) !important;
  --fg-2: var(--hig-text-secondary) !important;
  --muted: var(--hig-text-secondary) !important;
  --accent: var(--hig-accent) !important;
  --accent-soft: var(--hig-accent-soft) !important;
  --accent-fg: #ffffff !important;
  --mark: var(--hig-accent) !important;
  --sel: var(--hig-accent-soft) !important;
  --green: #28cd41 !important;
  --green-soft: rgba(52, 199, 89, 0.14) !important;
  --red: #ff3b30 !important;
  --red-soft: rgba(255, 59, 48, 0.12) !important;
}
@media (prefers-color-scheme: dark) {
  :root {
    --hig-bg: transparent;
    --hig-glass-bg: rgba(30, 32, 40, 0.68);
    --hig-glass-border: rgba(255, 255, 255, 0.14);
    --hig-control-bg: rgba(255, 255, 255, 0.07);
    --hig-control-border: rgba(255, 255, 255, 0.16);
    --hig-text: rgba(255, 255, 255, 0.94);
    --hig-text-secondary: rgba(235, 235, 245, 0.62);
    --hig-accent: #0a84ff;
    --hig-accent-soft: rgba(10, 132, 255, 0.18);

    --bg: transparent !important;
    --card: var(--hig-glass-bg) !important;
    --card-2: rgba(255, 255, 255, 0.05) !important;
    --pill: var(--hig-control-bg) !important;
    --pill-hover: rgba(255, 255, 255, 0.13) !important;
    --seg-track: rgba(255, 255, 255, 0.07) !important;
    --seg-thumb: rgba(255, 255, 255, 0.16) !important;
    --ctl-fg: var(--hig-text-secondary) !important;
    --line: var(--hig-glass-border) !important;
    --line-2: rgba(255, 255, 255, 0.08) !important;
    --fg: var(--hig-text) !important;
    --fg-2: var(--hig-text-secondary) !important;
    --muted: var(--hig-text-secondary) !important;
    --accent: var(--hig-accent) !important;
    --accent-soft: var(--hig-accent-soft) !important;
    --accent-fg: #ffffff !important;
    --mark: var(--hig-accent) !important;
    --sel: var(--hig-accent-soft) !important;
    --green: #30d158 !important;
    --green-soft: rgba(48, 209, 88, 0.16) !important;
    --red: #ff453a !important;
    --red-soft: rgba(255, 69, 58, 0.16) !important;
  }
}
html, body {
  background: transparent !important;
  color: var(--hig-text) !important;
  font-family: var(--hig-font) !important;
  -webkit-font-smoothing: antialiased;
}
.sidebar, aside#side {
  background: var(--hig-glass-bg) !important;
  backdrop-filter: blur(22px) saturate(160%) !important;
  -webkit-backdrop-filter: blur(22px) saturate(160%) !important;
  border-right: 0.5px solid var(--hig-glass-border) !important;
}
.card, .panel, .box, .modal, .dialog, .popover, .sheet {
  background: var(--hig-glass-bg) !important;
  backdrop-filter: blur(20px) saturate(160%) !important;
  -webkit-backdrop-filter: blur(20px) saturate(160%) !important;
  border-color: var(--hig-glass-border) !important;
  border-radius: 16px !important;
}
:root, input, select, textarea {
  accent-color: var(--hig-accent) !important;
}
input:not([type="checkbox"]):not([type="radio"]):not([type="range"]), select, textarea {
  background: var(--hig-control-bg) !important;
  border-color: var(--hig-control-border) !important;
  color: var(--hig-text) !important;
  border-radius: 10px !important;
}
button.primary, button.pri, .btn.primary, .btn.pri, .btn-primary, [data-primary="true"], [data-variant="primary"] {
  background: var(--hig-accent) !important;
  border-color: var(--hig-accent) !important;
  color: #fff !important;
  border-radius: 999px !important;
}
[role="switch"][aria-checked="true"],
[role="switch"][data-state="checked"],
.lib-switch.on, .pswitch.on,
.lib-switch[aria-checked="true"], .pswitch[aria-checked="true"],
.sw.on, .switch.on, .switch.checked, .switch.is-on, .toggle.on, .toggle.checked, .toggle.is-on,
input[type="checkbox"]:checked + .slider,
input[type="checkbox"]:checked + .switch-track,
input[type="checkbox"]:checked + .toggle-track,
input[type="checkbox"]:checked + span {
  background: var(--green) !important;
  border-color: var(--green) !important;
}
.lib-switch.on i, .pswitch.on i,
:root[data-theme="dark"] .lib-switch.on i,
:root[data-theme="dark"] .pswitch.on i,
[role="switch"][aria-checked="true"] i,
[role="switch"][aria-checked="true"] > span {
  background: #ffffff !important;
}
[role="checkbox"][aria-checked="true"],
[role="checkbox"][data-state="checked"],
.acc.in-use .dot, .acc.in-use .dot.tick,
input[type="checkbox"]:checked,
input[type="radio"]:checked,
.chk.on, .checkbox.checked, .check.is-checked, .check-circle.is-checked {
  background: var(--hig-accent) !important;
  border-color: var(--hig-accent) !important;
  color: #ffffff !important;
}
::-webkit-scrollbar { width: 6px; height: 6px; }
::-webkit-scrollbar-thumb { background: var(--hig-control-border); border-radius: 999px; }
@media (max-width: 768px) {
  html, body { max-width: 100vw !important; overflow-x: hidden !important; }
  .app, .layout, .shell, main, .main, .content, .container {
    max-width: 100% !important; min-width: 0 !important;
  }
  .layout, .shell, .app {
    display: flex !important; flex-direction: column !important; height: auto !important;
  }
  .sidebar:not([hidden]), aside#side:not([hidden]) {
    width: 100% !important; max-width: 100% !important; min-width: 0 !important;
    height: auto !important; position: static !important;
    border-right: 0 !important; border-bottom: 0.5px solid var(--hig-glass-border) !important;
    padding: 8px 10px !important;
    display: flex !important; flex-direction: row !important; flex-wrap: nowrap !important;
    overflow-x: auto !important; gap: 6px !important;
  }
  .sidebar *, aside#side * { white-space: nowrap; }
  main, .main, .content { padding: 10px !important; }
  .card, .panel, .box { padding: 12px !important; border-radius: 14px !important; }
  table { display: block !important; width: 100% !important; overflow-x: auto !important; -webkit-overflow-scrolling: touch; }
  .dialog, .popover, .sheet {
    width: calc(100vw - 20px) !important; max-width: calc(100vw - 20px) !important;
    max-height: calc(100dvh - 24px) !important; overflow-y: auto !important;
  }
}
</style>`;

export function injectNeraMagpieTheme(html) {
  let out = html;
  if (out.includes('<head>')) {
    out = out.replace('<head>', `<head>\n${NERA_MAGPIE_SHIM}`);
  } else {
    out = `${NERA_MAGPIE_SHIM}\n${out}`;
  }
  if (out.includes('</head>')) {
    out = out.replace('</head>', `${NERA_MAGPIE_THEME_CSS}\n</head>`);
  } else {
    out = `${out}\n${NERA_MAGPIE_THEME_CSS}`;
  }
  return out;
}

export function createMagpieProxy({
  magpieWebUrl = process.env.MAGPIE_WEB_URL || 'http://127.0.0.1:3430',
  magpieWebKey = process.env.MAGPIE_WEB_KEY || ''
} = {}) {
  const upstream = new URL(magpieWebUrl);
  const host = upstream.hostname || '127.0.0.1';
  const port = Number(upstream.port || (upstream.protocol === 'https:' ? 443 : 80));
  let cachedCookie = '';

  function mergeCookies(existing, extra) {
    if (!extra) return existing || '';
    if (!existing) return extra;
    const name = extra.split('=')[0];
    if (existing.includes(`${name}=`)) return existing;
    return `${existing}; ${extra}`;
  }

  async function refreshCookie(signal) {
    if (!magpieWebKey) return '';
    return new Promise((resolve) => {
      const req = http.request({
        host,
        port,
        path: `/?k=${encodeURIComponent(magpieWebKey)}`,
        method: 'GET',
        headers: { host: `${host}:${port}` },
        signal
      }, (res) => {
        res.on('error', () => resolve(''));
        res.resume();
        const setCookies = res.headers['set-cookie'];
        const list = Array.isArray(setCookies) ? setCookies : (setCookies ? [setCookies] : []);
        for (const item of list) {
          const kv = item.split(';')[0]?.trim();
          if (kv && kv.startsWith('magpie_web_')) {
            cachedCookie = kv;
            resolve(kv);
            return;
          }
        }
        resolve('');
      });
      req.on('error', () => resolve(''));
      req.end();
    });
  }

  async function proxyHttp(req, res, urlObj) {
    if (urlObj.pathname === '/_magpie') {
      res.writeHead(302, { Location: '/_magpie/' + (urlObj.search || '') });
      res.end();
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const abort = () => controller.abort();
    const cleanup = () => {
      req.off('aborted', abort);
      req.off('error', abort);
      res.off('finish', cleanup);
      res.off('close', onClose);
    };
    const onClose = () => {
      if (!res.writableFinished) abort();
      cleanup();
    };
    req.once('aborted', abort);
    req.once('error', abort);
    res.once('finish', cleanup);
    res.once('close', onClose);
    if (req.aborted || res.destroyed) abort();

    const fail = (status = 502, message = 'Upstream Magpie Web UI unavailable') => {
      abort();
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(message);
    };

    const strippedPath = (urlObj.pathname.slice('/_magpie'.length) || '/') + (urlObj.search || '');
    let requestBody = null;
    const sendUpstream = async (retried) => {
      if (signal.aborted) return;
      const headers = { ...req.headers, host: `${host}:${port}` };
      if (requestBody !== null) {
        delete headers['transfer-encoding'];
        headers['content-length'] = String(requestBody.length);
      }
      if (cachedCookie) headers.cookie = mergeCookies(headers.cookie, cachedCookie);
      // Request uncompressed fresh HTML so we always inject Nera's theme cleanly without 304 stale cache.
      if (strippedPath === '/' || strippedPath.startsWith('/?') || strippedPath.endsWith('.html')) {
        headers['accept-encoding'] = 'identity';
        delete headers['if-none-match'];
        delete headers['if-modified-since'];
      }

      const proxyRes = await new Promise((resolve, reject) => {
        const proxyReq = http.request({
          host,
          port,
          path: strippedPath,
          method: req.method,
          headers,
          signal
        }, response => {
          response.on('error', () => fail());
          resolve(response);
        });
        proxyReq.on('error', reject);
        if (requestBody !== null) proxyReq.end(requestBody);
        else req.pipe(proxyReq);
      });
      if (proxyRes.statusCode === 401 && !retried && magpieWebKey) {
        const refreshed = await refreshCookie(signal);
        if (signal.aborted) return;
        if (refreshed) {
          proxyRes.resume();
          return sendUpstream(true);
        }
      }

      const outHeaders = { ...proxyRes.headers };
      if (typeof outHeaders.location === 'string' && outHeaders.location.startsWith('/')) {
        outHeaders.location = '/_magpie' + outHeaders.location;
      }
      const ct = String(outHeaders['content-type'] || '');
      if (ct.includes('text/html')) {
        const chunks = [];
        for await (const chunk of proxyRes) chunks.push(chunk);
        if (signal.aborted) return;
        const rawHtml = Buffer.concat(chunks).toString('utf8');
        const themed = injectNeraMagpieTheme(rawHtml);
        delete outHeaders['content-length'];
        delete outHeaders['content-encoding'];
        delete outHeaders.etag;
        delete outHeaders['last-modified'];
        outHeaders['cache-control'] = 'no-store';
        const acceptEnc = String(req.headers['accept-encoding'] || '');
        if (/\bgzip\b/i.test(acceptEnc)) {
          const gz = zlib.gzipSync(Buffer.from(themed, 'utf8'));
          outHeaders['content-encoding'] = 'gzip';
          outHeaders.vary = 'Accept-Encoding';
          res.writeHead(proxyRes.statusCode || 200, outHeaders);
          res.end(gz);
          return;
        }
        res.writeHead(proxyRes.statusCode || 200, outHeaders);
        res.end(themed);
        return;
      }

      if (signal.aborted) return;
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      proxyRes.pipe(res);
    };

    try {
      // A Cookie refresh can retry any method; keep its body independent of the incoming stream.
      if (magpieWebKey) requestBody = await bufferRequestBody(req, signal);
      if (signal.aborted) return;
      if (!cachedCookie && magpieWebKey) await refreshCookie(signal);
      await sendUpstream(false);
    } catch (error) {
      if (!signal.aborted) fail(error.statusCode || 502, error.statusCode === 413 ? error.message : undefined);
      else if (!res.writableEnded) res.destroy();
    }
  }

  function proxyUpgrade(req, socket, head) {
    const stripped = (req.url || '/').replace(/^\/_magpie/, '') || '/';
    const upstreamSock = net.connect(port, host, () => {
      const lines = [`${req.method} ${stripped} HTTP/${req.httpVersion}`];
      for (const [k, v] of Object.entries(req.headers)) {
        const lower = k.toLowerCase();
        if (lower === 'host') lines.push(`${k}: ${host}:${port}`);
        else if (lower === 'cookie' && cachedCookie) lines.push(`${k}: ${mergeCookies(String(v || ''), cachedCookie)}`);
        else lines.push(`${k}: ${v}`);
      }
      if (!req.headers.cookie && cachedCookie) {
        lines.push(`Cookie: ${cachedCookie}`);
      }
      upstreamSock.write(lines.join('\r\n') + '\r\n\r\n');
      if (head && head.length) upstreamSock.write(head);
      upstreamSock.pipe(socket);
      socket.pipe(upstreamSock);
    });
    upstreamSock.on('error', () => { try { socket.destroy(); } catch {} });
  }

  return { proxyHttp, proxyUpgrade };
}
