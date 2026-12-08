// Dialogue gate. "Active" means the TV is likely carrying dialogue right now;
// the gap opens only after `minGapMs` with no dialogue-like frames.
//
// With speech-aware mode on, a loud frame only counts as dialogue when it
// looks like speech: most of its energy sits in the speech band, or its
// level is fluctuating at a syllable-like rate. Steady music beds, engine
// rumble and hiss stop blocking narration. Anything ambiguous still counts
// as dialogue, because talking over a line is worse than waiting.

const WINDOW_FRAMES = 25;

export class VadGate {
  constructor({ thresholdDb = -45, minGapMs = 400, attackFrames = 2, speechAware = true } = {}) {
    this.thresholdDb = thresholdDb;
    this.minGapMs = minGapMs;
    this.attackFrames = attackFrames;
    this.speechAware = speechAware;
    this.minBandRatio = 0.35;
    this.minModulationDb = 5;
    this.above = 0;
    this.active = false;
    this.loud = false;
    this.speechLike = false;
    this.lastActiveAt = -Infinity;
    this.now = 0;
    this.bandHistory = [];
    this.ratio = 0;
    this.modulation = 0;
  }

  // `extraDb` raises the threshold temporarily, e.g. while our own narration
  // plays through speakers and may leak back into the microphone.
  update({ db, bandDb = db, now, extraDb = 0 }) {
    this.now = now;
    this.bandHistory.push(bandDb);
    if (this.bandHistory.length > WINDOW_FRAMES) this.bandHistory.shift();
    this.ratio = Math.min(1, Math.pow(10, (bandDb - db) / 10));
    this.modulation = stdDev(this.bandHistory);
    this.loud = db > this.thresholdDb + extraDb;
    this.speechLike = this.ratio >= this.minBandRatio || this.modulation >= this.minModulationDb;
    const dialogue = this.loud && (!this.speechAware || this.speechLike);
    if (dialogue) {
      this.above++;
      if (this.above >= this.attackFrames) {
        this.active = true;
        this.lastActiveAt = now;
      }
    } else {
      this.above = 0;
      this.active = false;
    }
    return this.state();
  }

  quietMs() {
    return this.active ? 0 : Math.max(0, this.now - this.lastActiveAt);
  }

  gapOpen() {
    return !this.active && this.quietMs() >= this.minGapMs;
  }

  state() {
    return {
      active: this.active,
      gapOpen: this.gapOpen(),
      quietMs: this.quietMs(),
      loud: this.loud,
      speechLike: this.speechLike,
      ratio: this.ratio,
      modulation: this.modulation,
    };
  }
}

function stdDev(values) {
  if (values.length < 2) return 0;
  const m = values.reduce((s, v) => s + v, 0) / values.length;
  return Math.sqrt(values.reduce((s, v) => s + (v - m) ** 2, 0) / values.length);
}

// Collects levels for a few seconds of room quiet and suggests a floor and a
// dialogue threshold a safe margin above it.
export class Calibrator {
  constructor(durationMs = 3000) {
    this.durationMs = durationMs;
    this.samples = [];
    this.startedAt = null;
  }

  get running() {
    return this.startedAt != null;
  }

  start(now) {
    this.samples = [];
    this.startedAt = now;
  }

  add(db, now) {
    if (this.startedAt == null) return null;
    if (db > -139) this.samples.push(db);
    if (now - this.startedAt >= this.durationMs) return this.finish();
    return null;
  }

  progress(now) {
    return this.startedAt == null ? 0 : Math.min(1, (now - this.startedAt) / this.durationMs);
  }

  finish() {
    const s = [...this.samples].sort((a, b) => a - b);
    this.startedAt = null;
    if (!s.length) return { floorDb: -70, thresholdDb: -60 };
    const floorDb = s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
    const thresholdDb = Math.round(Math.min(-10, floorDb + 10));
    return { floorDb, thresholdDb };
  }
}
