// Web Speech synthesis wrapper. Tracks word boundaries so an interrupted line
// can resume from the last spoken word instead of starting over.

export class Speaker extends EventTarget {
  constructor() {
    super();
    this.synth = typeof window !== 'undefined' ? window.speechSynthesis : null;
    this.voices = [];
    this.voiceURI = '';
    this.rate = 1;
    this.pitch = 1;
    this.volume = 1;
    this.current = null;
    if (this.synth) {
      const load = () => {
        this.voices = this.synth.getVoices();
        this.dispatchEvent(new Event('voices'));
      };
      load();
      this.synth.addEventListener?.('voiceschanged', load);
    }
  }

  get supported() {
    return !!this.synth;
  }

  get speaking() {
    return !!this.current;
  }

  speak(item) {
    if (!this.synth) return false;
    this.synth.cancel();
    const u = new SpeechSynthesisUtterance(item.text);
    const voice = this.voices.find((v) => v.voiceURI === this.voiceURI);
    if (voice) {
      u.voice = voice;
      u.lang = voice.lang;
    }
    u.rate = this.rate;
    u.pitch = this.pitch;
    u.volume = this.volume;
    const state = { item, utterance: u, charIndex: 0, startedAt: performance.now() };
    this.current = state;
    u.onboundary = (e) => {
      if (e.name === 'word' || e.name === undefined) state.charIndex = e.charIndex;
    };
    const finish = (type) => {
      if (this.current !== state) return;
      this.current = null;
      this.dispatchEvent(new CustomEvent(type, { detail: { item } }));
    };
    u.onend = () => finish('end');
    u.onerror = (e) => {
      if (e.error === 'interrupted' || e.error === 'canceled') return;
      finish('end');
    };
    this.synth.speak(u);
    // Some engines never fire onend for very short or dropped utterances.
    const words = item.text.split(/\s+/).length;
    const limit = 2500 + (words * 600) / this.rate;
    state.watchdog = setTimeout(() => finish('end'), limit);
    u.addEventListener('end', () => clearTimeout(state.watchdog));
    this.dispatchEvent(new CustomEvent('start', { detail: { item } }));
    return true;
  }

  // Stops the current line. Returns the unspoken remainder of the text.
  interrupt() {
    const state = this.current;
    if (!state) return null;
    this.current = null;
    clearTimeout(state.watchdog);
    this.synth.cancel();
    const text = state.item.text;
    let idx = state.charIndex;
    if (idx > 0) {
      const back = text.lastIndexOf(' ', idx - 1);
      idx = back > 0 ? back + 1 : 0;
    }
    const remainder = text.slice(idx).trim();
    this.dispatchEvent(new CustomEvent('interrupt', { detail: { item: state.item, remainder } }));
    return remainder;
  }

  cancelAll() {
    if (this.current) clearTimeout(this.current.watchdog);
    this.current = null;
    if (this.synth) this.synth.cancel();
  }
}
