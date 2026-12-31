'use strict';

/**
 * Syncs the runtime/engine/settings.toml values OpenAurex owns:
 *   [model] provider                      -> deepseek (default) or openai
 *   [provider.deepseek] effort/url/model  -> none + DeepSeek-compatible endpoint
 *   [provider.openai] effort/url/model    -> none + OpenAI-compatible endpoint, ASR stays DeepSeek
 *   [transcribe.deepseek] url/key_env     -> local OpenAurex voice proxy + DEEPSEEK_API_KEY
 *   [audio] microphone                    -> optional preferred microphone
 * Everything else in the engine's settings is preserved.
 */

const fs = require('node:fs');
const path = require('node:path');

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tomlString(value) {
  return '"' + String(value == null ? '' : value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n\t]/g, ' ') + '"';
}

function setTomlValue(content, sectionName, key, value, format = tomlString) {
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const lines = content.split(/\r?\n/);
  const headerRe = new RegExp('^\\s*\\[' + escapeRegExp(sectionName) + '\\]\\s*(?:#.*)?$');
  const keyRe = new RegExp('^\\s*' + escapeRegExp(key) + '\\s*=');
  const nextSectionRe = /^\s*\[[^\]]+\]\s*(?:#.*)?$/;
  const lineValue = `${key} = ${format(value)}`;

  const start = lines.findIndex((line) => headerRe.test(line));
  if (start < 0) {
    while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
    if (lines.length) lines.push('');
    lines.push(`[${sectionName}]`, lineValue, '');
    return lines.join(eol);
  }

  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (nextSectionRe.test(lines[i])) {
      end = i;
      break;
    }
  }

  for (let i = start + 1; i < end; i++) {
    if (keyRe.test(lines[i])) {
      lines[i] = lineValue;
      return lines.join(eol);
    }
  }

  let insertAt = end;
  while (insertAt > start + 1 && lines[insertAt - 1].trim() === '') insertAt--;
  lines.splice(insertAt, 0, lineValue);
  return lines.join(eol);
}

const rawNumber = (n) => String(Math.round(Number(n)));

/** Token-efficiency defaults synced into settings.toml on every startup. */
const TOKEN_BUDGET = Object.freeze({
  hedge_ms: 2500,   // fewer speculative duplicate model requests
  max_parallel: 2,  // cap concurrent in-flight requests while speaking
  small_height: 480, // smaller screenshot -> fewer image tokens
  jpeg_quality: 78,
  keep_tokens: { deepseek: 9000, openai: 14000 }
});

/**
 * @param {string} runtimeDir directory containing the engine's settings.toml
 * @param {{asrUrl?:string, provider?:'deepseek'|'openai', model?:string, baseUrl?:string, microphone?:string}} options
 */
function syncEngineSettings(runtimeDir, options = {}) {
  const file = path.join(runtimeDir, 'settings.toml');
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return { ok: false, changed: false, file, error: 'settings.toml 不存在：' + err.message };
  }
  const hasBom = raw.charCodeAt(0) === 0xfeff;
  let text = hasBom ? raw.slice(1) : raw;
  const before = text;

  const provider = options.provider === 'openai' ? 'openai' : 'deepseek';
  if (options.provider) text = setTomlValue(text, 'model', 'provider', provider);

  text = setTomlValue(text, 'model', 'hedge_ms', TOKEN_BUDGET.hedge_ms, rawNumber);
  text = setTomlValue(text, 'model', 'max_parallel', TOKEN_BUDGET.max_parallel, rawNumber);
  text = setTomlValue(text, 'provider.deepseek', 'keep_tokens', TOKEN_BUDGET.keep_tokens.deepseek, rawNumber);
  text = setTomlValue(text, 'provider.openai', 'keep_tokens', TOKEN_BUDGET.keep_tokens.openai, rawNumber);
  text = setTomlValue(text, 'provider.openai', 'small_height', TOKEN_BUDGET.small_height, rawNumber);
  text = setTomlValue(text, 'screen', 'jpeg_quality', TOKEN_BUDGET.jpeg_quality, rawNumber);

  // Voice input always uses DeepSeek ASR through the local proxy, whichever model is selected.
  text = setTomlValue(text, 'transcribe.deepseek', 'key_env', 'DEEPSEEK_API_KEY');
  if (options.asrUrl) text = setTomlValue(text, 'transcribe.deepseek', 'url', options.asrUrl);

  text = setTomlValue(text, 'provider.deepseek', 'effort', 'none');
  text = setTomlValue(text, 'provider.deepseek', 'transcribe', 'deepseek');
  text = setTomlValue(text, 'provider.deepseek', 'key_env', 'DEEPSEEK_API_KEY');
  text = setTomlValue(text, 'provider.deepseek', 'live', '');
  if (provider === 'deepseek') {
    if (options.model) text = setTomlValue(text, 'provider.deepseek', 'model', options.model);
    if (options.baseUrl) text = setTomlValue(text, 'provider.deepseek', 'url', options.baseUrl);
  }

  text = setTomlValue(text, 'provider.openai', 'effort', 'none');
  text = setTomlValue(text, 'provider.openai', 'transcribe', 'deepseek');
  text = setTomlValue(text, 'provider.openai', 'key_env', 'OPENAI_API_KEY');
  text = setTomlValue(text, 'provider.openai', 'live', '');
  if (provider === 'openai') {
    if (options.model) text = setTomlValue(text, 'provider.openai', 'model', options.model);
    if (options.baseUrl) text = setTomlValue(text, 'provider.openai', 'url', options.baseUrl);
  }

  if (typeof options.microphone === 'string') text = setTomlValue(text, 'audio', 'microphone', options.microphone);

  const changed = text !== before;
  if (changed) {
    try {
      fs.writeFileSync(file, (hasBom ? '\uFEFF' : '') + text, 'utf8');
    } catch (err) {
      return { ok: false, changed: false, file, error: '无法写入 settings.toml：' + err.message };
    }
  }
  return { ok: true, changed, file };
}

module.exports = { syncEngineSettings, setTomlValue, tomlString, TOKEN_BUDGET };
