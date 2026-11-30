import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './db.mjs';

function readTextSafe(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

export function assembleTaskPrompt(task, { repoRoot = REPO_ROOT } = {}) {
  const soul = readTextSafe(path.join(repoRoot, 'assistant/persona/NERA-SOUL.md'));
  const profile = readTextSafe(path.join(repoRoot, 'profile.md'));

  const parts = [];
  if (soul) parts.push(`## NERA-SOUL\n${soul}`);
  if (profile) parts.push(`## User Profile\n${profile}`);

  if (task.source === 'self_iter') {
    parts.push([
      '## Self-Iteration Gate (MANDATORY)',
      `- Work ONLY on branch \`self-iter/${task.id}\`.`,
      '- Before merging into `main`, run `npm test` (including foundation.integration.test.mjs, workspace-layout.test.mjs, memory-lifecycle.test.mjs).',
      '- If any test fails, DO NOT merge.'
    ].join('\n'));
  }

  parts.push([
    `## Task [${task.id}]`,
    `Title: ${task.title}`,
    '',
    task.body,
    '',
    '## Delivery & Cleanup Rule',
    '- Commit and push your changes (or open a PR) to the remote repository before finishing.',
    '- Do not leave unpushed local-only work; the local worktree will be reclaimed once cloud acceptance completes.'
  ].join('\n'));
  return parts.join('\n\n---\n\n');
}

function parseRepoFromTask(task) {
  const defaultRepo = process.env.NERA_DEFAULT_REPO_URL || 'https://github.com/MadebyNight/nera-tasks.git';
  if (task.external_ref) {
    const match = task.external_ref.match(/github\.com\/([^/]+\/[^/]+)/);
    if (match) {
      return `https://github.com/${match[1].replace(/\.git$/, '')}.git`;
    }
  }
  const ownerHint = (process.env.GITHUB_PERSONAL_OWNER || 'MadebyNight').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const textMatch = `${task.title || ''} ${task.body || ''}`.match(new RegExp('\\b(' + ownerHint + '/[A-Za-z0-9._-]+)\\b', 'i'));
  if (textMatch) {
    return `https://github.com/${textMatch[1]}.git`;
  }
  return defaultRepo;
}

export function createScheduler({
  store,
  lightWorker,
  getNodes,
  sendToNode,
  getGithubToken = async () => '',
  emitTelemetry = () => {},
  onTaskDispatched = () => {},
  intervalMs = 5000,
  repoRoot = REPO_ROOT
}) {
  let timer = null;
  let running = false;

  async function tick() {
    if (running) return;
    running = true;
    try {
      // 1. Cloud-direct tasks
      const cloudTasks = store.listQueuedTasks('cloud');
      for (const task of cloudTasks) {
        emitTelemetry({
          task_id: task.id,
          layer: 'core',
          module: 'scheduler',
          event: 'activated',
          status: 'running',
          payload: { target_node: 'cloud', title: task.title }
        });
        // Run asynchronously so scheduler doesn't block
        lightWorker.runTask(task).catch(() => {});
      }

      // 2. Local-dispatched tasks
      const localTasks = store.listQueuedTasks('local');
      if (localTasks.length === 0) return;

      const now = Date.now();
      const heartbeatMaxAgeMs = 30000;
      const nodes = getNodes()
        .filter((n) => n.online && (now - (n.last_seen || 0)) <= heartbeatMaxAgeMs)
        .map((n) => ({
          ...n,
          reserved_workers: Math.max(n.active_workers ?? 0, store.countActivePassportsForNode(n.node_id))
        }));
      if (nodes.length === 0) return;

      for (const task of localTasks) {
        const node = nodes.find((n) => n.reserved_workers < (n.max_workers ?? 6));
        if (!node) break;

        const isIdleReady = Boolean(node.is_idle_ready)
          && (node.idle_seconds ?? 0) > 900
          && node.reserved_workers === 0;

        if (!isIdleReady) {
          // Peak hours: only P0/P1 and non-long-running
          if (task.priority > 1 || task.is_long_running === 1) {
            continue;
          }
        }

        const isBackground = isIdleReady && (task.priority === 2 || task.is_long_running === 1);
        const modelGroup = isBackground
          ? 'group/idle-bg'
          : (task.model_group || (task.priority === 0 ? 'group/coding-heavy' : 'group/coding-fast'));
        const engine = task.engine || (task.priority === 0 ? 'claude-team' : 'claude-p');
        const worktreeBranch = task.source === 'self_iter'
          ? `self-iter/${task.id}`
          : (task.is_long_running ? `nera/${task.id}-${crypto.randomUUID().slice(0, 6)}` : `nera/${task.id}`);

        const passport = store.createPassport({
          task_id: task.id,
          node_id: node.node_id,
          engine,
          model_group: modelGroup,
          worktree_branch: worktreeBranch,
          max_duration_sec: task.is_long_running ? 7200 : 1800,
          max_tokens: Number(process.env.NERA_DEFAULT_MAX_TOKENS || 500000),
          status: 'issued'
        });

        const repoUrl = parseRepoFromTask(task);
        const ownerRepoMatch = String(repoUrl || '').match(/github\.com\/([^/]+\/[^/.]+)/);
        const githubToken = ownerRepoMatch ? await getGithubToken(ownerRepoMatch[1]).catch(() => '') : '';
        const prompt = assembleTaskPrompt(task, { repoRoot });
        const dispatched = sendToNode(node.node_id, {
          type: 'task.dispatch',
          passport: {
            id: passport.id,
            task_id: task.id,
            engine: passport.engine,
            model_group: passport.model_group,
            repo_url: repoUrl,
            base_branch: 'main',
            worktree_branch: worktreeBranch,
            github_token: githubToken || undefined,
            prompt,
            max_duration_sec: passport.max_duration_sec,
            max_tokens: passport.max_tokens
          }
        });

        if (dispatched) {
          store.updateTaskStatus(task.id, 'dispatched');
          node.reserved_workers += 1;
          onTaskDispatched(task, passport);
          emitTelemetry({
            task_id: task.id,
            passport_id: passport.id,
            layer: 'core',
            module: 'scheduler',
            event: 'completed',
            status: 'idle',
            payload: { node_id: node.node_id }
          });
          if (task.source === 'self_iter' || /skill|规范|labels\.json/i.test(`${task.title} ${task.body}`)) {
            emitTelemetry({
              task_id: task.id,
              passport_id: passport.id,
              layer: 'core',
              module: 'skills',
              event: 'completed',
              status: 'idle',
              payload: { matched: true }
            });
          }
          emitTelemetry({
            task_id: task.id,
            passport_id: passport.id,
            layer: 'protocol',
            module: engine === 'claude-team' ? 'passport-team' : 'passport-p',
            event: 'activated',
            status: 'running',
            payload: { node_id: node.node_id, model_group: modelGroup, engine }
          });
        } else {
          store.completePassportIfActive(passport.id, 'revoked');
        }
      }
    } finally {
      running = false;
    }
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => {
      tick().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, tick };
}
