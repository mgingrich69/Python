// Mode A: the synced cue player (a timeline clock that fires description cues)
// and Acoustic Phrase Sync (speech recognition that relocks the clock when a
// known line of dialogue is heard).

import { findBestAnchor } from './cues.js';

export class CuePlayer extends EventTarget {
  constructor() {
    super();
    this.script = null;
    this.basePos = 0;
    this.baseWall = 0;
    this.playing = false;
    this.locked = false;
    this.fired = new Set();
    this.lastPos = 0;
    this.ended = false;
  }

  load(script) {
    this.script = script;
    this.pause();
    this.seek(0, { silent: true });
    this.locked = false;
    this.ended = false;
    this.emit('load');
  }

  get duration() {
    return this.script ? this.script.duration : 0;
  }

  position(now = performance.now()) {
    return this.playing ? this.basePos + (now - this.baseWall) / 1000 : this.basePos;
  }

  play() {
    if (!this.script || this.playing) return;
    this.baseWall = performance.now();
    this.playing = true;
    this.locked = true;
    this.emit('state');
  }

  pause() {
    if (!this.playing) return;
    this.basePos = this.position();
    this.playing = false;
    this.emit('state');
  }

  // Cues starting before the new position are marked as already fired so a
  // jump never dumps a backlog of stale descriptions into the queue.
  seek(pos, { silent = false, lock = false } = {}) {
    pos = Math.max(0, Math.min(pos, this.duration || 0));
    this.basePos = pos;
    this.baseWall = performance.now();
    this.lastPos = pos;
    this.fired.clear();
    if (this.script) {
      for (const c of this.script.cues) if (c.start < pos - 0.05) this.fired.add(c.index);
    }
    this.ended = false;
    if (lock) this.locked = true;
    if (!silent) this.emit('seek', { pos });
  }

  nudge(delta) {
    this.seek(this.position() + delta);
  }

  unlock() {
    this.locked = false;
    this.emit('state');
  }

  tick(now = performance.now()) {
    if (!this.script || !this.playing) return;
    const pos = this.position(now);
    for (const c of this.script.cues) {
      if (c.start > pos) break;
      if (c.kind !== 'description' || this.fired.has(c.index)) continue;
      this.fired.add(c.index);
      if (pos - c.start < Math.max(3, c.end - c.start + 2)) this.emit('cue', { cue: c, pos });
    }
    if (!this.ended && pos >= this.duration) {
      this.ended = true;
      this.basePos = this.duration;
      this.playing = false;
      this.emit('ended');
      this.emit('state');
    }
    this.lastPos = pos;
  }

  currentDialogue(pos = this.position()) {
    if (!this.script) return null;
    let last = null;
    for (const c of this.script.cues) {
      if (c.start > pos) break;
      if (c.kind === 'dialogue') last = c;
    }
    return last;
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}

// Acoustic Phrase Sync: consumes transcripts from the shared Transcriber
// and relocks the cue player when a known dialogue line is heard.
export class PhraseSync extends EventTarget {
  constructor(player) {
    super();
    this.player = player;
    this.enabled = false;
    this.minScore = 0.6;
    this.lagSec = 0.6;
    this.misses = 0;
    this.lastJumpAt = 0;
  }

  onTranscript(text, isFinal) {
    if (this.enabled && text) this.evaluate(text, isFinal);
  }

  evaluate(text, isFinal) {
    const script = this.player.script;
    if (!script) return;
    const pos = this.player.position();
    const words = text.split(/\s+/).length;
    const match = findBestAnchor(script.cues, text, {
      minScore: isFinal ? this.minScore : this.minScore + 0.15,
      near: this.player.locked ? pos : null,
    });
    if (!match) {
      if (isFinal && words >= 4) {
        this.misses++;
        this.emit('miss', { text, misses: this.misses });
      }
      return;
    }
    this.misses = 0;
    // A final result arrives shortly after the line ends; an interim match
    // means we are somewhere inside the line, so aim for its midpoint.
    const target = isFinal ? match.cue.end + this.lagSec : (match.cue.start + match.cue.end) / 2;
    const delta = target - pos;
    const now = performance.now();
    if (Math.abs(delta) < 0.75 && this.player.locked && this.player.playing) {
      this.emit('confirm', { cue: match.cue, score: match.score });
      return;
    }
    if (now - this.lastJumpAt < 1500 && Math.abs(delta) < 3) return;
    this.lastJumpAt = now;
    this.player.seek(target, { lock: true });
    if (!this.player.playing) this.player.play();
    this.emit('jump', { cue: match.cue, score: match.score, delta, text });
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
