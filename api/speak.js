/*
  JARVIS · Sprachserver (Vercel-Funktion)

  Nimmt Text von der JARVIS-App entgegen, fragt damit ElevenLabs und gibt Audio (MP3) zurück.
  Der ElevenLabs-Schlüssel liegt nur hier auf dem Server, als Umgebungsvariable. Er steht nirgends im Code.

  Pflicht-Variablen (Vercel > Project > Settings > Environment Variables):
    ELEVENLABS_API_KEY    Dein ElevenLabs-Schlüssel
    ELEVENLABS_VOICE_ID   Die ID deiner Stimme
    JARVIS_ACCESS_CODE    Dein eigener Zugangscode (mindestens 8 Zeichen)

  Optional:
    ELEVENLABS_MODEL      Standard: eleven_multilingual_v2
    ALLOWED_ORIGIN        z. B. https://dein-jarvis.vercel.app (nur diese Seite darf anfragen)
    DAILY_CHAR_LIMIT      Standard 6000 Zeichen pro Tag und Serverinstanz
    MAX_CHARS             Standard 600 Zeichen pro Anfrage
    VOICE_STABILITY, VOICE_SIMILARITY, VOICE_STYLE   Feinabstimmung, 0 bis 1

  Erweiterbar: Weitere Funktionen (Gespräch, Terminerstellung, Briefing) kommen später als eigene Dateien
  in den Ordner api/, siehe ARCHITEKTUR.md. Die Hilfsfunktionen unten lassen sich dafür wiederverwenden.
*/
'use strict';
const crypto = require('crypto');

/* ---------- Einstellungen aus Umgebungsvariablen ---------- */
const num = (v, d, lo, hi) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== undefined && v !== '' ? Math.min(hi, Math.max(lo, n)) : d;
};
function config() {
  const env = process.env;
  return {
    key: (env.ELEVENLABS_API_KEY || '').trim(),
    voice: (env.ELEVENLABS_VOICE_ID || '').trim(),
    code: (env.JARVIS_ACCESS_CODE || '').trim(),
    model: (env.ELEVENLABS_MODEL || 'eleven_multilingual_v2').trim(),
    origin: (env.ALLOWED_ORIGIN || '').trim().replace(/\/$/, ''),
    dailyChars: num(env.DAILY_CHAR_LIMIT, 6000, 100, 200000),
    maxChars: num(env.MAX_CHARS, 600, 20, 2000),
    stability: num(env.VOICE_STABILITY, 0.4, 0, 1),
    similarity: num(env.VOICE_SIMILARITY, 0.8, 0, 1),
    style: num(env.VOICE_STYLE, 0.45, 0, 1),
  };
}
function missing(c) {
  const m = [];
  if (!c.key) m.push('ELEVENLABS_API_KEY');
  if (!c.voice) m.push('ELEVENLABS_VOICE_ID');
  if (c.code.length < 8) m.push('JARVIS_ACCESS_CODE (mindestens 8 Zeichen)');
  return m;
}

/* ---------- Schutz vor Missbrauch und Kosten ----------
   Die Zähler liegen im Arbeitsspeicher der Serverinstanz. Vercel kann Instanzen neu starten oder mehrere
   gleichzeitig laufen lassen, deshalb ist das ein Sicherheitsnetz und keine harte Obergrenze.
   Die harte Obergrenze ist dein ElevenLabs-Kontingent. Siehe ANLEITUNG.md, Schritt "Kosten absichern". */
const state = { day: '', chars: 0, reqs: [], fails: new Map() };
function today() { return new Date().toISOString().slice(0, 10); }
function clientIp(req) {
  const h = req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '';
  return String(h).split(',')[0].trim() || 'unbekannt';
}
function sameSecret(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}
function blocked(ip) {
  const f = state.fails.get(ip);
  if (!f) return 0;
  if (f.until && f.until > Date.now()) return Math.ceil((f.until - Date.now()) / 1000);
  if (f.until) state.fails.delete(ip);
  return 0;
}
function noteFail(ip) {
  const f = state.fails.get(ip) || { n: 0, until: 0 };
  f.n += 1;
  if (f.n >= 6) { f.until = Date.now() + 15 * 60 * 1000; f.n = 0; }
  state.fails.set(ip, f);
  if (state.fails.size > 500) state.fails.clear();
}
function noteOk(ip) { state.fails.delete(ip); }

/* ---------- Hilfen ---------- */
function send(res, status, body, extra) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  Object.entries(extra || {}).forEach(([k, v]) => res.setHeader(k, v));
  res.end(JSON.stringify(body));
}
const fail = (res, status, error, message, extra) => send(res, status, { ok: false, error, message }, extra);

async function readBody(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch (e) { return null; } }
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 16384) { req.destroy(); resolve(null); } });
    req.on('end', () => { try { resolve(JSON.parse(raw)); } catch (e) { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}
const clean = (s) => String(s).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim();

/* Baut den Text für ElevenLabs. Pausen werden bei Modellen mit SSML als <break> gesetzt, sonst als "...". */
function buildText(body, model) {
  let phrases = [];
  if (Array.isArray(body.phrases)) {
    phrases = body.phrases.slice(0, 40).map((p) => ({ t: clean(p && p.t), pause: Number(p && p.pause) || 0 })).filter((p) => p.t);
  } else if (typeof body.text === 'string') {
    const t = clean(body.text);
    if (t) phrases = [{ t, pause: 0 }];
  }
  if (!phrases.length) return null;
  const plain = phrases.map((p) => p.t).join(' ');
  const noBreaks = /v3/i.test(model);
  const text = phrases.map((p, i) => {
    if (i === phrases.length - 1 || !p.pause) return p.t;
    if (noBreaks) return p.t + (p.pause >= 450 ? ' ...' : '');
    const sec = Math.min(3, Math.max(0.2, Math.round(p.pause / 100) / 10));
    return p.t + ' <break time="' + sec.toFixed(1) + 's" />';
  }).join(' ');
  return { text, plain };
}

function elevenError(res, status) {
  if (status === 401) return fail(res, 502, 'eleven_key', 'ElevenLabs lehnt den API-Schlüssel ab. Prüfe ELEVENLABS_API_KEY in Vercel.');
  if (status === 402 || status === 403) return fail(res, 502, 'eleven_plan', 'ElevenLabs erlaubt diese Stimme mit deinem Tarif nicht. Nutze eine eigene Stimme aus „My Voices“, nicht aus der Stimmenbibliothek.');
  if (status === 404 || status === 400 || status === 422) return fail(res, 502, 'eleven_voice', 'ElevenLabs findet die Stimme nicht oder der Text wurde abgelehnt. Prüfe ELEVENLABS_VOICE_ID und ELEVENLABS_MODEL.');
  if (status === 429) return fail(res, 429, 'eleven_quota', 'Dein ElevenLabs-Kontingent ist aufgebraucht oder es kamen zu viele Anfragen. Jarvis nutzt vorerst die Systemstimme.', { 'Retry-After': '60' });
  return fail(res, 502, 'eleven_down', 'ElevenLabs antwortet gerade nicht.');
}

/* ---------- Anfrage ---------- */
module.exports = async function handler(req, res) {
  const c = config();
  const ip = clientIp(req);
  const origin = req.headers.origin || '';

  if (c.origin && origin && origin.replace(/\/$/, '') !== c.origin) {
    return fail(res, 403, 'origin', 'Diese Herkunft ist nicht erlaubt.');
  }
  res.setHeader('Vary', 'Origin');

  const miss = missing(c);

  /* GET: Statusabfrage. Gibt nie Schlüssel, Stimmen-ID oder Zugangscode preis. */
  if (req.method === 'GET') {
    const given = req.headers['x-jarvis-code'];
    let auth = null;
    if (given && !miss.includes('JARVIS_ACCESS_CODE (mindestens 8 Zeichen)')) {
      const wait = blocked(ip);
      if (wait) return fail(res, 429, 'locked', 'Zu viele falsche Codes. Bitte warte kurz.', { 'Retry-After': String(wait) });
      auth = sameSecret(given, c.code);
      if (auth) noteOk(ip); else noteFail(ip);
    }
    return send(res, 200, {
      ok: miss.length === 0,
      configured: miss.length === 0,
      missing: miss,
      auth,
      model: c.model,
      rev: crypto.createHash('sha256').update([c.voice, c.model, c.stability, c.similarity, c.style].join('|')).digest('hex').slice(0, 8),
      limits: { maxChars: c.maxChars, dailyChars: c.dailyChars },
    });
  }

  if (req.method !== 'POST') return fail(res, 405, 'method', 'Nur POST ist erlaubt.', { Allow: 'GET, POST' });

  if (miss.length) return fail(res, 503, 'not_configured', 'Der Server ist noch nicht fertig eingerichtet: ' + miss.join(', ') + '.');

  /* Zugangscode */
  const wait = blocked(ip);
  if (wait) return fail(res, 429, 'locked', 'Zu viele falsche Codes. Bitte warte kurz.', { 'Retry-After': String(wait) });
  if (!sameSecret(req.headers['x-jarvis-code'] || '', c.code)) {
    noteFail(ip);
    return fail(res, 401, 'code', 'Der Zugangscode stimmt nicht.');
  }
  noteOk(ip);

  /* Text prüfen */
  const body = await readBody(req);
  if (!body) return fail(res, 400, 'body', 'Die Anfrage war nicht lesbar.');
  const built = buildText(body, c.model);
  if (!built) return fail(res, 400, 'empty', 'Kein Text zum Sprechen übergeben.');
  if (built.plain.length > c.maxChars) {
    return fail(res, 413, 'too_long', 'Der Text ist zu lang (höchstens ' + c.maxChars + ' Zeichen pro Anfrage).');
  }

  /* Limits: höchstens 12 Anfragen pro Minute und ein Tageskontingent an Zeichen */
  const now = Date.now();
  if (state.day !== today()) { state.day = today(); state.chars = 0; }
  state.reqs = state.reqs.filter((t) => now - t < 60000);
  if (state.reqs.length >= 12) return fail(res, 429, 'rate', 'Zu viele Anfragen in kurzer Zeit.', { 'Retry-After': '30' });
  if (state.chars + built.plain.length > c.dailyChars) {
    return fail(res, 429, 'daily', 'Das Tageslimit für die KI-Stimme ist erreicht. Jarvis nutzt die Systemstimme.', { 'Retry-After': '3600' });
  }
  state.reqs.push(now);
  state.chars += built.plain.length;

  /* ElevenLabs aufrufen */
  const speed = Math.min(1.2, Math.max(0.7, Number(body.speed) || 0.95));
  const payload = {
    text: built.text,
    model_id: c.model,
    voice_settings: {
      stability: c.stability,
      similarity_boost: c.similarity,
      style: c.style,
      use_speaker_boost: true,
      speed,
    },
  };
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 25000);
  try {
    const url = 'https://api.elevenlabs.io/v1/text-to-speech/' + encodeURIComponent(c.voice) + '?output_format=mp3_44100_128';
    const r = await fetch(url, {
      method: 'POST',
      signal: ctl.signal,
      headers: { 'xi-api-key': c.key, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      state.chars -= built.plain.length; /* fehlgeschlagene Anfragen nicht zählen */
      return elevenError(res, r.status);
    }
    const audio = Buffer.from(await r.arrayBuffer());
    res.statusCode = 200;
    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', String(audio.length));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Jarvis-Chars', String(built.plain.length));
    return res.end(audio);
  } catch (e) {
    state.chars -= built.plain.length;
    if (e && e.name === 'AbortError') return fail(res, 504, 'timeout', 'ElevenLabs hat zu lange gebraucht.');
    return fail(res, 502, 'eleven_down', 'ElevenLabs ist nicht erreichbar.');
  } finally {
    clearTimeout(timer);
  }
};

module.exports.config = { api: { bodyParser: { sizeLimit: '16kb' } } };
