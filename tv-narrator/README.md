# Series Companion

A browser app for picking a TV series back up after weeks or months away. Set a phone, tablet or laptop near the TV and it will:

- **Recap the story so far** for the episode you are about to watch, with no spoilers, and read it aloud.
- **List the main characters**: who they are, how they relate, and where you last saw them.
- **Answer "Who's that?" and "What just happened?"** with one tap, by listening back to the last minute or two of the show (the app keeps the last 3 minutes and waits until it has heard enough before asking). When "Who's that?" names someone missing from the character list, they are added, marked "added", and carried into later episodes of the show.
- **Answer your own questions**, typed or spoken, like "Who is Celeborn?", without spoiling anything from the episode you are on or later.
- **Switch between series**: "My shows" (the Switch button on Watch, or the top of Story) lists every show you follow with the next episode, and one tap picks up where you left off.
- **Remind you who someone is** when their name comes up in dialogue (optional, once every 20 minutes per character at most).
- **Remember where you left off** in each show.

Everything it says waits for a gap in the dialogue, and stops if the dialogue starts again, so it never talks over the show. Answers also appear on screen in large text.

Optional extras: AI scene narration from sound, and a synced player for described scripts (`.vtt` / `.srt`) with phrase sync.

## Run it

The app is plain static files with no dependencies and no build step. The microphone needs HTTPS or `localhost`.

```bash
cd tv-narrator
python3 -m http.server 8000
```

Open <http://localhost:8000> in Chrome, Edge or Safari. Any static host works too, including GitHub Pages.

## First use

The app has four screens: **Watch** (what you use during the show), **Story** (pick the episode, recap and characters), **History** and **Settings**. On a phone they are tabs along the bottom.

1. **Gemini key.** Open the Settings tab and paste a [Gemini API key](https://aistudio.google.com/apikey). It is remembered in this browser on this device (untick *Remember the key on this device* to keep it for the current tab only) and is sent only to Google's Gemini API. New keys start with `AQ.`. Without a key the app runs an offline demo; type `Harbor Lights` as the show to see a sample recap.
2. **Pick the show.** On the Story tab, enter the show, season and the episode you are about to watch, or press **Detect from audio** while it plays to have Gemini fill them in. Then press **Get recap**. Recaps are cached per episode in the browser, so asking again costs nothing.
3. On the Watch tab, press **Start listening** and allow the microphone. Point the device at the TV.
4. **Calibrate.** Pause the TV and press **Calibrate room** in Settings. This sets the dialogue threshold just above your room's background noise.
5. Press **Read aloud** on the Story tab, start the episode, and tap **Who's that?** whenever you need to.
6. When the episode ends, press **Finished this episode**. Next time the app starts from the next one.

Keyboard: `W` who's that, `H` what just happened, `R` read recap, `S` stop talking, `Space` play or pause a loaded script.

## Tips

- **Headphones** give the cleanest result. On speakers, keep the *speaker bleed margin* at about 6 dB so the app does not mistake its own voice for dialogue.
- **Let music and sound effects through** (on by default) means only speech-like sound blocks the companion. Turn it off if it ever speaks over dialogue.
- **Name reminders** and **phrase sync** use the browser's built-in speech recognition, which Chrome and Safari process on Google's or Apple's servers. Firefox does not support it.

## How it works

| File | Job |
| --- | --- |
| `js/audio.js`, `js/capture-worklet.js` | Mic capture with echo cancellation and noise suppression, 20 ms frames on the audio thread, 60 s rolling buffer at 16 kHz in memory, WAV encoding |
| `js/vad.js` | Dialogue gate: level threshold, speech-band ratio and syllable-rate modulation, 400 ms quiet rule, room calibration |
| `js/director.js`, `js/queue.js` | Decides when anything is spoken: priority queue, expiry of stale lines, pause-and-resume or cancel when dialogue returns |
| `js/tts.js` | Web Speech output with voice, rate (0.8 to 1.5), pitch and volume |
| `js/companion.js` | Recap and character guide (Gemini with Google Search grounding), ask buttons (audio clip plus guide), name reminders, watch log |
| `js/gemini.js` | Gemini REST client |
| `js/live.js` | Optional scene narration from sound, with an offline demo narrator |
| `js/cues.js`, `js/sync.js`, `js/speech.js` | Optional described-script player, `.vtt`/`.srt` parsing, phrase sync |
| `js/app.js` | Screen wiring |

Privacy: audio is never written to disk or browser storage. A clip leaves the device only when you tap an ask button or turn on scene narration, and then only to Gemini. The page loads no third-party code, and its Content Security Policy only allows network calls to the Gemini API.

Spoilers: every request names the episode you are on and tells the model to leave out anything later. Google Search results can still occasionally leak later events.

## Samples

- `samples/harbor-lights-s01e01.vtt`: an invented episode with scene descriptions and dialogue anchors (`<v Name>` voice tags).
- `samples/harbor-lights-s01e01.subtitles.srt`: the same dialogue as a plain subtitle file, for **Add subtitles**.
- `samples/harbor-lights.guide.json`: the offline demo recap.

## Tests

```bash
cd tv-narrator
node --test tests/*.test.mjs
```

Requires Node 18 or later. The tests cover parsing, phrase matching, the dialogue gate, calibration, the narration queue and director, mode switching, recap parsing, the watch log and name reminders.
