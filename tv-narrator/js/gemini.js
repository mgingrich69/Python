// Minimal Gemini REST client used by every AI feature. The key is passed in
// per call and only ever sent to Google's endpoint.

import { encodeWav, bytesToBase64 } from './audio.js';

export const DEFAULT_MODEL = 'gemini-flash-latest';
const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

let thinkingConfigSupported = true;

export function audioPart(samples) {
  return { inlineData: { mimeType: 'audio/wav', data: bytesToBase64(encodeWav(samples)) } };
}

export async function geminiGenerate({
  apiKey,
  model = DEFAULT_MODEL,
  system,
  parts,
  search = false,
  temperature = 0.4,
  maxOutputTokens = 512,
  thinking = 'low',
  signal,
}) {
  const body = {
    contents: [{ role: 'user', parts }],
    generationConfig: { temperature, maxOutputTokens },
  };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (search) body.tools = [{ google_search: {} }];
  if (thinking && thinkingConfigSupported) body.generationConfig.thinkingConfig = { thinkingLevel: thinking };

  const res = await fetch(API_BASE + encodeURIComponent(model) + ':generateContent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const errText = await res.text();
    if (res.status === 400 && thinkingConfigSupported && /thinking/i.test(errText)) {
      thinkingConfigSupported = false;
      return geminiGenerate({ apiKey, model, system, parts, search, temperature, maxOutputTokens, thinking, signal });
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
  const cand = json?.candidates?.[0];
  const text = (cand?.content?.parts || [])
    .filter((p) => p.text && !p.thought)
    .map((p) => p.text)
    .join('')
    .trim();
  const sources = (cand?.groundingMetadata?.groundingChunks || [])
    .map((c) => c.web)
    .filter(Boolean)
    .map((w) => ({ title: w.title, uri: w.uri }));
  const searchWidget = cand?.groundingMetadata?.searchEntryPoint?.renderedContent || '';
  return { text, sources, searchWidget };
}

// Keys pasted on phones often pick up spaces, line breaks, quotes, invisible
// characters or a "key=" prefix. Strip all of that.
export function cleanKey(raw) {
  return String(raw || '')
    .replace(/[​-‍﻿ \s•"'`“”‘’]/g, '')
    .replace(/^(?:x-goog-api-key:|key=|GEMINI_API_KEY=|api_key=)/i, '');
}

export function isKeyError(err) {
  return !!err && (err.status === 401 || (err.status === 400 && /api key/i.test(err.message)) || (err.status === 403 && /api key|permission|unregistered/i.test(err.message)));
}

// A cheap call that only checks whether Google accepts the key.
export async function checkKey(apiKey, signal) {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', {
    headers: { 'x-goog-api-key': apiKey },
    signal,
  });
  if (res.ok) return { ok: true };
  let msg = '';
  try {
    msg = (await res.json()).error.message;
  } catch {}
  return { ok: false, status: res.status, message: msg || `HTTP ${res.status}` };
}
