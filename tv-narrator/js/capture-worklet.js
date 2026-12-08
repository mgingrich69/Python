// Runs on the audio thread. Emits 20 ms frames with full-band RMS, a
// speech-band (about 300 to 3,400 Hz) RMS, and the raw samples.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frameSize = Math.round(sampleRate * 0.02);
    this.buf = new Float32Array(this.frameSize);
    this.fill = 0;
    const rc = (f) => 1 / (2 * Math.PI * f);
    const dt = 1 / sampleRate;
    this.hpA = rc(300) / (rc(300) + dt);
    this.lpB = dt / (rc(3400) + dt);
    this.hp = 0;
    this.prevX = 0;
    this.lp = 0;
    this.sum = 0;
    this.bandSum = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const x = ch[i];
      this.hp = this.hpA * (this.hp + x - this.prevX);
      this.prevX = x;
      this.lp += this.lpB * (this.hp - this.lp);
      this.sum += x * x;
      this.bandSum += this.lp * this.lp;
      this.buf[this.fill++] = x;
      if (this.fill === this.frameSize) {
        const out = this.buf;
        this.port.postMessage(
          {
            rms: Math.sqrt(this.sum / this.frameSize),
            bandRms: Math.sqrt(this.bandSum / this.frameSize),
            samples: out,
          },
          [out.buffer]
        );
        this.buf = new Float32Array(this.frameSize);
        this.fill = 0;
        this.sum = 0;
        this.bandSum = 0;
      }
    }
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
