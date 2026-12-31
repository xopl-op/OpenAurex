'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');

const {
  VoiceProxy,
  probeApiKey,
  processWav,
  parseWav,
  resampleTo16k,
  encodeWav16,
  buildMultipartFile,
  extractMultipartFile
} = require('../src/main/voice-proxy');
const { makeWavBuffer, createMockAsr } = require('./helpers/mock-asr');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

function httpRequest(port, method, pathname, { headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path: pathname,
        headers: {
          ...(payload ? { 'Content-Length': payload.length } : {}),
          ...headers
        }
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
            /* not json */
          }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function postWav(port, wav, auth = 'Bearer test-key') {
  const form = buildMultipartFile('file', 'speech.wav', 'audio/wav', wav);
  return httpRequest(port, 'POST', '/v1/tools/asr', {
    headers: { Authorization: auth, 'Content-Type': form.contentType },
    body: form.body
  });
}

async function setup(t) {
  const mock = await createMockAsr();
  const events = [];
  const logs = [];
  const proxy = new VoiceProxy({ baseUrl: mock.url, onEvent: (ev) => events.push(ev), logger: (level, event, data) => logs.push({ level, event, data }) });
  const preferred = await freePort();
  const status = await proxy.start(preferred);
  t.after(async () => {
    await proxy.stop();
    await mock.close();
  });
  return { mock, proxy, events, logs, port: status.port };
}

test('trims silence, downsamples 48k to 16k mono and cleans the transcript before returning it', async (t) => {
  const { mock, events, port } = await setup(t);
  mock.state.replyText = '嗯，打开既是本';
  const wav = makeWavBuffer({ sampleRate: 48000, seconds: 1.2, silenceHead: 0.4, silenceTail: 0.5 });
  const res = await postWav(port, wav);
  assert.equal(res.status, 200);
  assert.equal(res.json.text, '打开记事本');
  assert.equal(res.json.duration_ms, 1200);
  assert.equal(mock.state.lastAuth, 'Bearer test-key');
  assert.equal(mock.state.counts.asr, 1);
  assert.ok(mock.state.lastWav, 'upstream received a WAV');
  assert.equal(mock.state.lastWav.sampleRate, 16000);
  assert.equal(mock.state.lastWav.channels, 1);
  assert.equal(mock.state.lastWav.bits, 16);
  const originalData = wav.length - 44;
  assert.ok(mock.state.lastWav.dataSize < originalData * 0.45, `downsampled audio should be much smaller (${mock.state.lastWav.dataSize} vs ${originalData})`);

  assert.equal(events[0].type, 'asr-start', 'UI is notified when recognition starts');
  const asrEvents = events.filter((e) => e.type === 'asr');
  assert.equal(asrEvents.length, 1);
  const ev = asrEvents[0];
  assert.equal(ev.type, 'asr');
  assert.equal(ev.ok, true);
  assert.equal(ev.rawText, '嗯，打开既是本');
  assert.equal(ev.text, '打开记事本');
  assert.equal(ev.corrected, true);
  assert.equal(ev.resampled, true);
  assert.equal(ev.fallback, false);
  assert.ok(ev.audioMs >= 2050 && ev.audioMs <= 2150, `audioMs ${ev.audioMs}`);
  assert.ok(ev.sentMs >= 1250 && ev.sentMs <= 1500, `sentMs ${ev.sentMs}`);
  assert.ok(ev.trimmedMs >= 500, `trimmedMs ${ev.trimmedMs}`);
  assert.ok(ev.bytesOut < ev.bytesIn);
  assert.ok(ev.ms >= ev.upstreamMs && ev.upstreamMs >= 0);
  assert.ok(ev.attempts >= 1);
});

test('stereo 44.1k input keeps the left channel and outputs 16k mono PCM16', () => {
  const stereo = makeWavBuffer({ sampleRate: 44100, channels: 2, seconds: 0.7, amplitude: 11000 });
  const parsedIn = parseWav(stereo);
  assert.equal(parsedIn.channels, 2);
  assert.equal(parsedIn.sampleRate, 44100);
  const out = processWav(stereo);
  assert.equal(out.outSampleRate, 16000);
  assert.equal(out.channels, 2);
  assert.equal(out.resampled, true);
  const parsedOut = parseWav(out.wav);
  assert.equal(parsedOut.sampleRate, 16000);
  assert.equal(parsedOut.channels, 1);
  assert.ok(Math.abs(parsedOut.durationMs - 700) < 80, `duration ${parsedOut.durationMs}`);
  // Left channel carries the tone, so output peak must be non-trivial.
  let peak = 0;
  for (const v of parsedOut.samples) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 4000, `peak ${peak}`);
  assert.equal(parseWav(encodeWav16(parsedOut.samples, 16000)).sampleRate, 16000);
});

test('clean transcripts pass through unchanged and quiet audio gets gentle gain', async (t) => {
  const { mock, events, port } = await setup(t);
  mock.state.replyText = '把当前窗口最大化';
  const quiet = makeWavBuffer({ sampleRate: 48000, seconds: 0.9, amplitude: 900 });
  const res = await postWav(port, quiet);
  assert.equal(res.status, 200);
  assert.equal(res.json.text, '把当前窗口最大化');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(events[events.length - 1].corrected, false);
  assert.equal(events[events.length - 1].text, '把当前窗口最大化');
});

test('retries once on 503 and succeeds transparently', async (t) => {
  const { mock, events, port } = await setup(t);
  mock.state.failNext = 1;
  mock.state.replyText = '打开计算器';
  const res = await postWav(port, makeWavBuffer({ sampleRate: 48000, seconds: 0.8 }));
  assert.equal(res.status, 200);
  assert.equal(res.json.text, '打开计算器');
  assert.equal(mock.state.counts.asr, 2);
  const last = events[events.length - 1];
  assert.equal(last.ok, true);
  assert.equal(last.attempts, 2);
});

test('upstream 401 is forwarded as an actionable error and never leaks the key', async (t) => {
  const { mock, events, logs, port } = await setup(t);
  const res = await postWav(port, makeWavBuffer({ sampleRate: 48000, seconds: 0.8 }), 'Bearer wrong-secret-key');
  assert.equal(res.status, 401);
  assert.equal(res.json.error.message, 'API Key 无效');
  assert.equal(mock.state.counts.asr, 1);
  const last = events[events.length - 1];
  assert.equal(last.ok, false);
  assert.equal(last.status, 401);
  assert.equal(last.error, 'API Key 无效');
  assert.ok(!JSON.stringify(last).includes('wrong-secret-key'));
  assert.ok(!JSON.stringify(logs).includes('wrong-secret-key'));
  assert.ok(!JSON.stringify(logs).includes('[REDACTED]'), 'upstream auth error does not echo the raw key');
});

test('models warm request answers instantly and opens the upstream connection only once', async (t) => {
  const { mock, port } = await setup(t);
  const first = await httpRequest(port, 'GET', '/models', { headers: { Authorization: 'Bearer test-key' } });
  assert.equal(first.status, 200);
  assert.equal(first.json.data[0].id, 'asr');
  await new Promise((r) => setTimeout(r, 120));
  const callsAfterWarm = mock.state.counts.models;
  assert.ok(callsAfterWarm >= 1, 'upstream /models was warmed');
  const second = await httpRequest(port, 'GET', '/models', { headers: { Authorization: 'Bearer test-key' } });
  assert.equal(second.status, 200);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(mock.state.counts.models, callsAfterWarm, 'warm is reused for 60s');
});

test('probeApiKey reports ready / invalid key / missing key with friendly errors', async (t) => {
  const mock = await createMockAsr();
  t.after(() => mock.close());
  const good = await probeApiKey('test-key', { baseUrl: mock.url });
  assert.equal(good.state, 'ready');
  assert.equal(good.status, 200);
  assert.ok(good.ms >= 0);

  const bad = await probeApiKey('wrong-key', { baseUrl: mock.url });
  assert.equal(bad.state, 'error');
  assert.equal(bad.status, 401);
  assert.equal(bad.error, 'API Key 无效');
  assert.ok(!JSON.stringify(bad).includes('wrong-key'));

  const none = await probeApiKey('', { baseUrl: mock.url });
  assert.equal(none.state, 'nokey');
});

test('rejects broken requests, non-multipart bodies and foreign Host headers', async (t) => {
  const { events, port } = await setup(t);
  const badJson = await httpRequest(port, 'POST', '/v1/tools/asr', {
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key' },
    body: '{"not":"multipart"}'
  });
  assert.equal(badJson.status, 400);
  assert.equal(events[events.length - 1].ok, false);

  const wrongField = buildMultipartFile('other', 'a.wav', 'audio/wav', makeWavBuffer({ sampleRate: 48000, seconds: 0.5 }));
  const missing = await httpRequest(port, 'POST', '/v1/tools/asr', {
    headers: { 'Content-Type': wrongField.contentType, Authorization: 'Bearer test-key' },
    body: wrongField.body
  });
  assert.equal(missing.status, 400);

  const notWav = buildMultipartFile('file', 'speech.wav', 'audio/wav', Buffer.from('hello world, not a wav file at all'));
  const invalidAudio = await postWav(port, Buffer.concat([Buffer.from('not-wav-'), Buffer.alloc(64)]));
  assert.equal(invalidAudio.status, 400);
  assert.equal(notWav.body.length > 0, true);

  const evil = await httpRequest(port, 'GET', '/health', { headers: { Host: 'evil.example' } });
  assert.equal(evil.status, 403);

  const health = await httpRequest(port, 'GET', '/health');
  assert.equal(health.status, 200);
  assert.equal(health.json.name, 'OpenAurex Voice');
});

test('multipart parser extracts binary files intact', () => {
  const original = Buffer.from([0, 1, 2, 255, 13, 10, 45, 45, 7, 8, 9]);
  const form = buildMultipartFile('file', 'speech.wav', 'audio/wav', original);
  const boundary = form.contentType.split('boundary=')[1];
  const extracted = extractMultipartFile(form.body, boundary, 'file');
  assert.ok(extracted);
  assert.deepEqual(Buffer.from(extracted), original);
  assert.equal(extractMultipartFile(form.body, boundary, 'other'), null);
});

function rmsOf(samples, from = 0, to = samples.length) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

test('polyphase resampler keeps speech band and rejects out-of-band aliases', () => {
  const speech = parseWav(makeWavBuffer({ sampleRate: 48000, seconds: 0.6, freq: 1000, amplitude: 9000 }));
  const down = resampleTo16k(speech.samples, 48000);
  assert.equal(down.length, Math.floor(speech.samples.length / 3));
  const inRms = rmsOf(speech.samples, 4800, speech.samples.length - 4800);
  const outRms = rmsOf(down, 1600, down.length - 1600);
  const ratio = outRms / inRms;
  assert.ok(ratio > 0.85 && ratio < 1.15, `passband ratio ${ratio}`);

  // 12 kHz has no representation at 16 kHz sampling; a naive resampler folds it back as alias.
  const hf = parseWav(makeWavBuffer({ sampleRate: 48000, seconds: 0.6, freq: 12000, amplitude: 9000 }));
  const hfOut = resampleTo16k(hf.samples, 48000);
  const hfRatio = rmsOf(hfOut, 1600, hfOut.length - 1600) / rmsOf(hf.samples, 4800, hf.samples.length - 4800);
  assert.ok(hfRatio < 0.12, `out-of-band tone should be attenuated, ratio ${hfRatio}`);
});

test('stereo input picks the stronger channel when the right side carries the speech', () => {
  const right = makeWavBuffer({ sampleRate: 44100, channels: 2, seconds: 0.6, amplitude: 11000, channel: 'right' });
  const parsed = parseWav(right);
  let peak = 0;
  for (const v of parsed.samples) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 8000, `parsed should follow the active channel, peak ${peak}`);
  const out = parseWav(processWav(right).wav);
  let outPeak = 0;
  for (const v of out.samples) outPeak = Math.max(outPeak, Math.abs(v));
  assert.ok(outPeak > 4000, `output peak ${outPeak}`);
});

test('empty transcript retries once with the untrimmed clip and reports the fallback', async (t) => {
  const { mock, events, port } = await setup(t);
  mock.state.replyQueue = ['', '打开记事本'];
  const wav = makeWavBuffer({ sampleRate: 48000, seconds: 1.0, silenceHead: 0.35, silenceTail: 0.4 });
  const res = await postWav(port, wav);
  assert.equal(res.status, 200);
  assert.equal(res.json.text, '打开记事本');
  assert.equal(mock.state.counts.asr, 2);
  const asrEvents = events.filter((e) => e.type === 'asr');
  const last = asrEvents[asrEvents.length - 1];
  assert.equal(last.ok, true);
  assert.equal(last.fallback, true);
  assert.equal(last.attempts, 2);
  assert.equal(last.trimmedMs, 0, 'fallback resends the whole clip');
});
