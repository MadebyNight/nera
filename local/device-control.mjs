import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const DEFAULT_NODE_SETTINGS_FILE = path.join(os.homedir(), '.config', 'nera', 'node-settings.json');

export function readNodeSettings(file = DEFAULT_NODE_SETTINGS_FILE) {
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof settings.work_dir === 'string' && path.isAbsolute(settings.work_dir) ? { work_dir: settings.work_dir } : {};
  } catch { return {}; }
}

export function createDeviceControl({ nodeId, allowedOrigin, settingsFile = DEFAULT_NODE_SETTINGS_FILE, getWorkDir, isBusy, onWorkDirChange }) {
  const token = crypto.randomBytes(24).toString('hex');
  const server = http.createServer(async (request, response) => {
    const port = server.address()?.port;
    if (request.headers.host !== `127.0.0.1:${port}` || request.headers.origin !== allowedOrigin) {
      response.writeHead(403); response.end(); return;
    }
    response.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    response.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Nera-Local-Token');
    response.setHeader('Access-Control-Allow-Private-Network', 'true');
    response.setHeader('Vary', 'Origin');
    response.setHeader('Cache-Control', 'no-store');
    const reply = (status, body) => { response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); response.end(JSON.stringify(body)); };
    if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
    if (request.method === 'GET' && request.url === '/identity') {
      reply(200, { node_id: nodeId, work_dir: getWorkDir(), busy: isBusy(), control_token: token }); return;
    }
    if (request.method !== 'POST' || request.url !== '/workspace') { reply(404, { error: 'not_found' }); return; }
    const supplied = Buffer.from(request.headers['x-nera-local-token'] || '');
    const expected = Buffer.from(token);
    if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) { reply(403, { error: 'local_authorization_required' }); return; }
    if (isBusy()) { reply(409, { error: 'node_busy' }); return; }
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        chunks.push(chunk); length += chunk.length;
        if (length > 8192) { reply(413, { error: 'payload_too_large' }); return; }
      }
      let input;
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { reply(400, { error: 'invalid_json' }); return; }
      if (typeof input?.work_dir !== 'string' || !path.isAbsolute(input.work_dir) || /[\r\n\0]/.test(input.work_dir)) {
        reply(400, { error: 'absolute_directory_required' }); return;
      }
      let directory;
      try {
        directory = fs.realpathSync(input.work_dir);
        if (!fs.statSync(directory).isDirectory()) throw new Error('not_directory');
        fs.accessSync(directory, fs.constants.R_OK | fs.constants.W_OK);
      } catch { reply(400, { error: 'directory_not_accessible' }); return; }
      if (isBusy()) { reply(409, { error: 'node_busy' }); return; }
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
      const temporary = settingsFile + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
      try {
        fs.writeFileSync(temporary, JSON.stringify({ work_dir: directory }), { mode: 0o600, flag: 'wx' });
        fs.renameSync(temporary, settingsFile);
      } finally { fs.rmSync(temporary, { force: true }); }
      onWorkDirChange(directory);
      reply(200, { node_id: nodeId, work_dir: directory });
    } catch { reply(500, { error: 'workspace_save_failed' }); }
  });
  server.requestTimeout = 10000;
  return server;
}
