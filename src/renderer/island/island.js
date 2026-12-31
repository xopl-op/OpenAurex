'use strict';

/* OpenAurex Island — hover-expanded voice + text island.
 * Expansion is driven by the main process (pointer polling) and arrives as
 * island:state; the island only morphs inside its fixed transparent stage. */

const api = window.aurexIsland;
const SVG_NS = 'http://www.w3.org/2000/svg';
const $ = (sel, root = document) => root.querySelector(sel);
const REDUCED_MOTION = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);

const state = {
  config: null,
  key: null,
  providerKey: null,
  engine: null,
  voice: null,
  visible: false,
  expanded: false,
  listening: false,
  working: false,
  idleTimer: null,
  listenTimer: null,
  lastHeard: '',
  renderedHeard: '',
  renderedStepsSig: '',
  lastAsr: null,
  lastAsrAt: 0,
  steps: [],
  lastStep: null
};

let composing = false;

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

function shortText(s, max = 44) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

function formatAsr(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  return n < 1000 ? Math.max(1, Math.round(n)) + ' ms' : (n / 1000).toFixed(2) + ' s';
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
 * Expand / collapse (driven by main hover state)
 * -------------------------------------------------------------------------- */

function setExpanded(expanded) {
  const island = $('#island');
  const next = !!expanded;
  if (island.classList.contains('expanded') !== next) island.classList.toggle('expanded', next);
  $('#expanded').setAttribute('aria-hidden', next ? 'false' : 'true');
  $('#pill').tabIndex = next ? -1 : 0;
  if (!next) $('#islandInput').blur();
}

async function expandIsland() {
  if (!state.visible || state.expanded) return;
  try {
    const res = await api.expand();
    if (res && res.ok) {
      state.expanded = true;
      setExpanded(true);
    }
  } catch {
    /* ignore */
  }
}

function handleIslandState(s) {
  if (!s) return;
  const nextVisible = s.visible !== false;
  const wasVisible = state.visible;
  state.visible = nextVisible;
  state.expanded = nextVisible && !!s.expanded;
  if (nextVisible && !wasVisible) {
    const island = $('#island');
    island.classList.remove('is-entering');
    void island.offsetWidth;
    island.classList.add('is-entering');
  }
  if (!nextVisible) {
    stopListening();
    state.listening = false;
    scheduleRender();
  }
  setExpanded(state.expanded);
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
    const wasWorking = state.working;
    state.working = false;
    if (wasWorking && state.steps.length) flashDone();
    render();
  }, ms);
}

/** Brief green pulse when a run settles back to idle. */
function flashDone() {
  const island = $('#island');
  if (!island) return;
  island.classList.remove('is-flash');
  void island.offsetWidth;
  island.classList.add('is-flash');
  setTimeout(() => island.classList.remove('is-flash'), 760);
}

function markWorking(ms) {
  state.working = true;
  armIdle(ms);
  scheduleRender();
}

function startListening() {
  state.listening = true;
  if (state.listenTimer) clearTimeout(state.listenTimer);
  state.listenTimer = setTimeout(() => {
    state.listenTimer = null;
    state.listening = false;
    scheduleRender();
  }, 9000);
  scheduleRender();
}

function stopListening() {
  state.listening = false;
  if (state.listenTimer) {
    clearTimeout(state.listenTimer);
    state.listenTimer = null;
  }
}

function pushStep(kind, rawText) {
  const text = String(rawText == null ? '' : rawText).trim();
  if (!text) return;
  if (kind === 'error' && state.lastStep && state.lastStep.kind === 'error' && state.lastStep.text === text) {
    state.lastStep.count++;
    return;
  }
  const step = { kind, text, count: 1 };
  state.steps.push(step);
  if (state.steps.length > 3) state.steps.shift();
  state.lastStep = step;
}

function updateSendButton() {
  const input = $('#islandInput');
  const btn = $('#btnIslandSend');
  if (input && btn) {
    const disabled = !input.value.trim();
    if (btn.disabled !== disabled) btn.disabled = disabled;
  }
}

function readiness() {
  const e = state.engine || { state: 'stopped' };
  const cfg = state.config || { provider: 'deepseek', engineExecute: true };
  const ds = state.key || { state: 'nokey' };
  const provider = cfg.provider === 'openai' ? 'openai' : 'deepseek';
  const pk = provider === 'openai' ? state.providerKey || { state: 'nokey' } : ds;

  let block = null;
  if (e.state === 'starting') block = { dot: 'warn' };
  else if (e.state === 'stopped') block = { dot: '' };
  else if (e.state === 'error') block = { dot: 'err' };
  else if (ds.state === 'nokey') block = { dot: 'err' };
  else if (ds.state === 'checking') block = { dot: 'warn' };
  else if (ds.state === 'error') block = { dot: 'err' };
  else if (provider === 'openai' && pk.state === 'nokey') block = { dot: 'err' };
  else if (provider === 'openai' && pk.state === 'checking') block = { dot: 'warn' };
  else if (provider === 'openai' && pk.state === 'error') block = { dot: 'err' };
  else if (state.voice && state.voice.running === false) block = { dot: 'err' };
  return { e, cfg, ds, pk, provider, block };
}

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => {
    renderQueued = false;
    render();
  });
}

function render() {
  const island = $('#island');
  const { ds, pk, provider, block } = readiness();
  island.classList.toggle('is-active', state.working);
  island.classList.toggle('is-listening', state.listening);

  // Collapsed: one status dot (+ live mini equalizer while listening/working).
  const dot = $('#pillDot');
  const errObj = ds.state === 'error' ? ds : provider === 'openai' && pk.state === 'error' ? pk : null;
  let dotCls = '';
  if (state.listening || state.working) dotCls = 'warn';
  else if (errObj) dotCls = 'err';
  else if (ds.state === 'checking' || (provider === 'openai' && pk.state === 'checking')) dotCls = 'warn';
  else if (ds.state === 'ready' && (provider === 'deepseek' || pk.state === 'ready')) dotCls = 'ok';
  const dotClass = 'pill-dot ' + dotCls;
  if (dot.className !== dotClass) dot.className = dotClass;

  // Mic state: listening (ASR in flight) > working > error > idle.
  const mic = $('#vMic');
  const micState = state.listening ? 'listening' : state.working ? 'working' : block && block.dot === 'err' ? 'error' : 'idle';
  if (mic.dataset.state !== micState) mic.dataset.state = micState;

  // Voice waveform animation.
  const waveEl = $('#vWave');
  if (state.listening || state.working) waveRunner.start(waveEl);
  else waveRunner.stop();

  // Transcript
  const heard = $('#heard');
  if (state.lastHeard) {
    heard.hidden = false;
    if (state.renderedHeard !== state.lastHeard) {
      state.renderedHeard = state.lastHeard;
      heard.classList.remove('is-fresh');
      void heard.offsetWidth;
      heard.classList.add('is-fresh');
      $('#heardText').textContent = state.lastHeard;
    }
    const chip = $('#asrChip');
    const a = state.lastAsr;
    if (a && a.ok) {
      chip.hidden = false;
      chip.textContent = formatAsr(a.ms);
      chip.className = 'asr' + (a.ms > 1500 ? ' is-slow' : '');
    } else {
      chip.hidden = true;
    }
  } else {
    if (!heard.hidden) heard.hidden = true;
    state.renderedHeard = '';
  }

  // Action / error steps only
  const stepsEl = $('#steps');
  if (state.steps.length) {
    const sig = state.steps.map((s) => s.kind + '\u0001' + s.text + '\u0001' + s.count).join('\u0002');
    if (sig !== state.renderedStepsSig) {
      state.renderedStepsSig = sig;
      stepsEl.hidden = false;
      stepsEl.textContent = '';
      for (const step of state.steps) {
        const row = el('div', 'step step-' + step.kind);
        row.appendChild(makeIcon(step.kind === 'error' ? 'warn' : 'arrow'));
        const suffix = step.kind === 'error' && step.count > 1 ? `（重复 ${step.count} 次）` : '';
        row.appendChild(el('span', null, step.text + suffix));
        stepsEl.appendChild(row);
      }
    }
  } else {
    state.renderedStepsSig = '';
    if (!stepsEl.hidden) stepsEl.hidden = true;
    if (stepsEl.childNodes.length) stepsEl.textContent = '';
  }
  updateSendButton();
}

/* -------------------------------------------------------------------------- *
 * Engine / voice events
 * -------------------------------------------------------------------------- */

function onEngineEvent(ev) {
  if (!ev || !ev.type) return;
  if (ev.type === 'status') {
    state.engine = ev.status;
    if (!ev.status || !ev.status.running) {
      state.working = false;
      state.lastHeard = '';
      state.lastAsr = null;
      state.steps = [];
      state.lastStep = null;
      stopListening();
      clearIdleTimer();
    }
    if (ev.status && ev.status.state === 'error' && ev.status.lastError) pushStep('error', ev.status.lastError);
    scheduleRender();
    return;
  }
  if (ev.type === 'voice') {
    const text = String(ev.text || '').trim();
    if (!text) return;
    stopListening();
    state.lastHeard = text;
    if (!state.lastAsr || state.lastAsr.text !== text || Date.now() - state.lastAsrAt > 4000) state.lastAsr = null;
    state.steps = [];
    state.lastStep = null;
    markWorking();
    return;
  }
  if (ev.type === 'line') {
    // Thinking / meta / plain text lines are intentionally not shown.
    const kind = ev.kind;
    const text = String(ev.text || '').trim();
    if (!text) return;
    if (kind === 'action') {
      pushStep('action', text);
      markWorking();
    } else if (kind === 'error') {
      pushStep('error', text);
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
    pushStep('error', '语音识别失败：' + shortText(ev.error || '未知错误', 40));
    scheduleRender();
  }
}

async function sendTypedCommand() {
  const input = $('#islandInput');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  updateSendButton();
  stopListening();
  state.lastHeard = text;
  state.lastAsr = null;
  state.steps = [];
  state.lastStep = null;
  markWorking(6000);
  input.focus();
  try {
    const res = await api.engineSend(text);
    if (res && res.ok === false) {
      pushStep('error', res.error || '发送失败');
      scheduleRender();
    }
  } catch (err) {
    pushStep('error', '发送失败：' + shortText(err && err.message ? err.message : err, 36));
    scheduleRender();
  }
}

function onDuplexEvent(ev) {
  if (!ev) return;
  if (ev.type === 'barge-in') {
    pushStep('action', `打断纠偏 · ${Math.round(ev.reactionMs || 0)} ms`);
    scheduleRender();
  } else if (ev.type === 'instruction') {
    stopListening();
    state.lastHeard = ev.text;
    if (ev.savedTokens > 0) pushStep('action', `纠偏压缩 · 省 ${ev.savedTokens} tokens`);
    markWorking();
  }
}

function applyState(payload) {
  if (!payload) return;
  if (payload.config) state.config = payload.config;
  if (payload.key) state.key = payload.key;
  if (payload.providerKey) state.providerKey = payload.providerKey;
  if (payload.engine) state.engine = payload.engine;
  if (payload.voice) state.voice = payload.voice;
  if (state.lastAsr && state.lastAsr.ok && state.lastHeard && state.lastAsr.text !== state.lastHeard) state.lastAsr = null;
  scheduleRender();
}

/* -------------------------------------------------------------------------- *
 * Init
 * -------------------------------------------------------------------------- */

function bindEvents() {
  $('#pill').addEventListener('click', expandIsland);
  $('#btnClient').addEventListener('click', () => api.openClient());
  $('#btnClose').addEventListener('click', () => api.hide());

  const input = $('#islandInput');
  input.addEventListener('input', updateSendButton);
  input.addEventListener('compositionstart', () => {
    composing = true;
  });
  input.addEventListener('compositionend', () => {
    composing = false;
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      if (composing || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      sendTypedCommand();
    }
  });
  $('#btnIslandSend').addEventListener('click', sendTypedCommand);

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      api.hide();
    }
  });

  api.onIslandState(handleIslandState);
  api.onStateChanged(applyState);
  api.onEngineEvent(onEngineEvent);
  api.onVoiceEvent(onVoiceEvent);
  api.onDuplexEvent(onDuplexEvent);
}

async function init() {
  bindEvents();
  const boot = await api.bootstrap();
  state.config = boot.config || null;
  state.key = boot.key || null;
  state.providerKey = boot.providerKey || boot.key || null;
  state.engine = boot.engine || null;
  state.voice = boot.voice || null;
  render();
  try {
    handleIslandState(await api.getState());
  } catch {
    /* ignore */
  }
}

window.addEventListener('error', (e) => {
  console.error('[OpenAurex island]', e.message, e.filename, e.lineno, e.error && e.error.stack);
});

window.addEventListener('DOMContentLoaded', () => {
  init().catch((err) => {
    console.error('[OpenAurex Island] init failed', err);
  });
});
