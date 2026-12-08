// Narration priority queue. Synced cues outrank live AI lines; anything that
// waited too long for a dialogue gap is dropped instead of spoken late.

export const PRIORITY = { RESUME: 4, ASK: 3, RECAP: 3, SYNC: 2, REMIND: 2, LIVE: 1 };

export class NarrationQueue {
  constructor({ maxItems = 24 } = {}) {
    this.items = [];
    this.maxItems = maxItems;
    this.seq = 0;
  }

  // item: { text, source: 'SYNC'|'LIVE'|'DEMO', priority, expiresAt }
  // An interrupted line is re-queued with PRIORITY.RESUME so it finishes
  // before anything newer starts.
  push(item) {
    const entry = { ...item, id: item.id ?? ++this.seq };
    this.items.push(entry);
    this.items.sort((a, b) => b.priority - a.priority || a.id - b.id);
    while (this.items.length > this.maxItems) {
      let drop = 0;
      for (let i = 1; i < this.items.length; i++) {
        const a = this.items[i];
        const d = this.items[drop];
        if (a.priority < d.priority || (a.priority === d.priority && a.id < d.id)) drop = i;
      }
      this.items.splice(drop, 1);
    }
    return entry;
  }

  prune(now) {
    const dropped = this.items.filter((i) => i.expiresAt <= now);
    this.items = this.items.filter((i) => i.expiresAt > now);
    return dropped;
  }

  next(now) {
    const dropped = this.prune(now);
    return { item: this.items.shift() || null, dropped };
  }

  hasSource(src) {
    return this.items.some((i) => i.source === src);
  }

  clear(source) {
    this.items = source ? this.items.filter((i) => i.source !== source) : [];
  }

  get length() {
    return this.items.length;
  }
}
