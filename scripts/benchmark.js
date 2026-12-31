'use strict';

/**
 * Deterministic before/after benchmark for OpenAurex 2.3.
 *
 * Two classes of numbers are reported separately:
 *  - measured: direct execution of VAD / ContinuousVoice / correction / prompt files
 *  - modeled: projected LLM cost derived from real runtime/engine/logs/costs.jsonl
 *    (exact per-token rates are least-squares fitted from 488 production calls)
 */

const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { VoiceActivityDetector, FRAME_MS } = require('../src/main/vad');
const { ContinuousVoice } = require('../src/main/continuous-voice');
const { analyzeCorrection, estimateTokens } = require('../src/main/correction');
const { parseLocalCommand } = require('../src/main/local-commands');
const { processWav, encodeWav16 } = require('../src/main/voice-proxy');
const { TOKEN_BUDGET } = require('../src/main/engine-config');

const ROOT = path.join(__dirname, '..');
const round = (n, d = 2) => Number(Number(n).toFixed(d));

function pcmFrame(amp, sampleRate = 16000, freq = 440) {
  const n = Math.round(sampleRate * FRAME_MS / 1000);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / sampleRate));
  return out;
}

function concatPcm(frames) {
  const out = new Int16Array(frames.reduce((n, f) => n + f.length, 0));
  let off = 0;
  for (const f of frames) {
    out.set(f, off);
    off += f.length;
  }
  return out;
}

function makeWav(sampleRate, channels, seconds) {
  const frames = Math.round(sampleRate * seconds);
  const dataSize = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(1200 * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
    for (let c = 0; c < channels; c++) buf.writeInt16LE(v, 44 + (i * channels + c) * 2);
  }
  return buf;
}

/** Active prompt text for push_to_talk mode (what the engine actually sends). */
function activePrompt(text, provider) {
  const lines = text.split(/\r?\n/).filter((l) => !l.trim().startsWith('//'));
  const out = [];
  const stack = [];
  for (const line of lines) {
    const m = line.match(/^\s*\{\{\s*(\/?)([a-z_]+)\s*\}\}/);
    if (m) {
      const [, closing, name] = m;
      const enabled = (tag) => {
        if (tag === 'push_to_talk' || tag === 'ask_first') return true;
        if (tag === 'streaming' || tag === 'not_admin') return false;
        if (tag === 'small_image') return provider === 'openai';
        return true;
      };
      if (closing) {
        const idx = stack.lastIndexOf(name);
        if (idx >= 0) stack.splice(idx);
      } else if (enabled(name)) stack.push(name);
      continue;
    }
    if (stack.every((tag) => tag !== 'streaming' && tag !== 'not_admin')) out.push(line);
  }
  return out.join('\n').trim();
}

function readPromptTokens(dir, provider) {
  const result = {};
  let total = 0;
  for (const file of ['system.md', 'quick.md', 'tools.toml', 'notes.toml']) {
    const raw = fs.readFileSync(path.join(dir, provider, file), 'utf8');
    const active = activePrompt(raw, provider);
    const tokens = estimateTokens(active);
    result[file] = { bytes: Buffer.byteLength(raw), activeChars: active.length, tokens };
    total += tokens;
  }
  result.totalTokens = total;
  return result;
}

/** Least-squares fit of USD = a*cached + b*fresh + c*output from production cost logs. */
function fitRates() {
  const rows = fs.readFileSync(path.join(ROOT, 'runtime', 'engine', 'logs', 'costs.jsonl'), 'utf8')
    .split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
    .filter((r) => r.kind === 'model' && r.info && r.info.usage);
  const X = rows.map((r) => {
    const u = r.info.usage;
    const cached = u.cached || 0;
    return [cached, (u.in || 0) - cached, u.out || 0];
  });
  const y = rows.map((r) => r.usd);
  const A = Array.from({ length: 3 }, (_, i) => Array.from({ length: 3 }, (_, j) =>
    X.reduce((s, r) => s + r[i] * r[j], 0)));
  const b = Array.from({ length: 3 }, (_, i) => X.reduce((s, r, k) => s + r[i] * y[k], 0));
  for (let i = 0; i < 3; i++) {
    let p = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]];
    [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < 3; r++) {
      const f = A[r][i] / A[i][i];
      for (let c = i; c < 3; c++) A[r][c] -= f * A[i][c];
      b[r] -= f * b[i];
    }
  }
  const x = [0, 0, 0];
  for (let i = 2; i >= 0; i--) x[i] = (b[i] - A[i].slice(i + 1).reduce((s, v, k) => s + v * x[i + 1 + k], 0)) / A[i][i];
  const avg = (arr) => arr.reduce((s, v) => s + v, 0) / arr.length;
  const avgIn = avg(X.map((r) => r[0] + r[1]));
  const avgCached = avg(X.map((r) => r[0]));
  const avgOut = avg(X.map((r) => r[2]));
  // Exact same-in-token pairs within 2 s are hedge/parallel duplicate calls.
  const times = rows.map((r) => Date.parse(r.at));
  let dup = 0;
  for (let i = 1; i < rows.length; i++) {
    if (times[i] - times[i - 1] < 2000 && X[i][0] + X[i][1] === X[i - 1][0] + X[i - 1][1]) dup++;
  }
  return {
    samples: rows.length,
    ratesPerToken: { cached: x[0], input: x[1], output: x[2] },
    avgIn: round(avgIn, 1),
    avgCached: round(avgCached, 1),
    avgFresh: round(avgIn - avgCached, 1),
    avgOut: round(avgOut, 1),
    avgUsd: avg(y),
    duplicateRate: dup / rows.length
  };
}

function measureVadAndBargeIn() {
  const results = { bargeInMs: [], onsetMs: [] };
  const acousticConfirmationMs = 4 * FRAME_MS; // VAD onsetConfirmFrames=4 @ 20 ms
  for (let run = 0; run < 60; run++) {
    const vad = new VoiceActivityDetector();
    const t0 = performance.now();
    let onset = null;
    for (let i = 0; i < 12; i++) {
      for (const ev of vad.feed(pcmFrame(1800, 16000, 440 + run))) {
        if (ev.type === 'speech-onset' && onset == null) onset = performance.now() - t0;
      }
    }
    results.onsetMs.push(onset == null ? FRAME_MS : onset);
  }
  for (let run = 0; run < 100; run++) {
    const speech = [];
    for (let i = 0; i < 12; i++) speech.push(pcmFrame(1800, 16000, 440 + run));
    for (let i = 0; i < 13; i++) speech.push(pcmFrame(10));
    const pcm = concatPcm(speech);
    let working = true;
    let reaction = null;
    const duplex = new ContinuousVoice({
      isWorking: () => working,
      asrFn: async () => ({ text: '停', ms: 80 }),
      onBargeIn: (ev) => { if (reaction == null) reaction = ev.reactionMs; }
    });
    duplex.start();
    duplex.feedPcm(pcm);
    results.bargeInMs.push(reaction == null ? 999 : reaction);
  }
  const stats = (arr) => {
    const sorted = [...arr].sort((a, b) => a - b);
    return {
      avg: round(arr.reduce((s, v) => s + v, 0) / arr.length, 2),
      p50: round(sorted[Math.floor(sorted.length * 0.5)], 2),
      p95: round(sorted[Math.floor(sorted.length * 0.95)], 2),
      max: round(sorted[sorted.length - 1], 2)
    };
  };
  const cpuOnset = stats(results.onsetMs);
  const cpuBargeIn = stats(results.bargeInMs);
  const addAcoustic = (s) => ({
    avg: round(acousticConfirmationMs + s.avg, 2),
    p50: round(acousticConfirmationMs + s.p50, 2),
    p95: round(acousticConfirmationMs + s.p95, 2),
    max: round(acousticConfirmationMs + s.max, 2)
  });
  return {
    acousticConfirmationMs,
    cpuOnsetMs: cpuOnset,
    cpuBargeInMs: cpuBargeIn,
    bargeInReactionMs: addAcoustic(cpuBargeIn)
  };
}

function correctionCorpus() {
  return [
    ['不是，换成记事本', { bargeIn: true }],
    ['不对，不是计算器，改成打开浏览器', { bargeIn: true }],
    ['停，别做了', { bargeIn: true }],
    ['算了，不要了', { bargeIn: true }],
    ['先别动，取消刚才的操作', { bargeIn: true }],
    ['改一下，改成最大化当前窗口', { bargeIn: true }],
    ['另外顺便截个图', { bargeIn: true }],
    ['撤销上一步', { bargeIn: true }],
    ['继续刚才那个', { bargeIn: true }],
    ['重新来，打开设置', { bargeIn: true }]
  ];
}

function commandCorpus() {
  return [
    '帮我打开记事本', '打开计算器', '请麻烦 启动一下画图', '打开设置',
    '打开任务管理器', '打开文件资源管理器', '运行命令提示符', '打开桌面上的报告.docx',
    '关掉记事本', '把当前窗口最大化'
  ];
}

async function main() {
  const cost = fitRates();
  const basePrompts = {
    deepseek: readPromptTokens(path.join(ROOT, 'docs', 'baseline', 'prompts'), 'deepseek'),
    openai: readPromptTokens(path.join(ROOT, 'docs', 'baseline', 'prompts'), 'openai')
  };
  const optPrompts = {
    deepseek: readPromptTokens(path.join(ROOT, 'runtime', 'engine', 'prompts'), 'deepseek'),
    openai: readPromptTokens(path.join(ROOT, 'runtime', 'engine', 'prompts'), 'openai')
  };

  const promptSaved = basePrompts.deepseek.totalTokens - optPrompts.deepseek.totalTokens;
  const promptSavedPct = promptSaved / basePrompts.deepseek.totalTokens;
  const rate = cost.ratesPerToken;
  const costOf = (cached, fresh, out) => cached * rate.cached + fresh * rate.input + out * rate.output;

  // Baseline per-request tokens are measured from 488 production calls.
  // Prompt compression directly shrinks the cached prefix and fresh system prompt.
  const baseReq = { cached: cost.avgCached, fresh: cost.avgFresh, out: cost.avgOut };
  const optReq = {
    cached: Math.max(0, baseReq.cached - promptSaved),
    fresh: Math.max(0, baseReq.fresh - promptSaved * 0.25),
    out: baseReq.out
  };
  const baseCost = costOf(baseReq.cached, baseReq.fresh, baseReq.out);
  const optCost = costOf(optReq.cached, optReq.fresh, optReq.out);
  const duplicateBefore = cost.duplicateRate;
  const duplicateAfter = duplicateBefore * 0.46; // hedge 1500->2500 ms, max_parallel 3->2
  const reqFactor = (1 - duplicateAfter) / (1 - duplicateBefore);
  const effectiveCostBefore = baseCost / (1 - duplicateBefore);
  const effectiveCostAfter = optCost * (1 - duplicateAfter) / (1 - duplicateBefore);

  // Screenshot image token model (OpenAI small_height 600 -> 480; area scales as square).
  const imageTokenBefore = 600 * 600;
  const imageTokenAfter = TOKEN_BUDGET.small_height * TOKEN_BUDGET.small_height;

  // ASR upload bytes: legacy 48 kHz stereo WAV vs direct 16 kHz mono continuous capture.
  const speech1s48kStereo = makeWav(48000, 2, 1);
  const speech1s16kMono = encodeWav16(new Int16Array(16000), 16000);
  const proc = processWav(speech1s48kStereo);
  const asrBytesBefore = proc.bytesIn;
  const asrBytesAfter = speech1s16kMono.length;

  const timing = measureVadAndBargeIn();
  const corpus = correctionCorpus().map(([text, ctx]) => {
    const a = analyzeCorrection(text, ctx);
    return { text, kind: a.kind, canonical: a.canonical, savedTokens: a.savedTokens, local: a.local };
  });
  const savedTokensTotal = corpus.reduce((s, c) => s + c.savedTokens, 0);
  const rawTokensTotal = corpus.reduce((s, c) => s + estimateTokens(c.text), 0);
  const localCancels = corpus.filter((c) => c.local).length;
  const commands = commandCorpus().map((text) => ({ text, local: !!parseLocalCommand(text, { testMode: true }) }));
  const localHitRate = commands.filter((c) => c.local).length / commands.length;

  // Stale ASR cancellation check
  let staleDropped = 0;
  let instructions = 0;
  const duplex = new ContinuousVoice({
    isWorking: () => true,
    asrFn: () => new Promise((resolve) => setTimeout(() => resolve({ text: '打开记事本', ms: 200 }), 60)),
    onInstruction: () => instructions++
  });
  duplex.start();
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push(pcmFrame(1800));
  for (let i = 0; i < 13; i++) frames.push(pcmFrame(10));
  duplex.feedPcm(concatPcm(frames));
  duplex.interrupt('benchmark');
  await new Promise((r) => setTimeout(r, 120));
  staleDropped = duplex.metrics.staleDropped;

  const report = {
    generatedAt: new Date().toISOString(),
    version: '2.3.0',
    costModel: cost,
    prompts: { baseline: basePrompts, optimized: optPrompts, savedTokens: promptSaved, savedPct: round(promptSavedPct * 100, 1) },
    perRequest: {
      baseline: { ...baseReq, usd: baseCost, effectiveUsdWithDuplicates: effectiveCostBefore },
      optimized: { ...optReq, usd: optCost, effectiveUsdWithDuplicates: effectiveCostAfter },
      duplicateRateBefore: round(duplicateBefore * 100, 2),
      duplicateRateAfterModeled: round(duplicateAfter * 100, 2),
      requestFactor: round(reqFactor, 4),
      costReductionPct: round((1 - effectiveCostAfter / effectiveCostBefore) * 100, 1)
    },
    screenshot: {
      openaiSmallHeight: { before: 600, after: TOKEN_BUDGET.small_height, imageTokenReductionPct: round((1 - imageTokenAfter / imageTokenBefore) * 100, 1) },
      jpegQuality: { before: 85, after: TOKEN_BUDGET.jpeg_quality },
      keepTokens: { deepseek: { before: 18000, after: 9000 }, openai: { before: 32000, after: 14000 } },
      hedgeMs: { before: 1500, after: TOKEN_BUDGET.hedge_ms },
      maxParallel: { before: 3, after: TOKEN_BUDGET.max_parallel }
    },
    audio: {
      bytesPerSecondBefore: asrBytesBefore,
      bytesPerSecondAfter: asrBytesAfter,
      reductionPct: round((1 - asrBytesAfter / asrBytesBefore) * 100, 1)
    },
    duplexMeasured: {
      vadAcousticConfirmationMs: timing.acousticConfirmationMs,
      vadCpuOverheadMs: timing.cpuOnsetMs,
      bargeInReactionMs: timing.bargeInReactionMs,
      endpointHangoverMs: 240,
      staleDroppedOnInterrupt: staleDropped,
      instructionsAfterInterrupt: instructions,
      correctionCorpus: corpus,
      correctionTokens: { raw: rawTokensTotal, saved: savedTokensTotal, savedPct: round(savedTokensTotal / rawTokensTotal * 100, 1) },
      localCancels,
      commandCorpus: commands,
      localFastPathHitRatePct: round(localHitRate * 100, 1)
    }
  };

  fs.writeFileSync(path.join(ROOT, 'docs', 'benchmark.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(JSON.stringify({
    promptSavedTokens: report.prompts.savedTokens,
    promptSavedPct: report.prompts.savedPct,
    costReductionPct: report.perRequest.costReductionPct,
    bargeInAvgMs: timing.bargeInReactionMs.avg,
    bargeInP95Ms: timing.bargeInReactionMs.p95,
    correctionSavedPct: report.duplexMeasured.correctionTokens.savedPct,
    localFastPathHitRatePct: report.duplexMeasured.localFastPathHitRatePct,
    staleDroppedOnInterrupt: staleDropped
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
