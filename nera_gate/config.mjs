import os from 'node:os';
import path from 'node:path';

export function loadGateConfig(env = process.env) {
  return {
    githubToken: env.GITHUB_TOKEN || '',
    neraTasksRepo: env.NERA_TASKS_REPO || 'MadebyNight/nera-tasks',
    openspecBin: env.OPENSPEC_BIN || 'openspec',
    magpieBin: env.MAGPIE_BIN || 'magpie',
    magpieUrl: env.MAGPIE_URL || 'http://127.0.0.1:3425',
    magpieKey: env.MAGPIE_CLIENT_KEY || '',
    l2Model: env.NERA_GATE_L2_MODEL || 'group/coding-heavy',
    workspaceDir: env.WORKSPACE_DIR || path.join(os.tmpdir(), 'nera-gate-workspace'),
    stateFile: env.NERA_GATE_STATE_FILE || path.join(os.tmpdir(), 'nera-gate-workspace', 'gate-state.json'),
    smtpHost: env.SMTP_HOST || '',
    smtpPort: Number(env.SMTP_PORT || 587),
    smtpUser: env.SMTP_USER || '',
    smtpPass: env.SMTP_PASS || '',
    notifyToEmail: env.NOTIFY_TO_EMAIL || ''
  };
}
