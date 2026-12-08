import http from 'node:http';
import assert from 'node:assert/strict';
import test from 'node:test';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { createCloudServer } from '../cloud/server.mjs';
import { createTotpGate, generateTotpCode } from '../gateway/totp-gate.mjs';
import { createMagpieProxy } from '../cloud/magpie-proxy.mjs';
import { renderTopologyHtml } from '../cloud/topology-page.mjs';
import { parseDarwinVmStatUsedBytes } from '../local/daemon.mjs';

const token = 'monitor-fixture';
const headers = { Authorization: 'Bearer ' + token };
async function setup(t, settings = {}) {
  const app = createCloudServer({ dbPath: ':memory:', apiToken: token, nodeSecret: 'local-test', ...settings });
  const { port } = await app.start(0, '127.0.0.1');
  t.after(() => app.stop());
  return { app, base: 'http://127.0.0.1:' + port };
}

async function serve(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port;
}

async function setupMagpie(t, handler, settings = {}) {
  const upstream = await serve(t, handler);
  const proxy = createMagpieProxy({ magpieWebUrl: upstream, magpieWebKey: 'secret-key', ...settings });
  return serve(t, (req, res) => proxy.proxyHttp(req, res, new URL(req.url, 'http://localhost')));
}

function requestHttp(url, options = {}, chunks = []) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { signal: AbortSignal.timeout(3000), ...options }, res => {
      const received = [];
      res.on('data', chunk => received.push(chunk));
      res.once('error', reject);
      res.once('end', () => resolve({ status: res.statusCode, body: Buffer.concat(received).toString('utf8') }));
    });
    req.once('error', reject);
    req.once('upgrade', (_res, socket) => {
      socket.destroy();
      reject(new Error('Unexpected protocol upgrade'));
    });
    for (const chunk of chunks) req.write(chunk);
    req.end();
  });
}

test('TOTP gate rejects malformed Cookies over HTTP and upgrade without crashing', { timeout: 10000 }, async t => {
  const gate = createTotpGate({ totpSecret: 'JBSWY3DPEHPK3PXP', sessionSecret: 'test' });
  const { port } = await gate.start(0, '127.0.0.1');
  t.after(() => gate.stop());
  const base = 'http://127.0.0.1:' + port;
  for (const cookie of ['nera_2fa=%', 'other=ok; nera_2fa=%E0%A4%A', 'nera_2fa=%FF']) {
    const response = await requestHttp(base + '/', { headers: { Cookie: cookie } });
    assert.equal(response.status, 401);
    assert.match(response.body, /Nera 身份验证器/);
    const upgrade = await requestHttp(base + '/ws', {
      headers: { Cookie: cookie, Connection: 'Upgrade', Upgrade: 'websocket' }
    });
    assert.equal(upgrade.status, 401);
  }
  const login = await requestHttp(base + '/_nera_auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
  }, [new URLSearchParams({ code: generateTotpCode('JBSWY3DPEHPK3PXP') }).toString()]);
  assert.equal(login.status, 302);
});

test('Magpie Cookie renewal replays complete JSON bodies for POST, PUT, PATCH and DELETE', { timeout: 10000 }, async t => {
  let refreshes = 0;
  const requests = [];
  const base = await setupMagpie(t, async (req, res) => {
    if (req.url === '/?k=secret-key') {
      res.writeHead(303, { 'Set-Cookie': `magpie_web_3430=session-${++refreshes}; Path=/`, Location: '/' });
      res.end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const attempt = requests.filter(item => item.method === req.method).length;
    requests.push({ method: req.method, path: req.url, body, cookie: req.headers.cookie, length: req.headers['content-length'] });
    res.writeHead(attempt === 0 ? 401 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ body }));
  });
  const body = JSON.stringify({ message: '完整 JSON 🐦', nested: { enabled: true }, text: '界'.repeat(24000) });
  const bytes = Buffer.from(body);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    // POST has a Content-Length; the other methods arrive in multiple HTTP chunks.
    const options = { method, headers: { 'Content-Type': 'application/json' } };
    if (method === 'POST') options.headers['Content-Length'] = Buffer.byteLength(body);
    else options.headers['Transfer-Encoding'] = 'chunked';
    const response = await requestHttp(base + '/_magpie/api/save?mode=test', options, [bytes.subarray(0, 25), bytes.subarray(25)]);
    assert.equal(response.status, 200, method);
    assert.equal(JSON.parse(response.body).body, body, method);
    const attempts = requests.filter(item => item.method === method);
    assert.equal(attempts.length, 2, method);
    for (const attempt of attempts) {
      assert.equal(attempt.path, '/api/save?mode=test');
      assert.equal(attempt.body, body);
      assert.equal(Number(attempt.length), Buffer.byteLength(body));
    }
    assert.notEqual(attempts[0].cookie, attempts[1].cookie);
    assert.equal(attempts[1].cookie, `magpie_web_3430=session-${refreshes}`);
  }
  assert.equal(refreshes, 5);
});

test('Magpie rejects oversized fixed-length and chunked replay bodies before contacting upstream', { timeout: 10000 }, async t => {
  let upstreamRequests = 0;
  const base = await setupMagpie(t, (_req, res) => { upstreamRequests++; res.end('unexpected'); });
  const body = Buffer.alloc(2 * 1024 * 1024 + 1, 'x');
  for (const fixedLength of [true, false]) {
    const headers = fixedLength ? { 'Content-Length': body.length } : {};
    const response = await requestHttp(base + '/_magpie/api/save', { method: 'POST', headers }, [body]);
    assert.equal(response.status, 413);
    assert.match(response.body, /2 MB/);
  }
  assert.equal(upstreamRequests, 0);
});

test('Magpie preserves the upstream 401 body if Cookie renewal fails', { timeout: 10000 }, async t => {
  let refreshes = 0;
  let requests = 0;
  const base = await setupMagpie(t, async (req, res) => {
    if (req.url === '/?k=secret-key') {
      if (++refreshes === 1) res.setHeader('Set-Cookie', 'magpie_web_3430=expired; Path=/');
      res.end();
      return;
    }
    for await (const _chunk of req) {}
    requests++;
    res.writeHead(401, { 'Content-Type': 'text/plain', 'Content-Length': 12 });
    res.end('unauthorized');
  });
  const response = await requestHttp(base + '/_magpie/api/save', { method: 'POST' }, ['{"ok":true}']);
  assert.deepEqual(response, { status: 401, body: 'unauthorized' });
  assert.equal(requests, 1);
  assert.equal(refreshes, 2);
});

test('Magpie drops a disconnected upload without forwarding a partial body', { timeout: 10000 }, async t => {
  let upstreamRequests = 0;
  const upstream = await serve(t, (_req, res) => { upstreamRequests++; res.end('unexpected'); });
  const proxy = createMagpieProxy({ magpieWebUrl: upstream, magpieWebKey: 'secret-key' });
  const started = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const base = await serve(t, (req, res) => {
    req.once('data', started.resolve);
    req.once('aborted', aborted.resolve);
    return proxy.proxyHttp(req, res, new URL(req.url, 'http://localhost'));
  });
  const client = http.request(base + '/_magpie/api/save', { method: 'POST', headers: { 'Content-Length': 100 } });
  client.on('error', () => {});
  t.after(() => client.destroy());
  client.write('{"partial":');
  await started.promise;
  client.destroy();
  await aborted.promise;
  assert.equal(upstreamRequests, 0);
  assert.equal((await requestHttp(base + '/_magpie')).status, 302, 'proxy still serves subsequent requests');
});

for (const stage of ['refresh', 'retry']) {
  test(`Magpie cancels the upstream ${stage} when the client disconnects`, { timeout: 10000 }, async t => {
    const reached = Promise.withResolvers();
    const closed = Promise.withResolvers();
    let refreshes = 0;
    const bodies = [];
    const base = await setupMagpie(t, async (req, res) => {
      if (req.url === '/?k=secret-key') {
        refreshes++;
        if (stage === 'refresh' && refreshes === 2) {
          res.once('close', closed.resolve);
          reached.resolve();
          return;
        }
        res.setHeader('Set-Cookie', `magpie_web_3430=session-${refreshes}; Path=/`);
        res.end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      bodies.push(Buffer.concat(chunks).toString('utf8'));
      if (bodies.length === 1) {
        res.writeHead(401);
        res.end('unauthorized');
        return;
      }
      res.once('close', closed.resolve);
      reached.resolve();
    });
    const controller = new AbortController();
    t.after(() => controller.abort());
    const body = JSON.stringify({ message: 'cancel after upload' });
    const pending = fetch(base + '/_magpie/api/save', { method: 'POST', body, signal: controller.signal });
    const rejected = assert.rejects(pending, { name: 'AbortError' });
    await reached.promise;
    controller.abort();
    await rejected;
    await closed.promise;
    assert.equal(refreshes, 2);
    assert.deepEqual(bodies, stage === 'refresh' ? [body] : [body, body]);
  });
}

test('Magpie handles an interrupted upstream HTML response and serves the next request', { timeout: 10000 }, async t => {
  const base = await setupMagpie(t, (req, res) => {
    if (req.url === '/?k=secret-key') {
      res.setHeader('Set-Cookie', 'magpie_web_3430=ok; Path=/');
      res.end();
    } else if (req.url === '/broken.html') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Length': 1000 });
      res.write('<html>');
      setImmediate(() => res.destroy());
    } else {
      res.end('ok');
    }
  });
  const broken = await requestHttp(base + '/_magpie/broken.html');
  assert.equal(broken.status, 502);
  assert.equal((await requestHttp(base + '/_magpie/api/state')).body, 'ok');
});

test('returning from devices or gateway preserves the selected task URL and history selection', () => {
  const html = renderTopologyHtml();
  const script = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].at(-1)[1];
  new Function(script);
  const start = script.indexOf('      var navTasks =');
  const navigation = script.slice(start, script.indexOf('\n    }());', start));
  const taskHistory = script.match(/window\.addEventListener\('popstate', function \(\) \{\n        selectTask[\s\S]*?\n      \}\);/)[0];
  const taskId = 'demo/中文 ?&';
  const taskPath = '/?task=' + encodeURIComponent(taskId);
  const entries = [taskPath];
  const popstate = [];
  let position = 0;
  const element = () => ({
    attributes: {}, listeners: {}, dataset: {}, hidden: false,
    setAttribute(name, value) { this.attributes[name] = value; },
    getAttribute(name) { return this.attributes[name]; },
    removeAttribute(name) { delete this.attributes[name]; },
    addEventListener(name, listener) { this.listeners[name] = listener; }
  });
  const elements = Object.fromEntries(['nav-tasks', 'nav-devices', 'nav-gateway', 'tasks-view', 'devices-view', 'gateway-view', 'gateway-frame'].map(id => [id, element()]));
  const context = vm.createContext({
    selectedTaskId: taskId, scopeLabel: {}, nodeBadge: null, lastNodeStates: {}, URL, URLSearchParams,
    document: { getElementById: id => elements[id], body: { classList: { toggle() {} } } },
    requestAnimationFrame: callback => callback(), reflowTaskLayout() {}, drawEdges() {},
    window: { addEventListener: (name, listener) => { if (name === 'popstate') popstate.push(listener); } }
  });
  function setLocation(path) {
    context.location = context.window.location = new URL(path, 'http://localhost');
  }
  context.selectTask = id => { context.selectedTaskId = id; };
  context.window.history = {
    pushState(_state, _title, path) {
      entries.splice(++position, entries.length, String(path));
      setLocation(path);
    }
  };
  setLocation(taskPath);
  vm.runInContext(taskHistory + '\n' + navigation, context);
  const click = view => elements['nav-' + view].listeners.click({ button: 0, preventDefault() {} });
  for (const view of ['devices', 'gateway']) {
    click(view);
    assert.equal(context.window.location.pathname, '/' + view);
    click('tasks');
    assert.equal(context.window.location.pathname + context.window.location.search, taskPath);
    assert.equal(context.window.location.searchParams.get('task'), taskId, 'refresh restores the same task');
    assert.equal(elements['tasks-view'].hidden, false);
    assert.equal(elements['nav-tasks'].attributes['aria-current'], 'page');
    setLocation(entries[--position]);
    popstate.forEach(listener => listener());
    assert.equal(context.selectedTaskId, '');
    assert.equal(elements[view + '-view'].hidden, false);
    setLocation(entries[++position]);
    popstate.forEach(listener => listener());
    assert.equal(context.selectedTaskId, taskId);
    assert.equal(elements['tasks-view'].hidden, false);
    assert.equal(entries.length, position + 1, 'popstate does not push another history entry');
  }
  context.selectedTaskId = '';
  click('devices');
  click('tasks');
  assert.equal(context.window.location.pathname + context.window.location.search, '/tasks');
});

test('one monitor serves both views and restores a bookmarked target after login', async t => {
  const secret = 'JBSWY3DPEHPK3PXP';
  const { base } = await setup(t, { totpSecret: secret, sessionSecret: 'test' });
  const old = await fetch(base + '/nodes', { redirect: 'manual' });
  assert.equal(old.status, 302);
  assert.equal(old.headers.get('location'), '/?view=devices');
  for (const query of ['view=devices', 'task=demo-55']) {
    const login = await fetch(base + '/?' + query);
    assert.equal(login.status, 401);
    assert.match(await login.text(), /访问 Nera 监控台/);
    const response = await fetch(base + '/_nera_auth/login', { method: 'POST', redirect: 'manual',
      body: new URLSearchParams({ code: generateTotpCode(secret), destination: query }) });
    assert.equal(response.headers.get('location'), query === 'view=devices' ? '/devices' : '/?' + query);
    const cookie = response.headers.get('set-cookie').split(';')[0];
    const page = await fetch(base + response.headers.get('location'), { headers: { Cookie: cookie } });
    const html = await page.text();
    assert.match(html, /aria-label="监控视图"/);
    assert.ok(html.includes(query.startsWith('view') ? 'id="devices-view"' : 'id="mesh-wrap"'));
    assert.equal([...html.matchAll(/<!doctype html>/ig)].length, 1);
    assert.equal((await fetch(base + '/api/console/snapshot', {headers: {Cookie:cookie}})).status, 200);
  }
  assert.equal((await fetch(base + '/qform/example', {headers})).status, 404);
});

test('dashboard history includes older active and gate tasks, pages same timestamps and counts logical requests', async t => {
  const { app, base } = await setup(t);
  const { store } = app;
  for (let i = 0; i < 42; i++) {
    const id = i === 0 ? 'gate_a' : 'task_' + i;
    store.createTask({ id, source: i === 0 ? 'github_issue' : 'mailbox', target_node: 'local',
      title: i === 1 ? 'older [lookup]' : 'item ' + i, body: 'fixture', status: i === 1 ? 'running' : 'done' });
  }
  store.db.exec('UPDATE tasks SET updated_at=1000');
  const ev = (event, layer, payload, status = 'running') => store.insertTelemetryEvent({
    task_id: 'task_1', passport_id: 'ptest', event, layer, module: layer, status, payload });
  ev('activated', 'core', {}); ev('model_routed', 'gateway', {request_id:'r1'}); ev('model_routed', 'gateway', {request_id:'r1'});
  ev('completed', 'gateway', {request_id:'r1'}, 'idle');
  ev('tool_call', 'execution', {hook:'PreToolUse',tool_use_id:'x'}); ev('tool_call', 'execution', {hook:'PostToolUse',tool_use_id:'x'});
  for(let i=0;i<40;i++) ev('completed','core',{},'idle');
  const query = async q => (await fetch(base + '/api/console/tasks?' + q, {headers})).json();
  const run = await query('filter=running&q=lookup');
  assert.equal(run.tasks.length,1);
  assert.deepEqual([run.tasks[0].requests,run.tasks[0].tool_calls,run.tasks[0].event_count],[1,1,46]);
  store.updateTaskStatus('task_40','waiting_clarification','旧节点结果待核');
  assert.deepEqual((await query('filter=gate')).tasks.map(task => task.id),['gate_a']);
  const ids = []; let cursor = null;
  do {
    const args = new URLSearchParams({limit:'8'});
    if (cursor) args.set('cursor',cursor);
    const page = await query(args);
    ids.push(...page.tasks.map(task => task.id)); cursor=page.next_cursor;
  } while(cursor);
  assert.equal(ids.length,42);assert.equal(new Set(ids).size,42);
  const trace = await (await fetch(base + '/api/console/tasks/task_1/trace',{headers})).json();
  assert.equal(trace.events.length,46);
  store.updateTaskStatus('task_1','done');
  assert.equal(store.getLayerStates().execution.status,'idle');
  assert.equal((await fetch(base+'/api/console/tasks?cursor=bad',{headers})).status,400);
});

test('node manifest matches the distributed files and generated packages respect the supplied workspace', async t => {
  const {base} = await setup(t);
  const manifest = await (await fetch(base+'/nera-node/manifest.json')).json();
  assert.ok(manifest.sha256['watchdog.mjs']);
  for (const [name,digest] of Object.entries(manifest.sha256)) {
    const r=await fetch(base+'/nera-node/'+name);
    assert.equal(crypto.createHash('sha256').update(Buffer.from(await r.arrayBuffer())).digest('hex'),digest);
  }
  const submit = () => fetch(base+'/api/nodes/provision',{headers,method:'POST',body:JSON.stringify({node_id:'new-lab',work_dir:'/Projects/My Board',os:'darwin'})});
  const created = await submit();assert.equal(created.status,200);const pack=await created.json();
  assert.ok(pack.command_content.includes('/Projects/My Board'));assert.doesNotMatch(pack.command_content,/choose folder/);
  assert.ok(pack.bat_content.includes('/Projects/My Board'));assert.doesNotMatch(pack.bat_content,/FolderBrowserDialog/);
  assert.match(pack.bash_command,/NERA_BASE_URL=/);assert.match(pack.agent_prompt,/\.local\/bin\/nera-node" status/);
  assert.equal((await submit()).status,409);
});

test('gateway tab keeps invariant topbar, proxies magpie with Nera theme, and supports inline 2FA login', async t => {
  const upstream = http.createServer((req, res) => {
    if (req.url === '/?k=secret-key') {
      res.writeHead(303, { 'Set-Cookie': 'magpie_web_3430=ok; Path=/', Location: '/' });
      res.end();
      return;
    }
    if (!String(req.headers.cookie || '').includes('magpie_web_3430=ok')) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('unauthorized');
      return;
    }
    if (req.url === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>magpie</title></head><body><main>ok</main></body></html>');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => upstream.close(resolve)));
  const mgPort = upstream.address().port;

  const secret = 'JBSWY3DPEHPK3PXP';
  const { base } = await setup(t, {
    totpSecret: secret,
    sessionSecret: 'test',
    magpieWebUrl: `http://127.0.0.1:${mgPort}`,
    magpieWebKey: 'secret-key'
  });

  // Inline 2FA login returns 200 HTML directly without 302 redirect round-trip
  const inlineRes = await fetch(base + '/_nera_auth/login', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'X-Nera-Inline': '1' },
    body: new URLSearchParams({ code: generateTotpCode(secret), destination: 'view=gateway' })
  });
  assert.equal(inlineRes.status, 200);
  assert.equal(inlineRes.headers.get('x-nera-target'), '/gateway');
  const cookie = inlineRes.headers.get('set-cookie').split(';')[0];
  const gwHtml = await inlineRes.text();
  assert.match(gwHtml, /id="nav-gateway"[^>]*aria-current="page"/);
  assert.match(gwHtml, /id="gateway-frame"[^>]*src="\/_magpie\/"/);
  assert.match(gwHtml, /<div class="status-row" id="status-row">/);

  // Proxied magpie HTML injects fetch shim + Nera HIG theme and auto-authenticates via magpieWebKey
  const mgRes = await fetch(base + '/_magpie/', { headers: { Cookie: cookie } });
  assert.equal(mgRes.status, 200);
  const mgHtml = await mgRes.text();
  assert.match(mgHtml, /id="nera-magpie-theme"/);
  assert.match(mgHtml, /\/_magpie/);

  const mgApi = await fetch(base + '/_magpie/api/state', { headers: { Cookie: cookie } });
  assert.equal(mgApi.status, 200);
  assert.deepEqual(await mgApi.json(), { ok: true });
});

test('query ?token= exchanges for HttpOnly 2FA cookie, strips token from URL, and authenticates follow-up API calls', async t => {
  const secret = 'JBSWY3DPEHPK3PXP';
  const { base } = await setup(t, { totpSecret: secret, sessionSecret: 'test-token-exchange' });
  const entry = await fetch(base + '/tasks?token=' + encodeURIComponent(token) + '&task=demo-1', { redirect: 'manual' });
  assert.equal(entry.status, 302);
  assert.equal(entry.headers.get('location'), '/tasks?task=demo-1');
  const setCookie = entry.headers.get('set-cookie');
  assert.match(setCookie, /^nera_2fa=.*HttpOnly/);
  const cookie = setCookie.split(';')[0];
  assert.equal((await fetch(base + '/tasks?task=demo-1', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await fetch(base + '/api/console/snapshot', { headers: { Cookie: cookie } })).status, 200);
});

test('parseDarwinVmStatUsedBytes computes active + wired + compressor excluding file cache', () => {
  const sample = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free: 5574.
Pages active: 344993.
Pages inactive: 340005.
Pages wired down: 135079.
Pages occupied by compressor: 185459.`;
  assert.equal(parseDarwinVmStatUsedBytes(sample), (344993 + 135079 + 185459) * 16384);
  assert.equal(parseDarwinVmStatUsedBytes('invalid'), null);
});
