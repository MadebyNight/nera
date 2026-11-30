import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROMPT_PATH = path.join(__dirname, 'prompts', 'l2_audit.md');
const IGNORED_DIRS = new Set(['.git', 'node_modules', 'dist', '__pycache__']);

function readTextSafe(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
}

export function buildRepoTree(rootDir, maxDepth = 3) {
  const lines = [];
  function walk(dir, depth, prefix) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (IGNORED_DIRS.has(ent.name)) continue;
      lines.push(`${prefix}${ent.name}${ent.isDirectory() ? '/' : ''}`);
      if (ent.isDirectory() && depth < maxDepth) {
        walk(path.join(dir, ent.name), depth + 1, `${prefix}  `);
      }
    }
  }
  walk(rootDir, 1, '');
  return lines.join('\n');
}

function extractReferencedFiles(repoDir, text) {
  const candidates = new Set();
  const pathRegex = /\b([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]+)\b/g;
  let m;
  while ((m = pathRegex.exec(text)) !== null) {
    candidates.add(m[1]);
  }
  const snippets = [];
  for (const rel of candidates) {
    const abs = path.resolve(repoDir, rel);
    if (!abs.startsWith(path.resolve(repoDir) + path.sep)) continue;
    const content = readTextSafe(abs);
    if (content) {
      snippets.push(`### ${rel}\n\`\`\`\n${content.slice(0, 2500)}\n\`\`\``);
    }
    if (snippets.length >= 8) break;
  }
  return snippets.join('\n\n');
}

export function assembleL2Context(repoDir, parsedSpec, { maxChars = 30000 } = {}) {
  const constitution = readTextSafe(path.join(repoDir, 'constitution.md')).trim();
  const existingSpecs = [];
  for (const mod of Object.keys(parsedSpec.deltas)) {
    const existing = readTextSafe(path.join(repoDir, 'openspec', 'specs', mod, 'spec.md'));
    if (existing) {
      existingSpecs.push(`### openspec/specs/${mod}/spec.md\n${existing}`);
    }
  }
  const deltasText = Object.entries(parsedSpec.deltas)
    .map(([mod, body]) => `### Spec Delta: ${mod}\n${body}`)
    .join('\n\n');
  const tree = buildRepoTree(repoDir, 3);
  const refs = extractReferencedFiles(repoDir, `${parsedSpec.proposal_md}\n${deltasText}`);

  const constitutionSection = constitution
    ? `## constitution.md\n${constitution}`
    : '## constitution.md\n（目标仓库未配置 constitution.md，请跳过宪法条款检查，`constitution_violations` 必须返回空数组 `[]`，仅审计 `codebase_conflicts`、`missing_tech_research` 与 `product_questions`。）';

  const full = [
    constitutionSection,
    `## Proposal (${parsedSpec.change_id})\n${parsedSpec.proposal_md}`,
    `## Spec Deltas\n${deltasText}`,
    existingSpecs.length ? `## Existing Mainline Specs\n${existingSpecs.join('\n\n')}` : '',
    `## Repository Tree (max depth 3)\n${tree}`,
    refs ? `## Referenced File Snippets\n${refs}` : ''
  ].filter(Boolean).join('\n\n');

  return full.length > maxChars ? `${full.slice(0, maxChars)}\n\n[Truncated at ${maxChars} chars]` : full;
}

export function validateL2Output(rawObj, { hasConstitution = true } = {}) {
  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new Error('L2 output must be a JSON object');
  }
  const arrayFields = ['constitution_violations', 'codebase_conflicts', 'missing_tech_research', 'product_questions'];
  const normalized = {
    verdict: rawObj.verdict,
    summary: typeof rawObj.summary === 'string' ? rawObj.summary.trim() : ''
  };
  if (normalized.verdict !== 'pass' && normalized.verdict !== 'reject') {
    throw new Error(`Invalid verdict: ${rawObj.verdict}`);
  }
  if (!normalized.summary) {
    throw new Error('Missing summary string');
  }
  for (const field of arrayFields) {
    if (!Array.isArray(rawObj[field]) || !rawObj[field].every((x) => typeof x === 'string')) {
      throw new Error(`Field ${field} must be string[]`);
    }
    normalized[field] = rawObj[field].map((x) => x.trim()).filter(Boolean);
  }
  if (!hasConstitution) {
    normalized.constitution_violations = [];
  }
  const hasIssue = arrayFields.some((field) => normalized[field].length > 0);
  if (hasIssue) {
    normalized.verdict = 'reject';
  }
  return normalized;
}

function parseJsonFromModelText(text) {
  const trimmed = String(text || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)```/i);
  const jsonText = fenced ? fenced[1].trim() : trimmed;
  return JSON.parse(jsonText);
}

async function defaultMagpieCall({ systemPrompt, userPrompt, model, magpieUrl, magpieKey, taskId = '', passportId = '', fetchImpl = globalThis.fetch }) {
  const endpoint = `${magpieUrl.replace(/\/$/, '')}/v1/chat/completions`;
  const headers = { 'Content-Type': 'application/json' };
  if (magpieKey) headers.Authorization = `Bearer ${magpieKey}`;
  if (taskId) headers['X-Nera-Task-Id'] = taskId;
  if (passportId) headers['X-Nera-Passport-Id'] = passportId;
  const res = await fetchImpl(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
    })
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Magpie L2 HTTP ${res.status}: ${errText}`);
  }
  const data = await res.json();
  return data?.choices?.[0]?.message?.content || data?.content?.[0]?.text || '';
}

export async function runL2Audit(repoDir, parsedSpec, config, { callModelImpl = null, fetchImpl = globalThis.fetch, taskId = '', passportId = '' } = {}) {
  const systemPrompt = readTextSafe(PROMPT_PATH);
  const hasConstitution = Boolean(readTextSafe(path.join(repoDir, 'constitution.md')).trim());
  const contextText = assembleL2Context(repoDir, parsedSpec);
  const callFn = callModelImpl || ((args) => defaultMagpieCall({
    ...args,
    model: config.l2Model,
    magpieUrl: config.magpieUrl,
    magpieKey: config.magpieKey,
    taskId,
    passportId,
    fetchImpl
  }));

  let lastErr = null;
  let userPrompt = contextText;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const rawText = await callFn({ systemPrompt, userPrompt, model: config.l2Model });
      const parsed = parseJsonFromModelText(rawText);
      return validateL2Output(parsed, { hasConstitution });
    } catch (err) {
      lastErr = err;
      userPrompt = `${contextText}\n\n[格式修正提醒] 上一次输出未通过 JSON Schema 校验（${err.message}），请严格只输出纯 JSON 对象。`;
    }
  }

  throw new Error(`L2 audit failed after retry: ${lastErr?.message || 'unknown_error'}`);
}
