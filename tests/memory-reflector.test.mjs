import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NeraStore } from '../cloud/db.mjs';
import { searchMemoriesFts, syncMemoryFts, upsertRepoMemory } from '../cloud/repo-memory.mjs';
import { runSettlementReflector } from '../cloud/reflector.mjs';

test('FTS5 syncs repo and markdown memories and returns top-8 repo-prioritized hits', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-fts5-'));
  const store = new NeraStore(':memory:');
  try {
    const memDir = path.join(tmp, 'memory');
    fs.mkdirSync(path.join(memDir, 'projects'), { recursive: true });
    fs.writeFileSync(path.join(memDir, 'index.md'), '- 2026-12-01 · feedback · Always verify remote branch before delete — [2026-12-01.md](2026-12-01.md#m1)\n');
    fs.writeFileSync(path.join(memDir, 'projects', 'madebynight__agent-memory.md'), '### Build Command\nRun npm test with node v24\n');

    upsertRepoMemory(store, {
      repo: 'MadebyNight/agent-memory',
      category: 'build_test',
      fact_key: 'node_test_cmd',
      content: 'Use npm test on node v24 for full verification',
      evidence_task_id: 't1'
    });
    upsertRepoMemory(store, {
      repo: 'OtherOrg/other-repo',
      category: 'build_test',
      fact_key: 'other_cmd',
      content: 'Use npm test in docker',
      evidence_task_id: 't2'
    });

    const synced = syncMemoryFts(store, { memoryDir: memDir });
    assert.equal(synced.repo_memories, 2);
    assert.ok(synced.markdown_memories >= 2);

    const res = searchMemoriesFts(store, { query: 'npm test node', repo: 'MadebyNight/agent-memory', limit: 8 });
    assert.ok(res.memories.length >= 2);
    assert.equal(res.memories[0].repo, 'madebynight/agent-memory');
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Reflector rejects unverified tasks, verifies judgments append-only, and promotes skill draft after 3 tasks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-reflector-'));
  const store = new NeraStore(':memory:');
  try {
    const memDir = path.join(tmp, 'memory');
    const skillsRoot = path.join(tmp, '.agents', 'skills');
    fs.mkdirSync(memDir, { recursive: true });
    const judgmentsPath = path.join(memDir, 'judgments.md');
    const origJudgment = '### J1: FTS5 improves recall\n- 判断：FTS5 比全量拼接更准。\n';
    fs.writeFileSync(judgmentsPath, origJudgment, 'utf8');

    // 1. No concrete evidence -> rejected
    const noEvTask = store.createTask({ source: 'github_issue', target_repo: 'MadebyNight/agent-memory', title: 'No ev', body: 'b', status: 'failed' });
    const skipped = await runSettlementReflector({
      store, task: noEvTask, row: { outcome: 'failed', summary: 'something went wrong' },
      memoryDir: memDir, skillsRoot, magpieUrl: 'http://magpie.test'
    });
    assert.equal(skipped.reflected, false);
    assert.equal(skipped.reason, 'no_concrete_evidence');

    // 2. Run 3 distinct tasks with concrete evidence -> atomic memory + append-only judgment + skill draft
    const fetchImpl = async () => Response.json({
      choices: [{
        message: {
          content: JSON.stringify({
            atomic_memories: [{ category: 'build_test', fact_key: 'fts5_verified', content: 'npm test passed 670/670 with FTS5 enabled' }],
            judgment_verifications: [{ judgment_title: 'J1: FTS5 improves recall', verdict: 'confirmed', evidence_summary: 'npm test 670/670 passed' }],
            skill_pattern: {
              pattern_key: 'verify_fts5_build',
              title: 'Verify FTS5 Build',
              trigger_hint: 'After editing db.mjs or repo-memory.mjs',
              steps: ['Run syncMemoryFts', 'Run npm test'],
              verify_command: 'npm test'
            }
          })
        }
      }]
    });

    for (let i = 1; i <= 3; i += 1) {
      const t = store.createTask({ source: 'github_issue', target_repo: 'MadebyNight/agent-memory', title: `Task ${i}`, body: 'b', status: 'done' });
      const pp = store.createPassport({ task_id: t.id, node_id: 'n1', engine: 'claude-p', model_group: 'group/coding-fast', status: 'completed' });
      store.db.prepare('UPDATE passports SET used_tokens=60000 WHERE id=?').run(pp.id);
      const res = await runSettlementReflector({
        store, task: t, passport: store.getPassport(pp.id),
        row: { outcome: 'done', summary: 'npm test passed 670/670', evidence_json: JSON.stringify({ tests: [{ command: 'npm test', status: 'passed' }] }) },
        memoryDir: memDir, skillsRoot, magpieUrl: 'http://magpie.test', fetchImpl
      });
      assert.equal(res.reflected, true, res.reason);
      if (i < 3) assert.equal(res.skill_candidate.draft_path, null);
      else assert.ok(res.skill_candidate.draft_path && fs.existsSync(res.skill_candidate.draft_path));
    }

    // Verify original judgment text preserved and verification appended
    const updatedJudgments = fs.readFileSync(judgmentsPath, 'utf8');
    assert.ok(updatedJudgments.startsWith(origJudgment));
    assert.match(updatedJudgments, /核销.*confirmed/);

    // Verify skill draft is in _drafts/ and NOT in formal .agents/skills/<slug>
    assert.equal(fs.existsSync(path.join(skillsRoot, '_drafts', 'verify-fts5-build', 'SKILL.md')), true);
    assert.equal(fs.existsSync(path.join(skillsRoot, 'verify-fts5-build', 'SKILL.md')), false);
    const msgs = store.listInboxMessages({ unreadOnly: true });
    assert.ok(msgs.some(m => m.sender === 'nera-reflector' && m.subject.includes('Skill 草稿待审阅')));
  } finally {
    store.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
