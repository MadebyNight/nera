import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

test('the npm test preload removes inherited service defaults before fixture modules load', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-test-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const statusFile = path.join(root, 'real-node-status.json');
  const outboxFile = path.join(root, 'real-node-outbox.json');
  fs.writeFileSync(statusFile, 'real-status-sentinel');
  fs.writeFileSync(outboxFile, 'real-outbox-sentinel');
  const result = spawnSync(process.execPath, ['--import', new URL('../tools/test-env.mjs', import.meta.url).href, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { createLocalDaemon } from ${JSON.stringify(new URL('../local/daemon.mjs', import.meta.url).href)};
    for (const key of ['NERA_LOCAL_STATUS_FILE','NERA_LOCAL_OUTBOX_FILE','NERA_NODE_DIR','NERA_NODE_ID','NERA_API_TOKEN','ANTHROPIC_AUTH_TOKEN']) assert.equal(process.env[key], undefined, key);
    assert.equal(process.env.KEEP_FIXTURE_VARIABLE, 'retained');
    const daemon = createLocalDaemon({ runnerFactory: () => { throw Error('no dispatch'); } });
    daemon.stop();
    process.stdout.write('isolated');
  `], { encoding: 'utf8', timeout: 5000, env: { ...process.env,
    NERA_LOCAL_STATUS_FILE: statusFile, NERA_LOCAL_OUTBOX_FILE: outboxFile,
    NERA_NODE_DIR: root, NERA_NODE_ID: 'real-node-sentinel', NERA_API_TOKEN: 'fixture-inherited-token',
    ANTHROPIC_AUTH_TOKEN: 'fixture-inherited-model-token', KEEP_FIXTURE_VARIABLE: 'retained'
  } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'isolated');
  assert.equal(fs.readFileSync(statusFile, 'utf8'), 'real-status-sentinel');
  assert.equal(fs.readFileSync(outboxFile, 'utf8'), 'real-outbox-sentinel');
});
