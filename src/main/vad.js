'use strict';

/**
 * Lightweight, deterministic 16 kHz voice activity detector and endpointing.
 *
 * Works on 20 ms PCM16 frames (320 samples). No native addon, no model call:
 * speech onset is detected locally in < 1 ms, which is what makes barge-in
 * (interrupting an in-progress engine action) feel immediate.
 */

const FRAME_MS = 20;

function frameRms(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) {
    const v = frame[i];
    sum += v * v;
  }
  return Math.sqrt(sum / Math.max(1, frame.length));
}

class VoiceActivityDetector {
  constructor(options = {}) {
    this.sampleRate = options.sampleRate || 16000;
    this.frameSamples = Math.round(this.sampleRate * FRAME_MS / 1000);
    this.noiseFloor = options.noiseFloor || 110;
    this.minThreshold = options.minThreshold || 240;
    this.noiseRatio = options.noiseRatio || 2.4;
    this.hangoverFrames = options.hangoverFrames || 12; // 240 ms
    this.onsetFrames = options.onsetFrames || 2; // 40 ms debounce
    this.onsetConfirmFrames = options.onsetConfirmFrames || 4; // 80 ms before barge-in
    this.minUtteranceMs = options.minUtteranceMs || 180;
    this.maxUtteranceMs = options.maxUtteranceMs || 8000;
    this.reset();
  }

  reset() {
    this.speaking = false;
    this.confirmed = false;
    this.onsetBuffer = [];
    this.frames = [];
    this.utteranceMs = 0;
    this.speechMs = 0;
    this.silenceFrames = 0;
    this.onsetCount = 0;
    this.peakRms = 0;
    this.ignoredBlips = 0;
    this.utterances = 0;
  }

  get threshold() {
    return Math.max(this.noiseFloor * this.noiseRatio, this.minThreshold);
  }

  /** @param {Int16Array} frame exactly frameSamples PCM16 samples */
  feed(frame) {
    if (!frame || frame.length < 1) return [];
    const rms = frameRms(frame);
    const events = [];
    const threshold = this.threshold;

    if (!this.speaking) {
      // Adapt the noise floor slowly while idle so room tone changes are tracked.
      this.noiseFloor = Math.max(40, Math.min(3000, this.noiseFloor * 0.97 + rms * 0.03));
      if (rms >= threshold) {
        this.onsetCount++;
        this.onsetBuffer.push(Int16Array.from(frame));
        if (this.onsetCount >= this.onsetFrames) {
          this.speaking = true;
          this.confirmed = false;
          this.frames = this.onsetBuffer.splice(0);
          this.utteranceMs = this.frames.length * FRAME_MS;
          this.speechMs = this.frames.length * FRAME_MS;
          this.silenceFrames = 0;
          this.peakRms = rms;
          this.onsetCount = 0;
          events.push({ type: 'speech-onset', rms, threshold });
        }
      } else {
        this.onsetCount = 0;
        this.onsetBuffer = [];
      }
      return events;
    }

    this.frames.push(Int16Array.from(frame));
    this.utteranceMs += FRAME_MS;
    if (rms >= threshold) {
      this.speechMs += FRAME_MS;
      this.silenceFrames = 0;
      if (rms > this.peakRms) this.peakRms = rms;
    } else {
      this.silenceFrames++;
    }

    if (!this.confirmed && this.speechMs >= this.onsetConfirmFrames * FRAME_MS) {
      this.confirmed = true;
      events.push({ type: 'speech-start', rms, threshold });
    }

    const timedOut = this.utteranceMs >= this.maxUtteranceMs;
    const ended = this.speechMs >= this.minUtteranceMs &&
      (this.silenceFrames >= this.hangoverFrames || timedOut);
    if (this.speechMs < this.minUtteranceMs && this.silenceFrames >= this.hangoverFrames) {
      this.ignoredBlips++;
      if (!this.confirmed) events.push({ type: 'speech-aborted' });
      this.speaking = false;
      this.confirmed = false;
      this.frames = [];
      this.utteranceMs = 0;
      this.speechMs = 0;
      this.silenceFrames = 0;
      return events;
    }
    if (!ended) return events;

    const totalSamples = this.frames.reduce((n, f) => n + f.length, 0);
    const pcm = new Int16Array(totalSamples);
    let off = 0;
    for (const f of this.frames) {
      pcm.set(f, off);
      off += f.length;
    }
    this.utterances++;
    events.push({
      type: 'utterance',
      pcm,
      audioMs: this.utteranceMs,
      speechMs: this.speechMs,
      peakRms: Math.round(this.peakRms),
      threshold: Math.round(threshold),
      timedOut
    });
    this.speaking = false;
    this.confirmed = false;
    this.onsetBuffer = [];
    this.frames = [];
    this.utteranceMs = 0;
    this.speechMs = 0;
    this.silenceFrames = 0;
    this.peakRms = 0;
    return events;
  }
}

module.exports = { VoiceActivityDetector, frameRms, FRAME_MS };
