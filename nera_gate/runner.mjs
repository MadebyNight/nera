import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import lockfile from 'proper-lockfile';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadGateConfig } from './config.mjs';
import { createMailBridge } from '../cloud/mail-bridge.mjs';
import { parseIssueSpec, SpecParseError } from './parser.mjs';
import { syncRepoCache, stageSpecToTempWorkspace, cleanupTempWorkspace, archiveMergedSpec, getRepoCacheDir } from './repo_manager.mjs';
import { runL1Gate } from './gate_l1.mjs';
import { runL2Audit } from './gate_l2.mjs';
import { notifyGateOutcome } from './notifier.mjs';

function loadState(stateFile) {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { issues: {} };
  }
}

function saveState(stateFile, state) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const temp=stateFile+'.'+crypto.randomUUID()+'.tmp';
  fs.writeFileSync(temp, JSON.stringify(state, null, 2));
  fs.renameSync(temp,stateFile);
}

export function createGateRunner(options = {}) {
  const config = { ...loadGateConfig(), ...(options.config || {}) };
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const spawnSyncImpl = options.spawnSyncImpl;
  const callModelImpl = options.callModelImpl || null;
  const mailBridge = options.mailBridge || null;
  const store = options.store || null;
  const skipGit = Boolean(options.skipGit);

  const inFlight=new Map();
  async function processIssue(issue) {
    const key=String(issue.number)+':'+String(issue.body || '')+':'+String(issue.research_context || '')+':'+String(issue.research_attempts ?? issue.auto_research_attempts ?? 0);
    if (inFlight.has(key)) return inFlight.get(key);
    const run=(async()=>{
      fs.mkdirSync(path.dirname(config.stateFile),{recursive:true});
      const unlock=await lockfile.lock(config.stateFile,{realpath:false,retries:{retries:120,minTimeout:30,maxTimeout:1000},stale:180000});
      try { return await audit(issue); } finally { await unlock(); }
    })().finally(()=>inFlight.delete(key));
    inFlight.set(key,run);
    return run;
  }

  async function audit(issue) {
    const issueNum = Number(issue.number);
    const normalizedBody = String(issue.body || '').replace(/\r\n/g, '\n').trim();
    const rawHash = crypto.createHash('sha256').update(normalizedBody).digest('hex');
    const researchHash = crypto.createHash('sha256').update(String(issue.research_context || '')).digest('hex');
    const researchAttempts = issue.research_attempts ?? issue.auto_research_attempts ?? 0;

    const state = loadState(config.stateFile);
    if (state.issues[issueNum]?.last_audited_hash === rawHash && state.issues[issueNum]?.research_hash === researchHash
      && (state.issues[issueNum]?.research_attempts ?? 0) === researchAttempts) {
      return { ...state.issues[issueNum], skipped: true, reason: 'unchanged_content_hash', issue_number: issueNum };
    }

    let parsedSpec = null;
    let stage = 'passed';
    let l1Result = null;
    let l2Result = null;
    let repoDir = null;

    try {
      parsedSpec = parseIssueSpec(issueNum, issue.body);
    } catch (err) {
      stage = 'l1_failed';
      l1Result = {
        passed: false,
        raw_output: err instanceof SpecParseError ? err.reason : (err?.message || String(err))
      };
    }

    if (parsedSpec) {
      // L1: run in an isolated temporary OpenSpec workspace (zero target-repo intrusion)
      let l1WorkspaceDir = null;
      try {
        const staged = stageSpecToTempWorkspace(parsedSpec, { baseDir: config.workspaceDir });
        l1WorkspaceDir = staged.l1Dir;
        l1Result = runL1Gate(l1WorkspaceDir, parsedSpec.change_id, {
          openspecBin: config.openspecBin,
          spawnSyncImpl
        });
        if (l1Result.unavailable) return {stage:'upstream_unavailable',reason:l1Result.raw_output,retryable:true,issue_number:issueNum};
        if (!l1Result.passed) {
          stage = 'l1_failed';
        }
      } catch (err) {
        return {stage:'upstream_unavailable',reason:err?.message || String(err),retryable:true,issue_number:issueNum};
      } finally {
        cleanupTempWorkspace(l1WorkspaceDir);
      }

      // L2: read-only target repo clone/fetch + architecture audit
      if (stage !== 'l1_failed') {
        let l2Passport = null;
        const l2TaskId = issue.gate_task_id || `gate_${String(config.neraTasksRepo || 'MadebyNight/nera-tasks').replace('/', '_')}_${issueNum}`;
        try {
          repoDir = syncRepoCache(parsedSpec, config, { spawnSyncImpl, skipGit });
          if (!skipGit) {
            const run=spawnSyncImpl || spawnSync;
            const commit=run('git',['rev-parse','HEAD'],{cwd:repoDir,encoding:'utf8'});
            if (commit.status!==0 || !/^[a-f0-9]{40,64}$/i.test((commit.stdout||'').trim())) throw new Error('Could not determine audited base commit');
            parsedSpec.base_commit=commit.stdout.trim();
            if (!parsedSpec.base_branch) {
              const head=run('git',['symbolic-ref','--short','refs/remotes/origin/HEAD'],{cwd:repoDir,encoding:'utf8'});
              if (head.status===0) parsedSpec.base_branch=head.stdout.trim().replace(/^origin\//,'');
            }
          }
          if (store) {
            l2Passport = store.createPassport({
              task_id: l2TaskId,
              node_id: 'cloud-gate',
              engine: 'cloud-light',
              model_group: config.l2Model,
              max_duration_sec: 120,
              max_tokens: 0,
              status: 'active'
            });
          }
          l2Result = await runL2Audit(repoDir, parsedSpec, config, {
            callModelImpl,
            fetchImpl,
            taskId: l2Passport ? l2TaskId : '',
            passportId: l2Passport ? l2Passport.id : '',
            researchContext: issue.research_context || '', research_attempts: researchAttempts
          });
          stage = l2Result.verdict === 'pass' ? 'passed' : l2Result.verdict === 'research' ? 'researching' : 'l2_rejected';
        } catch (err) {
          return { stage:'upstream_unavailable', reason:err?.message || String(err), issue_number:issueNum, retryable:true };
        } finally {
          if (store && l2Passport) {
            try { store.completePassportIfActive(l2Passport.id, 'completed'); } catch {}
          }
        }
      }
    }

    const notifyRes = l2Result?.verdict === 'research' ? { targetLabel: 'gate:pending', emailSent: false } : await notifyGateOutcome({
      issue,
      parsedSpec,
      stage,
      l1Result,
      l2Result,
      config,
      fetchImpl,
      mailBridge
    });

    state.issues[issueNum] = {
      last_audited_hash: rawHash,
      research_hash: researchHash, research_attempts: researchAttempts, l2Result,
      stage,
      target_repo:parsedSpec?.target_repo, base_branch:parsedSpec?.base_branch, base_commit:parsedSpec?.base_commit,
      target_label: notifyRes.targetLabel,
      updated_at: Date.now()
    };
    saveState(config.stateFile, state);

    return {
      skipped: false,
      issue_number: issueNum,
      target_repo:parsedSpec?.target_repo, base_branch:parsedSpec?.base_branch, base_commit:parsedSpec?.base_commit,
      stage,
      target_label: notifyRes.targetLabel,
      email_sent: notifyRes.emailSent,
      l1Result,
      l2Result
    };
  }

  async function pollPendingIssues(onIssue = processIssue) {
    if (!config.githubToken) return [];
    let url='https://api.github.com/repos/'+config.neraTasksRepo+'/issues?state=open&labels=gate:pending&per_page=100';
    const pending=[];
    while (url) {
      const response=await fetchImpl(url,{headers:{Authorization:'Bearer '+config.githubToken,Accept:'application/vnd.github+json','User-Agent':'nera-gate'}});
      if (!response.ok) throw new Error('Gate polling HTTP '+response.status);
      const page=await response.json();
      if (!Array.isArray(page)) throw new Error('Invalid gate polling response');
      pending.push(...page.filter(issue=>!issue.pull_request));
      url=response.headers?.get?.('link')?.match(/<([^>]+)>;\s*rel="next"/)?.[1] || null;
    }
    const results=[];
    for (const issue of pending) results.push(await onIssue(issue,config.neraTasksRepo));
    return results;
  }

  function archiveDoneIssue(issue) {
    const parsed = parseIssueSpec(issue.number, issue.body);
    const repoDir = getRepoCacheDir(config.workspaceDir, parsed.target_repo);
    return archiveMergedSpec(repoDir, parsed.change_id, {
      openspecBin: config.openspecBin,
      spawnSyncImpl
    });
  }

  return { processIssue, pollPendingIssues, archiveDoneIssue };
}

function loadDotEnvIfPresent() {
  const envPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '.env');
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
    if (!(k in process.env)) process.env[k] = v;
  }
}

export async function sendTestGateEmail(config = loadGateConfig()) {
  if (!config.smtpHost || !config.smtpUser || !config.smtpPass || !config.notifyToEmail) {
    throw new Error('缺少 SMTP 配置（需要 SMTP_HOST, SMTP_USER, SMTP_PASS, NOTIFY_TO_EMAIL）');
  }
  const bridge = createMailBridge({
    smtpHost: config.smtpHost,
    smtpPort: config.smtpPort,
    smtpUser: config.smtpUser,
    smtpPass: config.smtpPass,
    fromAddr: config.smtpUser,
    fromHeader: `Nera Gate <${config.smtpUser}>`
  });
  return bridge.sendReply({
    to: config.notifyToEmail,
    subject: '[Nera-Gate-L1 #0] SMTP 连通性测试',
    content: [
      '这是一封来自 Nera Gate 的 SMTP 连通性自检邮件。',
      `发件人: Nera Gate <${config.smtpUser}>`,
      `收件人: ${config.notifyToEmail}`,
      `时间: ${new Date().toISOString()}`
    ].join('\n'),
    preserveSubject: true
  });
}

if (process.argv[1] && path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1])) {
  loadDotEnvIfPresent();
  if (process.argv.includes('--test-email')) {
    sendTestGateEmail()
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res?.delivered ? 0 : 1);
      })
      .catch((err) => {
        console.error(err.message || err);
        process.exit(1);
      });
  }
}
