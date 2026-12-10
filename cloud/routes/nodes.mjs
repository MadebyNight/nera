import crypto from 'node:crypto';
import { buildAgentJoinPrompt } from '../nodes-page.mjs';
import { HttpError, isNonEmptyString, readBody, sendJson, shellValue } from './http-utils.mjs';

export async function handleNodeRoutes(req, res, pathname, urlObj, ctx) {
  const { store, nodes, checkBearer, getNodesSnapshot, sendToNode, broadcastSse, scheduler, getGithubToken } = ctx;

  if (req.method === 'POST' && pathname === '/api/nodes/github-token') {
    const nodeId = req.headers['x-nera-node-id'];
    const auth = req.headers.authorization || '';
    const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : '';
    if (typeof nodeId !== 'string' || !store.verifyNodeToken(nodeId, bearer).ok) {
      return sendJson(res, 401, { error: 'unauthorized' });
    }
    let body = {};
    try {
      const raw = (await readBody(req)).toString('utf8');
      if (raw) body = JSON.parse(raw);
    } catch {
      return sendJson(res, 400, { error: 'invalid_json' });
    }
    const passportId = isNonEmptyString(body.passport_id) ? body.passport_id.trim() : '';
    let targetRepo = isNonEmptyString(body.repo) ? body.repo.trim() : '';
    if (passportId) {
      const pp = store.getPassport(passportId);
      if (!pp || pp.node_id !== nodeId || !['issued', 'active'].includes(pp.status)) {
        return sendJson(res, 403, { error: 'invalid_passport' });
      }
      const task = store.getTask(pp.task_id);
      if (!targetRepo && task?.target_repo) targetRepo = task.target_repo;
    }
    const token = typeof getGithubToken === 'function' ? await getGithubToken(targetRepo) : '';
    if (!token) return sendJson(res, 503, { error: 'github_token_unavailable' });
    sendJson(res, 200, { token, expires_in_sec: 3600 });
    return true;
  }

  if (req.method === 'GET' && pathname === '/api/nodes') {
    if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
    sendJson(res, 200, { nodes: getNodesSnapshot() });
    return true;
  }

  if (req.method === 'POST' && pathname === '/api/nodes/provision') {
    if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    const nodeId = isNonEmptyString(body.node_id) ? body.node_id.trim() : `NODE-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
    const osName = isNonEmptyString(body.os) ? body.os.trim() : 'win32';
    const workDir = isNonEmptyString(body.work_dir) ? body.work_dir.trim() : '';
    let prov;
    try {
      prov = store.registerNodeToken({ node_id: nodeId, os: osName, work_dir: workDir });
    } catch (error) {
      if (error.code === 'node_already_registered') {
        sendJson(res, 409, { error: error.code, node_id: nodeId });
        return true;
      }
      throw error;
    }
    const publicBase = process.env.NERA_PUBLIC_URL?.replace(/\/$/, '') || `https://${req.headers.host || 'nera.example.com'}`;
    const wsBase = publicBase.replace(/^http/, 'ws') + '/ws/node';
    const magpieHost = process.env.NERA_PUBLIC_MAGPIE_URL?.replace(/\/$/, '') || publicBase;
    const magpieKey = process.env.MAGPIE_CLIENT_KEY || '';

    const batContent = [
      '@echo off',
      'chcp 65001 >nul',
      `set "NERA_BASE_URL=${publicBase}"`,
      `set "NERA_CLOUD_WS_URL=${wsBase}"`,
      `set "NERA_NODE_ID=${prov.node_id}"`,
      `set "NERA_NODE_SECRET=${prov.token}"`,
      `set "MAGPIE_HOST=${magpieHost}"`,
      `set "MAGPIE_CLIENT_KEY=${magpieKey}"`,
      workDir ? `set "NERA_WORKDIR=${workDir.replaceAll('%', '%%')}"` : 'for /f "usebackq delims=" %%I in (`powershell -NoProfile -STA -Command "Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = \'Select Nera workspace folder\'; if ($d.ShowDialog() -eq \'OK\') { $d.SelectedPath }"`) do set "NERA_WORKDIR=%%I"',
      'if "%NERA_WORKDIR%"=="" (echo Cancelled: no folder selected. & pause & exit /b 1)',
      'echo Selected workspace: %NERA_WORKDIR%',
      'powershell -NoProfile -STA -ExecutionPolicy Bypass -Command "[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12; irm \'%NERA_BASE_URL%/install.ps1\' | iex"',
      'if errorlevel 1 (echo. & echo [ERROR] Installation failed. Please check Node.js and network access. & pause & exit /b 1)',
      'timeout /t 2 >nul'
    ].join('\r\n');

    const commandContent = [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `export NERA_BASE_URL="${publicBase}"`,
      `export NERA_CLOUD_WS_URL="${wsBase}"`,
      `export NERA_NODE_ID="${prov.node_id}"`,
      `export NERA_NODE_SECRET="${prov.token}"`,
      `export MAGPIE_HOST="${magpieHost}"`,
      `export MAGPIE_CLIENT_KEY="${magpieKey}"`,
      ...(workDir ? [`export NERA_WORKDIR=${shellValue(workDir)}`] : [
        "WORKDIR=$(osascript -e 'POSIX path of (choose folder with prompt \"请选择 Nera 工作目录文件夹\")' 2>/dev/null || true)",
        'if [[ -z "$WORKDIR" ]]; then echo "未选择文件夹，已取消"; exit 1; fi',
        'export NERA_WORKDIR="${WORKDIR%/}"'
      ]),
      'echo "已选择工作目录: $NERA_WORKDIR"',
      'curl -fsSL "$NERA_BASE_URL/install.sh" | bash'
    ].join('\n');

    const settings = { NERA_BASE_URL: publicBase, NERA_NODE_ID: prov.node_id, NERA_NODE_SECRET: prov.token, NERA_CLOUD_WS_URL: wsBase };
    if (magpieKey) Object.assign(settings, { MAGPIE_HOST: magpieHost, MAGPIE_CLIENT_KEY: magpieKey });
    if (workDir) settings.NERA_WORKDIR = workDir;
    const assignments = Object.entries(settings).map(([key, value]) => `${key}=${shellValue(value)}`).join(' ');
    const bashCommand = `curl -fsSL ${shellValue(publicBase + '/install.sh')} | ${assignments} bash`;

    const agentPrompt = buildAgentJoinPrompt({
      osName,
      nodeId: prov.node_id,
      token: prov.token,
      publicBase,
      wsBase,
      magpieHost,
      magpieKey,
      workDir,
      bashCommand
    });

    sendJson(res, 200, {
      node_id: prov.node_id,
      os: osName,
      bat_content: batContent,
      command_content: commandContent,
      bash_command: bashCommand,
      agent_prompt: agentPrompt
    });
    return true;
  }

  if (req.method === 'PATCH' && pathname.startsWith('/api/nodes/')) {
    if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
    const targetId = decodeURIComponent(pathname.slice('/api/nodes/'.length));
    let body;
    try {
      body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    } catch (err) {
      if (err instanceof HttpError) throw err;
      sendJson(res, 400, { error: 'invalid_json' });
      return true;
    }
    const hasWeight = Object.hasOwn(body || {}, 'weight');
    const hasLimit = Object.hasOwn(body || {}, 'max_workers');
    const hasName = Object.hasOwn(body || {}, 'display_name');
    if (Object.hasOwn(body || {}, 'work_dir')) return sendJson(res, 403, { error: 'workspace_requires_local_device' });
    if (!hasWeight && !hasLimit && !hasName) return sendJson(res, 400, { error: 'node_setting_required' });
    if (hasName && (typeof body.display_name !== 'string' || !body.display_name.trim() || body.display_name.trim().length > 64 || /[\x00-\x1f\x7f]/.test(body.display_name))) {
      sendJson(res, 400, { error: 'display_name_must_be_1_to_64_characters' });
      return true;
    }
    const num = body?.weight;
    if (hasWeight && (!Number.isInteger(num) || num < 0 || num > 10)) {
      sendJson(res, 400, { error: 'weight_must_be_integer_0_to_10' });
      return true;
    }
    if (hasLimit && (!Number.isInteger(body.max_workers) || body.max_workers < 1 || body.max_workers > 64)) {
      sendJson(res, 400, { error: 'max_workers_must_be_integer_1_to_64' });
      return true;
    }
    if (!store.listRegisteredNodes().some((node) => node.node_id === targetId)) {
      sendJson(res, 404, { error: 'node_not_found' });
      return true;
    }
    if (hasWeight) store.setNodeWeight(targetId, num);
    if (hasName) store.setNodeDisplayName(targetId, body.display_name.trim());
    if (hasLimit) {
      store.setNodeMaxWorkers(targetId, body.max_workers);
      sendToNode(targetId, { type: 'node.configure', max_workers: body.max_workers });
    }
    broadcastSse('nodes', { nodes: getNodesSnapshot() });
    scheduler.tick().catch(() => {});
    const updatedNode = getNodesSnapshot().find((node) => node.node_id === targetId)
      || store.listRegisteredNodes().find((node) => node.node_id === targetId)
      || { node_id: targetId };
    sendJson(res, 200, { ok: true, ...updatedNode });
    return true;
  }

  if (req.method === 'DELETE' && pathname.startsWith('/api/nodes/')) {
    if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
    const targetId = decodeURIComponent(pathname.slice('/api/nodes/'.length));
    const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
    const live = nodes.get(targetId);
    if (!store.listRegisteredNodes().some((n) => n.node_id === targetId)) {
      sendJson(res, 404, { error: 'node_not_found' });
      return true;
    }
    if (body.uninstall) {
      if (!live?.online || live.ws?.readyState !== 1) {
        sendJson(res, 409, { error: 'node_offline', uninstalled: false });
        return true;
      }
      const old = store.db.prepare("SELECT id FROM uninstall_requests WHERE node_id=? AND state='pending' ORDER BY rowid DESC LIMIT 1").get(targetId);
      const requestId = old?.id || crypto.randomUUID();
      if (!old) store.db.prepare("INSERT INTO uninstall_requests(id,node_id,state) VALUES(?,?,'pending')").run(requestId, targetId);
      sendToNode(targetId, { type: 'node.uninstall', request_id: requestId });
      sendJson(res, 202, { ok: true, node_id: targetId, request_id: requestId, status: 'pending', uninstalled: false });
      return true;
    }
    live?.ws?.close(1008, 'node_revoked');
    nodes.delete(targetId);
    store.revokeNode(targetId);
    broadcastSse('nodes', { nodes: getNodesSnapshot() });
    sendJson(res, 200, { ok: true, node_id: targetId, uninstalled: false });
    return true;
  }

  if (req.method === 'GET' && pathname.startsWith('/api/nodes/uninstall/')) {
    if (!checkBearer(req, urlObj)) return sendJson(res, 401, { error: 'unauthorized' });
    const record = store.db.prepare('SELECT * FROM uninstall_requests WHERE id=?').get(decodeURIComponent(pathname.slice('/api/nodes/uninstall/'.length)));
    if (record) sendJson(res, 200, { ...record, uninstalled: record.state === 'completed' });
    else sendJson(res, 404, { error: 'not_found' });
    return true;
  }

  return false;
}
