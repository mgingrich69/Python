import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseCueFile, findBestAnchor, withDialogueAnchors, parseTimestamp } from '../js/cues.js';
import { VadGate, Calibrator } from '../js/vad.js';
import { NarrationQueue, PRIORITY } from '../js/queue.js';
import { Director } from '../js/director.js';
import { effectiveMode } from '../js/mode.js';
import { cleanNarration, isRepeat, demoNarrate } from '../js/live.js';

const vtt = readFileSync(new URL('../samples/harbor-lights-s01e01.vtt', import.meta.url), 'utf8');
const srt = readFileSync(new URL('../samples/harbor-lights-s01e01.subtitles.srt', import.meta.url), 'utf8');

test('timestamps parse in both formats', () => {
  assert.equal(parseTimestamp('00:01:02.500'), 62.5);
  assert.equal(parseTimestamp('01:02,5'), 62.5);
  assert.equal(parseTimestamp('1:00:00,000'), 3600);
});

test('sample VTT splits descriptions and dialogue anchors', () => {
  const s = parseCueFile(vtt);
  assert.equal(s.counts.description, 18);
  assert.equal(s.counts.dialogue, 14);
  assert.match(s.title, /Harbor Lights/);
  const first = s.cues[0];
  assert.equal(first.kind, 'description');
  assert.equal(first.start, 1);
  const tom = s.cues.find((c) => c.speaker === 'Tom');
  assert.equal(tom.text, "I've got it. Hold the lantern steady.");
});

test('SRT subtitles become dialogue anchors', () => {
  const descOnly = parseCueFile(vtt.replace(/\n\na\d+\n[^\n]+\n<v[^\n]+/g, ''));
  assert.equal(descOnly.counts.dialogue, 0);
  const merged = withDialogueAnchors(descOnly, srt);
  assert.equal(merged.counts.dialogue, 14);
  assert.equal(merged.counts.description, 18);
});

test('phrase matching finds the heard line and ignores generic talk', () => {
  const s = parseCueFile(vtt);
  const hit = findBestAnchor(s.cues, 'there is a light under the water its moving toward the harbor');
  assert.ok(hit);
  assert.equal(hit.cue.id, 'a8');
  const embedded = findBestAnchor(s.cues, 'uh okay so get the flare gun from the boat now tom and then');
  assert.equal(embedded.cue.id, 'a11');
  assert.equal(findBestAnchor(s.cues, 'okay come on let us go'), null);
  assert.equal(findBestAnchor(s.cues, 'pass the popcorn please'), null);
});

test('gate opens only after the quiet gap', () => {
  const g = new VadGate({ thresholdDb: -40, minGapMs: 400, speechAware: false });
  let t = 0;
  for (; t < 200; t += 20) g.update({ db: -20, now: t });
  assert.equal(g.state().active, true);
  for (; t < 560; t += 20) g.update({ db: -60, now: t });
  assert.equal(g.state().gapOpen, false);
  for (; t < 700; t += 20) g.update({ db: -60, now: t });
  assert.equal(g.state().gapOpen, true);
});

test('single loud click does not count as dialogue', () => {
  const g = new VadGate({ thresholdDb: -40, speechAware: false });
  g.update({ db: -60, now: 0 });
  g.update({ db: -10, now: 20 });
  assert.equal(g.state().active, false);
});

test('speech-aware gate lets steady low-frequency rumble through but blocks speech', () => {
  const g = new VadGate({ thresholdDb: -40, speechAware: true });
  let t = 0;
  for (; t < 600; t += 20) g.update({ db: -20, bandDb: -32, now: t });
  assert.equal(g.state().active, false, 'steady rumble outside the speech band');
  for (let i = 0; i < 30; i++, t += 20) g.update({ db: -20, bandDb: i % 6 < 3 ? -22 : -36, now: t });
  assert.equal(g.state().active, true, 'syllabic modulation counts as dialogue');
  const g2 = new VadGate({ thresholdDb: -40, speechAware: true });
  for (let i = 0; i < 5; i++) g2.update({ db: -20, bandDb: -21, now: i * 20 });
  assert.equal(g2.state().active, true, 'speech-band energy counts as dialogue');
});

test('speaker bleed margin raises the threshold', () => {
  const g = new VadGate({ thresholdDb: -40, speechAware: false });
  for (let i = 0; i < 5; i++) g.update({ db: -36, now: i * 20, extraDb: 6 });
  assert.equal(g.state().active, false);
});

test('calibration puts the threshold above the room floor', () => {
  const c = new Calibrator(1000);
  c.start(0);
  let r = null;
  for (let t = 0; t <= 1000 && !r; t += 20) r = c.add(-62 + (t % 100 === 0 ? 2 : 0), t);
  assert.ok(r);
  assert.ok(r.floorDb >= -62 && r.floorDb <= -60);
  assert.equal(r.thresholdDb, Math.round(r.floorDb + 10));
});

test('queue orders by priority and expires stale lines', () => {
  const q = new NarrationQueue();
  q.push({ text: 'live', source: 'LIVE', priority: PRIORITY.LIVE, expiresAt: 1000 });
  q.push({ text: 'sync', source: 'SYNC', priority: PRIORITY.SYNC, expiresAt: 5000 });
  q.push({ text: 'resume', source: 'LIVE', priority: PRIORITY.RESUME, expiresAt: 5000 });
  assert.deepEqual(q.items.map((i) => i.text), ['resume', 'sync', 'live']);
  const { item, dropped } = q.next(2000);
  assert.equal(item.text, 'resume');
  assert.equal(dropped[0].text, 'live');
});

class FakeSpeaker {
  constructor() { this.spoken = []; this.speaking = false; this.said = ''; }
  speak(item) { this.spoken.push(item.text); this.speaking = true; this.said = item.text; this.progress = 0; }
  interrupt() {
    this.speaking = false;
    const words = this.said.split(' ');
    return words.slice(this.progress).join(' ');
  }
  finish() { this.speaking = false; }
}

test('director waits for a gap, never speaks during dialogue', () => {
  const sp = new FakeSpeaker();
  const d = new Director({ speaker: sp });
  d.enqueue({ text: 'A door slams.', source: 'LIVE', now: 0 });
  d.tick({ gate: { active: true, gapOpen: false }, now: 100 });
  d.tick({ gate: { active: false, gapOpen: false }, now: 300 });
  assert.equal(sp.spoken.length, 0);
  d.tick({ gate: { active: false, gapOpen: true }, now: 700 });
  assert.deepEqual(sp.spoken, ['A door slams.']);
});

test('director drops lines that waited too long', () => {
  const sp = new FakeSpeaker();
  const d = new Director({ speaker: sp });
  const drops = [];
  d.addEventListener('drop', (e) => drops.push(e.detail.item.text));
  d.enqueue({ text: 'Old news.', source: 'LIVE', now: 0 });
  d.tick({ gate: { active: false, gapOpen: true }, now: 9000 });
  assert.equal(sp.spoken.length, 0);
  assert.deepEqual(drops, ['Old news.']);
});

test('pause mode resumes from the interrupted word', () => {
  const sp = new FakeSpeaker();
  const d = new Director({ speaker: sp, interruptMode: 'pause' });
  d.enqueue({ text: 'Maggie grabs the microphone and twists the dial.', source: 'SYNC', now: 0 });
  d.tick({ gate: { gapOpen: true, active: false }, now: 500 });
  sp.progress = 3;
  d.tick({ gate: { gapOpen: false, active: true }, now: 900 });
  assert.equal(sp.speaking, false);
  d.tick({ gate: { gapOpen: false, active: true }, now: 1200 });
  d.tick({ gate: { gapOpen: true, active: false }, now: 1800 });
  assert.equal(sp.spoken.at(-1), 'microphone and twists the dial.');
});

test('cancel mode drops the interrupted line; off mode never interrupts', () => {
  const sp = new FakeSpeaker();
  const d = new Director({ speaker: sp, interruptMode: 'cancel' });
  d.enqueue({ text: 'One two three four.', source: 'LIVE', now: 0 });
  d.tick({ gate: { gapOpen: true, active: false }, now: 500 });
  d.tick({ gate: { gapOpen: false, active: true }, now: 900 });
  d.tick({ gate: { gapOpen: true, active: false }, now: 1500 });
  assert.equal(sp.spoken.length, 1);

  const sp2 = new FakeSpeaker();
  const d2 = new Director({ speaker: sp2, interruptMode: 'off' });
  d2.enqueue({ text: 'Keep talking.', source: 'LIVE', now: 0 });
  d2.tick({ gate: { gapOpen: true, active: false }, now: 500 });
  d2.tick({ gate: { gapOpen: false, active: true }, now: 900 });
  assert.equal(sp2.speaking, true);
});

test('auto mode prefers a locked running script and falls back to live', () => {
  const base = { setting: 'auto', scriptLoaded: true, locked: true, playing: true, ended: false, syncLost: false };
  assert.equal(effectiveMode(base).mode, 'sync');
  assert.equal(effectiveMode({ ...base, syncLost: true }).mode, 'live');
  assert.equal(effectiveMode({ ...base, ended: true }).mode, 'live');
  assert.equal(effectiveMode({ ...base, scriptLoaded: false }).mode, 'live');
  assert.equal(effectiveMode({ ...base, setting: 'live' }).mode, 'live');
  assert.equal(effectiveMode({ ...base, playing: false, setting: 'sync' }).mode, 'sync');
});

test('model output is cleaned, capped and SILENT is respected', () => {
  assert.equal(cleanNarration('SILENT'), null);
  assert.equal(cleanNarration(' "A car speeds away" '), 'A car speeds away.');
  const long = cleanNarration('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen');
  assert.equal(long.split(' ').length, 15);
  assert.ok(isRepeat('A car speeds down the road.', ['The car speeds down a dark road.']));
  assert.ok(!isRepeat('Rain hammers the dock.', ['A car speeds down the road.']));
});

test('demo narrator stays quiet on silence', () => {
  assert.equal(demoNarrate({ p90Db: -80 }, []), null);
  const line = demoNarrate({ p90Db: -20, onsets: 3, dbStd: 12, zcr: 0.1, meanDb: -30 }, [], () => 0);
  assert.equal(line, 'A door slams shut behind her.');
});

import { splitSentences } from '../js/director.js';
test('long text is split into sentence groups', () => {
  const parts = splitSentences('One two three. Four five six! Seven eight nine? Ten.', 6);
  assert.deepEqual(parts, ['One two three. Four five six!', 'Seven eight nine? Ten.']);
  assert.deepEqual(splitSentences('No end punctuation here'), ['No end punctuation here']);
});
