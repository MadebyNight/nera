import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** SQLite supplies an OS-released cross-process lock for capture and JSONL rotation. */
export function withInboxLock(inbox, operation) {
  fs.mkdirSync(inbox, { recursive: true });
  const db = new DatabaseSync(path.join(inbox, '.archive-lock.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout=10000');
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally { db.close(); }
}
