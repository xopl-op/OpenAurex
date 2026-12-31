'use strict';

/**
 * Aurex Voice Proxy — local speech-to-text accelerator for the OpenAurex engine.
 *
 * The engine POSTs its push-to-talk recording to this loopback server (instead
 * of directly to DeepSeek):
 *   engine  --WAV 48k-->  voice proxy  --trimmed/downsampled WAV-->  DeepSeek /v1/tools/asr
 *
 * What it adds without extra UI or model round-trips:
 *   - keep-alive upstream connection, pre-warmed when the app starts and when a voice session opens
 *   - removes DC / low-frequency rumble with a gentle 65 Hz high-pass
 *   - trims leading/trailing silence with an adaptive noise floor (keeps soft onsets)
 *   - picks the stronger stereo channel and averages when both carry speech
 *   - anti-aliased polyphase windowed-sinc resampling to 16k PCM16 (smaller upload, cleaner speech band)
 *   - peak-normalizes quiet recordings without clipping
 *   - one quick retry on 429/5xx/network failure before the engine's slower retry
 *   - retries once with the untrimmed clip when trimming swallowed the speech
 *   - conservative command-oriented text cleanup (homophones, spelled-out app names)
 *   - exposes timing (upload bytes, audio length, upstream latency) to the UI
 */

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { URL } = require('node:url');
const { redact } = require('./config');
const { polishVoiceCommand } = require('./voice-text');

const DEFAULT_BASE = 'https://api.deepseek.com';
const ASR_PATH = '/v1/tools/asr';
const MODELS_PATH = '/models';
const UA = 'OpenAurex-Voice/2.2';
const TARGET_RATE = 16000;

const round1 = (n) => Math.round(n * 10) / 10;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class VoiceError extends Error {
  constructor(message, status = 502, detail = '') {
    super(message);
    this.name = 'VoiceError';
    this.status = status;
    this.detail = detail;
  }
}

/* -------------------------------------------------------------------------- *
 * HTTP transport
 * -------------------------------------------------------------------------- */

function makeAgent(protocol) {
  const base = { keepAlive: true, keepAliveMsecs: 60000, maxSockets: 16, maxFreeSockets: 8, scheduling: 'lifo', timeout: 90000 };
  return protocol === 'https:' ? new https.Agent(base) : new http.Agent(base);
}

let probeAgents = null;
function probeAgentFor(urlStr) {
  if (!probeAgents) probeAgents = { 'https:': makeAgent('https:'), 'http:': makeAgent('http:') };
  const protocol = new URL(urlStr).protocol;
  return probeAgents[protocol] || probeAgents['https:'];
}

function rawRequest(urlStr, options = {}) {
  const { method = 'GET', headers = {}, body = null, agent = null, timeoutMs = 15000 } = options;
  return new Promise((resolve, reject) => {
    let url;
    try {
      url = new URL(urlStr);
    } catch {
      reject(new Error('无效的上游地址'));
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const finalHeaders = { ...headers };
    if (body) finalHeaders['Content-Length'] = body.length;
    const req = lib.request(url, { method, agent: agent || probeAgentFor(urlStr), headers: finalHeaders }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          req.destroy(new Error('上游响应过大'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => {
      try {
        req.destroy(Object.assign(new Error('请求超时'), { code: 'TIMEOUT' }));
      } catch {
        /* ignore */
      }
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

function extractErrorMessage(text) {
  const raw = String(text == null ? '' : text).trim();
  if (!raw) return '';
  try {
    const j = JSON.parse(raw);
    if (j && j.error) {
      if (typeof j.error === 'string') return j.error;
      return String(j.error.message || j.error.code || j.error.type || raw);
    }
    if (j && typeof j.message === 'string') return j.message;
  } catch {
    /* not JSON */
  }
  return raw;
}

function friendlyAsrError(status, bodyText) {
  if (status === 401 || status === 403) return 'API Key 无效';
  if (status === 402) return '账户余额不足';
  if (status === 408 || status === 504) return '语音识别超时';
  if (status === 413) return '录音过长';
  if (status === 429) return '请求过快，请稍后再说一次';
  if (status === 503) return '语音服务繁忙，请再说一次';
  if (status >= 500) return `语音服务异常（HTTP ${status}）`;
  return extractErrorMessage(bodyText).slice(0, 160) || `HTTP ${status}`;
}

/* -------------------------------------------------------------------------- *
 * WAV processing
 * -------------------------------------------------------------------------- */

function parseWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) throw new Error('音频太短');
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') throw new Error('不是 WAV 文件');
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === 'fmt ' && size >= 16 && start + 16 <= buffer.length) {
      let format = buffer.readUInt16LE(start);
      const channels = buffer.readUInt16LE(start + 2);
      const sampleRate = buffer.readUInt32LE(start + 4);
      const bits = buffer.readUInt16LE(start + 14);
      if (format === 0xfffe && size >= 40 && start + 26 <= buffer.length) {
        // WAVE_FORMAT_EXTENSIBLE: the real format lives in the SubFormat GUID's first two bytes.
        const sub = buffer.readUInt16LE(start + 24);
        if (sub === 1 || sub === 3) format = sub;
      }
      fmt = { format, channels, sampleRate, bits };
    } else if (id === 'data') {
      const end = Math.min(buffer.length, start + size);
      data = buffer.subarray(start, end);
    }
    offset = start + size + (size % 2);
  }
  if (!fmt || !data) throw new Error('WAV 缺少 fmt 或 data');
  if (fmt.channels < 1 || fmt.channels > 2) throw new Error('仅支持单声道或双声道');
  if (![8000, 16000, 22050, 24000, 32000, 44100, 48000].includes(fmt.sampleRate)) throw new Error('不支持的采样率');

  let bytesPerSample;
  if (fmt.format === 1) {
    if (![8, 16, 24, 32].includes(fmt.bits)) throw new Error('不支持的 PCM 位深');
    bytesPerSample = fmt.bits / 8;
  } else if (fmt.format === 3) {
    if (fmt.bits !== 32) throw new Error('仅支持 32 位浮点 WAV');
    bytesPerSample = 4;
  } else {
    throw new Error('仅支持 PCM 或 32 位浮点 WAV');
  }

  const frameSize = bytesPerSample * fmt.channels;
  const frames = Math.floor(data.length / frameSize);
  if (frames < 1) throw new Error('音频数据为空');

  const channels = [];
  for (let c = 0; c < fmt.channels; c++) channels.push(new Int16Array(frames));

  if (fmt.format === 1 && fmt.bits === 16) {
    // Hot path: 16-bit PCM mono/stereo.
    for (let i = 0; i < frames; i++) {
      const p = i * frameSize;
      channels[0][i] = data.readInt16LE(p);
      if (fmt.channels === 2) channels[1][i] = data.readInt16LE(p + 2);
    }
  } else {
    for (let i = 0; i < frames; i++) {
      for (let c = 0; c < fmt.channels; c++) {
        const p = i * frameSize + c * bytesPerSample;
        let v;
        if (fmt.format === 3) {
          const f = data.readFloatLE(p);
          v = Math.max(-1, Math.min(1, Number.isFinite(f) ? f : 0)) * 32767;
        } else if (fmt.bits === 8) {
          v = (data[p] - 128) * 256;
        } else if (fmt.bits === 24) {
          let x = data[p] | (data[p + 1] << 8) | (data[p + 2] << 16);
          if (x & 0x800000) x |= ~0xffffff;
          v = x / 256;
        } else {
          v = data.readInt32LE(p) / 65536;
        }
        channels[c][i] = Math.max(-32768, Math.min(32767, Math.round(v)));
      }
    }
  }

  let samples = channels[0];
  if (fmt.channels === 2) {
    // Prefer the stronger channel; average when both carry comparable speech.
    let e0 = 0;
    let e1 = 0;
    for (let i = 0; i < frames; i++) {
      const a = channels[0][i];
      const b = channels[1][i];
      e0 += a * a;
      e1 += b * b;
    }
    if (e1 > e0 * 1.5) {
      samples = channels[1];
    } else if (e0 > 0 && e1 > e0 * 0.5) {
      const mixed = new Int16Array(frames);
      for (let i = 0; i < frames; i++) mixed[i] = Math.round((channels[0][i] + channels[1][i]) / 2);
      samples = mixed;
    }
  }

  return { sampleRate: fmt.sampleRate, channels: fmt.channels, samples, durationMs: (frames / fmt.sampleRate) * 1000 };
}

/** Gentle 2nd-order Butterworth high-pass (~65 Hz) that removes DC offset and desk rumble. */
function highpass(samples, sampleRate) {
  const len = samples.length;
  const out = new Int16Array(len);
  const cutoff = Math.min(65, sampleRate * 0.02);
  const w0 = (2 * Math.PI * cutoff) / sampleRate;
  const cos = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const b0 = (1 + cos) / 2 / a0;
  const b1 = -(1 + cos) / a0;
  const b2 = (1 + cos) / 2 / a0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < len; i++) {
    const x0 = samples[i];
    const y0 = b0 * x0 + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x0;
    y2 = y1;
    y1 = y0;
    const v = Math.round(y0);
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return out;
}

/**
 * Frame-energy silence trimmer with an adaptive noise floor. Finds the first
 * and last speech frames above a threshold derived from the clip's own noise
 * floor and peak, then walks outward while frames stay above a lower hang
 * threshold so soft onsets/tails survive.
 */
function trimSilence(samples, sampleRate) {
  const len = samples.length;
  if (!len) return samples;
  const frameSize = Math.max(1, Math.floor(sampleRate * 0.02));
  const frameCount = Math.ceil(len / frameSize);
  const rms = new Float64Array(frameCount);
  let peakFrame = 0;
  for (let f = 0; f < frameCount; f++) {
    const start = f * frameSize;
    const end = Math.min(len, start + frameSize);
    let sum = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i];
      sum += v * v;
    }
    const r = Math.sqrt(sum / Math.max(1, end - start));
    rms[f] = r;
    if (r > peakFrame) peakFrame = r;
  }
  if (peakFrame < 120) return samples;

  const sorted = Float64Array.from(rms).sort();
  const noiseFloor = sorted[Math.floor(frameCount * 0.2)];
  const threshold = Math.max(noiseFloor * 3.0, peakFrame * 0.06, 140);
  const hang = Math.max(noiseFloor * 1.8, threshold * 0.45);

  let first = -1;
  for (let f = 0; f < frameCount; f++) {
    if (rms[f] >= threshold) {
      first = f;
      break;
    }
  }
  if (first < 0) return samples;
  let last = first;
  for (let f = frameCount - 1; f >= first; f--) {
    if (rms[f] >= threshold) {
      last = f;
      break;
    }
  }
  while (first > 0 && rms[first - 1] >= hang) first--;
  while (last < frameCount - 1 && rms[last + 1] >= hang) last++;

  const pad = Math.floor(sampleRate * 0.12);
  const startSample = Math.max(0, first * frameSize - pad);
  const endSample = Math.min(len, (last + 1) * frameSize + pad);
  return samples.subarray(startSample, endSample);
}

/* ---- Anti-aliased polyphase resampler (windowed-sinc, Kaiser beta=5) ---- */

function gcd(a, b) {
  while (b) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

function besselI0(x) {
  let sum = 1;
  let term = 1;
  const half = (x * x) / 4;
  for (let k = 1; k < 32; k++) {
    term *= half / (k * k);
    sum += term;
    if (term < sum * 1e-12) break;
  }
  return sum;
}

const resamplerCache = new Map();

function buildResampler(fromRate, toRate) {
  const key = `${fromRate}->${toRate}`;
  if (resamplerCache.has(key)) return resamplerCache.get(key);
  const g = gcd(fromRate, toRate);
  const L = fromRate / g;
  const M = toRate / g;
  const H = 16;
  const taps = H * 2;
  const beta = 5.0;
  // Cutoff sits slightly below the target Nyquist so out-of-band energy is rejected
  // instead of folding back as aliasing noise during decimation.
  const fc = 0.5 * Math.min(1, toRate / fromRate) * 0.92;
  const i0b = besselI0(beta);
  const coeffs = new Float32Array(M * taps);
  for (let p = 0; p < M; p++) {
    const frac = p / M;
    const base = p * taps;
    let sum = 0;
    for (let t = 0; t < taps; t++) {
      const j = t - (H - 1);
      const d = j - frac;
      const x = d / H;
      const w = Math.abs(x) >= 1 ? 0 : besselI0(beta * Math.sqrt(1 - x * x)) / i0b;
      const arg = 2 * fc * d;
      const sinc = arg === 0 ? 1 : Math.sin(Math.PI * arg) / (Math.PI * arg);
      const h = 2 * fc * sinc * w;
      coeffs[base + t] = h;
      sum += h;
    }
    if (sum !== 0) {
      for (let t = 0; t < taps; t++) coeffs[base + t] /= sum;
    }
  }
  const table = { L, M, H, taps, coeffs };
  resamplerCache.set(key, table);
  return table;
}

function resampleTo16k(samples, fromRate, toRate = TARGET_RATE) {
  if (fromRate === toRate) return samples;
  const { L, M, H, taps, coeffs } = buildResampler(fromRate, toRate);
  const n = samples.length;
  const outLength = Math.max(1, Math.floor((n * M) / L));
  const out = new Int16Array(outLength);
  const first = H - 1;
  for (let k = 0; k < outLength; k++) {
    const num = k * L;
    const base = Math.floor(num / M);
    const phase = num - base * M;
    const off = phase * taps;
    const start = base - first;
    let acc = 0;
    for (let t = 0; t < taps; t++) {
      const idx = start + t;
      if (idx >= 0 && idx < n) acc += samples[idx] * coeffs[off + t];
    }
    out[k] = acc > 32767 ? 32767 : acc < -32768 ? -32768 : Math.round(acc);
  }
  return out;
}

/** Peak-normalize quiet recordings (up to +12 dB) without clipping. */
function normalizeGain(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = Math.abs(samples[i]);
    if (v > peak) peak = v;
  }
  if (peak === 0) return samples;
  const gain = Math.min(4, 28000 / peak);
  if (gain <= 1.02) return samples;
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.round(samples[i] * gain);
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v;
  }
  return out;
}

function encodeWav16(samples, sampleRate = TARGET_RATE) {
  const dataSize = samples.length * 2;
  const out = Buffer.alloc(44 + dataSize);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(36 + dataSize, 4);
  out.write('WAVE', 8, 'ascii');
  out.write('fmt ', 12, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(sampleRate, 24);
  out.writeUInt32LE(sampleRate * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i], 44 + i * 2);
  return out;
}

/** High-pass -> trim -> gain -> 16k mono PCM16. */
function processWav(buffer, options = {}) {
  const wav = parseWav(buffer);
  const originalMs = Math.round(wav.durationMs);
  const cleaned = highpass(wav.samples, wav.sampleRate);
  let samples = options.trim === false ? cleaned : trimSilence(cleaned, wav.sampleRate);
  if (samples.length < Math.floor(wav.sampleRate * 0.18)) samples = cleaned;
  const trimmedMs = Math.max(0, Math.round(((wav.samples.length - samples.length) / wav.sampleRate) * 1000));
  const resampled = wav.sampleRate !== TARGET_RATE;
  let out = resampled ? resampleTo16k(samples, wav.sampleRate) : samples;
  out = normalizeGain(out);
  const wavOut = encodeWav16(out, TARGET_RATE);
  return {
    wav: wavOut,
    originalMs,
    sentMs: Math.round((out.length / TARGET_RATE) * 1000),
    trimmedMs,
    sampleRate: wav.sampleRate,
    outSampleRate: TARGET_RATE,
    channels: wav.channels,
    resampled,
    bytesIn: buffer.length,
    bytesOut: wavOut.length
  };
}

/* -------------------------------------------------------------------------- *
 * Multipart helpers (no external dependencies)
 * -------------------------------------------------------------------------- */

function extractMultipartFile(body, boundary, fieldName = 'file') {
  if (!Buffer.isBuffer(body) || !boundary) return null;
  const delimiter = Buffer.from('--' + boundary);
  const nameRe = new RegExp('name="' + String(fieldName).replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '"');
  let pos = body.indexOf(delimiter);
  while (pos >= 0) {
    let partStart = pos + delimiter.length;
    if (body[partStart] === 45 && body[partStart + 1] === 45) break; // closing --
    if (body[partStart] === 13 && body[partStart + 1] === 10) partStart += 2;
    const next = body.indexOf(delimiter, partStart);
    if (next < 0) break;
    const headerEnd = body.indexOf('\r\n\r\n', partStart);
    if (headerEnd < 0 || headerEnd > next) {
      pos = next;
      continue;
    }
    const headers = body.subarray(partStart, headerEnd).toString('utf8');
    let dataEnd = next;
    if (dataEnd >= 2 && body[dataEnd - 2] === 13 && body[dataEnd - 1] === 10) dataEnd -= 2;
    if (nameRe.test(headers)) return body.subarray(headerEnd + 4, Math.max(headerEnd + 4, dataEnd));
    pos = next;
  }
  return null;
}

function buildMultipartFile(fieldName, filename, contentType, data) {
  const boundary = '----openaurex' + crypto.randomBytes(12).toString('hex');
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    'utf8'
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  return { body: Buffer.concat([head, data, tail]), contentType: `multipart/form-data; boundary=${boundary}` };
}

/* -------------------------------------------------------------------------- *
 * API key probe
 * -------------------------------------------------------------------------- */

async function probeApiKey(apiKey, options = {}) {
  const key = String(apiKey || '').trim();
  if (!key) return { state: 'nokey', status: null, ms: null, error: '未配置 API Key' };
  const base = String(options.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
  const t0 = performance.now();
  try {
    const res = await rawRequest(base + MODELS_PATH, {
      method: 'GET',
      agent: probeAgentFor(base),
      headers: {
        Authorization: 'Bearer ' + key,
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        'User-Agent': UA
      },
      timeoutMs: options.timeoutMs || 8000
    });
    const ms = round1(performance.now() - t0);
    if (res.status >= 200 && res.status < 300) return { state: 'ready', status: res.status, ms, error: null };
    const text = res.body.toString('utf8');
    return { state: 'error', status: res.status, ms, error: redact(friendlyAsrError(res.status, text), key) };
  } catch (err) {
    const ms = round1(performance.now() - t0);
    const message = err && err.code === 'TIMEOUT' ? '连接超时' : `无法连接 DeepSeek：${redact(err.message, key)}`;
    return { state: 'error', status: 0, ms, error: message };
  }
}

/* -------------------------------------------------------------------------- *
 * Local server
 * -------------------------------------------------------------------------- */

class VoiceProxy {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || DEFAULT_BASE).replace(/\/+$/, '');
    this.host = '127.0.0.1';
    this.port = null;
    this.server = null;
    this.logger = options.logger || (() => {});
    this.onEvent = options.onEvent || null;
    this.agents = { 'https:': makeAgent('https:'), 'http:': makeAgent('http:') };
    this.stats = { ok: 0, err: 0, lastAsr: null };
    this.lastError = null;
    this.startedAt = null;
    this._warmPromise = null;
    this._warmAt = 0;
  }

  get url() {
    return this.port ? `http://${this.host}:${this.port}` : null;
  }

  get asrUrl() {
    return this.port ? `${this.url}${ASR_PATH}` : null;
  }

  getStatus() {
    return {
      running: !!this.server,
      host: this.host,
      port: this.port,
      asrUrl: this.asrUrl,
      baseUrl: this.baseUrl,
      counts: { ok: this.stats.ok, err: this.stats.err },
      lastAsr: this.stats.lastAsr,
      lastError: this.lastError
    };
  }

  async start(preferredPort = 17862) {
    if (this.server) return this.getStatus();
    let lastErr = null;
    for (let offset = 0; offset <= 10; offset++) {
      const port = preferredPort + offset;
      try {
        await this._listen(port);
        this.port = port;
        this.lastError = null;
        this.startedAt = Date.now();
        this.logger('info', 'voice.proxy_started', { port, asrUrl: this.asrUrl, upstream: this.baseUrl });
        return this.getStatus();
      } catch (err) {
        lastErr = err;
        if (err && err.code === 'EADDRINUSE') continue;
        break;
      }
    }
    this.lastError = lastErr ? lastErr.message : '无法启动语音代理';
    this.logger('warn', 'voice.proxy_failed', { error: this.lastError });
    return this.getStatus();
  }

  _listen(port) {
    return new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => {
        this._handle(req, res).catch((err) => this._safeFail(res, err));
      });
      server.keepAliveTimeout = 65000;
      server.headersTimeout = 66000;
      server.requestTimeout = 0;
      server.on('clientError', (_err, socket) => {
        try {
          socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        } catch {
          /* ignore */
        }
      });
      const onError = (err) => {
        server.removeListener('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        server.on('error', (err) => this.logger('warn', 'voice.proxy_error', { error: err.message }));
        this.server = server;
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, this.host);
    });
  }

  async stop() {
    const server = this.server;
    this.server = null;
    this.port = null;
    this.startedAt = null;
    if (!server) return;
    await new Promise((resolve) => {
      try {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  _agentFor(urlStr) {
    let protocol = 'https:';
    try {
      protocol = new URL(urlStr).protocol;
    } catch {
      /* keep https */
    }
    return this.agents[protocol] || this.agents['https:'];
  }

  _publish(ev) {
    const payload = { ...ev, at: Date.now() };
    if (typeof this.onEvent === 'function') {
      try {
        this.onEvent(payload);
      } catch (err) {
        this.logger('warn', 'voice.event_callback_failed', { error: err.message });
      }
    }
    return payload;
  }

  _emit(ev) {
    const payload = this._publish(ev);
    if (payload.type === 'asr') {
      this.stats.lastAsr = payload;
      if (payload.ok) this.stats.ok++;
      else this.stats.err++;
    }
  }

  _sendJson(res, status, body) {
    if (res.writableEnded) return;
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff'
    };
    if (!res.headersSent) res.writeHead(status, headers);
    res.end(payload);
  }

  _safeFail(res, err) {
    const message = String(err && err.message ? err.message : err);
    this._sendJson(res, 500, { error: { message } });
  }

  _hostAllowed(req) {
    const host = String(req.headers.host || '').toLowerCase();
    if (!host) return true;
    return /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
  }

  _readBody(req, limit) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let aborted = false;
      req.on('data', (chunk) => {
        if (aborted) return;
        size += chunk.length;
        if (size > limit) {
          aborted = true;
          reject(new VoiceError('录音文件过大', 413));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (!aborted) resolve(Buffer.concat(chunks));
      });
      req.on('error', (err) => {
        if (!aborted) reject(err);
      });
    });
  }

  async _handle(req, res) {
    if (!this._hostAllowed(req)) {
      this._sendJson(res, 403, { error: { message: '仅允许本机访问' } });
      return;
    }
    const url = new URL(req.url || '/', `http://${this.host}:${this.port || 80}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';
    const method = String(req.method || 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/health') {
      this._sendJson(res, 200, { ok: true, name: 'OpenAurex Voice', port: this.port, counts: { ok: this.stats.ok, err: this.stats.err } });
      return;
    }

    if (method === 'GET' && pathname === MODELS_PATH) {
      // The engine calls this once when a voice session opens; answer instantly
      // and warm the upstream TLS connection in the background.
      const auth = String(req.headers.authorization || '').trim();
      this._sendJson(res, 200, { object: 'list', data: [{ id: 'asr', object: 'model', owned_by: 'deepseek' }] });
      if (auth) this._warm(auth).catch(() => {});
      return;
    }

    if (method === 'POST' && pathname === ASR_PATH) {
      await this._handleAsr(req, res);
      return;
    }

    this._sendJson(res, 404, { error: { message: `未找到接口 ${method} ${pathname}` } });
  }

  _warm(authHeader) {
    const now = Date.now();
    if (this._warmPromise && now - this._warmAt < 60000) return this._warmPromise;
    this._warmAt = now;
    const key = authHeader.replace(/^Bearer\s+/i, '');
    const url = this.baseUrl + MODELS_PATH;
    this._warmPromise = rawRequest(url, {
      method: 'GET',
      agent: this._agentFor(url),
      headers: { Authorization: authHeader, Accept: 'application/json', 'Accept-Encoding': 'identity', 'User-Agent': UA },
      timeoutMs: 8000
    })
      .then((res) => {
        if (res.status < 200 || res.status >= 300) this.logger('warn', 'voice.warm_rejected', { status: res.status });
      })
      .catch((err) => this.logger('warn', 'voice.warm_failed', { error: redact(err.message, key) }))
      .finally(() => {
        this._warmAt = Date.now();
      });
    return this._warmPromise;
  }

  /** Pre-warms the upstream connection as soon as an API key is known. */
  warmWithKey(key) {
    const k = String(key || '').trim();
    if (!k) return Promise.resolve();
    return this._warm('Bearer ' + k).catch(() => {});
  }

  async _postAsrOnce(url, agent, headers, body) {
    let upstream = null;
    let lastErr = null;
    let attempts = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      attempts++;
      try {
        upstream = await rawRequest(url, { method: 'POST', agent, headers, body, timeoutMs: 25000 });
        lastErr = null;
      } catch (err) {
        upstream = null;
        lastErr = err;
      }
      const retryable = !upstream || upstream.status === 429 || upstream.status >= 500;
      if (!retryable) break;
      if (attempt === 0) await delay(130);
    }
    if (!upstream) {
      const timeout = lastErr && lastErr.code === 'TIMEOUT';
      const message = timeout ? '语音识别超时' : '无法连接 DeepSeek 语音服务';
      throw new VoiceError(message, timeout ? 504 : 502, lastErr ? lastErr.message : '');
    }
    if (upstream.status < 200 || upstream.status >= 300) {
      const text = upstream.body.toString('utf8');
      throw new VoiceError(friendlyAsrError(upstream.status, text), upstream.status, text.slice(0, 300));
    }
    let parsed;
    try {
      parsed = JSON.parse(upstream.body.toString('utf8'));
    } catch {
      throw new VoiceError('语音识别响应无效', 502);
    }
    return { parsed, attempts };
  }

  async _handleAsr(req, res) {
    const t0 = performance.now();
    let secret = '';
    this._publish({ type: 'asr-start' });
    try {
      const authHeader = String(req.headers.authorization || '').trim();
      secret = authHeader.replace(/^Bearer\s+/i, '');
      const body = await this._readBody(req, 9 * 1024 * 1024);
      const ct = String(req.headers['content-type'] || '');
      const m = ct.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
      if (!m) throw new VoiceError('缺少 multipart boundary', 400);
      const boundary = String(m[1] || m[2]).trim();
      const file = extractMultipartFile(body, boundary, 'file');
      if (!file || !file.length) throw new VoiceError('缺少音频文件', 400);

      let proc;
      try {
        proc = processWav(file);
      } catch (err) {
        throw new VoiceError('音频格式无效：' + err.message, 400);
      }
      if (!authHeader) throw new VoiceError('未配置 API Key', 401);

      const url = this.baseUrl + ASR_PATH;
      const agent = this._agentFor(url);
      let totalAttempts = 0;

      const send = async (prepared) => {
        const outgoing = buildMultipartFile('file', 'speech.wav', 'audio/wav', prepared.wav);
        const headers = {
          Authorization: authHeader,
          'Content-Type': outgoing.contentType,
          Accept: 'application/json',
          'Accept-Encoding': 'identity',
          'User-Agent': UA
        };
        const result = await this._postAsrOnce(url, agent, headers, outgoing.body);
        totalAttempts += result.attempts;
        return result.parsed;
      };

      let procUsed = proc;
      let parsed = await send(proc);
      let rawText = String(parsed.text == null ? '' : parsed.text).trim();
      let upstreamMs = round1(performance.now() - t0);
      let usedFallback = false;

      // Trimming may have swallowed a quiet start or trailing word: retry once with
      // the full clip before giving up with "未识别出文字".
      if (!rawText && proc.trimmedMs > 80) {
        try {
          const full = processWav(file, { trim: false });
          const retryParsed = await send(full);
          const retryText = String(retryParsed.text == null ? '' : retryParsed.text).trim();
          if (retryText) {
            parsed = retryParsed;
            rawText = retryText;
            procUsed = full;
            usedFallback = true;
            upstreamMs = round1(performance.now() - t0);
          }
        } catch {
          /* keep the original empty transcript */
        }
      }
      if (!rawText) throw new VoiceError('未识别出文字', 422);

      const polished = polishVoiceCommand(rawText);
      const totalMs = round1(performance.now() - t0);
      const durationMs = Number.isFinite(Number(parsed.duration_ms)) ? Number(parsed.duration_ms) : procUsed.originalMs;

      this._emit({
        type: 'asr',
        ok: true,
        ms: totalMs,
        upstreamMs,
        attempts: totalAttempts,
        fallback: usedFallback,
        audioMs: procUsed.originalMs,
        sentMs: procUsed.sentMs,
        trimmedMs: procUsed.trimmedMs,
        resampled: procUsed.resampled,
        bytesIn: procUsed.bytesIn,
        bytesOut: procUsed.bytesOut,
        corrected: polished.corrected,
        rawText,
        text: polished.text
      });
      this.logger('info', 'voice.asr', {
        ok: true,
        ms: totalMs,
        upstreamMs,
        attempts: totalAttempts,
        fallback: usedFallback,
        audioMs: procUsed.originalMs,
        sentMs: procUsed.sentMs,
        bytesIn: procUsed.bytesIn,
        bytesOut: procUsed.bytesOut,
        corrected: polished.corrected
      });
      this._sendJson(res, 200, {
        request_id: String(parsed.request_id || 'asr-' + Date.now().toString(36)),
        text: polished.text,
        duration_ms: durationMs
      });
    } catch (err) {
      const e = err instanceof VoiceError ? err : new VoiceError('语音识别失败：' + String(err && err.message ? err.message : err), 500);
      const totalMs = round1(performance.now() - t0);
      const safeMessage = redact(e.message, secret);
      this._emit({ type: 'asr', ok: false, ms: totalMs, status: e.status, error: safeMessage });
      this.logger('warn', 'voice.asr', { ok: false, ms: totalMs, status: e.status, error: safeMessage });
      this._sendJson(res, e.status >= 400 && e.status < 600 ? e.status : 502, {
        error: { message: safeMessage, type: 'asr_error' }
      });
    }
  }
}

module.exports = {
  VoiceProxy,
  VoiceError,
  rawRequest,
  probeApiKey,
  processWav,
  parseWav,
  trimSilence,
  resampleTo16k,
  normalizeGain,
  encodeWav16,
  extractMultipartFile,
  buildMultipartFile,
  polishVoiceCommand,
  DEFAULT_BASE
};
