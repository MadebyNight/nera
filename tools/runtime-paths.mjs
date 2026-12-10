import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const engineRoot = fileURLToPath(new URL('../', import.meta.url));

export function workspaceRoot(explicit, engine = engineRoot) {
  const selected = explicit || process.env.AGENT_MEMORY_WORKSPACE;
  if (selected) return path.resolve(selected);
  try {
    const pointer = fs.readFileSync(path.join(engine, '.nera-workspace'), 'utf8').trim();
    if (pointer) return path.resolve(engine, pointer);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return path.resolve(engine);
}

export function memoryInbox(engine = engineRoot) {
  return path.resolve(process.env.NERA_MEMORY_INBOX || path.join(engine, '.cache', 'memory-inbox'));
}
