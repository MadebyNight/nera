import { spawnSync } from 'node:child_process';

export function runL1Gate(l1WorkspaceDir, changeId, { openspecBin = 'openspec', spawnSyncImpl = spawnSync } = {}) {
  const res = spawnSyncImpl(openspecBin, ['validate', changeId, '--strict'], {
    cwd: l1WorkspaceDir,
    encoding: 'utf8',
    timeout: 30000
  });

  const rawOutput = `${res.stdout || ''}${res.stderr || ''}`.trim();
  if (res.error) {
    return {
      passed: false,
      unavailable: true,
      raw_output: `${rawOutput}\n${res.error.message}`.trim()
    };
  }
  return {
    passed: res.status === 0,
    raw_output: rawOutput || (res.status === 0 ? 'openspec validate passed' : `openspec exited with ${res.status}`)
  };
}
