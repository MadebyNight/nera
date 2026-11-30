import lockfile from 'proper-lockfile';
import fs from 'node:fs';
import path from 'node:path';
import { REPO_ROOT } from './db.mjs';

export const DEFAULT_MEMORY_DIR = path.join(REPO_ROOT, 'memory');

/**
 * Acquire an exclusive directory lock on memory/ before any cloud Nera write.
 * Local workers are strictly forbidden from mutating memory/ directly.
 */
export async function withMemoryLock(fn, options = {}) {
  const memoryDir = options.memoryDir || DEFAULT_MEMORY_DIR;
  const callerRole = options.callerRole || 'cloud-nera';

  if (callerRole !== 'cloud-nera') {
    throw new Error(`Forbidden: callerRole "${callerRole}" cannot write to memory/. Only cloud-nera is permitted.`);
  }

  fs.mkdirSync(memoryDir, { recursive: true });

  const release = await lockfile.lock(memoryDir, {
    retries: {
      retries: options.retries ?? 8,
      minTimeout: options.minTimeout ?? 50,
      maxTimeout: options.maxTimeout ?? 500
    },
    stale: options.stale ?? 15000,
    realpath: false
  });

  try {
    return await fn();
  } finally {
    await release();
  }
}
