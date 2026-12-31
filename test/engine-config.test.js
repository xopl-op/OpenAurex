'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { syncEngineSettings } = require('../src/main/engine-config');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openaurex-engine-'));
}

const SAMPLE = [
  '[model]',
  'provider = "deepseek"',
  '',
  '[provider.deepseek]',
  'model = "deepseek-flash"           # keep comment',
  'effort = "low"',
  'live = ""',
  'url = "https://api.deepseek.com"',
  'key_env = "DEEPSEEK_API_KEY"',
  'transcribe = "deepseek"',
  '',
  '[provider.openai]',
  'model = "gpt-6.1-terra"',
  'effort = "none"',
  'tier = "fast"',
  'live = "gpt-live-1.2"',
  'url = "https://api.openai.com/v1"',
  'key_env = "OPENAI_API_KEY"',
  'transcribe = "openai"',
  '',
  '[transcribe.deepseek]',
  'usd_per_hour = 0.058',
  '',
  '[audio]',
  'microphone = ""',
  '',
  '[session]',
  'ask_first = true'
].join('\n');

function writeSample() {
  const dir = tempDir();
  const file = path.join(dir, 'settings.toml');
  fs.writeFileSync(file, SAMPLE, 'utf8');
  return { dir, file };
}

function section(text, name) {
  const start = text.indexOf(`[${name}]`);
  assert.ok(start >= 0, `section ${name} exists`);
  const rest = text.slice(start + name.length + 2);
  const next = rest.search(/\n\[[^\]]+\]/);
  return next < 0 ? rest : rest.slice(0, next);
}

test('deepseek mode: local ASR proxy, effort none, keeps other settings', () => {
  const { dir, file } = writeSample();
  const res = syncEngineSettings(dir, {
    asrUrl: 'http://127.0.0.1:17862',
    provider: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    microphone: 'USB "Mic"'
  });
  assert.equal(res.ok, true);
  assert.equal(res.changed, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(section(text, 'model'), /provider = "deepseek"/);
  const ds = section(text, 'provider.deepseek');
  assert.match(ds, /model = "deepseek-flash"/);
  assert.match(ds, /effort = "none"/);
  assert.match(ds, /transcribe = "deepseek"/);
  assert.match(ds, /key_env = "DEEPSEEK_API_KEY"/);
  assert.match(ds, /url = "https:\/\/api\.deepseek\.com"/);
  assert.match(ds, /live = ""/);
  const oa = section(text, 'provider.openai');
  assert.match(oa, /transcribe = "deepseek"/, 'OpenAI provider still uses DeepSeek ASR');
  assert.match(oa, /key_env = "OPENAI_API_KEY"/);
  assert.match(oa, /tier = "fast"/, 'untouched OpenAI settings survive');
  const tr = section(text, 'transcribe.deepseek');
  assert.match(tr, /url = "http:\/\/127\.0\.0\.1:17862"/);
  assert.match(tr, /key_env = "DEEPSEEK_API_KEY"/);
  assert.match(tr, /usd_per_hour = 0\.058/);
  assert.match(section(text, 'audio'), /microphone = "USB \\"Mic\\""/);
  assert.match(section(text, 'session'), /ask_first = true/);

  const again = syncEngineSettings(dir, {
    asrUrl: 'http://127.0.0.1:17862',
    provider: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    microphone: 'USB "Mic"'
  });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false, 'sync is idempotent');
  assert.equal(fs.readFileSync(file, 'utf8'), text);
});

test('openai mode: selects provider.openai endpoint/model while speech stays on DeepSeek ASR', () => {
  const { dir, file } = writeSample();
  const res = syncEngineSettings(dir, {
    asrUrl: 'http://127.0.0.1:17862',
    provider: 'openai',
    model: 'gpt-6.1-terra',
    baseUrl: 'https://gateway.example/v1',
    microphone: ''
  });
  assert.equal(res.ok, true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(section(text, 'model'), /provider = "openai"/);
  const oa = section(text, 'provider.openai');
  assert.match(oa, /model = "gpt-6\.1-terra"/);
  assert.match(oa, /url = "https:\/\/gateway\.example\/v1"/);
  assert.match(oa, /effort = "none"/);
  assert.match(oa, /transcribe = "deepseek"/);
  assert.match(oa, /key_env = "OPENAI_API_KEY"/);
  assert.match(oa, /live = ""/);
  const tr = section(text, 'transcribe.deepseek');
  assert.match(tr, /url = "http:\/\/127\.0\.0\.1:17862"/);
  assert.match(tr, /key_env = "DEEPSEEK_API_KEY"/);
  // DeepSeek text model section was not overwritten with OpenAI's endpoint.
  assert.match(section(text, 'provider.deepseek'), /url = "https:\/\/api\.deepseek\.com"/);
  assert.match(section(text, 'provider.deepseek'), /effort = "none"/);
});

test('adds missing sections and keeps BOM / CRLF style', () => {
  const dir = tempDir();
  const file = path.join(dir, 'settings.toml');
  fs.writeFileSync(file, '\uFEFF[provider.deepseek]\r\nurl = "https://api.deepseek.com"\r\n\r\n[audio]\r\nmicrophone = ""\r\n', 'utf8');
  const res = syncEngineSettings(dir, {
    asrUrl: 'http://127.0.0.1:17870',
    provider: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com'
  });
  assert.equal(res.ok, true);
  const raw = fs.readFileSync(file, 'utf8');
  assert.equal(raw.charCodeAt(0), 0xfeff, 'BOM is preserved');
  assert.ok(raw.includes('\r\n'));
  assert.ok(!/[^\r]\n/.test(raw), 'line endings stay CRLF');
  assert.match(raw, /\[model\]\r\nprovider = "deepseek"/);
  assert.match(raw, /\[transcribe\.deepseek\]\r\n[^[]*url = "http:\/\/127\.0\.0\.1:17870"/);
  assert.match(raw, /\[provider\.openai\][\s\S]*transcribe = "deepseek"/);
});

test('missing settings.toml is reported without throwing', () => {
  const res = syncEngineSettings(path.join(tempDir(), 'missing'), { asrUrl: 'http://127.0.0.1:1' });
  assert.equal(res.ok, false);
  assert.equal(res.changed, false);
  assert.match(res.error, /settings\.toml/);
});
