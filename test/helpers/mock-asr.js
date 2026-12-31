'use strict';

const http = require('node:http');

/** Synthesizes a 16-bit PCM WAV clip with leading/trailing silence and a tone in the middle. */
function makeWavBuffer(options = {}) {
  const sampleRate = Number(options.sampleRate) || 48000;
  const seconds = Number(options.seconds) || 1.2;
  const head = Number(options.silenceHead) || 0;
  const tail = Number(options.silenceTail) || 0;
  const amplitude = Number(options.amplitude) || 9000;
  const channels = Number(options.channels) || 1;
  const freq = Number(options.freq) || 320;
  const toneChannel = options.channel === 'right' && channels === 2 ? 1 : 0;
  const speechFrames = Math.round(seconds * sampleRate);
  const headFrames = Math.round(head * sampleRate);
  const tailFrames = Math.round(tail * sampleRate);
  const frames = headFrames + speechFrames + tailFrames;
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
    let sample = 0;
    if (i >= headFrames && i < headFrames + speechFrames) {
      const t = (i - headFrames) / sampleRate;
      // Speech-like amplitude envelope so trimming keeps the whole phrase.
      const env = 0.55 + 0.45 * Math.sin(2 * Math.PI * 2.2 * t);
      sample = Math.round(Math.sin(2 * Math.PI * freq * t) * amplitude * env);
    }
    for (let c = 0; c < channels; c++) {
      // Put the signal on one channel only when stereo, like real engine output.
      const v = c === toneChannel ? sample : 0;
      buf.writeInt16LE(v, 44 + (i * channels + c) * 2);
    }
  }
  return buf;
}

/** Minimal DeepSeek mock for /models and /v1/tools/asr. */
function createMockAsr(options = {}) {
  const state = {
    validKey: options.validKey || 'test-key',
    replyText: options.replyText || '打开计算器',
    replyQueue: [],
    delayMs: Number(options.delayMs) || 6,
    failNext: 0,
    counts: { models: 0, asr: 0, authFail: 0 },
    lastWav: null,
    lastAuth: null,
    lastContentType: null,
    sockets: new Set()
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const auth = String(req.headers.authorization || '');
    state.lastAuth = auth;
    const authorized = auth === `Bearer ${state.validKey}`;
    const deny = () => {
      state.counts.authFail++;
      res.writeHead(401, { 'Content-Type': 'application/json', 'X-Request-Id': 'req-mock-401' });
      res.end(JSON.stringify({ error: { message: 'Authentication Fails, Your api key: ****test is invalid', type: 'authentication_error' } }));
    };

    if (url.pathname === '/models' && req.method === 'GET') {
      state.counts.models++;
      if (!authorized) return deny();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'asr', object: 'model', owned_by: 'deepseek' }] }));
      return;
    }

    if (url.pathname === '/v1/tools/asr' && req.method === 'POST') {
      state.counts.asr++;
      state.lastContentType = String(req.headers['content-type'] || '');
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        const riff = body.indexOf(Buffer.from('RIFF'));
        if (riff >= 0 && riff + 44 <= body.length) {
          state.lastWav = {
            sampleRate: body.readUInt32LE(riff + 24),
            channels: body.readUInt16LE(riff + 22),
            bits: body.readUInt16LE(riff + 34),
            dataSize: body.readUInt32LE(riff + 40),
            bytes: body.length
          };
        }
        if (!authorized) return deny();
        if (state.failNext > 0) {
          state.failNext--;
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { message: 'service busy' } }));
          return;
        }
        setTimeout(() => {
          if (res.writableEnded) return;
          let reply = state.replyText;
          if (Array.isArray(state.replyQueue) && state.replyQueue.length) reply = state.replyQueue.shift();
          res.writeHead(200, { 'Content-Type': 'application/json', 'X-Request-Id': 'req-mock-asr' });
          res.end(JSON.stringify({ request_id: 'asr-mock-' + state.counts.asr, text: reply, duration_ms: 1200 }));
        }, state.delayMs);
      });
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });

  server.on('connection', (socket) => {
    state.sockets.add(socket);
    socket.on('close', () => state.sockets.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({
        url: `http://127.0.0.1:${port}`,
        port,
        state,
        server,
        close: () =>
          new Promise((done) => {
            for (const s of state.sockets) {
              try {
                s.destroy();
              } catch {
                /* ignore */
              }
            }
            server.close(() => done());
          })
      });
    });
  });
}

module.exports = { makeWavBuffer, createMockAsr };
