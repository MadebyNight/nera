import crypto from 'node:crypto';

export class SpecParseError extends Error {
  constructor(reason) {
    super(reason);
    this.name = 'SpecParseError';
    this.reason = reason;
  }
}

function parseNeraMeta(body) {
  const match = body.match(/<!--\s*nera-meta\s*\r?\n([\s\S]*?)-->/);
  if (!match) {
    throw new SpecParseError('缺少必填的 `<!-- nera-meta ... -->` 注释块');
  }
  const meta = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim().replace(/^['"]|['"]$/g, '');
    meta[key] = val;
  }
  if (!meta.target_repo || !/^[^/\s]+\/[^/\s]+$/.test(meta.target_repo)) {
    throw new SpecParseError('`nera-meta` 中缺少合法的 `target_repo`（格式：`owner/repo`）');
  }
  return {
    target_repo: meta.target_repo,
    base_branch: meta.base_branch || null
  };
}

export function parseIssueSpec(issueNumber, issueBody) {
  const num = Number(issueNumber);
  if (!Number.isInteger(num) || num <= 0) {
    throw new SpecParseError(`无效的 Issue 编号: ${issueNumber}`);
  }
  const normalizedBody = String(issueBody || '').replace(/\r\n/g, '\n').trim();
  if (!normalizedBody) {
    throw new SpecParseError('Issue 正文为空');
  }

  const meta = parseNeraMeta(normalizedBody);

  // Split by top-level H2 headings (`## ...`), skipping standard OpenSpec delta sub-headers
  const h2Regex = /^##\s+(.+)$/gm;
  const DELTA_SUBHEADER_RE = /^(?:ADDED|MODIFIED|REMOVED|RENAMED)\s+Requirements$/i;
  const headings = [];
  let m;
  while ((m = h2Regex.exec(normalizedBody)) !== null) {
    const title = m[1].trim();
    if (DELTA_SUBHEADER_RE.test(title)) continue;
    headings.push({
      title,
      start: m.index,
      bodyStart: m.index + m[0].length
    });
  }

  let proposalMd = '';
  const deltas = {};

  for (let i = 0; i < headings.length; i += 1) {
    const cur = headings[i];
    const nextStart = i + 1 < headings.length ? headings[i + 1].start : normalizedBody.length;
    const sectionBody = normalizedBody.slice(cur.bodyStart, nextStart).trim();

    if (/^Proposal$/i.test(cur.title)) {
      proposalMd = `# Proposal\n\n${sectionBody}\n`;
    } else {
      const deltaMatch = cur.title.match(/^Spec\s+Delta:\s*(.+)$/i);
      if (deltaMatch) {
        const modName = deltaMatch[1].trim();
        if (!modName || /[\\/]|\.\./.test(modName)) {
          throw new SpecParseError(`非法的模块名: "${modName}"`);
        }
        deltas[modName] = `${sectionBody}\n`;
      }
    }
  }

  if (!proposalMd) {
    throw new SpecParseError('缺少必填的 `## Proposal` 章节');
  }
  if (Object.keys(deltas).length === 0) {
    throw new SpecParseError('至少需要一个 `## Spec Delta: <module>` 章节');
  }

  const contentHash = crypto.createHash('sha256').update(normalizedBody).digest('hex');

  return {
    target_repo: meta.target_repo,
    base_branch: meta.base_branch,
    change_id: `issue-${num}`,
    proposal_md: proposalMd,
    deltas,
    content_hash: contentHash
  };
}
