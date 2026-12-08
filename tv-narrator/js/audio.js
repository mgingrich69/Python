// Microphone capture, level metering and the rolling in-memory audio buffer.
// Audio never leaves memory except when the Live AI listener sends a chunk
// to the model; nothing is written to disk or storage.

export const BUFFER_RATE = 16000;
const MAX_BUFFER_SEC = 8;
const FRAME_MS = 20;

const WORKLET_SRC = `
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.frameSize = Math.round(sampleRate * ${FRAME_MS} / 1000);
    this.buf = new Float32Array(this.frameSize);
    this.fill = 0;
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const ch = input[0];
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.fill++] = ch[i];
      if (this.fill === this.frameSize) {
        let sum = 0;
        for (let j = 0; j < this.frameSize; j++) sum += this.buf[j] * this.buf[j];
        const out = this.buf;
        this.port.postMessage({ rms: Math.sqrt(sum / this.frameSize), samples: out }, [out.buffer]);
        this.buf = new Float32Array(this.frameSize);
        this.fill = 0;
      }
    }
    return true;
  }
}
registerProcessor('capture-processor', CaptureProcessor);
`;

export function rmsToDb(rms) {
  return rms > 1e-7 ? 20 * Math.log10(rms) : -140;
}

class RingBuffer {
  constructor(seconds, rate) {
    this.size = Math.ceil(seconds * rate);
    this.data = new Float32Array(this.size);
    this.write = 0;
    this.filled = 0;
  }
  push(chunk) {
    for (let i = 0; i < chunk.length; i++) {
      this.data[this.write] = chunk[i];
      this.write = (this.write + 1) % this.size;
    }
    this.filled = Math.min(this.size, this.filled + chunk.length);
  }
  latest(count) {
    count = Math.min(count, this.filled);
    const out = new Float32Array(count);
    let start = (this.write - count + this.size) % this.size;
    for (let i = 0; i < count; i++) out[i] = this.data[(start + i) % this.size];
    return out;
  }
  clear() {
    this.data.fill(0);
    this.write = 0;
    this.filled = 0;
  }
}

// Box-filtered decimation with linear interpolation; adequate for speech/SFX
// at 16 kHz and cheap enough to run on every 20 ms frame.
class Resampler {
  constructor(inRate, outRate) {
    this.ratio = inRate / outRate;
    this.pos = 0;
    this.box = Math.max(1, Math.floor(this.ratio));
    this.hist = new Float32Array(this.box);
    this.hi = 0;
    this.hsum = 0;
  }
  process(input) {
    const filtered = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      this.hsum += input[i] - this.hist[this.hi];
      this.hist[this.hi] = input[i];
      this.hi = (this.hi + 1) % this.box;
      filtered[i] = this.hsum / this.box;
    }
    const out = [];
    const n = filtered.length;
    while (this.pos < n) {
      const i = Math.floor(this.pos);
      const frac = this.pos - i;
      const a = filtered[i];
      const b = i + 1 < n ? filtered[i + 1] : a;
      out.push(a + (b - a) * frac);
      this.pos += this.ratio;
    }
    this.pos -= n;
    return Float32Array.from(out);
  }
}

export class AudioEngine extends EventTarget {
  constructor() {
    super();
    this.ctx = null;
    this.stream = null;
    this.analyser = null;
    this.ring = new RingBuffer(MAX_BUFFER_SEC, BUFFER_RATE);
    this.levelDb = -140;
    this.running = false;
    this.trackSettings = null;
  }

  async start(deviceId) {
    if (this.running) return;
    const audio = {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: false,
      channelCount: 1,
    };
    if (deviceId) audio.deviceId = { exact: deviceId };
    this.stream = await navigator.mediaDevices.getUserMedia({ audio, video: false });
    const track = this.stream.getAudioTracks()[0];
    this.trackSettings = track.getSettings ? track.getSettings() : {};
    track.addEventListener('ended', () => this.stop('Microphone disconnected'));

    this.ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
    await this.ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);

    const src = this.ctx.createMediaStreamSource(this.stream);
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.6;
    src.connect(this.analyser);

    this.node = new AudioWorkletNode(this.ctx, 'capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
    });
    const sink = this.ctx.createGain();
    sink.gain.value = 0;
    src.connect(this.node).connect(sink).connect(this.ctx.destination);

    this.resampler = new Resampler(this.ctx.sampleRate, BUFFER_RATE);
    this.ring.clear();
    this.node.port.onmessage = (e) => {
      const { rms, samples } = e.data;
      this.levelDb = rmsToDb(rms);
      this.ring.push(this.resampler.process(samples));
      this.dispatchEvent(new CustomEvent('frame', { detail: { db: this.levelDb, t: performance.now() } }));
    };
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.running = true;
    this.dispatchEvent(new Event('start'));
  }

  stop(reason) {
    if (!this.running) return;
    this.running = false;
    if (this.node) this.node.port.onmessage = null;
    if (this.stream) this.stream.getTracks().forEach((t) => t.stop());
    if (this.ctx) this.ctx.close();
    this.ctx = this.stream = this.analyser = this.node = null;
    this.ring.clear();
    this.levelDb = -140;
    this.dispatchEvent(new CustomEvent('stop', { detail: { reason } }));
  }

  bufferedSeconds() {
    return this.ring.filled / BUFFER_RATE;
  }

  getLatest(seconds) {
    return this.ring.latest(Math.round(seconds * BUFFER_RATE));
  }

  getWaveform(out) {
    if (this.analyser) this.analyser.getFloatTimeDomainData(out);
    else out.fill(0);
    return out;
  }
}

export function encodeWav(samples, rate = BUFFER_RATE) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => [...s].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  str(0, 'RIFF');
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Uint8Array(buf);
}

export function bytesToBase64(bytes) {
  let bin = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(bin);
}

// Per-20ms-frame features used by the offline demo narrator and to skip
// sending near-silent chunks to the model.
export function analyzeChunk(samples, rate = BUFFER_RATE) {
  const frame = Math.round(rate * 0.02);
  const dbs = [];
  const zcrs = [];
  for (let i = 0; i + frame <= samples.length; i += frame) {
    let sum = 0;
    let zc = 0;
    for (let j = i; j < i + frame; j++) {
      sum += samples[j] * samples[j];
      if (j > i && (samples[j] >= 0) !== (samples[j - 1] >= 0)) zc++;
    }
    dbs.push(rmsToDb(Math.sqrt(sum / frame)));
    zcrs.push(zc / frame);
  }
  if (!dbs.length) return null;
  const mean = (a) => a.reduce((s, x) => s + x, 0) / a.length;
  const sorted = [...dbs].sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  let onsets = 0;
  for (let i = 1; i < dbs.length; i++) if (dbs[i] - dbs[i - 1] > 12 && dbs[i] > pct(0.5)) onsets++;
  const meanDb = mean(dbs);
  const variance = mean(dbs.map((d) => (d - meanDb) ** 2));
  return {
    seconds: samples.length / rate,
    meanDb,
    peakDb: sorted[sorted.length - 1],
    p90Db: pct(0.9),
    p10Db: pct(0.1),
    dbStd: Math.sqrt(variance),
    zcr: mean(zcrs),
    onsets,
    dbs,
  };
}
