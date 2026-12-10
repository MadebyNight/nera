import { createHash } from 'node:crypto';
import { getTaskRepository } from './task-context.mjs';

const waiting = new Map([
  ['gate:pending', 'gate_pending'],
  ['gate:needs-fix', 'gate_failed'],
  ['gate:needs-clarification', 'waiting_clarification']
]);
const active = new Set(['running', 'dispatched', 'accepting', 'ci_watching']);
export function createIssueIngress({
  store,
  gateRunner,
  parseMeta,
  emitTelemetry,
  schedule,
  abortWork,
  stopped,
  configuredRepo,
  gatePollMs = 60000,
  syncLabel,
  longTasks = null,
  notifyTask = () => {},
  onPrEvent = () => {},
  maxRepairAttempts = 1,
  fetchIssue = null,
  allowedRepos = process.env.NERA_ALLOWED_REPOS || '',
  allowedAuthors = process.env.NERA_ALLOWED_AUTHORS || '',
  gateMode = process.env.NERA_GATE_MODE || 'strict'
}) {
  const effectiveGateMode = ['strict', 'triage', 'off'].includes(String(gateMode).toLowerCase())
    ? String(gateMode).toLowerCase()
    : 'strict';
  const parseAllowlist = value => new Set((Array.isArray(value) ? value : String(value || '').split(','))
    .map(entry => String(entry).trim().toLowerCase()).filter(Boolean));
  const permittedRepos = parseAllowlist(allowedRepos);
  const permittedAuthors = parseAllowlist(allowedAuthors);
  function ingressRejection(repo, issue, payload) {
    const author = String(issue?.user?.login || payload?.comment?.user?.login || '').toLowerCase();
    if (permittedRepos.size && !permittedRepos.has(String(repo || '').toLowerCase())) return 'repo_not_allowed';
    if (permittedAuthors.size && !permittedAuthors.has(author)) return 'author_not_allowed';
    return null;
  }
  function cancelPendingTask(taskId) {
    if (!taskId) return;
    const t = store.getTask(taskId);
    if (t && !['done', 'failed', 'cancelled'].includes(t.status)) {
      store.db.prepare("UPDATE tasks SET status='cancelled',version=version+1,updated_at=? WHERE id=?").run(Date.now(), t.id);
      for (const pp of store.revokeTaskPassports(t.id)) abortWork(pp);
    }
  }
  function buildGateRepairBody({ repo, issue, result, revision }) {
    const l2 = result.l2Result || {};
    const diag = result.stage === 'l1_failed'
      ? `L1 静态校验失败：\n${result.l1Result?.raw_output || result.reason || '缺少 OpenSpec 必填章节'}`
      : [
          `L2 架构审计驳回：${l2.summary || result.reason || ''}`,
          l2.codebase_conflicts?.length ? `代码库冲突：\n- ${l2.codebase_conflicts.join('\n- ')}` : '',
          l2.missing_tech_research?.length ? `缺失技术调研：\n- ${l2.missing_tech_research.join('\n- ')}` : '',
          l2.product_questions?.length ? `待确认产品问题（请按保守/推荐默认口径自行拍板并写入正文）：\n- ${l2.product_questions.join('\n- ')}` : '',
          revision?.research_context ? `已有只读调研摘要：\n${revision.research_context.slice(-4000)}` : ''
        ].filter(Boolean).join('\n\n');
    return [
      `门禁拦截了任务 Issue ${repo}#${issue.number}（${issue.html_url || ''}），请自动按门禁要求补全 Issue 正文并重新提交门禁，不要停下来等待人工。`,
      '',
      diag,
      '',
      '执行要求：',
      '1. 先只读核对目标仓库代码与文档；若存在未拍板的产品问题，直接采用最保守、与现有代码/文档一致的推荐默认口径，并在正文中写明所选口径。',
      `2. 保留原 Issue 正文中的 \`<!-- nera-meta ... -->\` 块，补全/修正 \`## Proposal\`、\`## Spec Delta\`（含 \`### Requirement:\` 与 \`#### Scenario:\`），使其满足 OpenSpec L1 静态校验与 L2 审计要求。`,
      `3. 使用 \`gh issue edit ${issue.number} -R ${repo} --body-file <file>\` 更新 Issue 正文，并重置标签为 \`gate:pending\`（移除 \`gate:needs-fix\` / \`gate:needs-clarification\`）。`,
      '4. 本步骤只负责补全 Issue 正文并重送门禁，不要修改目标仓库代码，也不要提 PR。',
      '',
      `原 Issue 正文：\n${String(issue.body || '').slice(0, 8000)}`
    ].join('\n');
  }
  function parseLongTaskMeta(bodyText) {
    const block = String(bodyText || '').match(/<!--\s*nera-meta\s*\n([\s\S]*?)-->/i)?.[1] || '';
    const intMatch = block.match(/^\s*interval_sec:\s*(\d+)/mi);
    const modeMatch = block.match(/^\s*long_task_mode:\s*(goal|recurring)/mi);
    if (!intMatch && !modeMatch) return null;
    const interval_sec = intMatch ? Math.max(60, Math.min(31536000, parseInt(intMatch[1], 10))) : 3600;
    return { mode: modeMatch ? modeMatch[1].toLowerCase() : 'recurring', interval_sec };
  }
  function maybeMountLongTask({ taskId, source, ref, title, body, meta, repoName, branch, seed }) {
    if (!longTasks || !meta.isLongRunning) return null;
    const ltOpts = parseLongTaskMeta(body);
    if (!ltOpts) return null;
    const mounted = longTasks.mount(
      {
        source, external_ref: ref, thread_id: 'thr_' + taskId, title, body,
        priority: meta.priority, target_node: meta.targetNode, engine: meta.engine,
        model_group: meta.modelGroup, target_repo: repoName, base_branch: branch,
        base_commit: seed.base_commit
      },
      ltOpts,
      { request_id: 'issue:' + taskId, channel: 'github_issue' }
    );
    schedule();
    return mounted.task;
  }
  const checks = new Map();
  let nextScan = 0,
    scan = null;
  const digest = (body) =>
    createHash('sha256')
      .update(
        String(body || '')
          .replace(/\r\n/g, '\n')
          .trim()
      )
      .digest('hex');
  const labelNames = (issue) =>
    (issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)).filter(Boolean);
  function hold(taskId, status) {
    const task = store.getTask(taskId);
    if (!task || task.status === status || ['done', 'failed', 'cancelled'].includes(task.status)) return;
    const staleWork = task.status === 'waiting_clarification' && store.db.prepare(
      'SELECT 1 FROM passports WHERE task_id=? AND task_version IS NOT NULL AND task_version<?'
    ).get(taskId,task.version);
    if (staleWork) return;
    const seen = active.has(task.status);
    store.db
      .prepare('UPDATE tasks SET version=version+1,status=?,result_summary=?,updated_at=? WHERE id=?')
      .run(
        seen ? 'waiting_clarification' : status,
        seen ? '任务版本已变化，原执行结果待核对' : null,
        Date.now(),
        taskId
      );
  }
  function updateIssue(issue, repo, action, seed = {}) {
    const taskId = 'gh_' + repo.replace('/', '_') + '_' + issue.number;
    const old = store.getTask(taskId);
    if (issue.updated_at && old?.issue_updated_at && issue.updated_at < old.issue_updated_at) return old;
    const labels = labelNames(issue);
    const ref = issue.html_url || 'https://github.com/' + repo + '/issues/' + issue.number;
    const repoInfo = getTaskRepository({ title: issue.title, body: issue.body, external_ref: ref });
    const repoName = seed.target_repo || repoInfo.repo;
    const meta = parseMeta(labels, repoName);
    const source = meta.isSelfIter ? 'self_iter' : 'github_issue';
    const branch =
      seed.base_branch || repoInfo.base_branch || (repoName === repo ? issue.default_branch : null);
    const comments = store.db
      .prepare(
        'SELECT body FROM github_activity WHERE task_id=? AND body IS NOT NULL ORDER BY happened_at,rowid'
      )
      .all(taskId);
    const body = [issue.body || '', ...comments.map((c) => 'Issue 评论\n' + c.body)].join('\n\n');
    const title = issue.title || 'Issue #' + issue.number;
    const gatePassed = action === 'gate_passed' || (labels.includes('ready-for-dev')
      && store.db.prepare('SELECT stage FROM gate_revisions WHERE task_id=?').get('gate_' + repo.replace('/', '_') + '_' + issue.number)?.stage === 'passed');
    const effectiveLabels = gatePassed ? labels.filter((l) => l !== 'gate:pending') : labels;
    const requested =
      issue.state === 'closed' || action === 'closed'
        ? 'cancelled'
        : effectiveLabels.map((l) => waiting.get(l)).find(Boolean) || 'queued';
    if (requested === 'cancelled' && longTasks && meta.isLongRunning && parseLongTaskMeta(body)) {
      const existingLt = store.db.prepare('SELECT id FROM long_tasks WHERE request_key=?').get('mount:issue:' + taskId);
      if (existingLt) { try { longTasks.manage(existingLt.id, 'stop'); } catch {} }
    }
    if (!old) {
      if (requested === 'cancelled') return null;
      if (requested === 'queued') {
        const mountedTask = maybeMountLongTask({ taskId, source, ref, title, body, meta, repoName, branch, seed });
        if (mountedTask) return mountedTask;
      }
      const task = store.createTask({
        id: taskId,
        source,
        external_ref: ref,
        title,
        body,
        priority: meta.priority,
        is_long_running: meta.isLongRunning,
        target_node: meta.targetNode,
        engine: meta.engine,
        model_group: meta.modelGroup,
        target_repo: repoName,
        base_branch: branch,
        base_commit: seed.base_commit,
        issue_updated_at: issue.updated_at,
        status: requested
      });
      emitTelemetry({
        task_id: taskId,
        layer: 'core',
        module: 'github-webhook',
        event: 'activated',
        status: 'running',
        payload: { repo, issue: issue.number }
      });
      if (requested === 'queued') schedule();
      return task;
    }
    const changed =
      old.title !== title ||
      old.body !== body ||
      old.source !== source ||
      old.target_repo !== repoName ||
      old.base_branch !== (branch || null) ||
      old.priority !== meta.priority ||
      old.is_long_running !== meta.isLongRunning ||
      old.target_node !== meta.targetNode ||
      old.engine !== meta.engine ||
      old.model_group !== meta.modelGroup;
    const heldForReview =
      old.status === 'waiting_clarification' &&
      store.db
        .prepare(
          'SELECT 1 FROM passports p WHERE p.task_id=? AND p.task_version IS NOT NULL AND p.task_version<?'
        )
        .get(taskId, old.version);
    if (requested === 'cancelled' && old.status === 'ci_watching' && issue.state_reason !== 'not_planned') {
      // A merge can close the linked Issue before its pull_request webhook.
      // Let the watcher confirm GitHub's PR state before settling the task.
      onPrEvent('issues', { repository: { full_name: old.target_repo }, issue });
      return old;
    }
    if (requested === 'cancelled' && ['done', 'failed', 'cancelled'].includes(old.status)) return old;
    if (
      requested === 'cancelled' &&
      old.status === 'accepting' &&
      store.db
        .prepare("SELECT 1 FROM task_results WHERE task_id=? AND outcome='done' AND delivered_at IS NULL")
        .get(taskId)
    )
      return old;
    const allowFailedRequeue = old.status === 'failed' && (action === 'gate_passed' || (action === 'labeled' && requested === 'queued'));
    if (['done', 'failed', 'cancelled'].includes(old.status) && action !== 'reopened' && !allowFailedRequeue) return old;
    let next = old.status;
    if (requested === 'cancelled') next = 'cancelled';
    else if (active.has(old.status) && requested !== 'queued') next = 'waiting_clarification';
    else if (active.has(old.status) && changed) next = 'queued';
    else if (requested !== 'queued') next = heldForReview ? 'waiting_clarification' : requested;
    else if (
      action === 'reopened' ||
      (action === 'gate_passed' && (!active.has(old.status) || changed)) ||
      allowFailedRequeue ||
      (!heldForReview && changed && !active.has(old.status))
    )
      next = 'queued';
    if (!changed && next === old.status && (!seed.base_commit || old.ci_fix_attempts > 0 || old.status === 'ci_watching')) return old;
    const version = old.version + Number(changed || next !== old.status);
    store.db
      .prepare(
        `UPDATE tasks SET source=?,title=?,body=?,priority=?,is_long_running=?,target_node=?,engine=?,model_group=?,
      target_repo=?,base_branch=?,base_commit=?,version=?,status=?,issue_updated_at=COALESCE(?,issue_updated_at),updated_at=?,
      result_summary=?,next_run_at=0 WHERE id=?`
      )
      .run(
        source,
        title,
        body,
        meta.priority,
        meta.isLongRunning,
        meta.targetNode,
        meta.engine,
        meta.modelGroup,
        repoName,
        branch || null,
        seed.base_commit || (!changed ? old.base_commit : null),
        version,
        next,
        issue.updated_at || null,
        Date.now(),
        next === 'waiting_clarification' ? '任务或门禁状态发生变化，原版本待核对' : null,
        taskId
      );
    if ((next === 'cancelled' || next === 'waiting_clarification' || (next === 'queued' && active.has(old.status))) && version !== old.version) {
      const running=store.db.prepare("SELECT * FROM passports WHERE task_id=? AND status IN ('issued','active')").all(taskId);
      for (const passport of running) abortWork(passport);
      store.db
        .prepare("UPDATE passports SET status='revoked' WHERE task_id=? AND status IN ('issued','active')")
        .run(taskId);
    }
    if (next === 'queued') schedule();
    return store.getTask(taskId);
  }

  async function audit(issue, repo, { resumeResearch = false, forceReaudit = false, fromRepair = false } = {}) {
    const id = 'gate_' + repo.replace('/', '_') + '_' + issue.number;
    const dev = 'gh_' + repo.replace('/', '_') + '_' + issue.number;
    const hash = digest(issue.body);
    const prior = store.db.prepare('SELECT * FROM gate_revisions WHERE task_id=?').get(id);
    if (!fromRepair && prior?.stage === 'repairing' && prior?.body_hash !== hash) {
      store.db.prepare('UPDATE gate_revisions SET body_hash=?,issue_json=? WHERE task_id=?').run(hash, JSON.stringify(issue), id);
      return store.db.prepare('SELECT * FROM gate_revisions WHERE task_id=?').get(id);
    }
    const preserveRepairChain = Boolean(fromRepair || prior?.stage === 'repairing');
    if (prior?.body_hash !== hash) {
      cancelPendingTask(prior?.research_task_id);
      if (!preserveRepairChain) cancelPendingTask(prior?.repair_task_id);
    }
    if (!resumeResearch && !forceReaudit && prior?.body_hash === hash && !['pending', 'upstream_unavailable'].includes(prior.stage)) {
      const status = { passed: 'done', l1_failed: 'gate_failed', l2_rejected: 'waiting_clarification' }[
        prior.stage
      ];
      if (status === 'done')
        updateIssue(
          { ...issue, labels: ['ready-for-dev', ...labelNames(issue).filter((l) => !waiting.has(l))] },
          repo,
          'gate_passed',
          prior
        );
      else if (status) hold(dev, status);
      return prior;
    }
    store.db
      .prepare(
        `INSERT INTO gate_revisions(task_id,body_hash,issue_json,repo,stage,next_attempt) VALUES(?,?,?,?,'pending',?)
      ON CONFLICT(task_id) DO UPDATE SET body_hash=excluded.body_hash,issue_json=excluded.issue_json,repo=excluded.repo,
      stage='pending',next_attempt=excluded.next_attempt,target_repo=NULL,base_branch=NULL,base_commit=NULL,
      auto_research_attempts=CASE WHEN gate_revisions.body_hash=excluded.body_hash THEN gate_revisions.auto_research_attempts ELSE 0 END,
      research_context=CASE WHEN gate_revisions.body_hash=excluded.body_hash THEN gate_revisions.research_context ELSE '' END,
      research_task_id=CASE WHEN gate_revisions.body_hash=excluded.body_hash THEN gate_revisions.research_task_id ELSE NULL END,
      auto_repair_attempts=CASE WHEN gate_revisions.body_hash=excluded.body_hash OR gate_revisions.stage='repairing' OR ?=1 THEN gate_revisions.auto_repair_attempts ELSE 0 END,
      repair_task_id=CASE WHEN gate_revisions.body_hash=excluded.body_hash OR gate_revisions.stage='repairing' THEN gate_revisions.repair_task_id ELSE NULL END`
      )
      .run(id, hash, JSON.stringify(issue), repo, Date.now() + gatePollMs, preserveRepairChain ? 1 : 0);
    const inFlight = checks.get(id);
    if (inFlight?.hash === hash) return inFlight.promise;
    hold(dev, 'gate_pending');
    const current = store.getTask(id);
    if (!current)
      store.createTask({
        id,
        source: 'github_issue',
        external_ref: issue.html_url,
        title: '[门禁] ' + issue.title,
        body: issue.body || '',
        target_node: 'cloud',
        status: 'running'
      });
    else
      store.db
        .prepare('UPDATE tasks SET body=?,title=?,status=?,updated_at=? WHERE id=?')
        .run(issue.body || '', '[门禁] ' + issue.title, 'running', Date.now(), id);
    const promise = (async () => {
      emitTelemetry({
        task_id: id,
        layer: 'ingress',
        module: 'github-webhook',
        event: 'gate_started',
        status: 'running',
        payload: { repo, issue: issue.number }
      });
      let result;
      try {
        const revision = store.db.prepare('SELECT * FROM gate_revisions WHERE task_id=?').get(id);
        result = await gateRunner.processIssue({ ...issue, gate_task_id: id, auto_research: true,
          research_attempts: revision.auto_research_attempts,
          auto_research_attempts: revision.auto_research_attempts, research_context: revision.research_context });
        if (result.l2Result?.verdict === 'research' && revision.auto_research_attempts >= 3) {
          result = { ...result, stage: 'l2_rejected', target_label: 'gate:needs-clarification',
            l2Result: { ...result.l2Result, verdict: 'ask_human' } };
        }
        if (result.l2Result?.verdict === 'research' && !result.target_repo) throw new Error('research_target_repo_missing');
      } catch (error) {
        result = { stage: 'upstream_unavailable', reason: error.message, retryable: true };
      }
      if (
        stopped() ||
        checks.get(id)?.hash !== hash ||
        digest(store.getTask(id)?.body) !== hash ||
        store.db.prepare('SELECT body_hash FROM gate_revisions WHERE task_id=?').get(id)?.body_hash !== hash
      )
        return result;
      const revision = store.db.prepare('SELECT * FROM gate_revisions WHERE task_id=?').get(id);
      if (result.l2Result?.verdict === 'research') {
        const attempt = revision.auto_research_attempts + 1;
        const researchId = 'research_' + id + '_' + hash.slice(0, 12) + '_' + attempt;
        const task = store.getTask(researchId) || store.createTask({
          id: researchId, source: 'gate_research', target_node: 'auto', workspace_mode: 'repository',
          task_scope: { mode: 'read_only' }, target_repo: result.target_repo,
          base_branch: result.base_branch, base_commit: result.base_commit,
          title: '[只读调研] ' + issue.title,
          body: 'Read repository code to resolve these L2 audit questions. Return file paths, line references, commit SHA and factual findings. Do not edit files, run tests, install dependencies, create a PR or make product decisions.\n'
            + result.l2Result.research_brief
        });
        store.db.prepare(`UPDATE gate_revisions SET stage='researching',auto_research_attempts=?,research_task_id=?,l2_json=?,
          target_repo=?,base_branch=?,base_commit=? WHERE task_id=? AND body_hash=?`)
          .run(attempt, task.id, JSON.stringify(result.l2Result), result.target_repo, result.base_branch || null, result.base_commit || null, id, hash);
        store.updateTaskStatus(id, 'researching', '自动只读调研 ' + attempt + '/3');
        hold(dev, 'gate_pending');
        schedule();
        return { ...result, stage: 'researching', research_task_id: task.id };
      }
      const status =
        {
          passed: 'done',
          l1_failed: 'gate_failed',
          l2_rejected: 'waiting_clarification',
          upstream_unavailable: 'retry_pending'
        }[result.stage] || 'retry_pending';
      const hasProductQuestions = Array.isArray(result.l2Result?.product_questions) && result.l2Result.product_questions.length > 0;
      const hasConstitutionViolations = Array.isArray(result.l2Result?.constitution_violations) && result.l2Result.constitution_violations.length > 0;
      const needsHumanDecision = hasProductQuestions || hasConstitutionViolations || ['ask_human', 'research'].includes(result.l2Result?.verdict);
      if ((status === 'gate_failed' || status === 'waiting_clarification') && !needsHumanDecision && maxRepairAttempts > 0 && (revision.auto_repair_attempts || 0) < maxRepairAttempts) {
        const repairAttempt = (revision.auto_repair_attempts || 0) + 1;
        const repairId = 'repair_' + id + '_' + hash.slice(0, 12) + '_' + repairAttempt;
        const repoInfo = getTaskRepository({ title: issue.title, body: issue.body, external_ref: issue.html_url });
        const repairTargetRepo = result.target_repo || repoInfo.repo || repo;
        const repairTask = store.getTask(repairId) || store.createTask({
          id: repairId,
          source: 'gate_repair',
          target_node: 'auto',
          workspace_mode: 'repository',
          target_repo: repairTargetRepo,
          base_branch: result.base_branch || repoInfo.base_branch || null,
          base_commit: result.base_commit || null,
          title: '[门禁自修] ' + issue.title,
          body: buildGateRepairBody({ repo, issue, result, revision })
        });
        store.db.prepare(
          "UPDATE gate_revisions SET stage='repairing',auto_repair_attempts=?,repair_task_id=?,target_repo=?,base_branch=?,base_commit=?,next_attempt=? WHERE task_id=? AND body_hash=?"
        ).run(repairAttempt, repairTask.id, repairTargetRepo, result.base_branch || null, result.base_commit || null, Date.now() + gatePollMs, id, hash);
        store.updateTaskStatus(id, 'repairing', '自动补全门禁内容 ' + repairAttempt + '/' + maxRepairAttempts);
        hold(dev, 'gate_pending');
        schedule();
        return { ...result, stage: 'repairing', repair_task_id: repairTask.id };
      }
      store.db
        .prepare(
          'UPDATE gate_revisions SET stage=?,target_repo=?,base_branch=?,base_commit=?,next_attempt=? WHERE task_id=? AND body_hash=?'
        )
        .run(
          result.stage || 'upstream_unavailable',
          result.target_repo || null,
          result.base_branch || null,
          result.base_commit || null,
          Date.now() + gatePollMs,
          id,
          hash
        );
      store.updateTaskStatus(id, status, result.target_label || result.reason || '审核结果待确认');
      if (status === 'done') {
        const approved = {
          ...issue,
          labels: [...labelNames(issue).filter((l) => !waiting.has(l)), 'ready-for-dev']
        };
        updateIssue(approved, repo, 'gate_passed', result);
      } else hold(dev, status);
      if (status === 'waiting_clarification') notifyTask(store.getTask(id));
      emitTelemetry({
        task_id: id,
        layer: 'delivery',
        module: 'github-pr',
        event: result.stage || 'gate_retry',
        status: status === 'done' ? 'idle' : 'error',
        payload: { stage: result.stage, label: result.target_label, email_sent: Boolean(result.email_sent) }
      });
      if (result.email_sent) {
        emitTelemetry({
          task_id: id,
          layer: 'delivery',
          module: 'mailbox-inbox',
          event: 'email_sent',
          status: status === 'done' ? 'idle' : 'error',
          payload: { stage: result.stage, label: result.target_label, email_sent: true }
        });
      }
      return result;
    })();
    checks.set(id, { hash, promise });
    return promise.finally(() => {
      if (checks.get(id)?.promise === promise) checks.delete(id);
    });
  }

  function handle(event, payload, deliveryId) {
    if (['pull_request', 'check_run', 'check_suite', 'status'].includes(event)) { onPrEvent(event, payload); return; }
    const issue = payload.issue;
    if (!issue || !Number.isInteger(issue.number) || !payload.repository?.full_name) return;
    const repo = payload.repository.full_name;
    if (issue.pull_request) return;
    // Optional allowlists are checked after HMAC verification and before any
    // task row is created or mutated.
    const rejection = ingressRejection(repo, issue, payload);
    if (rejection) {
      emitTelemetry({
        task_id: 'gh_' + repo.replace('/', '_') + '_' + issue.number,
        layer: 'ingress', module: 'github-webhook', event: 'webhook_rejected', status: 'error',
        payload: { repo, issue: issue.number, reason: rejection, author: issue.user?.login || null }
      });
      return;
    }
    const action = payload.action;
    if (event === 'issue_comment') {
      if (
        action !== 'created' ||
        !payload.comment?.body ||
        payload.comment.user?.type === 'Bot' ||
        /<!-- nera-(?:gate|result):/.test(payload.comment.body) ||
        /^\s*\[Nera(?:-[A-Za-z0-9-]+)?\]/.test(payload.comment.body)
      )
        return;
    } else if (
      event !== 'issues' ||
      !['opened', 'edited', 'labeled', 'unlabeled', 'reopened', 'closed'].includes(action)
    )
      return;
    if (event === 'issues' && action === 'labeled' && String(payload.label?.name || '').startsWith('状态：')) return;
    const id = 'gh_' + repo.replace('/', '_') + '_' + issue.number;
    const key =
      deliveryId ||
      (event === 'issue_comment' && payload.comment.id ? repo + ':comment:' + payload.comment.id : null);
    if (key) {
      const status = store.db
        .prepare('INSERT OR IGNORE INTO github_activity(event_key,task_id,body,happened_at) VALUES(?,?,?,?)')
        .run(key, id, event === 'issue_comment' ? payload.comment.body : null, Date.now());
      if (!status.changes) return;
    } else if (event === 'issue_comment') {
      store.db
        .prepare('INSERT OR IGNORE INTO github_activity(event_key,task_id,body,happened_at) VALUES(?,?,?,?)')
        .run(id + ':comment:' + digest(payload.comment.body), id, payload.comment.body, Date.now());
    }
    const enriched = { ...issue, default_branch: payload.repository.default_branch };
    const isHumanClarificationReply = event === 'issue_comment' && action === 'created' && issue.state !== 'closed'
      && labelNames(issue).includes('gate:needs-clarification');
    if (isHumanClarificationReply) {
      enriched.labels = [
        ...(issue.labels || []).filter((l) => (typeof l === 'string' ? l : l?.name) !== 'gate:needs-clarification'),
        { name: 'gate:pending' }
      ];
      syncLabel?.(issue.html_url || ('https://github.com/' + repo + '/issues/' + issue.number), 'gate:pending')?.catch?.(() => {});
    }
    const lastGate = store.db
      .prepare('SELECT * FROM gate_revisions WHERE task_id=?')
      .get('gate_' + repo.replace('/', '_') + '_' + issue.number);
    const staleGatePending = labelNames(enriched).includes('ready-for-dev')
      && lastGate?.stage === 'passed'
      && lastGate?.body_hash === digest(issue.body);
    if (!staleGatePending && labelNames(enriched).includes('gate:pending') && issue.state !== 'closed' && action !== 'closed') {
      if (effectiveGateMode === 'off') {
        updateIssue({ ...enriched, labels: (enriched.labels || []).filter(l => (typeof l === 'string' ? l : l?.name) !== 'gate:pending') }, repo, 'gate_passed');
        return;
      }
      if (effectiveGateMode === 'triage') {
        const triageId = 'triage_' + repo.replace('/', '_') + '_' + issue.number;
        const ref = issue.html_url || 'https://github.com/' + repo + '/issues/' + issue.number;
        const repoInfo = getTaskRepository({ title: issue.title, body: issue.body, external_ref: ref });
        const existingTriage = store.getTask(triageId);
        if (!existingTriage) {
          store.createTask({
            id: triageId,
            source: 'github_issue',
            external_ref: ref,
            target_node: 'cloud',
            target_repo: repoInfo.repo || repo,
            base_branch: repoInfo.base_branch || issue.default_branch || null,
            requires_acceptance: 0,
            title: '[Triage] ' + (issue.title || 'Issue #' + issue.number),
            body: `GitHub Issue ${repo}#${issue.number} (${ref})\n\n请评估该 Issue 需求复杂度：可直接用 graph_mutate 派生 exec 子任务（或跨节点 DAG），若涉及重大架构/OpenSpec 规范可先派生 node_kind='spec_audit' 门禁节点。\n\n${issue.body || ''}`,
            status: 'queued'
          });
          emitTelemetry({ task_id: triageId, layer: 'ingress', module: 'github-webhook', event: 'triage_routed', status: 'running', payload: { repo, issue: issue.number } });
          schedule();
        }
        return;
      }
      updateIssue(enriched, repo, action);
      audit(enriched, repo, { forceReaudit: isHumanClarificationReply }).catch((error) => console.error('[nera-gate]', error.message));
      return;
    }
    if (lastGate && (issue.state === 'closed' || action === 'closed')) {
      cancelPendingTask(lastGate.research_task_id);
      cancelPendingTask(lastGate.repair_task_id);
      store.db
        .prepare("UPDATE gate_revisions SET stage='cancelled',body_hash='' WHERE task_id=?")
        .run(lastGate.task_id);
      store.updateTaskStatus(lastGate.task_id, 'cancelled', 'Issue 已关闭');
    } else if (lastGate && labelNames(issue).includes('ready-for-dev')) {
      if (lastGate.stage !== 'passed' || lastGate.body_hash !== digest(issue.body)) {
        hold(id, 'gate_pending');
        if (lastGate.body_hash !== digest(issue.body))
          audit(enriched, repo).catch((error) => console.error('[nera-gate]', error.message));
        return;
      }
      updateIssue(enriched, repo, 'gate_passed', lastGate);
      return;
    }
    const t = updateIssue(enriched, repo, action);
    if (t?.status === 'queued' && action === 'opened')
      syncLabel(t.external_ref, '状态：排队中').catch(() => {});
  }

  function tick() {
    if (stopped() || scan || Date.now() < nextScan) return;
    const retry = store.db
      .prepare(
        "SELECT * FROM gate_revisions WHERE stage IN ('pending','upstream_unavailable') AND next_attempt<=?"
      )
      .all(Date.now());
    for (const row of retry)
      audit(JSON.parse(row.issue_json), row.repo).catch((error) =>
        console.error('[nera-gate] retry:', error.message)
      );
    for (const row of store.db.prepare("SELECT r.*,t.status AS research_status,t.result_summary FROM gate_revisions r JOIN tasks t ON t.id=r.research_task_id WHERE r.stage='researching' AND t.status IN ('done','failed','cancelled','waiting_clarification')").all()) {
      void researchSettled(store.getTask(row.research_task_id), { outcome: row.research_status, summary: row.result_summary }).catch(() => {});
    }
    for (const row of store.db.prepare("SELECT r.*,t.status AS repair_status,t.result_summary FROM gate_revisions r JOIN tasks t ON t.id=r.repair_task_id WHERE r.stage='repairing' AND t.status IN ('done','failed','cancelled','waiting_clarification')").all()) {
      void repairSettled(store.getTask(row.repair_task_id), { outcome: row.repair_status, summary: row.result_summary }).catch(() => {});
    }
    nextScan = Date.now() + gatePollMs;
    if (!gateRunner.pollPendingIssues) return;
    scan = gateRunner
      .pollPendingIssues(async (issue, repo) => {
        if (stopped()) return;
        updateIssue(issue, repo || configuredRepo, 'labeled');
        return audit(issue, repo || configuredRepo);
      })
      .catch((error) => console.error('[nera-gate] poll:', error.message))
      .finally(() => {
        scan = null;
      });
  }
  async function researchSettled(task, result) {
    if (stopped()) return;
    const row = store.db.prepare("SELECT * FROM gate_revisions WHERE research_task_id=? AND stage='researching'").get(task.id);
    if (!row) return;
    const findings = (row.research_context + '\n\nRound ' + row.auto_research_attempts + ' (' + task.id + ', outcome: '
      + result.outcome + ')\n' + String(result.summary || '')).slice(-24000);
    store.db.prepare("UPDATE gate_revisions SET stage='pending',research_context=?,research_task_id=NULL,next_attempt=0 WHERE task_id=? AND stage='researching'").run(findings, row.task_id);
    // A finishing worker can race the previous audit's final microtask.
    await checks.get(row.task_id)?.promise;
    if (stopped()) return;
    return audit(JSON.parse(row.issue_json), row.repo, { resumeResearch: true });
  }
  async function repairSettled(task, result) {
    if (stopped()) return;
    const row = store.db.prepare("SELECT * FROM gate_revisions WHERE repair_task_id=? AND stage='repairing'").get(task.id);
    if (!row) return;
    const storedIssue = JSON.parse(row.issue_json);
    let latestIssue = storedIssue;
    if (typeof fetchIssue === 'function' && storedIssue?.number) {
      try {
        const fetched = await fetchIssue(row.repo, storedIssue.number);
        if (fetched && typeof fetched === 'object') latestIssue = fetched;
      } catch {
        return;
      }
    }
    const updated = store.db.prepare("UPDATE gate_revisions SET stage='pending',repair_task_id=NULL,next_attempt=0 WHERE task_id=? AND repair_task_id=? AND stage='repairing'").run(row.task_id, task.id);
    if (!updated.changes) return;
    await checks.get(row.task_id)?.promise;
    if (stopped()) return;
    return audit(latestIssue, row.repo, { resumeResearch: true, fromRepair: true });
  }
  return { handle, tick, audit, researchSettled, repairSettled };
}
