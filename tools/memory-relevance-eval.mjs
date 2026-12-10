#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { corpus, development, markdownFiles } from './memory-relevance.fixture.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const frozen = 'fa8219108bd070a3a7e2d0e8146f404cdad4517c580feca192632d5756768f42';
const sha = data => createHash('sha256').update(data).digest('hex');
export const fixtureHash = () => sha(fs.readFileSync(path.join(root, 'tools/memory-relevance.fixture.mjs')));
export function summarize(results) {
  const sum = results.reduce((s, r) => {
    for (const item of r.output) s[item.verdict]++;
    s.targets += r.relevant.length; s.recalled += r.targetRecalled;
    if (!r.relevant.length) { s.negatives++; if (!r.output.length) s.emptySuccess++; }
    s.candidateTargets += r.candidateTargets;
    return s;
  }, { TP: 0, FP: 0, unknown: 0, targets: 0, recalled: 0, negatives: 0, emptySuccess: 0, candidateTargets: 0 });
  const positives = results.filter(r => r.relevant.length);
  return { ...sum, positiveQueries: positives.length, positiveQueryHits: positives.filter(r => r.targetRecalled > 0).length, fullyRecalledQueries: positives.filter(r => r.targetRecalled === r.relevant.length).length, precisionNumerator: sum.TP, precisionDenominator: sum.TP + sum.FP, allOutputDenominator: sum.TP + sum.FP + sum.unknown,
    precision: sum.TP / (sum.TP + sum.FP || 1), supportedFraction: sum.TP / (sum.TP + sum.FP + sum.unknown || 1), targetRecall: sum.recalled / (sum.targets || 1),
    candidateRecall: sum.candidateTargets / (sum.targets || 1), emptyNegativeSuccess: `${sum.emptySuccess}/${sum.negatives}` };
}
function render(row, prompt, excerpt) {
  const tag = row.id.startsWith('doc:') ? '规则文档·' + row.title : row.date + '·' + row.type + '·' + row.title;
  const source = `（ID ${row.id}；来源 ${row.file}#${row.anchor}）`;
  return { line: `- [${tag}] ${excerpt(row.body, prompt, 180)}${source}`, fallback: `- [${row.title.slice(0, 80)}] 相关原文线索${source}` };
}
export async function evaluate({ mode = 'baseline', privateQueries = false } = {}) {
  if (fixtureHash() !== frozen) throw Error('Frozen development fixture changed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-relevance-'));
  try {
    fs.mkdirSync(path.join(dir, 'tools')); fs.mkdirSync(path.join(dir, 'memory/archive'), { recursive: true });
    const baseline = path.join(root, 'machines/DESKTOP-GKG3VV9/local/nera-memory-relevance/baseline/tools/memory-index.mjs');
    const source = mode === 'baseline' ? baseline : path.join(root, 'tools/memory-index.mjs');
    fs.writeFileSync(path.join(dir, 'tools/memory-index.mjs'), fs.readFileSync(source, 'utf8') + '\nexport { query as evaluationQuery };\n');
    let queries;
    if (privateQueries) {
      queries = JSON.parse(fs.readFileSync(path.join(root, 'machines/DESKTOP-GKG3VV9/local/nera-memory-recall/queries.json'), 'utf8')).map(r => ({ ...r, prompt: r.query, relevant: r.expect, seen: [] }));
      fs.cpSync(path.join(root, 'memory'), path.join(dir, 'memory'), { recursive: true, filter: p => fs.statSync(p).isDirectory() || p.endsWith('.md') });
      for (const f of ['AGENTS.md', 'conventions.md', 'MEMORY-GUIDE.md', 'assistant', '.agents/skills']) {
        if (fs.existsSync(path.join(root, f))) fs.cpSync(path.join(root, f), path.join(dir, f), { recursive: true });
      }
    } else {
      queries = development;
      for (const [file, text] of Object.entries(markdownFiles())) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); }
    }
    const m = await import(pathToFileURL(path.join(dir, 'tools/memory-index.mjs')).href);
    m.build();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(dir, 'memory/.index.db'), { readOnly: true });
    try {
      const all = db.prepare('SELECT * FROM entries').all().filter(r => r.type !== '判断');
      if (!privateQueries && (all.length !== corpus.length || all.some(r => !corpus.some(c => c.id === r.id)))) throw Error('Candidate corpus differs from frozen labels');
      const methods = mode === 'baseline' ? ['bm25', 'keyword', 'combined'] : ['current'];
      const rows = Object.fromEntries(methods.map(method => [method, []]));
      for (const q of queries) {
        const started = performance.now();
        const keywords = m.evaluationQuery(db, q.prompt, all.length, { excludeJudgments: true });
        const ranks = new Map(keywords.map((r, i) => [r.id, i + 1]));
        const raw = q.prompt.split(/\s+/).filter(Boolean);
        const terms = raw.filter(t => t.length >= 3).flatMap(t => /[\u4e00-\u9fff]/.test(t) && t.length > 6 ? Array.from({ length: t.length - 2 }, (_, i) => t.slice(i, i + 3)) : [t]).slice(0, 128);
        const bm = terms.length ? db.prepare('SELECT id,bm25(m,0,0,0,3,1) AS rank FROM m WHERE m MATCH ? ORDER BY rank').all(terms.map(t => '"' + t.replace(/"/g, '') + '"').join(' OR ')) : [];
        const bRanks = new Map(); for (const r of bm) if (!bRanks.has(r.id)) bRanks.set(r.id, bRanks.size + 1);
        const pool = all.filter(r => ranks.has(r.id) || bRanks.has(r.id));
        const candidateMs = performance.now() - started;
        for (const method of methods) {
          const filterStart = performance.now();
          let selected;
          if (method === 'current') selected = m.selectRelevant(pool, q.prompt, 5, { corpus: all, seen: Object.fromEntries(q.seen.map(id => [id, true])) });
          else {
            const score = r => method === 'bm25' ? (bRanks.has(r.id) ? 1 / bRanks.get(r.id) : 0) : method === 'keyword' ? m.relevance(r, q.prompt).total : (ranks.has(r.id) ? 1 / (60 + ranks.get(r.id)) : 0) + (bRanks.has(r.id) ? 1 / (60 + bRanks.get(r.id)) : 0);
            selected = pool.slice().sort((a, b) => score(b) - score(a) || a.id.localeCompare(b.id));
            // 比较算法只改变排序；三组统一使用上轮hook筛选规则和同一预算。
            const historical = /上次|之前|以前|那个|还记得|老规矩|说过/.test(q.prompt);
            selected = selected.filter(r => { const s = m.relevance(r, q.prompt); return historical || (s.total >= 3 && (s.title > 0 || s.body >= 4)); });
          }
          const actual = method === 'current' ? m.recallReadOnly(q.prompt, 5, { excludeJudgments: true, relevantOnly: true, maxMs: 2000 }) : null;
          if (actual && (actual.status !== 'ready' || JSON.stringify(actual.hits.map(r => r.id)) !== JSON.stringify(selected.slice(0, 5).map(r => r.id)))) throw Error(`Actual recall differs from evaluation: ${q.key} ${actual.status} ${JSON.stringify(actual.hits.map(r => r.id))} != ${JSON.stringify(selected.map(r => r.id))}`);
          let remaining = 2200; const output = [], seenFiles = new Set();
          for (const row of selected) {
            const group = row.id.startsWith('doc:') ? row.file : row.id;
            if (seenFiles.has(group)) continue;
            const text = render(row, q.prompt, m.excerpt); let line = text.line;
            if (line.length > remaining) line = text.fallback;
            if (line.length > remaining) continue;
            seenFiles.add(group); remaining -= line.length;
            const label = q.labels?.[row.id];
            const verdict = q.relevant.includes(row.id) ? 'TP' : label?.label === 'irrelevant' || !q.relevant.length && !label ? 'FP' : 'unknown';
            output.push({ id: row.id, verdict, label: label?.label || (q.relevant.includes(row.id) ? 'relevant' : 'unjudged'), reason: label?.reason || (q.relevant.includes(row.id) ? '旧基线目标ID命中。' : '旧私有集未提供此项逐条标签，不推断为正确。'), characters: line.length });
            if (output.length === 5) break;
          }
          rows[method].push({ key: q.key, ...(privateQueries ? {} : { prompt: q.prompt }), relevant: q.relevant,
            candidateIds: pool.map(r => r.id), candidateTargets: pool.filter(r => q.relevant.includes(r.id)).length,
            output, targetRecalled: output.filter(r => q.relevant.includes(r.id)).length, items: output.length,
            characters: 2200 - remaining, candidateMs: +candidateMs.toFixed(3), filterMs: +(performance.now() - filterStart).toFixed(3),
            elapsedMs: +(candidateMs + performance.now() - filterStart).toFixed(3) });
        }
      }
      return { mode, fixtureSha256: frozen, sourceSha256: sha(fs.readFileSync(source)), privateQueries,
        corpusEntries: all.length, budget: { items: 5, characters: 2200 }, schema: db.prepare("SELECT v FROM meta WHERE k='version'").get().v,
        summaries: Object.fromEntries(methods.map(method => [method, summarize(rows[method])])), methods: rows };
    } finally { db.close(); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const privateQueries = process.argv.includes('--private');
  const mode = process.argv.includes('--current') ? 'current' : 'baseline';
  const report = await evaluate({ mode, privateQueries });
  const out = path.join(root, privateQueries ? 'machines/DESKTOP-GKG3VV9/local/nera-memory-relevance' : '.cache/nera-memory-relevance', `${mode}-${privateQueries ? 'private' : 'development'}.json`);
  fs.writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ report: out, ...report, methods: undefined }));
}
