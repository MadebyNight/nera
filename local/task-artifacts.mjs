import { spawnSync } from 'node:child_process';

const prefix = (value, limit) => Buffer.from(value || '').subarray(0, limit).toString('utf8').replace(/\uFFFD$/, '');
// Snapshot before cleanup, including committed changes and remaining tracked
// edits. An absent git repository is a normal host/cloud-light result.
export function captureTaskArtifacts(root, { baseCommit, testSummary = null, spawnSyncImpl = spawnSync } = {}) {
  const git = (args, maxBuffer = 256 * 1024) => spawnSyncImpl('git', ['--no-pager', ...args], {
    cwd: root, encoding: 'utf8', timeout: 5000, maxBuffer,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0' }
  });
  try {
    const commit = git(['rev-parse', '--verify', 'HEAD']);
    if (commit.status !== 0 || !/^[a-f0-9]{40,64}$/i.test(commit.stdout?.trim() || '')) return null;
    const base = /^[a-f0-9]{40,64}$/i.test(baseCommit || '') ? baseCommit : 'HEAD';
    const diff = git(['diff', '--no-ext-diff', '--no-textconv', base, '--'], 68 * 1024);
    const rawDiff = diff.stdout || '';
    return {
      branch: git(['symbolic-ref', '--short', 'HEAD']).stdout?.trim() || null,
      commit_sha: commit.stdout.trim(),
      changed_files: [...new Set([
        ...(git(['diff', '--name-only', '-z', base, '--']).stdout || '').split('\0'),
        ...(git(['ls-files', '--others', '--exclude-standard', '-z']).stdout || '').split('\0')
      ].filter(Boolean))],
      diff_stat: prefix(git(['diff', '--stat', base, '--']).stdout, 24 * 1024),
      diff_text: prefix(rawDiff, 64 * 1024),
      diff_truncated: Buffer.byteLength(rawDiff) > 64 * 1024 || diff.error?.code === 'ENOBUFS',
      test_summary: testSummary
    };
  } catch { return null; }
}
