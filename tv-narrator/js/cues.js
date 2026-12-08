// Parsing for WebVTT / SubRip scene-description files and fuzzy phrase matching.
//
// A cue is either a scene DESCRIPTION (spoken by the narrator) or a DIALOGUE
// anchor (never spoken; used by Acoustic Phrase Sync to find our place).
// A cue is treated as dialogue when it uses a WebVTT voice tag (<v Name>)
// or when its text starts with "DIALOGUE:" (works in .srt files too).

const TIME_RE = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/;

export function parseTimestamp(str) {
  const m = TIME_RE.exec(str.trim());
  if (!m) return NaN;
  const h = m[1] ? parseInt(m[1], 10) : 0;
  const min = parseInt(m[2], 10);
  const s = parseInt(m[3], 10);
  const ms = parseInt(m[4].padEnd(3, '0'), 10);
  return h * 3600 + min * 60 + s + ms / 1000;
}

export function formatTimestamp(sec, withMs = false) {
  const sign = sec < 0 ? '-' : '';
  sec = Math.abs(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const pad = (n) => String(n).padStart(2, '0');
  let out = (h ? h + ':' + pad(m) : m) + ':' + pad(s);
  if (withMs) out += '.' + String(Math.floor((sec % 1) * 10));
  return sign + out;
}

function classifyCue(rawText) {
  const voice = /^\s*<v(?:\.[^\s>]*)?\s+([^>]+)>/i.exec(rawText);
  const prefixed = /^\s*DIALOGUE\s*:\s*/i.exec(rawText);
  let kind = 'description';
  let speaker = null;
  let text = rawText;
  if (voice) {
    kind = 'dialogue';
    speaker = voice[1].trim();
  } else if (prefixed) {
    kind = 'dialogue';
    text = rawText.slice(prefixed[0].length);
  }
  text = text
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return { kind, speaker, text };
}

export function parseCueFile(source, { allDialogue = false } = {}) {
  const text = source.replace(/^﻿/, '').replace(/\r\n?/g, '\n');
  const blocks = text.split(/\n{2,}/);
  const cues = [];
  let title = null;
  for (const block of blocks) {
    const lines = block.split('\n').filter((l) => l.length > 0);
    if (!lines.length) continue;
    if (/^WEBVTT/.test(lines[0])) {
      const t = /^WEBVTT[ \t-]+(.+)$/.exec(lines[0]);
      if (t) title = t[1].trim();
      continue;
    }
    if (/^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue;
    const timingIdx = lines.findIndex((l) => l.includes('-->'));
    if (timingIdx === -1) continue;
    const [startStr, rest] = lines[timingIdx].split('-->');
    const start = parseTimestamp(startStr);
    const end = parseTimestamp(rest.trim().split(/\s+/)[0]);
    if (Number.isNaN(start) || Number.isNaN(end)) continue;
    const id = timingIdx > 0 ? lines[0].trim() : null;
    const body = lines.slice(timingIdx + 1).join(' ');
    if (!body.trim()) continue;
    const { kind, speaker, text: clean } = classifyCue(body);
    if (!clean) continue;
    cues.push({ id, start, end: Math.max(end, start), kind: allDialogue ? 'dialogue' : kind, speaker, text: clean });
  }
  return finalize(title, cues);
}

function finalize(title, cues) {
  cues.sort((a, b) => a.start - b.start || (a.kind === 'dialogue' ? -1 : 1));
  cues.forEach((c, i) => {
    c.index = i;
    if (c.kind === 'dialogue') c.tokens = tokenize(c.text);
  });
  const duration = cues.length ? Math.max(...cues.map((c) => c.end)) : 0;
  const counts = {
    description: cues.filter((c) => c.kind === 'description').length,
    dialogue: cues.filter((c) => c.kind === 'dialogue').length,
  };
  return { title, cues, duration, counts };
}

// Adds an ordinary subtitle file's lines as dialogue anchors for phrase sync.
export function withDialogueAnchors(script, subtitleSource) {
  const subs = parseCueFile(subtitleSource, { allDialogue: true });
  const cues = [...script.cues.map((c) => ({ ...c })), ...subs.cues.map((c) => ({ ...c }))];
  return finalize(script.title, cues);
}

const STOP = new Set(
  'a an the and or but of to in on at is it i you we he she they me my your our this that be was are am do'
    .split(' ')
);

export function normalizeWords(str) {
  return str
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
}

export function tokenize(str) {
  return normalizeWords(str);
}

// Similarity between something heard and a known dialogue line, 0..1.
// Combines content-word recall with ordered bigram overlap so that short,
// generic phrases ("okay", "come on") do not produce confident jumps.
export function phraseSimilarity(heardWords, lineWords) {
  if (!heardWords.length || !lineWords.length) return 0;
  const content = lineWords.filter((w) => !STOP.has(w));
  const target = content.length >= 2 ? content : lineWords;
  const heardSet = new Set(heardWords);
  let hit = 0;
  for (const w of target) if (heardSet.has(w)) hit++;
  const recall = hit / target.length;

  const bigrams = (ws) => {
    const out = new Set();
    for (let i = 0; i < ws.length - 1; i++) out.add(ws[i] + ' ' + ws[i + 1]);
    return out;
  };
  const lb = bigrams(lineWords);
  const hb = bigrams(heardWords);
  let bh = 0;
  for (const b of lb) if (hb.has(b)) bh++;
  const bigramScore = lb.size ? bh / lb.size : recall;

  const lengthPenalty = Math.min(1, lineWords.length / 4);
  return (0.6 * recall + 0.4 * bigramScore) * lengthPenalty;
}

// Finds the dialogue anchor that best matches a heard transcript.
// `heard` may contain more than one line; we score against a sliding window
// sized to each anchor so extra words on either side do not dilute the match.
export function findBestAnchor(cues, heard, { minScore = 0.6, near = null, nearWindow = 90 } = {}) {
  const heardWords = normalizeWords(heard);
  if (heardWords.length < 2) return null;
  let best = null;
  for (const cue of cues) {
    if (cue.kind !== 'dialogue') continue;
    const n = cue.tokens.length;
    let score = 0;
    const span = Math.max(n + 2, 3);
    if (heardWords.length <= span) {
      score = phraseSimilarity(heardWords, cue.tokens);
    } else {
      for (let i = 0; i + span <= heardWords.length; i++) {
        score = Math.max(score, phraseSimilarity(heardWords.slice(i, i + span), cue.tokens));
      }
    }
    if (near != null && Math.abs(cue.start - near) < nearWindow) score += 0.05;
    if (!best || score > best.score) best = { cue, score };
  }
  return best && best.score >= minScore ? best : null;
}

export function textSimilarity(a, b) {
  const wa = new Set(normalizeWords(a).filter((w) => !STOP.has(w)));
  const wb = new Set(normalizeWords(b).filter((w) => !STOP.has(w)));
  if (!wa.size || !wb.size) return 0;
  let inter = 0;
  for (const w of wa) if (wb.has(w)) inter++;
  return inter / Math.min(wa.size, wb.size);
}
