// Mode B: the Live AI listener. Sends overlapping rolling-buffer chunks to
// Gemini with an audio-description system prompt, or runs a local simulated
// narrator ("demo mode") when no API key is set.

import { encodeWav, bytesToBase64, analyzeChunk } from './audio.js';
import { textSimilarity } from './cues.js';

export const DEFAULT_MODEL = 'gemini-3.8-flash';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

export const SYSTEM_PROMPT = `You are a professional audio describer for blind and low-vision television viewers.
You receive a short clip of television audio captured by a microphone in a living room. It may contain dialogue, music, sound effects, room noise and reverb.
Infer what is most likely happening ON SCREEN from the sound: actions, movement, setting, scene changes, and on-screen events implied by sound effects, music and the subtext of dialogue.

Rules:
- Reply with ONE sentence of at most 12 words. Never exceed 15 words.
- Present tense, third person, objective and neutral. No speculation words like "maybe", "perhaps", "seems", "likely".
- Describe visuals and actions only. Never repeat, quote or paraphrase dialogue. Never describe the sound itself ("we hear", "music plays") unless it reveals an action.
- Use character names and places only if they were established in the previous narrations or clearly spoken in the clip.
- Do not repeat or restate anything in the previous narrations. Add only what is new.
- If nothing new or visual can be inferred, or the clip is only continuous dialogue, ambient noise or silence, reply with exactly: SILENT`;

export const MAX_WORDS = 15;

export function cleanNarration(raw) {
  if (!raw) return null;
  let text = String(raw).split('\n').map((l) => l.trim()).find(Boolean) || '';
  text = text.replace(/^["'“”*\-\s]+|["'“”*\s]+$/g, '').replace(/^(narration|description)\s*:\s*/i, '');
  if (!text || /^silent\b/i.test(text) || /\bSILENT\b/.test(text)) return null;
  const words = text.split(/\s+/);
  if (words.length > MAX_WORDS) text = words.slice(0, MAX_WORDS).join(' ').replace(/[,;:]$/, '');
  if (!/[.!?]$/.test(text)) text += '.';
  return text;
}

export function isRepeat(text, recent, threshold = 0.7) {
  return recent.some((r) => textSimilarity(text, r) >= threshold);
}

export class GeminiClient {
  constructor({ apiKey, model = DEFAULT_MODEL } = {}) {
    this.apiKey = apiKey;
    this.model = model;
    this.useThinkingConfig = true;
  }

  async describe(samples, context, signal) {
    const wav = encodeWav(samples);
    const ctxText = context.length
      ? 'Previous narrations, oldest first:\n' + context.map((c, i) => `${i + 1}. ${c}`).join('\n')
      : 'There are no previous narrations yet.';
    const body = {
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType: 'audio/wav', data: bytesToBase64(wav) } },
            { text: `${ctxText}\n\nDescribe what is happening on screen now, or reply SILENT.` },
          ],
        },
      ],
      generationConfig: { temperature: 0.4, maxOutputTokens: 256 },
    };
    if (this.useThinkingConfig) body.generationConfig.thinkingConfig = { thinkingLevel: 'low' };

    const res = await fetch(API_BASE + encodeURIComponent(this.model) + ':generateContent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) {
      const errText = await res.text();
      if (res.status === 400 && this.useThinkingConfig && /thinking/i.test(errText)) {
        this.useThinkingConfig = false;
        return this.describe(samples, context, signal);
      }
      let msg = errText;
      try {
        msg = JSON.parse(errText).error.message;
      } catch {}
      const err = new Error(`Gemini ${res.status}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    const json = await res.json();
    const parts = json?.candidates?.[0]?.content?.parts || [];
    return parts.filter((p) => p.text && !p.thought).map((p) => p.text).join(' ').trim();
  }
}

// Offline narrator used when no API key is entered. It reads simple acoustic
// features (loudness, transients, brightness, modulation) and picks a stock
// description that fits. Useful for exercising the gate, queue and TTS
// without network access; it is not real scene understanding.
const DEMO_LINES = {
  impact: [
    'A door slams shut behind her.',
    'Something crashes to the floor.',
    'He bangs his fist on the table.',
    'A car door thuds closed outside.',
  ],
  rumble: [
    'A car speeds down a dark road.',
    'Thunder rolls over the city skyline.',
    'A train rushes past the platform.',
  ],
  bright: [
    'Rain streaks down the window glass.',
    'Water runs in the kitchen sink.',
    'Wind whips through the trees outside.',
  ],
  music: [
    'The camera pans across a quiet street at dusk.',
    'A montage shows the team working late into the night.',
    'Snow falls softly over the small town.',
  ],
  speech: [
    'Two people sit across a small table.',
    'She glances at the door, uneasy.',
    'He leans back, arms folded.',
  ],
};

export function demoNarrate(features, recent, rand = Math.random) {
  if (!features || features.p90Db < -60) return null;
  let kind;
  if (features.onsets >= 2 && features.dbStd > 8) kind = 'impact';
  else if (features.zcr < 0.04 && features.meanDb > -40) kind = 'rumble';
  else if (features.zcr > 0.25) kind = 'bright';
  else if (features.dbStd < 4) kind = 'music';
  else kind = 'speech';
  if (kind === 'speech' && rand() < 0.6) return null;
  const pool = DEMO_LINES[kind].filter((l) => !recent.includes(l));
  if (!pool.length) return null;
  return pool[Math.floor(rand() * pool.length)];
}

export class LiveListener extends EventTarget {
  constructor(engine) {
    super();
    this.engine = engine;
    this.windowSec = 5;
    this.contextSize = 4;
    this.recent = [];
    this.running = false;
    this.inFlight = false;
    this.lastSentAt = 0;
    this.apiKey = '';
    this.model = DEFAULT_MODEL;
    this.floorDb = -60;
    this.paused = false;
    this.errors = 0;
    this.abort = null;
    this.busy = () => false;
    this.maxPerMinute = 12;
    this.sentTimes = [];
  }

  budgetLeft(now) {
    this.sentTimes = this.sentTimes.filter((t) => now - t < 60000);
    return this.maxPerMinute - this.sentTimes.length;
  }

  get demo() {
    return !this.apiKey;
  }

  get hopMs() {
    return Math.max(2000, this.windowSec * 500);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.lastSentAt = performance.now() - this.hopMs + 1000;
    this.emit('status', { running: true });
  }

  stop() {
    this.running = false;
    if (this.abort) this.abort.abort();
    this.inFlight = false;
    this.emit('status', { running: false });
  }

  remember(text) {
    this.recent.push(text);
    while (this.recent.length > this.contextSize) this.recent.shift();
  }

  tick(now = performance.now()) {
    if (!this.running || this.inFlight || !this.engine.running) return;
    if (now - this.lastSentAt < this.hopMs) return;
    if (this.engine.bufferedSeconds() < Math.min(this.windowSec, 2)) return;
    if (this.busy()) return;
    if (!this.demo && this.budgetLeft(now) <= 0) return;
    this.lastSentAt = now;
    const samples = this.engine.getLatest(this.windowSec);
    const features = analyzeChunk(samples);
    if (!features || features.p90Db < this.floorDb + 3) {
      this.emit('skip', { reason: 'quiet' });
      return;
    }
    if (!this.demo) this.sentTimes.push(now);
    this.run(samples, features, now);
  }

  async run(samples, features, capturedAt) {
    this.inFlight = true;
    const ctx = this.recent.slice(-this.contextSize);
    this.emit('request', { demo: this.demo, seconds: features.seconds });
    try {
      let raw;
      if (this.demo) {
        await new Promise((r) => setTimeout(r, 500 + Math.random() * 700));
        raw = demoNarrate(features, ctx) || 'SILENT';
      } else {
        this.abort = new AbortController();
        const client = new GeminiClient({ apiKey: this.apiKey, model: this.model });
        raw = await client.describe(samples, ctx, this.abort.signal);
      }
      if (!this.running) return;
      this.errors = 0;
      const latencyMs = performance.now() - capturedAt;
      const text = cleanNarration(raw);
      if (!text) {
        this.emit('silent', { latencyMs });
      } else if (isRepeat(text, ctx)) {
        this.emit('silent', { latencyMs, repeat: text });
      } else {
        this.remember(text);
        this.emit('narration', { text, latencyMs, demo: this.demo });
      }
    } catch (err) {
      if (err.name === 'AbortError') return;
      this.errors++;
      this.emit('error', { message: err.message, status: err.status, errors: this.errors });
      if (err.status === 400 || err.status === 401 || err.status === 403 || err.status === 404) this.stop();
      else this.lastSentAt = performance.now() + Math.min(30000, 2000 * 2 ** this.errors) - this.hopMs;
    } finally {
      this.inFlight = false;
      this.abort = null;
    }
  }

  emit(type, detail = {}) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }
}
