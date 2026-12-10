import fs from 'node:fs';
import path from 'node:path';
import { runBrainLoop } from './brain-loop.mjs';
import { createBrainToolBroker } from './brain-tool-broker.mjs';
import { REPO_MEMORY_CATEGORIES, upsertRepoMemory } from './repo-memory.mjs';
import { repositoryName } from './task-context.mjs';

export function shouldReflectOnTask(task, passport, row) {
  if (!task || ['nera_decision', 'reflector'].includes(task.source)) return false;
  const usedTokens = Number(passport?.used_tokens || 0);
  if (usedTokens > 50000) return true;
  if ((task.ci_fix_attempts || 0) > 0) return true;
  if ((task.pivot_count || 0) > 0) return true;
  if ((task.recovery_attempts || 0) > 0) return true;
  if (task.status === 'failed' || row?.outcome === 'failed') return true;
  if (/rework|返工|rejected/i.test(String(row?.summary || ''))) return true;
  return false;
}

function hasConcreteEvidence(store, task, row) {
  if (row?.evidence_json) {
    try {
      const ev = typeof row.evidence_json === 'string' ? JSON.parse(row.evidence_json) : row.evidence_json;
      if (ev && ((Array.isArray(ev.tests) && ev.tests.length > 0) || ev.commit_sha || ev.diff_stat)) return true;
    } catch {}
  }
  const artifacts = store.getTaskArtifacts?.(task.id);
  if (artifacts && (artifacts.diff_stat || artifacts.test_summary || artifacts.commit_sha)) return true;
  const summary = String(row?.summary || '');
  return /(?:npm test|go test|pytest|node --test|tests?\s+\d+|pass\s+\d+|exit\s*code|commit\s+[0-9a-f]{7}|Error:|FAIL)/i.test(summary);
}

function readUnverifiedJudgments(judgmentsPath) {
  try {
    const raw = fs.readFileSync(judgmentsPath, 'utf8');
    const blocks = raw.split(/^###\s+/m).slice(1);
    return blocks
      .filter(b => !/核销|\[已核销\]|✅/.test(b))
      .map(b => b.split(/\r?\n/)[0].trim())
      .filter(Boolean)
      .slice(0, 12);
  } catch {
    return [];
  }
}

function appendProjectMemoryMarkdown(memoryDir, repo, item, taskId) {
  if (!memoryDir || !repo) return null;
  const slug = repo.replace('/', '__');
  const filePath = path.join(memoryDir, 'projects', `${slug}.md`);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const date = new Date().toISOString().slice(0, 10);
  const line = `- [${date}] (${item.category}) **${item.fact_key}**: ${item.content} _(evidence: \`${taskId}\`)_\n`;
  if (!fs.existsSync(filePath)) {
    fs.writeFileSync(filePath, `# ${repo}\n\n## Reflector 沉淀记忆\n\n${line}`, 'utf8');
  } else {
    fs.appendFileSync(filePath, line, 'utf8');
  }
  return filePath;
}

function appendJudgmentVerification(judgmentsPath, item, taskId) {
  if (!judgmentsPath || !fs.existsSync(judgmentsPath)) return false;
  const title = String(item?.judgment_title || '').trim();
  const verdict = ['confirmed', 'refuted'].includes(item?.verdict) ? item.verdict : '';
  const summary = String(item?.evidence_summary || '').trim();
  if (!title || !verdict || !summary) return false;
  const existing = fs.readFileSync(judgmentsPath, 'utf8');
  if (!existing.includes(title)) return false;
  const date = new Date().toISOString().slice(0, 10);
  const marker = `<!-- verified:${title}:${taskId} -->`;
  if (existing.includes(marker)) return false;
  // Append-only verification record; never overwrite original judgment text.
  const entry = `\n- **核销（${date} · \`${taskId}\`）** [${title}]：\`${verdict}\` — ${summary} ${marker}\n`;
  fs.appendFileSync(judgmentsPath, entry, 'utf8');
  return true;
}

function slugifyPattern(key) {
  return String(key || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'skill-draft';
}

function recordSkillCandidate(store, { pattern, taskId, repo, skillsRoot }) {
  if (!pattern || typeof pattern !== 'object') return null;
  const key = String(pattern.pattern_key || '').trim().slice(0, 80);
  const title = String(pattern.title || '').trim().slice(0, 120);
  const triggerHint = String(pattern.trigger_hint || '').trim().slice(0, 300);
  const steps = Array.isArray(pattern.steps) ? pattern.steps.map(s => String(s || '').trim()).filter(Boolean).slice(0, 8) : [];
  const verifyCmd = String(pattern.verify_command || '').trim().slice(0, 200);
  if (!key || !title || !steps.length || !verifyCmd) return null;

  const existing = store.db.prepare('SELECT * FROM skill_candidates WHERE pattern_key=?').get(key);
  let taskIds = [];
  let repos = [];
  let sampleSteps = steps;
  if (existing) {
    try { taskIds = JSON.parse(existing.task_ids_json || '[]'); } catch {}
    try { repos = JSON.parse(existing.distinct_repos_json || '[]'); } catch {}
    try {
      const prevSteps = JSON.parse(existing.sample_steps_json || '[]');
      if (prevSteps.length && steps.length < prevSteps.length) sampleSteps = prevSteps;
    } catch {}
  }
  if (!taskIds.includes(taskId)) taskIds.push(taskId);
  if (repo && !repos.includes(repo)) repos.push(repo);

  let draftPath = existing?.draft_path || null;
  const now = Date.now();
  if (taskIds.length >= 3 && !draftPath && skillsRoot) {
    const slug = slugifyPattern(key);
    const draftDir = path.join(skillsRoot, '_drafts', slug);
    fs.mkdirSync(draftDir, { recursive: true });
    draftPath = path.join(draftDir, 'SKILL.md');
    const md = [
      '---',
      `name: ${slug}`,
      `description: ${triggerHint || title}`,
      'status: draft',
      '---',
      '',
      `# ${title}`,
      '',
      `> 来源模式 \`${key}\` 已在 ${taskIds.length} 个独立任务中验证（\`${taskIds.join('`, `')}\`）。需人工审阅后才可移入正式技能目录。`,
      '',
      '## 适用场景',
      triggerHint || title,
      '',
      '## 标准步骤',
      ...sampleSteps.map((s, idx) => `${idx + 1}. ${s}`),
      '',
      '## 验证命令与测试用例草案',
      '```bash',
      verifyCmd,
      '```',
      ''
    ].join('\n');
    fs.writeFileSync(draftPath, md, 'utf8');
    if (typeof store.createMailboxMessage === 'function') {
      store.createMailboxMessage({
        thread_id: `reflector:${key}`,
        task_id: taskId,
        direction: 'outbound',
        sender: 'nera-reflector',
        channel: 'web',
        subject: `[Skill 草稿待审阅] ${title}`,
        content: `模式 \`${key}\` 已在 ${taskIds.length} 个任务（${taskIds.join(', ')}）中验证通过，已生成草稿 \`${draftPath}\`，请审阅后决定是否转正。`
      });
    }
  }

  store.db.prepare(`
    INSERT INTO skill_candidates (pattern_key, title, trigger_hint, task_ids_json, sample_steps_json, distinct_repos_json, draft_path, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(pattern_key) DO UPDATE SET
      title = excluded.title,
      trigger_hint = excluded.trigger_hint,
      task_ids_json = excluded.task_ids_json,
      sample_steps_json = excluded.sample_steps_json,
      distinct_repos_json = excluded.distinct_repos_json,
      draft_path = COALESCE(skill_candidates.draft_path, excluded.draft_path),
      updated_at = excluded.updated_at
  `).run(key, title, triggerHint, JSON.stringify(taskIds), JSON.stringify(sampleSteps), JSON.stringify(repos), draftPath, now);

  return { pattern_key: key, task_count: taskIds.length, draft_path: draftPath };
}

export async function runSettlementReflector({
  store,
  task,
  passport = null,
  row = null,
  memoryDir = null,
  skillsRoot = null,
  fetchImpl = globalThis.fetch,
  magpieUrl = process.env.MAGPIE_URL || '',
  magpieKey = process.env.MAGPIE_CLIENT_KEY || '',
  emitTelemetry = null
} = {}) {
  if (!store?.db || !task) return { reflected: false, reason: 'missing_context' };
  if (!shouldReflectOnTask(task, passport, row)) return { reflected: false, reason: 'not_eligible' };
  if (!hasConcreteEvidence(store, task, row)) return { reflected: false, reason: 'no_concrete_evidence' };
  if (!magpieUrl) return { reflected: false, reason: 'magpie_unavailable' };

  const repo = (repositoryName(task.target_repo || passport?.repo_url || task.external_ref) || '').toLowerCase();
  const judgmentsPath = memoryDir ? path.join(memoryDir, 'judgments.md') : null;
  const openJudgments = judgmentsPath ? readUnverifiedJudgments(judgmentsPath) : [];
  const broker = createBrainToolBroker({ store, task, passport, purpose: 'reflector', emitTelemetry });

  const refTask = store.createTask({
    source: 'reflector',
    target_node: 'cloud',
    status: 'running',
    title: `Reflector: ${task.id}`,
    body: task.title || task.id
  });
  const refPp = store.createPassport({
    task_id: refTask.id,
    node_id: 'cloud',
    engine: 'cloud-light',
    model_group: 'group/nera-brain',
    status: 'active',
    max_tokens: 0
  });

  let rawResponse = '';
  let ok = false;
  try {
    const out = await runBrainLoop({
      fetchImpl,
      magpieUrl,
      magpieKey,
      model: 'group/nera-brain',
      maxSteps: 3,
      tools: broker.tools,
      broker,
      taskId: refTask.id,
      passportId: refPp.id,
      purpose: 'reflector',
      messages: [
        {
          role: 'system',
          content: '你是 Nera 的结算复盘器（Reflector）。你可以使用只读工具核对任务产物、历史遥测与已有记忆。只允许基于真实命令输出、测试结果或 Diff 证据提取内容，严禁编造或写空泛摘要。返回严格 JSON：{"atomic_memories":[{"category":"build_test|env_quirk|arch_rule|failure_pit","fact_key":"short_key","content":"<=200字事实"}],"judgment_verifications":[{"judgment_title":"原判断标题","verdict":"confirmed|refuted","evidence_summary":"简短实证"}],"skill_pattern":{"pattern_key":"snake_key","title":"技能标题","trigger_hint":"触发条件","steps":["步骤1"],"verify_command":"验证命令"}|null}。'
        },
        {
          role: 'user',
          content: JSON.stringify({
            task_id: task.id,
            repo: repo || null,
            status: task.status,
            outcome: row?.outcome || null,
            summary: String(row?.summary || task.result_summary || '').slice(0, 2500),
            open_judgments: openJudgments
          })
        }
      ]
    });
    rawResponse = out.content || out.text || '';
    ok = true;
  } catch (error) {
    return { reflected: false, reason: error?.message || 'reflector_failed' };
  } finally {
    store.completePassportIfActive(refPp.id, ok ? 'completed' : 'expired');
    store.updateTaskStatus(refTask.id, ok ? 'done' : 'failed');
  }

  let parsed = null;
  try {
    const m = rawResponse.match(/\{[\s\S]*\}/);
    if (m) parsed = JSON.parse(m[0]);
  } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object') return { reflected: false, reason: 'invalid_json' };

  const savedMemories = [];
  if (repo && Array.isArray(parsed.atomic_memories)) {
    for (const item of parsed.atomic_memories.slice(0, 3)) {
      if (!item || !REPO_MEMORY_CATEGORIES.has(item.category)) continue;
      const saved = upsertRepoMemory(store, {
        repo,
        category: item.category,
        fact_key: item.fact_key,
        content: item.content,
        evidence_task_id: task.id
      });
      if (saved) {
        savedMemories.push(saved);
        appendProjectMemoryMarkdown(memoryDir, repo, saved, task.id);
      }
    }
  }

  let verifiedJudgments = 0;
  if (judgmentsPath && Array.isArray(parsed.judgment_verifications)) {
    for (const item of parsed.judgment_verifications.slice(0, 3)) {
      if (appendJudgmentVerification(judgmentsPath, item, task.id)) verifiedJudgments += 1;
    }
  }

  let skillCandidate = null;
  if (parsed.skill_pattern && (row?.outcome === 'done' || task.status === 'done')) {
    skillCandidate = recordSkillCandidate(store, {
      pattern: parsed.skill_pattern,
      taskId: task.id,
      repo,
      skillsRoot
    });
  }

  const stats = {
    reflected: true,
    memories_saved: savedMemories.length,
    judgments_verified: verifiedJudgments,
    skill_candidate: skillCandidate
  };
  try {
    const ev = {
      task_id: task.id,
      passport_id: passport?.id || null,
      layer: 'core',
      module: 'reflector',
      event: 'reflection_completed',
      status: 'idle',
      payload: stats
    };
    if (typeof emitTelemetry === 'function') emitTelemetry(ev);
    else store.insertTelemetryEvent(ev);
  } catch {}
  return stats;
}
