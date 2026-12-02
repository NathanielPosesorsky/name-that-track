/* Track Trivia: client-side Spotify music trivia. No server, no secrets. */
(() => {
'use strict';

// ---------- small helpers ----------
const CFG = window.NTT_CONFIG || {};
const SCOPES = 'user-library-read user-library-modify user-top-read user-read-recently-played user-follow-modify user-follow-read';
const API = 'https://api.spotify.com/v1';
const ROUND_SECONDS = 30;
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (n) => Math.floor(Math.random() * n);
const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = rand(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const LS = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');
const clientId = () => (LS.get('ntt.clientId') || CFG.clientId || '').trim();
const MODE_NAMES = { known: 'Songs I Know', discover: 'Discover', mix: 'Mix' };
const LANG_NAMES = { en: 'English', he: 'Hebrew' };
const bestKeyFor = (len, mode, lang) => 'ntt.best.' + len + '.' + mode + (lang === 'he' ? '.he' : '');
const fmtPts = (n) => (n > 0 ? '+' : n < 0 ? '−' : '') + Math.abs(n).toLocaleString('en-US');
const fmtScore = (n) => (n < 0 ? '−' : '') + Math.abs(n).toLocaleString('en-US');
const fmtSec = (s) => (s == null ? '–' : s.toFixed(1) + 's');

function show(name) {
  document.querySelectorAll('.view').forEach((v) => { v.hidden = v.id !== 'v-' + name; });
}
let toastTimer;
function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
function showErr(id, msg) { const e = $(id); e.textContent = msg || ''; e.hidden = !msg; }

// Haptics: Android vibrates; iOS 18+ Safari gives a tick when a switch checkbox is toggled during a tap.
function buzz(kind) {
  try { if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.haptic) { window.webkit.messageHandlers.haptic.postMessage(kind || 'tap'); return; } } catch {}
  try { navigator.vibrate && navigator.vibrate(kind === 'bad' ? [30, 50, 30] : 25); } catch {}
  try { $('haptic-label').click(); } catch {}
}

// ---------- network state ----------
function waitOnline() {
  if (navigator.onLine !== false) return Promise.resolve();
  return new Promise((res) => window.addEventListener('online', () => res(), { once: true }));
}
function syncNet() { $('net-banner').hidden = navigator.onLine !== false; }
window.addEventListener('online', syncNet);
window.addEventListener('offline', syncNet);

// ---------- auth (Authorization Code + PKCE) ----------
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function randomString(n) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';
  const v = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(v, (x) => chars[x % chars.length]).join('');
}
async function login() {
  const verifier = randomString(64);
  const state = randomString(16);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const pk = JSON.stringify({ verifier, state });
  LS.set('ntt.pkce', pk);
  try { sessionStorage.setItem('ntt.pkce', pk); } catch {}
  const p = new URLSearchParams({
    response_type: 'code', client_id: clientId(), scope: SCOPES, redirect_uri: redirectUri(),
    code_challenge_method: 'S256', code_challenge: challenge, state,
  });
  location.assign('https://accounts.spotify.com/authorize?' + p.toString());
}
function getTokens() { try { return JSON.parse(LS.get('ntt.tokens') || 'null'); } catch { return null; } }
function saveTokens(d, old) {
  const t = { access: d.access_token, refresh: d.refresh_token || (old && old.refresh), exp: Date.now() + (d.expires_in || 3600) * 1000 };
  LS.set('ntt.tokens', JSON.stringify(t));
  return t;
}
async function tokenRequest(params) {
  await waitOnline();
  const res = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error_description || data.error || 'token error'); e.code = data.error; e.status = res.status; throw e; }
  return data;
}
async function handleRedirect() {
  const q = new URLSearchParams(location.search);
  const code = q.get('code'), err = q.get('error'), state = q.get('state');
  history.replaceState(null, '', redirectUri());
  if (err) return { error: err === 'access_denied' ? 'Spotify login was cancelled.' : 'Spotify login failed (' + err + ').' };
  let pk = null;
  try { pk = JSON.parse(LS.get('ntt.pkce') || sessionStorage.getItem('ntt.pkce') || 'null'); } catch {}
  if (!pk || pk.state !== state) return { error: 'Login expired. Please tap Connect Spotify again.' };
  try {
    const d = await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), client_id: clientId(), code_verifier: pk.verifier });
    saveTokens(d);
    LS.del('ntt.pkce');
    return {};
  } catch (e) {
    return { error: 'Spotify rejected the login. Check that the Redirect URI in your Spotify app is exactly ' + redirectUri() + ' and the Client ID is right.' };
  }
}
let refreshing = null;
function refreshToken() {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const t = getTokens();
    if (!t || !t.refresh) throw Object.assign(new Error('logged out'), { auth: true });
    try {
      const d = await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh, client_id: clientId() });
      return saveTokens(d, t);
    } catch (e) {
      if (e.status === 400 || e.status === 401) { LS.del('ntt.tokens'); throw Object.assign(new Error('logged out'), { auth: true }); }
      throw e;
    }
  })().finally(() => { refreshing = null; });
  return refreshing;
}
async function accessToken() {
  let t = getTokens();
  if (!t) throw Object.assign(new Error('logged out'), { auth: true });
  if (Date.now() > t.exp - 60000) t = await refreshToken();
  return t.access;
}
function logout(msg) {
  LS.del('ntt.tokens');
  stopAudio();
  show('login');
  showErr('login-err', msg || '');
}

// ---------- Spotify Web API wrapper (refresh, 429, offline, 5xx) ----------
async function sp(path, opts = {}, attempt = 0) {
  await waitOnline();
  let tok;
  try { tok = await accessToken(); } catch (e) { if (e.auth) logout('Your Spotify login expired. Please connect again.'); throw e; }
  const url = path.startsWith('http') ? path : API + path;
  let res;
  try {
    res = await fetch(url, {
      method: opts.method || 'GET',
      headers: Object.assign({ Authorization: 'Bearer ' + tok }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    if (attempt < 4) { await sleep(800 * (attempt + 1)); return sp(path, opts, attempt + 1); }
    throw Object.assign(new Error('network'), { net: true });
  }
  if (res.status === 401 && attempt < 1) {
    try { await refreshToken(); } catch (e) { if (e.auth) logout('Your Spotify login expired. Please connect again.'); throw e; }
    return sp(path, opts, attempt + 1);
  }
  if (res.status === 429) {
    const ra = parseInt(res.headers.get('Retry-After') || '0', 10) || 2 * (attempt + 1);
    if (ra > 60 || attempt >= 4) throw Object.assign(new Error('rate'), { rate: true, status: 429 });
    toast('Spotify is busy. Retrying in ' + ra + 's…', ra * 1000);
    await sleep(ra * 1000);
    return sp(path, opts, attempt + 1);
  }
  if (res.status >= 500 && attempt < 2) { await sleep(1000); return sp(path, opts, attempt + 1); }
  if (!res.ok) {
    const e = new Error('Spotify ' + res.status); e.status = res.status; e.path = url.replace(API, '').split('?')[0];
    try { e.body = await res.json(); } catch {}
    throw e;
  }
  if (res.status === 204) return null;
  const txt = await res.text();
  try { return txt ? JSON.parse(txt) : null; } catch { return null; }
}

// Library: Spotify's Feb 2026 API saves and follows through /me/library with URIs. Older endpoints kept as fallback.
async function libContains(uris) {
  const out = {};
  for (let i = 0; i < uris.length; i += 20) {
    const chunk = uris.slice(i, i + 20);
    let r;
    try {
      r = await sp('/me/library/contains?uris=' + encodeURIComponent(chunk.join(',')));
    } catch (e) {
      if (e.status !== 404 && e.status !== 405) throw e;
      r = await legacyContains(chunk);
    }
    chunk.forEach((u, j) => { out[u] = !!(Array.isArray(r) ? r[j] : r && r[u]); });
  }
  return out;
}
async function legacyContains(uris) {
  const res = [];
  for (const u of uris) {
    const [, type, id] = u.split(':');
    const r = type === 'track'
      ? await sp('/me/tracks/contains?ids=' + id)
      : await sp('/me/following/contains?type=artist&ids=' + id);
    res.push(Array.isArray(r) ? r[0] : false);
  }
  return res;
}
async function libSave(uri) {
  try {
    await sp('/me/library?uris=' + encodeURIComponent(uri), { method: 'PUT' });
  } catch (e) {
    if (e.status !== 404 && e.status !== 405) throw e;
    const [, type, id] = uri.split(':');
    if (type === 'track') await sp('/me/tracks?ids=' + id, { method: 'PUT' });
    else await sp('/me/following?type=artist&ids=' + id, { method: 'PUT' });
  }
}

// ---------- text normalising for matching ----------
function norm(s) {
  const raw = String(s || '');
  const n = raw.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/&/g, ' and ').replace(/[’'`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  return n || raw.toLowerCase().replace(/\s+/g, ' ').trim();
}
function cleanTitle(s) {
  let t = String(s || '');
  t = t.replace(/\s+-\s+.*$/, '');                 // " - Remastered 2011", " - Live"
  t = t.replace(/\s*[\(\[][^\)\]]*[\)\]]/g, '');   // (feat. X), [Live]
  t = t.trim();
  return t || String(s || '').trim();
}
const normTitle = (s) => norm(cleanTitle(s));

// ---------- song pools ----------
const P = {
  known: [], knownIds: new Set(), knownKeys: new Set(),
  genreWeights: new Map(), artistGenres: new Map(), topArtistIds: new Set(),
  disc: [], discIds: new Set(), discKeys: new Set(), queries: [], qi: 0,
  knownP: null, medianYear: 2010, hebArtists: new Set(), qBy: null,
};
function mkTrack(t, src, bucket) {
  if (!t || !t.id || t.is_local || (t.type && t.type !== 'track') || !t.artists || !t.artists.length) return null;
  const date = (t.album && t.album.release_date) || '';
  return {
    id: t.id, uri: t.uri || 'spotify:track:' + t.id, name: t.name,
    artists: t.artists.map((a) => ({ id: a.id, name: a.name })),
    album: { name: (t.album && t.album.name) || '', images: (t.album && t.album.images) || [], date },
    year: parseInt(date.slice(0, 4), 10) || 0,
    dur: t.duration_ms || 0, src, bucket: bucket || '',
    key: normTitle(t.name) + '|' + norm(t.artists[0].name),
  };
}
function addKnown(t) {
  const x = mkTrack(t, 'known');
  if (!x || P.knownIds.has(x.id)) return;
  P.knownIds.add(x.id);
  if (P.knownKeys.has(x.key)) return; // same song, different release: keep one
  P.knownKeys.add(x.key);
  P.known.push(x);
}
async function loadKnown() {
  const calls = [
    sp('/me/top/tracks?limit=50&time_range=short_term'),
    sp('/me/top/tracks?limit=50&time_range=medium_term'),
    sp('/me/top/tracks?limit=50&time_range=long_term'),
    sp('/me/player/recently-played?limit=50'),
    sp('/me/tracks?limit=50'),
    sp('/me/top/artists?limit=50&time_range=medium_term'),
    sp('/me/top/artists?limit=50&time_range=long_term'),
  ];
  const r = await Promise.allSettled(calls);
  const val = (i) => (r[i].status === 'fulfilled' ? r[i].value : null);
  const failed = r.filter((x) => x.status === 'rejected');
  if (failed.length === r.length) throw failed[0].reason;
  [0, 1, 2].forEach((i) => ((val(i) && val(i).items) || []).forEach(addKnown));
  ((val(3) && val(3).items) || []).forEach((it) => addKnown(it.track));
  const saved = val(4);
  ((saved && saved.items) || []).forEach((it) => addKnown(it.track));
  // A few more random pages of Liked Songs for variety.
  const total = (saved && saved.total) || 0;
  if (total > 50) {
    const pages = Math.floor((total - 1) / 50);
    const offs = shuffle(Array.from({ length: pages }, (_, i) => (i + 1) * 50)).slice(0, 8);
    const more = await Promise.allSettled(offs.map((o) => sp('/me/tracks?limit=50&offset=' + o)));
    more.forEach((m) => { if (m.status === 'fulfilled' && m.value) (m.value.items || []).forEach((it) => addKnown(it.track)); });
  }
  [5, 6].forEach((i) => ((val(i) && val(i).items) || []).forEach((a, rank) => {
    P.topArtistIds.add(a.id);
    if (a.genres && a.genres.length) P.artistGenres.set(a.id, a.genres);
    (a.genres || []).forEach((g) => P.genreWeights.set(g, (P.genreWeights.get(g) || 0) + (60 - Math.min(rank, 50))));
  }));
  const years = P.known.map((t) => t.year).filter(Boolean).sort((a, b) => a - b);
  if (years.length) P.medianYear = years[Math.floor(years.length / 2)];
  buildQueries(r[5].status === 'fulfilled' ? val(5) : null);
}
// ---------- song language (English / Hebrew) ----------
const HEB = /[֐-׿]/;
const HEB_GENRE = /israeli|hebrew|mizrahi|jewish|klezmer/i;
function langOf(t) {
  const txt = t.name + ' ' + t.artists.map((a) => a.name).join(' ');
  if (HEB.test(txt) || t.artists.some((a) => P.hebArtists.has(a.id))) return 'he';
  if (NON_LATIN.test(txt) || NOT_ENGLISH.test(cleanTitle(t.name))) return 'other';
  if ((P.artistGenres.get(t.artists[0].id) || []).some((g) => HEB_GENRE.test(g))) return 'he';
  return 'en';
}
function noteHebrew(list) {
  // An artist with any Hebrew-titled song counts as a Hebrew artist, even when their name is in English letters.
  list.forEach((t) => { if (HEB.test(t.name + ' ' + t.artists.map((a) => a.name).join(' '))) P.hebArtists.add(t.artists[0].id); });
}
function buildQueries(topArtists) {
  noteHebrew(P.known);
  const y = P.medianYear, yr = new Date().getFullYear();
  const genres = [...P.genreWeights.entries()].sort((a, b) => b[1] - a[1]).slice(0, 14).map((g) => g[0]);
  const mkG = (g, lang, extra) => ({ q: 'genre:"' + g + '"' + (extra || ''), bucket: g, lang, off: 0, done: false });
  // Artists you already play: their songs you haven't saved.
  const counts = new Map();
  ((topArtists && topArtists.items) || []).forEach((a, i) => counts.set(a.id, { name: a.name, n: 40 - Math.min(i, 30), id: a.id }));
  P.known.forEach((t) => { const a = t.artists[0]; const c = counts.get(a.id) || { name: a.name, n: 0, id: a.id }; c.n += 3; counts.set(a.id, c); });
  const ranked = [...counts.values()].sort((a, b) => b.n - a.n);
  const artistQ = (c, lang) => ({ q: 'artist:"' + c.name.replace(/"/g, '') + '"', bucket: 'artist:' + c.id, artistName: c.name, lang, off: 0, done: false });
  const isHebArtist = (c) => P.hebArtists.has(c.id) || HEB.test(c.name) || (P.artistGenres.get(c.id) || []).some((g) => HEB_GENRE.test(g));
  // English
  const enG = genres.filter((g) => !HEB_GENRE.test(g)).slice(0, 10);
  const gq = enG.map((g) => mkG(g, 'en'));
  enG.slice(0, 4).forEach((g) => gq.push(mkG(g, 'en', ' year:' + (y - 6) + '-' + Math.min(y + 4, yr))));
  const aq = ranked.filter((c) => !isHebArtist(c)).slice(0, 20).map((c) => artistQ(c, 'en'));
  const bq = [];
  BROAD.forEach((g) => {
    bq.push(Object.assign(mkG(g, 'en', ' year:' + Math.max(1960, y - 8) + '-' + Math.min(y + 5, yr)), { newOnly: true }));
    bq.push(Object.assign(mkG(g, 'en', ' year:' + (yr - 4) + '-' + yr), { newOnly: true }));
  });
  // Hebrew: your Hebrew artists, Israeli genres, and common Hebrew words searched in the Israeli catalog.
  const hq = ranked.filter(isHebArtist).slice(0, 20).map((c) => artistQ(c, 'he'));
  const hg = genres.filter((g) => HEB_GENRE.test(g)).concat(HEB_GENRES).filter((g, i, a) => a.indexOf(g) === i).map((g) => mkG(g, 'he'));
  const hw = shuffle(HEB_WORDS.slice()).map((w) => ({ q: w, bucket: 'he', lang: 'he', off: 0, done: false, newOnly: true }));
  const weave = (...lists) => { const out = []; lists = lists.map((l) => shuffle(l)); while (lists.some((l) => l.length)) lists.forEach((l) => { if (l.length) out.push(l.shift()); }); return out; };
  P.qBy = { en: weave(gq, aq, bq), he: weave(hq, hg, hw) };
  P.knownArtists = new Set(P.known.map((t) => t.artists[0].id).concat([...P.topArtistIds]));
}
const BROAD = ['pop', 'rock', 'hip hop', 'r&b', 'indie', 'alternative rock', 'dance pop', 'country', 'singer-songwriter', 'edm', 'pop punk', 'soul'];
const HEB_GENRES = ['israeli pop', 'israeli rock', 'mizrahi', 'israeli mediterranean', 'israeli hip hop', 'israeli singer-songwriter'];
const HEB_WORDS = ['אהבה', 'לב', 'שיר', 'הלילה', 'אני', 'את', 'עוד', 'בית', 'חלום', 'ים', 'אמא', 'מלכה', 'סליחה', 'יום', 'שמש', 'נשמה', 'תל אביב', 'ירושלים'];
// Common Spanish/Portuguese/Italian words: English games keep to English-language songs.
const NOT_ENGLISH = /\b(el|los|las|que|mi|tu|amor|coraz[oó]n|contigo|para|por|una|yo|te|quiero|eres|nada|vida|como|eu|voc[eê]|n[aã]o|meu|minha|cuore|ti amo|baila|bailar|noche|mujer|beb[eé]|perreo|mami|papi)\b/i;
const NON_LATIN = /[Ͱ-ϿЀ-ӿ؀-ۿݐ-ݿऀ-෿฀-๿ᄀ-ᇿ぀-ヿ㄰-㆏一-鿿가-힯ﭐ-﷿ﹰ-﻿]/;
const discBusy = {};
function discoverBatch(lang) {
  if (discBusy[lang]) return discBusy[lang];
  discBusy[lang] = (async () => {
    const live = ((P.qBy && P.qBy[lang]) || []).filter((x) => !x.done);
    if (!live.length) return 0;
    const q = live[Math.min(live.length - 1, Math.floor(Math.pow(Math.random(), 1.6) * live.length))];
    const off = q.off === 0 ? rand(q.artistName ? 10 : 40) : q.off;
    const market = lang === 'he' ? 'IL' : itCountry;
    let r;
    try { r = await sp('/search?type=track&market=' + market + '&limit=10&offset=' + off + '&q=' + encodeURIComponent(q.q)); }
    catch (e) { if (e.status === 400 || e.status === 403 || e.status === 404) { q.done = true; DIAG.searchErr = e.status; return 0; } throw e; }
    const items = (r && r.tracks && r.tracks.items) || [];
    q.off = off + 10;
    if (items.length < 10 || q.off > 150) q.done = true;
    const tracks = items.map((t) => mkTrack(t, 'discover', q.bucket)).filter(Boolean);
    noteHebrew(tracks);
    let fresh = tracks.filter((t) => !P.knownIds.has(t.id) && !P.knownKeys.has(t.key) && !P.discIds.has(t.id) && !P.discKeys.has(t.key)
      && (!q.artistName || t.artists.some((a) => norm(a.name) === norm(q.artistName)))
      && langOf(t) === lang
      && !(q.newOnly && t.artists.some((a) => P.knownArtists && P.knownArtists.has(a.id))));
    if (fresh.length) {
      const saved = await libContains(fresh.map((t) => t.uri));
      fresh = fresh.filter((t) => !saved[t.uri]);
    }
    fresh.forEach((t) => {
      t.lang = lang;
      P.discIds.add(t.id); P.discKeys.add(t.key); P.disc.push(t);
      if (q.bucket && q.bucket !== 'he' && !q.bucket.startsWith('artist:') && !P.artistGenres.has(t.artists[0].id)) P.artistGenres.set(t.artists[0].id, [q.bucket]);
    });
    return fresh.length;
  })().finally(() => { discBusy[lang] = null; });
  return discBusy[lang];
}
const discCount = (lang) => P.disc.filter((t) => trackLang(t) === lang).length;
function trackLang(t) { return t.lang || langOf(t); }
async function ensureDiscover(n, lang) {
  let tries = 0;
  while (discCount(lang) < n && tries < 16 && ((P.qBy && P.qBy[lang]) || []).some((q) => !q.done)) { await discoverBatch(lang); tries++; }
}

// ---------- iTunes 30s clips (JSONP, throttled to stay under ~20 calls/min) ----------
const itCountry = (() => { const m = (navigator.language || '').match(/-([A-Z]{2})$/i); return m ? m[1].toUpperCase() : 'US'; })();
const itStamps = [];
async function itThrottle() {
  for (;;) {
    const now = Date.now();
    while (itStamps.length && now - itStamps[0] > 60000) itStamps.shift();
    const last = itStamps[itStamps.length - 1] || 0;
    if (itStamps.length < 18 && now - last > 700) { itStamps.push(now); return; }
    await sleep(itStamps.length >= 18 ? 60000 - (now - itStamps[0]) + 50 : 700 - (now - last) + 10);
  }
}
let jsonpN = 0;
function jsonp(url, ms = 8000) {
  return new Promise((resolve, reject) => {
    const cb = '__ntt' + Date.now().toString(36) + (jsonpN++);
    const s = document.createElement('script');
    let done = false;
    const fin = () => { done = true; clearTimeout(tm); window[cb] = () => {}; s.remove(); };
    window[cb] = (d) => { if (!done) { fin(); resolve(d); } };
    s.onerror = () => { if (!done) { fin(); reject(new Error('jsonp')); } };
    const tm = setTimeout(() => { if (!done) { fin(); reject(new Error('timeout')); } }, ms);
    s.src = url + '&callback=' + cb;
    document.head.appendChild(s);
  });
}
const DIAG = { itOk: 0, itFail: 0, itRate: 0, itErr: '', noMatch: 0, noOpts: 0, noCand: 0, dzOk: 0 };
let itFails = 0;
async function itunes(term, country) {
  if (itFails >= 3) return { results: [], down: true };
  await waitOnline();
  await itThrottle();
  const url = 'https://itunes.apple.com/search?media=music&entity=song&limit=15&country=' + (country || itCountry) + '&term=' + encodeURIComponent(term);
  // iTunes sends CORS headers, so a plain fetch works; JSONP is the fallback.
  try {
    const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 7000);
    const r = await fetch(url, { signal: ctl.signal }); clearTimeout(tm);
    if (r.status === 403 || r.status === 429) { DIAG.itRate++; throw new Error('rate'); }
    if (!r.ok) throw new Error('http ' + r.status);
    const d = JSON.parse((await r.text()).trim());
    itFails = 0; DIAG.itOk++; return d || { results: [] };
  } catch (e) { DIAG.itErr = String(e && e.message || e).slice(0, 40); }
  try { const d = await jsonp(url, 6000); itFails = 0; DIAG.itOk++; return d || { results: [] }; }
  catch { itFails++; DIAG.itFail++; return { results: [], down: true }; }
}
// Backup clip source: Deezer's free search API (30-second MP3 previews).
let dzFails = 0;
async function deezer(q) {
  if (dzFails >= 3) return [];
  await waitOnline();
  try {
    const d = await jsonp('https://api.deezer.com/search?limit=15&output=jsonp&q=' + encodeURIComponent(q), 6000);
    dzFails = 0; DIAG.dzOk++;
    return ((d && d.data) || []).map((x) => ({
      kind: 'song', trackName: x.title, artistName: x.artist && x.artist.name,
      collectionName: x.album && x.album.title, trackTimeMillis: (x.duration || 0) * 1000, previewUrl: x.preview,
    }));
  } catch { dzFails++; return []; }
}
const JUNK = /karaoke|tribute|made famous|in the style of|originally performed|cover version|lullaby renditions|piano version of/i;
function bestClip(results, t) {
  const nt = normTitle(t.name);
  const an = t.artists.map((a) => norm(a.name)).filter(Boolean);
  let best = null, bestScore = 0;
  for (const r of results || []) {
    if (!r.previewUrl || (r.kind && r.kind !== 'song')) continue;
    if (JUNK.test((r.artistName || '') + ' ' + (r.collectionName || '') + ' ' + (r.trackName || ''))) continue;
    const rt = normTitle(r.trackName);
    let ts = 0;
    if (rt === nt) ts = 3;
    else if (Math.min(rt.length, nt.length) >= 4 && (rt.startsWith(nt) || nt.startsWith(rt))) ts = 2;
    if (!ts) continue;
    const ra = norm(r.artistName);
    let as = 0;
    if (an[0] && ra === an[0]) as = 3;
    else if (an[0] && ra && (ra.includes(an[0]) || an[0].includes(ra))) as = 2;
    else if (ra && an.some((a) => ra.includes(a) || a.includes(ra))) as = 1;
    if (!as) continue;
    let ds = 0;
    if (t.dur && r.trackTimeMillis) {
      const d = Math.abs(t.dur - r.trackTimeMillis);
      ds = d < 3000 ? 2 : d < 10000 ? 1 : d > 45000 ? -2 : 0;
    }
    const sc = ts + as + ds;
    if (sc > bestScore) { bestScore = sc; best = r; }
  }
  return bestScore >= 4 ? best : null;
}
async function findClip(t) {
  const artist = t.artists[0].name;
  const title = cleanTitle(t.name);
  const cc = trackLang(t) === 'he' ? 'IL' : itCountry;
  let d = await itunes(artist + ' ' + title, cc);
  let hit = bestClip(d.results, t);
  if (!hit && !d.down && (!d.results || d.results.length === 0)) {
    d = await itunes(title, cc);
    hit = bestClip(d.results, t);
  }
  if (!hit) {
    let r = await deezer('artist:"' + artist + '" track:"' + title + '"');
    hit = bestClip(r, t);
    if (!hit && !r.length) { r = await deezer(artist + ' ' + title); hit = bestClip(r, t); }
  }
  return hit && hit.previewUrl ? { url: hit.previewUrl.replace(/^http:/, 'https:') } : null;
}

// ---------- artist data + Wikipedia facts ----------
const artistCache = new Map();
function getArtist(id) {
  if (!artistCache.has(id)) {
    artistCache.set(id, sp('/artists/' + id).then((a) => {
      if (a && a.genres && a.genres.length) P.artistGenres.set(id, a.genres);
      return a;
    }).catch((e) => { artistCache.delete(id); throw e; }));
  }
  return artistCache.get(id);
}
const WIKI = 'https://en.wikipedia.org/w/api.php?format=json&formatversion=2&origin=*&';
const MUSIC = /\b(singer|songwriter|rapper|band|musician|group|duo|trio|dj|producer|record|album|songs?|music|composer|vocalist|guitarist|hip hop|rock|pop|jazz|orchestra|ensemble|artist)\b/i;
async function getJSON(url) {
  await waitOnline();
  const r = await fetch(url);
  if (!r.ok) throw new Error('http ' + r.status);
  return r.json();
}
async function wikiExtract(title) {
  const d = await getJSON(WIKI + 'action=query&prop=extracts|pageprops&exintro=1&explaintext=1&redirects=1&titles=' + encodeURIComponent(title));
  const p = d && d.query && d.query.pages && d.query.pages[0];
  if (!p || p.missing || !p.extract) return null;
  if (p.pageprops && 'disambiguation' in p.pageprops) return null;
  return { title: p.title, text: p.extract };
}
const factCache = new Map();
function getFacts(name) {
  if (!factCache.has(name)) {
    factCache.set(name, (async () => {
      let e = null;
      try { e = await wikiExtract(name); } catch {}
      if (!e || !MUSIC.test(e.text.slice(0, 500))) {
        e = null;
        const s = await getJSON(WIKI + 'action=query&list=search&srlimit=5&srsearch=' + encodeURIComponent(name + ' musician OR band OR singer OR rapper'));
        const nn = norm(name);
        for (const hit of (s && s.query && s.query.search) || []) {
          const ht = norm(hit.title.replace(/\s*\(.*\)$/, ''));
          if (ht !== nn && !ht.includes(nn)) continue;
          const x = await wikiExtract(hit.title).catch(() => null);
          if (x && MUSIC.test(x.text.slice(0, 500))) { e = x; break; }
        }
      }
      if (!e) return null;
      const facts = makeFacts(e.text);
      return facts.length ? { facts, url: 'https://en.wikipedia.org/wiki/' + encodeURIComponent(e.title.replace(/ /g, '_')) } : null;
    })().catch(() => null));
  }
  return factCache.get(name);
}
const ABBR = /\b(U\.S|U\.K|Jr|Sr|Dr|Mr|Mrs|Ms|St|No|Vol|feat|vs|Inc|Ltd|Co|Mt|ft)\./g;
function shorten(s, max = 135) {
  s = s.trim().replace(/[;:,]$/, '');
  if (s.length <= max) return /[.!?]$/.test(s) ? s : s + '.';
  const cut = s.slice(0, max);
  const at = Math.max(cut.lastIndexOf(', '), cut.lastIndexOf('; '), cut.lastIndexOf(' and '), cut.lastIndexOf(' with '));
  if (at > 60) return cut.slice(0, at).replace(/[,;]$/, '') + '.';
  return cut.slice(0, cut.lastIndexOf(' ')) + '…';
}
function makeFacts(text) {
  let t = text.split('\n').filter(Boolean).join(' ');
  for (let i = 0; i < 3; i++) t = t.replace(/\s*\([^()]*\)/g, '');
  t = t.replace(/\s*\[[^\]]*\]/g, '').replace(/\s+/g, ' ').replace(ABBR, (m) => m.replace('.', '․'));
  const sents = t.split(/(?<=[.!?])\s+(?=[A-Z0-9"“‘'])/).map((s) => s.replace(/․/g, '.').trim()).filter((s) => s.length > 25);
  if (!sents.length) return [];
  const KEY = /grammy|award|best[- ]selling|million|billion|number[- ]one|no\. ?1|record|first|hall of fame|platinum|diamond|debut|chart|billboard|oscar|brit|formed|founded|highest|most|youngest|only|sold|streamed|won|nominated|breakthrough|known for|signed|viral|tour/gi;
  const scored = sents.slice(1).map((s, i) => {
    const k = (s.match(KEY) || []).length;
    return { s, i, score: k * 2 + (/\d/.test(s) ? 1 : 0) - (s.length > 240 ? 2 : 0) };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 2).sort((a, b) => a.i - b.i);
  const picks = [sents[0], ...scored.map((x) => x.s)];
  if (picks.length < 2 && sents[1]) picks.push(sents[1]);
  return picks.slice(0, 3).map((s) => shorten(s));
}

// ---------- audio (two elements, both unlocked on the Start tap for iOS) ----------
const audios = [$('audio-a'), $('audio-b')];
let silentUrl = null;
function makeSilentWav() {
  const n = 800, buf = new ArrayBuffer(44 + n), v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, 8000, true); v.setUint32(28, 8000, true);
  v.setUint16(32, 1, true); v.setUint16(34, 8, true); w(36, 'data'); v.setUint32(40, n, true);
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128);
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}
let unlockP = Promise.resolve();
let audioUnlocked = false;
function unlockAudio() {
  if (audioUnlocked) return;
  if (!silentUrl) silentUrl = makeSilentWav();
  unlockP = Promise.all(audios.map((a) => {
    a.src = silentUrl;
    const p = a.play();
    return (p ? p.then(() => a.pause()) : Promise.resolve()).catch(() => {});
  })).then(() => { audioUnlocked = true; });
}
function stopAudio() { audios.forEach((a) => { try { a.pause(); } catch {} }); }
let lastEl = null;
function nextAudioEl() { const el = lastEl === audios[0] ? audios[1] : audios[0]; lastEl = el; return el; }

// ---------- game state ----------
const G = {
  len: 10, mode: 'mix', round: 0, score: 0, streak: 0, bestStreak: 0, results: [],
  used: new Set(), usedKeys: new Set(), decoyUse: new Map(), seq: [], qKnown: [], cur: null, nextP: null, nextR: null,
  answered: true, t0: null, raf: 0, cardTimer: 0, token: 0,
};
const settings = {
  mode: LS.get('ntt.mode') || 'mix',
  len: parseInt(LS.get('ntt.len') || '10', 10),
  lang: LS.get('ntt.lang') === 'he' ? 'he' : 'en',
};
const bestKey = () => bestKeyFor(settings.len, settings.mode, settings.lang);
function renderBest() {
  const b = LS.get(bestKey());
  $('best-val').textContent = b == null ? '–' : fmtScore(parseInt(b, 10));
}
function renderSeg() {
  document.querySelectorAll('#seg-mode button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === settings.mode)));
  document.querySelectorAll('#seg-len button').forEach((b) => b.setAttribute('aria-checked', String(+b.dataset.v === settings.len)));
  document.querySelectorAll('#seg-lang button').forEach((b) => b.setAttribute('aria-checked', String(b.dataset.v === settings.lang)));
  renderBest();
}

// Remember the last 300 songs played on this device so new games favour songs you haven't heard lately.
const RECENT = new Set((() => { try { return JSON.parse(LS.get('ntt.recent') || '[]'); } catch { return []; } })());
function rememberHeard(id) {
  RECENT.delete(id); RECENT.add(id);
  const arr = [...RECENT].slice(-300);
  LS.set('ntt.recent', JSON.stringify(arr));
}
function takeCandidate(src) {
  if (src === 'known') {
    while (G.qKnown.length) {
      const t = G.qKnown.pop();
      if (!G.used.has(t.id) && !G.usedKeys.has(t.key)) return t;
    }
    return null;
  }
  let avail = P.disc.filter((t) => !G.used.has(t.id) && !G.usedKeys.has(t.key) && trackLang(t) === G.lang);
  const fresh = avail.filter((t) => !RECENT.has(t.id));
  if (fresh.length) avail = fresh;
  return avail.length ? avail[rand(avail.length)] : null;
}
async function pickCandidate(src) {
  let t = takeCandidate(src);
  if (!t && src === 'discover') {
    for (let i = 0; i < 6 && !t; i++) { const n = await discoverBatch(G.lang); t = takeCandidate(src); if (!n && !((P.qBy && P.qBy[G.lang]) || []).some((q) => !q.done)) break; }
  }
  return t;
}
function diagText() {
  return 'clips ' + DIAG.itOk + '/' + DIAG.itFail + '/' + DIAG.itRate + ', dz ' + DIAG.dzOk + ', nomatch ' + DIAG.noMatch + ', noopts ' + DIAG.noOpts + ', nocand ' + DIAG.noCand + ', known ' + P.known.length + ', disc ' + discCount(G.lang) + ', ' + G.lang + (DIAG.itErr ? ', ' + DIAG.itErr : '');
}
function genresOf(t) {
  const g = P.artistGenres.get(t.artists[0].id);
  if (g && g.length) return g;
  return t.bucket && !t.bucket.startsWith('era') && !t.bucket.startsWith('artist:') ? [t.bucket] : [];
}
function buildOptions(t) {
  const tg = new Set(genresOf(t));
  const nt = normTitle(t.name), na = norm(t.artists[0].name);
  const inLang = (c) => trackLang(c) === G.lang;
  const same = (t.src === 'known' ? P.known : P.disc).filter(inLang);
  const other = (t.src === 'known' ? P.disc : P.known).filter(inLang);
  const cands = [];
  const consider = (c, poolBonus) => {
    if (c.id === t.id || c.key === t.key) return;
    const ct = normTitle(c.name), ca = norm(c.artists[0].name);
    if (ct === nt || ca === na) return;
    let s = poolBonus + Math.random() * 1.5;
    s += genresOf(c).filter((g) => tg.has(g)).length ? 3 : 0;
    if (t.bucket && c.bucket === t.bucket) s += 2;
    s -= (G.decoyUse.get(c.id) || 0) * 2 + (G.used.has(c.id) ? 1 : 0) + (RECENT.has(c.id) ? 1 : 0);
    if (t.year && c.year) { const dy = Math.abs(t.year - c.year); s += dy <= 3 ? 3 : dy <= 7 ? 2 : dy <= 12 ? 1 : 0; }
    cands.push({ c, s, ct, ca });
  };
  same.forEach((c) => consider(c, 2));
  if (cands.length < 8) other.forEach((c) => consider(c, 0));
  cands.sort((a, b) => b.s - a.s);
  const top = shuffle(cands.slice(0, 10));
  const pick = [], titles = new Set([nt]), arts = new Set([na]);
  for (const x of top.concat(cands.slice(10))) {
    if (pick.length === 3) break;
    if (titles.has(x.ct) || arts.has(x.ca)) continue;
    titles.add(x.ct); arts.add(x.ca); pick.push(x.c);
    G.decoyUse.set(x.c.id, (G.decoyUse.get(x.c.id) || 0) + 1);
  }
  if (pick.length < 3) return null;
  const opts = shuffle([t, ...pick]);
  return { options: opts, correct: opts.indexOf(t) };
}
function loadExtras(t) {
  const a = t.artists[0];
  const ex = { artist: null, liked: null, following: null, factsP: getFacts(a.name) };
  ex.ready = Promise.allSettled([
    getArtist(a.id).then((x) => { ex.artist = x; }),
    libContains([t.uri, 'spotify:artist:' + a.id]).then((c) => {
      ex.liked = !!c[t.uri]; ex.following = !!c['spotify:artist:' + a.id];
    }),
  ]);
  return ex;
}
async function prepareRound(idx, token) {
  let src = G.seq[idx] || 'known';
  for (let tries = 0; tries < 14; tries++) {
    if (token !== G.token) return null;
    let t = await pickCandidate(src);
    if (!t && G.mode === 'mix') { src = src === 'known' ? 'discover' : 'known'; t = await pickCandidate(src); }
    if (!t) { DIAG.noCand++; return null; }
    G.used.add(t.id); G.usedKeys.add(t.key);
    const built = buildOptions(t);
    if (!built) { DIAG.noOpts++; continue; }
    const clip = await findClip(t).catch(() => null);
    if (token !== G.token) return null;
    if (!clip) { DIAG.noMatch++; continue; }
    const el = nextAudioEl();
    await unlockP;
    el.src = clip.url;
    try { el.load(); } catch {}
    return { track: t, clip, el, options: built.options, correct: built.correct, src, extras: loadExtras(t) };
  }
  return null;
}
function queueNext() {
  const idx = G.round + 1;
  G.nextR = null;
  if (idx >= G.len) { G.nextP = null; return; }
  const token = G.token;
  G.nextP = prepareRound(idx, token).then((r) => { if (token === G.token) G.nextR = r; return r; }).catch(() => null);
}

// ---------- game flow ----------
async function startGame() {
  unlockAudio(); // must run inside the tap
  buzz();
  const token = ++G.token;
  Object.assign(G, {
    len: settings.len, mode: settings.mode, lang: settings.lang, round: 0, score: 0, streak: 0, bestStreak: 0, results: [],
    used: new Set(), usedKeys: new Set(), decoyUse: new Map(), cur: null, nextP: null, nextR: null, answered: true, t0: null,
  });
  const half = Math.floor(G.len / 2);
  G.seq = G.mode === 'mix'
    ? shuffle(Array.from({ length: G.len }, (_, i) => (i < half ? 'known' : 'discover')))
    : Array(G.len).fill(G.mode);
  show('count');
  $('count-num').textContent = '';
  $('count-msg').textContent = 'Finding songs…';
  try {
    if (!P.knownP) P.knownP = loadKnown();
    await P.knownP;
    if (G.mode !== 'known') {
      $('count-msg').textContent = 'Digging for new music…';
      await ensureDiscover(G.mode === 'discover' ? 10 : 6, G.lang);
    }
    // Songs heard in recent games go to the back of the line.
    const mine = P.known.filter((t) => trackLang(t) === G.lang);
    const fresh = shuffle(mine.filter((t) => !RECENT.has(t.id)));
    const heard = shuffle(mine.filter((t) => RECENT.has(t.id)));
    G.qKnown = heard.concat(fresh);
    if (G.mode !== 'discover' && mine.length < 8) throw Object.assign(new Error('few'), { msg: 'Not enough ' + LANG_NAMES[G.lang] + ' songs in your library yet (found ' + mine.length + '). Try Discover.' });
    if (G.mode === 'discover' && discCount(G.lang) < 4) throw Object.assign(new Error('few'), { msg: 'Could not find new songs for your taste right now. Try again or pick Songs I Know.' });
    $('count-msg').textContent = 'Loading the first clip…';
    const first = await prepareRound(0, token);
    if (token !== G.token) return;
    if (!first) throw Object.assign(new Error('noclip'), { msg: 'Could not find playable clips right now. Please try again. (Details: ' + diagText() + ')' });
    G.cur = first;
    if (G.mode !== 'known') ensureDiscover(Math.min(G.len + 10, 45), G.lang).catch(() => {});
    queueNext();
    await countdown(token);
    if (token !== G.token) return;
    playRound();
  } catch (e) {
    if (token !== G.token || e.auth) return;
    if (P.knownP && e !== undefined && !P.known.length) P.knownP = null;
    show('start');
    showErr('start-err', e.msg || (e.rate ? 'Spotify has hit its request limit for this app. Wait a few minutes and try again.'
      : e.net ? 'No connection to Spotify. Check your internet and try again.'
      : e.status === 403 ? 'Spotify refused a request (' + (e.path || '?') + (e.body && e.body.error && e.body.error.message ? ': ' + String(e.body.error.message).slice(0, 80) : '') + '). If this keeps happening, check that your account is listed under User Management in your Spotify developer app.'
      : 'Something went wrong loading songs. Please try again.' + (e.status ? ' (Spotify ' + e.status + ' ' + (e.path || '') + ')' : '')));
  }
}
async function countdown(token) {
  $('count-msg').textContent = 'Get ready';
  for (const n of ['3', '2', '1']) {
    if (token !== G.token) return;
    const el = $('count-num');
    el.textContent = n; el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop');
    try { navigator.vibrate && navigator.vibrate(15); } catch {}
    await sleep(900);
  }
}
function renderHud() {
  $('round-label').textContent = 'Song ' + (G.round + 1) + ' / ' + G.len + ' · ' + MODE_NAMES[G.mode] + ' · ' + LANG_NAMES[G.lang];
  $('score').textContent = fmtScore(G.score);
  document.querySelector('.hud-score').classList.toggle('neg', G.score < 0);
  const s = $('streak');
  s.hidden = G.streak < 2;
  s.textContent = 'Streak ' + G.streak + (G.streak % 3 === 2 ? ' · bonus next' : '');
}
function playRound() {
  const r = G.cur;
  show('round');
  renderHud();
  const box = $('answers');
  box.className = 'answers';
  box.innerHTML = '';
  r.options.forEach((o, i) => {
    const b = document.createElement('button');
    b.className = 'ans';
    b.setAttribute('aria-label', o.name + ' — ' + o.artists.map((a) => a.name).join(', '));
    const t = document.createElement('span'); t.className = 't'; t.textContent = o.name;
    const a = document.createElement('span'); a.className = 'a'; a.textContent = o.artists.map((x) => x.name).join(', ');
    t.dir = 'auto'; a.dir = 'auto';
    b.append(t, a);
    b.addEventListener('click', () => answer(i));
    box.appendChild(b);
  });
  $('disc-q').textContent = '?';
  $('disc').style.background = '';
  $('timer-fill').style.transform = 'scaleX(1)';
  $('timer-pts').textContent = '1000';
  $('round-status').textContent = 'Listen…';
  G.answered = false; G.t0 = null;
  cancelAnimationFrame(G.raf);
  const el = r.el;
  stopAudio();
  const begin = () => {
    if (G.t0 != null || G.cur !== r) return;
    G.t0 = performance.now();
    $('disc').classList.add('playing'); $('eq').classList.add('on');
    $('round-status').textContent = 'Which song is this?';
    tick();
  };
  el.onplaying = begin;
  el.onerror = () => { if (G.cur === r && !G.answered && G.t0 == null) skipBroken(r); };
  try { el.currentTime = 0; } catch {}
  const p = el.play();
  if (p && p.catch) p.catch(() => {
    if (G.cur !== r) return;
    $('round-status').textContent = 'Tap the record to play';
    $('disc').onclick = () => { $('disc').onclick = null; el.play().catch(() => {}); };
  });
  // If the clip is slow to start, begin the clock anyway so the round can't hang.
  setTimeout(() => { if (G.cur === r && G.t0 == null && !el.paused) begin(); }, 4000);
  setTimeout(() => { if (G.cur === r && G.t0 == null && !G.answered && el.readyState < 2) skipBroken(r); }, 9000);
  if (!G.nextP) queueNext();
}
async function skipBroken(r) {
  if (G.cur !== r) return;
  G.cur = null;
  toast('That clip would not play. Next one…');
  const n = G.nextR || await G.nextP;
  if (!n) return endGame(true);
  G.cur = n; G.nextP = null; G.nextR = null;
  playRound();
}
function tick() {
  if (G.answered || G.t0 == null) return;
  const t = (performance.now() - G.t0) / 1000;
  const left = Math.max(0, 1 - t / ROUND_SECONDS);
  $('timer-fill').style.transform = 'scaleX(' + left + ')';
  $('timer-pts').textContent = String(Math.max(100, Math.round(1000 - 60 * t)));
  $('timer-fill').classList.toggle('low', t >= 15);
  if (t >= ROUND_SECONDS) return timeUp();
  G.raf = requestAnimationFrame(tick);
}
function revealDisc(r) {
  $('disc').classList.remove('playing'); $('eq').classList.remove('on');
  const img = r.track.album.images[r.track.album.images.length > 1 ? 1 : 0];
  $('disc-q').textContent = img ? '' : '✓';
  const lbl = document.querySelector('.disc-label');
  lbl.style.background = img ? 'center/cover no-repeat url("' + encodeURI(img.url) + '")' : '';
}
function popPoints(main, bonus, cls) {
  const p = $('points-pop');
  p.className = 'points-pop';
  p.textContent = main;
  if (bonus) { const s = document.createElement('div'); s.style.fontSize = '22px'; s.textContent = '+100 streak bonus'; p.appendChild(s); }
  void p.offsetWidth;
  p.className = 'points-pop show ' + cls;
}
function animateScore(from, to) {
  const el = $('score'), t0 = performance.now();
  const step = (now) => {
    const k = Math.min(1, (now - t0) / 500);
    el.textContent = fmtScore(Math.round(from + (to - from) * (1 - Math.pow(1 - k, 3))));
    if (k < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
  document.querySelector('.hud-score').classList.toggle('neg', to < 0);
}
function answer(i) {
  if (G.answered || !G.cur) return;
  const r = G.cur;
  G.answered = true;
  cancelAnimationFrame(G.raf);
  const t = G.t0 == null ? 0 : (performance.now() - G.t0) / 1000;
  const ok = i === r.correct;
  let pts, bonus = 0;
  if (ok) {
    pts = Math.max(100, Math.round(1000 - 60 * t));
    G.streak++;
    if (G.streak % 3 === 0) bonus = 100;
  } else { pts = -250; G.streak = 0; }
  G.bestStreak = Math.max(G.bestStreak, G.streak);
  const before = G.score;
  G.score += pts + bonus;
  const btns = [...$('answers').children];
  $('answers').classList.add('locked');
  btns.forEach((b, j) => {
    if (j === r.correct) b.classList.add('correct');
    else if (!ok) b.classList.add('wrong');
    else b.classList.add('dim');
  });
  btns[i].classList.add('picked');
  buzz(ok ? 'good' : 'bad');
  popPoints(fmtPts(pts), bonus, ok ? 'good' : 'bad');
  renderHud(); $('score').textContent = fmtScore(before);
  animateScore(before, G.score);
  revealDisc(r);
  $('round-status').textContent = ok ? 'Correct!' : 'Not quite';
  G.results.push({ r, ok, timedOut: false, time: t, pts: pts + bonus });
  rememberHeard(r.track.id);
  G.cardTimer = setTimeout(() => openCard(r), 1000);
}
function timeUp() {
  const r = G.cur;
  if (G.answered || !r) return;
  G.answered = true;
  G.streak = 0;
  $('timer-fill').style.transform = 'scaleX(0)';
  $('timer-pts').textContent = '0';
  $('answers').classList.add('locked');
  [...$('answers').children].forEach((b, j) => b.classList.add(j === r.correct ? 'correct' : 'dim'));
  popPoints('0', 0, 'zero');
  revealDisc(r);
  renderHud();
  $('round-status').textContent = "Time's up";
  G.results.push({ r, ok: false, timedOut: true, time: null, pts: 0 });
  rememberHeard(r.track.id);
  G.cardTimer = setTimeout(() => openCard(r), 1000);
}

// ---------- song card ----------
function bigImage(imgs) { return (imgs && imgs[0] && imgs[0].url) || ''; }
function setBtn(btn, on, onText, offText) {
  btn.textContent = on ? onText : offText;
  btn.classList.toggle('on', !!on);
}
function openCard(r) {
  if (G.cur !== r) return;
  const t = r.track;
  const res = G.results[G.results.length - 1];
  show('card');
  document.querySelector('.card-scroll').scrollTop = 0;
  $('card-art').src = bigImage(t.album.images);
  $('card-art').alt = 'Album art for ' + t.album.name;
  const badge = $('card-result');
  badge.textContent = res.timedOut ? "Time's up · 0" : (res.ok ? 'Correct · ' : 'Wrong · ') + fmtPts(res.pts);
  badge.className = 'card-result ' + (res.timedOut ? 'zero' : res.ok ? 'good' : 'bad');
  $('card-title').textContent = t.name;
  $('card-artist').textContent = t.artists.map((a) => a.name).join(', ');
  $('card-album').textContent = t.album.name + (t.year ? ' · ' + t.year : '');
  const like = $('btn-like'), follow = $('btn-follow');
  setBtn(like, false, 'Liked ✓', '♥ Add to Liked Songs');
  setBtn(follow, false, 'Following ✓', '+ Follow Artist');
  like.disabled = follow.disabled = false;
  $('btn-open').href = 'https://open.spotify.com/track/' + t.id;
  // artist block
  const a0 = t.artists[0];
  $('artist-name').textContent = a0.name;
  $('artist-img').src = ''; $('artist-img').style.visibility = 'hidden';
  $('artist-stats').textContent = '';
  $('artist-genres').innerHTML = '';
  const facts = $('artist-facts');
  facts.innerHTML = '<li class="skel"></li><li class="skel" style="width:80%"></li>';
  $('facts-src').hidden = true;
  const ex = r.extras;
  ex.ready.then(() => {
    if (G.cur !== r) return;
    setBtn(like, ex.liked, 'Liked ✓', '♥ Add to Liked Songs');
    setBtn(follow, ex.following, 'Following ✓', '+ Follow Artist');
    const a = ex.artist;
    if (a) {
      const img = bigImage(a.images);
      if (img) { $('artist-img').src = img; $('artist-img').style.visibility = 'visible'; }
      const bits = [];
      if (a.followers && typeof a.followers.total === 'number') bits.push(a.followers.total.toLocaleString('en-US') + ' followers');
      if (typeof a.popularity === 'number') bits.push('Popularity ' + a.popularity + '/100');
      $('artist-stats').textContent = bits.join(' · ');
      const g = $('artist-genres');
      (a.genres || []).slice(0, 5).forEach((x) => { const s = document.createElement('span'); s.textContent = x; g.appendChild(s); });
    }
  });
  ex.factsP.then((f) => {
    if (G.cur !== r) return;
    facts.innerHTML = '';
    if (!f) { const li = document.createElement('li'); li.textContent = 'No Wikipedia summary found for this artist.'; facts.appendChild(li); return; }
    f.facts.forEach((s) => { const li = document.createElement('li'); li.textContent = s; facts.appendChild(li); });
    $('facts-src').hidden = false;
  });
}
async function doLike(btn, item) {
  const t = item.r.track, ex = item.r.extras;
  if (ex.liked || btn.disabled) return;
  buzz();
  btn.disabled = true;
  try { await libSave(t.uri); ex.liked = true; }
  catch (e) { if (!e.auth) toast(e.status === 403 ? 'Spotify did not allow saving. Check your app settings.' : 'Could not save. Try again.'); }
  btn.disabled = false;
  syncButtons(item);
}
async function doFollow(btn, item) {
  const a = item.r.track.artists[0], ex = item.r.extras;
  if (ex.following || btn.disabled) return;
  buzz();
  btn.disabled = true;
  try { await libSave('spotify:artist:' + a.id); ex.following = true; }
  catch (e) { if (!e.auth) toast(e.status === 403 ? 'Spotify did not allow following. Check your app settings.' : 'Could not follow. Try again.'); }
  btn.disabled = false;
  syncButtons(item);
}
function syncButtons(item) {
  const ex = item.r.extras;
  if (G.cur === item.r) {
    setBtn($('btn-like'), ex.liked, 'Liked ✓', '♥ Add to Liked Songs');
    setBtn($('btn-follow'), ex.following, 'Following ✓', '+ Follow Artist');
  }
  if (item.likeBtn) setBtn(item.likeBtn, ex.liked, 'Liked ✓', '♥ Like');
  if (item.followBtn) setBtn(item.followBtn, ex.following, 'Following ✓', '+ Follow');
  // Same artist may appear twice in one game: keep their follow buttons in sync.
  if (ex.following) G.results.forEach((x) => {
    if (x !== item && x.r.track.artists[0].id === item.r.track.artists[0].id && !x.r.extras.following) { x.r.extras.following = true; syncButtons(x); }
  });
}
function openInSpotify(id) {
  const web = 'https://open.spotify.com/track/' + id;
  let left = false;
  const onHide = () => { left = true; };
  document.addEventListener('visibilitychange', onHide, { once: true });
  location.href = 'spotify:track:' + id;
  setTimeout(() => { document.removeEventListener('visibilitychange', onHide); if (!left && !document.hidden) location.href = web; }, 1400);
}
function nextSong() {
  const r = G.cur;
  if (!r || !G.answered) return;
  buzz();
  clearTimeout(G.cardTimer);
  G.round++;
  if (G.round >= G.len) return endGame(false);
  r.el.pause();
  if (G.nextR) {
    G.cur = G.nextR; G.nextR = null; G.nextP = null;
    playRound(); // play() runs inside this tap
    return;
  }
  // Next clip still loading: show the round screen in a waiting state.
  G.cur = null;
  show('round');
  renderHud();
  $('answers').className = 'answers loading';
  $('answers').innerHTML = '';
  $('round-status').textContent = 'Loading next song…';
  $('disc').classList.remove('playing');
  const waitP = G.nextP || Promise.resolve(null);
  waitP.then((n) => {
    if (!n) return endGame(true);
    G.cur = n; G.nextP = null; G.nextR = null;
    playRound();
  });
}

// ---------- end screen ----------
function endGame(early) {
  stopAudio();
  cancelAnimationFrame(G.raf);
  G.token++;
  const res = G.results;
  if (!res.length) { show('start'); showErr('start-err', 'Could not load enough playable songs. Please try again.'); return; }
  if (early) toast('Ran out of playable songs, so the game ended early.', 4000);
  const correct = res.filter((x) => x.ok);
  const answered = res.filter((x) => !x.timedOut);
  $('end-mode').textContent = MODE_NAMES[G.mode] + ' · ' + LANG_NAMES[G.lang] + ' · ' + res.length + ' songs';
  const fs = $('final-score');
  fs.textContent = fmtScore(G.score);
  fs.classList.toggle('neg', G.score < 0);
  $('st-acc').textContent = Math.round((correct.length / res.length) * 100) + '%';
  $('st-avg').textContent = answered.length ? fmtSec(answered.reduce((s, x) => s + x.time, 0) / answered.length) : '–';
  $('st-fast').textContent = correct.length ? fmtSec(Math.min(...correct.map((x) => x.time))) : '–';
  $('st-streak').textContent = String(G.bestStreak);
  const key = bestKeyFor(G.len, G.mode, G.lang);
  const prev = LS.get(key);
  const fb = $('final-best');
  if (!early && (prev == null || G.score > parseInt(prev, 10))) {
    LS.set(key, String(G.score));
    fb.textContent = prev == null ? 'First score saved as your Best' : 'New best! Previous ' + fmtScore(parseInt(prev, 10));
    fb.classList.add('new');
    buzz('good');
  } else {
    fb.textContent = 'Best ' + fmtScore(parseInt(prev == null ? G.score : prev, 10));
    fb.classList.remove('new');
  }
  const ul = $('end-list');
  ul.innerHTML = '';
  res.forEach((item) => {
    const t = item.r.track;
    const li = document.createElement('li');
    const img = document.createElement('img');
    const im = t.album.images; img.src = (im[im.length - 1] || im[0] || {}).url || ''; img.alt = ''; img.loading = 'lazy';
    const info = document.createElement('div');
    const tt = document.createElement('div'); tt.className = 'el-t'; tt.textContent = t.name;
    const aa = document.createElement('div'); aa.className = 'el-a'; aa.textContent = t.artists.map((a) => a.name).join(', ') + (t.year ? ' · ' + t.year : '');
    const rr = document.createElement('div');
    rr.className = 'el-r ' + (item.timedOut ? 'zero' : item.ok ? 'good' : 'bad');
    rr.textContent = item.timedOut ? "Time's up · 0" : (item.ok ? 'Correct · ' + fmtSec(item.time) + ' · ' : 'Wrong · ') + fmtPts(item.pts);
    info.append(tt, aa, rr);
    const btns = document.createElement('div'); btns.className = 'el-btns';
    const lb = document.createElement('button'); lb.className = 'btn pill';
    const fb2 = document.createElement('button'); fb2.className = 'btn pill';
    item.likeBtn = lb; item.followBtn = fb2;
    lb.addEventListener('click', () => doLike(lb, item));
    fb2.addEventListener('click', () => doFollow(fb2, item));
    btns.append(lb, fb2);
    li.append(img, info, btns);
    ul.appendChild(li);
    syncButtons(item);
    item.r.extras.ready.then(() => syncButtons(item));
  });
  G.cur = null;
  show('end');
  $('v-end').scrollTop = 0;
}

// ---------- start screen + boot ----------
async function enterStart() {
  show('start');
  renderSeg();
  showErr('start-err', '');
  try {
    const me = await sp('/me');
    $('hello').textContent = me && me.display_name ? 'Playing as ' + me.display_name : '';
    if (!P.knownP) { P.knownP = loadKnown(); P.knownP.catch(() => { P.knownP = null; }); }
  } catch (e) {
    if (e.auth) return;
    if (e.status === 403) {
      logout('Spotify says this account is not allowed to use the app yet. In your Spotify developer app, open User Management and add the email of your Spotify account, then connect again.');
    } else if (e.net) {
      showErr('start-err', 'No connection to Spotify. Check your internet.');
    }
  }
}
function wire() {
  $('redirect-url').value = redirectUri();
  $('btn-copy').addEventListener('click', async () => {
    const v = redirectUri();
    try { await navigator.clipboard.writeText(v); toast('Copied'); }
    catch { const i = $('redirect-url'); i.focus(); i.select(); toast('Selected. Tap Copy in the menu.'); }
  });
  $('btn-save-id').addEventListener('click', () => {
    const v = $('client-id').value.trim();
    if (!/^[0-9a-f]{32}$/i.test(v)) { showErr('setup-err', 'That does not look like a Client ID. It is 32 letters and numbers, shown on your Spotify app page.'); return; }
    LS.set('ntt.clientId', v);
    showErr('setup-err', '');
    show('login');
  });
  $('btn-login').addEventListener('click', () => { buzz(); login(); });
  $('btn-reset-id').addEventListener('click', () => { $('client-id').value = clientId(); show('setup'); });
  $('btn-logout').addEventListener('click', () => { P.knownP = null; P.known = []; P.knownIds.clear(); P.knownKeys.clear(); P.disc = []; P.discIds.clear(); P.discKeys.clear(); logout(''); });
  document.querySelectorAll('#seg-mode button').forEach((b) => b.addEventListener('click', () => { buzz(); settings.mode = b.dataset.v; LS.set('ntt.mode', settings.mode); renderSeg(); }));
  document.querySelectorAll('#seg-len button').forEach((b) => b.addEventListener('click', () => { buzz(); settings.len = +b.dataset.v; LS.set('ntt.len', String(settings.len)); renderSeg(); }));
  document.querySelectorAll('#seg-lang button').forEach((b) => b.addEventListener('click', () => { buzz(); settings.lang = b.dataset.v; LS.set('ntt.lang', settings.lang); renderSeg(); }));
  $('btn-start').addEventListener('click', () => { showErr('start-err', ''); startGame(); });
  $('btn-again').addEventListener('click', () => startGame());
  $('btn-change').addEventListener('click', () => { buzz(); enterStart(); });
  $('btn-next').addEventListener('click', nextSong);
  $('btn-like').addEventListener('click', (e) => { const it = G.results[G.results.length - 1]; if (it) doLike(e.currentTarget, it); });
  $('btn-follow').addEventListener('click', (e) => { const it = G.results[G.results.length - 1]; if (it) doFollow(e.currentTarget, it); });
  $('btn-open').addEventListener('click', (e) => { e.preventDefault(); const it = G.results[G.results.length - 1]; if (it) openInSpotify(it.r.track.id); });
  syncNet();
}
async function boot() {
  wire();
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  const q = new URLSearchParams(location.search);
  if (q.has('code') || q.has('error')) {
    show('login');
    const r = await handleRedirect();
    if (r.error) { showErr('login-err', r.error); return; }
  }
  if (!clientId()) { show('setup'); return; }
  if (!getTokens()) { show('login'); return; }
  enterStart();
}
// Exposed for automated tests only.
window.__ntt = { G, P, makeFacts, bestClip, normTitle, buildOptions };
boot();
})();
