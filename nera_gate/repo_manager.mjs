import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function getRepoCacheDir(workspaceDir, targetRepo) {
  const safeName = String(targetRepo).replace('/', '__');
  return path.join(workspaceDir, 'repos', safeName);
}

export function syncRepoCache(parsedSpec, config, { spawnSyncImpl = spawnSync, skipGit = false } = {}) {
  const repoDir = getRepoCacheDir(config.workspaceDir, parsedSpec.target_repo);
  fs.mkdirSync(path.dirname(repoDir), { recursive: true });

  if (!skipGit) {
    const token = config.githubToken || '';
    // Credentials are passed through Git's environment-only extraheader so the
    // token never appears in the clone URL, argv, remote config or error text.
    const gitEnv = {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_COUNT: token ? '1' : '0',
      ...(token ? {
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
        GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64')
      } : {})
    };
    const redact = text => token ? String(text || '').split(token).join('***') : String(text || '');
    const repoUrl = `https://github.com/${parsedSpec.target_repo}.git`;

    if (!fs.existsSync(path.join(repoDir, '.git'))) {
      let cloneRes;
      if (parsedSpec.base_branch) {
        cloneRes = spawnSyncImpl(
          'git',
          ['clone', '--depth', '1', '--branch', parsedSpec.base_branch, repoUrl, repoDir],
          { encoding: 'utf8', timeout: 60000, env: gitEnv }
        );
      } else {
        cloneRes = spawnSyncImpl(
          'git',
          ['clone', '--depth', '1', repoUrl, repoDir],
          { encoding: 'utf8', timeout: 60000, env: gitEnv }
        );
      }
      if (cloneRes.status !== 0) {
        throw new Error(`git clone failed: ${redact(cloneRes.stderr || cloneRes.stdout)}`);
      }
    } else {
      let fetchRes;
      if (parsedSpec.base_branch) {
        fetchRes = spawnSyncImpl(
          'git',
          ['fetch', 'origin', parsedSpec.base_branch, '--depth', '1'],
          { cwd: repoDir, encoding: 'utf8', timeout: 30000, env: gitEnv }
        );
      } else {
        fetchRes = spawnSyncImpl(
          'git',
          ['fetch', 'origin', 'HEAD', '--depth', '1'],
          { cwd: repoDir, encoding: 'utf8', timeout: 30000, env: gitEnv }
        );
      }
      if (fetchRes.status !== 0) {
        throw new Error(`git fetch failed: ${redact(fetchRes.stderr || fetchRes.stdout)}`);
      }
      const resetRes = spawnSyncImpl(
        'git',
        ['reset', '--hard', 'FETCH_HEAD'],
        { cwd: repoDir, encoding: 'utf8', timeout: 15000, env: gitEnv }
      );
      if (resetRes.status !== 0) {
        throw new Error(`git reset failed: ${redact(resetRes.stderr || resetRes.stdout)}`);
      }
    }
  }
  return repoDir;
}

export function stageSpecFiles(repoDir, parsedSpec) {
  const changeDir = path.join(repoDir, 'openspec', 'changes', parsedSpec.change_id);
  fs.rmSync(changeDir, { recursive: true, force: true });
  fs.mkdirSync(changeDir, { recursive: true });
  fs.writeFileSync(path.join(changeDir, 'proposal.md'), parsedSpec.proposal_md, 'utf8');

  for (const [mod, content] of Object.entries(parsedSpec.deltas)) {
    const specDir = path.join(changeDir, 'specs', mod);
    fs.mkdirSync(specDir, { recursive: true });
    fs.writeFileSync(path.join(specDir, 'spec.md'), content, 'utf8');
  }

  return { repoDir, changeDir };
}

export function syncAndStageSpec(parsedSpec, config, opts = {}) {
  const repoDir = syncRepoCache(parsedSpec, config, opts);
  return stageSpecFiles(repoDir, parsedSpec);
}

export function stageSpecToTempWorkspace(parsedSpec, { baseDir } = {}) {
  const parentDir = baseDir ? path.join(baseDir, 'l1-tmp') : fs.mkdtempSync(path.join(os.tmpdir(), 'nera-gate-l1-'));
  fs.mkdirSync(parentDir, { recursive: true });
  const l1Dir = baseDir ? fs.mkdtempSync(path.join(parentDir, 'ws-')) : parentDir;

  // Initialize minimal OpenSpec workspace structure
  fs.mkdirSync(path.join(l1Dir, 'openspec', 'specs'), { recursive: true });
  const { changeDir } = stageSpecFiles(l1Dir, parsedSpec);
  return { l1Dir, changeDir };
}

export function cleanupTempWorkspace(l1Dir) {
  if (l1Dir) {
    fs.rmSync(l1Dir, { recursive: true, force: true });
  }
}

export function cleanupStagedSpec(repoDir, changeId) {
  const changeDir = path.join(repoDir, 'openspec', 'changes', changeId);
  fs.rmSync(changeDir, { recursive: true, force: true });
}

export function archiveMergedSpec(repoDir, changeId, { openspecBin = 'openspec', spawnSyncImpl = spawnSync } = {}) {
  const res = spawnSyncImpl(openspecBin, ['archive', changeId, '--yes'], {
    cwd: repoDir,
    encoding: 'utf8',
    timeout: 30000
  });
  return {
    ok: res.status === 0,
    output: `${res.stdout || ''}${res.stderr || ''}`.trim()
  };
}
