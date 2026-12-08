// Shared continuous speech recognizer (Web Speech API). Feeds both phrase
// sync and name reminders. In Chrome and Safari the audio is processed by
// the browser vendor's service.

export function speechRecognitionSupported() {
  return typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

export class Transcriber extends EventTarget {
  constructor({ lang = 'en-US' } = {}) {
    super();
    this.lang = lang;
    this.running = false;
    this.rec = null;
    this.users = new Set();
  }

  // Several features can hold the recognizer; it runs while any of them do.
  acquire(user) {
    this.users.add(user);
    return this.start();
  }

  release(user) {
    this.users.delete(user);
    if (!this.users.size) this.stop();
  }

  start() {
    if (this.running) return true;
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return false;
    this.running = true;
    this.spawn(SR);
    return true;
  }

  spawn(SR) {
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.lang;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        const text = r[0].transcript.trim();
        if (text) this.emit('transcript', { text, isFinal: r.isFinal });
      }
    };
    rec.onerror = (e) => {
      this.emit('status', { error: e.error });
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        this.users.clear();
        this.stop();
      }
    };
    rec.onend = () => {
      if (this.running) setTimeout(() => this.running && this.spawn(SR), 250);
    };
    this.rec = rec;
    try {
      rec.start();
      this.emit('status', { listening: true });
    } catch (err) {
      this.emit('status', { error: String(err) });
    }
  }

  stop() {
    if (!this.running) return;
    this.running = false;
    if (this.rec) {
      this.rec.onend = null;
      try {
        this.rec.abort();
      } catch {}
    }
    this.rec = null;
    this.emit('status', { listening: false });
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
