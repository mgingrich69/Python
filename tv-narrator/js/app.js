import { AudioEngine } from './audio.js';
import { VadGate, Calibrator } from './vad.js';
import { Director } from './director.js';
import { Speaker } from './tts.js';
import { parseCueFile, withDialogueAnchors, formatTimestamp } from './cues.js';
import { CuePlayer, PhraseSync } from './sync.js';
import { Transcriber, speechRecognitionSupported } from './speech.js';
import { LiveListener } from './live.js';
import { DEFAULT_MODEL, cleanKey, checkKey, isKeyError } from './gemini.js';
import { effectiveMode } from './mode.js';
import {
  WatchLog,
  GuideCache,
  fetchGuide,
  askAboutClip,
  askQuestion,
  ASK_KINDS,
  NameReminders,
  detectFromAudio,
  reminderText,
  guideContext,
  timeSince,
  episodeLabel,
  CharacterExtras,
  RecentCharacters,
  ShowShelf,
  findCharacter,
} from './companion.js';

const $ = (id) => document.getElementById(id);
const now = () => performance.now();

// ---------------------------------------------------------------- state

const SETTINGS_KEY = 'tvn.settings';
const KEY_KEY = 'tvn.key';

const defaults = {
  threshold: -45,
  gap: 400,
  speechAware: true,
  floorDb: null,
  voiceURI: '',
  rate: 1,
  pitch: 1,
  volume: 1,
  interrupt: 'pause',
  margin: 6,
  model: DEFAULT_MODEL,
  budget: 12,
  window: 5,
  context: 4,
  speak: true,
  reminders: false,
  scene: false,
  show: '',
  season: 1,
  episode: 1,
};

function loadSettings() {
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch {
    return { ...defaults };
  }
}
const settings = loadSettings();
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

const engine = new AudioEngine();
const gate = new VadGate({ thresholdDb: settings.threshold, minGapMs: settings.gap, speechAware: settings.speechAware });
const calibrator = new Calibrator(3000);
const speaker = new Speaker();
const director = new Director({ speaker, interruptMode: settings.interrupt });
const player = new CuePlayer();
const transcriber = new Transcriber();
const phrase = new PhraseSync(player);
const live = new LiveListener(engine);
const watchLog = new WatchLog();
const shelf = new ShowShelf();
shelf.seed(
  watchLog,
  Object.keys(localStorage)
    .filter((k) => k.startsWith('tvn.guide.'))
    .map((k) => {
      try {
        return JSON.parse(localStorage.getItem(k));
      } catch {
        return null;
      }
    })
);
const guideCache = new GuideCache();
const extras = new CharacterExtras();
const recentChars = new RecentCharacters();
const reminders = new NameReminders();

let apiKey = localStorage.getItem(KEY_KEY) || sessionStorage.getItem(KEY_KEY) || '';
let guide = null;
let recapKeyFailed = false;
let syncLost = false;
let currentMode = null;
let lastGate = { active: false, gapOpen: true, quietMs: 0 };
let idleTimer = null;
let wakeLock = null;
let askBusy = false;
const recentAnswers = [];
const history = [];

// ---------------------------------------------------------------- helpers

function announce(text) {
  const el = $('announcer');
  el.textContent = '';
  setTimeout(() => (el.textContent = text), 50);
}

function banner(text, kind = 'error') {
  const el = $('banner');
  if (!text) {
    el.hidden = true;
    return;
  }
  el.textContent = text;
  el.className = 'banner' + (kind === 'info' ? ' info' : '');
  el.hidden = false;
}

const SOURCE_LABEL = {
  ASK: 'ANSWER',
  RECAP: 'RECAP',
  REMIND: 'REMINDER',
  SYNC: 'SYNC',
  LIVE: 'LIVE AI',
  DEMO: 'DEMO',
};
const SOURCE_CLASS = { ASK: 'ask', RECAP: 'recap', REMIND: 'remind', SYNC: 'sync', LIVE: 'live', DEMO: 'demo' };

function setTag(el, source) {
  el.textContent = SOURCE_LABEL[source] || source;
  el.className = 'tag ' + (SOURCE_CLASS[source] || '');
}

function clockTime(d = new Date()) {
  return d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' });
}

// Shows text on screen and, when speaking is on, hands it to the director.
function deliver(text, source, { long = false, meta = {}, ttlMs } = {}) {
  showAnswer(text, source, false);
  if (!settings.speak) {
    addHistory({ text, source, status: 'shown' });
    return;
  }
  const t = now();
  if (long) director.enqueueLong({ text, source, now: t, meta, ttlMs });
  else director.enqueue({ text, source, now: t, meta, ttlMs });
  if (!engine.running) ensureIdleLoop();
}

function showAnswer(text, source, speaking) {
  $('answer').textContent = text;
  $('answer').classList.toggle('speaking', speaking);
  setTag($('answer-source'), source);
  $('answer-time').textContent = clockTime();
}

function addHistory({ text, source, status = 'spoken', extra = '' }) {
  const entry = { at: new Date(), text, source, status, extra };
  history.push(entry);
  const li = document.createElement('li');
  li.className = status === 'spoken' || status === 'shown' ? '' : status === 'note' ? 'note' : 'skipped';
  const when = document.createElement('span');
  when.className = 'when';
  when.textContent = clockTime(entry.at) + (extra ? ` · ${extra}` : '');
  const tag = document.createElement('span');
  setTag(tag, source);
  const body = document.createElement('span');
  body.className = 'text';
  body.textContent = status === 'spoken' || status === 'shown' || status === 'note' ? text : `${text} (${status})`;
  li.append(when, tag, body);
  const list = $('history');
  list.prepend(li);
  while (list.children.length > 300) list.lastChild.remove();
}

function currentEpisode() {
  return { season: Number($('season').value) || 1, episode: Number($('episode').value) || 1 };
}

// ---------------------------------------------------------------- screens

function showTab(name) {
  for (const v of document.querySelectorAll('.view')) v.hidden = v.dataset.view !== name;
  for (const t of document.querySelectorAll('.tab')) {
    if (t.dataset.tab === name) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  }
  window.scrollTo(0, 0);
}
for (const t of document.querySelectorAll('.tab')) t.addEventListener('click', () => showTab(t.dataset.tab));
for (const b of document.querySelectorAll('[data-goto]')) b.addEventListener('click', () => showTab(b.dataset.goto));

function updateNowWatching() {
  const show = (guide && guide.show) || settings.show;
  const ep = guide ? guide.ep : { season: settings.season, episode: settings.episode };
  $('now-show').textContent = show ? `${show} · ${episodeLabel(ep)}` : 'No show picked';
  const needKey = !apiKey;
  const needShow = !settings.show;
  $('hint-key').classList.toggle('done', !needKey);
  $('hint-show').classList.toggle('done', !needShow);
  $('setup-hint').hidden = !needKey && !needShow;
  renderRecent();
}

// ---------------------------------------------------------------- main loop

function tick(t, gateState) {
  lastGate = gateState;
  if (player.script) {
    player.tick(t);
    updateTransport();
  }
  updateMode();
  director.tick({ gate: gateState, now: t });
  engine.masked = speaker.speaking;
  if (currentMode && currentMode.mode === 'live' && settings.scene) live.tick(t);
}

// Without a microphone there is no dialogue to protect, so the gate is open.
function ensureIdleLoop() {
  if (idleTimer || engine.running) return;
  idleTimer = setInterval(() => {
    if (engine.running) {
      clearInterval(idleTimer);
      idleTimer = null;
      return;
    }
    tick(now(), { active: false, gapOpen: true, quietMs: Infinity });
    renderStatus();
  }, 100);
}

engine.addEventListener('frame', (e) => {
  const { db, bandDb, t } = e.detail;
  if (calibrator.running) {
    const res = calibrator.add(db, t);
    if (res) finishCalibration(res);
  }
  const state = gate.update({ db, bandDb, now: t, extraDb: speaker.speaking ? settings.margin : 0 });
  tick(t, state);
});

let lastRender = 0;
function frameLoop() {
  const t = now();
  drawMeter();
  if (t - lastRender > 250) {
    renderStatus();
    lastRender = t;
  }
  requestAnimationFrame(frameLoop);
}

// ---------------------------------------------------------------- mic

let starting = null;
function startListening() {
  if (!starting) starting = doStartListening().finally(() => (starting = null));
  return starting;
}
async function doStartListening() {
  banner(null);
  try {
    await engine.start();
  } catch (err) {
    const msg =
      err.name === 'NotAllowedError'
        ? 'Microphone access was blocked. On iPhone Safari: tap aA in the address bar, Website Settings, Microphone, Allow. Then try again.'
        : err.name === 'NotFoundError'
          ? 'No microphone was found.'
          : `Could not start the microphone: ${err.message}`;
    banner(msg);
    return;
  }
  const s = engine.trackSettings || {};
  if (s.echoCancellation === false) addHistory({ text: 'This browser did not enable echo cancellation. Headphones are recommended.', source: 'DEMO', status: 'note' });
  $('btn-start').textContent = 'Stop listening';
  $('btn-start').classList.replace('primary', 'stop');
  $('btn-calibrate').disabled = false;
  if (idleTimer) {
    clearInterval(idleTimer);
    idleTimer = null;
  }
  updateMode(true);
  applyReminders();
  requestWakeLock();
  announce('Listening');
}

function stopListening() {
  engine.stop();
  live.stop();
  transcriber.release('reminders');
  director.reset();
  $('btn-start').textContent = 'Start listening';
  $('btn-start').classList.replace('stop', 'primary');
  $('btn-calibrate').disabled = true;
  releaseWakeLock();
  ensureIdleLoop();
  announce('Stopped listening');
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
    }
  } catch {}
}
function releaseWakeLock() {
  if (wakeLock) wakeLock.release();
  wakeLock = null;
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && engine.running) requestWakeLock();
});

engine.addEventListener('stop', (e) => {
  if (e.detail.reason) banner(e.detail.reason);
});

$('btn-start').addEventListener('click', () => {
  primeSpeech();
  if (engine.running) stopListening();
  else startListening();
});

// iOS and some Chrome builds only allow speech after a user gesture.
let primed = false;
function primeSpeech() {
  if (primed || !speaker.supported) return;
  primed = true;
  const u = new SpeechSynthesisUtterance(' ');
  u.volume = 0;
  speechSynthesis.speak(u);
}

// ---------------------------------------------------------------- calibration

$('btn-calibrate').addEventListener('click', () => {
  calibrator.start(now());
  announce('Calibrating. Keep the room quiet for three seconds.');
});

function finishCalibration({ floorDb, thresholdDb }) {
  settings.floorDb = floorDb;
  settings.threshold = thresholdDb;
  gate.thresholdDb = thresholdDb;
  live.floorDb = floorDb;
  $('threshold').value = thresholdDb;
  $('threshold-out').textContent = `${thresholdDb} dB`;
  saveSettings();
  announce(`Calibrated. Threshold set to ${thresholdDb} decibels.`);
}

// ---------------------------------------------------------------- director events

director.addEventListener('speak', (e) => {
  const { item, waitedMs } = e.detail;
  showAnswer(item.text, item.source, true);
  addHistory({ text: item.text, source: item.source, extra: waitedMs > 1500 ? `waited ${(waitedMs / 1000).toFixed(1)} s` : '' });
});
director.addEventListener('drop', (e) => addHistory({ text: e.detail.item.text, source: e.detail.item.source, status: 'skipped, too late' }));
director.addEventListener('interrupt', (e) => {
  const { item, requeued } = e.detail;
  addHistory({ text: item.text, source: item.source, status: requeued ? 'paused for dialogue' : 'cut off by dialogue' });
});
speaker.addEventListener('end', () => $('answer').classList.remove('speaking'));

$('btn-stop-talking').addEventListener('click', stopTalking);
function stopTalking() {
  director.reset();
  $('answer').classList.remove('speaking');
}

// ---------------------------------------------------------------- show + recap

// ---------------------------------------------------------------- my shows

function renderShows() {
  const shows = shelf.list();
  const current = (settings.show || '').trim().toLowerCase();
  for (const ul of document.querySelectorAll('.my-shows-list')) {
    ul.innerHTML = '';
    for (const r of shows) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'pick';
      const isCurrent = r.show.toLowerCase() === current;
      b.classList.toggle('current', isCurrent);
      const t = document.createElement('span');
      t.className = 'title';
      t.textContent = r.show;
      const m = document.createElement('span');
      m.className = 'meta';
      const done = watchLog.get(r.show);
      const when = done ? `finished ${episodeLabel(done)} ${timeSince(done.updatedAt)}` : r.lastUsed ? `last opened ${timeSince(r.lastUsed)}` : '';
      m.textContent = `${isCurrent ? 'Watching now' : 'Up next'}: ${episodeLabel(r)}${when ? ' · ' + when : ''}`;
      b.append(t, m);
      b.setAttribute('aria-label', `${r.show}, ${m.textContent}`);
      b.addEventListener('click', () => pickShow(r));
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'btn remove';
      x.textContent = '✕';
      x.setAttribute('aria-label', `Remove ${r.show} from my shows`);
      x.addEventListener('click', () => {
        shelf.remove(r.show);
        renderShows();
      });
      li.append(b, x);
      ul.append(li);
    }
  }
  $('story-shows').hidden = shows.length < 2 && !(shows.length === 1 && shows[0].show.toLowerCase() !== current);
}

function pickShow(r) {
  $('show').value = r.show;
  $('season').value = r.season;
  $('episode').value = r.episode;
  toggleWatchShows(false);
  showLastWatched();
  loadGuide(false);
  announce(`Switched to ${r.show}, ${episodeLabel(r)}.`);
}

function toggleWatchShows(open) {
  const box = $('watch-shows');
  const show = open ?? box.hidden;
  if (show && !shelf.list().length) {
    showTab('story');
    return;
  }
  box.hidden = !show;
  $('btn-switch-show').setAttribute('aria-expanded', String(show));
}
$('btn-switch-show').addEventListener('click', () => toggleWatchShows());

function refreshRecentShows() {
  const dl = $('recent-shows');
  dl.innerHTML = '';
  for (const r of watchLog.recent(8)) {
    const o = document.createElement('option');
    o.value = r.show;
    dl.append(o);
  }
}

function showLastWatched() {
  const name = $('show').value.trim();
  const rec = name && watchLog.get(name);
  $('last-watched').textContent = rec
    ? `Last time you finished ${episodeLabel(rec)} of ${rec.show}, ${timeSince(rec.updatedAt)}.`
    : '';
}

$('show').addEventListener('change', () => {
  const rec = watchLog.get($('show').value);
  if (rec) {
    $('season').value = rec.season;
    $('episode').value = rec.episode + 1;
  }
  showLastWatched();
});
$('show').addEventListener('input', showLastWatched);

$('show-form').addEventListener('submit', (e) => {
  e.preventDefault();
  loadGuide(false);
});
$('btn-refresh-guide').addEventListener('click', () => loadGuide(true));

async function loadGuide(force) {
  const show = $('show').value.trim();
  if (!show) return;
  const ep = currentEpisode();
  settings.show = show;
  settings.season = ep.season;
  settings.episode = ep.episode;
  saveSettings();
  shelf.set(show, ep.season, ep.episode);
  if (guide && (guide.show.trim().toLowerCase() !== show.toLowerCase() || episodeLabel(guide.ep) !== episodeLabel(ep))) {
    // Switching show or episode: drop the old guide so nothing from it leaks
    // into answers while the new one loads.
    guide = null;
    renderGuide(null);
    applyReminders();
    live.extraContext = '';
  }
  renderShows();
  updateNowWatching();
  $('recap-meta').textContent = 'Loading…';
  $('btn-read-recap').disabled = true;

  let g = force ? null : guideCache.get(show, ep);
  if (!g && !apiKey) g = await demoGuide(show, ep);
  if (!g && !apiKey) {
    renderGuide(null);
    $('recap-meta').textContent = 'Add a Gemini key in Settings to fetch recaps. Try "Harbor Lights" for an offline demo.';
    return;
  }
  if (!g) {
    recapKeyFailed = false;
    try {
      g = await fetchGuide({ apiKey, model: settings.model, show, ep, onStatus: (m) => ($('recap-meta').textContent = m) });
      guideCache.set(show, ep, g);
      noteCall('recap');
    } catch (err) {
      if (isKeyError(err)) {
        recapKeyFailed = true;
        $('recap-meta').textContent = `Google rejected the saved key (${keyTail(apiKey)}). Open Settings, paste a fresh key from aistudio.google.com/apikey, and the recap will load.`;
        return;
      }
      if ([500, 502, 503, 504].includes(err.status)) {
        $('recap-meta').textContent = 'Google\'s Gemini servers are overloaded right now. I tried again and tried lighter models too. This usually clears in a few minutes: tap Get recap to try again.';
        return;
      }
      $('recap-meta').textContent =
        err.status === 429
          ? 'Google says this key is out of quota. Free keys have small per-minute and per-day limits: wait a minute and try again, or turn on billing for the key in AI Studio.'
          : `Could not get a recap: ${err.message}`;
      return;
    }
  }
  guide = g;
  if (!g.demo) extras.mergeInto(g);
  renderGuide(g);
  updateNowWatching();
  applyReminders();
  live.extraContext = guideContext(g);
  announce(`Recap ready for ${show}, ${episodeLabel(ep)}.`);
}

async function demoGuide(show, ep) {
  if (show.trim().toLowerCase() !== 'harbor lights') return null;
  try {
    const res = await fetch('samples/harbor-lights.guide.json');
    const data = await res.json();
    return { ...data, ep, sources: [], demo: true, createdAt: Date.now() };
  } catch {
    return null;
  }
}

function renderGuide(g) {
  const recapEl = $('recap');
  recapEl.innerHTML = '';
  $('characters').innerHTML = '';
  $('sources').innerHTML = '';
  $('sources-box').hidden = true;
  $('search-widget').hidden = true;
  if (!g) return;
  for (const para of g.recap.split(/\n{2,}/)) {
    const p = document.createElement('p');
    p.textContent = para.trim();
    recapEl.append(p);
  }
  const before = Number(g.ep.episode) === 1 ? (Number(g.ep.season) === 1 ? 'the premise' : `season ${g.ep.season - 1}`) : `${episodeLabel({ season: g.ep.season, episode: g.ep.episode - 1 })}`;
  const basis = g.demo ? ' Offline demo.' : g.searched === false ? " Written from Gemini's own knowledge without web search (your key's free tier doesn't include it), so recent seasons may be thin or off." : '';
  const lighter = g.fellBack ? ` Made with the lighter ${g.model} model because the main one was busy; tap Refresh recap later for a fuller one.` : '';
  const partial = /^\s*(?:I only know|my knowledge)/i.test(g.recap || '');
  const reach = partial
    ? `${g.show}: Gemini doesn't know everything up to ${episodeLabel(g.ep)}, so this covers what it does know.`
    : `${g.show}: everything through ${before}, ready for ${episodeLabel(g.ep)}.`;
  $('recap-meta').textContent = `${reach}${basis}${lighter}`;
  for (const c of g.characters) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    const n = document.createElement('span');
    n.className = 'name';
    n.textContent = c.name;
    const w = document.createElement('span');
    w.className = 'who';
    w.textContent = c.who;
    if (c.added) {
      const tag = document.createElement('span');
      tag.className = 'added-tag';
      tag.textContent = 'added';
      n.append(' ', tag);
    }
    b.append(n, w);
    if (c.last) {
      const l = document.createElement('span');
      l.className = 'last';
      l.textContent = `Last seen: ${c.last}`;
      b.append(l);
    }
    b.setAttribute('aria-label', `${c.name}. ${c.who}. ${c.last ? 'Last seen: ' + c.last : ''}`);
    b.addEventListener('click', () => deliver(`${c.name}: ${c.who}.${c.last ? ' Last seen: ' + c.last + '.' : ''}`, 'REMIND'));
    li.append(b);
    $('characters').append(li);
  }
  if (g.sources && g.sources.length) {
    for (const s of g.sources) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = s.uri;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = s.title || s.uri;
      li.append(a);
      $('sources').append(li);
    }
    $('sources-box').hidden = false;
  }
  if (g.searchWidget) {
    $('search-widget').srcdoc = g.searchWidget;
    $('search-widget').hidden = false;
    $('sources-box').hidden = false;
  }
  $('btn-read-recap').disabled = !g.recap;
  $('btn-refresh-guide').disabled = !!g.demo || !apiKey;
}

$('btn-read-recap').addEventListener('click', readRecap);
function readRecap() {
  if (!guide || !guide.recap) return;
  primeSpeech();
  deliver(`Previously on ${guide.show}. ${guide.recap}`, 'RECAP', { long: true });
}

$('btn-next-ep').addEventListener('click', () => {
  const show = $('show').value.trim();
  if (!show) return;
  const ep = currentEpisode();
  watchLog.set(show, ep.season, ep.episode);
  $('episode').value = ep.episode + 1;
  settings.episode = ep.episode + 1;
  saveSettings();
  shelf.set(show, ep.season, ep.episode + 1);
  renderShows();
  guide = guideCache.get(show, { season: ep.season, episode: ep.episode + 1 }) || null;
  if (guide) {
    extras.mergeInto(guide);
    renderGuide(guide);
  }
  else {
    renderGuide(null);
    $('recap-meta').textContent = 'Press Get recap before the next episode.';
  }
  applyReminders();
  updateNowWatching();
  refreshRecentShows();
  showLastWatched();
  announce(`Marked ${episodeLabel(ep)} as watched. Next up is episode ${ep.episode + 1}.`);
  addHistory({ text: `Finished ${show} ${episodeLabel(ep)}.`, source: 'RECAP', status: 'note' });
});

// ---------------------------------------------------------------- detect from audio

$('btn-detect').addEventListener('click', detectShow);

async function detectShow() {
  const out = $('detect-result');
  out.hidden = false;
  if (!apiKey) {
    out.textContent = 'Add your Gemini key in Settings first.';
    return;
  }
  if (!engine.running) {
    out.textContent = 'Press Start listening and let the show play for about 30 seconds, then try again.';
    return;
  }
  const seconds = Math.min(30, engine.bufferedSeconds());
  if (seconds < 10) {
    out.textContent = `Listening… try again in ${Math.ceil(10 - seconds)} seconds, while people are talking.`;
    return;
  }
  const btn = $('btn-detect');
  btn.disabled = true;
  out.textContent = 'Listening to the last 30 seconds…';
  const typed = $('show').value.trim();
  const rec = typed ? watchLog.get(typed) : watchLog.recent(1)[0];
  const hint = rec ? { show: rec.show, season: rec.season, episode: rec.episode } : typed ? { show: typed } : null;
  try {
    const d = await detectFromAudio({ apiKey, model: settings.model, samples: engine.getLatest(seconds), hint, onStatus: (m) => ($('detect-result').textContent = m) });
    noteCall('detect');
    if (!d.show) {
      out.textContent = "I couldn't tell what's playing. Try again during a stretch of dialogue, or type it in.";
      return;
    }
    $('show').value = d.show;
    if (d.season) $('season').value = d.season;
    if (d.episode) $('episode').value = d.episode;
    showLastWatched();
    const ep = d.season && d.episode ? ` ${episodeLabel(d)}` : d.season ? ` season ${d.season}` : '';
    const title = d.title ? ` “${d.title}”` : '';
    const missing = d.episode ? '' : ' Fill in the episode number,';
    out.textContent = `Looks like ${d.show}${ep}${title} (${d.confidence} confidence${d.reason ? `: ${d.reason.replace(/[.!]+$/, '')}` : ''}).${missing} Check it, then press Get recap.`;
    announce(out.textContent);
  } catch (err) {
    out.textContent = isKeyError(err) ? 'Google rejected the saved key. Paste a fresh key in Settings.' : [500, 502, 503, 504].includes(err.status) ? 'Google\'s Gemini servers are busy right now. Try again in a few minutes.' : `Detection failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}

// ---------------------------------------------------------------- ask buttons

$('btn-who').addEventListener('click', () => ask('who'));
$('btn-what').addEventListener('click', () => ask('what'));

let lastHeard = '';
let lastHeardAt = 0;

// Final speech-to-text lines from the last few minutes, sent with questions
// to help with names.
const heardLog = [];
function recentHeardText(ms = 150000) {
  const cutoff = now() - ms;
  while (heardLog.length && heardLog[0].t < cutoff) heardLog.shift();
  return heardLog.map((h) => h.text).join(' ').slice(-1500);
}

let askWait = null;
async function ask(kind) {
  primeSpeech();
  const k = ASK_KINDS[kind];
  if (askWait) {
    // A second tap while waiting means "ask now with what you have".
    const w = askWait;
    askWait = null;
    clearInterval(w.timer);
    $(w.kind === 'who' ? 'btn-who' : 'btn-what').classList.remove('busy');
    if (w.kind === kind) return runAsk(kind);
  }
  if (askBusy) return;
  if (!engine.running) {
    // Asking turns listening on; the wait below then gathers enough audio.
    await startListening();
    if (!engine.running) return;
  }
  if (!apiKey) {
    deliver(demoAnswer(kind), 'DEMO');
    return;
  }
  if (engine.bufferedSeconds() < k.minSeconds) {
    const btn = $(kind === 'who' ? 'btn-who' : 'btn-what');
    btn.classList.add('busy');
    const update = () => {
      const left = Math.ceil(k.minSeconds - engine.bufferedSeconds());
      if (left <= 0 || !engine.running) {
        clearInterval(askWait.timer);
        askWait = null;
        btn.classList.remove('busy');
        if (engine.running) runAsk(kind);
        return;
      }
      showAnswer(`Listening for ${left} more seconds so I have enough to go on. Tap again to ask now.`, 'ASK', false);
    };
    askWait = { kind, timer: setInterval(update, 1000) };
    update();
    return;
  }
  return runAsk(kind);
}

async function runAsk(kind) {
  const k = ASK_KINDS[kind];
  $(kind === 'who' ? 'btn-who' : 'btn-what').classList.remove('busy');
  if (askBusy) return;
  const seconds = Math.min(k.seconds, engine.bufferedSeconds());
  if (seconds < 3) {
    deliver('Give me a few seconds of the show first.', 'ASK');
    return;
  }
  askBusy = true;
  const btn = $(kind === 'who' ? 'btn-who' : 'btn-what');
  btn.classList.add('busy');
  btn.setAttribute('aria-busy', 'true');
  showAnswer(`Thinking about the last ${Math.round(seconds)} seconds…`, 'ASK', false);
  const started = now();
  try {
    const samples = engine.getLatest(seconds);
    const { answer: text, character } = await askAboutClip({
      apiKey,
      model: settings.model,
      kind,
      samples,
      show: guide?.show || $('show').value.trim(),
      ep: guide?.ep || currentEpisode(),
      guide,
      recent: recentAnswers.slice(-3),
      heard: recentHeardText(),
      onStatus: (m) => showAnswer(m, 'ASK', false),
    });
    noteCall(`${((now() - started) / 1000).toFixed(1)} s`);
    if (!text) throw new Error('No answer came back.');
    recentAnswers.push(text);
    deliver(text, 'ASK');
    if (kind === 'who' && character) addSpottedCharacter(character);
  } catch (err) {
    deliver(isKeyError(err) ? 'Google rejected the saved key. Paste a fresh key in Settings.' : [500, 502, 503, 504].includes(err.status) ? 'Google\'s Gemini servers are busy right now. Try again in a few minutes.' : `Sorry, that didn't work. ${err.message}`, 'ASK');
  } finally {
    askBusy = false;
    btn.classList.remove('busy');
    btn.removeAttribute('aria-busy');
  }
}

// ---------------------------------------------------------------- free questions

let questionBusy = false;
$('question-form').addEventListener('submit', (e) => {
  e.preventDefault();
  submitQuestion();
});

async function submitQuestion() {
  primeSpeech();
  const question = $('question').value.trim();
  if (!question || questionBusy) return;
  if (!apiKey) {
    deliver('Add a Gemini key in Settings to ask your own questions.', 'DEMO');
    return;
  }
  questionBusy = true;
  $('btn-ask').disabled = true;
  if (!engine.running) startListening();
  $('question').blur();
  showAnswer(`“${question}” Thinking…`, 'ASK', false);
  const started = now();
  try {
    const secs = engine.running ? Math.min(60, engine.bufferedSeconds()) : 0;
    const { answer, character } = await askQuestion({
      apiKey,
      model: settings.model,
      question,
      samples: secs >= 5 ? engine.getLatest(secs) : null,
      show: guide?.show || $('show').value.trim(),
      ep: guide?.ep || currentEpisode(),
      guide,
      heard: recentHeardText(),
      recent: recentAnswers.slice(-3),
      onStatus: (m) => showAnswer(m, 'ASK', false),
    });
    noteCall(`question ${((now() - started) / 1000).toFixed(1)} s`);
    if (!answer) throw new Error('No answer came back.');
    recentAnswers.push(answer);
    $('question').value = '';
    deliver(answer, 'ASK', { ttlMs: 90000 });
    if (character) addSpottedCharacter(character, 'Asked about while watching');
  } catch (err) {
    deliver(isKeyError(err) ? 'Google rejected the saved key. Paste a fresh key in Settings.' : [500, 502, 503, 504].includes(err.status) ? 'Google\'s Gemini servers are busy right now. Try again in a few minutes.' : `Sorry, that didn't work. ${err.message}`, 'ASK');
  } finally {
    questionBusy = false;
    $('btn-ask').disabled = false;
  }
}

// Voice questions: the next thing heard after tapping the mic becomes the
// question. Uses the shared recognizer, so it works alongside name reminders.
let voiceAsk = null;
if (speechRecognitionSupported()) $('btn-ask-voice').hidden = false;
$('btn-ask-voice').addEventListener('click', () => {
  if (voiceAsk) return endVoiceAsk();
  if (!transcriber.acquire('question')) return;
  $('btn-ask-voice').classList.add('listening');
  $('question').value = '';
  $('question').placeholder = 'Listening… say your question';
  const onText = (e) => {
    $('question').value = e.detail.text;
    if (e.detail.isFinal) {
      endVoiceAsk();
      submitQuestion();
    }
  };
  transcriber.addEventListener('transcript', onText);
  voiceAsk = { onText, timer: setTimeout(endVoiceAsk, 10000) };
});
function endVoiceAsk() {
  if (!voiceAsk) return;
  transcriber.removeEventListener('transcript', voiceAsk.onText);
  clearTimeout(voiceAsk.timer);
  voiceAsk = null;
  transcriber.release('question');
  $('btn-ask-voice').classList.remove('listening');
  $('question').placeholder = 'Ask about the show…';
}

// A character "Who's that?" identified who isn't in the list yet is added to
// this episode's guide and remembered for later episodes of the show.
function currentShow() {
  return guide?.show || settings.show || '';
}

// Shows the latest identified characters under the answer box. A character
// already in the guide uses the guide's bio.
function noteRecentCharacter(character) {
  const known = guide && findCharacter(guide.characters, character.name);
  recentChars.note(currentShow(), known ? { name: known.name, who: known.who } : character);
  renderRecent();
}

function renderRecent() {
  const list = recentChars.list(currentShow()).slice(0, 5);
  const ul = $('recent-chars');
  ul.innerHTML = '';
  for (const c of list) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    const n = document.createElement('span');
    n.className = 'name';
    n.textContent = c.name;
    const t = document.createElement('span');
    t.className = 'when muted small';
    t.textContent = new Date(c.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const w = document.createElement('span');
    w.className = 'who';
    w.textContent = c.who;
    b.append(n, t, w);
    b.setAttribute('aria-label', `${c.name}. ${c.who}`);
    b.addEventListener('click', () => deliver(`${c.name}: ${c.who}.`, 'REMIND'));
    li.append(b);
    ul.append(li);
  }
  $('recent-box').hidden = !list.length;
}

function addSpottedCharacter(character, how = 'Spotted while watching') {
  noteRecentCharacter(character);
  if (!guide || guide.demo || findCharacter(guide.characters, character.name)) return;
  const c = { ...character, last: `${how} ${episodeLabel(guide.ep)}`, added: true, ep: guide.ep };
  guide.characters.push(c);
  guideCache.set(guide.show, guide.ep, guide);
  extras.add(guide.show, c);
  renderGuide(guide);
  applyReminders();
  live.extraContext = guideContext(guide);
  announce(`Added ${c.name} to the character list.`);
}

function demoAnswer(kind) {
  if (guide && guide.characters.length) {
    const recent = now() - lastHeardAt < 30000 ? lastHeard : '';
    const hit = recent && guide.characters.find((c) => c.name.split(' ').some((p) => p.length > 2 && recent.toLowerCase().includes(p.toLowerCase())));
    if (kind === 'who' && hit) return `Demo: I heard ${hit.name.split(' ')[0]}. ${reminderText(hit)}`;
    if (kind === 'who') return `Demo: the main characters are ${guide.characters.slice(0, 3).map((c) => c.name).join(', ')}. Add a Gemini key to identify who is on screen.`;
  }
  return kind === 'who'
    ? 'Demo mode: add a Gemini key in Settings and I will work out who is speaking from the audio.'
    : 'Demo mode: add a Gemini key in Settings and I will summarize the last minute.';
}

// ---------------------------------------------------------------- reminders + transcripts

transcriber.addEventListener('transcript', (e) => {
  const { text, isFinal } = e.detail;
  if (isFinal && text.trim()) heardLog.push({ t: now(), text: text.trim() });
  lastHeard = text;
  lastHeardAt = now();
  $('phrase-heard').textContent = text;
  phrase.onTranscript(text, isFinal);
  if (isFinal && settings.reminders && guide) {
    const r = reminders.check(text, now());
    if (r) {
      deliver(r.text, 'REMIND');
      noteRecentCharacter(r.character);
    }
  }
});
transcriber.addEventListener('status', (e) => {
  if (e.detail.error && e.detail.error !== 'no-speech' && e.detail.error !== 'aborted') {
    $('phrase-status').textContent = `recognition error: ${e.detail.error}`;
    if (e.detail.error === 'not-allowed') {
      settings.reminders = false;
      $('opt-reminders').checked = false;
      $('phrase-toggle').checked = false;
      phrase.enabled = false;
      banner('Speech recognition was blocked, so name reminders and phrase sync are off.');
    }
  }
});

function applyReminders() {
  reminders.setCharacters(guide ? guide.characters : []);
  const want = settings.reminders && engine.running;
  if (want) {
    if (!transcriber.acquire('reminders')) {
      banner('This browser has no speech recognition, so name reminders are unavailable. Try Chrome, Edge or Safari.', 'info');
      settings.reminders = false;
      $('opt-reminders').checked = false;
    }
  } else {
    transcriber.release('reminders');
  }
}

// ---------------------------------------------------------------- scene narration + mode

live.busy = () => director.queue.hasSource('LIVE') || director.queue.hasSource('DEMO') || speaker.speaking;
live.addEventListener('narration', (e) => {
  const source = e.detail.demo ? 'DEMO' : 'LIVE';
  if (!e.detail.demo) noteCall(`${(e.detail.latencyMs / 1000).toFixed(1)} s`);
  director.enqueue({ text: e.detail.text, source, now: now(), meta: { demo: e.detail.demo } });
});
live.addEventListener('silent', (e) => {
  if (!live.demo) noteCall(`${(e.detail.latencyMs / 1000).toFixed(1)} s, nothing new`);
});
live.addEventListener('error', (e) => {
  noteCall('error');
  banner(`Scene narration: ${e.detail.message}`);
  if (!live.running) {
    settings.scene = false;
    $('opt-scene').checked = false;
    saveSettings();
  }
});

function updateMode(force = false) {
  const m = effectiveMode({
    setting: 'auto',
    scriptLoaded: !!player.script,
    locked: player.locked,
    playing: player.playing,
    ended: player.ended,
    syncLost,
  });
  const key = m.mode + '|' + m.reason + '|' + settings.scene + '|' + engine.running;
  if (!force && currentMode && currentMode.key === key) return;
  const prev = currentMode;
  currentMode = { ...m, key };
  if (m.mode === 'live' && settings.scene && engine.running) live.start();
  else live.stop();
  if (prev && prev.mode !== m.mode && player.script) {
    addHistory({ text: m.mode === 'sync' ? 'Following the script.' : `Script paused: ${m.reason.toLowerCase()}.`, source: m.mode === 'sync' ? 'SYNC' : 'LIVE', status: 'note' });
    announce(m.mode === 'sync' ? 'Synced to script' : m.reason);
  }
}

// ---------------------------------------------------------------- script player

player.addEventListener('cue', (e) => {
  if (currentMode && currentMode.mode === 'sync') {
    director.enqueue({ text: e.detail.cue.text, source: 'SYNC', now: now(), meta: { pos: e.detail.cue.start } });
  }
});
player.addEventListener('seek', () => {
  director.queue.clear('SYNC');
  updateTransport(true);
});
player.addEventListener('state', () => updateTransport(true));
player.addEventListener('ended', () => addHistory({ text: 'End of script.', source: 'SYNC', status: 'note' }));

phrase.addEventListener('jump', (e) => {
  syncLost = false;
  const { cue, delta } = e.detail;
  $('phrase-status').textContent = `locked to “${cue.text}” (${delta >= 0 ? '+' : ''}${delta.toFixed(1)} s)`;
  addHistory({ text: `Jumped to ${formatTimestamp(player.position())} on “${cue.text}”`, source: 'SYNC', status: 'note' });
});
phrase.addEventListener('confirm', (e) => {
  syncLost = false;
  $('phrase-status').textContent = `in sync (“${e.detail.cue.text}”)`;
});
phrase.addEventListener('miss', (e) => {
  if (e.detail.misses >= 3 && player.locked && !syncLost) {
    syncLost = true;
    $('phrase-status').textContent = 'lost: dialogue does not match the script';
  }
});

function loadScript(text, label) {
  try {
    const script = parseCueFile(text);
    if (!script.cues.length) throw new Error('No cues found.');
    player.load(script);
    syncLost = false;
    $('script-info').textContent = `${script.title || label}: ${script.counts.description} descriptions, ${script.counts.dialogue} dialogue lines, ${formatTimestamp(script.duration)}.`;
    ['btn-play', 'btn-back', 'btn-fwd', 'scrub'].forEach((id) => ($(id).disabled = false));
    $('phrase-toggle').disabled = !speechRecognitionSupported();
    $('scrub').max = script.duration.toFixed(1);
    updateTransport(true);
  } catch (err) {
    $('script-info').textContent = `Could not read that file: ${err.message}`;
  }
}

$('sample-select').addEventListener('change', async (e) => {
  if (!e.target.value) return;
  const res = await fetch(e.target.value);
  loadScript(await res.text(), e.target.selectedOptions[0].textContent);
});
$('file-input').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (f) loadScript(await f.text(), f.name);
  e.target.value = '';
});
$('subs-input').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f || !player.script) {
    $('script-info').textContent = 'Load a script first, then add its subtitles.';
    return;
  }
  const merged = withDialogueAnchors(player.script, await f.text());
  const pos = player.position();
  const wasPlaying = player.playing;
  player.load(merged);
  player.seek(pos, { silent: true });
  if (wasPlaying) player.play();
  $('script-info').textContent = `${merged.title || 'Script'}: ${merged.counts.description} descriptions, ${merged.counts.dialogue} dialogue lines (subtitles added).`;
});
$('btn-paste').addEventListener('click', () => loadScript($('paste-area').value, 'Pasted script'));
$('btn-play').addEventListener('click', togglePlay);
function togglePlay() {
  if (!player.script) return;
  primeSpeech();
  if (player.playing) player.pause();
  else {
    if (player.ended) player.seek(0);
    syncLost = false;
    player.play();
  }
  if (!engine.running) ensureIdleLoop();
}
$('btn-back').addEventListener('click', () => player.nudge(-0.5));
$('btn-fwd').addEventListener('click', () => player.nudge(0.5));
let scrubbing = false;
$('scrub').addEventListener('input', (e) => {
  scrubbing = true;
  $('timecode').textContent = `${formatTimestamp(Number(e.target.value), true)} / ${formatTimestamp(player.duration)}`;
});
$('scrub').addEventListener('change', (e) => {
  scrubbing = false;
  player.seek(Number(e.target.value), { lock: true });
});
$('phrase-toggle').addEventListener('change', (e) => {
  phrase.enabled = e.target.checked;
  if (e.target.checked) {
    if (!transcriber.acquire('phrase')) {
      e.target.checked = false;
      phrase.enabled = false;
      return;
    }
    $('phrase-status').textContent = 'listening for known lines';
  } else {
    transcriber.release('phrase');
    $('phrase-status').textContent = 'off';
  }
});

let lastTransport = 0;
function updateTransport(force = false) {
  const t = now();
  if (!force && t - lastTransport < 100) return;
  lastTransport = t;
  const pos = player.position();
  $('btn-play').textContent = player.playing ? 'Pause' : 'Play';
  if (!scrubbing) {
    $('scrub').value = pos.toFixed(1);
    $('timecode').textContent = `${formatTimestamp(pos, true)} / ${formatTimestamp(player.duration)}`;
  }
}

// ---------------------------------------------------------------- status + meter

let pendingStatus = { text: '', cls: '', since: 0 };
const setText = (id, v) => {
  const el = $(id);
  if (el.textContent !== v) el.textContent = v;
};

function renderStatus() {
  const badge = $('badge-status');
  let text;
  let cls;
  if (calibrator.running) {
    text = `Calibrating ${Math.round(calibrator.progress(now()) * 100)}%`;
    cls = 'calibrating';
  } else if (speaker.speaking) {
    text = 'Narrating';
    cls = 'narrating';
  } else if (!engine.running) {
    text = 'Mic off';
    cls = 'off';
  } else if (lastGate.active) {
    text = director.queue.length ? 'Dialogue — waiting' : 'Dialogue detected';
    cls = 'waiting';
  } else {
    text = 'Listening';
    cls = 'listening';
  }
  // Hold each state briefly so the badge does not flicker between syllables.
  const t = now();
  if (text !== pendingStatus.text) pendingStatus = { text, cls, since: t };
  const holdMs = cls === 'narrating' || cls === 'off' || cls === 'calibrating' ? 0 : 600;
  if (badge.textContent !== text && t - pendingStatus.since >= holdMs) {
    badge.textContent = text;
    badge.className = 'badge ' + cls;
  }
  const lvl = engine.running ? Math.max(0, Math.min(100, ((engine.levelDb + 80) / 70) * 100)) : 0;
  const bar = $('level-bar');
  bar.style.width = `${lvl.toFixed(0)}%`;
  bar.classList.toggle('active', !!lastGate.active && engine.running);
  const typing = document.activeElement && document.activeElement.matches('input[type=text], input[type=number], input[type=password], textarea');
  if (typing) return;

  const modeBadge = $('badge-mode');
  let mt = 'Companion';
  let mc = 'mode';
  if (currentMode && currentMode.mode === 'sync') {
    mt = 'Synced';
    mc = 'mode synced';
  } else if (player.script && syncLost) {
    mt = 'Sync lost';
    mc = 'mode lost';
  } else if (settings.scene && engine.running) {
    mt = apiKey ? 'Live AI' : 'Live AI · Demo';
  }
  if (!apiKey) mt += mt === 'Companion' ? ' · Demo' : '';
  if (modeBadge.textContent !== mt) modeBadge.textContent = mt;
  if (modeBadge.className !== 'badge ' + mc) modeBadge.className = 'badge ' + mc;

  setText('level-db', engine.running ? engine.levelDb.toFixed(0) : '—');
  setText('floor-db', settings.floorDb != null ? settings.floorDb.toFixed(0) : '—');
  setText('quiet-ms', engine.running ? (lastGate.active ? 'no' : `${(Math.min(lastGate.quietMs, 9999) / 1000).toFixed(1)} s`) : '—');
  setText('speechlike', engine.running ? (gate.speechLike ? 'yes' : 'no') : '—');
  const q = director.queue.items;
  setText('queue-view', q.length ? `${q.length}: “${q[0].text}”` : 'nothing');
  setText('engine-label', apiKey ? `Gemini (${settings.model})` : 'Demo (offline)');
}

const wave = new Float32Array(2048);
let meterVisible = true;
if ('IntersectionObserver' in window) {
  new IntersectionObserver((entries) => (meterVisible = entries[0].isIntersecting)).observe($('meter'));
}
const meterHistory = [];
function drawMeter() {
  const canvas = $('meter');
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth;
  const h = canvas.clientHeight;
  if (!meterVisible || !w) return;
  if (Math.abs(canvas.width - Math.round(w * dpr)) > 2) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#07090d';
  ctx.fillRect(0, 0, w, h);
  const barW = 26;
  const plotW = w - barW - 12;
  const dbToY = (db) => h - ((Math.max(-90, Math.min(0, db)) + 90) / 90) * h;

  if (engine.running) {
    meterHistory.push({ db: engine.levelDb, active: lastGate.active });
    if (meterHistory.length > plotW) meterHistory.shift();
  }
  for (let i = 0; i < meterHistory.length; i++) {
    const m = meterHistory[i];
    const y = dbToY(m.db);
    ctx.fillStyle = m.active ? 'rgba(255,176,32,0.55)' : 'rgba(61,220,132,0.35)';
    ctx.fillRect(plotW - meterHistory.length + i, y, 1, h - y);
  }
  engine.getWaveform(wave);
  ctx.strokeStyle = 'rgba(244,246,251,0.8)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  for (let i = 0; i < wave.length; i += 4) {
    const x = (i / wave.length) * plotW;
    const y = h / 2 - wave[i] * h * 0.45;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();

  const ty = dbToY(gate.thresholdDb);
  ctx.strokeStyle = '#ffd23f';
  ctx.setLineDash([6, 4]);
  ctx.beginPath();
  ctx.moveTo(0, ty);
  ctx.lineTo(w, ty);
  ctx.stroke();
  ctx.setLineDash([]);
  if (settings.floorDb != null) {
    const fy = dbToY(settings.floorDb);
    ctx.strokeStyle = 'rgba(169,178,198,0.7)';
    ctx.beginPath();
    ctx.moveTo(0, fy);
    ctx.lineTo(w, fy);
    ctx.stroke();
  }
  const ly = dbToY(engine.running ? engine.levelDb : -90);
  ctx.fillStyle = '#1b2130';
  ctx.fillRect(w - barW, 0, barW, h);
  ctx.fillStyle = lastGate.active ? '#ffb020' : '#3ddc84';
  ctx.fillRect(w - barW, ly, barW, h - ly);
  ctx.fillStyle = '#a9b2c6';
  ctx.font = '12px system-ui, sans-serif';
  ctx.fillText('threshold', 6, Math.max(12, ty - 4));
}

// ---------------------------------------------------------------- settings wiring

function bindRange(id, outId, fmt, apply) {
  const el = $(id);
  el.value = settings[id];
  const set = () => {
    const v = Number(el.value);
    settings[id] = v;
    $(outId).textContent = fmt(v);
    apply(v);
    saveSettings();
  };
  el.addEventListener('input', set);
  $(outId).textContent = fmt(settings[id]);
  apply(settings[id]);
}

bindRange('threshold', 'threshold-out', (v) => `${v} dB`, (v) => (gate.thresholdDb = v));
bindRange('gap', 'gap-out', (v) => `${v} ms`, (v) => (gate.minGapMs = v));
bindRange('rate', 'rate-out', (v) => `${v.toFixed(2)}×`, (v) => (speaker.rate = v));
bindRange('pitch', 'pitch-out', (v) => v.toFixed(2), (v) => (speaker.pitch = v));
bindRange('volume', 'volume-out', (v) => `${Math.round(v * 100)}%`, (v) => (speaker.volume = v));
bindRange('margin', 'margin-out', (v) => `${v} dB`, () => {});
bindRange('budget', 'budget-out', (v) => `${v}`, (v) => (live.maxPerMinute = v));
bindRange('window', 'window-out', (v) => `${v} s`, (v) => (live.windowSec = v));
bindRange('context', 'context-out', (v) => `${v}`, (v) => (live.contextSize = v));
if (settings.floorDb != null) live.floorDb = settings.floorDb;

function bindToggle(id, key, apply) {
  const el = $(id);
  el.checked = !!settings[key];
  el.addEventListener('change', () => {
    settings[key] = el.checked;
    saveSettings();
    apply(el.checked);
  });
}
bindToggle('opt-speech-aware', 'speechAware', (v) => (gate.speechAware = v));
gate.speechAware = settings.speechAware;
bindToggle('opt-speak', 'speak', () => {});
bindToggle('opt-reminders', 'reminders', () => applyReminders());
bindToggle('opt-scene', 'scene', () => updateMode(true));

for (const r of document.querySelectorAll('input[name="interrupt"]')) {
  r.checked = r.value === settings.interrupt;
  r.addEventListener('change', () => {
    settings.interrupt = r.value;
    director.interruptMode = r.value;
    saveSettings();
  });
}

$('model').value = settings.model;
$('model').addEventListener('change', () => {
  settings.model = $('model').value.trim() || DEFAULT_MODEL;
  $('model').value = settings.model;
  live.model = settings.model;
  saveSettings();
});
live.model = settings.model;

apiKey = cleanKey(apiKey);
live.apiKey = apiKey;
const keyTail = (k) => (k.length > 8 ? `…${k.slice(-4)}` : '');

function showKeyState(text, tone) {
  const el = $('key-status');
  el.textContent = text;
  el.dataset.tone = tone || '';
}
function refreshKeyField() {
  $('api-key').value = '';
  $('api-key').placeholder = apiKey ? `Saved ${keyTail(apiKey)} · paste to replace` : 'Paste your Gemini key';
  if (!apiKey) showKeyState('No key saved. The app runs in demo mode.', '');
}
refreshKeyField();
if (apiKey) showKeyState(`Saved key ${keyTail(apiKey)}.`, '');

let keyCheck = null;
async function verifyKey() {
  if (!apiKey) return;
  keyCheck?.abort();
  keyCheck = new AbortController();
  const k = apiKey;
  showKeyState(`Checking key ${keyTail(k)} with Google…`, '');
  try {
    const r = await checkKey(k, keyCheck.signal);
    if (k !== apiKey) return;
    if (r.ok) showKeyState(`Key ${keyTail(k)} works.`, 'ok');
    else if (r.status === 429) showKeyState(`Key ${keyTail(k)} is accepted but out of quota right now.`, 'warn');
    else showKeyState(`Google rejected key ${keyTail(k)}: ${r.message} Paste a fresh key from aistudio.google.com/apikey.`, 'bad');
  } catch (err) {
    if (err.name !== 'AbortError') showKeyState(`Could not reach Google to check the key (${err.message}).`, 'warn');
  }
}

function saveKeyFromField() {
  const v = cleanKey($('api-key').value);
  if (!v) return;
  apiKey = v;
  storeKey();
  live.apiKey = v;
  refreshKeyField();
  banner(null);
  announce('Gemini key saved.');
  updateNowWatching();
  $('btn-refresh-guide').disabled = !guide || !!guide.demo;
  verifyKey();
  if ($('show').value.trim() && (!guide || recapKeyFailed)) loadGuide(false);
}
$('key-form').addEventListener('submit', (e) => {
  e.preventDefault();
  saveKeyFromField();
});
$('api-key').addEventListener('change', saveKeyFromField);
$('btn-clear-key').addEventListener('click', () => {
  apiKey = '';
  sessionStorage.removeItem(KEY_KEY);
  localStorage.removeItem(KEY_KEY);
  live.apiKey = '';
  refreshKeyField();
  announce('Key cleared. Demo mode.');
  updateNowWatching();
});

// The key lives in this browser's local storage when "remember" is on, so it
// survives restarts; otherwise only in this tab's session.
function storeKey() {
  sessionStorage.removeItem(KEY_KEY);
  localStorage.removeItem(KEY_KEY);
  if (!apiKey) return;
  if ($('opt-remember-key').checked) localStorage.setItem(KEY_KEY, apiKey);
  else sessionStorage.setItem(KEY_KEY, apiKey);
}
$('opt-remember-key').checked = !(apiKey && !localStorage.getItem(KEY_KEY));
$('opt-remember-key').addEventListener('change', storeKey);

function noteCall(text) {
  $('last-call').textContent = `${text} at ${clockTime()}`;
}

function fillVoices() {
  const sel = $('voice');
  const voices = speaker.voices;
  sel.innerHTML = '';
  const def = document.createElement('option');
  def.value = '';
  def.textContent = 'System default';
  sel.append(def);
  const lang = (navigator.language || 'en').slice(0, 2);
  const sorted = [...voices].sort((a, b) => (b.lang.startsWith(lang) - a.lang.startsWith(lang)) || a.name.localeCompare(b.name));
  for (const v of sorted) {
    const o = document.createElement('option');
    o.value = v.voiceURI;
    o.textContent = `${v.name} (${v.lang})${v.localService ? '' : ' · online'}`;
    sel.append(o);
  }
  sel.value = settings.voiceURI;
  speaker.voiceURI = settings.voiceURI;
}
speaker.addEventListener('voices', fillVoices);
fillVoices();
$('voice').addEventListener('change', () => {
  settings.voiceURI = $('voice').value;
  speaker.voiceURI = settings.voiceURI;
  saveSettings();
});
$('btn-test-voice').addEventListener('click', () => {
  primeSpeech();
  deliver('This is how answers will sound.', 'ASK');
});

$('show-skipped').addEventListener('change', (e) => $('history').classList.toggle('show-skipped', e.target.checked));
$('btn-clear-history').addEventListener('click', () => {
  history.length = 0;
  $('history').innerHTML = '';
});
$('btn-export').addEventListener('click', () => {
  const lines = history.map((h) => `${h.at.toISOString()}\t[${SOURCE_LABEL[h.source] || h.source}]\t${h.status}\t${h.text}`);
  const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `companion-history-${new Date().toISOString().slice(0, 10)}.txt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});

document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'w') ask('who');
  else if (k === 'h') ask('what');
  else if (k === 'r') readRecap();
  else if (k === 's') stopTalking();
  else if (e.key === ' ' && player.script && !e.target.closest('button')) {
    e.preventDefault();
    togglePlay();
  } else return;
});

// ---------------------------------------------------------------- startup

if (!speaker.supported) banner('This browser cannot speak text aloud. Answers will appear on screen only.', 'info');
if (!window.isSecureContext) banner('The microphone needs HTTPS or localhost. Open this page from a secure address.');
$('show').value = settings.show;
$('season').value = settings.season;
$('episode').value = settings.episode;
refreshRecentShows();
showLastWatched();
if (settings.show) loadGuide(false);
updateNowWatching();
renderShows();
ensureIdleLoop();
updateMode(true);
requestAnimationFrame(frameLoop);

window.__companion = { engine, gate, director, speaker, player, live, reminders, transcriber, settings };
