'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  ConfigStore,
  parseEnvFile,
  maskKey,
  redact,
  defaultImportFiles,
  sanitizeMicrophone,
  sanitizeShortcut,
  normalizeBaseUrl,
  PROVIDER_DEFAULTS
} = require('../src/main/config');
const { stripAnsi, parseBootLine, classifyLine, makeLineSplitter, findEngineDir } = require('../src/main/engine');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeVault() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('ENC::' + s, 'utf8'),
    decryptString: (b) => b.toString('utf8').replace(/^ENC::/, '')
  };
}

test('config keeps DeepSeek and OpenAI keys encrypted and separate from settings', () => {
  const dir = tmpDir('openaurex-cfg-');
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      provider: 'openai',
      model: 'gpt-6.1-terra',
      baseUrl: 'https://gateway.example/v1',
      engineExecute: false,
      microphone: '  USB\nMic  ',
      temperature: 0.6
    }),
    'utf8'
  );
  const store = new ConfigStore({ userDataDir: dir, safeStorage: fakeVault(), env: {}, importFiles: [] });
  assert.equal(store.getApiKey(), '');
  assert.equal(store.getOpenaiKey(), '');
  assert.equal(store.get().provider, 'openai');
  assert.equal(store.get().model, 'gpt-6.1-terra');
  assert.equal(store.get().baseUrl, 'https://gateway.example/v1');
  assert.equal(store.get().engineExecute, false);
  assert.equal(store.get().microphone, 'USB Mic');
  assert.equal(store.get().temperature, undefined, 'obsolete chat settings are dropped');

  const res = store.update({ apiKey: 'sk-deepseek-secret-1234', openaiKey: 'sk-openai-secret-5678', engineExecute: true });
  assert.equal(res.keyChanged, true);
  assert.equal(res.openaiKeyChanged, true);
  assert.equal(res.config.hasApiKey, true);
  assert.equal(res.config.hasOpenaiKey, true);
  assert.equal(res.config.keyMasked, maskKey('sk-deepseek-secret-1234'));
  assert.equal(res.config.openaiKeyMasked, maskKey('sk-openai-secret-5678'));
  assert.equal(res.config.keyStorageMode, 'encrypted');
  assert.equal(res.config.openaiKeyStorageMode, 'encrypted');
  assert.equal(res.config.providerLabel, 'OpenAI 兼容');

  const settingsRaw = fs.readFileSync(path.join(dir, 'settings.json'), 'utf8');
  assert.ok(!settingsRaw.includes('deepseek-secret'));
  assert.ok(!settingsRaw.includes('openai-secret'));
  assert.ok(!('apiKey' in JSON.parse(settingsRaw)));
  assert.ok(!('openaiKey' in JSON.parse(settingsRaw)));
  const secretA = fs.readFileSync(path.join(dir, 'secret.dat'), 'utf8');
  const secretB = fs.readFileSync(path.join(dir, 'secret-openai.dat'), 'utf8');
  assert.ok(!secretA.includes('deepseek-secret') && JSON.parse(secretA).enc);
  assert.ok(!secretB.includes('openai-secret') && JSON.parse(secretB).enc);

  const reloaded = new ConfigStore({ userDataDir: dir, safeStorage: fakeVault(), env: {}, importFiles: [] });
  assert.equal(reloaded.publicConfig().keyStorageMode, 'encrypted');
  assert.equal(reloaded.getApiKey(), 'sk-deepseek-secret-1234');
  assert.equal(reloaded.getOpenaiKey(), 'sk-openai-secret-5678');
  assert.equal(reloaded.get().provider, 'openai');

  const cleared = reloaded.update({ clearApiKey: true, clearOpenaiKey: true });
  assert.equal(cleared.keyChanged, true);
  assert.equal(cleared.openaiKeyChanged, true);
  assert.equal(cleared.config.hasApiKey, false);
  assert.equal(cleared.config.hasOpenaiKey, false);
  assert.equal(fs.existsSync(path.join(dir, 'secret.dat')), false);
  assert.equal(fs.existsSync(path.join(dir, 'secret-openai.dat')), false);
});

test('switching provider picks that provider defaults unless model/baseUrl are supplied', () => {
  const dir = tmpDir('openaurex-cfg-');
  const store = new ConfigStore({ userDataDir: dir, safeStorage: null, env: {}, importFiles: [] });
  assert.equal(store.get().provider, 'deepseek');
  assert.equal(store.get().model, PROVIDER_DEFAULTS.deepseek.model);
  assert.equal(store.get().baseUrl, PROVIDER_DEFAULTS.deepseek.baseUrl);

  const toOpenai = store.update({ provider: 'openai' });
  assert.equal(toOpenai.config.provider, 'openai');
  assert.equal(toOpenai.config.model, 'gpt-6.1-terra');
  assert.equal(toOpenai.config.baseUrl, 'https://api.openai.com/v1');
  assert.ok(toOpenai.changed.includes('provider') && toOpenai.changed.includes('model') && toOpenai.changed.includes('baseUrl'));

  const custom = store.update({ provider: 'openai', model: 'my-model', baseUrl: 'gateway.example/v1/' });
  assert.equal(custom.config.model, 'my-model');
  assert.equal(custom.config.baseUrl, 'https://gateway.example/v1');

  const back = store.update({ provider: 'deepseek' });
  assert.equal(back.config.model, 'deepseek-flash');
  assert.equal(back.config.baseUrl, 'https://api.deepseek.com');

  const bad = store.update({ provider: 'unknown-provider', baseUrl: 'ftp://nope' });
  assert.equal(bad.config.provider, 'deepseek');
  assert.equal(bad.config.baseUrl, 'https://api.deepseek.com');
});

test('config imports DeepSeek and OpenAI keys from env or .env on first run', () => {
  const envFile = path.join(tmpDir('openaurex-env-'), '.env');
  fs.writeFileSync(envFile, '# comment\nDEEPSEEK_API_KEY="sk-from-openaurex-env"\nOTHER=1\n', 'utf8');
  assert.equal(parseEnvFile(envFile, 'DEEPSEEK_API_KEY'), 'sk-from-openaurex-env');
  assert.equal(parseEnvFile(envFile, 'OPENAI_API_KEY'), '');

  const store = new ConfigStore({ userDataDir: tmpDir('openaurex-cfg-'), safeStorage: null, env: {}, importFiles: [envFile] });
  assert.equal(store.getApiKey(), 'sk-from-openaurex-env');
  assert.equal(store.publicConfig().keySource, 'openaurex-env');
  assert.equal(store.getOpenaiKey(), '');

  const fromEnv = new ConfigStore({
    userDataDir: tmpDir('openaurex-cfg-'),
    safeStorage: null,
    env: { DEEPSEEK_API_KEY: 'sk-from-process-env', OPENAI_API_KEY: 'sk-openai-from-env' },
    importFiles: []
  });
  assert.equal(fromEnv.getApiKey(), 'sk-from-process-env');
  assert.equal(fromEnv.getOpenaiKey(), 'sk-openai-from-env');
  assert.equal(fromEnv.publicConfig().keySource, 'env');
  assert.equal(fromEnv.publicConfig().openaiKeySource, 'env');
});

test('helpers mask keys, redact secrets, normalize URLs and sanitize text', () => {
  assert.equal(maskKey('sk-1234567890abcdef'), 'sk-••••••cdef');
  assert.equal(maskKey(''), '');
  assert.equal(redact('oops sk-abcdefghijklmnop and secret', 'secret'), 'oops sk-*** and [REDACTED]');
  assert.equal(sanitizeMicrophone('  USB2.0\tDevice\n '), 'USB2.0 Device');
  assert.equal(sanitizeShortcut('Control+Alt+Space'), 'Control+Alt+Space');
  assert.equal(sanitizeShortcut('bad\nshortcut'), '', 'shortcuts with line breaks fall back to default');
  assert.equal(sanitizeShortcut(''), '');
  assert.equal(normalizeBaseUrl('https://api.deepseek.com/v1/', 'https://api.deepseek.com'), 'https://api.deepseek.com/v1');
  assert.equal(normalizeBaseUrl('ftp://bad', 'https://api.deepseek.com'), 'https://api.deepseek.com');
  assert.equal(normalizeBaseUrl('', 'https://api.openai.com/v1'), 'https://api.openai.com/v1');
  assert.equal(normalizeBaseUrl('api.deepseek.com/', 'x'), 'https://api.deepseek.com');
});

test('defaultImportFiles covers the OpenAurex user location', () => {
  const files = defaultImportFiles('C:\\Users\\demo', { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' });
  assert.ok(Array.isArray(files) && files.length >= 1);
  assert.ok(files.some((f) => f.endsWith(path.join('.openaurex', '.env'))));
});

test('engine line parser handles voice transcripts, boot fields, ANSI and chunk boundaries', () => {
  const info = {};
  assert.equal(parseBootLine('模型：deepseek / deepseek-flash（effort low）', info), 'model');
  assert.equal(parseBootLine('OpenAurex 0.1.0', info), 'version');
  assert.equal(parseBootLine('语音：按住 F8，deepseek asr；也可在终端输入', info), 'voice');
  assert.equal(parseBootLine('语音：打开计算器', info), null, 'transcripts are not boot lines');

  assert.equal(stripAnsi('\u001b[32m绿色\u001b[0m'), '绿色');
  assert.deepEqual(classifyLine('语音：打开计算器', info), { kind: 'voice', text: '打开计算器' });
  assert.deepEqual(classifyLine('输入：打开记事本', info), { kind: 'echo', text: '打开记事本' });
  assert.equal(classifyLine('● 已开始，按住 F8 说话', info).kind, 'system');
  assert.deepEqual(classifyLine('→ 点击 312,88', info), { kind: 'action', text: '点击 312,88' });
  assert.equal(classifyLine('！未检测到语音，请检查麦克风', info).kind, 'error');
  assert.equal(classifyLine('转写失败：请求超时', info).kind, 'error');
  assert.equal(classifyLine('  首个动作：1.2s · 共 2 步', info).kind, 'meta');
  assert.equal(classifyLine('普通输出行', info).kind, 'text');

  const lines = [];
  const splitter = makeLineSplitter((l) => lines.push(l));
  const buf = Buffer.from('语音：打开记事本\r\n第二行：中文\n第三行没有换行', 'utf8');
  for (let i = 0; i < buf.length; i++) splitter.push(buf.subarray(i, i + 1));
  splitter.flush();
  assert.deepEqual(lines, ['语音：打开记事本', '第二行：中文', '第三行没有换行']);
});

test('OpenAurex engine runtime is present and locatable in the project', () => {
  const runtimeDir = path.join(__dirname, '..', 'runtime', 'engine');
  assert.ok(fs.existsSync(path.join(runtimeDir, 'openaurex.exe')));
  assert.ok(fs.existsSync(path.join(runtimeDir, 'settings.toml')));
  assert.ok(fs.existsSync(path.join(runtimeDir, 'prompts', 'deepseek', 'system.md')));
  assert.ok(fs.existsSync(path.join(runtimeDir, 'prompts', 'openai', 'system.md')));
  const dir = findEngineDir([runtimeDir]);
  assert.equal(path.resolve(dir), path.resolve(runtimeDir));
});
