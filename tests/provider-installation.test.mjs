import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { configureMistralVibe, MISTRAL_LOCAL_PATH, MISTRAL_METER_HEADER } from '../gateway/configure-mistral-vibe.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nera-provider-install-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, 'config'), sourceDir = path.join(root, 'source');
  fs.mkdirSync(configDir);
  fs.mkdirSync(sourceDir);
  const source = { 'index.mjs': 'export default {};\n', 'src/acp/runtime.mjs': 'export const fixture = true;\n', LICENSE: 'Fixture MIT license\n' };
  const files = {};
  for (const [name, text] of Object.entries(source)) {
    fs.mkdirSync(path.dirname(path.join(sourceDir, name)), { recursive: true });
    fs.writeFileSync(path.join(sourceDir, name), text);
    files[name] = crypto.createHash('sha256').update(text).digest('hex');
  }
  fs.writeFileSync(path.join(sourceDir, 'nera-release.json'), JSON.stringify({ version: 'fixture-release', files }));
  const spec = 'github:SammySnake-d/magpie-mistral-code';
  const plugins = { plugins: [{ spec: 'fixture/other', options: { keep: 'yes' } }, { spec, off: true, options: { engine: 'auto', fixtureSecret: 'unchanged' } }],
    prefer: { 'mistral-vibe': spec, other: 'fixture/other' }, config: { keep: true } };
  const providers = { providers: [{ id: 'other', apiKey: 'fixture-other-key', replyHeaders: ['X-Other'] },
    { id: 'mistral-vibe', apiKey: 'fixture-provider-key', replyHeaders: ['X-Existing'], models: [{ id: 'fixture-model' }] }] };
  const write = (name, value) => fs.writeFileSync(path.join(configDir, name), JSON.stringify(value, null, 2) + '\n');
  const read = name => JSON.parse(fs.readFileSync(path.join(configDir, name), 'utf8'));
  write('plugins.json', plugins); write('providers.json', providers);
  return { root, configDir, sourceDir, source, plugins, providers, read, write };
}

test('provider installation preserves accounts, options, disabled state and unrelated plugins', t => {
  const f = fixture(t);
  const result = configureMistralVibe(f);
  assert.equal(result.configured, true);
  assert.deepEqual(f.read('plugins.json'), { ...f.plugins,
    plugins: [f.plugins.plugins[0], { ...f.plugins.plugins[1], spec: MISTRAL_LOCAL_PATH }],
    prefer: { 'mistral-vibe': MISTRAL_LOCAL_PATH, other: 'fixture/other' } });
  assert.deepEqual(f.read('providers.json'), { ...f.providers,
    providers: [f.providers.providers[0], { ...f.providers.providers[1], replyHeaders: ['X-Existing', MISTRAL_METER_HEADER], passHeaders: [MISTRAL_METER_HEADER] }] });
  for (const [name, text] of Object.entries(f.source)) {
    assert.equal(fs.readFileSync(path.join(f.configDir, 'nera-plugins/mistral-vibe', name), 'utf8'), text);
  }
  assert.equal(fs.readlinkSync(path.join(f.configDir, 'nera-plugins/mistral-vibe/node_modules')), '../../plugins/node_modules');
});

test('the next boot applies the same provider once and preserves a case-insensitive reply header', t => {
  const f = fixture(t);
  f.providers.providers[1].replyHeaders = ['x-nera-metering-id', 'X-Existing'];
  f.providers.providers[1].passHeaders = ['x-nera-metering-id', 'X-Request-Keep'];
  f.write('providers.json', f.providers);
  configureMistralVibe(f);
  const before = fs.readFileSync(path.join(f.configDir, 'plugins.json'), 'utf8');
  assert.equal(configureMistralVibe(f).changed, false);
  assert.equal(fs.readFileSync(path.join(f.configDir, 'plugins.json'), 'utf8'), before);
  assert.deepEqual(f.read('providers.json').providers[1].replyHeaders, ['x-nera-metering-id', 'X-Existing']);
  assert.deepEqual(f.read('providers.json').providers[1].passHeaders, ['x-nera-metering-id', 'X-Request-Keep']);
});

test('a release with altered bytes is rejected before replacing provider code or configuration', t => {
  const f = fixture(t);
  const beforePlugins = fs.readFileSync(path.join(f.configDir, 'plugins.json'), 'utf8');
  const beforeProviders = fs.readFileSync(path.join(f.configDir, 'providers.json'), 'utf8');
  fs.writeFileSync(path.join(f.sourceDir, 'src/acp/runtime.mjs'), 'unexpected content');
  assert.throws(() => configureMistralVibe(f), /hash mismatch/);
  assert.equal(fs.readFileSync(path.join(f.configDir, 'plugins.json'), 'utf8'), beforePlugins);
  assert.equal(fs.readFileSync(path.join(f.configDir, 'providers.json'), 'utf8'), beforeProviders);
  assert.equal(fs.existsSync(path.join(f.configDir, 'nera-plugins')), false);
});

test('an installation that removed the provider keeps its current plugin choices', t => {
  const f = fixture(t);
  f.plugins.plugins.splice(1, 1);
  f.write('plugins.json', f.plugins);
  const before = fs.readFileSync(path.join(f.configDir, 'plugins.json'), 'utf8');
  assert.deepEqual(configureMistralVibe(f), { configured: false, reason: 'not_installed' });
  assert.equal(fs.readFileSync(path.join(f.configDir, 'plugins.json'), 'utf8'), before);
  assert.equal(fs.existsSync(path.join(f.configDir, 'nera-plugins')), false);
});
