'use strict';

/**
 * End-to-end check for OpenAurex v2.2 (voice + text desktop engine, minimal UI, DeepSeek default).
 * Run with:  npm run e2e
 */

const { app, globalShortcut } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');

const { startApp } = require('../src/main/app');
const { buildMultipartFile } = require('../src/main/voice-proxy');
const { createMockAsr, makeWavBuffer } = require('./helpers/mock-asr');

const ROOT = path.join(__dirname, '..');
const SHOT_DIR = path.join(ROOT, 'docs', 'screenshots');
const REPORT_FILE = path.join(ROOT, 'docs', 'test-report.json');
const SETTINGS_FILE = path.join(ROOT, 'runtime', 'engine', 'settings.toml');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...args) => console.log('[E2E]', ...args);

app.setName('OpenAurex');
// Some Windows hosts hold a lock on Chromium's Skia Graphite GPU cache, which
// aborts the GPU process at startup. Force software rendering in E2E only.
if (process.platform === 'win32') {
  app.commandLine.appendSwitch('disable-features', 'SkiaGraphite,UseSkiaGraphite');
  app.commandLine.appendSwitch('disable-gpu-sandbox');
  app.commandLine.appendSwitch('use-angle', 'swiftshader');
}
const TEST_USER_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'openaurex-e2e-'));
app.setPath('userData', TEST_USER_DATA);

/** Strip machine-specific paths before committing the report to a public repo. */
function sanitizeReport(value) {
  if (typeof value === 'string') {
    return value
      .split(TEST_USER_DATA).join('<TEST_USER_DATA>')
      .split(ROOT).join('<REPO>')
      .split(os.homedir()).join('<HOME>')
      .replace(/[A-Za-z]:\\Users\\[^\\"'\s]+/g, '<HOME>');
  }
  if (Array.isArray(value)) return value.map(sanitizeReport);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = sanitizeReport(v);
    return out;
  }
  return value;
}

let failure = null;
let handle = null;
let mock = null;
let settingsBackup = null;
const report = { startedAt: new Date().toISOString(), version: '2.3.0', checks: [], screenshots: [], consoleWarnings: [] };

function check(name, condition, detail) {
  const ok = !!condition;
  report.checks.push({ name, ok, detail: detail === undefined ? null : detail });
  log(ok ? 'PASS' : 'FAIL', name, detail === undefined ? '' : JSON.stringify(detail));
  if (!ok) throw new Error(`CHECK FAILED: ${name} ${detail === undefined ? '' : JSON.stringify(detail)}`);
}

async function exec(win, code) {
  return win.webContents.executeJavaScript(code, true);
}

async function waitFor(fn, timeoutMs, label, intervalMs = 70) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (err) {
      last = err.message;
    }
    await sleep(intervalMs);
  }
  throw new Error(`TIMEOUT waiting for ${label} (last=${JSON.stringify(last)})`);
}

async function shot(win, name, cleanToast = true) {
  await sleep(180);
  if (cleanToast) {
    try {
      await win.webContents.executeJavaScript(`(() => { const t = document.querySelector('#toast'); if (t) t.classList.remove('show'); })()`, true);
      await sleep(260);
    } catch {
      /* ignore */
    }
  }
  const img = await win.webContents.capturePage();
  const file = path.join(SHOT_DIR, name);
  fs.writeFileSync(file, img.toPNG());
  report.screenshots.push({ name, bytes: fs.statSync(file).size });
  log('screenshot', name);
}

function postAudio(port, wav, auth = 'Bearer test-key') {
  return new Promise((resolve, reject) => {
    const form = buildMultipartFile('file', 'speech.wav', 'audio/wav', wav);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/tools/asr',
        method: 'POST',
        headers: { Authorization: auth, 'Content-Type': form.contentType, 'Content-Length': form.body.length }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {
            /* ignore */
          }
          resolve({ status: res.statusCode, json, text });
        });
      }
    );
    req.on('error', reject);
    req.write(form.body);
    req.end();
  });
}

function readSettings() {
  return fs.readFileSync(path.join(ROOT, 'runtime', 'engine', 'settings.toml'), 'utf8');
}

function sectionOf(text, name) {
  const start = text.indexOf(`[${name}]`);
  if (start < 0) return '';
  const rest = text.slice(start + name.length + 2);
  const next = rest.search(/\n\[[^\]]+\]/);
  return next < 0 ? rest : rest.slice(0, next);
}

async function waitEngineUp(timeout = 20000) {
  await waitFor(() => handle.internals.desktop.getStatus().state === 'ready', timeout, 'engine process ready');
}

async function waitEngineReady(client, timeout = 20000) {
  await waitFor(
    async () =>
      handle.internals.desktop.getStatus().state === 'ready' &&
      (await exec(client, `document.querySelector('#stage').dataset.state`)) === 'ready',
    timeout,
    'engine ready'
  );
}

async function run() {
  // The app rewrites runtime/engine/settings.toml during provider-switch checks;
  // restore it afterwards so running e2e never dirties the shipped configuration.
  try {
    settingsBackup = fs.readFileSync(SETTINGS_FILE);
  } catch {
    settingsBackup = null;
  }
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  for (const f of fs.readdirSync(SHOT_DIR)) {
    if (f.endsWith('.png')) fs.unlinkSync(path.join(SHOT_DIR, f));
  }

  let islandShortcut = 'Control+Alt+Space';
  try {
    if (globalShortcut.register(islandShortcut, () => {})) globalShortcut.unregister(islandShortcut);
    else islandShortcut = 'Control+Alt+Shift+J';
  } catch {
    islandShortcut = 'Control+Alt+Shift+J';
  }

  mock = await createMockAsr();
  mock.state.replyText = '打开计算器';
  mock.state.delayMs = 6;

  handle = await startApp({
    appRoot: ROOT,
    userDataDir: app.getPath('userData'),
    configPatch: { apiKey: 'test-key', engineExecute: false, microphone: '', islandShortcut },
    env: {},
    importFiles: [],
    asrBaseUrl: mock.url,
    testMode: true,
    engineAutoStart: true
  });

  const { state } = handle.internals;
  const client = state.windows.client;
  const island = state.windows.island;
  for (const [name, win] of [['client', client], ['island', island]]) {
    win.webContents.on('console-message', (...args) => {
      let level = args[1];
      let message = args[2];
      if (args[0] && typeof args[0] === 'object' && 'message' in args[0]) {
        level = args[0].level;
        message = args[0].message;
      }
      if (level === 3 || level === 'error' || level === 2) report.consoleWarnings.push({ window: name, level, message: String(message).slice(0, 400) });
    });
    win.webContents.on('render-process-gone', (_e, details) => report.consoleWarnings.push({ window: name, level: 'gone', message: JSON.stringify(details) }));
  }

  // ---- 1. Startup animation + minimal home ----
  const bootState = await exec(client, `(() => { const a = document.querySelector('#app'); const b = document.querySelector('.boot'); const g = document.querySelector('.boot-glyph'); const w = document.querySelector('.boot-word'); return { classes: a ? a.className : '', hasBoot: !!b, hasGlyph: !!g, word: w ? w.textContent : '', bootAnimation: g ? getComputedStyle(g).animationName : '' }; })()`);
  check('startup animation present on launch', /booting|ready/.test(bootState.classes) && bootState.hasBoot && bootState.hasGlyph && bootState.word === 'OpenAurex' && /bootGlyph/.test(bootState.bootAnimation), bootState);
  await waitFor(() => exec(client, `document.querySelector('#app').classList.contains('ready')`), 4000, 'boot animation finished');
  check('boot animation hands over to the stage', true);

  await waitFor(() => exec(client, `document.querySelector('#keyDot').className === 'ok'`), 8000, 'DeepSeek key probe ok');
  await waitEngineReady(client, 20000);
  await sleep(200);

  const home = await exec(
    client,
    `(() => ({
      title: document.title,
      keyDot: document.querySelector('#keyDot').className,
      stage: document.querySelector('#stage').dataset.state,
      noteHidden: document.querySelector('#stageNote').hidden,
      keyHint: document.querySelector('.key-hint kbd').textContent,
      placeholder: document.querySelector('#cmdInput').placeholder,
      sendDisabled: document.querySelector('#btnSendCmd').disabled,
      heardHidden: document.querySelector('#heardBox').hidden,
      logs: document.querySelectorAll('#logLines .log-item').length,
      islandText: document.querySelector('#btnOpenIsland').textContent.trim(),
      // minimal: no marketing / hint blocks
      textNodes: document.querySelectorAll('.hero, .examples, .foot, .brand-sub, #voiceSub, #logEmpty, .suggest-card').length,
      visibleButtons: document.querySelectorAll('.titlebar button, .main button').length,
      viewport: innerWidth + 'x' + innerHeight
    }))()`
  );
  check('home is minimal: mic + F8 chip + composer only', home.title === 'OpenAurex' && home.keyDot === 'ok' && home.stage === 'ready' && home.noteHidden === true && home.keyHint === 'F8' && home.placeholder === '输入指令' && home.sendDisabled === true && home.heardHidden === true && home.logs === 0 && home.textNodes === 0 && home.islandText === '', home);
  check('client shows almost no text nodes', home.visibleButtons <= 10, { buttons: home.visibleButtons, viewport: home.viewport });

  const sb = await exec(client, `(() => ({ model: document.querySelector('#sbModelText').textContent, engine: document.querySelector('#sbEngine').textContent, voice: document.querySelector('#sbVoice').textContent }))()`);
  check('status bar shows model, engine and voice state', /DeepSeek/.test(sb.model) && sb.engine.length > 0 && sb.voice.length > 0, sb);

  const layout = await exec(client, `(() => { const main = document.querySelector('.main'); const log = document.querySelector('#log'); const cs = getComputedStyle(main); return { padTop: parseFloat(cs.paddingTop), logH: Math.round(log.getBoundingClientRect().height), viewportH: innerHeight }; })()`);
  check('client layout is compact with a full-height activity log', layout.padTop <= 8 && layout.logH > layout.viewportH * 0.35, layout);

  const finalBoot0 = await exec(client, `window.openaurex.bootstrap()`);
  check('version, maker and DeepSeek default', finalBoot0.app.version === '2.3.0' && finalBoot0.app.maker === 'Aurex Technology' && finalBoot0.config.provider === 'deepseek' && finalBoot0.config.model === 'deepseek-flash', { app: finalBoot0.app, provider: finalBoot0.config.provider, model: finalBoot0.config.model });
  const voice = handle.internals.proxy.getStatus();
  const engineStatus = handle.internals.desktop.getStatus();
  check('voice proxy + OpenAurex runtime ready', voice.running === true && /runtime[\\/]engine/.test(engineStatus.runtimeDir || '') && /deepseek/i.test(engineStatus.info.model || ''), { port: voice.port, model: engineStatus.info.model });
  let settingsText = readSettings();
  check(
    'runtime settings: DeepSeek provider, proxy ASR, effort none',
    /\[model\][\s\S]*?provider = "deepseek"/.test(settingsText) &&
      sectionOf(settingsText, 'transcribe.deepseek').includes(`url = "http://127.0.0.1:${voice.port}"`) &&
      sectionOf(settingsText, 'transcribe.deepseek').includes('key_env = "DEEPSEEK_API_KEY"') &&
      /effort = "none"/.test(sectionOf(settingsText, 'provider.deepseek')),
    { port: voice.port }
  );
  check('island shortcut is Ctrl+Alt+Space (fallback only if already held)', finalBoot0.shortcuts.island.accelerator === islandShortcut, finalBoot0.shortcuts.island);
  await shot(client, '01-voice-home.png');

  // ---- 2. Voice -> ASR proxy -> action (no thinking shown) ----
  const wav = makeWavBuffer({ sampleRate: 48000, seconds: 1.2, silenceHead: 0.4, silenceTail: 0.5 });
  mock.state.replyText = '嗯，打开既是本';
  mock.state.delayMs = 450;
  const pendingAsr = postAudio(voice.port, wav, 'Bearer test-key');
  await waitFor(
    () =>
      exec(
        client,
        `(() => { const s = document.querySelector('#stage'); const w = document.querySelector('#wave'); return s.classList.contains('is-listening') && w.classList.contains('is-live') && document.querySelector('#sbVoice').textContent === '语音识别中'; })()`
      ),
    2500,
    'client listening animation while ASR runs'
  );
  check('client shows voice-input animation while recognizing', true);
  const asrRes = await pendingAsr;
  mock.state.delayMs = 6;
  check('ASR proxy trims, downsamples and cleans transcript', asrRes.status === 200 && asrRes.json.text === '打开记事本' && mock.state.lastWav.sampleRate === 16000 && mock.state.lastWav.channels === 1 && mock.state.lastWav.dataSize < (wav.length - 44) * 0.45, { text: asrRes.json && asrRes.json.text, wav: mock.state.lastWav });
  await waitFor(() => exec(client, `(() => { const h = document.querySelector('#heardBox'); const c = document.querySelector('#asrChip'); return !h.hidden && document.querySelector('#heardText').textContent === '打开记事本' && !c.hidden && /^\\d+(\\.\\d+)? ms$/.test(c.textContent) && !document.querySelector('#stage').classList.contains('is-listening'); })()`), 3000, 'heard transcript + ASR time');

  handle.internals.desktop.emit('event', { type: 'voice', text: '打开记事本' });
  handle.internals.desktop.emit('event', { type: 'line', kind: 'action', text: '打开「记事本」' });
  handle.internals.desktop.emit('event', { type: 'line', kind: 'meta', text: '首个动作：0.5s' });
  handle.internals.desktop.emit('event', { type: 'line', kind: 'text', text: '思考过程：先找到记事本，再打开它' });
  handle.internals.desktop.emit('event', { type: 'line', kind: 'system', text: '分析：用户想打开记事本' });
  await waitFor(() => exec(client, `(() => { const cmd = document.querySelector('#logLines .log-cmd'); const act = document.querySelector('#logLines .log-action'); return cmd && cmd.textContent.includes('打开记事本') && act && act.textContent.includes('打开「记事本」') && document.querySelector('#stage').dataset.state === 'working'; })()`), 3000, 'voice command + action rendered');
  const voiceUi = await exec(client, `(() => ({ logs: [...document.querySelectorAll('#logLines .log-item')].map((n) => ({ cls: n.className, text: n.textContent })), total: document.querySelectorAll('#logLines .log-item').length, asr: document.querySelector('#asrChip').textContent, asrTitle: document.querySelector('#asrChip').title, stage: document.querySelector('#stage').dataset.state }))()`);
  check('only transcript + action are logged (thinking/meta/text dropped)', voiceUi.total === 2 && voiceUi.logs[0].cls.includes('log-cmd') && voiceUi.logs[1].cls.includes('log-action') && !/思考|首个动作|分析/.test(voiceUi.logs.map((l) => l.text).join(' ')), voiceUi);
  check('ASR tooltip shows upload savings', /识别 .*音频 .*上传 \d+ KB（原 \d+ KB）/.test(voiceUi.asrTitle), voiceUi.asrTitle);
  await shot(client, '02-voice-actions.png');

  await waitFor(() => exec(client, `document.querySelector('#stage').dataset.state === 'ready'`), 6000, 'idle after actions');
  check('transcript and action log stay after idle', await exec(client, `document.querySelector('#heardText').textContent === '打开记事本' && document.querySelector('#logLines .log-action').textContent.includes('打开「记事本」')`));

  handle.internals.desktop.emit('event', { type: 'line', kind: 'error', text: '未检测到语音，请检查麦克风' });
  await waitFor(() => exec(client, `!!document.querySelector('#logLines .log-error')`), 2000, 'engine error shown');
  check('errors are shown inline', true);

  // ---- 3. Text input through IPC (real engine call stubbed so no cloud request) ----
  const desktop = handle.internals.desktop;
  const sentToEngine = [];
  desktop.send = async (text) => {
    sentToEngine.push(text);
    return { ok: true, queued: false };
  };
  await exec(client, `(() => { const i = document.querySelector('#cmdInput'); i.value = '打开 VS Code'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  check('text composer enables send when text is typed', (await exec(client, `document.querySelector('#btnSendCmd').disabled`)) === false);
  await exec(client, `document.querySelector('#cmdInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await waitFor(() => exec(client, `(() => { const cmd = [...document.querySelectorAll('#logLines .log-cmd')].pop(); return cmd && cmd.textContent.includes('打开 VS Code') && cmd.querySelector('.log-tag').textContent === '文字' && document.querySelector('#heardText').textContent === '打开 VS Code' && document.querySelector('#asrChip').hidden === true && document.querySelector('#stage').dataset.state === 'working'; })()`), 2500, 'typed command shown');
  await waitFor(() => sentToEngine.includes('打开 VS Code'), 2000, 'typed command sent to engine');
  desktop.emit('event', { type: 'line', kind: 'action', text: '打开 VS Code' });
  await waitFor(() => exec(client, `(() => { const acts = [...document.querySelectorAll('#logLines .log-action')]; return acts.length >= 2 && acts[acts.length - 1].textContent.includes('打开 VS Code'); })()`), 2000, 'typed command action rendered');
  const typedUi = await exec(client, `(() => { const cmd = [...document.querySelectorAll('#logLines .log-cmd')].pop(); return { tag: cmd.querySelector('.log-tag').textContent, text: cmd.textContent, input: document.querySelector('#cmdInput').value }; })()`);
  check('text command goes through IPC and renders with 文字 tag', sentToEngine.length === 1 && typedUi.tag === '文字' && typedUi.input === '', typedUi);

  // Zero-token local fast path for safe, exact app launches.
  await exec(client, `(() => { const i = document.querySelector('#cmdInput'); i.value = '打开计算器'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#btnSendCmd').click(); })()`);
  await waitFor(() => exec(client, `document.querySelector('#logLines').textContent.includes('打开计算器（预演）')`), 2000, 'local fast path executed');
  check('common app launch runs locally with zero model tokens', sentToEngine.length === 1);

  // ---- 3b. Local sketch skill: “打开画图画个鸭子” (dry-run in test mode) ----
  await exec(client, `(() => { const i = document.querySelector('#cmdInput'); i.value = '打开画图画个鸭子'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await exec(client, `document.querySelector('#cmdInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await waitFor(() => exec(client, `(() => { const acts = [...document.querySelectorAll('#logLines .log-action')]; return acts.some((n) => n.textContent.includes('在画图里画一只鸭子')) && acts.some((n) => n.textContent.includes('画好了：一只鸭子')); })()`), 4000, 'sketch plan rendered');
  check('sketch command runs locally without the model', sentToEngine.length === 1);

  // ---- 4. Engine stop / start ----
  await exec(client, `document.querySelector('#btnEngineToggle').click()`);
  await waitFor(async () => desktop.getStatus().state === 'stopped' && (await exec(client, `document.querySelector('#stage').dataset.state`)) !== 'working', 6000, 'engine stopped');
  check('stop button stops engine', (await exec(client, `document.querySelector('#btnEngineToggle use').getAttribute('href')`)) === '#i-play');
  await exec(client, `document.querySelector('#btnEngineToggle').click()`);
  await waitEngineReady(client, 20000);
  check('start button brings engine back to ready', (await exec(client, `document.querySelector('#btnEngineToggle use').getAttribute('href')`)) === '#i-stop');
  await sleep(200);

  // ---- 5. Settings: key, model provider, microphone ----
  await exec(client, `document.querySelector('#keyChip').click()`);
  await waitFor(() => exec(client, `!document.querySelector('#settingsModal').hidden`), 1500, 'settings modal open');
  const modal0 = await exec(
    client,
    `(() => ({
      ds: document.querySelector('#dsKeyStatus').textContent,
      provider: document.querySelector('#providerSeg button.active').dataset.provider,
      baseUrl: document.querySelector('#setBaseUrl').value,
      model: document.querySelector('#setModel').value,
      openaiHidden: document.querySelector('#openaiKeyRow').hidden,
      keyValue: document.querySelector('#setApiKey').value,
      mic: document.querySelector('#setMic').value,
      hintCount: document.querySelectorAll('.modal .hint, .modal-foot').length,
      providerButtons: document.querySelectorAll('#providerSeg button').length
    }))()`
  );
  check('settings modal minimal: DeepSeek key + model + mic', modal0.ds.includes('已连接') && modal0.provider === 'deepseek' && modal0.baseUrl === 'https://api.deepseek.com' && modal0.model === 'deepseek-flash' && modal0.openaiHidden === true && modal0.keyValue === '' && modal0.hintCount === 0 && modal0.providerButtons === 2, modal0);
  await shot(client, '03-settings.png');

  await exec(client, `(() => { const i = document.querySelector('#setApiKey'); i.value = 'wrong-key'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#btnSaveKey').click(); })()`);
  await waitFor(() => exec(client, `document.querySelector('#keyDot').className === 'err' && !document.querySelector('#banner').hidden && document.querySelector('#dsKeyStatus').textContent.includes('失败')`), 6000, 'invalid DeepSeek key');
  await sleep(700);
  await waitEngineUp(20000);
  await shot(client, '04-key-invalid.png');
  await exec(client, `(() => { const i = document.querySelector('#setApiKey'); i.value = 'test-key'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#btnSaveKey').click(); })()`);
  await waitFor(() => exec(client, `document.querySelector('#keyDot').className === 'ok' && document.querySelector('#banner').hidden === true`), 6000, 'DeepSeek key restored');
  await sleep(700);
  await waitEngineReady(client, 20000);
  check('DeepSeek key invalid/recover flow works', true);

  await exec(client, `document.querySelector('#providerSeg button[data-provider="openai"]').click()`);
  const openaiForm = await exec(client, `({ active: document.querySelector('#providerSeg button.active').dataset.provider, base: document.querySelector('#setBaseUrl').value, model: document.querySelector('#setModel').value, rowShown: !document.querySelector('#openaiKeyRow').hidden })`);
  check('selecting compatible provider fills defaults and reveals key field', openaiForm.active === 'openai' && openaiForm.base === 'https://api.openai.com/v1' && openaiForm.model === 'gpt-6.1-terra' && openaiForm.rowShown === true, openaiForm);
  await exec(client, `(() => { document.querySelector('#setBaseUrl').value = ${JSON.stringify(mock.url)}; document.querySelector('#setModel').value = 'gpt-test'; const k = document.querySelector('#setOpenaiKey'); k.value = 'test-key'; k.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#btnSaveModel').click(); })()`);
  await waitFor(() => exec(client, `document.querySelector('#modelStatus').textContent.includes('已连接') && document.querySelector('#keyDot').className === 'ok'`), 8000, 'compatible provider saved + probed');
  await sleep(700);
  await waitEngineReady(client, 22000);
  settingsText = readSettings();
  const oaSec = sectionOf(settingsText, 'provider.openai');
  const trSec = sectionOf(settingsText, 'transcribe.deepseek');
  check(
    'runtime settings switched to the compatible model, speech still DeepSeek ASR proxy',
    /provider = "openai"/.test(sectionOf(settingsText, 'model')) &&
      oaSec.includes('model = "gpt-test"') &&
      oaSec.includes(`url = "${mock.url}"`) &&
      oaSec.includes('transcribe = "deepseek"') &&
      oaSec.includes('key_env = "OPENAI_API_KEY"') &&
      trSec.includes(`url = "http://127.0.0.1:${voice.port}"`) &&
      trSec.includes('key_env = "DEEPSEEK_API_KEY"'),
    { openai: oaSec.trim().split('\n').slice(0, 8), transcribe: trSec.trim() }
  );
  check('OpenAurex engine boots with the compatible provider', /gpt-test/.test(desktop.getStatus().info.model || ''), desktop.getStatus().info.model);
  await shot(client, '05-provider-openai.png');

  await exec(client, `document.querySelector('#providerSeg button[data-provider="deepseek"]').click()`);
  await exec(client, `document.querySelector('#btnSaveModel').click()`);
  await waitFor(() => exec(client, `document.querySelector('#modelStatus').textContent.includes('已连接') && document.querySelector('#keyDot').className === 'ok'`), 8000, 'DeepSeek provider restored');
  await sleep(700);
  await waitEngineReady(client, 22000);
  settingsText = readSettings();
  check('switching back restores DeepSeek defaults', /provider = "deepseek"/.test(sectionOf(settingsText, 'model')) && sectionOf(settingsText, 'provider.deepseek').includes('model = "deepseek-flash"') && sectionOf(settingsText, 'provider.deepseek').includes('url = "https://api.deepseek.com"') && /deepseek/i.test(desktop.getStatus().info.model || ''), desktop.getStatus().info.model);
  report.providerSwitch = { openaiModel: 'gpt-test', openaiBaseUrl: mock.url, voiceProxyPort: voice.port, finalProvider: 'deepseek', finalModel: desktop.getStatus().info.model };

  await exec(client, `(() => { const i = document.querySelector('#setMic'); i.value = 'USB'; i.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#btnSaveMic').click(); })()`);
  await waitFor(() => readSettings().includes('microphone = "USB"'), 3000, 'microphone saved');
  await sleep(700);
  await waitEngineReady(client, 22000);
  check('microphone syncs to engine runtime', sectionOf(readSettings(), 'audio').includes('microphone = "USB"'));
  await exec(client, `document.querySelector('#btnSettingsClose').click()`);
  await waitFor(() => exec(client, `document.querySelector('#settingsModal').hidden`), 1500, 'settings closed');

  // ---- 6. Island: opening hides the client; voice + text both work ----
  if (client.isMinimized()) {
    client.restore();
    await sleep(250);
  }
  if (!client.isVisible() && !state.island.visible) {
    client.show();
    await sleep(250);
  }
  check('client visible before opening island', client.isVisible() === true && island.isVisible() === false);

  // Virtual pointer far away so the real cursor cannot accidentally hover the island.
  let virtualCursor = { x: -4000, y: -4000 };
  handle.internals.setIslandPointerProvider(() => virtualCursor);

  await exec(client, `document.querySelector('#btnOpenIsland').click()`);
  await waitFor(() => island.isVisible() === true && state.island.visible === true, 3000, 'island visible');
  await sleep(420);
  const islandOpen = { clientVisible: client.isVisible(), islandVisible: island.isVisible(), bounds: island.getBounds(), expanded: state.island.expanded };
  check('opening the island hides the client and starts collapsed', islandOpen.clientVisible === false && islandOpen.islandVisible === true && islandOpen.expanded === false && islandOpen.bounds.width === 472, islandOpen);
  const islandInfo = await exec(
    island,
    `(() => ({
      pillText: document.querySelector('#pill').textContent.trim(),
      dot: document.querySelector('#pillDot').className,
      micState: document.querySelector('#vMic').dataset.state,
      keyHint: document.querySelector('.key-hint kbd').textContent,
      placeholder: document.querySelector('#islandInput').placeholder,
      sendDisabled: document.querySelector('#btnIslandSend').disabled,
      heardHidden: document.querySelector('#heard').hidden,
      stepsHidden: document.querySelector('#steps').hidden,
      noHints: !document.querySelector('#hints'),
      noFoot: !document.querySelector('.exp-foot'),
      noStatus: !document.querySelector('#vStatus')
    }))()`
  );
  check('island is minimal: orb + dot + F8 chip + composer', islandInfo.pillText === '' && /ok|warn|err/.test(islandInfo.dot) && islandInfo.keyHint === 'F8' && islandInfo.placeholder === '输入指令' && islandInfo.sendDisabled === true && islandInfo.heardHidden === true && islandInfo.stepsHidden === true && islandInfo.noHints && islandInfo.noFoot && islandInfo.noStatus, islandInfo);

  // Hover: pointer enters the collapsed pill -> island morphs into the full card in place.
  const ib = island.getBounds();
  virtualCursor = { x: ib.x + 472 / 2, y: ib.y + 6 + 23 };
  await waitFor(async () => state.island.expanded === true && (await exec(island, `document.querySelector('#island').classList.contains('expanded')`)), 2000, 'island expands on hover');
  await sleep(520);
  const hoverGeo = await exec(island, `(() => { const el = document.querySelector('#island'); const r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), expanded: el.classList.contains('expanded') }; })()`);
  check('hover expands the island in place without resizing the window', state.island.expanded === true && hoverGeo.expanded === true && hoverGeo.w === 416 && hoverGeo.h === 330 && hoverGeo.x === 28 && island.getBounds().width === 472, hoverGeo);
  await shot(island, '06-island-ready.png');

  await exec(island, `(() => { const i = document.querySelector('#islandInput'); i.value = '打开 VS Code'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  check('island send enables on text', (await exec(island, `document.querySelector('#btnIslandSend').disabled`)) === false);
  await exec(island, `document.querySelector('#islandInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await waitFor(() => exec(island, `document.querySelector('#heardText').textContent === '打开 VS Code' && document.querySelector('#asrChip').hidden === true && document.querySelector('#vMic').dataset.state === 'working'`), 2500, 'island typed command shown');
  await waitFor(() => sentToEngine.includes('打开 VS Code'), 2000, 'island typed command sent to engine');
  desktop.emit('event', { type: 'line', kind: 'action', text: '打开 VS Code 窗口' });
  desktop.emit('event', { type: 'line', kind: 'text', text: '思考过程：找到设置入口' });
  await waitFor(() => exec(island, `(() => { const s = document.querySelector('#steps'); return !s.hidden && s.textContent.includes('打开 VS Code 窗口') && !s.textContent.includes('思考过程'); })()`), 2000, 'island typed action rendered');
  check('island typed command works, thinking hidden', true);

  mock.state.replyText = '把当前窗口最大化';
  mock.state.delayMs = 420;
  const pendingIslandAsr = postAudio(voice.port, wav, 'Bearer test-key');
  await waitFor(
    () =>
      exec(
        island,
        `(() => { const el = document.querySelector('#island'); const mic = document.querySelector('#vMic'); const wave = document.querySelector('#vWave'); return el.classList.contains('is-listening') && mic.dataset.state === 'listening' && wave.classList.contains('is-live'); })()`
      ),
    2500,
    'island listening animation'
  );
  check('island shows voice-input animation while recognizing', true);
  const asr2 = await pendingIslandAsr;
  mock.state.delayMs = 6;
  check('second voice request recognized', asr2.status === 200 && asr2.json.text === '把当前窗口最大化', asr2.json);
  desktop.emit('event', { type: 'voice', text: '把当前窗口最大化' });
  desktop.emit('event', { type: 'line', kind: 'action', text: '最大化当前窗口' });
  desktop.emit('event', { type: 'line', kind: 'meta', text: '首个动作：0.4s' });
  await waitFor(
    () =>
      exec(
        island,
        `(() => { const h = document.querySelector('#heard'); const steps = document.querySelector('#steps'); return !h.hidden && document.querySelector('#heardText').textContent === '把当前窗口最大化' && !steps.hidden && steps.textContent.includes('最大化当前窗口') && document.querySelector('#vMic').dataset.state === 'working' && !document.querySelector('#island').classList.contains('is-listening'); })()`
      ),
    3000,
    'island voice transcript + action'
  );
  const islandVoice = await exec(island, `(() => ({ heard: document.querySelector('#heardText').textContent, asr: document.querySelector('#asrChip').textContent, steps: [...document.querySelectorAll('#steps .step')].map((n) => ({ cls: n.className, text: n.textContent })), mic: document.querySelector('#vMic').dataset.state }))()`);
  check('island shows transcript, latency and only the action step', islandVoice.mic === 'working' && islandVoice.steps.length === 1 && islandVoice.steps[0].text.includes('最大化当前窗口') && /^\d+(\.\d+)? ms$/.test(islandVoice.asr), islandVoice);
  check('client stays hidden while island is used', client.isVisible() === false);
  await shot(island, '07-island-voice.png');

  // Leave: pointer exits the card -> island collapses back to the pill in place.
  virtualCursor = { x: -4000, y: -4000 };
  await waitFor(async () => state.island.expanded === false && (await exec(island, `!document.querySelector('#island').classList.contains('expanded')`)), 2500, 'island collapses when pointer leaves');
  await sleep(4400);
  const pill = await exec(island, `(() => { const el = document.querySelector('#island'); const r = el.getBoundingClientRect(); return { dot: document.querySelector('#pillDot').className, cls: el.className, iw: innerWidth, rect: [Math.round(r.width), Math.round(r.height)] }; })()`);
  report.collapsed = { pill, bounds: island.getBounds() };
  check('collapsed pill shows status via a single dot', /ok/.test(pill.dot) && pill.rect[0] === 220 && pill.rect[1] === 46 && pill.iw === 472, pill);
  check('collapsed island keeps the client hidden and the window fixed', island.isVisible() === true && client.isVisible() === false && island.getBounds().width === 472);
  await shot(island, '08-island-collapsed.png');

  // Hover again, then close via the button; closing restores the client with shared activity.
  virtualCursor = { x: ib.x + 472 / 2, y: ib.y + 6 + 23 };
  await waitFor(() => state.island.expanded === true, 2000, 'island re-expanded on hover');
  await sleep(480);
  await exec(island, `document.querySelector('#btnClose').click()`);
  await waitFor(() => island.isVisible() === false && client.isVisible() === true, 3000, 'client restored after closing island');
  await sleep(300);
  const afterIsland = await exec(client, `({ heard: document.querySelector('#heardText').textContent, logText: document.querySelector('#logLines').textContent, voiceTagged: [...document.querySelectorAll('#logLines .log-cmd .log-tag')].some((n) => n.textContent === '语音'), textTagged: [...document.querySelectorAll('#logLines .log-cmd .log-tag')].some((n) => n.textContent === '文字') })`);
  check('closing island restores client with island voice + text activity', island.isVisible() === false && client.isVisible() === true && afterIsland.heard === '把当前窗口最大化' && afterIsland.logText.includes('打开 VS Code 窗口') && afterIsland.logText.includes('最大化当前窗口') && afterIsland.voiceTagged && afterIsland.textTagged, afterIsland);
  await shot(client, '09-client-after-island.png');

  // Reopen, hover, and hide with Escape.
  virtualCursor = { x: -4000, y: -4000 };
  await exec(client, `document.querySelector('#btnOpenIsland').click()`);
  await waitFor(() => island.isVisible() === true && state.island.visible === true && state.island.expanded === false, 3000, 'island reopened collapsed');
  const ib2 = island.getBounds();
  virtualCursor = { x: ib2.x + 472 / 2, y: ib2.y + 6 + 23 };
  await waitFor(() => state.island.expanded === true, 2000, 'island hover-expanded again');
  await exec(island, `window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await waitFor(() => island.isVisible() === false && client.isVisible() === true, 3000, 'escape hides island and restores client');
  check('escape hides the hover-expanded island', state.island.expanded === false);

  // ---- 7. Real OpenAurex engine binary -> WAV -> local voice proxy -> mock ASR ----
  {
    const wavPath = path.join(app.getPath('userData'), 'voice-test.wav');
    fs.writeFileSync(wavPath, makeWavBuffer({ sampleRate: 48000, seconds: 1.0, silenceHead: 0.2, silenceTail: 0.3 }));
    mock.state.replyText = '嗯，打开既是本';
    const runtimePath = path.join(ROOT, 'runtime', 'engine');
    const exe = path.join(runtimePath, 'openaurex.exe');
    const child = spawn(exe, ['run', '--wav', wavPath, '--once', '20'], {
      cwd: runtimePath,
      windowsHide: true,
      env: { ...process.env, DEEPSEEK_API_KEY: 'test-key', OPENAI_API_KEY: '', NO_COLOR: '1' }
    });
    let outText = '';
    child.stdout.on('data', (d) => {
      outText += d.toString('utf8');
    });
    child.stderr.on('data', (d) => {
      outText += d.toString('utf8');
    });
    const started = Date.now();
    while (Date.now() - started < 16000) {
      if (/语音：打开记事本/.test(outText)) break;
      if (child.exitCode !== null) break;
      await sleep(120);
    }
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await sleep(300);
    const recognized = /语音：打开记事本/.exec(outText);
    report.realEngineVoice = { recognized: recognized ? recognized[0] : null, elapsedMs: Date.now() - started, transcribeErrors: (outText.match(/转写失败/g) || []).length };
    check('real OpenAurex engine transcribes through the local voice proxy', !!recognized, report.realEngineVoice);
  }

  // ---- 7b. Full-duplex continuous voice + barge-in correction ----
  const duplex = handle.internals.duplex;
  await waitFor(() => duplex && duplex.enabled === true, 2000, 'continuous voice enabled');
  const dupChip = await exec(client, `(() => ({ on: document.querySelector('#sbDuplex').dataset.on, role: document.querySelector('#sbDuplex').getAttribute('role') }))()`);
  check('client exposes continuous-voice switch', dupChip.on === '1' && dupChip.role === 'switch', dupChip);

  const makeSpeechPcm = (amp = 1800) => {
    const rate = 16000;
    const frame = 320;
    const speechFrames = 60; // 1.2 s
    const silenceFrames = 20; // 0.4 s tail for 240 ms hangover
    const pcm = new Int16Array((speechFrames + silenceFrames) * frame);
    for (let i = 0; i < speechFrames; i++) {
      for (let j = 0; j < frame; j++) {
        const n = i * frame + j;
        pcm[n] = Math.round(amp * Math.sin((2 * Math.PI * 440 * n) / rate));
      }
    }
    return pcm;
  };

  const beforeM = duplex.getStatus().metrics;
  state.working = true; // simulate engine executing so speech triggers barge-in
  mock.state.replyQueue = ['不是，换成记事本', '停，别做了'];
  duplex.feedPcm(makeSpeechPcm());
  await waitFor(() => duplex.metrics.asrOk >= beforeM.asrOk + 1, 3000, 'duplex ASR utterance 1');
  duplex.feedPcm(makeSpeechPcm());
  await waitFor(() => duplex.metrics.asrOk >= beforeM.asrOk + 2, 3000, 'duplex ASR utterance 2');
  await sleep(120);
  const afterM = duplex.getStatus().metrics;
  const duplexDetail = {
    bargeIns: afterM.bargeIns - beforeM.bargeIns,
    bargeInMsAvg: afterM.bargeInMsAvg,
    localCancels: afterM.localCancels - beforeM.localCancels,
    corrections: afterM.corrections - beforeM.corrections,
    savedTokens: afterM.savedTokens - beforeM.savedTokens,
    sentCorrection: sentToEngine.includes('改：记事本'),
    clientLog: await exec(client, `document.querySelector('#logLines').textContent`)
  };
  check('full-duplex barge-in fires while engine is working', duplexDetail.bargeIns >= 2 && duplexDetail.bargeInMsAvg > 0 && duplexDetail.bargeInMsAvg < 500, duplexDetail);
  check('barge-in correction canonicalized and cancel resolved locally', duplexDetail.sentCorrection && duplexDetail.localCancels >= 1 && duplexDetail.clientLog.includes('改：记事本'), duplexDetail);
  state.working = false;
  report.duplex = duplexDetail;

  // ---- 8. Final report ----
  const finalBoot = await exec(client, `window.openaurex.bootstrap()`);
  report.final = {
    provider: finalBoot.config.provider,
    model: finalBoot.config.model,
    baseUrl: finalBoot.config.baseUrl,
    key: finalBoot.key,
    providerKey: finalBoot.providerKey,
    voice: { running: voice.running, port: voice.port, ok: handle.internals.proxy.stats.ok, err: handle.internals.proxy.stats.err },
    engine: { state: desktop.getStatus().state, execute: desktop.getStatus().execute, model: desktop.getStatus().info.model },
    mockAsr: { counts: mock.state.counts, lastWav: mock.state.lastWav },
    shortcut: finalBoot.shortcuts.island,
    sentToEngine
  };
  check('voice requests went through the accelerator (UI flow + real engine)', handle.internals.proxy.stats.ok >= 3 && mock.state.counts.asr >= 3, { voice: report.final.voice, mockAsr: mock.state.counts });
  check('final state back on DeepSeek default with valid keys', finalBoot.config.provider === 'deepseek' && finalBoot.config.model === 'deepseek-flash' && finalBoot.key.state === 'ready' && desktop.getStatus().state === 'ready', { provider: finalBoot.config.provider, key: finalBoot.key.state, engine: desktop.getStatus().state });
  check('no renderer console errors were recorded', report.consoleWarnings.filter((w) => w.level === 'error' || w.level === 3 || w.level === 'gone').length === 0, report.consoleWarnings);
}

async function cleanup() {
  try {
    if (handle) await handle.stop();
  } catch (err) {
    log('cleanup handle error', err.message);
  }
  try {
    if (mock) await mock.close();
  } catch {
    /* ignore */
  }
  if (settingsBackup) {
    try {
      fs.writeFileSync(SETTINGS_FILE, settingsBackup);
    } catch {
      /* ignore */
    }
    settingsBackup = null;
  }
}

app
  .whenReady()
  .then(async () => {
    const killer = setTimeout(() => {
      log('GLOBAL TIMEOUT');
      failure = failure || new Error('global timeout');
      cleanup().finally(() => app.exit(2));
    }, 190000);
    try {
      await run();
      log('ALL CHECKS PASSED');
    } catch (err) {
      failure = err;
      log('E2E FAILED:', err && err.stack ? err.stack : err);
      try {
        if (handle && handle.internals.state.windows.client && !handle.internals.state.windows.client.isDestroyed()) await shot(handle.internals.state.windows.client, '99-failure-client.png', false);
        if (handle && handle.internals.state.windows.island && handle.internals.state.windows.island.isVisible()) await shot(handle.internals.state.windows.island, '99-failure-island.png', false);
      } catch {
        /* ignore */
      }
    } finally {
      clearTimeout(killer);
      report.finishedAt = new Date().toISOString();
      report.ok = !failure;
      report.error = failure ? String(failure.message || failure) : null;
      fs.mkdirSync(path.dirname(REPORT_FILE), { recursive: true });
      fs.writeFileSync(REPORT_FILE, JSON.stringify(sanitizeReport(report), null, 2), 'utf8');
      await cleanup();
      app.exit(failure ? 1 : 0);
    }
  })
  .catch((err) => {
    console.error('[E2E] startup error', err);
    fs.writeFileSync(REPORT_FILE, JSON.stringify(sanitizeReport({ ok: false, error: String(err && err.stack ? err.stack : err) }), null, 2), 'utf8');
    app.exit(1);
  });
