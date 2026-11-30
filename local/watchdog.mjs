import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWatchdog, DEFAULT_REPO_ROOT } from '../cloud/watchdog.mjs';
import { DEFAULT_STATUS_FILE } from './daemon.mjs';

function isDirectEntry(metaUrl) {
  if (!process.argv[1]) return false;
  return path.resolve(fileURLToPath(metaUrl)) === path.resolve(process.argv[1]);
}

export function createLocalWatchdog(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const statusFile = options.statusFile || process.env.NERA_LOCAL_STATUS_FILE || DEFAULT_STATUS_FILE;
  const maxHeartbeatAgeMs = options.maxHeartbeatAgeMs ?? 25000;

  return createWatchdog({
    ...options,
    repoRoot,
    entryScript: options.entryScript || path.join(repoRoot, 'local', 'daemon.mjs'),
    probeFn: options.probeFn || (async () => {
      if (!fs.existsSync(statusFile)) return false;
      try {
        const status = JSON.parse(fs.readFileSync(statusFile, 'utf8'));
        return Boolean(status.connected) && (Date.now() - (status.last_heartbeat_at || 0)) <= maxHeartbeatAgeMs;
      } catch {
        return false;
      }
    })
  });
}

if (isDirectEntry(import.meta.url)) {
  const wd = createLocalWatchdog();
  wd.deployAndVerify().then((res) => {
    console.log('[local-watchdog]', res);
  });
}
