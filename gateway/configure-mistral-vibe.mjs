import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const MISTRAL_LOCAL_PATH = '/config/magpie/nera-plugins/mistral-vibe';
export const MISTRAL_METER_HEADER = 'X-Nera-Metering-Id';

function atomic(file, bytes) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function isMistralSpec(spec, localPath) {
  return spec === localPath || spec === '@solary/magpie-mistral-vibe' ||
    /^@solary\/magpie-mistral-vibe@/.test(spec || '') ||
    /(?:SammySnake-d|MadebyNight)\/magpie-mistral-code(?:\.git)?(?:#.*)?$/i.test(spec || '');
}

/** Prepare the existing provider before Magpie starts, preserving every unrelated setting. */
export function configureMistralVibe({ configDir, sourceDir = path.join(here, 'providers/mistral-vibe'),
  localPath = MISTRAL_LOCAL_PATH } = {}) {
  if (!configDir) throw new Error('Magpie config directory is required');
  const pluginsFile = path.join(configDir, 'plugins.json');
  const providersFile = path.join(configDir, 'providers.json');
  if (!fs.existsSync(pluginsFile) || !fs.existsSync(providersFile)) return { configured: false, reason: 'not_installed' };
  const plugins = JSON.parse(fs.readFileSync(pluginsFile, 'utf8'));
  const providers = JSON.parse(fs.readFileSync(providersFile, 'utf8'));
  const entries = (plugins.plugins || []).filter(entry => isMistralSpec(entry.spec, localPath));
  const records = (providers.providers || []).filter(provider => provider.id === 'mistral-vibe');
  if (!entries.length || !records.length) return { configured: false, reason: 'not_installed' };
  if (entries.length !== 1 || records.length !== 1) throw new Error('Ambiguous Mistral Vibe provider configuration');

  const manifestFile = path.join(sourceDir, 'nera-release.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const files = Object.entries(manifest.files || {});
  if (!files.length || !manifest.files['index.mjs'] || !manifest.files['src/acp/runtime.mjs'] || !manifest.files['LICENSE']) {
    throw new Error('Mistral Vibe release manifest is incomplete');
  }
  const verified = files.map(([name, expected]) => {
    if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) throw new Error('Invalid provider release path');
    const bytes = fs.readFileSync(path.join(sourceDir, name));
    if (crypto.createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Provider release hash mismatch: ' + name);
    return [name, bytes];
  });

  const destination = path.join(configDir, 'nera-plugins/mistral-vibe');
  for (const [name, bytes] of verified) atomic(path.join(destination, name), bytes);
  atomic(path.join(destination, 'nera-release.json'), fs.readFileSync(manifestFile));
  // Bun uses Magpie's wrapped fetch; keep the existing optional Node dependencies available too.
  const modules = path.join(destination, 'node_modules');
  if (!fs.existsSync(modules)) {
    try { fs.symlinkSync('../../plugins/node_modules', modules, 'dir'); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  fs.mkdirSync(path.join(configDir, 'nera-metering/cancel'), { recursive: true, mode: 0o700 });

  const previousSpec = entries[0].spec;
  entries[0].spec = localPath;
  for (const [provider, spec] of Object.entries(plugins.prefer || {})) {
    if (spec === previousSpec) plugins.prefer[provider] = localPath;
  }
  const replyHeaders = Array.isArray(records[0].replyHeaders) ? records[0].replyHeaders : [];
  if (!replyHeaders.some(name => name.toLowerCase() === MISTRAL_METER_HEADER.toLowerCase())) replyHeaders.push(MISTRAL_METER_HEADER);
  records[0].replyHeaders = replyHeaders;
  const passHeaders = Array.isArray(records[0].passHeaders) ? records[0].passHeaders : [];
  if (!passHeaders.some(name => name.toLowerCase() === MISTRAL_METER_HEADER.toLowerCase())) passHeaders.push(MISTRAL_METER_HEADER);
  records[0].passHeaders = passHeaders;
  const saveChanged = (file, value) => {
    const bytes = JSON.stringify(value, null, 2) + '\n';
    if (fs.readFileSync(file, 'utf8') === bytes) return false;
    atomic(file, bytes);
    return true;
  };
  const pluginsChanged = saveChanged(pluginsFile, plugins);
  const providersChanged = saveChanged(providersFile, providers);
  const changed = pluginsChanged || providersChanged;
  return { configured: true, changed: Boolean(changed), version: manifest.version,
    sourceFiles: verified.length, pluginPath: localPath, meteringHeader: MISTRAL_METER_HEADER };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(configureMistralVibe({ configDir: process.argv[2] || '/run/nera-magpie/config/magpie' })));
}
