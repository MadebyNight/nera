import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APPLE_HIG_CSS = fs.readFileSync(path.resolve(__dirname, '..', 'tools', 'apple-hig.css'), 'utf8');

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpCode(secretBase32, timestampMs = Date.now(), stepSec = 30) {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(timestampMs / 1000 / stepSec);
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24)
    | ((hmac[offset + 1] & 0xff) << 16)
    | ((hmac[offset + 2] & 0xff) << 8)
    | (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
}

export function verifyTotpCode(secretBase32, code, { timestampMs = Date.now(), window = 1 } = {}) {
  const clean = String(code || '').trim();
  if (!/^\d{6}$/.test(clean) || !secretBase32) return false;
  for (let delta = -window; delta <= window; delta++) {
    const expected = generateTotpCode(secretBase32, timestampMs + delta * 30_000);
    if (crypto.timingSafeEqual(Buffer.from(clean), Buffer.from(expected))) {
      return true;
    }
  }
  return false;
}

const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);

export const LOGIN_HTML = (errorMsg = '', { product = 'Magpie 配置后台', destination = '' } = {}) => `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>Nera · 双重认证</title>
  <style>${APPLE_HIG_CSS}</style>
</head>
<body class="hig-stage">
  <div class="hig-ambient" aria-hidden="true">
    <div class="hig-orb hig-orb-1"></div>
    <div class="hig-orb hig-orb-2"></div>
    <div class="hig-orb hig-orb-3"></div>
  </div>

  <form class="hig-glass-card" id="totp-form" method="POST" action="/_nera_auth/login">
    <div class="hig-emblem" aria-hidden="true">
      <svg viewBox="0 0 24 24">
        <path d="M12 2.5l7.5 3.2v5.8c0 4.9-3.2 9.1-7.5 10.5-4.3-1.4-7.5-5.6-7.5-10.5V5.7L12 2.5z"></path>
        <rect x="9.25" y="10.8" width="5.5" height="4.4" rx="1.1"></rect>
        <path d="M10.4 10.8V9.2a1.6 1.6 0 0 1 3.2 0v1.6"></path>
      </svg>
    </div>
    <h1 class="hig-title">Nera 身份验证器</h1>
    <p class="hig-subtitle">输入手机验证器中的 6 位动态验证码以访问 ${escapeHtml(product)}</p>
    ${errorMsg ? `<div class="hig-alert-danger" role="alert">${errorMsg}</div>` : ''}
    <input type="hidden" name="destination" value="${escapeHtml(destination)}">
    <input type="hidden" name="code" id="full-code">
    <div class="hig-otp-row" id="otp-row" aria-label="6位验证码">
      <input class="hig-otp-cell" type="text" inputmode="numeric" maxlength="1" autocomplete="one-time-code" aria-label="第1位" autofocus>
      <input class="hig-otp-cell" type="text" inputmode="numeric" maxlength="1" aria-label="第2位">
      <input class="hig-otp-cell" type="text" inputmode="numeric" maxlength="1" aria-label="第3位">
      <input class="hig-otp-cell" type="text" inputmode="numeric" maxlength="1" aria-label="第4位">
      <input class="hig-otp-cell" type="text" inputmode="numeric" maxlength="1" aria-label="第5位">
      <input class="hig-otp-cell" type="text" inputmode="numeric" maxlength="1" aria-label="第6位">
    </div>
    <button class="hig-btn-primary" id="totp-submit-btn" type="submit">继续</button>
    <p class="hig-footnote">单次验证有效 4 小时 · 由 TOTP 动态保护</p>
  </form>

  <script>
    (function () {
      var form = document.getElementById('totp-form');
      var hidden = document.getElementById('full-code');
      var submitBtn = document.getElementById('totp-submit-btn');
      var cells = Array.from(document.querySelectorAll('.hig-otp-cell'));
      var submitting = false;
      function sync() {
        var val = cells.map(function (c) { return c.value; }).join('');
        hidden.value = val;
        return val;
      }
      function submitInline() {
        if (submitting) return;
        var val = sync();
        if (val.length !== 6) return;
        if (!window.fetch) { form.submit(); return; }
        submitting = true;
        if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = '验证中...'; }
        var destInput = form.querySelector('input[name="destination"]');
        var body = new URLSearchParams({ code: val, destination: destInput ? destInput.value : '' });
        fetch(form.action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Nera-Inline': '1' },
          body: body.toString(),
          credentials: 'same-origin'
        }).then(function (res) {
          var nextTarget = res.headers.get('X-Nera-Target');
          return res.text().then(function (html) {
            if (res.ok && nextTarget) {
              if (window.history && window.history.replaceState) {
                window.history.replaceState(null, '', nextTarget);
              }
              document.open();
              document.write(html);
              document.close();
              return;
            }
            if (res.redirected && res.url) {
              window.location.replace(res.url);
              return;
            }
            document.open();
            document.write(html);
            document.close();
          });
        }).catch(function () {
          submitting = false;
          if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = '继续'; }
          form.submit();
        });
      }
      cells.forEach(function (cell, idx) {
        cell.addEventListener('input', function () {
          var clean = cell.value.replace(/\\D/g, '');
          if (clean.length > 1) {
            clean.slice(0, 6).split('').forEach(function (ch, offset) {
              if (cells[idx + offset]) cells[idx + offset].value = ch;
            });
            var nextIdx = Math.min(5, idx + clean.length);
            cells[nextIdx].focus();
          } else {
            cell.value = clean;
            if (clean && idx < 5) cells[idx + 1].focus();
          }
          if (sync().length === 6) submitInline();
        });
        cell.addEventListener('keydown', function (e) {
          if (e.key === 'Backspace' && !cell.value && idx > 0) {
            cells[idx - 1].value = '';
            cells[idx - 1].focus();
            sync();
          }
        });
        cell.addEventListener('paste', function (e) {
          var pasted = (e.clipboardData || window.clipboardData).getData('text').replace(/\\D/g, '').slice(0, 6);
          if (!pasted) return;
          e.preventDefault();
          pasted.split('').forEach(function (ch, i) { if (cells[i]) cells[i].value = ch; });
          cells[Math.min(5, pasted.length - 1)].focus();
          if (sync().length === 6) submitInline();
        });
      });
      form.addEventListener('submit', function (e) {
        if (window.fetch) {
          e.preventDefault();
          submitInline();
        } else {
          sync();
        }
      });
      function focusFirstEmpty() {
        var target = cells.find(function (c) { return !c.value; }) || cells[0];
        if (target && typeof target.focus === 'function') {
          try { target.focus({ preventScroll: true }); } catch (_e) { target.focus(); }
        }
      }
      focusFirstEmpty();
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', focusFirstEmpty);
      window.addEventListener('load', focusFirstEmpty);
      if (window.requestAnimationFrame) window.requestAnimationFrame(focusFirstEmpty);
      setTimeout(focusFirstEmpty, 60);
    }());
  </script>
</body>
</html>`;

export function createTotpGate(options = {}) {
  const totpSecret = options.totpSecret ?? process.env.NERA_TOTP_SECRET ?? '';
  const sessionSecret = options.sessionSecret ?? process.env.NERA_SESSION_SECRET ?? crypto.randomBytes(32).toString('hex');
  const upstreamHost = options.upstreamHost || '127.0.0.1';
  const upstreamPort = Number(options.upstreamPort || process.env.MAGPIE_WEB_PORT || 3430);
  const cookieTtlMs = options.cookieTtlMs ?? 4 * 60 * 60 * 1000;
  const secureCookie = options.secureCookie ?? (process.env.NERA_INSECURE_COOKIE !== '1');
  const magpieWebKey = options.magpieWebKey ?? process.env.MAGPIE_WEB_KEY ?? '';

  const failures = new Map(); // ip -> { count, lockedUntil }

  function signSession(exp) {
    const payload = String(exp);
    const sig = crypto.createHmac('sha256', sessionSecret).update(payload).digest('hex');
    return `${payload}.${sig}`;
  }

  function verifyCookie(cookieHeader) {
    if (!cookieHeader) return false;
    const match = cookieHeader.match(/(?:^|;\s*)nera_2fa=([^;]+)/);
    if (!match) return false;
    let decoded;
    try {
      decoded = decodeURIComponent(match[1]);
    } catch {
      return false;
    }
    const [expStr, sig] = decoded.split('.');
    if (!expStr || !sig) return false;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || exp <= Date.now()) return false;
    const expected = crypto.createHmac('sha256', sessionSecret).update(expStr).digest('hex');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function proxyHttp(req, res) {
    const proxyReq = http.request({
      host: upstreamHost,
      port: upstreamPort,
      path: req.url,
      method: req.method,
      headers: { ...req.headers, host: `${upstreamHost}:${upstreamPort}` }
    }, (proxyRes) => {
      res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
      proxyRes.pipe(res);
    });
    proxyReq.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end('Upstream Magpie Web UI unavailable');
    });
    req.pipe(proxyReq);
  }

  async function handleHttp(req, res) {
    const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket.remoteAddress || 'unknown';

    if (req.method === 'POST' && req.url === '/_nera_auth/login') {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(body);
      const code = params.get('code') || '';

      const state = failures.get(ip) || { count: 0, lockedUntil: 0 };
      if (state.lockedUntil > Date.now()) {
        res.writeHead(429, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(LOGIN_HTML('尝试次数过多，请 5 分钟后再试'));
        return;
      }

      if (verifyTotpCode(totpSecret, code)) {
        failures.delete(ip);
        const exp = Date.now() + cookieTtlMs;
        const token = encodeURIComponent(signSession(exp));
        const attrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(cookieTtlMs / 1000)}${secureCookie ? '; Secure' : ''}`;
        res.writeHead(302, {
          'Set-Cookie': `nera_2fa=${token}; ${attrs}`,
          Location: magpieWebKey ? `/?k=${encodeURIComponent(magpieWebKey)}` : '/'
        });
        res.end();
        return;
      }

      state.count += 1;
      if (state.count >= 5) {
        state.lockedUntil = Date.now() + 5 * 60 * 1000;
        state.count = 0;
      }
      failures.set(ip, state);
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(LOGIN_HTML('验证码无效或已过期'));
      return;
    }

    if (req.method === 'POST' && req.url === '/_nera_auth/logout') {
      res.writeHead(302, {
        'Set-Cookie': 'nera_2fa=; Path=/; HttpOnly; Max-Age=0',
        Location: '/'
      });
      res.end();
      return;
    }

    if (!verifyCookie(req.headers.cookie)) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(LOGIN_HTML());
      return;
    }

    proxyHttp(req, res);
  }

  const server = http.createServer(async (req, res) => {
    try {
      await handleHttp(req, res);
    } catch {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(LOGIN_HTML());
    }
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    try {
      if (!verifyCookie(req.headers.cookie)) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        return;
      }
      const upstream = net.connect(upstreamPort, upstreamHost, () => {
        const headerLines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
        for (const [k, v] of Object.entries(req.headers)) {
          headerLines.push(`${k}: ${k.toLowerCase() === 'host' ? `${upstreamHost}:${upstreamPort}` : v}`);
        }
        upstream.write(headerLines.join('\r\n') + '\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      upstream.on('error', () => { try { socket.destroy(); } catch {} });
    } catch {
      socket.destroy();
    }
  });

  async function start(port = Number(process.env.NERA_TOTP_GATE_PORT || 3427), host = process.env.NERA_TOTP_GATE_HOST || '127.0.0.1') {
    if (!totpSecret) {
      throw new Error('NERA_TOTP_SECRET is required');
    }
    await new Promise((resolve) => server.listen(port, host, resolve));
    const addr = server.address();
    return { port: typeof addr === 'object' ? addr.port : port, host };
  }

  async function stop() {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }

  return { server, start, stop };
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  const gate = createTotpGate();
  gate.start().then(({ host, port }) => {
    console.log(`[nera-totp-gate] listening on http://${host}:${port}`);
  });
}
