// Series memory companion: spoiler-safe recaps and character guides, one-tap
// "Who's that?" / "What just happened?" answers, automatic name reminders,
// and a per-show watch log.

import { geminiGenerateResilient, audioPart } from './gemini.js';
import { normalizeWords } from './cues.js';

export function episodeLabel({ season, episode }) {
  return `S${season}E${episode}`;
}

function spoilerLine(ep) {
  return `The viewer is about to watch, or is watching, season ${ep.season} episode ${ep.episode}. ` +
    `Never reveal anything that happens in that episode beyond what is in the audio provided, or anything after it. ` +
    `If you are not sure whether a fact comes later, leave it out.`;
}

// ---------------------------------------------------------------- watch log

export class WatchLog {
  constructor(storage = globalThis.localStorage, key = 'tvn.watchlog') {
    this.storage = storage;
    this.key = key;
  }

  all() {
    try {
      return JSON.parse(this.storage.getItem(this.key)) || {};
    } catch {
      return {};
    }
  }

  get(show) {
    return this.all()[show.trim().toLowerCase()] || null;
  }

  set(show, season, episode, now = Date.now()) {
    const data = this.all();
    data[show.trim().toLowerCase()] = { show: show.trim(), season, episode, updatedAt: now };
    this.storage.setItem(this.key, JSON.stringify(data));
  }

  recent(limit = 5) {
    return Object.values(this.all())
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, limit);
  }
}

export function timeSince(ms, now = Date.now()) {
  const days = Math.floor((now - ms) / 86400000);
  if (days < 1) return 'today';
  if (days === 1) return 'yesterday';
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.round(days / 7)} weeks ago`;
  return `${Math.round(days / 30)} months ago`;
}

// ---------------------------------------------------------------- my shows

// Every show the viewer has followed, with the episode they are on and when
// they last used it, so they can switch between series and pick up again.
export class ShowShelf {
  constructor(storage = globalThis.localStorage, key = 'tvn.shows') {
    this.storage = storage;
    this.key = key;
  }
  all() {
    try {
      return JSON.parse(this.storage.getItem(this.key)) || {};
    } catch {
      return {};
    }
  }
  get(show) {
    return this.all()[show.trim().toLowerCase()] || null;
  }
  set(show, season, episode, now = Date.now()) {
    if (!show || !show.trim()) return;
    const data = this.all();
    data[show.trim().toLowerCase()] = { show: show.trim(), season: Number(season), episode: Number(episode), lastUsed: now };
    this.storage.setItem(this.key, JSON.stringify(data));
  }
  remove(show) {
    const data = this.all();
    delete data[show.trim().toLowerCase()];
    this.storage.setItem(this.key, JSON.stringify(data));
  }
  list() {
    return Object.values(this.all()).sort((a, b) => b.lastUsed - a.lastUsed);
  }
  // Fills the shelf from older data: finished episodes in the watch log and
  // saved recaps. Shows already on the shelf are left alone.
  seed(watchLog, guides = []) {
    const data = this.all();
    const add = (show, season, episode, at) => {
      const k = show.trim().toLowerCase();
      const cur = data[k];
      const pos = Number(season) * 1000 + Number(episode);
      if (!cur) data[k] = { show: show.trim(), season: Number(season), episode: Number(episode), lastUsed: at || 0, seeded: true };
      else if (cur.seeded && pos > cur.season * 1000 + cur.episode) Object.assign(cur, { season: Number(season), episode: Number(episode), lastUsed: Math.max(cur.lastUsed, at || 0) });
    };
    for (const r of Object.values(watchLog.all())) add(r.show, r.season, r.episode + 1, r.updatedAt);
    for (const g of guides) if (g && g.show && g.ep && !g.demo) add(g.show, g.ep.season, g.ep.episode, g.createdAt);
    this.storage.setItem(this.key, JSON.stringify(data));
  }
}

// ---------------------------------------------------------------- recap + guide

export const GUIDE_SYSTEM = `You are a careful TV series companion for a viewer who has forgotten earlier episodes. You use Google Search to get facts right. You never spoil: you only describe events that happen BEFORE the episode the viewer is about to watch. Write plainly, as if speaking aloud.`;

export function guidePrompt(show, ep) {
  const first = Number(ep.episode) === 1 && Number(ep.season) === 1;
  const before = Number(ep.episode) === 1
    ? `the end of season ${ep.season - 1}`
    : `the end of season ${ep.season} episode ${ep.episode - 1}`;
  return `Show: ${show}
${spoilerLine(ep)}

Reply in exactly this format and nothing else:

RECAP:
${first
    ? 'Two or three sentences on the premise as of the opening, with no plot from the episode itself.'
    : `A recap of the story up to ${before}, 120 to 180 words, focused on the threads most likely to matter next. Name characters as you introduce them.`}

CHARACTERS:
Up to 12 lines, most important first, each formatted as:
Name | who they are and how they relate to others, max 15 words | where we last saw them, max 12 words
Only include what is known before season ${ep.season} episode ${ep.episode}.

If your knowledge stops before that point, still answer in the format above with everything you do know, and make the first sentence of the recap say how far it goes, for example "I only know the story through the end of season 2."`;
}

const HEAD = String.raw`^[ \t]*(?:#{1,4}[ \t]*)?(?:\*\*|__)?[ \t]*`;
const RECAP_HEAD = new RegExp(HEAD + String.raw`(?:recap|story so far|previously(?: on[^\n:]*)?|summary)[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*`, 'im');
const CHAR_HEAD = new RegExp(HEAD + String.raw`(?:characters?|character guide|who's who|cast)[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*$`, 'im');

function parseCharacterLine(raw) {
  let line = raw.replace(/\*\*|__/g, '').replace(/^\s*(?:[-*•]|\d+[.)])\s*/, '').trim();
  if (/^\|?\s*:?-{3,}/.test(line)) return null;
  if (line.includes('|')) {
    const cells = line.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    const [name, who, last] = cells;
    if (/^name$/i.test(name || '')) return null;
    return name && who ? { name, who, last: last || '' } : null;
  }
  const m = line.match(/^([^:—–]{2,60}?)\s*(?::|—|–| - )\s*(.+)$/);
  return m ? { name: m[1].trim(), who: m[2].trim(), last: '' } : null;
}

export function parseGuide(text) {
  const out = { recap: '', characters: [] };
  if (!text) return out;
  const clean = text.replace(/\r/g, '').trim();
  const cm = clean.match(CHAR_HEAD);
  const ci = cm ? cm.index : -1;
  let recapPart = ci >= 0 ? clean.slice(0, ci) : clean;
  const rm = recapPart.match(RECAP_HEAD);
  if (rm) recapPart = recapPart.slice(rm.index + rm[0].length);
  const charPart = ci >= 0 ? clean.slice(ci + cm[0].length) : '';
  // Without a CHARACTERS heading, a trailing block of "Name | ..." lines is still the guide.
  const lines = (ci >= 0 ? charPart : recapPart).split('\n');
  const recapLines = [];
  for (const raw of lines) {
    const c = raw.includes('|') || ci >= 0 ? parseCharacterLine(raw) : null;
    if (c && c.name.length < 60) out.characters.push(c);
    else if (ci < 0) recapLines.push(raw);
  }
  if (ci < 0) recapPart = recapLines.join('\n');
  out.recap = recapPart.replace(/\*\*|__/g, '').replace(/^#+\s*/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return out;
}

export class GuideCache {
  constructor(storage = globalThis.localStorage, prefix = 'tvn.guide.') {
    this.storage = storage;
    this.prefix = prefix;
  }
  key(show, ep) {
    return this.prefix + show.trim().toLowerCase() + '|' + episodeLabel(ep);
  }
  get(show, ep) {
    try {
      return JSON.parse(this.storage.getItem(this.key(show, ep)));
    } catch {
      return null;
    }
  }
  set(show, ep, guide) {
    this.storage.setItem(this.key(show, ep), JSON.stringify(guide));
  }
}

// Free-tier keys usually cannot use Google Search grounding on current
// models and get a 429 or 400 for it. In that case the call is retried from
// the model's own knowledge, and the result is marked so the app can say so.
async function generateWithSearchFallback(args) {
  try {
    return { ...(await geminiGenerateResilient({ ...args, search: true })), searched: true };
  } catch (err) {
    if (err.status !== 429 && err.status !== 400 && err.status !== 403) throw err;
    return { ...(await geminiGenerateResilient({ ...args, search: false })), searched: false };
  }
}

// A recap can come back empty: the reply was cut off by the token limit
// (thinking models spend tokens before writing), blocked as recitation of
// published text, or the model wrote nothing usable. Each retry changes what
// most likely caused it.
export async function fetchGuide({ apiKey, model, show, ep, signal, onStatus }) {
  const base = { apiKey, model, system: GUIDE_SYSTEM, temperature: 0.2, maxOutputTokens: 4000, signal, onStatus };
  const attempts = [
    () => generateWithSearchFallback({ ...base, parts: [{ text: guidePrompt(show, ep) }] }),
    (prev) => {
      onStatus?.('The first answer came back empty. Asking again…');
      const extra = prev?.finishReason === 'RECITATION' ? ' Write everything in your own words; do not quote or closely paraphrase published summaries.' : '';
      return geminiGenerateResilient({ ...base, thinking: 'minimal', temperature: 0.6, maxOutputTokens: 6000, parts: [{ text: guidePrompt(show, ep) + extra }] }).then((r) => ({ ...r, searched: false }));
    },
  ];
  let res = null;
  let guide = { recap: '', characters: [] };
  for (const run of attempts) {
    res = await run(res);
    guide = parseGuide(res.text);
    if (guide.recap || guide.characters.length) break;
  }
  if (!guide.recap && !guide.characters.length) {
    const why = { MAX_TOKENS: 'it ran out of room', RECITATION: "Google's copyright filter blocked it", SAFETY: "Google's safety filter blocked it" }[res?.finishReason] || 'it returned an empty answer';
    const err = new Error(`Gemini couldn't write this recap (${why}). Tap Get recap to try again, or check the show name.`);
    err.empty = true;
    throw err;
  }
  const { sources = [], searchWidget = '', searched, model: usedModel, fellBack } = res;
  return { ...guide, sources, searchWidget, searched, model: usedModel, fellBack, show, ep, createdAt: Date.now() };
}

// ---------------------------------------------------------------- ask buttons

// seconds: how much recent audio is sent. minSeconds: how much the app
// waits for after listening starts before it asks.
export const ASK_KINDS = {
  who: {
    label: "Who's that?",
    seconds: 75,
    minSeconds: 25,
    task: "Who is the character the viewer is most likely asking about: whoever is speaking or being talked about in the LAST 15 SECONDS of the clip. Use the whole clip to work out names (people address each other by name), voices, and the character guide. Say who they are and why they matter, in at most 2 short sentences (max 40 words). If you cannot be sure, give your best guess and say it is a guess, naming the one or two most likely characters from the guide; only say you can't tell if nobody speaks at all.",
  },
  what: {
    label: 'What just happened?',
    seconds: 150,
    minSeconds: 40,
    task: 'Briefly explain what just happened in this clip, focusing on the last minute, and how it connects to earlier events in the guide, in at most 3 short sentences (max 60 words).',
  },
};

export function guideContext(guide) {
  if (!guide) return 'No character guide is available.';
  const chars = guide.characters.map((c) => `- ${c.name}: ${c.who}${c.last ? ` (last seen: ${c.last})` : ''}`).join('\n');
  return `Story so far:\n${guide.recap || '(none)'}\n\nCharacter guide:\n${chars || '(none)'}`;
}

export async function askAboutClip({ apiKey, model, kind, samples, show, ep, guide, recent = [], heard = '', signal, onStatus }) {
  const k = ASK_KINDS[kind];
  const system = `You are a spoiler-careful TV companion. The viewer is watching ${show || 'a TV show'}${ep ? ` (${episodeLabel(ep)})` : ''} and forgot details from earlier episodes. You hear a microphone recording of the TV in a living room. Answer in plain spoken English, no lists, no markdown. If the clip does not let you answer, say so in one short sentence.${ep ? ' ' + spoilerLine(ep) : ''}`;
  const words = heard ? `\n\nSpeech-to-text of the last couple of minutes (may contain errors, useful for names):\n${heard}` : '';
  const prior = recent.length ? `\n\nAlready told the viewer recently:\n${recent.map((r) => '- ' + r).join('\n')}` : '';
  const { text } = await geminiGenerateResilient({
    onStatus,
    apiKey,
    model,
    system,
    parts: [audioPart(samples), { text: `The clip is the last ${Math.round(samples.length / 16000)} seconds.\n\n${guideContext(guide)}${words}${prior}\n\n${k.task}${kind === 'who' ? '\n\n' + CHARACTER_LINE : ''}` }],
    temperature: 0.3,
    maxOutputTokens: 1200,
    signal,
  });
  return splitCharacterLine(text);
}

// Free-form questions typed or dictated by the viewer, such as "Who is
// Celeborn?". Uses web search when the key allows it, the recap and
// character guide, and the last minute of audio when the mic is on.
export async function askQuestion({ apiKey, model, question, samples, show, ep, guide, heard = '', recent = [], signal, onStatus }) {
  const system = `You are a spoiler-careful TV companion. The viewer is watching ${show || 'a TV show'}${ep ? ` (${episodeLabel(ep)})` : ''} and has forgotten details from earlier episodes. Answer their question in plain spoken English, no lists, no markdown, in at most 4 short sentences (max 70 words).${ep ? ' ' + spoilerLine(ep) + ' If a full answer would reveal anything from that episode or later, give only the part that is already known and say there is more to come without saying what.' : ''} If the question is about something you hear in the clip, use the clip.`;
  const words = heard ? `\n\nSpeech-to-text of the last couple of minutes (may contain errors):\n${heard}` : '';
  const prior = recent.length ? `\n\nAlready told the viewer recently:\n${recent.map((r) => '- ' + r).join('\n')}` : '';
  const clip = samples && samples.length ? `The audio clip is the last ${Math.round(samples.length / 16000)} seconds of the show.\n\n` : '';
  const parts = [];
  if (samples && samples.length) parts.push(audioPart(samples));
  parts.push({ text: `${clip}${guideContext(guide)}${words}${prior}\n\nViewer's question: ${question}\n\n${CHARACTER_LINE.replace('who it is', 'which single character the question is about')}` });
  const res = await generateWithSearchFallback({ apiKey, model, system, parts, temperature: 0.3, maxOutputTokens: 2000, signal, onStatus });
  return { ...splitCharacterLine(res.text), sources: res.sources || [], searched: res.searched };
}

// "Who's that?" answers end with a machine-readable line naming the
// character, so new people can be added to the character list.
export const CHARACTER_LINE = `After your answer, on its own final line, write exactly:
CHARACTER: Name | who they are and how they relate to others, max 15 words, only what is known by now
or CHARACTER: none
if you are not reasonably sure who it is. This line is not read aloud.`;

export function splitCharacterLine(text) {
  const raw = String(text || '').replace(/\r/g, '');
  const m = raw.match(/^\s*\**\s*CHARACTER\s*\**\s*:\s*(.*)$/im);
  const answer = (m ? raw.slice(0, m.index) + raw.slice(m.index + m[0].length) : raw).replace(/\s+/g, ' ').trim();
  let character = null;
  if (m) {
    const [name, who] = m[1].replace(/\*\*/g, '').split('|').map((x) => (x || '').trim());
    if (name && who && !/^(none|unknown|n\/a)\b/i.test(name) && name.length < 60) character = { name, who: who.replace(/\.$/, '') };
  }
  return { answer, character };
}

const nameTokens = (name) =>
  normalizeWords(name).filter((t) => t.length > 2 && !COMMON.has(t));

export function findCharacter(characters, name) {
  const want = nameTokens(name);
  if (!want.length) return null;
  return characters.find((c) => nameTokens(c.name).some((t) => want.includes(t))) || null;
}

// Characters identified while watching (Who's that?, questions, name
// reminders), newest first, kept per show.
export class RecentCharacters {
  constructor(storage = globalThis.localStorage, prefix = 'tvn.recent.', max = 8) {
    this.storage = storage;
    this.prefix = prefix;
    this.max = max;
  }
  key(show) {
    return this.prefix + show.trim().toLowerCase();
  }
  list(show) {
    if (!show) return [];
    try {
      return JSON.parse(this.storage.getItem(this.key(show))) || [];
    } catch {
      return [];
    }
  }
  note(show, character, at = Date.now()) {
    if (!show || !character?.name) return this.list(show);
    const rest = this.list(show).filter((c) => !findCharacter([c], character.name));
    const all = [{ name: character.name, who: character.who, at }, ...rest].slice(0, this.max);
    this.storage.setItem(this.key(show), JSON.stringify(all));
    return all;
  }
}

// Characters added while watching, kept per show so they carry over to later
// episodes (never to earlier ones).
export class CharacterExtras {
  constructor(storage = globalThis.localStorage, prefix = 'tvn.extras.') {
    this.storage = storage;
    this.prefix = prefix;
  }
  key(show) {
    return this.prefix + show.trim().toLowerCase();
  }
  list(show) {
    try {
      return JSON.parse(this.storage.getItem(this.key(show))) || [];
    } catch {
      return [];
    }
  }
  add(show, character) {
    const all = this.list(show).filter((c) => c.name.toLowerCase() !== character.name.toLowerCase());
    all.push(character);
    this.storage.setItem(this.key(show), JSON.stringify(all.slice(-40)));
  }
  mergeInto(guide) {
    let added = 0;
    for (const c of this.list(guide.show)) {
      const seenBy = c.ep ? Number(c.ep.season) * 1000 + Number(c.ep.episode) : 0;
      if (seenBy > Number(guide.ep.season) * 1000 + Number(guide.ep.episode)) continue;
      if (findCharacter(guide.characters, c.name)) continue;
      guide.characters.push(c);
      added++;
    }
    return added;
  }
}

// ---------------------------------------------------------------- name reminders

const COMMON = new Set(
  'the and you are man mom dad sir boss doc kid baby honey dear god yes no hey okay well look come stop wait please sorry thanks guys girl boy king queen lord lady mister miss mrs mr dr'.split(' ')
);

export function reminderText(c, maxWords = 14) {
  const words = c.who.replace(/\.$/, '').split(/\s+/);
  const who = words.length > maxWords ? words.slice(0, maxWords).join(' ') : words.join(' ');
  return `${c.name}: ${who}.`;
}

export class NameReminders {
  constructor({ cooldownMs = 20 * 60000, minGapMs = 45000 } = {}) {
    this.cooldownMs = cooldownMs;
    this.minGapMs = minGapMs;
    this.setCharacters([]);
    this.lastAny = -Infinity;
    this.lastBy = new Map();
  }

  setCharacters(characters) {
    this.characters = characters;
    this.keys = characters.map((c) => {
      const tokens = normalizeWords(c.name).filter((w) => w.length >= 3 && !COMMON.has(w));
      return { c, tokens: new Set(tokens) };
    });
    this.lastBy = new Map();
  }

  // Returns a reminder to queue, or null.
  check(transcript, now) {
    if (!this.keys.length || now - this.lastAny < this.minGapMs) return null;
    const heard = new Set(normalizeWords(transcript));
    for (const { c, tokens } of this.keys) {
      let hit = false;
      for (const t of tokens) if (heard.has(t)) hit = true;
      if (!hit) continue;
      const last = this.lastBy.get(c.name) ?? -Infinity;
      if (now - last < this.cooldownMs) continue;
      this.lastBy.set(c.name, now);
      this.lastAny = now;
      return { character: c, text: reminderText(c) };
    }
    return null;
  }
}

// ---------------------------------------------------------------- detect show

export function detectPrompt(hint) {
  const hintText = hint && hint.show
    ? `Hint: the viewer has been watching "${hint.show}"${hint.season ? `, most recently finishing season ${hint.season} episode ${hint.episode}` : ''}. Use this only if the audio fits it.`
    : 'There is no hint about what the viewer is watching.';
  return `This is a microphone recording of a TV in a living room. Identify the TV series and, if you can, the season and episode, from dialogue, character names, voices and theme music. Search the web to check quotes or names you hear.
${hintText}

Reply in exactly this format and nothing else:
SHOW: <series name, or UNKNOWN>
SEASON: <number, or UNKNOWN>
EPISODE: <number, or UNKNOWN>
TITLE: <episode title, or UNKNOWN>
CONFIDENCE: <high, medium or low>
REASON: <one short sentence on what you recognized>`;
}

export function parseDetection(text) {
  const get = (k) => {
    const m = new RegExp(`^\\s*\\**${k}\\**\\s*:\\s*(.+)$`, 'im').exec(text || '');
    const v = m ? m[1].replace(/\*+/g, '').trim() : '';
    return /^unknown$/i.test(v) ? '' : v;
  };
  const num = (v) => {
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  };
  const show = get('SHOW');
  const confidence = (get('CONFIDENCE').toLowerCase().match(/high|medium|low/) || ['low'])[0];
  return {
    show,
    season: num(get('SEASON')),
    episode: num(get('EPISODE')),
    title: get('TITLE'),
    confidence,
    reason: get('REASON'),
  };
}

export async function detectFromAudio({ apiKey, model, samples, hint, signal, onStatus }) {
  const parts = [audioPart(samples), { text: detectPrompt(hint) }];
  const res = await generateWithSearchFallback({ apiKey, model, parts, temperature: 0.1, maxOutputTokens: 600, signal, onStatus });
  return { ...parseDetection(res.text), searched: res.searched };
}
