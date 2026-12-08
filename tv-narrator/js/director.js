// The Narration Director owns one decision: whether anything may be spoken
// right now. Engines only propose lines; the director gates them on dialogue
// gaps, drops stale ones, and interrupts or resumes speech when dialogue
// returns.

import { NarrationQueue, PRIORITY } from './queue.js';

export const TTL_MS = { SYNC: 6000, LIVE: 8000, RESUME: 8000, ASK: 30000, RECAP: 180000, REMIND: 15000 };
const MAX_RESUMES = 2;

export class Director extends EventTarget {
  constructor({ speaker, queue = new NarrationQueue(), interruptMode = 'pause', minSpeakMs = 150 } = {}) {
    super();
    this.speaker = speaker;
    this.queue = queue;
    this.interruptMode = interruptMode;
    this.minSpeakMs = minSpeakMs;
    this.current = null;
    this.speakingSince = 0;
    this.enabled = true;
  }

  // Long text is spoken sentence by sentence so each piece can wait for its
  // own gap, and so engines that cut off long utterances are not a problem.
  enqueueLong({ text, source, now, ttlMs, meta = {} }) {
    return splitSentences(text).map((t) => this.enqueue({ text: t, source, now, ttlMs, meta }));
  }

  enqueue({ text, source, now, ttlMs, meta = {} }) {
    const priority = PRIORITY[source] ?? PRIORITY.LIVE;
    const ttl = ttlMs ?? TTL_MS[source] ?? TTL_MS.LIVE;
    const item = this.queue.push({ text, source, priority, queuedAt: now, expiresAt: now + ttl, resumes: 0, meta });
    this.emit('queue', { item });
    return item;
  }

  // `gate` is the dialogue gate state ({ active, gapOpen }).
  tick({ gate, now }) {
    if (this.current && !this.speaker.speaking) this.current = null;

    if (this.current) {
      const dialogueBack = gate.active && now - this.speakingSince >= this.minSpeakMs;
      if (dialogueBack && this.interruptMode !== 'off') this.interrupt(now);
      return;
    }

    for (const item of this.queue.prune(now)) this.emit('drop', { item, reason: 'stale' });
    if (!this.enabled || !gate.gapOpen || !this.queue.length) return;

    const { item } = this.queue.next(now);
    if (!item) return;
    this.current = item;
    this.speakingSince = now;
    this.speaker.speak(item);
    this.emit('speak', { item, waitedMs: now - item.queuedAt });
  }

  interrupt(now) {
    const item = this.current;
    this.current = null;
    const remainder = this.speaker.interrupt() || '';
    let requeued = null;
    if (
      this.interruptMode === 'pause' &&
      remainder.split(/\s+/).filter(Boolean).length >= 2 &&
      item.resumes < MAX_RESUMES
    ) {
      requeued = this.queue.push({
        ...item,
        id: undefined,
        text: remainder,
        priority: PRIORITY.RESUME,
        resumes: item.resumes + 1,
        expiresAt: Math.max(item.expiresAt, now + TTL_MS.RESUME),
      });
    }
    this.emit('interrupt', { item, remainder, requeued });
  }

  // Stops speech and empties the queue, e.g. when the user stops listening.
  reset() {
    if (this.current) this.speaker.interrupt();
    this.current = null;
    this.queue.clear();
  }

  emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}

export function splitSentences(text, maxWords = 28) {
  const parts = text.replace(/\s+/g, ' ').trim().match(/[^.!?]+[.!?]+["')\]]*|[^.!?]+$/g) || [];
  const out = [];
  let buf = '';
  for (const raw of parts) {
    const p = raw.trim();
    if (!p) continue;
    const merged = buf ? buf + ' ' + p : p;
    if (buf && merged.split(' ').length > maxWords) {
      out.push(buf);
      buf = p;
    } else {
      buf = merged;
    }
  }
  if (buf) out.push(buf);
  return out;
}
