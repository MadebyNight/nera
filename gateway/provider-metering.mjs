import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_PROVIDER_METERING_DIR = '/run/nera-magpie/config/magpie/nera-metering';
export const PROVIDER_METERING_SOURCE = 'mistral-vibe-acp';

function invalid(reason, detail = '') {
  const code = 'provider_metering_' + reason;
  return Object.assign(new Error(code + (detail ? ': ' + detail : '')), { code });
}

export function providerMeteringReceiptPath(directory, meteringId) {
  if (typeof meteringId !== 'string'
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(meteringId)) {
    throw invalid('invalid_id');
  }
  return path.join(directory, meteringId + '.json');
}

export function isAcpSessionId(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

function validateReceiptIdentity(receipt, meteringId) {
  providerMeteringReceiptPath('.', meteringId);
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) throw invalid('invalid_receipt');
  if (receipt.version !== 1) throw invalid('invalid_version');
  if (receipt.metering_id !== meteringId) throw invalid('id_mismatch');
  if (receipt.source !== PROVIDER_METERING_SOURCE) throw invalid('invalid_source');
  if (!['running', 'completed', 'error'].includes(receipt.status)) throw invalid('invalid_status');
  if (!isAcpSessionId(receipt.acp_session_id) && !(receipt.acp_session_id === null && receipt.no_model_call === true)) throw invalid('invalid_session');
  if (typeof receipt.available !== 'boolean') throw invalid('invalid_availability');
  if (receipt.acp_session_ids && (!Array.isArray(receipt.acp_session_ids) || !receipt.acp_session_ids.every(isAcpSessionId))) throw invalid('invalid_sessions');
  if (receipt.attempt_ids && (!Array.isArray(receipt.attempt_ids) || !receipt.attempt_ids.every(id => {
    try { providerMeteringReceiptPath('.', id); return true; } catch { return false; }
  }))) throw invalid('invalid_attempt_ids');
  if (receipt.status === 'running' && (receipt.available !== false || receipt.reason !== 'request_inflight')) {
    throw invalid('invalid_running_receipt');
  }
  if (receipt.available === false) {
    if (typeof receipt.reason !== 'string' || !receipt.reason.trim()) throw invalid('missing_reason');
  }
  if (Object.hasOwn(receipt, 'context_tokens')
    && (!Number.isSafeInteger(receipt.context_tokens) || receipt.context_tokens < 0)) throw invalid('invalid_context_tokens');
}

export function validateProviderMeteringReceipt(receipt, meteringId) {
  validateReceiptIdentity(receipt, meteringId);
  if (receipt.status === 'running') throw invalid('request_inflight');
  if (receipt.available === false) throw invalid('unavailable', receipt.reason);
  const counters = ['prompt_tokens', 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'total_tokens'];
  for (const key of counters) {
    if (!Number.isSafeInteger(receipt[key]) || receipt[key] < 0) throw invalid('invalid_' + key);
  }
  if (receipt.prompt_tokens !== receipt.input_tokens + receipt.cache_read_input_tokens) throw invalid('prompt_mismatch');
  if (receipt.total_tokens !== receipt.input_tokens + receipt.output_tokens) throw invalid('total_mismatch');
  if (receipt.no_model_call && counters.some(key => receipt[key] !== 0)) throw invalid('initialization_has_usage');
  return Object.fromEntries([
    ['version', 1], ['metering_id', meteringId], ['source', PROVIDER_METERING_SOURCE],
    ['acp_session_id', receipt.acp_session_id], ['status', receipt.status], ['available', true],
    ...(receipt.no_model_call ? [['no_model_call', true]] : []),
    ...(receipt.acp_session_ids ? [['acp_session_ids', receipt.acp_session_ids]] : []),
    ...(receipt.attempt_ids ? [['attempt_ids', receipt.attempt_ids]] : []),
    ...counters.map(key => [key, receipt[key]]),
    ...(Object.hasOwn(receipt, 'context_tokens') ? [['context_tokens', receipt.context_tokens]] : [])
  ]);
}

function readReceipt(directory, meteringId) {
  const filename = providerMeteringReceiptPath(directory, meteringId);
  const attempts = path.join(directory, 'requests', meteringId);
  if (fs.existsSync(attempts)) {
    const records = fs.readdirSync(attempts).filter(name => name.endsWith('.json')).sort().map(name => {
      const id = name.slice(0, -5);
      providerMeteringReceiptPath(directory, id);
      let value;
      try { value = JSON.parse(fs.readFileSync(path.join(attempts, name), 'utf8')); }
      catch { throw invalid('invalid_attempt_receipt'); }
      validateReceiptIdentity(value, id);
      if (value.available) validateProviderMeteringReceipt(value, id);
      return value;
    }).sort((a, b) => (a.started_at || 0) - (b.started_at || 0));
    if (!records.length) throw invalid('receipt_missing');
    const running = records.some(receipt => receipt.status === 'running');
    const available = !running && records.every(receipt => receipt.available);
    const value = {
      version: 1, metering_id: meteringId, source: PROVIDER_METERING_SOURCE,
      acp_session_id: records.findLast(receipt => isAcpSessionId(receipt.acp_session_id))?.acp_session_id || null,
      acp_session_ids: [...new Set(records.map(receipt => receipt.acp_session_id).filter(isAcpSessionId))],
      ...(records.every(receipt => receipt.no_model_call) ? { no_model_call: true } : {}),
      attempt_ids: records.map(receipt => receipt.metering_id),
      status: running ? 'running' : records.some(receipt => receipt.status === 'completed') ? 'completed' : 'error',
      available,
      ...(!available ? { reason: running ? 'request_inflight' : 'attempt_usage_unavailable' } : {}),
      ...(Object.hasOwn(records.at(-1), 'context_tokens') ? { context_tokens: records.at(-1).context_tokens } : {})
    };
    if (available) for (const key of ['prompt_tokens','input_tokens','output_tokens','cache_read_input_tokens','total_tokens']) value[key] = records.reduce((sum, receipt) => sum + receipt[key], 0);
    return value;
  }
  let text;
  try { text = fs.readFileSync(filename, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT') throw invalid('receipt_missing');
    throw invalid('receipt_read_failed', error.code);
  }
  let receipt;
  try { receipt = JSON.parse(text); }
  catch { throw invalid('invalid_json'); }
  return receipt;
}

export function readProviderMeteringReceipt(directory, meteringId) {
  return validateProviderMeteringReceipt(readReceipt(directory, meteringId), meteringId);
}

export function readProviderSessionReceipt(directory, meteringId) {
  const receipt = readReceipt(directory, meteringId);
  validateReceiptIdentity(receipt, meteringId);
  if (receipt.available) return validateProviderMeteringReceipt(receipt, meteringId);
  return { version: 1, metering_id: meteringId, source: PROVIDER_METERING_SOURCE,
    acp_session_id: receipt.acp_session_id, status: receipt.status, available: false, reason: receipt.reason,
    ...(receipt.no_model_call ? { no_model_call: true } : {}),
    ...(receipt.acp_session_ids ? { acp_session_ids: receipt.acp_session_ids } : {}),
    ...(receipt.attempt_ids ? { attempt_ids: receipt.attempt_ids } : {}),
    ...(Object.hasOwn(receipt, 'context_tokens') ? { context_tokens: receipt.context_tokens } : {}) };
}

export function writeAtomicJson(filename, value, mode = 0o600) {
  const temporary = filename + '.' + crypto.randomUUID() + '.tmp';
  const fd = fs.openSync(temporary, 'wx', mode);
  try {
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, JSON.stringify(value));
    fs.fsyncSync(fd);
  }
  finally { fs.closeSync(fd); }
  fs.renameSync(temporary, filename);
}

export function writeProviderCancelMarker(directory, record) {
  if (!isAcpSessionId(record.acp_session_id)) throw invalid('invalid_session');
  const cancelDir = path.join(directory, 'cancel');
  fs.mkdirSync(cancelDir, { recursive: true, mode: 0o755 });
  writeAtomicJson(path.join(cancelDir, record.acp_session_id + '.json'), {
    version: 1, acp_session_id: record.acp_session_id, reason: 'passport_terminal',
    passport_id: record.passport_id, task_id: record.task_id
  }, 0o644);
}

export function removeProviderMeteringReceipt(directory, meteringId) {
  const filename = providerMeteringReceiptPath(directory, meteringId);
  const attempts = path.join(directory, 'requests', meteringId);
  if (fs.existsSync(attempts)) {
    for (const name of fs.readdirSync(attempts).filter(name => name.endsWith('.json'))) {
      const attemptFile = providerMeteringReceiptPath(directory, name.slice(0, -5));
      try { fs.unlinkSync(attemptFile); } catch (error) { if (error.code !== 'ENOENT') throw error; }
      try { fs.unlinkSync(path.join(attempts, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    try { fs.rmdirSync(attempts); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) throw error; }
  }
  try { fs.unlinkSync(filename); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
