import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './db.mjs';
import { isPureGithubIssueTask, executeGithubIssueTask } from './github-issue-executor.mjs';

function readTextSafe(relPath) {
  try {
    return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
  } catch {
    return '';
  }
}

export function createLightWorker({
  store,
  mailBridge,
  emitTelemetry = () => {},
  magpieUrl = process.env.MAGPIE_URL || 'http://127.0.0.1:3426',
  magpieKey = process.env.MAGPIE_CLIENT_KEY || '',
  getGithubToken = async () => '',
  fetchImpl = globalThis.fetch,
  handler = null
}) {
  async function runTask(task) {
    const passport = store.createPassport({
      task_id: task.id,
      node_id: 'cloud',
      engine: 'cloud-light',
      model_group: 'group/nera-brain',
      max_duration_sec: 120,
      max_tokens: 32000,
      status: 'active'
    });

    const timeoutMs = Math.max(100, passport.expires_at - Date.now());
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(new Error('passport_expired')), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    store.updateTaskStatus(task.id, 'running');
    emitTelemetry({
      task_id: task.id,
      passport_id: passport.id,
      layer: 'core',
      module: 'persona',
      event: 'activated',
      status: 'running',
      payload: { title: task.title, source: 'NERA-SOUL.md' }
    });
    emitTelemetry({
      task_id: task.id,
      passport_id: passport.id,
      layer: 'protocol',
      module: 'cloud-light',
      event: 'activated',
      status: 'running',
      payload: { model_group: passport.model_group }
    });

    try {
      let replyText = '';
      let tokensUsed = 0;

      if (typeof handler === 'function') {
        const res = await Promise.race([
          handler(task, passport, abortController.signal),
          new Promise((_, reject) => {
            abortController.signal.addEventListener('abort', () => reject(abortController.signal.reason || new Error('passport_expired')), { once: true });
          })
        ]);
        replyText = typeof res === 'string' ? res : (res?.content || '');
        tokensUsed = res?.tokens || 0;
      } else if (isPureGithubIssueTask(task.title, task.body)) {
        const res = await executeGithubIssueTask(task, {
          getGithubToken,
          magpieUrl,
          magpieKey,
          passport,
          fetchImpl,
          signal: abortController.signal
        });
        replyText = res.content;
        tokensUsed = res.tokens;
      } else {
        const soul = readTextSafe('assistant/persona/NERA-SOUL.md');
        const profile = readTextSafe('profile.md');
        const cloudConstraint = [
          '[运行模式约束：cloud-light 单轮无工具直出]',
          '你当前运行在云端无工具模式，只有这一次单轮回复机会，没有文件系统、Shell、数据库或代码读取工具。',
          '严禁只回复“我先去检查/稍后整理”之类的执行意向占位语；必须在本次回复中直接给出完整答案，无法从当前上下文核实的内容请明确标明“未经验证（需派发至 local 节点核查）”。'
        ].join('\n');
        const systemPrompt = [soul, profile, cloudConstraint].filter(Boolean).join('\n\n---\n\n');

        emitTelemetry({
          task_id: task.id,
          passport_id: passport.id,
          layer: 'protocol',
          module: 'prompt-assembler',
          event: 'activated',
          status: 'running',
          payload: { model_group: passport.model_group }
        });

        const endpoint = `${magpieUrl.replace(/\/$/, '')}/v1/chat/completions`;
        const headers = {
          'Content-Type': 'application/json',
          'X-Nera-Task-Id': task.id,
          'X-Nera-Passport-Id': passport.id
        };
        if (magpieKey) {
          headers.Authorization = `Bearer ${magpieKey}`;
        }

        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers,
          signal: abortController.signal,
          body: JSON.stringify({
            model: passport.model_group,
            messages: [
              ...(systemPrompt ? [{ role: 'system', content: systemPrompt }] : []),
              { role: 'user', content: `${task.title}\n\n${task.body}` }
            ]
          })
        });

        emitTelemetry({
          task_id: task.id,
          passport_id: passport.id,
          layer: 'protocol',
          module: 'prompt-assembler',
          event: 'completed',
          status: 'idle'
        });

        if (!response.ok) {
          const errBody = await response.text().catch(() => '');
          throw new Error(`Magpie returned ${response.status}: ${errBody}`);
        }

        const data = await response.json();
        replyText = data?.choices?.[0]?.message?.content
          || data?.content?.[0]?.text
          || '';
        const usage = data?.usage || {};
        tokensUsed = (usage.prompt_tokens || usage.input_tokens || 0)
          + (usage.completion_tokens || usage.output_tokens || 0);
      }

      // Only count tokens in-process when custom handler is used (Magpie middleware reports gateway usage)
      if (typeof handler === 'function' && tokensUsed > 0) {
        store.addPassportTokens(passport.id, tokensUsed);
      }

      const trimmedReply = replyText.trim();
      if (!trimmedReply) {
        throw new Error('empty_model_response');
      }
      if (
        trimmedReply.length < 180
        && !trimmedReply.includes('\n\n')
        && /(我先(做|去|查看|检查|核实|确认)|稍后(给你|回复|整理)|先去(核实|查一下))/.test(trimmedReply)
      ) {
        throw new Error('cloud_light_ack_only_without_tools');
      }

      store.updateTaskStatus(task.id, 'accepting', replyText);

      const inbound = store.db.prepare(
        "SELECT * FROM mailbox_messages WHERE task_id = ? AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1"
      ).get(task.id);

      const channel = inbound?.channel || 'web';
      const threadId = task.thread_id || inbound?.thread_id || `thr_${task.id}`;

      if (channel === 'gmail_imap' && mailBridge && inbound?.sender) {
        const mailRes = await mailBridge.sendReply({
          to: inbound.sender,
          subject: inbound.subject || task.title,
          content: replyText,
          threadId,
          taskId: task.id,
          signal: abortController.signal
        });
        if (!mailRes?.delivered) {
          throw new Error('SMTP delivery failed');
        }
      }

      const outbound = store.createMailboxMessage({
        thread_id: threadId,
        direction: 'outbound',
        channel,
        sender: 'nera',
        subject: inbound?.subject ? `Re: ${inbound.subject}` : `Re: ${task.title}`,
        content: replyText,
        task_id: task.id
      });

      const latestPp = store.getPassport(passport.id);
      const latestTask = store.getTask(task.id);
      if (latestPp?.status === 'revoked' || latestTask?.status === 'failed') {
        return { taskId: task.id, passportId: passport.id, aborted: true };
      }

      const comp = store.completePassportIfActive(passport.id, 'completed');
      if (comp.updated) {
        store.updateTaskStatus(task.id, 'done', replyText);
      }

      const completionPayload = { outbound_id: outbound.id, tokens_used: tokensUsed };
      for (const [layer, mod] of [
        ['core', 'persona'],
        ['protocol', 'cloud-light'],
        ['execution', 'cloud-worker'],
        ['core', 'mailbox-inbox']
      ]) {
        emitTelemetry({
          task_id: task.id,
          passport_id: passport.id,
          layer,
          module: mod,
          event: 'completed',
          status: 'idle',
          payload: completionPayload
        });
      }

      return { taskId: task.id, passportId: passport.id, outbound };
    } catch (err) {
      store.completePassportIfActive(passport.id, 'expired');
      store.updateTaskStatus(task.id, 'failed', err.message);
      emitTelemetry({
        task_id: task.id,
        passport_id: passport.id,
        layer: 'core',
        module: 'light-worker',
        event: 'error',
        status: 'error',
        payload: { error: err.message }
      });
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  return { runTask };
}
