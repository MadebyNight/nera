import fs from 'node:fs/promises';
import path from 'node:path';
import { gitRead, queryRepository, validateRepoQuery } from '../local/repo-query.mjs';

export function canonicalRepo(value) {
  const match = typeof value === 'string' && value.match(/^(?:https:\/\/github\.com\/)?([\w-]+)\/([\w.-]+?)(?:\.git)?\/?$/i);
  if (!match || ['.', '..'].includes(match[2])) throw new Error('invalid_target_repo');
  return match[1] + '/' + match[2];
}
export function createRepoCache({ cacheDir, getToken = async () => '', nowFn = Date.now, git = gitRead } = {}) {
  const states = new Map();
  async function query(operation, input) {
    const args = validateRepoQuery(operation, input);
    const repo = canonicalRepo(args.target_repo);
    const key = repo.toLowerCase(), ref = args.ref || 'HEAD';
    let state = states.get(key);
    if (!state) { state = { lastFetch: -Infinity, tail: Promise.resolve(), refs: new Map() }; states.set(key, state); }
    const next = state.tail.catch(() => {}).then(async () => {
      const root = path.join(cacheDir, key);
      await fs.mkdir(root, { recursive: true });
      const realCache = await fs.realpath(cacheDir), realRoot = await fs.realpath(root);
      if (!realRoot.startsWith(realCache + path.sep)) throw new Error('repo_cache_path_forbidden');
      if (nowFn() - state.lastFetch >= 60000) {
        state.lastFetch = nowFn();
        const token = await getToken(repo);
        const options = { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: token ? '1' : '0',
          ...(token ? { GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
            GIT_CONFIG_VALUE_0: 'AUTHORIZATION: basic ' + Buffer.from('x-access-token:' + token).toString('base64') } : {}) } };
        await git(root, ['init', '--bare']);
        // Repository URLs are constructed solely from a validated owner/name.
        await git(root, ['fetch', '--depth=1', '--no-tags', 'https://github.com/' + repo + '.git', 'HEAD', ...(ref === 'HEAD' ? [] : [ref]),
          '+refs/heads/*:refs/remotes/origin/*'], options);
        state.refs.clear();
        state.refs.set('HEAD', (await git(root, ['rev-parse', 'FETCH_HEAD'])).trim());
        if (ref !== 'HEAD') {
          const fetched = (await fs.readFile(path.join(root, 'FETCH_HEAD'), 'utf8')).split('\n')[1]?.split('\t')[0];
          if (!/^[a-f0-9]{40,64}$/i.test(fetched || '')) throw new Error('repo_commit_unavailable');
          state.refs.set(ref, fetched);
        }
        state.lastFetch = nowFn();
      }
      let sha = state.refs.get(ref);
      if (!sha) {
        try { sha = (await git(root, ['rev-parse', '--verify', 'refs/remotes/origin/' + ref + '^{commit}'])).trim(); }
        catch { throw new Error('repo_ref_not_cached'); }
      }
      return { ...await queryRepository(root, operation, { ...args, ref: sha }), target_repo: repo };
    });
    state.tail = next;
    return next;
  }
  return { query };
}
