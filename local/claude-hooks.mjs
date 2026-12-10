import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function isDirectEntry(metaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(process.argv[1]);
}

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

// Recognize ordinary workflow commands without mistaking quoted source text
// (e.g. rg "npm test" README.md) for a request to execute that workflow.
function shellCommands(command) {
  const result = [];
  let words = [], word = '', quote = '', escaped = false;
  const endWord = () => { if (word) words.push(word); word = ''; };
  const endCommand = () => { endWord(); if (words.length) result.push(words); words = []; };
  for (const character of String(command)) {
    if (escaped) { word += character; escaped = false; continue; }
    if (character === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (character === quote) quote = ''; else word += character; continue; }
    if (character === "'" || character === '"') { quote = character; continue; }
    if (';&|\n()'.includes(character)) { endCommand(); continue; }
    if (/\s/.test(character)) endWord(); else word += character;
  }
  endCommand();
  return result;
}

function workflowReason(command, env, depth = 0) {
  if (depth > 4) return null;
  for (const original of shellCommands(command)) {
    const words = [...original];
    const assignments = () => { while (/^[A-Za-z_][\w]*=/.test(words[0] || '')) words.shift(); };
    assignments();
    if (words[0] === 'env') { words.shift(); while (words[0]?.startsWith('-')) words.shift(); assignments(); }
    if (words[0] === 'timeout') {
      words.shift();
      while (words[0]?.startsWith('-')) { const flag = words.shift(); if (['-s','--signal','-k','--kill-after'].includes(flag)) words.shift(); }
      words.shift(); assignments();
    }
    while (['command', 'exec', 'nohup'].includes(words[0])) words.shift();
    const program = (words.shift() || '').split(/[\\/]/).at(-1).replace(/\.(?:cmd|exe)$/i, '');
    if (['bash','sh','zsh'].includes(program)) {
      const code = words.findIndex(word => /^-[a-z]*c[a-z]*$/.test(word));
      if (code >= 0) { const reason = workflowReason(words[code + 1], env, depth + 1); if (reason) return reason; }
    }
    if (['npm','pnpm','yarn','bun','npx'].includes(program)) {
      const action = words.find(word => !word.startsWith('-')) || '';
      if (['ci','install','add','update','upgrade','remove','uninstall','rebuild'].includes(action) && env.NERA_SCOPE_ALLOW_INSTALL !== '1') return 'dependency_install';
      if ((['test','t','vitest','jest','mocha','ava','playwright','cypress'].includes(action)
        || (['run','run-script','exec','x'].includes(action) && words.some(word => /^(?:test(?::.*)?|vitest|jest|mocha|ava|playwright|cypress)$/.test(word))))
        && env.NERA_SCOPE_ALLOW_TESTS !== '1') return 'unrequested_tests';
      if ((action === 'build' || (['run','run-script'].includes(action) && words.includes('build'))) && env.NERA_SCOPE_ALLOW_BUILD !== '1') return 'unrequested_build';
    }
    if ((['pytest','vitest','jest','mocha','ava','playwright','cypress'].includes(program)
      || (program === 'node' && words.some(word => word === '--test' || word.startsWith('--test=')))
      || (program === 'python' || /^python\d(?:\.\d+)?$/.test(program)) && words.includes('pytest')
      || (['go','cargo','dotnet'].includes(program) && words[0] === 'test'))
      && env.NERA_SCOPE_ALLOW_TESTS !== '1') return 'unrequested_tests';
    if (program === 'git') {
      const args = [...words];
      while (args[0]?.startsWith('-')) {
        const flag = args.shift();
        if (['-C','-c','--git-dir','--work-tree','--namespace'].includes(flag)) args.shift();
      }
      if (['commit','push','merge','rebase','reset','checkout','switch','cherry-pick','revert'].includes(args[0])) return 'repository_write';
    }
  }
  return null;
}

// Programs whose normal invocation writes or deletes files on disk.
const WRITE_PROGRAMS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'mv', 'cp', 'tee', 'dd', 'truncate', 'touch',
  'mkdir', 'chmod', 'chown', 'chgrp', 'ln', 'install', 'mkfifo', 'mknod', 'rsync', 'patch'
]);

// Heredoc bodies are data, not commands; drop them before any shell scan so a
// quoted document can never be mistaken for an executed write.
function stripHeredocBodies(command) {
  const lines = String(command).split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i++) {
    kept.push(lines[i]);
    const match = lines[i].match(/<<-?\s*(['"]?)([A-Za-z_][\w.-]*)\1/);
    if (!match) continue;
    const delimiter = match[2];
    while (++i < lines.length && lines[i].trim() !== delimiter) { /* skip body */ }
  }
  return kept.join('\n');
}

// One quote-aware pass that keeps redirect targets separate from arguments.
function scanShellWrites(command) {
  const segments = [{ words: [], writes: [] }];
  const current = () => segments[segments.length - 1];
  let word = '', quote = '', escaped = false, pendingWrite = false;
  const endWord = () => {
    if (!word) return;
    if (pendingWrite) { current().writes.push(word); pendingWrite = false; }
    else current().words.push(word);
    word = '';
  };
  const endSegment = () => { endWord(); pendingWrite = false; if (current().words.length || current().writes.length) segments.push({ words: [], writes: [] }); };
  for (const character of String(command)) {
    if (escaped) { word += character; escaped = false; continue; }
    if (character === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (character === quote) quote = ''; else word += character; continue; }
    if (character === "'" || character === '"') { endWord(); quote = character; continue; }
    if (character === '>') {
      endWord();
      pendingWrite = true;
      continue;
    }
    if (character === '&' && pendingWrite) { pendingWrite = false; continue; } // fd duplication: >&1
    if (character === '|' && pendingWrite) continue; // >| is a clobbering write
    if (';&|\n()`'.includes(character)) { endSegment(); continue; }
    if (/\s/.test(character)) { endWord(); continue; }
    word += character;
  }
  endSegment();
  return segments;
}

function allowsReportTarget(target, env) {
  let reports = [];
  try { reports = JSON.parse(env.NERA_SCOPE_REPORT_PATHS || '[]'); } catch {}
  if (!Array.isArray(reports) || !reports.length) return false;
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const resolved = normalize(target);
  return reports.some(report => typeof report === 'string' && normalize(report) === resolved);
}

const DEV_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/tty']);

// Read-only tasks may inspect the workspace, never mutate it through a shell.
function shellWriteReason(command, env, depth = 0) {
  if (depth > 4) return null;
  for (const segment of scanShellWrites(stripHeredocBodies(command))) {
    for (const target of segment.writes) {
      if (DEV_SINKS.has(target)) continue;
      if (allowsReportTarget(target, env)) continue;
      return 'file_write_redirect';
    }
    const words = [...segment.words];
    const assignments = () => { while (/^[A-Za-z_][\w]*=/.test(words[0] || '')) words.shift(); };
    assignments();
    if (words[0] === 'env') { words.shift(); while (words[0]?.startsWith('-')) words.shift(); assignments(); }
    if (words[0] === 'timeout') {
      words.shift();
      while (words[0]?.startsWith('-')) { const flag = words.shift(); if (['-s','--signal','-k','--kill-after'].includes(flag)) words.shift(); }
      words.shift(); assignments();
    }
    while (['command', 'exec', 'nohup'].includes(words[0])) words.shift();
    const program = (words.shift() || '').split(/[\\/]/).at(-1).replace(/\.(?:cmd|exe)$/i, '');
    if (!program) continue;
    if (['bash','sh','zsh','dash'].includes(program)) {
      const code = words.findIndex(word => /^-[a-z]*c[a-z]*$/.test(word));
      if (code >= 0) { const reason = shellWriteReason(words[code + 1], env, depth + 1); if (reason) return reason; }
      continue;
    }
    if (WRITE_PROGRAMS.has(program)) return 'destructive_command';
    if (program === 'sed' && words.some(word => /^-[a-zA-Z]*i/.test(word) || word === '--in-place' || word.startsWith('--in-place='))) return 'destructive_command';
    if (program === 'perl' && words.some(word => /^-[a-zA-Z]*i/.test(word))) return 'destructive_command';
    if (program === 'find') {
      if (words.includes('-delete')) return 'destructive_command';
      for (let i = 0; i < words.length; i++) {
        if (!['-exec','-execdir','-ok','-okdir'].includes(words[i])) continue;
        const inner = (words[i + 1] || '').split(/[\\/]/).at(-1).replace(/\.(?:cmd|exe)$/i, '');
        if (WRITE_PROGRAMS.has(inner) || ['sed','perl','bash','sh','zsh'].includes(inner)) return 'destructive_command';
      }
    }
    if (['curl','wget'].includes(program) && words.some(word => /^(?:-o|--output|-O)$/.test(word))) return 'destructive_command';
    if (program === 'git') {
      const args = [...words];
      while (args[0]?.startsWith('-')) {
        const flag = args.shift();
        if (['-C','-c','--git-dir','--work-tree','--namespace'].includes(flag)) args.shift();
      }
      // Dry-run and listing forms never touch the worktree or the stash.
      if (args[0] === 'clean' && args.some(arg => arg === '-n' || arg === '--dry-run')) continue;
      if (args[0] === 'stash' && ['list','show'].includes(args[1])) continue;
      if (['clean','rm','mv','restore','stash','apply','am'].includes(args[0])) return 'destructive_command';
    }
  }
  return null;
}

function normalizeCommandWords(original) {
  const words = [...original];
  const assignments = () => { while (/^[A-Za-z_][\w]*=/.test(words[0] || '')) words.shift(); };
  assignments();
  if (words[0] === 'env') { words.shift(); while (words[0]?.startsWith('-')) words.shift(); assignments(); }
  if (words[0] === 'timeout') {
    words.shift();
    while (words[0]?.startsWith('-')) { const flag = words.shift(); if (['-s','--signal','-k','--kill-after'].includes(flag)) words.shift(); }
    words.shift(); assignments();
  }
  while (['command', 'exec', 'nohup'].includes(words[0])) words.shift();
  return words;
}

const PROTECTED_BRANCHES = new Set(['main', 'master']);

function gitPushReason(args) {
  let force = false, protectedTarget = false, deletes = false, mirror = false;
  const positional = [];
  for (const arg of args) {
    if (arg === '--force' || arg === '-f' || arg === '--force-with-lease' || arg.startsWith('--force-with-lease=')
      || arg === '--force-if-includes') force = true;
    if (arg === '--delete' || arg === '-d') deletes = true;
    if (arg === '--mirror' || arg === '--all') mirror = true;
    if (arg.startsWith('-')) continue;
    positional.push(arg);
  }
  for (const ref of positional) {
    const target = ref.includes(':') ? ref.split(':').pop() : ref;
    if (PROTECTED_BRANCHES.has(target.replace(/^\+/, ''))) protectedTarget = true;
    if (ref.startsWith('+')) force = true;
  }
  if (protectedTarget && (force || deletes || mirror)) return 'protected_branch_push';
  if (force || mirror) return 'force_push';
  if (protectedTarget) return 'protected_branch_push';
  return null;
}

function destructiveDeleteReason(program, args, env) {
  if (!['rm', 'rmdir', 'unlink', 'shred', 'mv'].includes(program)) return null;
  const root = path.resolve(env.NERA_WORKTREE_ROOT || process.cwd());
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  const realRoot = normalize(root);
  for (const arg of args) {
    if (!arg || arg.startsWith('-')) continue;
    const resolved = normalize(arg);
    if (resolved === realRoot) return 'destructive_outside_worktree';
    if (!resolved.startsWith(realRoot + path.sep)) return 'destructive_outside_worktree';
  }
  return null;
}

// Maximum Agency, Minimum Governance: autonomous workers may edit, test and
// push their working branch, but never irreversibly affect protected branches or
// host paths outside their worktree.
export function autonomyGuardrailReason(hookData, env = process.env) {
  if ((env.NERA_AUTONOMY_MODE || 'autonomous') === 'restricted') return null;
  if (hookData.tool_name !== 'Bash') return null;
  const command = hookData.tool_input?.command || '';
  for (const original of shellCommands(command)) {
    const words = normalizeCommandWords(original);
    const program = (words.shift() || '').split(/[\\/]/).at(-1).replace(/\.(?:cmd|exe)$/i, '');
    if (!program) continue;
    if (['bash', 'sh', 'zsh', 'dash'].includes(program)) {
      const code = words.findIndex(word => /^-[a-z]*c[a-z]*$/.test(word));
      if (code >= 0) {
        const nested = autonomyGuardrailReason({ tool_name: 'Bash', tool_input: { command: words[code + 1] } }, env);
        if (nested) return nested;
      }
      continue;
    }
    if (program === 'gh' && words[0] === 'pr' && words[1] === 'merge') return 'pr_merge';
    if (program === 'git') {
      const args = [...words];
      while (args[0]?.startsWith('-')) {
        const flag = args.shift();
        if (['-C','-c','--git-dir','--work-tree','--namespace'].includes(flag)) args.shift();
      }
      if (args[0] === 'push') {
        const reason = gitPushReason(args.slice(1));
        if (reason) return reason;
      }
    }
    const destructive = destructiveDeleteReason(program, words, env);
    if (destructive) return destructive;
  }
  return null;
}

export function taskScopeDenial(hookData, env = process.env) {
  if (env.NERA_TASK_SCOPE !== 'read_only') return autonomyGuardrailReason(hookData, env);
  if (['Edit','Write','NotebookEdit'].includes(hookData.tool_name)) {
    let reports = [];
    try { reports = JSON.parse(env.NERA_SCOPE_REPORT_PATHS || '[]'); } catch {}
    const target = hookData.tool_input?.file_path || hookData.tool_input?.notebook_path;
    const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
    if (target && reports.some(report => normalize(report) === normalize(target))) return null;
    return 'file_write';
  }
  if (hookData.tool_name === 'Bash') {
    const command = hookData.tool_input?.command || '';
    return workflowReason(command, env) || shellWriteReason(command, env)
      || autonomyGuardrailReason(hookData, env);
  }
  return null;
}

export function takeSupervisionGuidance(hookData, env = process.env) {
  if (!['PreToolUse', 'PostToolUse', 'Stop'].includes(hookData.hook_event_name)) return [];
  if (!env.NERA_SUPERVISION_DIR) return [];
  const messages = [];
  try {
    for (const name of fs.readdirSync(env.NERA_SUPERVISION_DIR).filter(name => /^[a-f0-9-]{36}\.json$/i.test(name)).sort()) {
      const file = path.join(env.NERA_SUPERVISION_DIR, name);
      if (fs.existsSync(file + '.applied')) continue;
      const item = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (item.passport_id !== env.NERA_PASSPORT_ID || item.task_id !== env.NERA_TASK_ID
        || item.id + '.json' !== name || typeof item.instruction !== 'string') continue;
      try { fs.writeFileSync(file + '.applied', JSON.stringify({ at: Date.now(), hook: hookData.hook_event_name }), { flag: 'wx', mode: 0o600 }); }
      catch { continue; }
      messages.push({ id: item.id, instruction: item.instruction.slice(0, 6000) });
    }
  } catch {}
  return messages;
}

export async function reportClaudeHook(rawInput = readStdin(), env = process.env, fetchImpl = globalThis.fetch) {
  const cloudUrl = (env.NERA_CLOUD_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
  const apiToken = env.NERA_API_TOKEN || '';
  const taskId = env.NERA_TASK_ID || null;
  const passportId = env.NERA_PASSPORT_ID || null;

  let hookData = {};
  try {
    if (rawInput && rawInput.trim()) {
      hookData = JSON.parse(rawInput);
    }
  } catch {
    hookData = { raw: rawInput };
  }

  const hookName = hookData.hook_event_name || 'PreToolUse';
  const toolName = hookData.tool_name || hookData.subagent_type || 'claude-code';
  let event = 'tool_call';
  let status = 'running';
  const scopeReason = hookName === 'PreToolUse' ? taskScopeDenial(hookData, env) : null;
  const guidance = takeSupervisionGuidance({ ...hookData, hook_event_name: hookName }, env);
  const feedback = guidance.map(item => '[Nera 监督纠偏 ' + item.id + ']\n' + item.instruction).join('\n\n');

  if (hookName === 'SubagentStart') {
    event = 'activated';
  } else if (hookName === 'PermissionRequest') {
    event = 'permission_blocked';
    status = 'error';
  } else if (hookName === 'Stop') {
    event = 'completed';
    status = 'idle';
  }
  if (scopeReason) event = 'scope_redirected';
  else if (guidance.length) { event = 'supervision_applied'; status = 'running'; }
  if (scopeReason && hookData.tool_use_id && env.NERA_SCOPE_EVENTS_FILE) {
    try {
      fs.appendFileSync(env.NERA_SCOPE_EVENTS_FILE, JSON.stringify({ tool_use_id: hookData.tool_use_id, tool_name: toolName, scope_reason: scopeReason }) + '\n');
    } catch { /* The rejection still applies; runner will not assume provenance. */ }
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiToken) headers.Authorization = `Bearer ${apiToken}`;
  if (env.NERA_NODE_ID) headers['X-Nera-Node-Id'] = env.NERA_NODE_ID;

  const startedAt = Date.now();
  let responseStatus = null;
  let failure = '';
  try {
    const response = await fetchImpl(`${cloudUrl}/api/telemetry/ingest`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        task_id: taskId,
        passport_id: passportId,
        layer: 'execution',
        module: `claude-${toolName}`,
        event,
        status,
        payload: { hook: hookName, tool_name: hookData.tool_name || null,
          ...(hookData.tool_use_id ? { tool_use_id: hookData.tool_use_id } : {}),
          ...(scopeReason ? { scope_reason: scopeReason } : {}),
          ...(guidance.length ? { supervision_ids: guidance.map(item => item.id) } : {}),
          ...(hookData.tool_input ? { tool_summary: JSON.stringify(hookData.tool_input).slice(0, 800) } : {}) }
      }),
      signal: AbortSignal.timeout(1800)
    });
    responseStatus = response?.status ?? null;
  } catch (error) {
    failure = error?.name || 'request_failed';
    // Silent failure (under 2s) — never block Claude Code indefinitely
  } finally {
    if (env.NERA_HOOK_DIAGNOSTIC_FILE) {
      try {
        fs.appendFileSync(env.NERA_HOOK_DIAGNOSTIC_FILE, JSON.stringify({ task_id: taskId, hook: hookName, status: responseStatus, error: failure, duration_ms: Date.now() - startedAt }) + '\n');
      } catch {}
    }
  }
  if (scopeReason) return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: `Nera task guardrail (${scopeReason}): this irreversible or unrequested action is blocked. Do not retry it through another tool or wrapper. Continue the authorized work using safe alternatives and report any unavailable verification as unverified.`,
      ...(feedback ? { additionalContext: feedback } : {})
    }
  };
  if (feedback) {
    if (hookName === 'Stop') return { decision: 'block', reason: feedback };
    return { hookSpecificOutput: { hookEventName: hookName, additionalContext: feedback } };
  }
}

if (isDirectEntry(import.meta.url)) {
  reportClaudeHook().then(output => { if (output) process.stdout.write(JSON.stringify(output)); }).catch(() => {});
}
