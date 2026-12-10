import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('开工入口在独立运行现场仅写后台检查并保留历史记录', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-start-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const engine = path.join(root, 'engine'), site = path.join(root, 'site');
  fs.mkdirSync(path.join(engine, 'tools'), { recursive: true });
  fs.mkdirSync(site);
  for (const file of ['nera-start.mjs', 'workday.mjs', 'runtime-paths.mjs', 'automation-health.mjs', 'nera-runtime.json']) {
    fs.copyFileSync(fileURLToPath(new URL('./' + file, import.meta.url)), path.join(engine, 'tools', file));
  }
  fs.writeFileSync(path.join(engine, '.nera-workspace'), site);
  fs.writeFileSync(path.join(site, '.machine'), 'local-test');
  const fixture = path.join(site, 'fixture.json');
  fs.writeFileSync(fixture, JSON.stringify({automations: [], tasks: {open: [], scanned: 0}}));
  const env = { ...process.env };
  delete env.AGENT_MEMORY_WORKSPACE;
  assert.equal(spawnSync('git', ['init', '--quiet'], {cwd: site}).status, 0);
  const r = spawnSync(process.execPath, [path.join(engine, 'tools', 'nera-start.mjs'), '--fixture', fixture, '--json'], {cwd: site, env, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).complete, true);
  assert.equal('desk' in JSON.parse(r.stdout), false);
  const end = spawnSync(process.execPath, [path.join(engine, 'tools', 'workday.mjs'), 'end'], {cwd: site, env});
  assert.equal(end.status, 0);
  const state = JSON.parse(fs.readFileSync(path.join(site, 'machines/local-test/local/workday.json')));
  assert.equal(state.start, state.end);
  assert.equal(fs.existsSync(path.join(engine, 'machines')), false);
  assert.equal(fs.existsSync(path.join(site, 'machines/local-test/local/desk')), false);
});
