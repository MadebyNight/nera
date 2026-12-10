import { resolveTaskExecution } from '../task-capabilities.mjs';

export const VALID_LAYERS = new Set(['core', 'protocol', 'gateway', 'execution']);

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message || code);
    this.status = status;
    this.code = code;
  }
}

export function readBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (c) => {
      total += c.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new HttpError(413, 'payload_too_large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function sendJson(res, status, data) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

export function shellValue(value) {
  return "'" + String(value ?? '').replace(/'/g, "'\\''") + "'";
}

export function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

export function isOptionalString(val) {
  return val === undefined || val === null || typeof val === 'string';
}

export function validInboxAck(args) {
  return Array.isArray(args?.message_ids) && args.message_ids.length > 0 && args.message_ids.length <= 100
    && args.message_ids.every(isNonEmptyString) && isOptionalString(args.thread_id);
}

export function createDispatchReceiptBuilder(store) {
  return function buildDispatchReceipt(task) {
    const freshTask = store.getTask(task.id) || task;
    const passport = store.db.prepare('SELECT * FROM passports WHERE task_id = ? ORDER BY issued_at DESC LIMIT 1').get(task.id) || null;
    const assignedNode = passport?.node_id || (['auto', 'local'].includes(freshTask.target_node) ? 'pending-local-node' : freshTask.target_node);
    const assignedEngine = passport?.engine || (freshTask.target_node === 'cloud' ? 'cloud-light' : (freshTask.priority === 0 ? 'claude-team' : 'claude-p'));
    const modelGroup = passport?.model_group || (freshTask.target_node === 'cloud' ? 'group/nera-brain' : 'group/coding-fast');
    const estimatedMinutes = passport ? (assignedEngine === 'cloud-light' ? 1 : (assignedEngine === 'claude-team' ? 10 : 3)) : null;
    const monitorUrl = new URL(process.env.NERA_PUBLIC_URL || 'https://nera.example.com/');
    monitorUrl.searchParams.set('task', freshTask.id);
    const publicUrl = monitorUrl.toString();
    const statusText = passport
      ? `已签发 Passport（${passport.id}），任务已派发至节点 ${assignedNode}（Agent/引擎：${assignedEngine}，模型组：${modelGroup}）。`
      : `任务已入队等待节点 ${assignedNode} 接单（预计引擎：${assignedEngine}）。`;
    const nextCheckHint = !passport
      ? `当前等待可用节点，尚无完成时间。可按线程 ${freshTask.thread_id} 查询。 ${publicUrl}`
      : `预计约 ${estimatedMinutes} 分钟内完成，请在约 ${estimatedMinutes} 分钟后调用 check_nera_inbox(thread_id="${freshTask.thread_id}") 查看完整执行回执。请提醒用户在浏览器中打开实时监控台 ${publicUrl} ，即可直观查看当前任务的节点激活情况与全链路流转状态。`;

    return {
      task_id: freshTask.id,
      thread_id: freshTask.thread_id,
      status: freshTask.status,
      assigned_node: assignedNode,
      assigned_agent: assignedEngine,
      model_group: modelGroup,
      workspace_mode: passport?.workspace_mode || resolveTaskExecution(freshTask, { store }).workspace_mode,
      target_repo: freshTask.target_repo || null,
      base_branch: passport?.base_branch || freshTask.base_branch || null,
      passport_id: passport?.id || null,
      estimated_minutes: estimatedMinutes,
      monitor_url: publicUrl,
      receipt_summary: `${statusText}${nextCheckHint}`
    };
  };
}
