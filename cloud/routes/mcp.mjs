import crypto from 'node:crypto';
import { prepareMailboxTask } from '../mailbox-task.mjs';
import { repositoryName } from '../task-context.mjs';
import { parseIssueSpec, SpecParseError } from '../../nera_gate/parser.mjs';
import { stageSpecToTempWorkspace, cleanupTempWorkspace } from '../../nera_gate/repo_manager.mjs';
import { runL1Gate } from '../../nera_gate/gate_l1.mjs';
import { utf8Prefix } from '../../local/repo-query.mjs';
import { HttpError, isNonEmptyString, readBody, sendJson, validInboxAck } from './http-utils.mjs';

function parseL1Diagnostics(rawOutput) {
  const lines = String(rawOutput || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const warnings = lines.filter(line => line.startsWith('⚠') || /^\[WARNING\]/i.test(line));
  const errors = lines.filter(line => line.startsWith('✗') || line.startsWith('ℹ') || /\[ERROR\]|Archive would refuse|MUST include|has issues/i.test(line));
  return { errors, warnings };
}

function validateIssueLabels(value, fieldName) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(item => !isNonEmptyString(item))) {
    throw new Error(`invalid_${fieldName}`);
  }
  return value.map(item => item.trim());
}

export async function handleMcpRoutes(req, res, pathname, ctx) {
  const {
    store,
    longTasks,
    manageLongTask,
    readRepo,
    getNodesSnapshot,
    emitTelemetry,
    waitForTaskSettlement,
    scheduler,
    buildDispatchReceipt,
    acknowledgeInbox,
    fetchImpl,
    getGithubToken,
    configuredTasksRepo,
    openspecBin,
    isClosed
  } = ctx;

  if ((req.method === 'GET' || req.method === 'DELETE') && pathname === '/mcp') {
    res.writeHead(405, { Allow: 'POST', 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Method Not Allowed' }));
    return true;
  }

  if (req.method !== 'POST' || pathname !== '/mcp') return false;

  let rpc;
  try {
    rpc = JSON.parse((await readBody(req)).toString('utf8') || '{}');
  } catch (err) {
    if (err instanceof HttpError) throw err;
    sendJson(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    return true;
  }
  const id = rpc.id ?? null;
  const method = rpc.method;
  if (method === 'initialize') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'nera-cloud-mcp', version: '1.0.0' }
      }
    });
    return true;
  }
  if (method === 'notifications/initialized') {
    res.writeHead(204);
    res.end();
    return true;
  }
  if (method === 'tools/list') {
    sendJson(res, 200, {
      jsonrpc: '2.0',
      id,
      result: {
        tools: [
          {
            name: 'send_to_nera',
            description: 'Send a task to Nera. By default (target_node="auto"), Nera prioritizes an online/available local Agent and automatically falls back to the cloud Agent when all local machines are offline. Always provide a concise, meaningful `subject` (<= 24 chars) summarizing the task; if omitted, the cloud auto-summarizes from `content`. IMPORTANT: After receiving the dispatch receipt, always share receipt.monitor_url (https://nera.example.com/) with the user and remind them to open it in their browser to watch live node activation and progress before checking back via check_nera_inbox.',
            inputSchema: {
              type: 'object',
              required: ['content'],
              properties: {
                thread_id: { type: 'string' },
                subject: {
                  type: 'string',
                  description: 'Concise short title for the task (e.g. "更新 nera-tasks 规范"). Provide whenever possible; cloud auto-summarizes from content if omitted.'
                },
                content: { type: 'string' },
                context_patch: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    pinned_files: { type: 'array', items: { type: 'string' } },
                    constraints: { type: 'array', items: { type: 'string' } },
                    notes: { type: 'string' }
                  }
                },
                wait_sec: {
                  type: 'number',
                  minimum: 0,
                  maximum: 25,
                  default: 0,
                  description: 'Wait up to this many seconds for a one-off task result. Long tasks always return asynchronously. Results remain unread until explicitly acknowledged.'
                },
                request_id: { type: 'string', description: 'Stable caller-generated idempotency key for mounting a long task; reuse unchanged when retrying a lost response.' },
                long_task: {
                  type: 'object',
                  required: ['mode'],
                  description: 'Mount a persistent goal or recurring task. Nera saves progress, reviews each round and decides the next step. Omit for a normal one-off task.',
                  properties: {
                    mode: { type: 'string', enum: ['goal', 'recurring'] },
                    schedule_type: { type: 'string', enum: ['interval', 'daily_time', 'weekly_time', 'monthly_time'], description: 'Trigger schedule mode: "interval" (every interval_sec seconds), "daily_time", "weekly_time", or "monthly_time" (in UTC+8).' },
                    daily_time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Trigger time in UTC+8 (HH:MM, 24-hour), required for daily_time/weekly_time/monthly_time.' },
                    schedule_weekday: { type: 'integer', minimum: 0, maximum: 6, description: 'Weekday in UTC+8 (0=Sun .. 6=Sat) when schedule_type is "weekly_time".' },
                    schedule_monthday: { type: 'integer', minimum: 1, maximum: 31, description: 'Day of month in UTC+8 (1..31) when schedule_type is "monthly_time".' },
                    interval_sec: { type: 'integer', minimum: 60, maximum: 31536000, description: 'Minimum delay between rounds, seconds. Defaults: goal 60, recurring 3600.' },
                    completion_criteria: { type: 'string', description: 'What evidence proves the goal complete; recurring tasks remain mounted until stopped.' }
                  }
                },
                target_repo: { type: 'string', description: 'Optional GitHub owner/repository or GitHub repository URL. A follow-up in the same thread inherits the previous repository unless a new one is specified.' },
                base_branch: { type: 'string', description: 'Optional repository branch to inspect or work from.' },
                base_commit: { type: 'string', description: 'Optional exact repository commit to inspect or work from.' },
                workspace_mode: { type: 'string', enum: ['repository', 'host'], description: 'Usually inferred. Use repository for source checkout; host for Shell, system, absolute-file or network tasks without a repository checkout.' },
                target_node: {
                  type: 'string',
                  default: 'auto',
                  description: 'Default "auto": routes root tasks to cloud Brain Triage first (answers read-only queries directly, or dispatches subtask DAGs across nodes). Set "local", "cloud-worker", or an exact registered node ID to bypass Brain Triage and dispatch directly to a worker node.'
                }
              }
            }
          },
          {
            name: 'check_nera_inbox',
            description: 'Read Nera outbound replies for a thread or unread messages. By default this read is repeatable and does not mark messages read; replies remain unread until ack_nera_inbox. Set auto_ack=true to explicitly acknowledge exactly the replies returned by this call.',
            annotations: { readOnlyHint: false, idempotentHint: false },
            inputSchema: {
              type: 'object',
              properties: {
                thread_id: { type: 'string' },
                unread_only: { type: 'boolean', default: true },
                auto_ack: { type: 'boolean', default: false }
              }
            }
          },
          {
            name: 'ack_nera_inbox',
            description: 'Explicitly acknowledge received Nera outbound message IDs. Idempotent: repeated ACKs preserve the original read time and return the same acknowledged IDs. Only acknowledged IDs disappear from unread queries; optional thread_id scopes the ACK to that thread.',
            annotations: { readOnlyHint: false, idempotentHint: true },
            inputSchema: {
              type: 'object',
              required: ['message_ids'],
              properties: {
                message_ids: { type: 'array', minItems: 1, maxItems: 100, items: { type: 'string', minLength: 1 } },
                thread_id: { type: 'string' }
              }
            }
          },
          {
            name: 'list_nera_long_tasks',
            description: 'List mounted long tasks with their state, current round, progress and next scheduled run.',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: { type: 'object', properties: { thread_id: { type: 'string' }, state: { type: 'string', enum: ['active', 'paused', 'needs_input', 'completed', 'stopped'] }, limit: { type: 'integer', minimum: 1, maximum: 50 } } }
          },
          {
            name: 'get_nera_long_task',
            description: 'Read a persistent long task, its recent rounds, decisions, evidence summaries and lifecycle events.',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: { type: 'object', required: ['long_task_id'], properties: { long_task_id: { type: 'string' } } }
          },
          {
            name: 'manage_nera_long_task',
            description: 'Pause future rounds, resume now, trigger an immediate round, stop and cancel current work, update configuration/instructions (title, objective, mode, schedule_type, daily_time, interval_sec, reopen), or delete a long task permanently.',
            inputSchema: {
              type: 'object',
              required: ['long_task_id', 'action'],
              properties: {
                long_task_id: { type: 'string' },
                action: { type: 'string', enum: ['pause', 'resume', 'trigger', 'stop', 'update', 'delete'] },
                title: { type: 'string', description: 'Updated short title for the long task.' },
                objective: { type: 'string', description: 'Replaced full task objective/body for subsequent rounds.' },
                content: { type: 'string', description: 'Additional user instructions appended for an update; never model-generated authorization.' },
                mode: { type: 'string', enum: ['goal', 'recurring'], description: 'Updated run mode.' },
                schedule_type: { type: 'string', enum: ['interval', 'daily_time', 'weekly_time', 'monthly_time'], description: 'Trigger schedule mode: "interval", "daily_time", "weekly_time", or "monthly_time" (UTC+8).' },
                daily_time: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', description: 'Trigger time in UTC+8 (HH:MM, 24-hour), used when schedule_type is daily_time/weekly_time/monthly_time.' },
                schedule_weekday: { type: 'integer', minimum: 0, maximum: 6, description: 'Weekday in UTC+8 (0=Sun .. 6=Sat) when schedule_type is "weekly_time".' },
                schedule_monthday: { type: 'integer', minimum: 1, maximum: 31, description: 'Day of month in UTC+8 (1..31) when schedule_type is "monthly_time".' },
                interval_sec: { type: 'integer', minimum: 60, maximum: 31536000 },
                reopen: { type: 'boolean', description: 'Set true with action="update" to reopen a completed or stopped long task.' },
                request_id: { type: 'string' }
              }
            }
          },
          {
            name: 'get_task_artifacts',
            description: 'Read durable task artifacts, a 12 KB diff page and optional telemetry events after the worker workspace is reclaimed.',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: {
              type: 'object',
              required: ['task_id'],
              properties: {
                task_id: { type: 'string' },
                include_diff: { type: 'boolean', default: true },
                diff_offset: { type: 'integer', minimum: 0, default: 0 },
                include_events: { type: 'boolean', default: false }
              }
            }
          },
          {
            name: 'repo_search',
            description: 'Search literal text in a read-only GitHub repository snapshot; returns commit SHA provenance and at most 8 KB. Optional node_id selects an authenticated local node.',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: {
              type: 'object',
              required: ['target_repo', 'query'],
              properties: {
                target_repo: { type: 'string' },
                query: { type: 'string' },
                glob: { type: 'string' },
                max_results: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
                ref: { type: 'string' },
                node_id: { type: 'string' }
              }
            }
          },
          {
            name: 'repo_read',
            description: 'Read a repository file at an immutable commit, bounded to 400 lines and 24 KB; secrets and escaping paths are blocked.',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: {
              type: 'object',
              required: ['target_repo', 'path'],
              properties: {
                target_repo: { type: 'string' },
                path: { type: 'string' },
                start_line: { type: 'integer', minimum: 1, default: 1 },
                end_line: { type: 'integer', minimum: 1, default: 250 },
                ref: { type: 'string' },
                node_id: { type: 'string' }
              }
            }
          },
          {
            name: 'get_nera_status',
            description: 'Read-only snapshot of the Nera web console: connected cluster nodes (online/offline, OS/arch, CPU/memory/load/uptime, installed harnesses/tools like claude/codex/opencode/antigravity/vibe/orca/multica, weights, worker slots), active & recent tasks, and layer states.',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: {
              type: 'object',
              properties: {
                task_limit: { type: 'integer', minimum: 1, maximum: 30, default: 10 }
              }
            }
          },
          {
            name: 'validate_openspec',
            description: 'Validate a Nera task Issue OpenSpec body directly on the cloud control plane (L1 parse + openspec validate --strict) without spawning a worker.',
            annotations: { readOnlyHint: true, idempotentHint: true },
            inputSchema: {
              type: 'object',
              required: ['body'],
              properties: {
                body: { type: 'string', description: 'Full Markdown Issue body including <!-- nera-meta ... -->, ## Proposal, and ## Spec Delta sections.' },
                issue_number: { type: 'integer', minimum: 1, description: 'Optional Issue number used to construct the OpenSpec change ID (defaults to 1).' }
              }
            }
          },
          {
            name: 'upsert_task_issue',
            description: 'Create or update a GitHub task Issue and its labels directly via the control plane without spawning a worker.',
            annotations: { readOnlyHint: false, idempotentHint: false },
            inputSchema: {
              type: 'object',
              required: ['body'],
              properties: {
                repo: { type: 'string', description: 'Target GitHub repository (owner/repo). Defaults to configured NERA_TASKS_REPO.' },
                issue_number: { type: 'integer', minimum: 1, description: 'Existing Issue number to update; omit to create a new Issue.' },
                title: { type: 'string', description: 'Issue title (required when creating a new Issue).' },
                body: { type: 'string', description: 'Full Markdown Issue body.' },
                labels: { type: 'array', items: { type: 'string' }, description: 'Labels to add/ensure on the Issue.' },
                remove_labels: { type: 'array', items: { type: 'string' }, description: 'Labels to remove when updating an existing Issue.' }
              }
            }
          }
        ]
      }
    });
    return true;
  }

  if (method === 'tools/call') {
    const toolName = rpc.params?.name;
    const args = rpc.params?.arguments || {};
    if (['repo_search', 'repo_read', 'get_task_artifacts'].includes(toolName)) {
      try {
        let result;
        if (toolName === 'get_task_artifacts') {
          if (!isNonEmptyString(args.task_id) || (args.include_diff !== undefined && typeof args.include_diff !== 'boolean')
            || (args.include_events !== undefined && typeof args.include_events !== 'boolean')
            || (args.diff_offset !== undefined && (!Number.isSafeInteger(args.diff_offset) || args.diff_offset < 0))) throw new Error('invalid_artifact_options');
          const task = store.getTask(args.task_id);
          if (!task) throw new Error('task_not_found');
          const stored = store.getTaskArtifacts(task.id);
          result = { task_id: task.id, task_status: task.status, artifacts: null };
          if (stored) {
            const { diff_text, ...meta } = stored;
            const offset = args.diff_offset || 0;
            const total = Buffer.byteLength(diff_text);
            if (offset < total && (Buffer.from(diff_text)[offset] & 0xc0) === 0x80) throw new Error('invalid_diff_offset');
            const page = args.include_diff === false ? '' : utf8Prefix(Buffer.from(diff_text).subarray(offset).toString('utf8'), 12 * 1024);
            result.artifacts = {
              ...meta,
              ...(args.include_diff === false ? {} : { diff_text: page }),
              diff_offset: offset,
              diff_total_bytes: total,
              next_diff_offset: args.include_diff !== false && offset + Buffer.byteLength(page) < total ? offset + Buffer.byteLength(page) : null
            };
          }
          if (args.include_events) result.events = store.db.prepare('SELECT * FROM telemetry_events WHERE task_id=? ORDER BY id DESC LIMIT 100').all(task.id).reverse();
        } else result = await readRepo(toolName, args);
        sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
      } catch (error) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || error.message } });
      }
      return true;
    }
    if (['list_nera_long_tasks', 'get_nera_long_task', 'manage_nera_long_task'].includes(toolName)) {
      try {
        const result = toolName === 'list_nera_long_tasks' ? { long_tasks: longTasks.list(args) }
          : toolName === 'get_nera_long_task' ? longTasks.get(args.long_task_id)
            : args.action === 'delete' ? longTasks.remove(args.long_task_id)
              : manageLongTask(args.long_task_id, args.action, args);
        if (toolName === 'manage_nera_long_task' && args.action !== 'delete') {
          setImmediate(() => { if (!isClosed()) scheduler.tick().catch((err) => console.error('[scheduler.tick]', err)); });
        }
        sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
      } catch (error) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || error.message } });
      }
      return true;
    }
    if (toolName === 'send_to_nera') {
      if (!isNonEmptyString(args.content)) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'content is required' } });
        return true;
      }
      const waitSec = args.wait_sec === undefined ? 0 : args.wait_sec;
      const patch = args.context_patch;
      if (patch !== undefined && (!patch || typeof patch !== 'object' || Array.isArray(patch)
        || Object.keys(patch).some((key) => !['pinned_files', 'constraints', 'notes'].includes(key))
        || ['pinned_files', 'constraints'].some((key) => patch[key] !== undefined && (!Array.isArray(patch[key]) || patch[key].length > 100 || patch[key].some((x) => typeof x !== 'string' || x.length > 2000)))
        || (patch.notes !== undefined && (typeof patch.notes !== 'string' || patch.notes.length > 16000)))) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'invalid_context_patch' } });
        return true;
      }
      if (typeof waitSec !== 'number' || !Number.isFinite(waitSec) || waitSec < 0 || waitSec > 25) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'wait_sec must be a finite number between 0 and 25' } });
        return true;
      }
      const threadId = isNonEmptyString(args.thread_id) ? args.thread_id : (args.long_task && typeof args.request_id === 'string'
        ? 'thr_long_' + crypto.createHash('sha256').update(args.request_id).digest('hex').slice(0, 16) : `thr_${crypto.randomUUID().slice(0, 12)}`);
      const rawSubject = isNonEmptyString(args.subject) ? args.subject.trim() : '';
      const contentSnippet = args.content.replace(/\s+/g, ' ').trim().slice(0, 24);
      const subject = (rawSubject && rawSubject !== 'MCP Request') ? rawSubject : (contentSnippet || 'MCP 任务');
      let prepared;
      try {
        prepared = prepareMailboxTask({ ...args, thread_id: threadId, title: subject, body: args.content },
          { store, nodes: getNodesSnapshot() });
      } catch (error) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || 'invalid_task_options' } });
        return true;
      }
      let mounted;
      try { if (args.long_task) mounted = longTasks.mount(prepared, args.long_task, { request_id: args.request_id }); }
      catch (error) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.code || error.message } });
        return true;
      }
      const task = mounted ? mounted.task : store.createTask(prepared);
      if (patch) store.upsertThreadContext(threadId, patch);
      const msg = mounted ? store.db.prepare("SELECT id FROM mailbox_messages WHERE task_id=? AND direction='inbound' ORDER BY rowid LIMIT 1").get(task.id) : store.createMailboxMessage({
        thread_id: threadId,
        direction: 'inbound',
        channel: 'chatgpt_mcp',
        sender: 'chatgpt',
        subject,
        content: args.content,
        task_id: task.id
      });
      emitTelemetry({
        task_id: task.id,
        layer: 'core',
        module: 'mcp-ingress',
        event: 'activated',
        status: 'running',
        payload: { channel: 'mcp', target_node: task.target_node, workspace_mode: task.workspace_mode, thread_id: threadId }
      });
      const pending = waitSec > 0 && !args.long_task ? waitForTaskSettlement(task.id, waitSec * 1000, req, res) : null;
      try {
        if (pending) {
          const scheduling = scheduler.tick().catch((err) => console.error('[scheduler.tick]', err));
          await Promise.race([scheduling, pending.promise]);
        } else {
          setImmediate(() => { if (!isClosed()) scheduler.tick().catch((err) => console.error('[scheduler.tick]', err)); });
        }
        const settled = pending ? await pending.promise : null;
        if (isClosed() || res.destroyed || res.writableEnded) return true;
        const receipt = buildDispatchReceipt(task);
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify({
              message_id: msg?.id,
              ...receipt,
              ...(settled ? {
                status: settled.task_status,
                task_status: settled.task_status,
                result_summary: settled.result_summary,
                outbound_message_id: settled.outbound_message_id,
                artifacts_meta: settled.artifacts_meta
              } : {}),
              ...(mounted ? { long_task_id: mounted.long_task.id, long_task: longTasks.get(mounted.long_task.id), reused: mounted.reused } : {})
            }) }]
          }
        });
      } finally { pending?.cancel(); }
      return true;
    }
    if (toolName === 'check_nera_inbox') {
      if (args.auto_ack !== undefined && typeof args.auto_ack !== 'boolean') {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'auto_ack must be a boolean' } });
        return true;
      }
      const threadId = isNonEmptyString(args.thread_id) ? args.thread_id : null;
      const unreadOnly = args.unread_only !== false;
      const messages = store.listInboxMessages({ threadId, unreadOnly });
      const autoAcked = args.auto_ack === true && messages.length > 0;
      if (autoAcked) store.ackInboxMessages(messages.map((message) => message.id), threadId);
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ messages, ...(autoAcked ? { auto_acked: true } : {}) }) }]
        }
      });
      return true;
    }
    if (toolName === 'ack_nera_inbox') {
      if (!validInboxAck(args)) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'message_ids must contain 1 to 100 non-empty strings; thread_id must be a string' } });
        return true;
      }
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(acknowledgeInbox(args)) }] }
      });
      return true;
    }
    if (toolName === 'get_nera_status') {
      const rawLimit = Number(args.task_limit);
      const taskLimit = Number.isInteger(rawLimit) ? Math.max(1, Math.min(30, rawLimit)) : 10;
      const snapshotNodes = getNodesSnapshot().map((n) => ({
        node_id: n.node_id,
        display_name: n.display_name || null,
        node_type: n.node_type,
        os: n.os,
        arch: n.arch || null,
        work_dir: n.work_dir,
        online: n.online,
        weight: n.weight,
        effective_weight: n.effective_weight,
        active_workers: n.active_workers,
        max_workers: n.max_workers,
        cpu_model: n.cpu_model || null,
        cpu_cores: n.cpu_cores ?? null,
        load_1m: n.load_1m ?? null,
        uptime_sec: n.uptime_sec ?? null,
        mem_used_bytes: n.mem_used_bytes ?? null,
        mem_total_bytes: n.mem_total_bytes ?? null,
        harnesses: n.harnesses || null,
        last_seen: n.last_seen || null
      }));
      const statusPayload = {
        generated_at: Date.now(),
        nodes: snapshotNodes,
        active_tasks: store.listActiveTasks(),
        recent_tasks: store.listRecentTasks(taskLimit),
        layer_states: store.getLayerStates(),
        long_tasks: longTasks.list({ limit: taskLimit })
      };
      sendJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(statusPayload) }]
        }
      });
      return true;
    }
    if (toolName === 'validate_openspec') {
      if (typeof args.body !== 'string' || !args.body.trim()) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'body is required' } });
        return true;
      }
      const issueNum = args.issue_number === undefined ? 1 : Number(args.issue_number);
      if (!Number.isInteger(issueNum) || issueNum <= 0) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: 'issue_number must be a positive integer' } });
        return true;
      }
      let parsed;
      try {
        parsed = parseIssueSpec(issueNum, args.body);
      } catch (err) {
        const message = err instanceof SpecParseError ? err.reason : (err.message || 'parse_failed');
        sendJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: { content: [{ type: 'text', text: JSON.stringify({ ok: false, stage: 'parse_failed', errors: [message], warnings: [], parsed_meta: null }) }] }
        });
        return true;
      }
      let l1Dir = null;
      try {
        ({ l1Dir } = stageSpecToTempWorkspace(parsed));
        const l1 = runL1Gate(l1Dir, parsed.change_id, { openspecBin: openspecBin || 'openspec' });
        const { errors, warnings } = parseL1Diagnostics(l1.raw_output);
        if (!l1.passed && errors.length === 0 && l1.raw_output) errors.push(l1.raw_output);
        const payload = {
          ok: l1.passed,
          stage: l1.unavailable ? 'l1_unavailable' : (l1.passed ? 'l1_passed' : 'l1_failed'),
          errors,
          warnings,
          parsed_meta: {
            target_repo: parsed.target_repo,
            base_branch: parsed.base_branch,
            change_id: parsed.change_id,
            modules: Object.keys(parsed.deltas),
            content_hash: parsed.content_hash
          }
        };
        sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(payload) }] } });
      } finally {
        cleanupTempWorkspace(l1Dir);
      }
      return true;
    }
    if (toolName === 'upsert_task_issue') {
      try {
        if (typeof args.body !== 'string' || !args.body.trim()) throw new Error('body_required');
        const repo = repositoryName(args.repo || configuredTasksRepo || 'MadebyNight/nera-tasks');
        if (!repo) throw new Error('invalid_repo');
        const addLabels = validateIssueLabels(args.labels, 'labels');
        const removeLabels = validateIssueLabels(args.remove_labels, 'remove_labels');
        const hasIssueNum = args.issue_number !== undefined && args.issue_number !== null;
        const issueNum = hasIssueNum ? Number(args.issue_number) : null;
        if (hasIssueNum && (!Number.isInteger(issueNum) || issueNum <= 0)) throw new Error('invalid_issue_number');
        if (!hasIssueNum && !isNonEmptyString(args.title)) throw new Error('title_required');
        const token = typeof getGithubToken === 'function' ? await getGithubToken(repo) : '';
        if (!token) throw new Error('github_token_unavailable');
        const ghHeaders = {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'nera-cloud',
          'Content-Type': 'application/json'
        };
        const baseUrl = `https://api.github.com/repos/${repo}/issues`;
        let targetLabels;
        if (hasIssueNum && (addLabels.length > 0 || removeLabels.length > 0)) {
          const currentRes = await fetchImpl(`${baseUrl}/${issueNum}`, { headers: ghHeaders });
          if (!currentRes.ok) throw new Error(`github_issue_fetch_${currentRes.status}`);
          const currentIssue = await currentRes.json();
          const removeSet = new Set(removeLabels);
          const merged = new Set((currentIssue.labels || []).map(l => (typeof l === 'string' ? l : l?.name || '').trim()).filter(Boolean));
          for (const lbl of removeSet) merged.delete(lbl);
          for (const lbl of addLabels) merged.add(lbl);
          targetLabels = [...merged];
        } else if (!hasIssueNum && addLabels.length > 0) {
          targetLabels = [...new Set(addLabels)];
        }
        const payload = {
          ...(isNonEmptyString(args.title) ? { title: args.title.trim() } : {}),
          body: args.body,
          ...(targetLabels ? { labels: targetLabels } : {})
        };
        const apiRes = await fetchImpl(hasIssueNum ? `${baseUrl}/${issueNum}` : baseUrl, {
          method: hasIssueNum ? 'PATCH' : 'POST',
          headers: ghHeaders,
          body: JSON.stringify(payload)
        });
        if (!apiRes.ok) throw new Error(`github_issue_upsert_${apiRes.status}`);
        const saved = await apiRes.json();
        const result = {
          issue_number: saved.number,
          html_url: saved.html_url,
          labels: (saved.labels || []).map(l => (typeof l === 'string' ? l : l?.name || '').trim()).filter(Boolean)
        };
        sendJson(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
      } catch (error) {
        sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32602, message: error.message || 'upsert_task_issue_failed' } });
      }
      return true;
    }
    sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${toolName}` } });
    return true;
  }

  sendJson(res, 200, { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  return true;
}
