'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const APP_NAME = 'OpenAurex';
const APP_VERSION = '2.3.0';
const MAKER = 'Aurex Technology';

const PROVIDERS = Object.freeze(['deepseek', 'openai']);
const PROVIDER_DEFAULTS = Object.freeze({
  deepseek: { label: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' },
  openai: { label: 'OpenAI 兼容', model: 'gpt-6.1-terra', baseUrl: 'https://api.openai.com/v1' }
});

const DEFAULTS = Object.freeze({
  provider: 'deepseek',
  model: 'deepseek-flash',
  baseUrl: 'https://api.deepseek.com',
  engineExecute: true,
  continuousVoice: true,
  microphone: '',
  islandShortcut: 'Control+Alt+Space'
});

function normalizeBaseUrl(value, fallback) {
  let s = String(value == null ? '' : value).trim();
  const fb = fallback || DEFAULTS.baseUrl;
  if (!s) return fb;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) && !/^https?:\/\//i.test(s)) return fb;
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return fb;
    if (!u.hostname) return fb;
    u.hash = '';
    u.search = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return fb;
  }
}

function sanitizeShortcut(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s || s.length > 48 || /[\r\n]/.test(s)) return '';
  return s;
}

function sanitizeMicrophone(value) {
  return String(value == null ? '' : value).replace(/[\r\n\t]/g, ' ').trim().slice(0, 80);
}

function parseEnvFile(file, name = 'DEEPSEEK_API_KEY') {
  try {
    const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    const re = new RegExp('^\\s*(?:export\\s+)?' + name + '\\s*=\\s*(.*)\\s*$');
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(re);
      if (!m) continue;
      let v = m[1].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      if (v) return v;
    }
  } catch {
    /* optional file */
  }
  return '';
}

function maskKey(key) {
  const s = String(key || '');
  if (!s) return '';
  if (s.length <= 8) return '••••' + s.slice(-2);
  return s.slice(0, 3) + '••••••' + s.slice(-4);
}

function redact(text, key) {
  let s = String(text == null ? '' : text);
  if (key) s = s.split(key).join('[REDACTED]');
  return s.replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***');
}

function defaultImportFiles(homeDir = os.homedir()) {
  const files = [];
  files.push(path.join(homeDir, '.openaurex', '.env'));
  return files;
}

class ConfigStore {
  constructor(options = {}) {
    this.dir = options.userDataDir;
    this.settingsFile = path.join(this.dir, 'settings.json');
    this.secretFile = path.join(this.dir, 'secret.dat');
    this.openaiSecretFile = path.join(this.dir, 'secret-openai.dat');
    this.safeStorage = options.safeStorage || null;
    this.env = options.env || process.env;
    this.importFiles = options.importFiles || defaultImportFiles(options.homeDir, this.env);
    this.logger = options.logger || (() => {});
    fs.mkdirSync(this.dir, { recursive: true });

    this.settings = { ...DEFAULTS };
    this.secret = '';
    this.keySource = 'none';
    this.keyStorageMode = 'none';
    this.openaiSecret = '';
    this.openaiKeySource = 'none';
    this.openaiKeyStorageMode = 'none';
    this.importWarning = '';
    this._load();
  }

  _readSecretFile(file) {
    try {
      if (!fs.existsSync(file)) return { key: '', source: 'none' };
      const box = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      if (box && box.enc && this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
        const key = this.safeStorage.decryptString(Buffer.from(box.enc, 'base64'));
        return { key: key || '', source: 'vault', encrypted: true };
      }
      if (box && box.fallback) {
        return {
          key: Buffer.from(box.fallback, 'base64').toString('utf8') || '',
          source: box.fallback_source || 'vault-basic',
          encrypted: false
        };
      }
    } catch (err) {
      this.logger('warn', 'config.secret_unreadable', { message: err.message });
    }
    return { key: '', source: 'none' };
  }

  _load() {
    let parsed = null;
    try {
      if (fs.existsSync(this.settingsFile)) {
        parsed = JSON.parse(fs.readFileSync(this.settingsFile, 'utf8').replace(/^\uFEFF/, ''));
      }
    } catch (err) {
      this.logger('warn', 'config.load_failed', { message: err.message });
    }
    if (parsed && typeof parsed === 'object') {
      const clean = {};
      for (const key of Object.keys(DEFAULTS)) {
        if (Object.prototype.hasOwnProperty.call(parsed, key)) clean[key] = parsed[key];
      }
      this.settings = this._sanitize({ ...DEFAULTS, ...clean });
    }

    const stored = this._readSecretFile(this.secretFile);
    this.secret = stored.key.trim();
    this.keySource = stored.key ? stored.source : 'none';
    this.keyStorageMode = stored.key
      ? stored.encrypted ? 'encrypted' : 'base64-fallback'
      : 'none';
    const storedAlt = this._readSecretFile(this.openaiSecretFile);
    this.openaiSecret = storedAlt.key.trim();
    this.openaiKeySource = storedAlt.key ? storedAlt.source : 'none';
    this.openaiKeyStorageMode = storedAlt.key
      ? storedAlt.encrypted ? 'encrypted' : 'base64-fallback'
      : 'none';

    // First run: import the DeepSeek key from env or a .env file once.
    if (!this.secret) {
      let imported = '';
      let source = '';
      if (this.env.DEEPSEEK_API_KEY && this.env.DEEPSEEK_API_KEY.trim()) {
        imported = this.env.DEEPSEEK_API_KEY.trim();
        source = 'env';
      }
      if (!imported) {
        for (const file of this.importFiles) {
          const found = parseEnvFile(file, 'DEEPSEEK_API_KEY');
          if (found) {
            imported = found;
            source = 'openaurex-env';
            this.importSourceFile = file;
            break;
          }
        }
      }
      if (imported) {
        this.secret = imported;
        this.keySource = source;
        try {
          this.keyStorageMode = this._writeSecret(this.secretFile, imported, source) ? 'encrypted' : 'base64-fallback';
        } catch (err) {
          this.importWarning = '无法写入本地密钥存储：' + err.message;
          this.logger('warn', 'config.secret_write_failed', { message: err.message });
        }
      }
    }

    if (!this.openaiSecret && this.env.OPENAI_API_KEY && this.env.OPENAI_API_KEY.trim()) {
      this.openaiSecret = this.env.OPENAI_API_KEY.trim();
      this.openaiKeySource = 'env';
      try {
        this.openaiKeyStorageMode = this._writeSecret(this.openaiSecretFile, this.openaiSecret, 'env') ? 'encrypted' : 'base64-fallback';
      } catch {
        /* ignore */
      }
    }
  }

  _writeSecret(file, key, source) {
    let box;
    let encrypted;
    if (this.safeStorage && this.safeStorage.isEncryptionAvailable()) {
      box = { v: 1, enc: this.safeStorage.encryptString(key).toString('base64'), updatedAt: new Date().toISOString() };
      encrypted = true;
    } else {
      box = {
        v: 1,
        fallback: Buffer.from(key, 'utf8').toString('base64'),
        fallback_source: source || 'vault-basic',
        updatedAt: new Date().toISOString()
      };
      encrypted = false;
    }
    fs.writeFileSync(file, JSON.stringify(box), { encoding: 'utf8', mode: 0o600 });
    if (!encrypted) {
      this.logger('warn', 'config.secret_unencrypted_fallback', {
        message: 'System safe storage is unavailable; API key is stored as base64 (not encrypted). Prefer a process environment variable on this machine.'
      });
    }
    return encrypted;
  }

  _sanitize(input) {
    const raw = { ...DEFAULTS, ...(input || {}) };
    const provider = PROVIDERS.includes(raw.provider) ? raw.provider : 'deepseek';
    const defs = PROVIDER_DEFAULTS[provider];
    const model = String(raw.model == null ? '' : raw.model).trim().slice(0, 80) || defs.model;
    return {
      provider,
      model,
      baseUrl: normalizeBaseUrl(raw.baseUrl, defs.baseUrl),
      engineExecute: raw.engineExecute !== false,
      continuousVoice: raw.continuousVoice !== false,
      microphone: sanitizeMicrophone(raw.microphone),
      islandShortcut: sanitizeShortcut(raw.islandShortcut) || DEFAULTS.islandShortcut
    };
  }

  _saveSettings() {
    const tmp = this.settingsFile + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), 'utf8');
    fs.renameSync(tmp, this.settingsFile);
  }

  getApiKey() {
    return this.secret;
  }

  getOpenaiKey() {
    return this.openaiSecret;
  }

  get() {
    return { ...this.settings };
  }

  publicConfig() {
    return {
      ...this.get(),
      hasApiKey: !!this.secret,
      keyMasked: maskKey(this.secret),
      keySource: this.keySource,
      keyStorageMode: this.keyStorageMode,
      hasOpenaiKey: !!this.openaiSecret,
      openaiKeyMasked: maskKey(this.openaiSecret),
      openaiKeySource: this.openaiKeySource,
      openaiKeyStorageMode: this.openaiKeyStorageMode,
      providerLabel: PROVIDER_DEFAULTS[this.settings.provider].label,
      importWarning: this.importWarning
    };
  }

  update(patch = {}) {
    const before = this.get();
    const prevKey = this.secret;
    const prevAlt = this.openaiSecret;
    const nextInput = { ...before };
    for (const key of Object.keys(DEFAULTS)) {
      if (Object.prototype.hasOwnProperty.call(patch, key)) nextInput[key] = patch[key];
    }
    // Switching provider without explicit model/baseUrl moves to that provider's defaults.
    if (patch.provider && patch.provider !== before.provider) {
      const defs = PROVIDER_DEFAULTS[PROVIDERS.includes(patch.provider) ? patch.provider : 'deepseek'];
      if (!Object.prototype.hasOwnProperty.call(patch, 'model')) nextInput.model = defs.model;
      if (!Object.prototype.hasOwnProperty.call(patch, 'baseUrl')) nextInput.baseUrl = defs.baseUrl;
    }
    this.settings = this._sanitize(nextInput);
    this._saveSettings();

    let keyChanged = false;
    if (patch.clearApiKey === true) {
      keyChanged = !!prevKey;
      this.secret = '';
      this.keySource = 'none';
      this.keyStorageMode = 'none';
      try {
        if (fs.existsSync(this.secretFile)) fs.unlinkSync(this.secretFile);
      } catch {
        /* ignore */
      }
    } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim() && patch.apiKey.trim() !== prevKey) {
      keyChanged = true;
      const next = patch.apiKey.trim();
      try {
        this.keyStorageMode = this._writeSecret(this.secretFile, next, 'manual') ? 'encrypted' : 'base64-fallback';
      } catch (err) {
        throw new Error('无法保存 API Key：' + err.message);
      }
      this.secret = next;
      this.keySource = 'manual';
    }

    let openaiKeyChanged = false;
    if (patch.clearOpenaiKey === true) {
      openaiKeyChanged = !!prevAlt;
      this.openaiSecret = '';
      this.openaiKeySource = 'none';
      this.openaiKeyStorageMode = 'none';
      try {
        if (fs.existsSync(this.openaiSecretFile)) fs.unlinkSync(this.openaiSecretFile);
      } catch {
        /* ignore */
      }
    } else if (typeof patch.openaiKey === 'string' && patch.openaiKey.trim() && patch.openaiKey.trim() !== prevAlt) {
      openaiKeyChanged = true;
      const next = patch.openaiKey.trim();
      try {
        this.openaiKeyStorageMode = this._writeSecret(this.openaiSecretFile, next, 'manual') ? 'encrypted' : 'base64-fallback';
      } catch (err) {
        throw new Error('无法保存 OpenAI Key：' + err.message);
      }
      this.openaiSecret = next;
      this.openaiKeySource = 'manual';
    }

    const after = this.get();
    const changed = new Set();
    for (const key of Object.keys(DEFAULTS)) if (before[key] !== after[key]) changed.add(key);
    if (keyChanged) changed.add('apiKey');
    if (openaiKeyChanged) changed.add('openaiKey');
    return { config: this.publicConfig(), changed: [...changed], keyChanged, openaiKeyChanged };
  }
}

module.exports = {
  APP_NAME,
  APP_VERSION,
  MAKER,
  PROVIDERS,
  PROVIDER_DEFAULTS,
  DEFAULTS,
  ConfigStore,
  defaultImportFiles,
  parseEnvFile,
  maskKey,
  redact,
  normalizeBaseUrl,
  sanitizeMicrophone,
  sanitizeShortcut
};
