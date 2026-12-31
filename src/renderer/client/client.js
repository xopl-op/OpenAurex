'use strict';

/* OpenAurex client — minimal voice + text desktop engine. */

const api = window.openaurex;
const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
const REDUCED_MOTION = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

const PROVIDER_DEFAULTS = {
  deepseek: { label: 'DeepSeek', model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' },
  openai: { label: 'OpenAI 兼容', model: 'gpt-6.1-terra', baseUrl: 'https://api.openai.com/v1' }
};

const state = {
  config: null,
  key: null,
  providerKey: null,
  engine: null,
  voice: null,
  duplex: null,
  duplexMic: null,
  duplexCtx: null,
  duplexCapture: false,
  listening: false,
  listenTimer: null,
  working: false,
  idleTimer: null,
  lastHeard: '',
  renderedHeard: '',
  lastAsr: null,
  lastAsrAt: 0,
  lastLog: null,
  logCount: 0,
  settingsOpen: false,
  savingKey: false,
  savingModel: false,
  uiProvider: 'deepseek'
};

let toastTimer = null;
let cmdComposing = false;

/* -------------------------------------------------------------------------- *
 * Helpers
 * -------------------------------------------------------------------------- */

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function makeIcon(id, extra = '') {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', ('ico ' + extra).trim());
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', '#i-' + id);
  svg.appendChild(use);
  return svg;
}

function showToast(text, ms = 1500) {
  const node = $('#toast');
  if (!node) return;
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), ms);
}

function shortText(s, max = 70) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function formatAsr(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  return n < 1000 ? Math.max(1, Math.round(n)) + ' ms' : (n / 1000).toFixed(2) + ' s';
}

function formatMs(ms) {
  const n = Number(ms);
  return Number.isFinite(n) ? Math.round(n) + ' ms' : '';
}

/** Organic, voice-like equalizer driven by rAF; CSS keyframes are the fallback. */
const waveRunner = (() => {
  let raf = 0;
  let target = null;
  let bars = [];
  let origin = 0;

  function frame(now) {
    if (!target) return;
    const t = (now - origin) / 1000;
    const n = bars.length;
    const mid = (n - 1) / 2;
    for (let i = 0; i < n; i++) {
      const center = 1 - Math.abs((i - mid) / (mid + 0.0001));
      const a = 0.5 + 0.5 * Math.sin(t * 9.5 + i * 1.35) * Math.cos(t * 3.7 + i * 0.62);
      const b = 0.5 + 0.5 * Math.sin(t * 15.3 - i * 0.9);
      const amp = 0.28 + 0.72 * center;
      const s = Math.min(1, Math.max(0.16, 0.2 + 0.8 * (0.55 * a + 0.45 * b) * amp));
      bars[i].style.setProperty('--s', s.toFixed(3));
    }
    raf = requestAnimationFrame(frame);
  }

  return {
    start(node) {
      if (!node || REDUCED_MOTION) return;
      if (target === node && raf) return;
      this.stop();
      target = node;
      bars = Array.from(node.children);
      node.classList.add('is-live');
      origin = performance.now();
      raf = requestAnimationFrame(frame);
    },
    stop() {
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      if (target) {
        target.classList.remove('is-live');
        for (const b of bars) b.style.removeProperty('--s');
      }
      target = null;
      bars = [];
    }
  };
})();

/* -------------------------------------------------------------------------- *
 * State
 * -------------------------------------------------------------------------- */

function applyState(payload) {
  if (!payload) return;
  if (payload.config) state.config = payload.config;
  if (payload.key) state.key = payload.key;
  if (payload.providerKey) state.providerKey = payload.providerKey;
  if (payload.engine) state.engine = payload.engine;
  if (payload.voice) state.voice = payload.voice;
  if (state.lastAsr && state.lastAsr.ok && state.lastHeard && state.lastAsr.text !== state.lastHeard) state.lastAsr = null;
  scheduleRenderAll();
}

function readiness() {
  const e = state.engine || { state: 'stopped' };
  const cfg = state.config || { provider: 'deepseek', engineExecute: true };
  const ds = state.key || { state: 'nokey' };
  const provider = cfg.provider === 'openai' ? 'openai' : 'deepseek';
  const pk = provider === 'openai' ? state.providerKey || { state: 'nokey' } : ds;

  let block = null;
  if (e.state === 'starting') block = { dot: 'warn', text: '引擎启动中' };
  else if (e.state === 'stopped') block = { dot: '', text: '引擎已停止' };
  else if (e.state === 'error') block = { dot: 'err', text: shortText(e.lastError || '引擎异常', 48) };
  else if (ds.state === 'nokey') block = { dot: 'err', text: '未配置 DeepSeek API Key' };
  else if (ds.state === 'checking') block = { dot: 'warn', text: '验证中' };
  else if (ds.state === 'error') {
    block = { dot: 'err', text: ds.status === 401 || ds.status === 403 ? 'DeepSeek API Key 无效' : shortText(ds.error || 'DeepSeek 连接异常', 48) };
  } else if (provider === 'openai' && pk.state === 'nokey') block = { dot: 'err', text: '未配置 OpenAI API Key' };
  else if (provider === 'openai' && pk.state === 'checking') block = { dot: 'warn', text: '验证中' };
  else if (provider === 'openai' && pk.state === 'error') {
    block = { dot: 'err', text: pk.status === 401 || pk.status === 403 ? 'OpenAI API Key 无效' : shortText(pk.error || '模型服务连接异常', 48) };
  } else if (state.voice && state.voice.running === false) block = { dot: 'err', text: '语音代理未启动' };

  return { e, cfg, ds, pk, provider, ready: !block, block, engineRunning: e.state === 'ready' || e.state === 'starting' };
}

let renderQueued = false;
function scheduleRenderAll() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    renderAll();
  });
}

function renderAll() {
  renderStatus();
  renderBanner();
  renderStage();
  renderControls();
  renderStatusBar();
  renderModal();
}

/** Title bar dot + stage note. */
function renderStatus() {
  const { ds, pk, provider } = readiness();
  const dot = $('#keyDot');
  if (!dot) return;
  const errObj = ds.state === 'error' ? ds : provider === 'openai' && pk.state === 'error' ? pk : null;
  let cls = '';
  if (errObj) cls = 'err';
  else if (ds.state === 'checking' || (provider === 'openai' && pk.state === 'checking')) cls = 'warn';
  else if (ds.state === 'ready' && (provider === 'deepseek' || pk.state === 'ready')) cls = 'ok';
  if (dot.className !== cls) dot.className = cls;
  const chip = $('#keyChip');
  const title = errObj
    ? errObj.status === 401 || errObj.status === 403
      ? 'API Key 无效 · 点击设置'
      : shortText(errObj.error || '连接异常', 60)
    : cls === 'ok'
      ? '已连接' + (ds.lastMs != null ? ' · ' + formatMs(ds.lastMs) : '')
      : '点击设置';
  if (chip.title !== title) chip.title = title;
}

function renderBanner() {
  const { ds, pk, provider } = readiness();
  let message = '';
  if (ds.state === 'nokey') message = '未配置 DeepSeek API Key';
  else if (ds.state === 'error') message = ds.status === 401 || ds.status === 403 ? 'DeepSeek API Key 无效' : shortText(ds.error || 'DeepSeek 连接异常', 48);
  else if (provider === 'openai' && pk.state === 'nokey') message = '未配置 OpenAI API Key';
  else if (provider === 'openai' && pk.state === 'error') message = pk.status === 401 || pk.status === 403 ? 'OpenAI API Key 无效' : shortText(pk.error || '模型服务连接异常', 48);
  else if (state.voice && state.voice.running === false) message = '语音代理未启动';
  const banner = $('#banner');
  if (banner.hidden !== !message) banner.hidden = !message;
  if (message) {
    const textEl = $('#bannerText');
    if (textEl.textContent !== message) textEl.textContent = message;
  }
}

function renderStage() {
  const stage = $('#stage');
  const { block } = readiness();
  const note = $('#stageNote');
  let stateName;
  if (state.working) {
    stateName = 'working';
    if (!note.hidden) note.hidden = true;
  } else if (block) {
    stateName = block.dot === 'err' ? 'error' : 'idle';
    if (block.dot === 'err') {
      if (note.hidden) note.hidden = false;
      if (note.textContent !== block.text) note.textContent = block.text;
    } else if (!note.hidden) note.hidden = true;
  } else {
    stateName = 'ready';
    if (!note.hidden) note.hidden = true;
  }
  if (stage.dataset.state !== stateName) stage.dataset.state = stateName;
  stage.classList.toggle('is-listening', state.listening);

  // Voice waveform: organic rAF equalizer while listening/working.
  const waveEl = $('#wave');
  if (state.listening || state.working) waveRunner.start(waveEl);
  else waveRunner.stop();

  const heardBox = $('#heardBox');
  if (state.lastHeard) {
    if (heardBox.hidden) heardBox.hidden = false;
    if (state.renderedHeard !== state.lastHeard) {
      state.renderedHeard = state.lastHeard;
      $('#heardText').textContent = state.lastHeard;
      heardBox.classList.remove('is-fresh');
      void heardBox.offsetWidth;
      heardBox.classList.add('is-fresh');
    }
    const chip = $('#asrChip');
    const a = state.lastAsr;
    if (a && a.ok) {
      if (chip.hidden) chip.hidden = false;
      chip.textContent = formatAsr(a.ms);
      chip.className = 'asr-chip' + (a.ms > 1500 ? ' is-slow' : '');
      chip.title = `识别 ${formatAsr(a.ms)} · 音频 ${formatAsr(a.audioMs)} · 上传 ${Math.max(1, Math.round(a.bytesOut / 1024))} KB（原 ${Math.max(1, Math.round(a.bytesIn / 1024))} KB）`;
    } else if (!chip.hidden) {
      chip.hidden = true;
    }
  } else {
    if (!heardBox.hidden) heardBox.hidden = true;
    state.renderedHeard = '';
  }
}

let controlsSig = '';
function renderControls() {
  const { e, engineRunning } = readiness();
  const sig = (engineRunning ? '1' : '0') + (e.execute !== false ? '1' : '0');
  if (sig !== controlsSig) {
    controlsSig = sig;
    const toggle = $('#btnEngineToggle');
    toggle.textContent = '';
    if (engineRunning) {
      toggle.appendChild(makeIcon('stop'));
      toggle.title = '停止引擎';
    } else {
      toggle.appendChild(makeIcon('play'));
      toggle.title = '启动引擎';
    }
    $('#btnEngineRestart').hidden = !engineRunning;

    const mode = $('#btnExecMode');
    const on = e.execute !== false;
    mode.className = 'chip' + (on ? ' on' : '');
    mode.title = on ? '执行操作（点击切换为仅预演）' : '仅预演（点击切换为执行操作）';
  }
  updateComposerState();
}

function updateComposerState() {
  const input = $('#cmdInput');
  const btn = $('#btnSendCmd');
  if (input && btn) {
    const disabled = !input.value.trim();
    if (btn.disabled !== disabled) btn.disabled = disabled;
  }
}

/** Slim footer: model, engine state and the latest speech-recognition latency. */
function renderStatusBar() {
  const cfg = state.config || {};
  const provider = cfg.provider === 'openai' ? 'openai' : 'deepseek';
  const model = cfg.model || PROVIDER_DEFAULTS[provider].model;
  const label = provider === 'openai' ? '兼容' : 'DeepSeek';

  const modelText = $('#sbModelText');
  const modelStr = `${label} · ${model}`;
  if (modelText && modelText.textContent !== modelStr) modelText.textContent = modelStr;

  const { block } = readiness();
  const dotEl = $('#sbDot');
  if (dotEl) {
    const cls = 'sb-dot ' + (block ? block.dot : 'ok');
    if (dotEl.className !== cls) dotEl.className = cls;
  }

  const engEl = $('#sbEngine');
  if (engEl) {
    const e = state.engine || { state: 'stopped' };
    const map = { ready: '引擎就绪', starting: '引擎启动中', stopped: '引擎已停止', error: '引擎异常' };
    const text = map[e.state] || '引擎';
    if (engEl.textContent !== text) engEl.textContent = text;
    const ds = e.state === 'ready' ? 'ready' : e.state === 'error' ? 'error' : 'idle';
    if (engEl.dataset.state !== ds) engEl.dataset.state = ds;
  }

  const voiceEl = $('#sbVoice');
  if (voiceEl) {
    const asr = state.lastAsr && state.lastAsr.ok ? state.lastAsr : null;
    const text = state.listening ? '语音识别中' : asr ? `语音 ${formatAsr(asr.ms)}` : '语音待命';
    if (voiceEl.textContent !== text) voiceEl.textContent = text;
  }

  const dupEl = $('#sbDuplex');
  if (dupEl) {
    const on = !!(state.duplex && state.duplex.enabled);
    const listening = !!(state.duplex && state.duplex.listening);
    const text = !on ? 'F8 按键' : listening ? '全双工 · 聆听' : '全双工 · 待命';
    if (dupEl.dataset.on !== (on ? '1' : '0')) dupEl.dataset.on = on ? '1' : '0';
    if (dupEl.dataset.listening !== (listening ? '1' : '0')) dupEl.dataset.listening = listening ? '1' : '0';
    dupEl.setAttribute('aria-checked', on ? 'true' : 'false');
    const label = $('#sbDuplexText');
    if (label && label.textContent !== text) label.textContent = text;
  }
}

/* -------------------------------------------------------------------------- *
 * Log
 * -------------------------------------------------------------------------- */

function scrollLogBottom() {
  const log = $('#log');
  if (log) log.scrollTop = log.scrollHeight;
}

function appendLog(kind, rawText, tag = '语音') {
  const text = String(rawText == null ? '' : rawText).trim();
  const lines = $('#logLines');
  if (!lines || !text) return;

  if (kind === 'error' && state.lastLog && state.lastLog.kind === 'error' && state.lastLog.text === text && state.lastLog.node.isConnected) {
    state.lastLog.count++;
    state.lastLog.textEl.textContent = `${text}（重复 ${state.lastLog.count} 次）`;
    scrollLogBottom();
    return;
  }

  const node = el('div', 'log-item log-' + kind);
  let textEl = null;
  let record = null;
  if (kind === 'cmd') {
    node.appendChild(el('span', 'log-tag', tag));
    textEl = el('span', 'log-text', text);
    node.appendChild(textEl);
  } else if (kind === 'action') {
    node.appendChild(makeIcon('arrow'));
    textEl = el('span', 'log-text', text);
    node.appendChild(textEl);
  } else if (kind === 'error') {
    node.appendChild(makeIcon('warn'));
    textEl = el('span', 'log-text', text);
    node.appendChild(textEl);
    record = { kind: 'error', text, node, textEl, count: 1 };
  } else {
    textEl = el('span', 'log-text', text);
    node.appendChild(textEl);
  }
  state.lastLog = record;
  lines.appendChild(node);
  state.logCount++;
  while (lines.children.length > 40) lines.removeChild(lines.firstElementChild);
  scrollLogBottom();
}

/* -------------------------------------------------------------------------- *
 * Activity
 * -------------------------------------------------------------------------- */

function clearIdleTimer() {
  if (state.idleTimer) {
    clearTimeout(state.idleTimer);
    state.idleTimer = null;
  }
}

function armIdle(ms = 3200) {
  clearIdleTimer();
  state.idleTimer = setTimeout(() => {
    state.idleTimer = null;
    state.working = false;
    scheduleRenderAll();
  }, ms);
}

function startListening() {
  state.listening = true;
  if (state.listenTimer) clearTimeout(state.listenTimer);
  state.listenTimer = setTimeout(() => {
    state.listenTimer = null;
    state.listening = false;
    scheduleRenderAll();
  }, 9000);
  scheduleRenderAll();
}

function stopListening() {
  state.listening = false;
  if (state.listenTimer) {
    clearTimeout(state.listenTimer);
    state.listenTimer = null;
  }
}

function markWorking(ms, clearTranscript = false) {
  state.working = true;
  if (clearTranscript) {
    state.lastHeard = '';
    state.lastAsr = null;
  }
  armIdle(ms);
  scheduleRenderAll();
}

function onEngineEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'status') {
    state.engine = ev.status;
    if (!ev.status || !ev.status.running) {
      state.working = false;
      state.lastHeard = '';
      state.lastAsr = null;
      stopListening();
      clearIdleTimer();
    }
    if (ev.status && ev.status.state === 'error' && ev.status.lastError) appendLog('error', ev.status.lastError);
    scheduleRenderAll();
    return;
  }
  if (ev.type === 'voice') {
    const text = String(ev.text || '').trim();
    if (!text) return;
    stopListening();
    state.lastHeard = text;
    if (!state.lastAsr || state.lastAsr.text !== text || Date.now() - state.lastAsrAt > 4000) state.lastAsr = null;
    appendLog('cmd', text, '语音');
    markWorking();
    return;
  }
  if (ev.type === 'line') {
    // Only actions and errors are shown; thinking / meta / plain text lines never are.
    const kind = ev.kind;
    const text = String(ev.text || '').trim();
    if (!text) return;
    if (kind === 'action') {
      appendLog('action', text);
      markWorking();
    } else if (kind === 'error') {
      appendLog('error', text);
      markWorking(4200);
    }
  }
}

function onVoiceEvent(ev) {
  if (!ev) return;
  if (ev.type === 'asr-start') {
    startListening();
    return;
  }
  if (ev.type !== 'asr') return;
  stopListening();
  if (ev.ok) {
    state.lastAsr = ev;
    state.lastAsrAt = Date.now();
    if (ev.text) state.lastHeard = ev.text;
    markWorking();
  } else {
    state.working = false;
    clearIdleTimer();
    appendLog('error', '语音识别失败：' + shortText(ev.error || '未知错误', 60));
    scheduleRenderAll();
  }
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

async function startDuplexCapture() {
  if (state.duplexCapture || state.flags && state.flags.testMode) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    });
    const Context = window.AudioContext || window.webkitAudioContext;
    const ctx = new Context({ sampleRate: 16000 });
    const source = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(320, 1, 1);
    const mute = ctx.createGain();
    mute.gain.value = 0;
    proc.onaudioprocess = (e) => {
      if (!state.duplex || !state.duplex.enabled) return;
      const input = e.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(input.length);
      for (let i = 0; i < input.length; i++) {
        const v = Math.round(Math.max(-1, Math.min(1, input[i])) * 32767);
        pcm[i] = v;
      }
      api.duplex.sendPcm(arrayBufferToBase64(pcm.buffer)).catch(() => {});
    };
    source.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);
    state.duplexMic = stream;
    state.duplexCtx = ctx;
    state.duplexCapture = true;
  } catch {
    showToast('连续语音不可用，已保留 F8 按键说话', 2400);
  }
}

function stopDuplexCapture() {
  if (!state.duplexCapture) return;
  state.duplexCapture = false;
  try {
    if (state.duplexMic) state.duplexMic.getTracks().forEach((t) => t.stop());
    if (state.duplexCtx) state.duplexCtx.close();
  } catch {
    /* ignore */
  }
  state.duplexMic = null;
  state.duplexCtx = null;
}

function onDuplexEvent(ev) {
  if (!ev) return;
  if (ev.type === 'status') {
    state.duplex = { enabled: ev.enabled, listening: ev.listening, metrics: ev.metrics };
    scheduleRenderAll();
    return;
  }
  if (ev.type === 'barge-in') {
    showToast('打断纠偏 · ' + Math.round(ev.reactionMs || 0) + ' ms', 1200);
    return;
  }
  if (ev.type === 'interrupt') {
    showToast('已打断当前语音', 1000);
    return;
  }
  if (ev.type === 'instruction') {
    stopListening();
    state.lastHeard = ev.text;
    appendLog('cmd', ev.text, ev.kind === 'replace' ? '纠偏' : '连续');
    markWorking();
    return;
  }
  if (ev.type === 'error') showToast(ev.message || '连续语音异常', 2000);
}

async function sendTypedCommand() {
  const input = $('#cmdInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  updateComposerState();
  stopListening();
  state.lastHeard = text;
  state.lastAsr = null;
  appendLog('cmd', text, '文字');
  markWorking(6000);
  input.focus();
  try {
    const res = await api.engine.send(text);
    if (res && res.ok === false) {
      appendLog('error', res.error || '发送失败');
      scheduleRenderAll();
    }
  } catch (err) {
    appendLog('error', '发送失败：' + shortText(err && err.message ? err.message : err, 48));
    scheduleRenderAll();
  }
}

/* -------------------------------------------------------------------------- *
 * Settings
 * -------------------------------------------------------------------------- */

function fillModelFields(provider, cfg) {
  state.uiProvider = provider === 'openai' ? 'openai' : 'deepseek';
  const defs = PROVIDER_DEFAULTS[state.uiProvider];
  const useCfg = cfg && cfg.provider === state.uiProvider ? cfg : null;
  $$('#providerSeg button').forEach((b) => b.classList.toggle('active', b.dataset.provider === state.uiProvider));
  $('#setBaseUrl').value = useCfg ? useCfg.baseUrl : defs.baseUrl;
  $('#setModel').value = useCfg ? useCfg.model : defs.model;
  $('#setBaseUrl').placeholder = defs.baseUrl;
  $('#setModel').placeholder = defs.model;
  $('#openaiKeyRow').hidden = state.uiProvider !== 'openai';
  $('#setOpenaiKey').value = '';
  renderModal();
}

function providerStateFor(provider) {
  const pk = state.providerKey || { state: 'nokey' };
  const ds = state.key || { state: 'nokey' };
  return provider === 'openai' ? pk : ds;
}

function describeProbe(probe, isOpenai) {
  const p = probe || { state: 'nokey' };
  if (p.state === 'ready') return { cls: 'ok', text: `已连接${p.lastMs != null ? ' · ' + formatMs(p.lastMs) : ''}` };
  if (p.state === 'checking') return { cls: '', text: '验证中' };
  if (p.state === 'error') return { cls: 'err', text: `失败：${shortText(p.error || (p.status ? 'HTTP ' + p.status : '连接失败'), 40)}` };
  return { cls: '', text: '未配置' };
}

function renderModal() {
  if (!state.config || !state.settingsOpen) return;
  const c = state.config;

  const ds = describeProbe(state.key, false);
  const dsEl = $('#dsKeyStatus');
  dsEl.className = 'modal-status ' + ds.cls;
  dsEl.textContent = ds.text;
  const keyInput = $('#setApiKey');
  if (keyInput && document.activeElement !== keyInput) {
    keyInput.placeholder = c.hasApiKey ? `已保存 ${c.keyMasked}` : 'sk-…';
  }

  const formProvider = state.uiProvider === 'openai' ? 'openai' : 'deepseek';
  const okeyInput = $('#setOpenaiKey');
  if (okeyInput && document.activeElement !== okeyInput) {
    okeyInput.placeholder = c.hasOpenaiKey ? `已保存 ${c.openaiKeyMasked}` : 'sk-…';
  }
  const modelSt = describeProbe(providerStateFor(formProvider), formProvider === 'openai');
  const modelEl = $('#modelStatus');
  modelEl.className = 'modal-status ' + modelSt.cls;
  modelEl.textContent = modelSt.text;

  const micInput = $('#setMic');
  if (micInput && document.activeElement !== micInput) micInput.value = c.microphone || '';
}

function openSettings() {
  const modal = $('#settingsModal');
  if (!modal || !state.config) return;
  state.settingsOpen = true;
  modal.hidden = false;
  $('#setApiKey').value = '';
  $('#setApiKey').type = 'password';
  $('#btnToggleKey').textContent = '显示';
  $('#setMic').value = state.config.microphone || '';
  fillModelFields(state.config.provider, state.config);
  setTimeout(() => {
    const input = $('#setApiKey');
    if (input) input.focus();
  }, 40);
}

function closeSettings() {
  const modal = $('#settingsModal');
  if (!modal) return;
  state.settingsOpen = false;
  modal.hidden = true;
  $('#setApiKey').value = '';
  $('#setOpenaiKey').value = '';
}

async function saveKey() {
  if (state.savingKey) return;
  const input = $('#setApiKey');
  const value = input.value.trim();
  if (!value) {
    showToast('请输入 DeepSeek API Key');
    input.focus();
    return;
  }
  state.savingKey = true;
  const btn = $('#btnSaveKey');
  btn.disabled = true;
  try {
    const res = await api.updateConfig({ apiKey: value });
    if (res && res.ok) {
      applyState(res);
      const ok = res.key && res.key.state === 'ready';
      if (ok) {
        input.value = '';
        input.type = 'password';
        $('#btnToggleKey').textContent = '显示';
        input.blur();
        renderModal();
      }
      showToast(ok ? '已连接' : shortText((res.key && res.key.error) || '验证失败', 36));
    } else {
      showToast(shortText((res && res.error) || '保存失败', 40));
    }
  } catch (err) {
    showToast('保存失败：' + shortText(err && err.message ? err.message : err, 36));
  } finally {
    state.savingKey = false;
    btn.disabled = false;
  }
}

async function saveModel() {
  if (state.savingModel) return;
  const provider = state.uiProvider === 'openai' ? 'openai' : 'deepseek';
  const defs = PROVIDER_DEFAULTS[provider];
  const baseUrl = $('#setBaseUrl').value.trim() || defs.baseUrl;
  const model = $('#setModel').value.trim() || defs.model;
  const patch = { provider, baseUrl, model };
  const openaiKey = $('#setOpenaiKey').value.trim();
  if (provider === 'openai' && openaiKey) patch.openaiKey = openaiKey;
  state.savingModel = true;
  const btn = $('#btnSaveModel');
  btn.disabled = true;
  try {
    const res = await api.updateConfig(patch);
    if (res && res.ok) {
      applyState(res);
      fillModelFields(res.config.provider, res.config);
      const p = providerStateFor(res.config.provider);
      if (p.state === 'ready') showToast('已保存');
      else if (p.state === 'nokey') showToast('已保存，缺少 Key', 1500);
      else showToast(shortText('连接失败：' + (p.error || ''), 34), 2000);
    } else {
      showToast(shortText((res && res.error) || '保存失败', 40));
    }
  } catch (err) {
    showToast('保存失败：' + shortText(err && err.message ? err.message : err, 36));
  } finally {
    state.savingModel = false;
    btn.disabled = false;
  }
}

async function saveMic() {
  const input = $('#setMic');
  const btn = $('#btnSaveMic');
  btn.disabled = true;
  try {
    const res = await api.updateConfig({ microphone: input.value.trim() });
    if (res && res.ok) {
      applyState(res);
      showToast('已保存');
      input.blur();
    } else {
      showToast(shortText((res && res.error) || '保存失败', 40));
    }
  } catch (err) {
    showToast('保存失败：' + shortText(err && err.message ? err.message : err, 36));
  } finally {
    btn.disabled = false;
  }
}

/* -------------------------------------------------------------------------- *
 * Events
 * -------------------------------------------------------------------------- */

async function toggleEngine() {
  const running = readiness().engineRunning;
  const res = running ? await api.engine.stop().catch(() => null) : await api.engine.start().catch(() => null);
  if (res && res.ok === false) showToast(shortText(res.error || '操作失败', 40));
}

async function toggleExecMode() {
  const cur = state.engine ? state.engine.execute !== false : true;
  const res = await api.engine.setExecute(!cur).catch(() => null);
  if (res && res.ok) {
    applyState(res);
    showToast(!cur ? '执行操作' : '仅预演', 1200);
  } else {
    showToast('切换失败');
  }
}

function bindEvents() {
  $('#keyChip').addEventListener('click', openSettings);
  $('#btnSettings').addEventListener('click', openSettings);
  $('#btnBannerFix').addEventListener('click', openSettings);
  $('#btnSettingsClose').addEventListener('click', closeSettings);
  $('#settingsModal').addEventListener('mousedown', (e) => {
    if (e.target === e.currentTarget) closeSettings();
  });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.settingsOpen) {
      e.preventDefault();
      closeSettings();
    }
  });

  $('#btnToggleKey').addEventListener('click', () => {
    const input = $('#setApiKey');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('#btnToggleKey').textContent = show ? '隐藏' : '显示';
  });
  $('#btnSaveKey').addEventListener('click', saveKey);
  $('#setApiKey').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      saveKey();
    }
  });

  $('#providerSeg').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-provider]');
    if (!btn || state.savingModel) return;
    const provider = btn.dataset.provider === 'openai' ? 'openai' : 'deepseek';
    if (provider === state.uiProvider) return;
    fillModelFields(provider, state.config);
  });
  $('#btnToggleOpenaiKey').addEventListener('click', () => {
    const input = $('#setOpenaiKey');
    const show = input.type === 'password';
    input.type = show ? 'text' : 'password';
    $('#btnToggleOpenaiKey').textContent = show ? '隐藏' : '显示';
  });
  $('#btnSaveModel').addEventListener('click', saveModel);
  for (const id of ['#setBaseUrl', '#setModel', '#setOpenaiKey']) {
    $(id).addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        saveModel();
      }
    });
  }

  $('#btnSaveMic').addEventListener('click', saveMic);
  $('#setMic').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      saveMic();
    }
  });

  const cmdInput = $('#cmdInput');
  cmdInput.addEventListener('input', updateComposerState);
  cmdInput.addEventListener('compositionstart', () => {
    cmdComposing = true;
  });
  cmdInput.addEventListener('compositionend', () => {
    cmdComposing = false;
  });
  cmdInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (cmdComposing || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      sendTypedCommand();
    }
  });
  $('#btnSendCmd').addEventListener('click', sendTypedCommand);

  $('#btnExecMode').addEventListener('click', toggleExecMode);
  $('#btnEngineToggle').addEventListener('click', toggleEngine);
  $('#btnEngineRestart').addEventListener('click', async () => {
    await api.engine.restart().catch(() => null);
  });

  $('#btnOpenIsland').addEventListener('click', () => api.openIsland().catch(() => null));
  $('#btnWinMin').addEventListener('click', () => api.windowMinimize());
  $('#btnWinMax').addEventListener('click', () => api.windowMaximizeToggle());
  $('#btnWinClose').addEventListener('click', () => api.windowClose());

  const toggleDuplex = async () => {
    const on = !(state.duplex && state.duplex.enabled);
    const res = await api.duplex.setEnabled(on).catch(() => null);
    if (res && res.ok) {
      if (on) startDuplexCapture();
      else stopDuplexCapture();
    }
  };
  const dupEl = $('#sbDuplex');
  dupEl.addEventListener('click', toggleDuplex);
  dupEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      toggleDuplex();
    }
  });
}

function subscribe() {
  api.onStateChanged((payload) => applyState(payload));
  api.onEngineEvent(onEngineEvent);
  api.onVoiceEvent(onVoiceEvent);
  api.onDuplexEvent(onDuplexEvent);
  api.onWindowMaximized((max) => {
    const use = $('#winMaxIcon use');
    if (use) use.setAttribute('href', max ? '#i-restore' : '#i-maximize');
    $('#btnWinMax').title = max ? '还原' : '最大化';
  });
}

async function init() {
  bindEvents();
  subscribe();
  const boot = await api.bootstrap();
  state.config = boot.config || null;
  state.key = boot.key || null;
  state.providerKey = boot.providerKey || boot.key || null;
  state.engine = boot.engine || null;
  state.voice = boot.voice || null;
  state.flags = boot.flags || {};
  state.duplex = boot.duplex || null;
  state.uiProvider = state.config && state.config.provider === 'openai' ? 'openai' : 'deepseek';
  if (boot.voice && boot.voice.lastAsr && boot.voice.lastAsr.ok) {
    state.lastAsr = boot.voice.lastAsr;
    state.lastAsrAt = Date.now();
    state.lastHeard = boot.voice.lastAsr.text || '';
  }
  renderAll();
  updateComposerState();
  if (state.config && state.config.continuousVoice && !(state.flags && state.flags.testMode)) {
    startDuplexCapture();
  }
}

window.addEventListener('error', (e) => {
  console.error('[OpenAurex client]', e.message, e.filename, e.lineno, e.error && e.error.stack);
});

/**
 * Startup animation: the beacon is drawn stroke by stroke, fills in, the open
 * ring closes around it and the signal is broadcast outward. The dash lengths
 * are measured from the live geometry so the reveal always fits the artwork.
 */
function initBootAnimation() {
  const boot = document.querySelector('.boot');
  if (!boot) return;
  const paths = boot.querySelectorAll('.boot-star-line, .boot-arc');
  paths.forEach((path) => {
    try {
      const len = path.getTotalLength();
      if (len > 0) path.style.setProperty('--len', String(len));
    } catch {
      /* leave the CSS fallback in place */
    }
  });
}

window.addEventListener('DOMContentLoaded', () => {
  init().catch((err) => {
    console.error('[OpenAurex] init failed', err);
  });
  initBootAnimation();
  // The mark and the OpenAurex wordmark are fully formed by then; the splash
  // lifts away and the stage fades in underneath it.
  const app = $('#app');
  setTimeout(() => {
    if (!app) return;
    app.classList.remove('booting');
    app.classList.add('ready');
  }, 1500);
});
