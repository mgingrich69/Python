import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseGuide, guidePrompt, WatchLog, GuideCache, NameReminders, reminderText, timeSince, guideContext } from '../js/companion.js';

class MemStorage {
  constructor() { this.m = new Map(); }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null; }
  setItem(k, v) { this.m.set(k, String(v)); }
}

const SAMPLE = `**RECAP:**
Maggie runs the harbor station. Her nephew Danny vanished near the reef.

**CHARACTERS:**
1. Maggie Hale | Harbor master, raised Tom and Danny after their parents drowned | On the dock, waiting for Danny
- Tom Hale | Maggie's older nephew, a fisherman | Firing a flare at the reef
Danny Hale | Tom's younger brother, missing at the reef since episode 2 | Calling the harbor by radio
Not a character line`;

test('guide output parses recap and characters', () => {
  const g = parseGuide(SAMPLE);
  assert.match(g.recap, /^Maggie runs the harbor station/);
  assert.equal(g.characters.length, 3);
  assert.deepEqual(g.characters[0], {
    name: 'Maggie Hale',
    who: 'Harbor master, raised Tom and Danny after their parents drowned',
    last: 'On the dock, waiting for Danny',
  });
});

test('guide prompt fences spoilers to before the chosen episode', () => {
  const p = guidePrompt('Harbor Lights', { season: 2, episode: 4 });
  assert.match(p, /up to the end of season 2 episode 3/);
  assert.match(p, /Never reveal anything/);
  const p2 = guidePrompt('Harbor Lights', { season: 3, episode: 1 });
  assert.match(p2, /up to the end of season 2\b/);
  const p3 = guidePrompt('Harbor Lights', { season: 1, episode: 1 });
  assert.match(p3, /premise/);
});

test('watch log remembers the latest episode per show', () => {
  const log = new WatchLog(new MemStorage());
  log.set('Harbor Lights', 1, 3, 1000);
  log.set('Other Show', 2, 1, 2000);
  log.set('harbor lights ', 1, 4, 3000);
  assert.deepEqual(log.get('HARBOR LIGHTS'), { show: 'harbor lights', season: 1, episode: 4, updatedAt: 3000 });
  assert.equal(log.recent()[0].episode, 4);
});

test('guide cache is keyed by show and episode', () => {
  const c = new GuideCache(new MemStorage());
  c.set('Harbor Lights', { season: 1, episode: 2 }, { recap: 'x' });
  assert.equal(c.get('harbor lights', { season: 1, episode: 2 }).recap, 'x');
  assert.equal(c.get('harbor lights', { season: 1, episode: 3 }), null);
});

test('name reminders fire once per character with cooldowns', () => {
  const g = parseGuide(SAMPLE);
  const r = new NameReminders({ cooldownMs: 60000, minGapMs: 10000 });
  r.setCharacters(g.characters);
  assert.equal(r.check('pass me the salt', 0), null);
  const first = r.check("where is danny he should be back", 1000);
  assert.equal(first.character.name, 'Danny Hale');
  assert.equal(r.check('tom get the flare', 5000), null, 'global gap');
  assert.equal(r.check('tom get the flare', 12000).character.name, 'Tom Hale');
  assert.equal(r.check('danny answer me', 30000), null, 'per-character cooldown');
  assert.equal(r.check('danny answer me', 70000).character.name, 'Danny Hale');
});

test('surname shared by a family matches the first listed character', () => {
  const r = new NameReminders({ minGapMs: 0 });
  r.setCharacters(parseGuide(SAMPLE).characters);
  assert.equal(r.check('the hale family', 0).character.name, 'Maggie Hale');
});

test('reminder text is short', () => {
  const t = reminderText({ name: 'Danny', who: 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen.' });
  assert.equal(t.split(' ').length, 15);
  assert.match(t, /^Danny: one/);
});

test('helpers', () => {
  const day = 86400000;
  assert.equal(timeSince(0, 3 * day), '3 days ago');
  assert.equal(timeSince(0, 90 * day), '3 months ago');
  assert.match(guideContext(parseGuide(SAMPLE)), /Danny Hale: Tom's younger brother/);
});

import { parseDetection, detectPrompt } from '../js/companion.js';
test('detection output parses and tolerates unknowns', () => {
  const d = parseDetection('**SHOW:** Harbor Lights\nSEASON: 1\nEPISODE: UNKNOWN\nTITLE: Unknown\nCONFIDENCE: Medium\nREASON: Heard Maggie and Danny.');
  assert.deepEqual(d, { show: 'Harbor Lights', season: 1, episode: null, title: '', confidence: 'medium', reason: 'Heard Maggie and Danny.' });
  assert.equal(parseDetection('SHOW: UNKNOWN').show, '');
  assert.equal(parseDetection('nonsense').confidence, 'low');
  assert.match(detectPrompt({ show: 'Rise', season: 2, episode: 3 }), /finishing season 2 episode 3/);
});

import { cleanKey, isKeyError } from '../js/gemini.js';
test('cleanKey strips paste junk', () => {
  assert.equal(cleanKey('  "AQ.Ab12-cd_34"\n'), 'AQ.Ab12-cd_34');
  assert.equal(cleanKey('••••••••AIzaXYZ'), 'AIzaXYZ');
  assert.equal(cleanKey('key=​AIza 123'), 'AIza123');
  const e = new Error('Gemini 401: API key not valid.'); e.status = 401;
  assert.ok(isKeyError(e));
  const q = new Error('Gemini 429: quota'); q.status = 429;
  assert.ok(!isKeyError(q));
});

import { geminiGenerateResilient } from '../js/gemini.js';
test('overloaded model retries then falls back to a lighter model', async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  const realTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn) => realTimeout(fn, 0);
  globalThis.fetch = async (url) => {
    const model = decodeURIComponent(url.split('/models/')[1].split(':')[0]);
    calls.push(model);
    if (model === 'gemini-flash-latest') return new Response(JSON.stringify({ error: { message: 'high demand' } }), { status: 503 });
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }), { status: 200 });
  };
  const notes = [];
  try {
    const r = await geminiGenerateResilient({ apiKey: 'k', model: 'gemini-flash-latest', parts: [{ text: 'hi' }], onStatus: (m) => notes.push(m) });
    assert.equal(r.text, 'ok');
    assert.equal(r.model, 'gemini-flash-lite-latest');
    assert.ok(r.fellBack);
    assert.deepEqual(calls, ['gemini-flash-latest', 'gemini-flash-latest', 'gemini-flash-latest', 'gemini-flash-lite-latest']);
    assert.equal(notes.length, 3);
  } finally {
    globalThis.fetch = realFetch;
    globalThis.setTimeout = realTimeout;
  }
});

test('parseGuide handles markdown headings, tables and bullets', () => {
  const md = `## **Recap**\nGaladriel fights Sauron.\n\n### Characters\n| Name | Who | Last seen |\n|---|---|---|\n| Galadriel | Elf commander | In Eregion |\n- **Elrond** — her ally, a half-elf lord`;
  const g = parseGuide(md);
  assert.equal(g.recap, 'Galadriel fights Sauron.');
  assert.deepEqual(g.characters.map((c) => c.name), ['Galadriel', 'Elrond']);
  const bare = parseGuide('Just a recap paragraph.\nAna | Lead | Home');
  assert.equal(bare.recap, 'Just a recap paragraph.');
  assert.equal(bare.characters[0].name, 'Ana');
});

import { splitCharacterLine, findCharacter, CharacterExtras } from '../js/companion.js';
test('who answers carry a character line that is stripped and parsed', () => {
  const r = splitCharacterLine('That is Isildur, Elendil\'s son.\nCHARACTER: Isildur | Númenórean sailor, son of Elendil');
  assert.equal(r.answer, "That is Isildur, Elendil's son.");
  assert.deepEqual(r.character, { name: 'Isildur', who: 'Númenórean sailor, son of Elendil' });
  assert.equal(splitCharacterLine('Not sure.\n**CHARACTER:** none').character, null);
  assert.equal(splitCharacterLine('Just text').answer, 'Just text');
});
test('findCharacter matches on name parts and extras never leak backwards', () => {
  const chars = [{ name: 'Galadriel', who: 'x' }, { name: 'Elrond Half-elven', who: 'y' }];
  assert.ok(findCharacter(chars, 'Elrond'));
  assert.equal(findCharacter(chars, 'Isildur'), null);
  const extras = new CharacterExtras(new MemStorage());
  extras.add('Show', { name: 'Isildur', who: 'sailor', ep: { season: 1, episode: 4 } });
  const early = { show: 'Show', ep: { season: 1, episode: 3 }, characters: [] };
  const later = { show: 'show ', ep: { season: 2, episode: 1 }, characters: [] };
  assert.equal(extras.mergeInto(early), 0);
  assert.equal(extras.mergeInto(later), 1);
});

import { RecentCharacters } from '../js/companion.js';
test('recent characters are newest first, deduplicated and capped', () => {
  const r = new RecentCharacters(new MemStorage(), 'x.', 3);
  r.note('Show', { name: 'Galadriel', who: 'a' }, 1);
  r.note('Show', { name: 'Elrond', who: 'b' }, 2);
  r.note('Show', { name: 'Galadriel', who: 'a' }, 3);
  r.note('Show', { name: 'Isildur', who: 'c' }, 4);
  r.note('Show', { name: 'Durin', who: 'd' }, 5);
  assert.deepEqual(r.list('show').map((c) => c.name), ['Durin', 'Isildur', 'Galadriel']);
});

import { ShowShelf } from '../js/companion.js';
test('show shelf seeds from the watch log and saved recaps, newest first', () => {
  const st = new MemStorage();
  const log = new WatchLog(st);
  log.set('Severance', 2, 5, 100);
  const shelf = new ShowShelf(st);
  shelf.seed(log, [{ show: 'Rings', ep: { season: 3, episode: 4 }, createdAt: 50 }, { show: 'severance', ep: { season: 2, episode: 3 }, createdAt: 10 }]);
  assert.deepEqual(shelf.list().map((r) => `${r.show} S${r.season}E${r.episode}`), ['Severance S2E6', 'Rings S3E4']);
  shelf.set('Rings', 3, 5, 200);
  assert.equal(shelf.list()[0].show, 'Rings');
  shelf.remove('rings');
  assert.equal(shelf.list().length, 1);
});
