import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('干净安装与升级均写入同一个现场，清理旧入口并保留第三方 Hook', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera install '));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  const engine = path.join(root, 'engine'), site = path.join(root, '运行现场'), home = path.join(root, 'profile');
  const dir = path.join(engine, 'tools');
  fs.mkdirSync(dir, {recursive:true});
  for (const name of ['bootstrap.mjs', 'runtime-paths.mjs', 'nera-runtime.json', 'memory-index.mjs', 'memory-hook.mjs', 'memory-capture.mjs', 'memory-inbox.mjs', 'inbox-lock.mjs']) {
    fs.copyFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), path.join(dir, name));
  }
  fs.mkdirSync(path.join(engine, 'memory')); fs.writeFileSync(path.join(engine, 'memory/index.md'), '# 记忆\n');
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  delete env.AGENT_MEMORY_WORKSPACE;
  const run = (...args) => spawnSync(process.execPath, [path.join(dir, 'bootstrap.mjs'), ...args], {env, encoding:'utf8'});
  assert.equal(run('--workspace', site, '--machine', 'test').status, 0);
  assert.equal(fs.readFileSync(path.join(engine, '.nera-workspace'), 'utf8').trim(), site);
  assert.equal(fs.readFileSync(path.join(site, '.machine'), 'utf8').trim(), 'test');
  const file = path.join(home, '.codebuddy/settings.json');
  const cfg = JSON.parse(fs.readFileSync(file));
  const old = {type:'command', command:'node "/previous/tools/sync-automemory.mjs" --quiet'};
  const third = {type:'command', command:'custom-health'};
  cfg.hooks.Stop.unshift({hooks:[third,old]});
  cfg.hooks.PostToolUse = [{hooks:[{type:'command',command:'node "/previous/tools/desk.mjs" ensure'},third]}];
  fs.writeFileSync(file, JSON.stringify(cfg));
  assert.equal(run('--workspace', site, '--machine', 'test').status, 0);
  const current = JSON.parse(fs.readFileSync(file));
  assert.equal(current.hooks.Stop.flatMap(row=>row.hooks).filter(h=>h.command.includes('memory-capture.mjs')).length, 1);
  assert.ok(current.hooks.Stop.flatMap(row=>row.hooks).some(h=>h.command===third.command));
  assert.deepEqual(current.hooks.PostToolUse,[{hooks:[third]}]);
  assert.doesNotMatch(JSON.stringify(current), /sync-automemory|desk\.mjs/);
  const job = JSON.parse(run('--automation-plan').stdout).find(a => a.name === '记忆整理');
  assert.ok(job.precheck.includes(path.join(dir,'memory-inbox.mjs')));
  const inbox = path.join(root, 'inbox');
  fs.mkdirSync(inbox);
  fs.writeFileSync(path.join(inbox, '2026-11-12.jsonl'), JSON.stringify({at:'2026-11-12T00:00:00Z',ask:'测试'}) + '\n');
  const precheck = spawnSync(job.precheck, {shell:true, cwd:site, env:{...env, NERA_MEMORY_INBOX:inbox}, encoding:'utf8'});
  assert.equal(precheck.status, 0, precheck.stderr);
  assert.equal(JSON.parse(precheck.stdout).ready, true);
  assert.ok(job.createArgs.includes('path:' + fs.realpathSync(site)) || job.createArgs.includes('path:' + site));
  assert.equal(JSON.parse(run('--automation-plan').stdout).filter(a=>!a.optional).length,3);
});
