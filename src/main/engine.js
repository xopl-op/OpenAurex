'use strict';

/**
 * OpenAurex desktop engine bridge.
 *
 * OpenAurex speaks to its bundled desktop-control core
 * (`runtime/engine/openaurex.exe`: screen vision + mouse/keyboard actions,
 * DeepSeek driven) over stdin/stdout with UTF-8 line parsing. No shell is
 * involved and the API key is only ever passed through the child process
 * environment.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { StringDecoder } = require('node:string_decoder');
const { EventEmitter } = require('node:events');
const { redact } = require('./config');

const ENGINE_EXE = 'openaurex.exe';

const ANSI_RE = /\u001B(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001B\\)|[@-Z\\-_])/g;

function stripAnsi(text) {
  return String(text == null ? '' : text).replace(ANSI_RE, '');
}

const BOOT_PREFIXES = [
  ['日志：', 'logPath'],
  ['模型：', 'model'],
  ['语音：', 'voice'],
  ['模式：', 'mode'],
  ['权限：', 'permission'],
  ['快捷键：', 'hotkeys'],
  ['麦克风：', 'microphone']
];

/**
 * Parse one stdout line from the engine. Mutates `info` when the line is a
 * boot field. Returns the matched boot field name, or null.
 */
function parseBootLine(text, info) {
  const s = String(text || '');
  if (!info || typeof info !== 'object') return null;
  const ver = s.match(/^[A-Za-z][\w.-]*\s+(\d+\.\d+(?:\.\d+)?)\b/);
  if (ver) {
    info.version = ver[1];
    return 'version';
  }
  for (const [prefix, field] of BOOT_PREFIXES) {
    if (s.startsWith(prefix)) {
      const rest = s.slice(prefix.length).trim();
      // `语音：` is used both by the boot banner ("语音：按住 F8 ...") and by voice
      // transcripts ("语音：打开计算器"). Only the banner line is a boot field, and
      // only before info.voice has been captured.
      if (field === 'voice') {
        if (!info.voice && /^(按住|直接说话)/.test(rest)) {
          info.voice = rest;
          return field;
        }
        return null;
      }
      info[field] = rest;
      return field;
    }
  }
  return null;
}

const ERROR_RE = /模型请求失败|请求失败|调用失败|无法识别|无法|失败|错误|异常|超时|拒绝|未检测到语音|录音过短|转写|unauthorized|authentication|error/i;
const META_RE = /^\s{1,}(?:\S+[：:]\s*)?.*(?:首个动作|共\s*\d|耗时|\d+(?:\.\d+)?\s*(?:ms|s|秒)\b|tokens?|[$¥]\s*\d)/i;

/**
 * Turn a raw engine line into a semantic console event kind.
 * Kinds: boot | echo | voice | system | action | meta | error | text
 */
function classifyLine(raw, info) {
  const text = stripAnsi(raw).replace(/\s+$/, '');
  if (!text.trim()) return { kind: 'empty', text: '' };
  const bootField = parseBootLine(text, info);
  if (bootField) return { kind: 'boot', text, field: bootField };
  if (text.startsWith('输入：')) return { kind: 'echo', text: text.slice(3).trim() };
  if (text.startsWith('语音：')) return { kind: 'voice', text: text.slice(3).trim() };
  if (text.startsWith('●')) return { kind: 'system', text: text.replace(/^●\s*/, '').trim() };
  if (text.startsWith('→')) return { kind: 'action', text: text.replace(/^→\s*/, '').trim() };
  if (META_RE.test(text)) return { kind: 'meta', text: text.trim() };
  if (ERROR_RE.test(text)) return { kind: 'error', text: text.trim() };
  return { kind: 'text', text: text.trim() };
}

function makeLineSplitter(onLine) {
  let rest = '';
  const decoder = new StringDecoder('utf8');
  const emit = (line) => {
    const cleaned = line.endsWith('\r') ? line.slice(0, -1) : line;
    if (cleaned.length) onLine(cleaned);
  };
  return {
    push(chunk) {
      rest += decoder.write(chunk);
      let idx;
      while ((idx = rest.indexOf('\n')) >= 0) {
        emit(rest.slice(0, idx));
        rest = rest.slice(idx + 1);
      }
    },
    flush() {
      rest += decoder.end();
      if (rest.length) emit(rest);
      rest = '';
    }
  };
}

function findEngineDir(candidates = []) {
  const list = [];
  for (const c of candidates) {
    if (!c) continue;
    const dir = /\.exe$/i.test(c) ? path.dirname(c) : c;
    list.push(dir);
  }
  for (const dir of list) {
    try {
      if (fs.existsSync(path.join(dir, ENGINE_EXE))) return dir;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

class DesktopEngine extends EventEmitter {
  constructor(options = {}) {
    super();
    this.configStore = options.configStore;
    this.runtimeDir = options.runtimeDir || null;
    this.logger = options.logger || (() => {});
    this.child = null;
    this.state = 'stopped';
    this.info = {};
    this.lastError = null;
    this.execute = false;
    this.ready = false;
    this.pendingEchoes = [];
    this.queue = [];
    this._readyTimer = null;
    this._stopping = false;
    this._runtime = null;
  }

  locate() {
    const dir = findEngineDir([this.runtimeDir]);
    if (!dir) return null;
    return { dir, exe: path.join(dir, ENGINE_EXE) };
  }

  getStatus() {
    const loc = this._runtime || this.locate();
    return {
      state: this.state,
      running: this.state === 'starting' || this.state === 'ready',
      ready: this.ready,
      execute: this.execute,
      pid: this.child ? this.child.pid : null,
      info: { ...this.info },
      lastError: this.lastError,
      runtimeDir: loc ? loc.dir : null,
      exists: !!loc
    };
  }

  _setState(state, extra = {}) {
    this.state = state;
    const status = { ...this.getStatus(), ...extra };
    this.emit('event', { type: 'status', status });
  }

  _emitEvent(ev) {
    this.emit('event', ev);
  }

  _clearTimers() {
    if (this._readyTimer) {
      clearTimeout(this._readyTimer);
      this._readyTimer = null;
    }
  }

  _markReady() {
    if (this.ready) return;
    this.ready = true;
    this._clearTimers();
    this._setState('ready');
    this._flushQueue();
  }

  _flushQueue() {
    if (!this.child || !this.child.stdin || !this.child.stdin.writable) return;
    const items = this.queue.splice(0);
    for (const text of items) {
      try {
        this.pendingEchoes.push(text);
        if (this.pendingEchoes.length > 24) this.pendingEchoes.shift();
        this.child.stdin.write(text + '\n');
      } catch (err) {
        this.pendingEchoes.pop();
        this.lastError = '发送到引擎失败：' + err.message;
        this._emitEvent({ type: 'line', kind: 'error', text: this.lastError });
      }
    }
  }

  _handleRawLine(raw) {
    const line = stripAnsi(raw).replace(/\s+$/, '');
    if (!line.trim()) return;
    const infoBefore = JSON.stringify(this.info);
    const evt = classifyLine(line, this.info);
    if (evt.kind === 'boot') {
      if (JSON.stringify(this.info) !== infoBefore) {
        // Boot lines never carry the API key, but redact defensively.
        const key = this.configStore ? this.configStore.getApiKey() : '';
        evt.text = redact(evt.text, key);
        this._emitEvent({ type: 'line', kind: 'boot', text: evt.text, field: evt.field, info: { ...this.info } });
        this._emitEvent({ type: 'status', status: this.getStatus() });
      }
      return;
    }
    if (evt.kind === 'voice') {
      const key = this.configStore ? this.configStore.getApiKey() : '';
      const text = redact(evt.text, key);
      if (text) this._emitEvent({ type: 'voice', text });
      return;
    }
    if (evt.kind === 'echo') {
      const key = this.configStore ? this.configStore.getApiKey() : '';
      const text = redact(evt.text, key);
      const idx = this.pendingEchoes.findIndex((x) => x.trim() === text.trim());
      if (idx >= 0) {
        this.pendingEchoes.splice(idx, 1);
        this._emitEvent({ type: 'echo', text, external: false });
      } else {
        this.pendingEchoes.length = 0;
        this._emitEvent({ type: 'echo', text, external: true });
        this._emitEvent({ type: 'user', text, external: true });
      }
      return;
    }
    const key = this.configStore ? this.configStore.getApiKey() : '';
    evt.text = redact(evt.text, key);
    if (evt.kind === 'system' && /已开始/.test(evt.text)) {
      this.lastError = null;
      this._markReady();
    }
    if (evt.kind === 'error') this.lastError = evt.text.slice(0, 500);
    this._emitEvent({ type: 'line', kind: evt.kind, text: evt.text });
  }

  async start(options = {}) {
    if (this.state === 'starting' || this.state === 'ready') {
      if (typeof options.execute === 'boolean' && options.execute !== this.execute) {
        await this.restart({ execute: options.execute });
      }
      return { ok: true, status: this.getStatus() };
    }
    const loc = this.locate();
    if (!loc) {
      this.state = 'error';
      this.lastError = '未找到 OpenAurex 引擎（openaurex.exe）。请确认 runtime/engine 完整。';
      this._setState('error');
      return { ok: false, error: this.lastError, status: this.getStatus() };
    }
    this._runtime = loc;
    const cfg = this.configStore ? this.configStore.get() : {};
    this.execute = typeof options.execute === 'boolean' ? options.execute : cfg.engineExecute !== false;
    this.ready = false;
    this.lastError = null;
    this.info = {};
    this.queue = [];
    this.pendingEchoes = [];
    this._stopping = false;

    const args = ['run'];
    if (this.execute) args.push('--execute');
    const key = this.configStore ? this.configStore.getApiKey() : '';
    const altKey = this.configStore && typeof this.configStore.getOpenaiKey === 'function' ? this.configStore.getOpenaiKey() : '';
    const env = { ...process.env, NO_COLOR: '1' };
    // The engine reads keys from its own environment; keep both providers explicit.
    env.DEEPSEEK_API_KEY = key || '';
    env.OPENAI_API_KEY = altKey || '';

    let child;
    try {
      child = spawn(loc.exe, args, {
        cwd: loc.dir,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env
      });
    } catch (err) {
      this.state = 'error';
      this.lastError = '启动引擎失败：' + err.message;
      this._setState('error');
      return { ok: false, error: this.lastError, status: this.getStatus() };
    }
    this.child = child;
    this._setState('starting');
    this.logger('info', 'engine.spawned', { pid: child.pid, execute: this.execute, dir: loc.dir });

    const splitter = makeLineSplitter((line) => this._handleRawLine(line));
    if (child.stdout) child.stdout.on('data', (chunk) => splitter.push(chunk));
    if (child.stderr) child.stderr.on('data', (chunk) => splitter.push(chunk));
    if (child.stdin) {
      child.stdin.on('error', () => {
        /* EPIPE after the engine exits is expected; state is handled on exit */
      });
    }

    const readyFallback = setTimeout(() => {
      if (this.child === child && this.state === 'starting') this._markReady();
    }, 4500);
    if (readyFallback.unref) readyFallback.unref();
    this._readyTimer = readyFallback;

    child.on('error', (err) => {
      if (this.child !== child) return;
      this.lastError = '引擎进程错误：' + err.message;
      this._clearTimers();
      this._setState('error');
      this.logger('error', 'engine.spawn_error', { error: err.message });
    });

    child.on('exit', (code, signal) => {
      splitter.flush();
      if (this.child !== child) return;
      this.child = null;
      this._clearTimers();
      this.ready = false;
      this.queue = [];
      this.pendingEchoes = [];
      const wasStopping = this._stopping;
      this._stopping = false;
      this.state = 'stopped';
      if (!wasStopping && code !== 0) {
        this.lastError = `引擎意外退出（代码 ${code == null ? '未知' : code}${signal ? '，' + signal : ''}）`;
      }
      this._emitEvent({ type: 'status', status: this.getStatus() });
      if (!wasStopping) {
        this._emitEvent({
          type: 'line',
          kind: code === 0 ? 'system' : 'error',
          text: code === 0 ? '桌面引擎已结束。' : `桌面引擎已退出（代码 ${code == null ? '未知' : code}）。`
        });
      }
      this.logger('info', 'engine.exit', { code, signal, manual: wasStopping });
    });

    return { ok: true, status: this.getStatus() };
  }

  async stop() {
    const child = this._detachChild();
    if (!child) {
      this._stopping = false;
      if (this.state !== 'stopped') this._setState('stopped');
      return { ok: true, status: this.getStatus() };
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    this.state = 'stopped';
    this._emitEvent({ type: 'status', status: this.getStatus() });
    return { ok: true, status: this.getStatus() };
  }

  /** Synchronous best-effort termination for app shutdown hooks. */
  killSync() {
    const child = this._detachChild();
    if (child) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    this._stopping = true;
    this.state = 'stopped';
  }

  _detachChild() {
    const child = this.child;
    this._clearTimers();
    this._stopping = true;
    this.child = null;
    this.ready = false;
    this.queue = [];
    this.pendingEchoes = [];
    return child;
  }

  async restart(options = {}) {
    await this.stop();
    return this.start(options);
  }

  /** Drop pending instructions on barge-in without killing the active atomic step. */
  clearQueue() {
    const dropped = this.queue.length;
    this.queue = [];
    this.pendingEchoes = [];
    if (dropped) this._emitEvent({ type: 'line', kind: 'system', text: `打断纠偏：已丢弃 ${dropped} 条排队指令` });
    return dropped;
  }

  async send(text) {
    const t = String(text == null ? '' : text).trim();
    if (!t) return { ok: false, error: '内容为空' };
    if (!this.child || this.state === 'stopped' || this.state === 'error') {
      const started = await this.start({ execute: this.configStore ? this.configStore.get().engineExecute : undefined });
      if (!started.ok) return { ok: false, error: started.error || '引擎未运行' };
    }
    const child = this.child;
    if (!child || !child.stdin || !child.stdin.writable) {
      return { ok: false, error: '引擎输入通道不可用，请重启引擎。' };
    }
    if (this.ready) {
      try {
        this.pendingEchoes.push(t);
        if (this.pendingEchoes.length > 24) this.pendingEchoes.shift();
        child.stdin.write(t + '\n');
        return { ok: true, queued: false };
      } catch (err) {
        return { ok: false, error: '发送失败：' + err.message };
      }
    }
    this.queue.push(t);
    return { ok: true, queued: true };
  }
}

module.exports = {
  DesktopEngine,
  ENGINE_EXE,
  stripAnsi,
  parseBootLine,
  classifyLine,
  makeLineSplitter,
  findEngineDir
};
