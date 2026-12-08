// Energy-based voice activity gate. "Active" means TV audio (usually
// dialogue) is above the user's threshold; the gap opens only after the level
// has stayed below the threshold for `minGapMs`.

export class VadGate {
  constructor({ thresholdDb = -45, minGapMs = 400, attackFrames = 2 } = {}) {
    this.thresholdDb = thresholdDb;
    this.minGapMs = minGapMs;
    this.attackFrames = attackFrames;
    this.above = 0;
    this.active = false;
    this.lastActiveAt = -Infinity;
    this.now = 0;
  }

  // `extraDb` raises the threshold temporarily, e.g. while our own narration
  // is playing through speakers and may leak back into the microphone.
  update(db, now, extraDb = 0) {
    this.now = now;
    if (db > this.thresholdDb + extraDb) {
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
    return this.active ? 0 : this.now - this.lastActiveAt;
  }

  gapOpen() {
    return !this.active && this.quietMs() >= this.minGapMs;
  }

  state() {
    return { active: this.active, gapOpen: this.gapOpen(), quietMs: this.quietMs() };
  }
}

// Collects levels for a few seconds of "room silence" and suggests a floor
// and a dialogue threshold a safe margin above it.
export class Calibrator {
  constructor(durationMs = 3000) {
    this.durationMs = durationMs;
    this.samples = [];
    this.startedAt = null;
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
    if (!s.length) return { floorDb: -70, thresholdDb: -58 };
    const floorDb = s[Math.min(s.length - 1, Math.floor(s.length * 0.9))];
    const thresholdDb = Math.min(-10, floorDb + 10);
    return { floorDb, thresholdDb };
  }
}
