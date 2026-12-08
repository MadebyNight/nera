import { createMailBridge } from '../cloud/mail-bridge.mjs';

function formatList(title, items) {
  if (!items || items.length === 0) return '';
  return `### ${title}\n${items.map((x) => `- ${x}`).join('\n')}\n`;
}

export function buildGateFeedback({ issue, parsedSpec, stage, l1Result, l2Result, branchName }) {
  const id = issue.number;
  const issueUrl = issue.html_url || `https://github.com/${parsedSpec?.target_repo || 'MadebyNight/nera-tasks'}/issues/${id}`;

  if (stage === 'l1_failed') {
    const subject = `[Nera-Gate-L1 #${id}] ${issue.title || `Issue #${id}`}`;
    const comment = [
      `## [Nera-Gate-L1] 静态校验未通过`,
      '',
      '```text',
      l1Result?.raw_output || 'Unknown L1 error',
      '```',
      '',
      '请修正格式或补全 `WHEN / THEN` 场景后将标签重置为 `gate:pending`。'
    ].join('\n');
    const emailBody = [
      `Issue: ${issueUrl}`,
      `目标仓库: ${parsedSpec?.target_repo || '未解析'}`,
      '',
      'L1 静态校验失败详情：',
      l1Result?.raw_output || 'Unknown L1 error',
      '',
      '--- 可直接复制给 Web Gemini 的指令 ---',
      `请查一下这封邮件里的 [Nera-Gate-L1 #${id}]，按 OpenSpec 规范修正格式并重新提交到 nera-tasks（重置标签为 gate:pending）。`
    ].join('\n');
    return { targetLabel: 'gate:needs-fix', subject, comment, emailBody, shouldEmail: true };
  }

  if (stage === 'l2_rejected') {
    const subject = `[Nera-Gate-L2 #${id}] ${issue.title || `Issue #${id}`}`;
    const sections = [
      formatList('违反 constitution.md', l2Result?.constitution_violations),
      formatList('代码库冲突', l2Result?.codebase_conflicts),
      formatList('缺失技术调研', l2Result?.missing_tech_research),
      formatList('待拍板产品问题', l2Result?.product_questions)
    ].filter(Boolean).join('\n');

    const comment = [
      `## [Nera-Gate-L2] 异构架构审计驳回`,
      '',
      `**结论摘要**：${l2Result?.summary || ''}`,
      '',
      sections,
      '请补全调研或决策后更新 Issue 正文并将标签重置为 `gate:pending`。'
    ].join('\n');

    const emailBody = [
      `Issue: ${issueUrl}`,
      `目标仓库: ${parsedSpec?.target_repo || ''}`,
      `结论摘要: ${l2Result?.summary || ''}`,
      '',
      sections,
      '--- 可直接复制给 Web Gemini 的指令 ---',
      `请查一下这封邮件里的 [Nera-Gate-L2 #${id}]，先调研缺失技术点，再结合我的意见修正 OpenSpec 后发回 Nera。`
    ].join('\n');
    return { targetLabel: 'gate:needs-clarification', subject, comment, emailBody, shouldEmail: true };
  }

  const comment = [
    `## [Nera-Gate] L1 + L2 双层门禁通过`,
    '',
    `- **目标仓库**：\`${parsedSpec?.target_repo}\``,
    `- **Change ID**：\`${parsedSpec?.change_id}\``,
    branchName ? `- **Spec 分支**：\`${branchName}\`` : '',
    `- **L2 结论**：${l2Result?.summary || '通过'}`,
    '',
    '已流转为 `ready-for-dev`，等待本地节点认领开发。'
  ].filter(Boolean).join('\n');
  return { targetLabel: 'ready-for-dev', subject: '', comment, emailBody: '', shouldEmail: false };
}

export async function notifyGateOutcome({
  issue,
  parsedSpec = null,
  stage,
  l1Result = null,
  l2Result = null,
  branchName = '',
  config,
  fetchImpl = globalThis.fetch,
  mailBridge = null
}) {
  const feedback = buildGateFeedback({ issue, parsedSpec, stage, l1Result, l2Result, branchName });
  const [owner, repo] = String(config.neraTasksRepo || 'MadebyNight/nera-tasks').split('/');
  const token = config.githubToken || '';

  if (token && owner && repo) {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'nera-gate',
      'Content-Type': 'application/json'
    };
    const issueApi = `https://api.github.com/repos/${owner}/${repo}/issues/${issue.number}`;
    const existingLabels = (issue.labels || [])
      .map((l) => (typeof l === 'string' ? l : l?.name))
      .filter((n) => n && !n.startsWith('gate:') && n !== 'ready-for-dev');
    existingLabels.push(feedback.targetLabel);

    // Post the comment before removing the pending label. A failed write stays discoverable.
    const digest = (await import('node:crypto')).createHash('sha256').update(issue.body || '').digest('hex').slice(0,20);
    const marker='<!-- nera-gate:'+issue.number+':'+digest+':'+stage+' -->';
    let next=issueApi+'/comments?per_page=100', exists=false;
    while (next && !exists) {
      const page=await fetchImpl(next,{headers,signal:AbortSignal.timeout(15000)});
      if (!page.ok) throw new Error('Gate comments HTTP '+page.status);
      const data=await page.json();
      exists=Array.isArray(data) && data.some(c=>String(c.body).includes(marker));
      next=page.headers?.get?.('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
    }
    if (!exists) {
      const comment=await fetchImpl(issueApi+'/comments',{method:'POST',headers,signal:AbortSignal.timeout(15000),body:JSON.stringify({body:feedback.comment+'\n\n'+marker})});
      if (!comment.ok) throw new Error('Gate comment HTTP '+comment.status);
    }
    const labels=await fetchImpl(issueApi,{method:'PATCH',headers,signal:AbortSignal.timeout(15000),body:JSON.stringify({labels:existingLabels})});
    if (!labels.ok) throw new Error('Gate labels HTTP '+labels.status);
  }

  let emailSent = false;
  if (feedback.shouldEmail) {
    if (!config.notifyToEmail) {
      console.error(`[nera-gate] ERROR: cannot send email for issue #${issue.number} — NOTIFY_TO_EMAIL is not configured`);
    } else {
      const bridge = mailBridge || (config.smtpHost ? createMailBridge({
        smtpHost: config.smtpHost,
        smtpPort: config.smtpPort,
        smtpUser: config.smtpUser,
        smtpPass: config.smtpPass,
        fromAddr: config.smtpUser || 'nera@localhost',
        fromHeader: config.smtpUser ? `Nera Gate <${config.smtpUser}>` : 'Nera Gate'
      }) : null);
      if (!bridge) {
        console.error(`[nera-gate] ERROR: cannot send email for issue #${issue.number} — SMTP_HOST is not configured`);
      } else {
        try {
          const res = await bridge.sendReply({
            to: config.notifyToEmail,
            subject: feedback.subject,
            content: feedback.emailBody,
            preserveSubject: true
          });
          emailSent = Boolean(res?.delivered);
          if (emailSent) {
            console.log(`[nera-gate] email delivered for issue #${issue.number}: delivered=true mode=${res?.mode || 'unknown'} to=${config.notifyToEmail}`);
          } else {
            console.error(`[nera-gate] ERROR: email delivery returned delivered=false for issue #${issue.number} (mode=${res?.mode || 'unknown'})`);
          }
        } catch (err) {
          console.error(`[nera-gate] ERROR: failed to send email for issue #${issue.number}:`, err?.message || err);
          throw err;
        }
      }
    }
  }

  return { targetLabel: feedback.targetLabel, emailSent };
}
