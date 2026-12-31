'use strict';

/**
 * OpenAurex — voice-first desktop engine.
 * One job: hold F8 to talk -> fast speech recognition -> the desktop engine acts at once.
 */

const {
  app,
  BrowserWindow,
  ipcMain,
  screen,
  globalShortcut,
  Tray,
  Menu,
  nativeImage,
  shell,
  safeStorage
} = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { performance } = require('node:perf_hooks');

const { ConfigStore, APP_NAME, APP_VERSION, MAKER, redact, defaultImportFiles } = require('./config');
const { VoiceProxy, probeApiKey } = require('./voice-proxy');
const { syncEngineSettings } = require('./engine-config');
const { DesktopEngine } = require('./engine');
const { ContinuousVoice } = require('./continuous-voice');
const { parseLocalCommand, runLocalCommand } = require('./local-commands');
const { parseSketchCommand, buildStrokes, runSketch } = require('./sketch');

// The island window keeps one fixed size and morphs purely in CSS, so expanding
// and collapsing never resize a transparent window (no flicker / frame drops).
// Hover is polled in main; the window is click-through whenever collapsed.
const ISLAND_STAGE = Object.freeze({ width: 472, height: 384, topOffset: 4 });
const ISLAND_PILL = Object.freeze({ width: 220, height: 46 });
const ISLAND_CARD = Object.freeze({ width: 416, height: 330 });
const ISLAND_CSS_TOP = 6;
const ISLAND_SIZES = Object.freeze({
  collapsed: ISLAND_STAGE,
  expanded: ISLAND_STAGE,
  pill: ISLAND_PILL,
  card: ISLAND_CARD
});

let activeHandle = null;

function createLogger(dir, getKey) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'openaurex.log');
  try {
    if (fs.existsSync(file) && fs.statSync(file).size > 3 * 1024 * 1024) {
      const backup = file + '.1';
      if (fs.existsSync(backup)) fs.unlinkSync(backup);
      fs.renameSync(file, backup);
    }
  } catch {
    /* ignore */
  }
  return function log(level, event, data) {
    try {
      const record = { ts: new Date().toISOString(), level, event, ...(data || {}) };
      let line = JSON.stringify(record);
      const key = getKey ? getKey() : '';
      if (key) line = redact(line, key);
      fs.appendFile(file, line + '\n', () => {});
      if (process.env.OPENAUREX_DEBUG) console.log('[OpenAurex]', line);
    } catch {
      /* logging must never crash the app */
    }
  };
}

async function startApp(options = {}) {
  await app.whenReady();
  try {
    app.setAppUserModelId('com.aurex.openaurex');
  } catch {
    /* non-fatal */
  }

  const appRoot = options.appRoot || app.getAppPath();
  const userDataDir = options.userDataDir || app.getPath('userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  const assetsDir = options.assetsDir || path.join(appRoot, 'assets');
  const runtimeDir = options.runtimeDir || path.join(appRoot, 'runtime', 'engine');
  const rendererRoot = path.join(__dirname, '..', 'renderer');
  const preloadDir = path.join(__dirname, '..', 'preload');
  const asrBaseUrl = String(options.asrBaseUrl || 'https://api.deepseek.com').replace(/\/+$/, '');

  let configStore = null;
  const logger = createLogger(path.join(userDataDir, 'logs'), () => (configStore ? configStore.getApiKey() : ''));

  const importFiles =
    options.importFiles ||
    [path.join(appRoot, '.env'), ...defaultImportFiles(os.homedir())];

  configStore = new ConfigStore({
    userDataDir,
    safeStorage,
    logger,
    env: options.env || process.env,
    importFiles
  });
  if (options.configPatch && typeof options.configPatch === 'object') {
    try {
      configStore.update(options.configPatch);
    } catch (err) {
      logger('warn', 'config.patch_failed', { message: err.message });
    }
  }

  const state = {
    isQuitting: false,
    stopped: false,
    testMode: !!options.testMode,
    timers: new Set(),
    windows: { client: null, island: null },
    tray: null,
    trayBalloonShown: false,
    island: { visible: false, expanded: false, hovering: false, displayId: null, pollTimer: null, enterTimer: null, leaveTimer: null },
    working: false,
    workTimer: null,
    shortcuts: { island: { accelerator: null, registered: false, error: null } },
    key: { state: configStore.getApiKey() ? 'checking' : 'nokey', status: null, lastMs: null, error: configStore.getApiKey() ? null : '未配置 DeepSeek API Key', at: Date.now() },
    providerKey: { state: 'checking', status: null, lastMs: null, error: null, at: Date.now() },
    handlers: [],
    listeners: [],
    pendingClientShow: !options.startInIsland && !options.startHidden && options.showOnStart !== false
  };
  let keyProbePromise = null;
  let islandPointer = () => screen.getCursorScreenPoint();

  const safeTimeout = (fn, ms) => {
    const id = setTimeout(() => {
      state.timers.delete(id);
      fn();
    }, ms);
    state.timers.add(id);
    return id;
  };

  const cancelTimeout = (id) => {
    if (!id) return;
    clearTimeout(id);
    state.timers.delete(id);
  };

  /* ------------------------------------------------------------------ *
   * Broadcast helpers
   * ------------------------------------------------------------------ */

  function sendTo(win, channel, payload) {
    if (!win || win.isDestroyed()) return;
    try {
      if (win.webContents && !win.webContents.isDestroyed()) win.webContents.send(channel, payload);
    } catch {
      /* window is going away */
    }
  }

  function broadcast(channel, payload) {
    sendTo(state.windows.client, channel, payload);
    sendTo(state.windows.island, channel, payload);
  }

  function statePayload() {
    return {
      app: {
        name: APP_NAME,
        version: APP_VERSION,
        maker: MAKER,
        userDataDir,
        runtimeDir,
        platform: process.platform,
        electron: process.versions.electron,
        node: process.versions.node
      },
      config: configStore.publicConfig(),
      key: { ...state.key },
      providerKey: { ...state.providerKey },
      engine: desktop.getStatus(),
      voice: {
        running: !!(proxy && proxy.server),
        port: proxy ? proxy.port : null,
        counts: proxy ? { ...proxy.stats, lastAsr: undefined } : { ok: 0, err: 0 },
        lastAsr: proxy ? proxy.stats.lastAsr : null
      },
      duplex: duplex ? duplex.getStatus() : null,
      shortcuts: state.shortcuts,
      flags: { testMode: state.testMode }
    };
  }

  function markWorking(ms = 3200) {
    state.working = true;
    cancelTimeout(state.workTimer);
    state.workTimer = safeTimeout(() => {
      state.workTimer = null;
      state.working = false;
    }, ms);
  }

  function broadcastState() {
    const payload = statePayload();
    broadcast('state:changed', payload);
  }

  function onVoiceEvent(ev) {
    broadcast('voice:event', ev);
    // asr-start is a transient UI cue; only settled ASR results change state.
    if (ev && (ev.type === 'asr-start' || ev.type === 'asr')) {
      markWorking();
      if (ev.type === 'asr') broadcastState();
    }
  }

  function onDesktopEvent(ev) {
    broadcast('engine:event', ev);
    if (ev && (ev.type === 'voice' || (ev.type === 'line' && (ev.kind === 'action' || ev.kind === 'error')))) markWorking();
    if (ev && ev.type === 'status') {
      if (!ev.status || !ev.status.running) {
        state.working = false;
        cancelTimeout(state.workTimer);
        state.workTimer = null;
      }
      broadcastState();
    }
  }

  const proxy = new VoiceProxy({ baseUrl: asrBaseUrl, logger, onEvent: onVoiceEvent });
  const desktop = new DesktopEngine({ configStore, runtimeDir, logger });
  desktop.on('event', onDesktopEvent);
  state.listeners.push(() => desktop.removeListener('event', onDesktopEvent));

  const duplex = new ContinuousVoice({
    getAsrUrl: () => proxy.asrUrl,
    getKey: () => configStore.getApiKey(),
    isWorking: () => state.working,
    logger,
    onBargeIn: (ev) => {
      const dropped = desktop.clearQueue();
      broadcast('duplex:event', { type: 'barge-in', ...ev, dropped });
      logger('info', 'duplex.barge_in', { ...ev, dropped });
    },
    onInstruction: (text, analysis, timing) => {
      Promise.resolve(dispatchInstruction(text))
        .then((res) => {
          broadcast('duplex:event', {
            type: 'instruction',
            text,
            kind: analysis.kind,
            asrMs: timing.asrMs,
            audioMs: timing.audioMs,
            savedTokens: analysis.savedTokens,
            ok: !res || res.ok !== false
          });
        })
        .catch((err) => {
          broadcast('duplex:event', { type: 'error', message: err.message });
        });
    }
  });
  duplex.on('status', (s) => broadcast('duplex:event', { type: 'status', ...s }));
  duplex.on('interrupt', (ev) => broadcast('duplex:event', { type: 'interrupt', ...ev }));
  duplex.on('error', (ev) => {
    logger('warn', 'duplex.error', ev);
    broadcast('duplex:event', { type: 'error', ...ev });
  });

  /* ------------------------------------------------------------------ *
   * Windows: client + island (island visible => client hidden)
   * ------------------------------------------------------------------ */

  function iconPath(name) {
    const p = path.join(assetsDir, name);
    return fs.existsSync(p) ? p : null;
  }

  function createClientWindow() {
    const wa = screen.getPrimaryDisplay().workArea;
    const width = Math.min(960, Math.max(860, wa.width - 200));
    const height = 650;
    const win = new BrowserWindow({
      width,
      height,
      minWidth: 780,
      minHeight: 560,
      x: Math.round(wa.x + (wa.width - width) / 2),
      y: Math.round(wa.y + Math.max(20, (wa.height - height) / 2 - 10)),
      show: false,
      frame: false,
      transparent: false,
      backgroundColor: '#ffffff',
      title: 'OpenAurex',
      icon: iconPath('icon.png') || undefined,
      autoHideMenuBar: true,
      minimizable: true,
      maximizable: true,
      fullscreenable: false,
      hasShadow: true,
      webPreferences: {
        preload: path.join(preloadDir, 'client-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        backgroundThrottling: false
      }
    });
    state.windows.client = win;

    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.on('did-fail-load', (_e, code, desc) => logger('error', 'client.load_failed', { code, desc }));
    win.webContents.on('render-process-gone', (_e, details) => logger('error', 'client.renderer_gone', { reason: details && details.reason }));

    win.once('ready-to-show', () => {
      if (state.pendingClientShow && !state.isQuitting && !state.island.visible) showClient(false);
    });
    win.on('show', () => broadcast('window:client-visibility', { visible: true }));
    win.on('hide', () => broadcast('window:client-visibility', { visible: false }));
    win.on('maximize', () => sendTo(win, 'window:maximized', true));
    win.on('unmaximize', () => sendTo(win, 'window:maximized', false));
    win.on('close', (e) => {
      if (!state.isQuitting) {
        e.preventDefault();
        hideClientToTray(true);
      }
    });

    win.loadFile(path.join(rendererRoot, 'client', 'index.html'));
    return win;
  }

  function showClient(focus = true) {
    const win = state.windows.client;
    if (!win || win.isDestroyed()) return;
    if (win.isMinimized()) win.restore();
    win.show();
    if (focus) win.focus();
    updateTrayMenu();
  }

  function hideClientToTray(notify = false) {
    const win = state.windows.client;
    if (!win || win.isDestroyed()) return;
    win.hide();
    if (notify && state.tray && !state.testMode && !state.trayBalloonShown) {
      state.trayBalloonShown = true;
      try {
        state.tray.displayBalloon({
          iconType: 'info',
          title: 'OpenAurex 仍在后台运行',
          content: '引擎和 F8 语音继续工作，点击托盘图标可回到窗口。'
        });
      } catch {
        /* ignore */
      }
    }
  }

  function islandDisplay() {
    const displays = screen.getAllDisplays();
    return displays.find((d) => d.id === state.island.displayId) || screen.getPrimaryDisplay();
  }

  function boundsForIsland(size, display) {
    const wa = display.workArea;
    return {
      x: Math.round(wa.x + (wa.width - size.width) / 2),
      y: Math.round(wa.y + ISLAND_STAGE.topOffset),
      width: size.width,
      height: size.height
    };
  }

  function createIslandWindow() {
    const display = screen.getPrimaryDisplay();
    const win = new BrowserWindow({
      ...boundsForIsland(ISLAND_STAGE, display),
      show: false,
      frame: false,
      transparent: true,
      backgroundColor: '#00000000',
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      hasShadow: false,
      roundedCorners: false,
      focusable: true,
      acceptFirstMouse: true,
      title: 'OpenAurex Island',
      icon: iconPath('icon.png') || undefined,
      webPreferences: {
        preload: path.join(preloadDir, 'island-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
        spellcheck: false,
        backgroundThrottling: false
      }
    });
    state.windows.island = win;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setSkipTaskbar(true);
    try {
      win.setIgnoreMouseEvents(true, { forward: true });
    } catch {
      /* optional */
    }
    try {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    } catch {
      /* optional */
    }
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    win.webContents.on('did-fail-load', (_e, code, desc) => logger('error', 'island.load_failed', { code, desc }));
    win.on('close', (e) => {
      if (!state.isQuitting) {
        e.preventDefault();
        hideIsland({ restoreClient: true });
      }
    });
    win.loadFile(path.join(rendererRoot, 'island', 'index.html'));
    return win;
  }

  function sendIslandState(extra = {}) {
    sendTo(state.windows.island, 'island:state', {
      visible: state.island.visible,
      expanded: state.island.expanded,
      ...extra
    });
  }

  /** Reposition the fixed-size island stage on its current display. */
  function resizeIsland() {
    const win = state.windows.island;
    if (!win || win.isDestroyed()) return;
    win.setBounds(boundsForIsland(ISLAND_STAGE, islandDisplay()), false);
  }

  /** Screen-space hit zone of the island (pill when collapsed, card when expanded). */
  function islandZone(expanded) {
    const win = state.windows.island;
    if (!win || win.isDestroyed()) return null;
    const b = win.getBounds();
    const zone = expanded ? ISLAND_CARD : ISLAND_PILL;
    return {
      x: b.x + (ISLAND_STAGE.width - zone.width) / 2,
      y: b.y + ISLAND_CSS_TOP,
      width: zone.width,
      height: zone.height
    };
  }

  function setIslandHover(over) {
    const win = state.windows.island;
    if (!win || win.isDestroyed() || !state.island.visible) return;
    const next = !!over;
    if (state.island.expanded === next) return;
    state.island.hovering = next;
    state.island.expanded = next;
    // Post the CSS state first so the morph starts on this frame; the native
    // hit-test switch follows immediately afterwards.
    sendIslandState({ visible: true, expanded: next });
    try {
      win.setIgnoreMouseEvents(!next, { forward: true });
    } catch {
      /* ignore */
    }
    broadcast('window:island-changed', { visible: true, expanded: next });
  }

  function islandPollTick() {
    const win = state.windows.island;
    if (!win || win.isDestroyed() || !state.island.visible) return;
    let pt;
    try {
      pt = islandPointer();
    } catch {
      return;
    }
    if (!pt) return;
    const zone = islandZone(state.island.expanded);
    if (!zone) return;
    const inside = pt.x >= zone.x && pt.x < zone.x + zone.width && pt.y >= zone.y && pt.y < zone.y + zone.height;
    if (inside) {
      if (state.island.leaveTimer) {
        cancelTimeout(state.island.leaveTimer);
        state.island.leaveTimer = null;
      }
      if (!state.island.expanded && !state.island.enterTimer) {
        state.island.enterTimer = safeTimeout(() => {
          state.island.enterTimer = null;
          setIslandHover(true);
        }, 32);
      }
    } else {
      if (state.island.enterTimer) {
        cancelTimeout(state.island.enterTimer);
        state.island.enterTimer = null;
      }
      if (state.island.expanded && !state.island.leaveTimer) {
        state.island.leaveTimer = safeTimeout(() => {
          state.island.leaveTimer = null;
          setIslandHover(false);
        }, 95);
      }
    }
  }

  function startIslandPoller() {
    stopIslandPoller();
    state.island.pollTimer = setInterval(islandPollTick, 16);
    if (state.island.pollTimer.unref) state.island.pollTimer.unref();
  }

  function stopIslandPoller() {
    if (state.island.pollTimer) {
      clearInterval(state.island.pollTimer);
      state.island.pollTimer = null;
    }
    if (state.island.enterTimer) {
      cancelTimeout(state.island.enterTimer);
      state.island.enterTimer = null;
    }
    if (state.island.leaveTimer) {
      cancelTimeout(state.island.leaveTimer);
      state.island.leaveTimer = null;
    }
  }

  function rememberIslandDisplay(display) {
    state.island.displayId = display && display.id != null ? display.id : screen.getPrimaryDisplay().id;
  }

  function showIsland() {
    const win = state.windows.island;
    if (!win || win.isDestroyed()) return { ok: false, error: '原子岛窗口不可用' };
    const client = state.windows.client;
    if (client && !client.isDestroyed() && client.isVisible()) {
      rememberIslandDisplay(screen.getDisplayMatching(client.getBounds()));
      client.hide();
    } else {
      rememberIslandDisplay(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
    }
    const display = islandDisplay();
    stopIslandPoller();
    state.island.visible = true;
    state.island.expanded = false;
    state.island.hovering = false;
    win.setBounds(boundsForIsland(ISLAND_STAGE, display), false);
    win.setAlwaysOnTop(true, 'screen-saver');
    win.setSkipTaskbar(true);
    try {
      win.setIgnoreMouseEvents(true, { forward: true });
    } catch {
      /* ignore */
    }
    win.showInactive();
    sendIslandState({ visible: true, expanded: false, animateIn: true });
    startIslandPoller();
    updateTrayMenu();
    broadcast('window:island-changed', { visible: true, expanded: false });
    logger('info', 'island.show', { displayId: state.island.displayId, hoverExpand: true });
    return { ok: true, visible: true, expanded: false };
  }

  function hideIsland(opts = {}) {
    const restore = opts.restoreClient !== false;
    const wasVisible = state.island.visible;
    const win = state.windows.island;
    stopIslandPoller();
    state.island.visible = false;
    state.island.expanded = false;
    state.island.hovering = false;
    if (win && !win.isDestroyed()) {
      try {
        win.hide();
      } catch {
        /* ignore */
      }
      try {
        win.setIgnoreMouseEvents(true, { forward: true });
      } catch {
        /* ignore */
      }
      sendIslandState({ visible: false, expanded: false });
    }
    if (restore) showClient(true);
    if (wasVisible) {
      updateTrayMenu();
      broadcast('window:island-changed', { visible: false, expanded: false });
      logger('info', 'island.hide', { restore });
    }
    return { ok: true };
  }

  function openClient() {
    const win = state.windows.client;
    if (!win || win.isDestroyed()) return { ok: false };
    if (state.island.visible) {
      stopIslandPoller();
      state.island.visible = false;
      state.island.expanded = false;
      state.island.hovering = false;
      const iw = state.windows.island;
      if (iw && !iw.isDestroyed()) {
        try {
          iw.hide();
        } catch {
          /* ignore */
        }
        try {
          iw.setIgnoreMouseEvents(true, { forward: true });
        } catch {
          /* ignore */
        }
        sendIslandState({ visible: false, expanded: false });
      }
    }
    showClient(true);
    broadcast('window:island-changed', { visible: false, expanded: false });
    updateTrayMenu();
    return { ok: true };
  }

  function toggleIsland() {
    if (state.island.visible) return hideIsland({ restoreClient: true });
    return showIsland();
  }

  /* ------------------------------------------------------------------ *
   * Tray + shortcuts
   * ------------------------------------------------------------------ */

  function createTray() {
    const trayPath = iconPath('tray.png') || iconPath('icon.png');
    let img = trayPath ? nativeImage.createFromPath(trayPath) : nativeImage.createEmpty();
    if (img.isEmpty() && iconPath('icon.png')) img = nativeImage.createFromPath(iconPath('icon.png'));
    const tray = new Tray(img);
    state.tray = tray;
    tray.setToolTip('OpenAurex · 语音桌面引擎');
    tray.on('click', () => openClient());
    tray.on('double-click', () => openClient());
    updateTrayMenu();
  }

  function updateTrayMenu() {
    if (!state.tray || state.tray.isDestroyed()) return;
    const cfg = configStore.publicConfig();
    const template = [
      { label: 'OpenAurex · 按住 F8 说话', enabled: false },
      { type: 'separator' },
      { label: '显示窗口', click: () => openClient() },
      {
        label: state.island.visible ? '收起原子岛并返回窗口' : '打开原子岛（隐藏窗口）',
        click: () => toggleIsland()
      },
      { type: 'separator' },
      {
        label:
          state.key.state === 'error' || state.providerKey.state === 'error'
            ? 'API Key 无效，点开窗口设置'
            : !cfg.hasApiKey
              ? '未配置 DeepSeek API Key（语音需要）'
              : `模型 ${cfg.providerLabel} · 已配置`,
        enabled: false
      },
      { type: 'separator' },
      { label: '退出 OpenAurex', click: () => quitApp() }
    ];
    try {
      state.tray.setContextMenu(Menu.buildFromTemplate(template));
    } catch (err) {
      logger('warn', 'tray.menu_failed', { message: err.message });
    }
  }

  function registerShortcuts() {
    try {
      globalShortcut.unregisterAll();
    } catch {
      /* ignore */
    }
    const accelerator = configStore.get().islandShortcut;
    const info = { accelerator: accelerator || null, registered: false, error: null };
    if (accelerator) {
      try {
        info.registered = !!globalShortcut.register(accelerator, () => toggleIsland());
        if (!info.registered) info.error = '快捷键被其他程序占用';
      } catch (err) {
        info.error = '快捷键格式无效：' + err.message;
      }
    }
    state.shortcuts = { island: info };
    updateTrayMenu();
    return state.shortcuts;
  }

  /* ------------------------------------------------------------------ *
   * Voice proxy + API key + engine settings
   * ------------------------------------------------------------------ */

  function syncRuntimeSettings() {
    if (!proxy.url) return;
    const cfg = configStore.get();
    const result = syncEngineSettings(runtimeDir, {
      asrUrl: proxy.url,
      provider: cfg.provider,
      model: cfg.model,
      baseUrl: cfg.baseUrl,
      microphone: cfg.microphone
    });
    if (!result.ok) logger('warn', 'engine.config_sync_failed', { error: result.error });
    else if (result.changed) logger('info', 'engine.config_synced', { file: result.file, provider: cfg.provider, model: cfg.model });
  }

  /**
   * Probes the DeepSeek key (always needed for speech) and, when the active
   * model provider is OpenAI-compatible, its own key + base URL.
   */
  async function probeStoredKeys(force = false) {
    if (keyProbePromise && !force) return keyProbePromise;
    const cfg = configStore.get();
    const dsKey = configStore.getApiKey();
    const altKey = configStore.getOpenaiKey();
    state.key = dsKey
      ? { state: 'checking', status: null, lastMs: state.key.lastMs, error: null, at: Date.now() }
      : { state: 'nokey', status: null, lastMs: null, error: '未配置 DeepSeek API Key', at: Date.now() };
    state.providerKey =
      cfg.provider === 'deepseek'
        ? { ...state.key }
        : altKey
          ? { state: 'checking', status: null, lastMs: state.providerKey.lastMs, error: null, at: Date.now() }
          : { state: 'nokey', status: null, lastMs: null, error: '未配置 OpenAI API Key', at: Date.now() };
    broadcastState();

    const run = (async () => {
      const jobs = [];
      jobs.push(
        (async () => {
          if (!dsKey) return;
          const res = await probeApiKey(dsKey, { baseUrl: asrBaseUrl });
          state.key = { state: res.state, status: res.status, lastMs: res.ms, error: res.error, at: Date.now() };
          logger('info', 'key.probe', { provider: 'deepseek', state: res.state, status: res.status, ms: res.ms });
        })()
      );
      jobs.push(
        (async () => {
          if (cfg.provider === 'deepseek') return;
          if (!altKey) return;
          const res = await probeApiKey(altKey, { baseUrl: cfg.baseUrl });
          state.providerKey = { state: res.state, status: res.status, lastMs: res.ms, error: res.error, at: Date.now() };
          logger('info', 'key.probe', { provider: cfg.provider, state: res.state, status: res.status, ms: res.ms });
        })()
      );
      await Promise.all(jobs);
      if (cfg.provider === 'deepseek') state.providerKey = { ...state.key };
      broadcastState();
      updateTrayMenu();
      return { key: { ...state.key }, providerKey: { ...state.providerKey } };
    })();
    keyProbePromise = run;
    try {
      return await run;
    } finally {
      if (keyProbePromise === run) keyProbePromise = null;
    }
  }

  /* ------------------------------------------------------------------ *
   * IPC
   * ------------------------------------------------------------------ */

  function handle(channel, fn) {
    try {
      ipcMain.removeHandler(channel);
    } catch {
      /* ignore */
    }
    ipcMain.handle(channel, fn);
    state.handlers.push(channel);
  }

  /** Local drawing skill: deterministic vector sketch with no model tokens. */
  async function runSketchPlan(plan) {
    const emit = (kind, text) => broadcast('engine:event', { type: 'line', kind, text });
    if (plan.kind === 'open') {
      emit('action', '打开画图');
      if (state.testMode) return { ok: true, sketch: true, dryRun: true };
      const opened = await new Promise((resolve) => {
        try {
          const child = spawn('mspaint.exe', [], { detached: true, stdio: 'ignore' });
          child.on('error', (err) => resolve({ ok: false, error: err.message }));
          child.unref();
          setTimeout(() => resolve({ ok: true }), 300);
        } catch (err) {
          resolve({ ok: false, error: err.message });
        }
      });
      if (!opened.ok) {
        emit('error', `打开画图失败：${opened.error}`);
        return { ok: false, error: opened.error };
      }
      emit('action', '画图已打开');
      return { ok: true, sketch: true };
    }

    const { strokes, label } = buildStrokes(plan.shape);
    if (!strokes.length) return { ok: false, error: '没有这个图形' };
    emit('action', `在画图里画${label}`);
    if (state.testMode) {
      emit('action', `画好了：${label}（${strokes.length} 笔）`);
      return { ok: true, sketch: true, dryRun: true, strokes: strokes.length };
    }
    const res = await runSketch(strokes);
    if (res.ok) {
      emit('action', `画好了：${label}`);
      logger('info', 'sketch.done', { shape: plan.shape, strokes: strokes.length });
      return { ok: true, sketch: true };
    }
    emit('error', `画画没成功：${res.error || '未知原因'}`);
    logger('warn', 'sketch.failed', { shape: plan.shape, error: res.error });
    return { ok: false, error: res.error };
  }

  /** Single instruction dispatcher shared by typed text, continuous voice and E2E. */
  async function dispatchInstruction(rawText) {
    const t = String(rawText == null ? '' : textTrim(rawText));
    if (!t) return { ok: false, error: '内容为空' };
    const sketch = parseSketchCommand(t);
    if (sketch) return runSketchPlan(sketch);
    const local = parseLocalCommand(t, { testMode: state.testMode });
    if (local) {
      const res = runLocalCommand(local);
      if (res.ok) {
        broadcast('engine:event', { type: 'line', kind: 'action', text: local.canonical + (local.dryRun ? '（预演）' : '') });
        logger('info', 'duplex.local_fast_path', { label: local.label, tokens: 0 });
      }
      return { ok: res.ok, local: true, ...res };
    }
    return desktop.send(t.slice(0, 2000));
  }

  function textTrim(s) {
    return String(s).replace(/\s+/g, ' ').trim();
  }

  function registerIpc() {
    handle('app:bootstrap', () => statePayload());

    handle('config:update', async (_event, patch) => {
      try {
        const result = configStore.update(patch && typeof patch === 'object' ? patch : {});
        const changed = new Set(result.changed);
        const cfg = configStore.get();
        const keyish = ['apiKey', 'openaiKey', 'provider', 'baseUrl'].some((k) => changed.has(k));
        if (keyish) await probeStoredKeys(true);
        if (keyish && configStore.getApiKey()) proxy.warmWithKey(configStore.getApiKey());

        const runtimeChanged = ['apiKey', 'openaiKey', 'provider', 'model', 'baseUrl', 'microphone'].some((k) => changed.has(k));
        if (runtimeChanged) syncRuntimeSettings();

        const shouldRestart =
          desktop.getStatus().running && (runtimeChanged || changed.has('engineExecute'));
        if (shouldRestart) desktop.restart({ execute: cfg.engineExecute }).catch(() => {});
        if (changed.has('continuousVoice')) {
          if (cfg.continuousVoice) duplex.start();
          else duplex.stop();
        }
        if (changed.has('islandShortcut')) registerShortcuts();
        updateTrayMenu();
        broadcastState();
        return { ok: true, ...statePayload(), changed: result.changed };
      } catch (err) {
        logger('warn', 'config.update_failed', { message: err.message });
        return { ok: false, error: err.message, ...statePayload() };
      }
    });

    handle('engine:start', async () => desktop.start({ execute: configStore.get().engineExecute }));
    handle('engine:stop', async () => desktop.stop());
    handle('engine:restart', async () => desktop.restart({ execute: configStore.get().engineExecute }));
    handle('engine:send', async (_e, text) => dispatchInstruction(text));

    handle('duplex:status', () => duplex.getStatus());
    handle('duplex:set-enabled', (_e, value) => {
      const enabled = !!value;
      try {
        configStore.update({ continuousVoice: enabled });
      } catch {
        /* ignore */
      }
      const status = enabled ? duplex.start() : duplex.stop();
      broadcastState();
      return { ok: true, ...status };
    });
    handle('duplex:pcm', (_e, base64) => {
      if (!duplex.enabled) return { ok: false, disabled: true };
      try {
        const bytes = Buffer.from(String(base64 || ''), 'base64');
        duplex.feedPcm(bytes);
        return { ok: true, frames: duplex.metrics.pcmFrames };
      } catch (err) {
        return { ok: false, error: err.message };
      }
    });
    handle('duplex:interrupt', () => duplex.interrupt('ui'));
    handle('engine:set-execute', async (_e, value) => {
      const next = !!value;
      try {
        configStore.update({ engineExecute: next });
      } catch {
        /* ignore */
      }
      if (desktop.getStatus().running) await desktop.restart({ execute: next });
      broadcastState();
      return { ok: true, ...statePayload() };
    });
    handle('engine:open-logs', async () => {
      const d = desktop.getStatus();
      const dir = d.info && d.info.logPath ? path.dirname(d.info.logPath) : path.join(userDataDir, 'logs');
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        /* ignore */
      }
      const err = await shell.openPath(dir);
      return { ok: !err, dir, error: err || null };
    });

    handle('window:minimize', (event) => {
      const w = BrowserWindow.fromWebContents(event.sender);
      if (w) w.minimize();
      return { ok: true };
    });
    handle('window:maximize-toggle', (event) => {
      const w = BrowserWindow.fromWebContents(event.sender);
      if (!w) return { ok: false };
      if (w.isMaximized()) w.unmaximize();
      else w.maximize();
      return { ok: true, maximized: w.isMaximized() };
    });
    handle('window:close', (event) => {
      const w = BrowserWindow.fromWebContents(event.sender);
      if (w === state.windows.island) return hideIsland({ restoreClient: true });
      if (w === state.windows.client) {
        hideClientToTray(true);
        return { ok: true, hidden: true };
      }
      return { ok: false };
    });
    handle('window:open-island', () => showIsland());
    handle('window:open-client', () => openClient());
    handle('window:state', (event) => {
      const w = BrowserWindow.fromWebContents(event.sender);
      return { maximized: !!(w && w.isMaximized()) };
    });

    handle('island:get-state', () => ({ visible: state.island.visible, expanded: state.island.expanded }));
    handle('island:expand', () => {
      if (!state.island.visible) return { ok: false };
      setIslandHover(true);
      return { ok: true, visible: true, expanded: state.island.expanded };
    });
    handle('island:request-collapse', () => {
      if (!state.island.visible) return { ok: false };
      setIslandHover(false);
      return { ok: true, visible: true, expanded: state.island.expanded };
    });
    handle('island:shrink', () => ({ ok: true }));
    handle('island:hide', () => hideIsland({ restoreClient: true }));
    handle('island:open-client', () => openClient());
    handle('app:quit', () => {
      setImmediate(() => quitApp());
      return { ok: true };
    });
  }

  /* ------------------------------------------------------------------ *
   * Boot
   * ------------------------------------------------------------------ */

  const onDisplaysChanged = () => {
    if (state.island.visible && state.windows.island && !state.windows.island.isDestroyed()) resizeIsland();
  };
  const onDisplayRemoved = () => {
    if (state.island.displayId != null && !screen.getAllDisplays().some((d) => d.id === state.island.displayId)) {
      state.island.displayId = screen.getPrimaryDisplay().id;
    }
    onDisplaysChanged();
  };
  screen.on('display-metrics-changed', onDisplaysChanged);
  screen.on('display-added', onDisplaysChanged);
  screen.on('display-removed', onDisplayRemoved);
  state.listeners.push(() => {
    try {
      screen.removeListener('display-metrics-changed', onDisplaysChanged);
      screen.removeListener('display-added', onDisplaysChanged);
      screen.removeListener('display-removed', onDisplayRemoved);
    } catch {
      /* ignore */
    }
  });

  const onBeforeQuit = () => {
    state.isQuitting = true;
    try {
      desktop.killSync();
    } catch {
      /* ignore */
    }
  };
  app.on('before-quit', onBeforeQuit);
  state.listeners.push(() => app.removeListener('before-quit', onBeforeQuit));

  registerIpc();
  createClientWindow();
  createIslandWindow();
  createTray();
  state.shortcuts = registerShortcuts();

  const voiceStatus = await proxy.start(17862);
  if (voiceStatus.running) {
    syncRuntimeSettings();
    // Pre-warm the upstream ASR connection so the first utterance skips TLS setup.
    const warmKey = configStore.getApiKey();
    if (warmKey) proxy.warmWithKey(warmKey);
  } else logger('warn', 'voice.proxy_unavailable', { error: voiceStatus.lastError });

  // Start continuous listening alongside F8 push-to-talk (renderer only opens
  // the microphone when continuousVoice is on and not in test mode).
  if (configStore.get().continuousVoice) duplex.start();

  // Check stored keys and start the engine in parallel so F8 voice is ready immediately.
  probeStoredKeys(false).catch(() => {});
  let autoStartPromise = null;
  if (options.engineAutoStart !== false) {
    autoStartPromise = desktop
      .start({ execute: configStore.get().engineExecute })
      .then((res) => {
        if (!res || !res.ok) logger('warn', 'engine.autostart_failed', { error: res && res.error });
        broadcastState();
        return res;
      })
      .catch((err) => {
        logger('warn', 'engine.autostart_failed', { error: err.message });
        return { ok: false, error: err.message };
      });
  }

  if (options.startInIsland) showIsland();

  logger('info', 'app.started', {
    version: APP_VERSION,
    userDataDir,
    voicePort: proxy.port,
    runtimeDir,
    testMode: state.testMode
  });

  function quitApp() {
    state.isQuitting = true;
    try {
      desktop.killSync();
    } catch {
      /* ignore */
    }
    app.quit();
  }

  function prepareQuit() {
    state.isQuitting = true;
    try {
      desktop.killSync();
    } catch {
      /* ignore */
    }
  }

  function disposeSync() {
    state.isQuitting = true;
    stopIslandPoller();
    for (const t of state.timers) clearTimeout(t);
    state.timers.clear();
    try {
      desktop.killSync();
    } catch {
      /* ignore */
    }
    try {
      globalShortcut.unregisterAll();
    } catch {
      /* ignore */
    }
  }

  async function stop() {
    if (state.stopped) return;
    state.stopped = true;
    state.isQuitting = true;
    stopIslandPoller();
    duplex.stop();
    for (const t of state.timers) clearTimeout(t);
    state.timers.clear();
    for (const ch of state.handlers) {
      try {
        ipcMain.removeHandler(ch);
      } catch {
        /* ignore */
      }
    }
    state.handlers = [];
    for (const off of state.listeners) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    state.listeners = [];
    try {
      desktop.killSync();
    } catch {
      /* ignore */
    }
    try {
      await desktop.stop();
    } catch {
      /* ignore */
    }
    try {
      await proxy.stop();
    } catch {
      /* ignore */
    }
    try {
      if (state.tray && !state.tray.isDestroyed()) state.tray.destroy();
    } catch {
      /* ignore */
    }
    state.tray = null;
    for (const key of ['client', 'island']) {
      const w = state.windows[key];
      state.windows[key] = null;
      if (w && !w.isDestroyed()) {
        try {
          w.destroy();
        } catch {
          /* ignore */
        }
      }
    }
    state.island.visible = false;
    state.island.expanded = false;
    if (activeHandle && activeHandle.stop === stop) activeHandle = null;
    logger('info', 'app.stopped', {});
  }

  const handleObj = {
    stop,
    quitApp,
    prepareQuit,
    disposeSync,
    internals: {
      state,
      configStore,
      desktop,
      proxy,
      duplex,
      logger,
      autoStartPromise,
      setIslandHover,
      setIslandPointerProvider: (fn) => {
        islandPointer = typeof fn === 'function' ? fn : () => screen.getCursorScreenPoint();
      }
    },
    openClient,
    hideIsland,
    toggleIsland,
    showIsland,
    resizeIsland,
    hideClientToTray,
    broadcastState,
    probeStoredKeys
  };
  activeHandle = handleObj;
  return handleObj;
}

async function stopApp() {
  if (activeHandle) {
    const h = activeHandle;
    await h.stop();
  }
}

module.exports = { startApp, stopApp, ISLAND_SIZES };
