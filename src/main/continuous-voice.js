'use strict';

/**
 * OpenAurex full-duplex continuous voice layer.
 *
 * The desktop engine still owns actuation, but this layer keeps listening
 * while the engine is working: local VAD detects speech onset in < 1 ms and
 * fires barge-in immediately (clearing queued work), then streams completed
 * utterances to the local ASR proxy. Corrections are canonicalized locally
 * before entering the LLM conversation, so interrupt + fix costs zero extra
 * model context.
 */

const { EventEmitter } = require('node:events');
const { performance } = require('node:perf_hooks');
const { VoiceActivityDetector } = require('./vad');
const { analyzeCorrection } = require('./correction');
const { polishVoiceCommand } = require('./voice-text');
const { encodeWav16, buildMultipartFile, rawRequest } = require('./voice-proxy');

const round1 = (n) => Math.round(n * 10) / 10;

class ContinuousVoice extends EventEmitter {
  constructor(options = {}) {
    super();
    this.asrUrl = options.asrUrl || null;
    this.getAsrUrl = options.getAsrUrl || (() => this.asrUrl);
    this.getKey = options.getKey || (() => '');
    this.isWorking = options.isWorking || (() => false);
    this.logger = options.logger || (() => {});
    this.onInstruction = options.onInstruction || (() => {});
    this.onBargeIn = options.onBargeIn || (() => {});
    this.vad = new VoiceActivityDetector(options.vad || {});
    this._asrFn = options.asrFn || ((wav, key) => this._defaultAsr(wav, key));
    this.enabled = false;
    this.generation = 0;
    this.inFlight = 0;
    this.lastInstruction = '';
    this.speechStartAt = 0;
    this.metrics = {
      utterances: 0,
      asrRequests: 0,
      asrOk: 0,
      asrErr: 0,
      asrMsTotal: 0,
      bargeIns: 0,
      bargeInMsTotal: 0,
      bargeInMsMax: 0,
      staleDropped: 0,
      corrections: 0,
      localCancels: 0,
      savedTokens: 0,
      pcmFrames: 0
    };
  }

  getStatus() {
    return {
      enabled: this.enabled,
      listening: this.vad.speaking,
      inFlight: this.inFlight,
      asrUrl: this.getAsrUrl(),
      metrics: {
        ...this.metrics,
        asrMsAvg: this.metrics.asrOk ? round1(this.metrics.asrMsTotal / this.metrics.asrOk) : 0,
        bargeInMsAvg: this.metrics.bargeIns ? round1(this.metrics.bargeInMsTotal / this.metrics.bargeIns) : 0
      }
    };
  }

  start() {
    this.enabled = true;
    this.vad.reset();
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  stop() {
    this.enabled = false;
    this.generation++;
    this.vad.reset();
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  /** Clear all pending speech and ASR results; used by UI stop / cancel. */
  interrupt(reason = 'manual') {
    this.generation++;
    this.vad.reset();
    const reactionMs = this.speechStartAt ? round1(performance.now() - this.speechStartAt) : 0;
    this.emit('interrupt', { reason, reactionMs, at: Date.now() });
    return { ok: true, reason, reactionMs };
  }

  _triggerBargeIn(reason) {
    this.generation++;
    const reactionMs = this.speechStartAt ? round1(performance.now() - this.speechStartAt) : 0;
    this.metrics.bargeIns++;
    this.metrics.bargeInMsTotal += reactionMs;
    if (reactionMs > this.metrics.bargeInMsMax) this.metrics.bargeInMsMax = reactionMs;
    const ev = { reason, reactionMs, at: Date.now() };
    try {
      this.onBargeIn(ev);
    } catch (err) {
      this.logger('warn', 'duplex.barge_in_callback_failed', { error: err.message });
    }
    this.emit('barge-in', ev);
    return ev;
  }

  /** @param {Int16Array|Buffer} chunk 16 kHz mono PCM16 (any length) */
  feedPcm(chunk) {
    if (!this.enabled) return [];
    let ints;
    if (chunk instanceof Int16Array) ints = chunk;
    else if (Buffer.isBuffer(chunk)) {
      const len = Math.floor(chunk.byteLength / 2);
      ints = new Int16Array(chunk.buffer, chunk.byteOffset, len);
    } else if (chunk && chunk.buffer) {
      ints = new Int16Array(chunk.buffer, chunk.byteOffset || 0, Math.floor(chunk.byteLength / 2));
    } else return [];

    const frameSize = this.vad.frameSamples;
    const events = [];
    for (let off = 0; off + frameSize <= ints.length; off += frameSize) {
      const frame = ints.subarray(off, off + frameSize);
      this.metrics.pcmFrames++;
      for (const ev of this.vad.feed(frame)) {
        if (ev.type === 'speech-onset') {
          this.speechStartAt = performance.now();
          this.emit('state', { listening: true, working: this.isWorking() });
        } else if (ev.type === 'speech-start') {
          if (this.isWorking()) this._triggerBargeIn('speech');
        } else if (ev.type === 'speech-aborted') {
          this.emit('state', { listening: false, working: this.isWorking() });
        } else if (ev.type === 'utterance') {
          this.metrics.utterances++;
          events.push(ev);
          this._handleUtterance(ev);
        }
      }
    }
    return events;
  }

  async _handleUtterance(ev) {
    const gen = this.generation;
    this.inFlight++;
    this.emit('state', { listening: false, recognizing: true, audioMs: ev.audioMs });
    let text = '';
    let asrMs = 0;
    try {
      const wav = encodeWav16(ev.pcm, this.vad.sampleRate);
      const res = await this._asrFn(wav, this.getKey());
      asrMs = res && Number.isFinite(res.ms) ? res.ms : 0;
      text = res && res.text ? String(res.text) : '';
      this.metrics.asrRequests++;
      this.metrics.asrMsTotal += asrMs;
      if (text) this.metrics.asrOk++;
      else this.metrics.asrErr++;
    } catch (err) {
      this.metrics.asrRequests++;
      this.metrics.asrErr++;
      this.logger('warn', 'duplex.asr_failed', { error: err.message });
      this.emit('error', { stage: 'asr', message: err.message });
      return;
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }

    if (gen !== this.generation) {
      this.metrics.staleDropped++;
      this.emit('stale-dropped', { text, gen });
      return;
    }

    const polished = polishVoiceCommand(text).text;
    if (!polished) return;
    const bargeIn = this.isWorking();
    const analysis = analyzeCorrection(polished, { lastInstruction: this.lastInstruction, bargeIn });
    this.metrics.savedTokens += analysis.savedTokens;
    if (analysis.kind === 'replace' || analysis.kind === 'append' || analysis.kind === 'interrupt') {
      this.metrics.corrections++;
    }
    this.emit('correction', { ...analysis, rawText: polished, asrMs, audioMs: ev.audioMs });

    if (analysis.local && analysis.kind === 'cancel') {
      this.metrics.localCancels++;
      this._triggerBargeIn('cancel');
      return;
    }
    this.lastInstruction = analysis.canonical;
    try {
      this.onInstruction(analysis.canonical, analysis, { asrMs, audioMs: ev.audioMs });
    } catch (err) {
      this.logger('warn', 'duplex.instruction_failed', { error: err.message });
    }
    this.emit('instruction', { text: analysis.canonical, analysis, asrMs, audioMs: ev.audioMs });
  }

  async _defaultAsr(wav, key) {
    const asrUrl = this.getAsrUrl();
    if (!asrUrl) throw new Error('本地语音代理尚未就绪');
    const t0 = performance.now();
    const outgoing = buildMultipartFile('file', 'speech.wav', 'audio/wav', wav);
    const res = await rawRequest(asrUrl, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + key,
        'Content-Type': outgoing.contentType,
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        'User-Agent': 'OpenAurex-Duplex/2.2'
      },
      body: outgoing.body,
      timeoutMs: 15000
    });
    const ms = round1(performance.now() - t0);
    if (res.status < 200 || res.status >= 300) {
      const body = res.body.toString('utf8');
      throw new Error(`ASR HTTP ${res.status}: ${body.slice(0, 120)}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(res.body.toString('utf8'));
    } catch {
      throw new Error('ASR 响应无效');
    }
    return { text: String(parsed.text == null ? '' : parsed.text), ms };
  }
}

module.exports = { ContinuousVoice };
