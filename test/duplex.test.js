'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { VoiceActivityDetector, FRAME_MS } = require('../src/main/vad');
const { analyzeCorrection, estimateTokens } = require('../src/main/correction');
const { parseLocalCommand } = require('../src/main/local-commands');
const { ContinuousVoice } = require('../src/main/continuous-voice');

function pcmFrame(amp, sampleRate = 16000) {
  const n = Math.round(sampleRate * FRAME_MS / 1000);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.round(amp * Math.sin((2 * Math.PI * 440 * i) / sampleRate));
  return out;
}

function concatPcm(frames) {
  const out = new Int16Array(frames.length * frames[0].length);
  let off = 0;
  for (const f of frames) {
    out.set(f, off);
    off += f.length;
  }
  return out;
}

test('VAD detects speech onset, ignores blips, and endpoints on hangover', () => {
  const vad = new VoiceActivityDetector();
  const events = [];
  // 20 silent frames to settle the noise floor
  for (let i = 0; i < 20; i++) events.push(...vad.feed(pcmFrame(10)));
  // 3-frame noise blip (< minUtteranceMs) must be ignored
  for (let i = 0; i < 3; i++) events.push(...vad.feed(pcmFrame(600)));
  for (let i = 0; i < 15; i++) events.push(...vad.feed(pcmFrame(10)));
  assert.equal(vad.ignoredBlips, 1);
  assert.equal(events.filter((e) => e.type === 'utterance').length, 0);

  // 12 speech frames + 13 silent frames -> one utterance
  for (let i = 0; i < 12; i++) events.push(...vad.feed(pcmFrame(1800)));
  for (let i = 0; i < 13; i++) events.push(...vad.feed(pcmFrame(10)));
  const starts = events.filter((e) => e.type === 'speech-start');
  const utterances = events.filter((e) => e.type === 'utterance');
  assert.equal(starts.length, 1);
  assert.equal(utterances.length, 1);
  assert.equal(utterances[0].audioMs, 24 * FRAME_MS);
  assert.equal(utterances[0].pcm.length, 24 * 320);
  assert.equal(vad.speaking, false);
});

test('correction classifier handles barge-in, cancel, replace and append locally', () => {
  const cancel = analyzeCorrection('停，别做了', { bargeIn: true });
  assert.equal(cancel.kind, 'cancel');
  assert.equal(cancel.local, true);
  assert.equal(cancel.savedTokens, estimateTokens('停，别做了'));

  const replace = analyzeCorrection('不是，换成记事本', { lastInstruction: '打开计算器', bargeIn: true });
  assert.equal(replace.kind, 'replace');
  assert.equal(replace.local, false);
  assert.equal(replace.canonical, '改：记事本');
  assert.ok(replace.savedTokens > 0);

  const again = analyzeCorrection('改一下，改成打开计算器');
  assert.equal(again.canonical, '改：打开计算器');

  const append = analyzeCorrection('另外顺便截个图', { bargeIn: true });
  assert.equal(append.kind, 'append');
  assert.equal(append.canonical, '加：顺便截个图');

  const plain = analyzeCorrection('打开记事本');
  assert.equal(plain.kind, 'command');
  assert.equal(plain.canonical, '打开记事本');

  const explicitCancel = analyzeCorrection('先别动，取消刚才的操作', { bargeIn: true });
  assert.equal(explicitCancel.kind, 'cancel');
  assert.equal(explicitCancel.local, true);

  const undo = analyzeCorrection('撤销上一步', { bargeIn: true });
  assert.equal(undo.kind, 'undo');
  assert.equal(undo.canonical, '撤销上一步');

  const resume = analyzeCorrection('继续刚才那个', { bargeIn: true });
  assert.equal(resume.kind, 'resume');

  const nestedReplace = analyzeCorrection('不对，不是计算器，改成打开浏览器', { bargeIn: true });
  assert.equal(nestedReplace.canonical, '改：打开浏览器');

  const restart = analyzeCorrection('重新来，打开设置', { bargeIn: true });
  assert.equal(restart.canonical, '改：打开设置');
});

test('local zero-token fast path only matches safe exact app launches', () => {
  assert.equal(parseLocalCommand('帮我打开记事本', { testMode: true }).label, '记事本');
  assert.equal(parseLocalCommand('请麻烦 启动一下计算器', { testMode: true }).label, '计算器');
  assert.equal(parseLocalCommand('打开设置', { testMode: true }).label, '设置');
  assert.equal(parseLocalCommand('打开桌面上的报告.docx', { testMode: true }), null);
  assert.equal(parseLocalCommand('关掉记事本', { testMode: true }), null);
});

test('ContinuousVoice fires barge-in, drops stale ASR and canonicalizes corrections', async () => {
  let working = true;
  const instructions = [];
  const bargeIns = [];
  const duplex = new ContinuousVoice({
    isWorking: () => working,
    onInstruction: (text, analysis) => instructions.push({ text, kind: analysis.kind }),
    onBargeIn: (ev) => bargeIns.push(ev),
    asrFn: async (wav) => ({ text: '不是，换成记事本', ms: 120 })
  });
  duplex.start();

  const speech = [];
  for (let i = 0; i < 12; i++) speech.push(pcmFrame(1800));
  for (let i = 0; i < 13; i++) speech.push(pcmFrame(10));
  duplex.feedPcm(concatPcm(speech));
  assert.equal(bargeIns.length, 1, 'barge-in fires on speech onset while engine is working');
  assert.ok(bargeIns[0].reactionMs < 50, 'local reaction is immediate');

  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(instructions, [{ text: '改：记事本', kind: 'replace' }]);
  assert.ok(duplex.metrics.savedTokens > 0);
  assert.equal(duplex.metrics.asrOk, 1);
});

test('ContinuousVoice local cancel does not emit an engine instruction', async () => {
  const instructions = [];
  const duplex = new ContinuousVoice({
    isWorking: () => true,
    onInstruction: (t) => instructions.push(t),
    asrFn: async () => ({ text: '停，先别做了', ms: 90 })
  });
  duplex.start();
  const frames = [];
  for (let i = 0; i < 12; i++) frames.push(pcmFrame(1800));
  for (let i = 0; i < 13; i++) frames.push(pcmFrame(10));
  duplex.feedPcm(concatPcm(frames));
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(instructions, []);
  assert.equal(duplex.metrics.localCancels, 1);
  assert.equal(duplex.metrics.bargeIns, 2, 'speech onset + cancel both trigger barge-in');
});

test('optimized prompts preserve every baseline key and template directive', () => {
  const root = path.join(__dirname, '..');
  for (const provider of ['deepseek', 'openai']) {
    for (const file of ['system.md', 'quick.md', 'tools.toml', 'notes.toml']) {
      const base = fs.readFileSync(path.join(root, 'docs', 'baseline', 'prompts', provider, file), 'utf8');
      const cur = fs.readFileSync(path.join(root, 'runtime', 'engine', 'prompts', provider, file), 'utf8');
      const baseBytes = Buffer.byteLength(base);
      const curBytes = Buffer.byteLength(cur);
      assert.ok(curBytes <= baseBytes * 0.8, `${provider}/${file} should be >=20% smaller`);
      const tags = new Set((base.match(/\{\{\/?[a-z_]+\}\}/g) || []));
      for (const tag of tags) assert.ok(cur.includes(tag), `${provider}/${file} keeps ${tag}`);
      if (file.endsWith('.toml')) {
        const keys = (base.match(/^([a-z_]+)\s*=/gm) || []).map((s) => s.split('=')[0].trim());
        for (const key of keys) assert.match(cur, new RegExp('^' + key + '\\s*=', 'm'), `${provider}/${file} keeps ${key}`);
      }
    }
  }
});
