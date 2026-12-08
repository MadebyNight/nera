import { resolveMailboxTarget } from './scheduler.mjs';
import { resolveTaskExecution } from './task-capabilities.mjs';
import { repositoryName } from './task-context.mjs';

export function prepareMailboxTask({
  thread_id, title, body, sender, target_node = 'auto', target_repo, base_branch, base_commit, workspace_mode, task_scope
}, { store, nodes = [] } = {}) {
  for (const [field, value] of Object.entries({ target_repo, base_branch, base_commit, workspace_mode })) {
    if (value != null && (typeof value !== 'string' || !value.trim())) {
      throw Object.assign(new Error('invalid_' + field), { code: 'invalid_' + field });
    }
  }
  if (target_repo != null && !repositoryName(target_repo)) {
    throw Object.assign(new Error('invalid_target_repo'), { code: 'invalid_target_repo' });
  }
  if (workspace_mode != null && !['host', 'repository'].includes(workspace_mode)) {
    throw Object.assign(new Error('invalid_workspace_mode'), { code: 'invalid_workspace_mode' });
  }
  const task = {
    source: 'mailbox', thread_id, title, body, priority: 1, status: 'queued',
    target_repo: target_repo ? repositoryName(target_repo) : null,
    base_branch: base_branch?.trim() || null,
    base_commit: base_commit?.trim() || null,
    workspace_mode: workspace_mode || null,
    ...(sender != null ? { sender } : {}),
    ...(task_scope != null ? { task_scope } : {})
  };
  const execution = resolveTaskExecution(task, { store });
  return {
    ...task,
    target_repo: execution.task.target_repo || null,
    base_branch: execution.task.base_branch || null,
    base_commit: execution.task.base_commit || null,
    workspace_mode: execution.task.workspace_mode || null,
    target_node: resolveMailboxTarget(target_node, title, body, nodes, { task: execution.task, store })
  };
}
