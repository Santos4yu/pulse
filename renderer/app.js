// Pulse app screen.
// Two places music can come from:
//   "inside"  – YouTube Music / SoundCloud running inside Pulse (reported by the main process)
//   "outside" – any other app Windows knows about: Spotify, Apple Music, browser tabs… (reported by the helper)
// Whichever is playing is shown; play/pause/skip go to it.
const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const body = document.body;

let npcOn = false;
let lstyle = localStorage.getItem('pulse.lstyle') || 'poster';
let previewTimer = null;
const LYRIC_LEAD = 0.12;   // a line appears just before it is sung; its words wait for the singer
const HISTORY_MAX = 14;
const SOURCES = {
  ytmusic: { name: 'YouTube Music', inside: true },
  soundcloud: { name: 'SoundCloud', inside: true },
  spotify: { name: 'Spotify', inside: false },
};

const blank = () => ({ track: null, lyrics: null, lyricsStatus: 'idle', pos: 0, dur: 0, playing: false, at: performance.now() });
const outside = blank();
const inside = { ...blank(), service: null };
let origin = 'outside';               // which one the screen is showing

let ws = null;
let shownTrack = null;
let lyricLines = null;
let lyricIndex = -2;
let incoming = 0, mids = 0, kick = 0, shown = 0;
let history = loadHistory();
let source = localStorage.getItem('pulse.source') || 'ytmusic';
let lyricsOn = localStorage.getItem('pulse.lyrics') !== 'off';
let pageOpen = false;                // service page visible?
let overlay = null;                  // 'search' | 'src' | 'settings' | null
let videoBg = localStorage.getItem('pulse.videobg') !== 'off';   // music video behind the screen
let bgShown = null;                  // service whose video is behind the screen now
let volume = 1, volDragging = false, volBeforeMute = 0.7;
let accent = [255, 61, 139];
// exact word timing (further down): what the helper says about it, and the song it is learning
const EXACT_LEAD = 0.02;                           // words need a moment to appear
const ear = { state: '', pct: 0, mb: 367, error: '', slow: false, key: '', sig: '', hold: 0, last: null, heard: 0, swap: -9999 };
const exactOn = () => localStorage.getItem('pulse.exact') === 'on';

// ------------------------------------------------------------ helper link
function connect() {
  ws = new WebSocket(`ws://127.0.0.1:${window.pulse.port}`);
  ws.onmessage = (e) => handle(JSON.parse(e.data));
  ws.onopen = () => earHello();
  ws.onclose = () => setTimeout(connect, 1000);
  ws.onerror = () => ws.close();
}
function command(cmd, extra = {}) {
  if (ws && ws.readyState === WebSocket.OPEN) { ws.send(JSON.stringify({ cmd, ...extra })); return true; }
  return false;
}

function handle(msg) {
  switch (msg.type) {
    case 'track':
      outside.track = msg.track;
      outside.lyrics = null; outside.lyricsStatus = msg.track ? 'loading' : 'idle';
      if (origin === 'outside') refresh();
      break;
    case 'lyrics':
      outside.lyrics = msg.lines; outside.lyricsStatus = msg.status || 'none';
      outside.songLen = msg.song_duration || 0; outside.lyricsId = msg.id || null;
      if (origin === 'outside') showLyrics(outside);
      usePickedLyrics(outside);
      break;
    case 'position':
      outside.pos = msg.position; outside.dur = msg.duration || outside.dur;
      outside.playing = msg.playing; outside.at = performance.now();
      chooseOrigin();
      break;
    case 'lyrics_for':
      if (msg.videoId && inside.videoId && msg.videoId !== inside.videoId) break;   // for the version before a switch
      if (inside.track && msg.title === inside.track.title && msg.artist === inside.track.artist) {
        inside.lyrics = msg.lines; inside.lyricsStatus = msg.status || 'none';
        inside.songLen = msg.song_duration || 0; inside.lyricsId = msg.id || null;
        if (origin === 'inside') showLyrics(inside);
        usePickedLyrics(inside);
      }
      break;
    case 'words_state': earState(msg); break;
    case 'words': earWords(msg); break;
    case 'lyrics_options': showLyricOptions(msg); break;
    case 'lyrics_pick': takePickedLyrics(msg); break;
    case 'audio_out': audioOut = { name: msg.name || '', bt: !!msg.bt }; showTiming(); break;
    case 'beat':
      incoming = msg.level; mids = msg.mids || 0;
      if (msg.ts && compKey) compSync.hear(msg.ts, msg.e);
      if (msg.beat) kick = 1;
      if (msg.v && (msg.vf || 0) > 0.55) vocalAt = performance.now();
      if (typeof msg.vp === 'number') syncHear(msg.vp);
      break;
    case 'search': onSearchResults(msg); break;
    case 'artist': showArtistPage(msg); break;
    case 'album': showAlbumPage(msg); break;
    case 'search_error': setSearchMsg(msg.message, true); break;
    case 'opened': toast('Opened in Spotify. Press play on the top result.'); break;
    case 'options': $('opt-videos').checked = !!msg.follow_videos; break;
    case 'volume':
      if (msg.ok && origin === 'outside' && !volDragging) showVolume(msg.level);
      break;
  }
}

// What YouTube Music / SoundCloud inside Pulse are playing (every 0.5s).
window.pulse.svc.onState((s) => {
  if (!s) { inside.playing = false; chooseOrigin(); return; }
  // Ads: show them as "Ad" and keep them out of Continue Playing.
  const t = s.ad
    ? { title: 'Ad', artist: `${s.name} · your song starts after this`, album: '', art: null, app: s.name, ad: true }
    : { title: tidyTitle(s.title, s.artist), artist: tidyArtist(s.artist), album: s.album || '', art: sharperArt(s.art), app: s.name };
  const changed = !sameSong(t, inside.track);
  inside.service = s.service;
  const now = performance.now();
  // the report says when the player read its time: count from then, not from when it arrived
  const at = s.at ? Math.min(now, Math.max(now - 1000, s.at - performance.timeOrigin)) : now;
  // just after a seek, a report already on its way still has the old time: skip it
  const g = inside.seekGuard;
  const stale = g && now < g.until && Math.abs(s.pos - (g.t + (s.playing ? (at - g.at) / 1000 : 0))) > 1.5;
  if (g && !stale) inside.seekGuard = null;
  if (!stale) { inside.pos = s.pos; inside.at = at; }
  inside.dur = s.dur; inside.playing = s.playing;
  // another recording started (the next song, or the switch to its music video):
  // the time starts over, and its lyrics are asked for again
  const vid = s.service === 'ytmusic' ? s.videoId || '' : '';
  if (vid && inside.vid && vid !== inside.vid && !changed) {
    inside.wantLyrics = !t.ad; inside.changedAt = now; inside.durSeen = -1;
    if (origin === 'inside') { posClock.src = null; lyricIndex = -2; }
  }
  if (vid !== inside.vid) inside.vidAt = now;
  inside.vid = vid;
  inside.hasVideo = !!s.hasVideo;
  if (s.palette && origin === 'inside') takePalette(s.palette);
  else if (origin === 'inside' && !s.hasVideo) setLyricColors(...coverPair);
  inside.liked = !!s.liked; inside.videoId = s.videoId || ''; inside.repeat = s.repeat || 'off'; inside.shuffle = !!s.shuffle;
  if (origin === 'inside') showToggles();
  if (origin === 'inside' && !volDragging && typeof s.volume === 'number') showVolume(s.volume);
  if (changed) {
    inside.track = t;
    inside.lyrics = null; inside.lyricsStatus = t.ad ? 'idle' : 'loading';
    inside.wantLyrics = !t.ad; inside.changedAt = now; inside.songLen = 0; inside.durSeen = -1;
    inside.oldDur = inside.lastDur || 0; inside.oldVid = inside.lastVid || '';
    if (origin === 'inside') { posClock.src = null; refresh(); }
  } else if (t.art && inside.track && !inside.track.art) {
    inside.track.art = t.art;
    if (origin === 'inside') refresh();
  }
  // Ask for lyrics once the new recording has loaded: the name changes a moment
  // before the player swaps the audio, and until then it still reports the old
  // song's length. Wait for a new track id (YouTube Music) or a new length, the
  // same in two reports in a row, so lyrics timed to this exact version are found.
  if (inside.wantLyrics) {
    const loaded = s.dur > 0 && (vid ? vid !== inside.oldVid || now - inside.changedAt > 2500 : Math.abs(s.dur - inside.oldDur) > 0.5 || now - inside.changedAt > 2500);
    const steady = loaded && Math.abs(s.dur - inside.durSeen) < 0.05;
    inside.durSeen = s.dur;
    if (steady || now - inside.changedAt > 5000) {
      inside.wantLyrics = false;
      command('lyrics_for', { title: inside.track.title, artist: inside.track.artist, album: inside.track.album, duration: s.dur || 0, videoId: vid });
    }
  }
  if (s.dur > 0) { inside.lastDur = s.dur; inside.lastVid = vid; }
  chooseOrigin();
});

// Music videos come with "(Official Video)", "ArtistVEVO", "Artist - Topic"… keep just the song.
function tidyArtist(a) { return (a || '').replace(/\s*-\s*Topic$/i, '').replace(/VEVO$/i, '').trim(); }
function tidyTitle(t, artist) {
  let s = (t || '').replace(/\s*[([][^)\]]*\b(official|video|audio|lyrics?|visuali[sz]er|hd|4k|mv)\b[^)\]]*[)\]]/gi, '').trim();
  const a = tidyArtist(artist);
  if (a && s.toLowerCase().startsWith(a.toLowerCase() + ' - ')) s = s.slice(a.length + 3);
  return s || t;
}

// SoundCloud reports tiny 80px covers; ask for the 500px version.
// Ask every image host for its biggest cover instead of the thumbnail.
function hiRes(url) {
  if (!url || url.startsWith('data:')) return url || null;
  let u = url.startsWith('//') ? `https:${url}` : url;
  u = u.replace(/-t\d+x\d+(\.\w+)$/, '-t500x500$1');                                   // SoundCloud
  if (/googleusercontent|ggpht/.test(u)) u = u.replace(/=(w\d+-h\d+|s\d+)[^/]*$/, '=w544-h544-l90-rj');   // YouTube Music
  u = u.replace(/(i\.ytimg\.com\/vi\/[\w-]+\/)(default|mqdefault|sddefault)\.jpg/, '$1hqdefault.jpg');
  u = u.replace(/\/(\d{2,3})x(\d{2,3})(bb|cc)?\.(jpg|png|webp)$/, '/600x600bb.$4');             // Apple
  return u;
}
function sharperArt(url) { return hiRes(url); }

function chooseOrigin() {
  let next = inside.playing ? 'inside' : outside.playing ? 'outside' : origin;
  if (next === 'inside' && !inside.track) next = 'outside';
  if (next !== origin) {
    origin = next; refresh();
    if (origin === 'outside') command('get_volume');
  }
  updateBackground();
  body.classList.toggle('outside', origin === 'outside');
  showToggles();
}

// Music video behind the screen (YouTube Music only; songs without a video keep the blurred cover).
let companionState = null;          // the muted video playing along with another app
function updateBackground() {
  const insideVid = videoBg && origin === 'inside' && inside.service && inside.hasVideo;
  const compVid = videoBg && origin === 'outside' && companionState && companionState.hasVideo;
  const want = pageOpen ? null : insideVid ? inside.service : compVid ? 'ytmusic' : null;
  if (want !== bgShown) { bgShown = want; window.pulse.svc.background(want); }
  body.classList.toggle('video', !!want);
}
const current = () => (origin === 'inside' ? inside : outside);

// ----------------------------------------------------------------- track
const sameSong = (a, b) => !!(a && b && a.title === b.title && a.artist === b.artist);

function appName(app) {
  const a = (app || '').toLowerCase();
  if (a.includes('spotify')) return 'Spotify';
  if (a.includes('applemusic') || a.includes('apple')) return 'Apple Music';
  if (a.includes('amazon')) return 'Amazon Music';
  if (a.includes('msedge')) return 'Edge';
  if (a.includes('chrome')) return 'Chrome';
  if (a.includes('brave')) return 'Brave';
  if (a.includes('firefox')) return 'Firefox';
  if (a.includes('zune') || a.includes('media')) return 'Media Player';
  return app ? app.replace(/\.exe$/i, '') : '';
}

function refresh() {
  const src = current();
  setTrack(src.track);
  showLyrics(src);
}

function setTrack(t) {
  const changed = !sameSong(t, shownTrack);
  shownTrack = t;

  if (!t) {
    $('hero-title').textContent = ''; $('hero-artist').textContent = '';
    $('bar-title').textContent = 'Nothing playing';
    $('bar-artist').textContent = 'Search a song or play one in any app';
    $('bar-art').src = ''; $('bg-art').classList.remove('on'); $('bg').classList.remove('on');
    $('source-chip').classList.add('hidden');
    renderHistory(); renderCards();
    return;
  }

  $('bar-title').textContent = t.title;
  $('hero-title').textContent = t.title; $('hero-artist').textContent = t.artist || '';
  $('bar-artist').textContent = [t.artist, t.album].filter(Boolean).join(' · ');
  $('bar-art').src = t.art || '';
  if (t.art) {
    $('bg-art').src = t.art; $('bg-art').classList.add('on'); pickColor(t.art); ambient.setArt(t.art);
    $('bg').style.setProperty('--art', `url("${t.art}")`); $('bg').classList.add('on');
  }
  const where = origin === 'inside' ? t.app : appName(t.app);
  $('source-name').textContent = where ? `Listening on ${where}` : '';
  $('source-chip').classList.toggle('hidden', !where);

  if (changed) { body.classList.remove('switching'); void body.offsetWidth; body.classList.add('switching'); clearTimeout(setTrack.sw); setTrack.sw = setTimeout(() => body.classList.remove('switching'), 700); }
  if (changed && !t.ad) addToHistory(t);
  else if (t.art && history[0] && sameSong(history[0], t) && !history[0].art) { history[0].art = t.art; saveHistory(); }
  renderHistory();
  renderCards();
}

// Average the brighter, more colourful pixels of the cover -> accent colour.
function pickColor(src) {
  const img = new Image();
  if (/^https?:/i.test(src)) img.crossOrigin = 'anonymous';
  img.onload = () => {
    try {
      const c = $('sampler');
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      // group the colourful pixels by hue; the two biggest groups are the cover's colours
      const bins = Array.from({ length: 12 }, () => ({ r: 0, g: 0, b: 0, w: 0, h: 0 }));
      let r = 0, g = 0, b = 0, w = 0;
      for (let i = 0; i < d.length; i += 4) {
        const R = d[i], G = d[i + 1], B = d[i + 2];
        const max = Math.max(R, G, B), min = Math.min(R, G, B);
        const sat = max ? (max - min) / max : 0, v = max / 255;
        const weight = sat * sat * v + 0.01;
        r += R * weight; g += G * weight; b += B * weight; w += weight;
        if (sat < 0.25 || v < 0.2) continue;
        const dd = max - min;
        let h = max === R ? ((G - B) / dd) % 6 : max === G ? (B - R) / dd + 2 : (R - G) / dd + 4;
        h = (h * 60 + 360) % 360;
        const k = bins[Math.floor(h / 30) % 12], kw = sat * v;
        k.r += R * kw; k.g += G * kw; k.b += B * kw; k.w += kw; k.h = Math.floor(h / 30) % 12;
      }
      const ranked = bins.map((k, i) => ({ ...k, i })).filter((k) => k.w > 0).sort((x, y) => y.w - x.w);
      const col = (k) => [k.r / k.w, k.g / k.w, k.b / k.w];
      const top = ranked[0];
      const second = top && ranked.find((k) => k !== top && k.w > top.w * 0.2 && Math.min(Math.abs(k.i - top.i), 12 - Math.abs(k.i - top.i)) >= 2);
      coverPair = lyricPair(top && top.w > 0.6 ? col(top) : null, second ? col(second) : null);
      setAccent(vivid(top && top.w > 0.6 ? col(top) : [r / w, g / w, b / w], src));
    } catch { /* image not readable; keep current colour */ }
  };
  img.src = src;
}

// Turn the cover's average colour into a clean, bright accent (never muddy/grey).
const FALLBACKS = [[255, 138, 61], [94, 214, 255], [255, 84, 170], [160, 130, 255], [80, 230, 160]];
function vivid([r, g, b], seed = '') {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  const sat = mx ? d / mx : 0;
  if (sat < 0.18) {   // grey / black / white cover: pick a fixed nice colour for this song
    let k = 0; for (const ch of seed) k = (k * 31 + ch.charCodeAt(0)) >>> 0;
    return FALLBACKS[k % FALLBACKS.length];
  }
  return hsl(h, 0.85, 0.62);
}
function hsl(h, s, l) {
  const f = (n) => { const k = (n + h / 30) % 12; return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0), f(8), f(4)].map((v) => Math.round(v * 255));
}
function setAccent(rgb) {
  coverAccent = rgb;                       // frame() glides the shown colour to it
  if (!body.classList.contains('video')) setLyricColors(...coverPair);
}

// ------------------------------------------------ live colour from the video
// While a music video plays, every colour in Pulse (glow, clock, lyrics, screen
// edges) follows what is on screen right now: a red room turns it red, a sunset
// orange. The video is sampled ~3x a second and the colour glides, never jumps.
let coverAccent = accent.slice();
let livePal = null, livePalAt = 0, liveT = performance.now();
const glide = { a: [255, 255, 255], b: [225, 225, 230], c: accent.slice(), sides: [0, 1, 2, 3].map(() => accent.slice()) };
function takePalette(p) { livePal = p; livePalAt = performance.now(); }
function sceneColor(a) {
  if (!a) return null;
  const [h, s0, l0] = toHsl(a);
  if (s0 < 0.12) return null;
  return hsl(h, Math.min(0.95, Math.max(0.62, s0 * 1.15)), Math.min(0.64, Math.max(0.55, l0 + 0.1)));
}
const mix = (from, to, k) => { for (let i = 0; i < 3; i++) from[i] += (to[i] - from[i]) * k; };
let lastC = '', lastCAt = 0, lyrColAt = 0;
// colours restyle the whole page, so while they glide they are updated ~25 times a second, not every frame
function liveColour() {
  const now = performance.now();
  const dt = Math.min(0.1, (now - liveT) / 1000); liveT = now;
  const vid = body.classList.contains('video') && livePal && now - livePalAt < 3000 ? livePal : null;
  // scene changes (cuts) glide in ~0.4s; song changes a little slower
  const k = 1 - Math.exp(-dt / (vid ? 0.35 : 0.6));
  const main = vid ? sceneColor(vid.a) || (vid.lum > 0.35 ? [235, 238, 245] : glide.c.slice()) : coverAccent;
  mix(glide.c, main, k);
  if (vid) {
    mix(glide.a, vid.a || [235, 235, 240], k);
    mix(glide.b, vid.b || vid.a || [225, 225, 230], k);
    if (now - lyrColAt > 40) { lyrColAt = now; setLyricColors(...lyricPair(glide.a.map(Math.round), glide.b.map(Math.round))); }
  }
  for (let i = 0; i < 4; i++) {
    const sd = vid && vid.sides && sceneColor(vid.sides[i]);
    mix(glide.sides[i], sd || main, k * 0.9);
  }
  accent = glide.c.map(Math.round);
  const key = accent.join(', ');
  if (key !== lastC && now - lastCAt > 40) { lastC = key; lastCAt = now; root.style.setProperty('--c', key); }
}

// ------------------------------------------------------ continue playing
function loadHistory() {
  try { return JSON.parse(localStorage.getItem('pulse.history') || '[]'); } catch { return []; }
}
function saveHistory() {
  try { localStorage.setItem('pulse.history', JSON.stringify(history)); }
  catch { history = history.slice(0, 5); try { localStorage.setItem('pulse.history', JSON.stringify(history)); } catch {} }
}
function addToHistory(t) {
  history = history.filter((h) => !sameSong(h, t));
  history.unshift({ title: t.title, artist: t.artist, art: t.art || null });
  history = history.slice(0, HISTORY_MAX);
  saveHistory();
}
function picture(src, cls = 'ph') {
  if (!src) return Object.assign(document.createElement('div'), { className: cls });
  const img = Object.assign(document.createElement('img'), { src: hiRes(src), decoding: 'async', draggable: false });
  img.addEventListener('error', () => { if (img.src !== src) img.src = src; }, { once: true });   // big one missing: use the original
  return img;
}
// Continue Playing: a tilted stack of cards. Rows are reused and slide to their
// new places (no flashing rebuild) when the order changes or you pick a song.
const calmMotion = matchMedia('(prefers-reduced-motion: reduce)');
function renderHistory() {
  const list = $('history-list');
  const old = new Map([...list.children].map((li) => [li.dataset.key, li]));
  const before = new Map([...old].map(([k, li]) => [k, li.getBoundingClientRect().top]));
  const src = histRows();
  const rows = src.map((h, i) => {
    const key = `${h.title}\u0000${h.artist}`;
    let li = old.get(key);
    if (li && li.dataset.art !== (h.art || '')) { li.remove(); li = null; }
    if (!li) {
      li = document.createElement('li');
      li.dataset.key = key; li.dataset.art = h.art || '';
      const meta = document.createElement('div'); meta.className = 'meta';
      const t = document.createElement('div'); t.className = 't'; t.textContent = h.title;
      const a = document.createElement('div'); a.className = 'a'; a.textContent = h.artist || '';
      meta.append(t, a);
      const eq = document.createElement('div'); eq.className = 'eq'; eq.innerHTML = '<i></i><i></i><i></i>';
      const cover = document.createElement('div'); cover.className = 'cv';
      cover.appendChild(picture(h.art));
      li.append(cover, meta, eq);
      li.addEventListener('click', () => {
        if (li.classList.contains('current')) return;
        li.classList.add('picked');
        setTimeout(() => li.classList.remove('picked'), 500);
        if (h.qi != null) window.pulse.svc.queuePlay('ytmusic', h.qi); else playSong(h);
      });
    }
    old.delete(key);
    const cur = h.qi == null && sameSong(h, shownTrack);   // Up next never holds the playing song
    li.classList.toggle('current', cur);
    li.style.setProperty('--i', i);
    li.title = cur ? 'Playing now' : `Play on ${SOURCES[source].name}`;
    return li;
  });
  for (const li of old.values()) li.remove();
  rows.forEach((li, i) => { if (list.children[i] !== li) list.insertBefore(li, list.children[i] || null); });
  // new rows rise in one after another; the others slide from where they were
  let fresh = 0;
  rows.forEach((li) => {
    const was = before.get(li.dataset.key);
    const now = li.getBoundingClientRect().top;
    if (was == null) li.animate([{ opacity: 0, translate: calmMotion.matches ? '0 0' : '0 8px' }, { opacity: 1, translate: '0 0' }],
      { duration: 260, delay: Math.min(fresh++, 9) * 22, fill: 'backwards', easing: 'cubic-bezier(.23,1,.32,1)' });
    else if (Math.abs(was - now) > 1) li.animate([{ translate: `0 ${was - now}px` }, { translate: '0 0' }], { duration: 520, easing: 'cubic-bezier(.2,.8,.2,1)' });
  });
  $('history-empty').classList.toggle('hidden', src.length > 0);
  const nextMode = src !== history;
  $('history').classList.toggle('mode-next', nextMode);
  document.querySelectorAll('#h-tabs button').forEach((b) => {
    b.classList.toggle('on', (b.dataset.h === 'next') === nextMode);
    b.setAttribute('aria-pressed', String((b.dataset.h === 'next') === nextMode));
    if (b.dataset.h === 'next') b.hidden = !nextMode && !hasNext();   // no queue (another app is playing): only Recent
  });
  $('h-sub').textContent = nextMode ? `Up next after “${shownTrack ? shownTrack.title : 'this song'}”`
    : history.length ? `Recently played · ${history.length}` : 'Recently played';
  // the playing song's cover sits next to the heading (the clock icon otherwise)
  const hc = $('h-cover'), art = shownTrack && !shownTrack.ad && shownTrack.art ? hiRes(shownTrack.art) : '';
  if (hc.dataset.src !== art) { hc.dataset.src = art; if (art) hc.src = art; }
  hc.hidden = !art; $('history').classList.toggle('has-cover', !!art);
  // the same cover, as the tilted glass card that sits beside the lyrics
  const lc = document.querySelector('#lyr-cover .lc-art');
  if (lc.dataset.src !== art) { lc.dataset.src = art; lc.style.backgroundImage = art ? `url("${art}")` : ''; }
  $('lc-t').textContent = shownTrack && !shownTrack.ad ? shownTrack.title : '';
  $('lc-a').textContent = shownTrack && !shownTrack.ad ? shownTrack.artist || '' : '';
  body.classList.toggle('has-lc', !!art);
  const na = document.querySelector('#np-card .npc-art');
  if (na.dataset.src !== art) { na.dataset.src = art; na.style.backgroundImage = art ? `url("${art}")` : ''; }
  $('npc-title').textContent = shownTrack ? (shownTrack.ad ? 'Ad' : shownTrack.title) : 'Nothing playing';
  $('npc-artist').textContent = shownTrack && !shownTrack.ad ? shownTrack.artist || '' : 'Search a song to start';
}
document.querySelectorAll('#np-card [data-npc]').forEach((b) => b.addEventListener('click', () => {
  const v = b.dataset.npc;
  if (v === 'like') { $('like-btn').click(); setTimeout(() => $('npc-like').setAttribute('href', $('like-icon').getAttribute('href')), 60); }
  else { const t = document.querySelector(`#bar [data-cmd="${v}"]`); if (t) t.click(); }
}));
$('h-refresh').addEventListener('click', (e) => {
  const b = e.currentTarget;
  b.classList.remove('spin'); void b.offsetWidth; b.classList.add('spin');
  $('history-list').scrollTo({ top: 0, behavior: 'smooth' });
  renderHistory(); renderCards(); flowGo(0);
});

// -------------------------------------------------------------- coverflow
// Current song in the middle, earlier songs fanned out left and right.
// Songs sit on one strip: the playing one in the middle, older ones fanned out
// alternately left and right (1 left, 2 right, 3 left...). Dragging or the
// wheel slides the strip; it springs back to the playing song after a while.
const FLOW_MAX = 11;
const flowPos = (i) => (i === 0 ? 0 : i % 2 ? -(i + 1) / 2 : i / 2);
const flow = { o: 0, to: 0, raf: 0, last: 0, drag: null, moved: false, back: 0, wheel: 0, min: 0, max: 0 };
const FLOW_FLAT = [[0, 0, 0.74, 1], [124, 0, 0.6, 0.85], [234, 0, 0.6, 0.8], [344, 0, 0.6, 0.7], [454, 0, 0.6, 0.5]];
const FLOW_K = [[0, 0, 1, 1], [158, 12, 0.72, 0.9], [286, 14, 0.64, 0.8], [402, 16, 0.58, 0.7], [500, 18, 0.52, 0.55]];
function flowPlace(el, d) {
  const a = Math.min(Math.abs(d), 4), s = Math.sign(d), i = Math.floor(a), f = a - i;
  const K = flow.flat ? FLOW_FLAT : FLOW_K;
  const A = K[i], B = K[Math.min(4, i + 1)];
  const mix = (n) => A[n] + (B[n] - A[n]) * f;
  const wide = body.classList.contains('sc') ? 1 : 1.3;
  const far = flow.flat ? 2.4 : innerWidth < 1100 ? 2.4 : 3.4;
  let op = Math.abs(d) > far ? Math.max(0, 1 - (Math.abs(d) - far) / 0.6) : 1;
  // never slide under the Continue Playing panel (and stay symmetric)
  const half = (body.classList.contains('sc') ? 86 : 98) * mix(2);
  if (flow.edge && d) {
    const outer = innerWidth / 2 - mix(0) * wide - half;
    op = Math.min(op, Math.max(0, Math.min(1, (outer - flow.edge) / 40 + 1)));
  }
  // and never get cut off by the window edge: fade out just before it
  if (d) {
    const x = (flow.cx ?? innerWidth / 2) + s * mix(0) * wide;
    const room = Math.min(x - half, innerWidth - x - half);
    op = Math.min(op, Math.max(0, Math.min(1, (room - 10) / 50)));
  }
  const beat = Math.max(0, 1 - Math.abs(d)) * 0.03;
  el.style.transform = `translate(-50%, -50%) translateX(${(s * mix(0) * wide).toFixed(1)}px) rotateY(${(-s * mix(1)).toFixed(2)}deg) scale(calc(${mix(2).toFixed(4)} + ${beat.toFixed(3)} * var(--lvl)))`;
  el.style.filter = `brightness(${mix(3).toFixed(3)})`;
  el.style.opacity = (op * (el._a ?? 1)).toFixed(3);
  el.style.zIndex = String(20 - Math.round(Math.abs(d) * 2));
  el.style.pointerEvents = op < 0.2 ? 'none' : '';
  el.classList.toggle('p0', Math.abs(d) < 0.5);
}
function flowTick(now) {
  flow.raf = 0;
  const dt = Math.min(0.05, (now - (flow.last || now)) / 1000); flow.last = now;
  if (!flow.drag) flow.o += (flow.to - flow.o) * (1 - Math.exp(-dt * 11));
  let busy = !!flow.drag || Math.abs(flow.to - flow.o) > 0.0008;
  // where the list ends: measured a few times a second, not every frame (measuring forces a layout)
  if (!flow.edgeAt || now - flow.edgeAt > 250) {
    flow.edgeAt = now;
    const hr = $('history').getBoundingClientRect();
    flow.edge = hr.width && hr.right < innerWidth / 2 ? hr.right + 14 : 0;
    const cr = $('cards').getBoundingClientRect();
    flow.cx = cr.width ? cr.left + cr.width / 2 : innerWidth / 2;
  }
  flow.flat = body.classList.contains('theme-stage');
  for (const el of $('cards').children) {
    if (el._gone || el._p == null) continue;
    el._p += (el._t - el._p) * (1 - Math.exp(-dt * 10));
    if (el._a < 1) el._a = Math.min(1, el._a + dt * 4);
    if (Math.abs(el._t - el._p) > 0.0008 || el._a < 1) busy = true;
    flowPlace(el, el._p - flow.o);
  }
  const on = Math.round(flow.o) - flow.min;
  [...$('dots').children].forEach((d, i) => d.classList.toggle('on', i === on));
  if (busy) flowKick(); else flow.last = 0;
}
function flowKick() { if (!flow.raf) flow.raf = requestAnimationFrame(flowTick); }
function flowGo(to, snap = true) {
  flow.to = Math.max(flow.min, Math.min(flow.max, snap ? Math.round(to) : to));
  clearTimeout(flow.back);
  if (flow.to !== 0) flow.back = setTimeout(() => { flow.to = 0; flowKick(); }, 5000);
  flowKick();
}
function renderCards() {
  const wrap = $('cards');
  const items = shownTrack ? history.slice(0, FLOW_MAX) : [];
  const keep = new Map([...wrap.children].map((el) => [el.dataset.key, el]));
  items.forEach((h, i) => {
    const key = `${h.title}\u0000${h.artist}`;
    let el = keep.get(key);
    if (!el || el._gone) {
      el = document.createElement('div');
      el.dataset.key = key;
      el.innerHTML = '<div class="art"></div><div class="ct"></div><div class="ca"></div>';
      el.addEventListener('click', () => {
        if (flow.moved) return;
        if (el._song && !sameSong(el._song, shownTrack)) { playSong(el._song); flowGo(0); }
      });
      el._p = flowPos(i); el._a = 0;
      wrap.appendChild(el);
    }
    keep.delete(key);
    el._song = h; el._t = flowPos(i);
    el.className = 'card flow';
    const art = el.querySelector('.art');
    const url = h.art ? hiRes(h.art) : '';
    if (el.dataset.art !== url) { el.dataset.art = url; art.style.backgroundImage = url ? `url("${url}")` : ''; }
    art.textContent = url ? '' : '♪';
    el.querySelector('.ct').textContent = h.title;
    el.querySelector('.ca').textContent = h.artist || '';
  });
  keep.forEach((el) => {
    if (el._gone) return;
    el._gone = true; el.className = 'card gone';
    el.style.transition = 'opacity .45s, transform .45s'; el.style.opacity = '0';
    el.style.pointerEvents = 'none';
    setTimeout(() => el.remove(), 500);
  });
  if (!items.length && !wrap.querySelector('[data-key="idle"]')) {
    const el = document.createElement('div');
    el.className = 'card p0'; el.dataset.key = 'idle';
    el.innerHTML = '<div class="art">♪</div><div class="ct">Nothing playing</div><div class="ca">Search to start a song</div>';
    wrap.appendChild(el);
  } else if (items.length) wrap.querySelectorAll('[data-key="idle"]').forEach((el) => el.remove());
  const pos = items.map((_, i) => flowPos(i));
  flow.min = Math.min(0, ...pos); flow.max = Math.max(0, ...pos);
  const dots = $('dots');
  dots.innerHTML = '';
  for (let p = flow.min; p <= flow.max && items.length > 1; p++) dots.appendChild(document.createElement('i'));
  flowGo(sameSong(history[0], shownTrack) ? 0 : flow.to);
}
// drag and wheel on the cover row
(() => {
  const wrap = $('cards');
  wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    flow.drag = { x: e.clientX, o: flow.o, t: performance.now(), v: 0, lx: e.clientX };
    flow.moved = false;
    clearTimeout(flow.back);
    flowKick();
  });
  addEventListener('pointermove', (e) => {
    const d = flow.drag; if (!d) return;
    const dx = e.clientX - d.x;
    if (!flow.moved && Math.abs(dx) > 6) { flow.moved = true; wrap.classList.add('drag'); try { wrap.setPointerCapture(e.pointerId); } catch {} }
    if (!flow.moved) return;
    const now = performance.now(), step = body.classList.contains('sc') ? 150 : 190;
    d.v = 0.8 * d.v + 0.2 * ((e.clientX - d.lx) / Math.max(1, now - d.t));
    d.lx = e.clientX; d.t = now;
    let o = d.o - dx / step;
    if (o < flow.min) o = flow.min - (flow.min - o) * 0.35;      // rubber band at the ends
    if (o > flow.max) o = flow.max + (o - flow.max) * 0.35;
    flow.o = o; flow.to = o;
  });
  const up = () => {
    const d = flow.drag; if (!d) return;
    flow.drag = null; wrap.classList.remove('drag');
    if (flow.moved) flowGo(flow.o - d.v * 1.6);
    setTimeout(() => { flow.moved = false; }, 0);
  };
  addEventListener('pointerup', up); addEventListener('pointercancel', up);
  wrap.addEventListener('wheel', (e) => {
    e.preventDefault();
    const dv = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    flowGo(flow.to + dv / 140, false);
    clearTimeout(flow.wheel);
    flow.wheel = setTimeout(() => flowGo(flow.to), 140);
  }, { passive: false });
  addEventListener('resize', flowKick);
})();

// ---------------------------------------------------------------- lyrics
function showLyrics(src) {
  earFollow(src);
  lyricLines = src.track ? src.timed || src.lyrics : null;
  lyricIndex = -2;
  const status = src.track ? src.lyricsStatus : 'idle';
  const has = !!(lyricLines && lyricLines.length);
  body.classList.toggle('show-lyrics', lyricsOn && has);
  setLyricRows('', '', '');
  sceneSong(src);
  const msg = !lyricsOn ? '' : { loading: 'Looking for lyrics…', none: 'No synced lyrics for this one' }[status] || '';
  $('lyrics-status').textContent = has ? '' : msg;
  if (overlay === 'ol') showTiming();
}

// ---------------------------------------------------- word timing
// Synced lyrics only say when each LINE starts. Inside a line, words are
// spread by syllables (not letters), then each word waits for the singer:
// the helper reports vocal onsets (a sudden rise in the voice range) and a
// word lands on the onset nearest its estimate. When the singer runs early or
// late, the rest of the line follows that pace.
let karaoke = [];   // [{el, from, to, lit, at}] word timing inside the current line (fractions)
let vocalAt = 0, vocalUsed = 0;
let lineState = { idx: -9, drift: 0 };
const VOWELS = /[aeiouyáéíóúüàèìòùâêîôûäëïöåæœ]+/gi;
const syllables = (w) => Math.max(1, (w.match(VOWELS) || []).length);
function wordPlan(words) {
  const ws = words.map((w) => syllables(w) + 0.35 + (/[,;:.!?…]$/.test(w) ? 0.7 : 0));
  const total = ws.reduce((a, b) => a + b, 0) || 1;
  let acc = 0;
  return ws.map((x) => { const from = acc / total; acc += x; return [from, acc / total]; });
}
function lineSpan(i) {
  const line = lyricLines[i], nl = lyricLines[i + 1];
  if (line.w) return Math.max(0.35, line.e - line.t);      // heard: this is how long it really takes
  const gap = (nl ? nl.t : line.t + 5) - line.t;
  const syl = (line.text || '').split(/\s+/).filter(Boolean).reduce((n, w) => n + syllables(w), 0);
  const natural = syl * 0.28 + 0.5;               // how long it takes to sing at a normal pace
  if (gap <= 4.5) return Math.max(0.35, gap * 0.9);
  return Math.max(Math.min(gap * 0.9, natural), Math.min(gap * 0.5, 4));
}

// When each word of line i is due, as fractions of the line: heard (exact word
// timing) or estimated from its syllables.
let lineNow = -1;
function linePlan(i, words) {
  const l = lyricLines && lyricLines[i];
  if (!l || !l.w || !words.length) return wordPlan(words);
  const at = [];
  let k = 0, u = 0;
  for (const w of words) {
    const a = l.text.indexOf(w, k);
    if (a < 0) return wordPlan(words);             // not this line's text (a style preview)
    k = a + w.length;
    while (u < l.w.length && l.w[u][0] < a) u++;
    at.push(u < l.w.length && l.w[u][0] < k ? l.w[u][1] : at.length ? at[at.length - 1] + 0.05 : l.t);
  }
  const span = lineSpan(i), f = (t) => Math.max(0, Math.min(1, (t - l.t) / span));
  return at.map((t, n) => [f(t), Math.max(f(t) + 0.01, Math.min(n + 1 < at.length ? f(at[n + 1]) : 1, f(t + 2.5)))]);
}

function setLyricRows(prev, cur, next) {
  if (lyricLayout() === 'scene') return sceneLine(-1);
  if (lyricLayout() === 'rows') return posterRows(cur);
  const box = $('lyrics-big');
  box.querySelector('.prev').textContent = prev;
  box.querySelector('.next').textContent = next;
  const c = box.querySelector('.cur');
  c.innerHTML = '';
  karaoke = []; singAlong.last = null;
  const words = cur.split(/\s+/).filter(Boolean);
  const plan = linePlan(lineNow, words);
  words.forEach((w, i) => {
    if (i) c.appendChild(document.createTextNode(' '));
    const s = document.createElement('span');
    if (lstyle === 'type') {                       // typed letter by letter
      [...w].forEach((ch, j) => { const l = document.createElement('i'); l.className = 'ch'; l.textContent = ch; l.style.setProperty('--d', j); s.appendChild(l); });
    } else s.textContent = w;
    s.style.animationDelay = `${Math.min(i, 24) * 45}ms`;
    c.appendChild(s);
    karaoke.push({ el: s, from: plan[i][0], to: plan[i][1], lit: false });
  });
  box.classList.remove('step'); void box.offsetWidth; box.classList.add('step');
}

function lightWord(k, p) {
  k.lit = true; k.at = p;
  if (k.hit) { k.hit(); return; }               // a full-screen scene draws the word itself
  k.el.classList.add('hit');
  if (singAlong.last) singAlong.last.classList.remove('now');
  k.el.classList.add('now'); singAlong.last = k.el;
}
function singAlong(p) {
  if (!karaoke.length || !lyricLines || lyricIndex < 0) return;
  if (lineState.idx !== lyricIndex) lineState = { idx: lyricIndex, drift: 0, last: null };
  // a line keeps the times it started with, even when better ones arrive halfway through
  const { t0: start = lyricLines[lyricIndex].t, span = lineSpan(lyricIndex), exact } = karaoke;
  const now = performance.now();
  let onset = !exact && now - vocalAt < 90 && vocalAt !== vocalUsed;   // a syllable was just sung
  // drums, ad-libs and backing vocals make onsets too, so an onset may only pull a
  // word in a little early, and the line can only lean late (a singer behind the beat)
  const nudge = (d) => { lineState.drift = Math.max(-0.08, Math.min(0.35, lineState.drift + d * 0.5)); };
  let waiting = true;
  for (const k of karaoke) {
    const est = start + k.from * span + (exact ? -EXACT_LEAD : lineState.drift);
    const len = Math.max(0.12, (k.to - k.from) * span);
    if (!k.lit && waiting) {
      waiting = false;                                // words light in order, one at a time
      if (onset && p >= est - 0.03) {                 // the singer starts this word
        vocalUsed = vocalAt; onset = false;
        nudge(p - est);
        lightWord(k, p); lineState.last = null;
        waiting = true;
      } else if (p >= est) {                          // its time, no onset heard yet: never fall behind
        lightWord(k, p); lineState.last = { k, est };
        waiting = true;
      }
    }
    if (!k.el) continue;
    const v = k.lit ? Math.min(1, (p - k.at) / len) : 0;
    k.el.style.setProperty('--k', v.toFixed(3));
  }
  // an onset just after a word we lit on time: the singer is running late, so
  // the rest of the line waits a little longer
  const last = lineState.last;
  if (onset && last && p - last.est < 0.26) { vocalUsed = vocalAt; nudge(p - last.est); lineState.last = null; }
}

// ---------------------------------------------------- lyric styles
// "rows" styles turn each line into a little poster of stacked words;
// "line" styles show the line with the ones before and after it;
// "scene" styles take over the whole screen (scenes.js).
const LYRIC_STYLES = {
  mix:     { name: 'Mix',        layout: 'scene' },
  drift:   { name: 'Drift',      layout: 'scene' },
  giant:   { name: 'Giant',      layout: 'scene' },
  page:    { name: 'Page',       layout: 'scene' },
  poster:  { name: 'Poster',     layout: 'rows', max: 11, looks: ['look-serif', 'look-outline', 'look-white', 'look-display', 'look-ital'], anims: ['a-rise', 'a-slide', 'a-pop', 'a-blur', 'a-drop'] },
  marker:  { name: 'Marker',     layout: 'rows', max: 14, rot: 12, looks: ['look-ink', 'look-ink2', 'look-ink-out', 'look-ink'], anims: ['a-write'] },
  block:   { name: 'Block',      layout: 'rows', max: 0, looks: ['look-impact', 'look-impact-w', 'look-impact-out'], anims: ['a-slam'], align: 'center' },
  neon:    { name: 'Neon Sign',  layout: 'rows', max: 12, rot: 4, looks: ['look-neon', 'look-neon2', 'look-neon'], anims: ['a-flick'] },
  vhs:     { name: 'VHS',        layout: 'rows', max: 13, looks: ['look-vhs', 'look-vhs2'], anims: ['a-vhs'] },
  glitch:  { name: 'Glitch',     layout: 'rows', max: 12, looks: ['look-glitch', 'look-glitch2', 'look-glitch'], anims: ['a-glitch'] },
  rubber:  { name: 'Rubber',     layout: 'rows', max: 14, rot: 8, looks: ['look-round', 'look-round2', 'look-round3'], anims: ['a-bounce'] },
  burst:   { name: 'Burst',      layout: 'rows', max: 12, looks: ['look-burst', 'look-burst2'], anims: ['a-burst'], align: 'center' },
  stretch: { name: 'Stretch',    layout: 'rows', max: 13, looks: ['look-tall', 'look-tall2'], anims: ['a-stretch'], align: 'center' },
  depth:   { name: 'Fly-in',     layout: 'rows', max: 11, looks: ['look-display', 'look-white', 'look-serif'], anims: ['a-depth'] },
  echo:    { name: 'Echo Wall',  layout: 'rows', max: 12, looks: ['look-display', 'look-white', 'look-outline'], anims: ['a-blur', 'a-rise'], wall: true },
  sweep:   { name: 'Sweep',      layout: 'line' },
  cinema:  { name: 'Subtitles',  layout: 'line' },
  type:    { name: 'Typewriter', layout: 'line' },
  line:    { name: 'Clean',      layout: 'line' },
  flip:    { name: 'Flip 3D',    layout: 'rows', max: 12, looks: ['look-sf', 'look-sf-accent', 'look-sf'], anims: ['a-flip'], align: 'left' },
  duo:     { name: 'Duo',        layout: 'rows', max: 13, looks: ['look-heavy', 'look-script'], anims: ['a-swing'], align: 'left' },
  cube:    { name: 'Cube',       layout: 'rows', max: 12, looks: ['look-chrome', 'look-sf', 'look-chrome'], anims: ['a-cube'], align: 'left' },
  spin:    { name: 'Spin',       layout: 'rows', max: 12, looks: ['look-glass', 'look-sf', 'look-sf-accent'], anims: ['a-spin'] },
  tilt:    { name: 'Billboard',  layout: 'rows', max: 11, looks: ['look-heavy', 'look-sf-accent', 'look-glass'], anims: ['a-zoom'], align: 'left' },
  melt:    { name: 'Melt',       layout: 'rows', max: 8,  rot: 10, looks: ['look-melt'], anims: ['a-drip'], align: 'center', fx: 'drops' },
  cutout:  { name: 'Cut-out',    layout: 'rows', max: 22, looks: ['look-paper'], anims: ['a-slap'], align: 'center' },
  arcade:  { name: 'Arcade',     layout: 'rows', max: 9,  looks: ['look-arcade', 'look-arcade2'], anims: ['a-step'] },
  wide:    { name: 'Wide',       layout: 'rows', max: 13, looks: ['look-wide'], anims: ['a-rise'], align: 'center' },
  couture: { name: 'Couture',    layout: 'rows', max: 14, looks: ['look-couture'], anims: ['a-flick'], align: 'center' },
  tall:    { name: 'Tall',       layout: 'rows', max: 12, looks: ['look-horror', 'look-horror', 'look-horror2'], anims: ['a-tall'] },
  crt:     { name: 'CRT',        layout: 'rows', max: 11, looks: ['look-crt'], anims: ['a-tube'], align: 'center' },
  zap:     { name: 'Zap',        layout: 'rows', max: 9,  rot: 6, looks: ['look-zap', 'look-zap2'], anims: ['a-pop'], align: 'center', fx: 'bolts' },
  haze:    { name: 'Haze',       layout: 'rows', max: 12, looks: ['look-haze', 'look-haze2', 'look-haze'], anims: ['a-haze'], align: 'center' },
  mono:    { name: 'Mono',       layout: 'rows', max: 12, looks: ['look-mono'], anims: ['a-flick'], align: 'center' },
};
// drops / bolts that float around some styles (CSS animations only)
function lyricFx(id) {
  const box = $('lyr-fx');
  const kind = (LYRIC_STYLES[id] || {}).fx || '';
  if (box.dataset.kind === kind) return;
  box.dataset.kind = kind; box.innerHTML = '';
  const r = (a, b) => a + Math.random() * (b - a);
  if (kind === 'drops') {
    for (let i = 0; i < 46; i++) {
      const d = document.createElement('i'); d.className = 'fx-drop';
      d.style.cssText = `left:${r(0, 100).toFixed(1)}%;--r:${r(3, 11).toFixed(1)}px;--t:${r(5, 12).toFixed(1)}s;--d:-${r(0, 12).toFixed(1)}s`;
      box.appendChild(d);
    }
  } else if (kind === 'bolts') {
    const svg = '<svg viewBox="0 0 20 32"><path d="M12 0 2 18h7l-3 14L18 11h-7z" fill="currentColor"/></svg>';
    for (let i = 0; i < 18; i++) {
      const d = document.createElement('i'); d.className = 'fx-bolt'; d.innerHTML = svg;
      d.style.cssText = `left:${r(2, 94).toFixed(1)}%;top:${r(4, 90).toFixed(1)}%;--r:${r(12, 36).toFixed(0)}px;--t:${r(1.8, 3.6).toFixed(2)}s;--d:-${r(0, 3.6).toFixed(2)}s;--a:${r(-30, 30).toFixed(0)}deg;color:${Math.random() < 0.6 ? '#ff2b86' : '#fff0f7'}`;
      box.appendChild(d);
    }
  }
}
const OLD_STYLE = { scrawl: 'marker', stack: 'block', karaoke: 'sweep' };
const lyricLayout = () => (LYRIC_STYLES[lstyle] || LYRIC_STYLES.poster).layout;

// ------------------------------------------------ full-screen scenes
// While a scene style is on and the song has lyrics, the picture, clock and
// covers step aside and scenes.js draws the words over the whole window.
// The controls still come up when the mouse moves.
let scenes = null, sceneOn = false, sceneSince = -9999, sceneLines = null, sceneTitled = '';
let lyrPair = [[255, 255, 255], [225, 225, 230]];
function sceneEngine() { return scenes || (scenes = PulseScenes($('scene'))); }
const CJK = /[\u3040-\u30ff\u3400-\u9fff]/;
let segmenter = null;
function sceneWords(text) {
  const out = [];
  for (const w of (text || '').split(/\s+/)) {
    if (!/[\p{L}\p{N}]/u.test(w)) continue;      // a lone dash or ♪ is not a word
    if (CJK.test(w) && w.length > 5) {           // Japanese and Chinese are written without spaces
      segmenter = segmenter || new Intl.Segmenter(undefined, { granularity: 'word' });
      for (const s of segmenter.segment(w)) { if (s.isWordLike || !out.length) out.push(s.segment); else out[out.length - 1] += s.segment; }
    } else out.push(w);
  }
  return out;
}
function sceneLine(i) {
  karaoke = []; singAlong.last = null;
  const eng = sceneEngine();
  if (i < 0 || !lyricLines || !lyricLines[i]) { eng.clear(); return; }
  const words = sceneWords(lyricLines[i].text);
  if (!words.length) return;
  const plan = linePlan(i, words);
  eng.line(i, words, plan, lineSpan(i));
  karaoke = words.map((w, n) => ({ el: null, hit: () => eng.hit(n), from: plan[n][0], to: plan[n][1], lit: false }));
}
// a new song or new lyrics: hand them to the scenes, and let the song introduce itself
function sceneSong(src) {
  if (lyricLayout() !== 'scene') return;
  const eng = sceneEngine();
  if (lyricLines !== sceneLines) { sceneLines = lyricLines; eng.song(lyricLines); }
  const t = src.track, key = t ? `${t.title}\u0000${t.artist}` : '';
  if (key !== sceneTitled) { sceneTitled = key; if (t && !t.ad) eng.title(t.title, t.artist); }
}
function sceneFrame(now) {
  const src = current();
  const on = lyricLayout() === 'scene' && lyricsOn && !pageOpen && !!src.track && !src.track.ad &&
    ((lyricLines && lyricLines.length > 0) || src.lyricsStatus === 'loading');
  if (on !== sceneOn) {
    sceneOn = on; sceneSince = now;
    body.classList.toggle('scene', on);
  }
  if (!scenes || (!on && now - sceneSince > 700)) return false;
  let left = Infinity;                           // how long until someone sings again
  if (body.classList.contains('ly-gap') && lyricLines) {
    const next = lyricLines.find((l, i) => i > lyricIndex && sceneWords(l.text).length);
    if (next) left = next.t - (currentPosition() - lyricOffset());
  }
  scenes.rest(body.classList.contains('ly-gap'), left);
  scenes.frame(now, { lvl: shown, kick: shown, playing: src.playing, pair: lyrPair, ui: !body.classList.contains('idle'),
    sides: body.classList.contains('video') && livePal && now - livePalAt < 3000 ? glide.sides : null });
  return on && now - sceneSince > 700;           // fully covering: nothing behind it needs drawing
}

function buildRows(c, text, styleId, rnd) {
  const st = LYRIC_STYLES[styleId];
  const words = text.split(/\s+/).filter(Boolean);
  const rows = []; let row = [], len = 0;
  for (const w of words) {
    if (row.length && len + w.length > st.max) { rows.push(row); row = []; len = 0; }
    row.push(w); len += w.length + 1;
  }
  if (row.length) rows.push(row);
  c.dataset.align = st.align || ['left', 'center', 'right', 'center'][Math.floor(rnd() * 4)];
  c.style.setProperty('--fit', Math.min(1, 3.6 / rows.length).toFixed(2));
  const plan = linePlan(lineNow, words);
  const out = [];
  let wi = 0, lastLook = '';
  rows.forEach((r, ri) => {
    const rowEl = document.createElement('div');
    let look = styleId === 'duo' ? st.looks[ri % 2] : st.looks[Math.floor(rnd() * st.looks.length)];
    if (look === lastLook && st.looks.length > 1) look = st.looks[(st.looks.indexOf(look) + 1) % st.looks.length];
    lastLook = look;
    const anim = st.anims[Math.floor(rnd() * st.anims.length)];
    rowEl.className = `row ${look}`;
    const chars = r.join(' ').length;
    rowEl.style.setProperty('--s', Math.max(0.5, Math.min(1.55, 8 / Math.max(chars, 3.5))).toFixed(2));
    if (st.rot) rowEl.style.setProperty('--rot', `${((rnd() - 0.5) * st.rot).toFixed(1)}deg`);
    rowEl.style.setProperty('--ri', ri);
    r.forEach((w) => {
      const outer = document.createElement('span'); outer.className = `w ${anim}`;
      const inner = document.createElement('span'); inner.className = 'i'; inner.textContent = w;
      inner.dataset.t = w;
      outer.appendChild(inner); rowEl.appendChild(outer);
      out.push({ el: outer, from: plan[wi][0], to: plan[wi][1], lit: false }); wi++;
    });
    c.appendChild(rowEl);
  });
  return out;
}

let wallLines = [];
function posterRows(text) {
  const box = $('lyrics-big');
  const c = box.querySelector('.cur');
  box.querySelector('.prev').textContent = '';
  box.querySelector('.next').textContent = '';
  // Echo Wall: the lines already sung stay behind, huge and soft
  const st = LYRIC_STYLES[lstyle];
  const wall = $('lyr-wall');
  if (st && st.wall) {
    const old = (posterRows.text || '').trim();
    if (old && old !== wallLines[wallLines.length - 1]) wallLines = [...wallLines.slice(-3), old];
    wall.innerHTML = '';
    wallLines.forEach((t, i) => {
      const d = document.createElement('div');
      d.textContent = t; d.style.setProperty('--age', wallLines.length - 1 - i);
      wall.appendChild(d);
    });
  } else if (wall.childElementCount) { wall.innerHTML = ''; wallLines = []; }
  // the line that was just sung leaves in this style's own way
  if (c.childElementCount && text !== posterRows.text) {
    box.querySelectorAll('.ly.ghost').forEach((g) => g.remove());
    const g = c.cloneNode(true);
    g.classList.remove('cur'); g.classList.add('ghost', `out-${lstyle}`);
    g.querySelectorAll('.w').forEach((w) => w.classList.remove('now'));
    box.appendChild(g);
    setTimeout(() => g.remove(), 900);
  }
  c.innerHTML = '';
  posterRows.text = text === '♪' ? '' : text;
  karaoke = []; singAlong.last = null;
  if (!text.trim() || text === '♪') return;
  let seed = 7; for (const ch of text) seed = (seed * 31 + ch.charCodeAt(0)) >>> 0;
  const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
  karaoke = buildRows(c, text, LYRIC_STYLES[lstyle] ? lstyle : 'poster', rnd);
}

// Lyric colours: from the music video while it plays, otherwise from the cover.
let lyricCols = null;
function setLyricColors(a, b) {
  const key = `${a}|${b}`;
  if (key === lyricCols) return;
  lyricCols = key;
  lyrPair = [a, b];
  root.style.setProperty('--l1', a.join(', '));
  root.style.setProperty('--l2', b.join(', '));
}
// Lyric colours: the real colours of the video / cover, made readable.
// One strong colour + a pale tint of it (or the cover's second colour), never
// a made-up hue. Grey covers get clean white.
let coverPair = [[255, 255, 255], [225, 225, 230]];
function toHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn, l = (mx + mn) / 2;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, d ? d / (1 - Math.abs(2 * l - 1)) : 0, l];
}
function lyricPair(a, b) {
  if (!a) return [[255, 255, 255], [225, 225, 230]];
  const [h, s0] = toHsl(a);
  if (s0 < 0.15) return [[255, 255, 255], [225, 225, 230]];
  const main = hsl(h, Math.min(0.9, Math.max(0.55, s0)), 0.66);
  if (b) {
    const [h2, s2] = toHsl(b);
    const dist = Math.min(Math.abs(h - h2), 360 - Math.abs(h - h2));
    if (s2 >= 0.2 && dist >= 25) return [main, hsl(h2, Math.min(0.85, Math.max(0.5, s2)), 0.72)];
  }
  return [main, hsl(h, 0.45, 0.9)];
}
function partner([r, g, b]) {
  // a second colour that goes with the first: same family, shifted hue
  const mx = Math.max(r, g, b) / 255, mn = Math.min(r, g, b) / 255, d = mx - mn;
  let h = 0;
  if (d) h = mx === r / 255 ? (((g - b) / 255 / d) % 6) : mx === g / 255 ? ((b - r) / 255 / d + 2) : ((r - g) / 255 / d + 4);
  h = (h * 60 + 360 + 40) % 360;
  return hsl(h, 0.9, 0.7);
}

function highlightLine(i) {
  if (!lyricLines || !lyricLines.length) return;
  lineNow = i;
  drawLine(i);
  if (i >= 0) Object.assign(karaoke, { t0: lyricLines[i].t, span: lineSpan(i), exact: !!lyricLines[i].w });
}
function drawLine(i) {
  if (lyricLayout() === 'scene') return sceneLine(i);
  const text = (k) => (lyricLines[k] ? lyricLines[k].text || '♪' : '');
  if (i < 0) setLyricRows('', '', text(0));
  else setLyricRows(i > 0 ? text(i - 1) : '', text(i), text(i + 1));
}

// Lyrics are timed to the song. A music video is often longer (an intro before
// the song starts), so shift them by the difference; [ and ] fine-tune it.
// Where the lyrics sit against the song: the intro of a music video, what
// listening to the singing found (auto-sync), your own nudge for this song,
// and the delay of the speakers (Bluetooth is about a fifth of a second late).
const lyrKey = (t) => `${t.title}\u0000${t.artist}`;
let audioOut = { name: '', bt: false };
function introOffset(s) {
  return s.songLen && s.dur && s.dur - s.songLen > 4 && s.dur - s.songLen < 90 && s === inside ? s.dur - s.songLen : 0;
}
// Your own timing for a song, kept with the lyrics you set it on (other lyrics
// for the song are timed differently, so it doesn't carry over to them).
const lyrId = (s) => String(s.lyricsId || '');
const timedToTrack = (s) => lyrId(s).startsWith('ytm:');   // YouTube Music's lyrics for this very recording
const offId = (s) => (s.timed ? `ear:${lyrId(s)}` : lyrId(s));   // times heard by ear need no old correction
function manualOffset(s) {
  if (!s || !s.track) return 0;
  try { const o = JSON.parse(localStorage.getItem(`pulse.offset2.${lyrKey(s.track)}`) || 'null'); if (o && o.id === offId(s)) return Number(o.v) || 0; } catch {}
  return 0;
}
function setManualOffset(s, v) {
  const key = `pulse.offset2.${lyrKey(s.track)}`;
  if (Math.abs(v) < 0.005) localStorage.removeItem(key);
  else localStorage.setItem(key, JSON.stringify({ id: offId(s), v }));
}
function lyricDelay() {
  const v = localStorage.getItem('pulse.lyrdelay');
  return v != null && v !== '' ? Number(v) || 0 : audioOut.bt ? 0.18 : 0;
}
// the lyrics' place against what is playing (no speaker delay: that is where the helper hears it)
function contentOffset() {
  const s = current();
  if (!s.track) return 0;
  if (s.timed) return manualOffset(s);
  return introOffset(s) + manualOffset(s) + syncShift(s.track);
}
function lyricOffset() {
  const s = current();
  if (!s.track) return 0;
  return contentOffset() + lyricDelay();
}
function nudgeLyrics(d) {
  const s = current();
  if (!s.track) return;
  const v = Math.round((manualOffset(s) + d) * 20) / 20;
  setManualOffset(s, v);
  sync.locked = true;                 // you set it by ear: listening stops moving it
  lyricIndex = -2;
  showTiming(); tapList(true);
  toast(`Lyrics ${Math.abs(v) < 0.005 ? 'back on time' : v > 0 ? `${v}s later` : `${-v}s earlier`}  ·  [ and ] to adjust`);
}

// The players report their position a few times a second, each report a
// little early or late. Keep one steady clock and only nudge it gently toward
// the reports, so lyrics never stutter forward or back.
const posClock = { src: null, v: 0, at: 0 };
function currentPosition() {
  const s = current();
  const now = performance.now();
  const raw = Math.min(s.pos + (s.playing ? (now - s.at) / 1000 : 0), s.dur || Infinity);
  if (!s.playing) { posClock.src = null; return raw; }
  const pred = posClock.v + (now - posClock.at) / 1000;
  const jump = posClock.src === s && Math.abs(pred - raw) > 0.4;
  if (jump) lyricIndex = -2;
  const v = posClock.src !== s || jump ? raw : pred + (raw - pred) * 0.05;
  posClock.src = s; posClock.v = v; posClock.at = now;
  return Math.min(v, s.dur || Infinity);
}
function findLine(t) {
  if (!lyricLines || !lyricLines.length) return -1;
  let lo = 0, hi = lyricLines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lyricLines[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

$('lyrics-btn').classList.toggle('on', lyricsOn);
$('lyrics-btn').addEventListener('click', () => {
  lyricsOn = !lyricsOn;
  localStorage.setItem('pulse.lyrics', lyricsOn ? 'on' : 'off');
  $('lyrics-btn').classList.toggle('on', lyricsOn);
  showLyrics(current());
  if (lyricsOn) highlightLine(findLine(currentPosition() - lyricOffset() + LYRIC_LEAD));
  toast(lyricsOn ? 'Big lyrics on' : 'Big lyrics off');
});

// -------------------------------------------------------------- controls
function showToggles() {
  const on = origin === 'inside';
  const liked = isLiked();     // search.js: your YouTube Music likes
  $('like-btn').classList.toggle('on', liked);
  $('like-icon').setAttribute('href', liked ? '#i-heart-on' : '#i-heart');
  $('shuffle-btn').classList.toggle('on', on && inside.shuffle);
  $('repeat-btn').classList.toggle('on', on && inside.repeat !== 'off');
  $('repeat-icon').setAttribute('href', on && inside.repeat === 'one' ? '#i-repeat-one' : '#i-repeat');
  $('repeat-btn').title = { off: 'Repeat: off', all: 'Repeat: all', one: 'Repeat: this song' }[on ? inside.repeat || 'off' : 'off'];
}
function control(cmd) {
  // the heart saves the song to your YouTube Music likes, wherever it plays (SoundCloud: its own like)
  if (cmd === 'like' && !(origin === 'inside' && inside.service === 'soundcloud')) { toggleLike(); return; }
  if (['like', 'repeat', 'shuffle'].includes(cmd)) {
    if (origin !== 'inside' || !inside.service) { toast('Like, repeat and shuffle work for songs playing in Pulse'); return; }
    if (cmd === 'like') { inside.liked = !inside.liked; if (inside.liked) toast('Added to your liked songs'); }
    if (cmd === 'shuffle') inside.shuffle = !inside.shuffle;
    if (cmd === 'repeat') inside.repeat = { off: 'all', all: 'one', one: 'off' }[inside.repeat || 'off'];
    showToggles();
    window.pulse.svc.control(inside.service, cmd);
    return;
  }
  if (origin === 'inside' && inside.service) window.pulse.svc.control(inside.service, cmd);
  else command(cmd);
}

// Click or drag the progress bar to move through the song (Pulse's own
// players and apps like Spotify).
function seekTo(frac) {
  const src = current();
  if (!src.dur) return;
  const t = Math.max(0, Math.min(1, frac)) * src.dur;
  if (origin === 'inside' && inside.service) window.pulse.svc.seek(inside.service, t);
  else command('seek', { position: t });
  src.pos = t; src.at = performance.now();
  if (src === inside) inside.seekGuard = { t, at: src.at, until: src.at + 1500 };
  posClock.src = null;
  lyricIndex = -2;
  if (compKey) compSync.reset();
}
let scrubbing = false;
const scrubFrac = (e) => { const r = $('progress').getBoundingClientRect(); return (e.clientX - r.left) / r.width; };
$('progress').addEventListener('pointerdown', (e) => {
  if (!current().dur) return;
  scrubbing = true; $('progress').setPointerCapture(e.pointerId); body.classList.add('scrubbing');
  scrubShow(e);
});
const scrubShow = (e) => { fillShown = -1; $('bar-fill').style.transform = `scaleX(${Math.max(0, Math.min(1, scrubFrac(e))).toFixed(5)})`; };
$('progress').addEventListener('pointermove', (e) => { if (scrubbing) scrubShow(e); });
$('progress').addEventListener('pointerup', (e) => {
  if (!scrubbing) return;
  scrubbing = false; body.classList.remove('scrubbing');
  seekTo(scrubFrac(e));
});

// ---------------------------------------------------------------- overlays
// The service page is a real browser view drawn on top of everything, so it
// steps aside while a menu or search is open.
function syncPage() {
  if (pageOpen && !overlay) window.pulse.svc.show(source, hostRect());
  else window.pulse.svc.hide();
}
function openOverlay(name) {
  closeOverlay();
  overlay = name;
  if (name === 'search') {
    $('search-panel').classList.remove('hidden');
    $('search-backdrop').classList.remove('hidden');
    setTimeout(() => { searchBox.focus(); searchBox.select(); }, 0);
    if (!searchBox.value.trim()) runSearch('');      // your playlists
  } else if (name === 'src') {
    $('src-menu').classList.remove('hidden');
  } else if (name === 'ol') {
    $('ol-menu').classList.remove('hidden');
  } else if (name === 'more') {
    $('more-menu').classList.remove('hidden');
  } else if (name === 'sleep') {
    $('sleep-menu').classList.remove('hidden');
  } else if (name === 'lstyle') {
    $('ls-picker').classList.remove('hidden');
    playPreviews();
  } else if (name === 'settings') {
    $('settings').classList.remove('hidden');
    window.pulse.login.get().then((v) => { $('opt-login').checked = v; });
    window.pulse.info().then((i) => { $('opt-version').textContent = `Pulse ${i.version}`; });
    window.pulse.update.get().then(showUpdate);
  }
  syncPage();
}
function closeOverlay() {
  if (!overlay) return;
  $('search-panel').classList.add('hidden');
  $('search-backdrop').classList.add('hidden');
  $('src-menu').classList.add('hidden');
  $('settings').classList.add('hidden');
  $('pl-menu').classList.add('hidden');
  $('ls-picker').classList.add('hidden');
  $('ol-menu').classList.add('hidden');
  $('more-menu').classList.add('hidden');
  $('sleep-menu').classList.add('hidden');
  searchBox.blur();
  overlay = null;
  syncPage();
}
document.addEventListener('mousedown', (e) => {
  if (!overlay || overlay === 'search') return;
  if (!e.target.closest('#src-menu, #settings, #src-btn, #settings-btn, #pl-menu, #addpl-btn, #ls-picker, #ol-menu, .ol-open, #more-menu, #sleep-menu, .clear-btn')) closeOverlay();
});

// --------------------------------------------------------------- sources
function setSource(id) {
  if (!SOURCES[id]) id = 'ytmusic';
  source = id;
  localStorage.setItem('pulse.source', id);
  document.querySelectorAll('#src-menu [data-src]').forEach((b) => b.classList.toggle('on', b.dataset.src === id));
  $('src-icon').setAttribute('href', `#s-${id}`);
  const svc = SOURCES[id];
  $('page-btn').classList.toggle('hidden', !svc.inside);
  $('page-btn').title = svc.inside ? `Open ${svc.name} (sign in, playlists, library)` : '';
  $('search').placeholder = `Search ${svc.name}`;
  if (svc.inside) window.pulse.svc.open(id);   // start loading it in the background
  if (pageOpen && !svc.inside) setPage(false); else syncPage();
  renderHistory();
}

function hostRect() {
  const r = $('service-host').getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}
function setPage(open) {
  pageOpen = open && SOURCES[source].inside;
  body.classList.toggle('page-open', pageOpen);
  $('service-host').classList.toggle('hidden', !pageOpen);
  $('page-btn').classList.toggle('on', pageOpen);
  updateBackground();
  requestAnimationFrame(syncPage);
}
new ResizeObserver(() => { if (pageOpen) syncPage(); }).observe($('service-host'));

// Play a song (from search, history or a card) on the chosen source.
async function playSong(song, { pauseOthers = true } = {}) {
  if (!SOURCES[source].inside) {
    command('open_spotify', { title: song.title, artist: song.artist });
    return;
  }
  if (source === 'ytmusic') return playOnYT(song, { pauseOthers });   // instant, exact (search.js)
  const name = SOURCES[source].name;
  toast(`Starting on ${name}…`, 15000);
  if (pauseOthers && outside.playing) command('toggle');   // pause the other app so they don't overlap
  const res = await window.pulse.svc.play(source, { title: song.title, artist: song.artist || '', preferVideo: videoBg });
  if (res && res.ok) toast(`Playing on ${name}`);
  else toast((res && res.error) || `Couldn't start it on ${name}.`, 6000);
}
window.__pulseTestPlay = async (svc, q) => {
  setSource(svc);
  await playSong({ title: q, artist: '' }, { pauseOthers: false });
  console.warn(`[test] play finished: ${$('toast').textContent}`);
};
window.__pulseTestMenu = () => openOverlay('src');

// ------------------------------------------------------------ animation
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const vizBars = [...document.querySelectorAll('#viz i')];
// The beat level goes only to the parts that react to it (setting it on the
// whole page made the browser restyle everything every frame), and only when
// it has changed.
const LVL_EL = ['glow-top', 'glow-bottom', 'glow', 'clock', 'cards', 'lyrics-big', 'lyr-cover', 'bar', 'np-card', 'ls-grid']
  .map((id) => document.getElementById(id)).filter(Boolean);
document.querySelectorAll('.logo').forEach((el) => LVL_EL.push(el));
let lvlShown = -1, posText = '', durText = '', fillShown = -1;
function setLvl(v) {
  if (v === lvlShown) return;
  lvlShown = v;
  const t = String(v);
  for (const el of LVL_EL) el.style.setProperty('--lvl', t);
}

function frame() {
  const src = current();
  const playing = src.playing;
  body.classList.toggle('playing', playing);

  // beat light: fast attack, smooth fall-off, calm when paused
  const target = playing ? Math.max(Math.pow(incoming, 1.6) * 0.8, kick) : 0;
  shown = target > shown ? shown + (target - shown) * 0.6 : shown * 0.92;
  kick *= 0.85; incoming *= 0.95; mids *= 0.95;
  setLvl(Math.round(shown * 100) / 100);

  if (!body.classList.contains('sc')) {   // the little bars only show in the classic layout
    const tnow = performance.now() / 1000;
    vizBars.forEach((b, i) => {
      const wobble = 0.5 + 0.5 * Math.sin(tnow * (5 + i * 1.7) + i);
      const v = playing ? (i % 2 ? shown : mids) * (0.45 + 0.55 * wobble) : 0;
      b.style.height = `${4 + v * 20}px`;
    });
  }

  if (shownTrack) {
    const p = currentPosition();
    const frac = src.dur ? Math.min(1, p / src.dur) : 0;
    if (!scrubbing && frac !== fillShown) { fillShown = frac; $('bar-fill').style.transform = `scaleX(${frac.toFixed(5)})`; }
    if (npcOn) $('np-card').style.setProperty('--p', frac.toFixed(4));
    const pt = fmt(p), dt = fmt(src.dur);
    if (pt !== posText) { posText = pt; $('t-pos').textContent = pt; }
    if (dt !== durText) { durText = dt; $('t-dur').textContent = dt; }
    const lp = p - lyricOffset();
    const i = findLine(lp + LYRIC_LEAD);
    // better times just came in: a line that is already up stays, it doesn't step back
    if (i !== lyricIndex && !(i === lyricIndex - 1 && performance.now() - ear.swap < 1500)) { lyricIndex = i; if (lyricsOn) highlightLine(i); }
    if (lyricsOn) singAlong(lp);
    // before the singing starts and in long instrumental parts, show the covers instead
    const nextT = lyricLines && lyricLines.length ? (lyricIndex < 0 ? lyricLines[0].t : lyricLines[lyricIndex + 1] && !(lyricLines[lyricIndex].text || '').trim() ? lyricLines[lyricIndex + 1].t : null) : null;
    // pauses: once a line has been sung and the next one is a while away, clear
    // the screen instead of leaving old words up
    let rest = nextT != null && nextT - (lp + LYRIC_LEAD) > 1.2;
    if (!rest && lyricLines && lyricIndex >= 0) {
      const ln = lyricLines[lyricIndex], nx = lyricLines[lyricIndex + 1];
      const doneAt = ln.t + lineSpan(lyricIndex) + 1.1;
      rest = !(ln.text || '').trim() || (lp > doneAt && (!nx || nx.t - (lp + LYRIC_LEAD) > 1.5));
    }
    body.classList.toggle('ly-gap', rest);
  }
  liveColour();
  const covered = sceneFrame(performance.now());
  if (!covered) ambient.frame(performance.now(), shown);
  if (trailsOn && !covered) trails.frame({ lvl: shown, sides: glide.sides.map((c) => c.map(Math.round)), playing });
  edgeFrame(playing);
  iconFrame(playing);
  requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- volume
const volRange = $('vol-range');
function showVolume(v) {
  volume = Math.max(0, Math.min(1, v));
  volRange.value = Math.round(volume * 100);
  volRange.style.setProperty('--v', `${volume * 100}%`);
  $('vol-icon').setAttribute('href', volume === 0 ? '#i-vol-off' : volume < 0.5 ? '#i-vol-low' : '#i-vol');
}
function setVolume(v) {
  showVolume(v);
  if (origin === 'inside' && inside.service) window.pulse.svc.volume(inside.service, volume);
  else command('volume', { level: volume });
}
volRange.addEventListener('input', () => { volDragging = true; setVolume(volRange.value / 100); });
volRange.addEventListener('change', () => { setTimeout(() => { volDragging = false; }, 800); });
$('vol').addEventListener('wheel', (e) => { e.preventDefault(); setVolume(volume + (e.deltaY < 0 ? 0.05 : -0.05)); }, { passive: false });
$('vol-btn').addEventListener('click', () => {
  if (volume > 0) { volBeforeMute = volume; setVolume(0); } else setVolume(volBeforeMute || 0.7);
});
showVolume(1);

// ---------------------------------------------------------------- clock
function tickClock() {
  const now = new Date();
  const tt = now.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }).replace(/\s?[AP]M/i, '');
  const dd = now.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
  const te = $('time');
  if (te.dataset.t !== tt) { te.textContent = tt; te.dataset.t = tt; }   // once a minute, not every second
  if ($('date').textContent !== dd) $('date').textContent = dd;
}

// ---------------------------------------------------------------- wiring
$('opt-clear').addEventListener('click', () => {
  history = shownTrack && !shownTrack.ad ? [{ title: shownTrack.title, artist: shownTrack.artist, art: shownTrack.art || null }] : [];
  saveHistory(); renderHistory(); renderCards();
  toast('Continue Playing cleared');
});
$('opt-videos').addEventListener('change', (e) => {
  command('set_option', { key: 'follow_videos', value: e.target.checked });
  toast(e.target.checked ? 'Videos in your browser will show in Pulse too' : 'Regular browser videos are ignored now');
});
// Light trails running around the window border, in the video's colours
const trails = window.PulseTrails($('trails'), { inset: 1.5, radius: 8 });
// --------------------------------------------- smooth Mac-style cursor
// The real pointer wears a Mac arrow (so it never lags); when it moves fast two faint
// copies trail behind it like motion blur.
const macCursor = (() => {
  const root = $('cursor'), svg = root.querySelector('svg');
  const layers = [0, 1, 2].map((n) => {
    const d = document.createElement('div'); d.className = 'cg';
    d.appendChild(n ? svg.cloneNode(true) : svg); root.appendChild(d);
    return { el: d, x: -99, y: -99, k: [60, 18, 10][n] };
  });
  let mx = -99, my = -99, raf = 0, last = 0, down = 0, on = false;
  const tick = (now) => {
    raf = 0;
    const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now;
    let busy = false;
    layers.forEach((L, n) => {
      const f = 1 - Math.exp(-dt * L.k);
      L.x += (mx - L.x) * f; L.y += (my - L.y) * f;
      const gap = Math.hypot(mx - L.x, my - L.y);
      if (gap > 0.15) busy = true;
      const sc = down ? 0.86 : 1;
      L.el.style.transform = `translate3d(${L.x.toFixed(2)}px, ${L.y.toFixed(2)}px, 0) scale(${sc})`;
      L.el.style.opacity = n ? Math.min(0.3 / n, gap / 90).toFixed(3) : '0';
    });
    if (busy) raf = requestAnimationFrame(tick); else last = 0;
  };
  const kick = () => { if (!raf && on) raf = requestAnimationFrame(tick); };
  addEventListener('pointermove', (e) => {
    mx = e.clientX; my = e.clientY;
    if (layers[0].x < -90) layers.forEach((L) => { L.x = mx; L.y = my; });
    root.classList.remove('out'); kick();
  }, { passive: true });
  document.addEventListener('pointerleave', () => root.classList.add('out'));
  document.documentElement.addEventListener('mouseleave', () => root.classList.add('out'));
  addEventListener('blur', () => root.classList.add('out'));
  addEventListener('pointerdown', () => { down = 1; last = 0; kick(); }, true);
  addEventListener('pointerup', () => { down = 0; kick(); }, true);
  return { set(v) { on = v; body.classList.toggle('mac-cursor', v); kick(); } };
})();
let cursorOn = localStorage.getItem('pulse.cursor') !== 'off';
macCursor.set(cursorOn);
$('opt-cursor').checked = cursorOn;
$('opt-cursor').addEventListener('change', (e) => {
  cursorOn = e.target.checked;
  localStorage.setItem('pulse.cursor', cursorOn ? 'on' : 'off');
  macCursor.set(cursorOn);
});

let trailsOn = localStorage.getItem('pulse.trails') !== 'off';
body.classList.toggle('no-trails', !trailsOn);
$('opt-trails').checked = trailsOn;
$('opt-trails').addEventListener('change', (e) => {
  trailsOn = e.target.checked;
  localStorage.setItem('pulse.trails', trailsOn ? 'on' : 'off');
  body.classList.toggle('no-trails', !trailsOn);
  if (!trailsOn) trails.frame({ lvl: 0, playing: false });
});
// Showcase layout: tall see-through clock, song under it, floating controls
let showcase = localStorage.getItem('pulse.layout') !== 'classic';
body.classList.toggle('sc', showcase);
$('opt-showcase').checked = showcase;
$('opt-showcase').addEventListener('change', (e) => {
  showcase = e.target.checked;
  localStorage.setItem('pulse.layout', showcase ? 'showcase' : 'classic');
  body.classList.toggle('sc', showcase);
});
$('opt-videobg').checked = videoBg;
$('opt-videobg').addEventListener('change', (e) => {
  videoBg = e.target.checked;
  localStorage.setItem('pulse.videobg', videoBg ? 'on' : 'off');
  updateBackground();
  window.pulse.svc.preferVideo(videoBg);
});
window.pulse.svc.preferVideo(videoBg);

// Songs from Spotify and other apps get their music video behind Pulse too:
// YouTube Music plays it muted and follows that app's position.
let compKey = null, compOffset = 0;
window.pulse.svc.onCompanion((s) => {
  companionState = compKey ? s : null;
  if (s && s.palette && origin === 'outside') takePalette(s.palette);
  updateBackground();
});
setInterval(() => {
  const t = outside.track;
  const want = videoBg && origin === 'outside' && t && !t.ad && !inside.playing && !pageOpen;
  if (!want) {
    if (compKey) { compKey = null; companionState = null; window.pulse.companion.stop(); updateBackground(); }
    return;
  }
  const key = `${t.title}\u0000${t.artist}`;
  if (key !== compKey) {
    compKey = key; companionState = null; compOffset = 0; compSync.reset(); updateBackground();
    window.pulse.companion.start({ title: t.title, artist: t.artist || '' });
  }
  const pos = outside.pos + (outside.playing ? (performance.now() - outside.at) / 1000 : 0);
  window.pulse.companion.follow(pos + compOffset, outside.playing);
  if (outside.playing && companionState && companionState.hasVideo) compSync.tick();
}, 1000);

// Line the video up with the song by ear: compare the loudness pattern of what
// your speakers play (the song) with the muted video's own soundtrack, find the
// shift where they match best, and move the video by that much. Handles intros,
// skits and outros of any length.
const compSync = (() => {
  const BIN = 50;                      // ms
  let heard = [], busy = false, lastRun = 0, since = 0;
  const reset = () => { heard = []; since = Date.now(); };
  const hear = (ts, e) => { heard.push([ts, e || 0]); if (heard.length > 4000) heard.splice(0, heard.length - 3400); };
  // samples -> onset strength per 50 ms bin (rises in loudness; volume doesn't matter)
  function onsets(samples, t0, n) {
    const bins = new Float32Array(n).fill(NaN);
    for (const [t, e] of samples) {
      const i = Math.floor((t - t0) / BIN);
      if (i >= 0 && i < n) bins[i] = Math.max(isNaN(bins[i]) ? 0 : bins[i], e);
    }
    let last = 0;
    for (let i = 0; i < n; i++) { if (isNaN(bins[i])) bins[i] = last; else last = bins[i]; }
    const out = new Float32Array(n);
    for (let i = 1; i < n; i++) out[i] = Math.max(0, Math.log(bins[i] + 1e-4) - Math.log(bins[i - 1] + 1e-4));
    let m = 0; for (let i = 0; i < n; i++) m += out[i]; m /= n || 1;
    for (let i = 0; i < n; i++) out[i] -= m;
    return out;
  }
  async function tick() {
    const now = Date.now();
    if (busy || now - lastRun < 3000) return;
    busy = true; lastRun = now;
    try {
      const vid = await window.pulse.companion.envelope(Math.max(since, now - 60000));
      if (!vid || vid.length < 300) return;            // need ~8 s of video sound
      const t0 = Math.max(vid[0][0], heard.length ? heard[0][0] : now, since), t1 = Math.min(vid[vid.length - 1][0], now);
      const n = Math.floor((t1 - t0) / BIN);
      if (n < 160) return;
      const V = onsets(vid, t0, n), S = onsets(heard, t0, n);
      const maxLag = Math.min(800, n - 120);            // up to ±40 s, always ≥ 6 s of overlap
      let best = -Infinity, bestK = 0, sum = 0, cnt = 0;
      for (let k = -maxLag; k <= maxLag; k++) {
        let c = 0, vv = 0, ss = 0;
        const a = Math.max(0, -k), b = Math.min(n, n - k);
        for (let i = a; i < b; i++) { const x = V[i], y = S[i + k]; c += x * y; vv += x * x; ss += y * y; }
        const r = vv && ss ? c / Math.sqrt(vv * ss) : 0;
        sum += r; cnt++;
        if (r > best) { best = r; bestK = k; }
      }
      const mean = sum / (cnt || 1);
      // only trust a clear match (same recording); live versions / remixes are left alone
      if (best < 0.25 || best < mean + 0.18) return;
      const shift = bestK * BIN / 1000;                // video is this many seconds ahead of the song
      if (Math.abs(shift) < 0.12) return;
      compOffset -= shift;
      await window.pulse.companion.nudge(shift);
      since = Date.now() + 600;                        // the video jumps; listen afresh after it
      if (window.__pulseDebugSync) console.warn(`[sync] shift ${shift.toFixed(2)}s r=${best.toFixed(2)} offset ${compOffset.toFixed(2)}`);
    } finally { busy = false; }
  }
  return { hear, tick, reset };
})();
window.pulse.onToast((text, ms) => toast(text, ms));
document.querySelectorAll('[data-signin]').forEach((b) => b.addEventListener('click', () => {
  closeOverlay();
  if (b.dataset.signin === 'ytmusic') {
    // Google only accepts sign-in from a real browser: Pulse opens an Edge window for it
    setSource('ytmusic');
    if (pageOpen) setPage(false);
    window.pulse.googleSignIn();
    return;
  }
  setSource(b.dataset.signin);
  setPage(true);
  toast(`Sign in on ${SOURCES[b.dataset.signin].name} with your Premium / Go+ account — no ads after that`, 7000);
}));
$('opt-login').addEventListener('change', async (e) => {
  e.target.checked = await window.pulse.login.set(e.target.checked);
  toast(e.target.checked ? 'Pulse will start with Windows' : 'Pulse won\'t start with Windows');
});
document.querySelectorAll('#controls [data-cmd]').forEach((b) => b.addEventListener('click', () => control(b.dataset.cmd)));
document.querySelectorAll('#src-menu [data-src]').forEach((b) => b.addEventListener('click', () => {
  setSource(b.dataset.src);
  closeOverlay();
  toast(SOURCES[source].inside ? `Songs will play on ${SOURCES[source].name}` : 'Songs will open in Spotify');
}));
$('src-btn').addEventListener('click', () => (overlay === 'src' ? closeOverlay() : openOverlay('src')));
$('settings-btn').addEventListener('click', () => (overlay === 'settings' ? closeOverlay() : openOverlay('settings')));
$('search-btn').addEventListener('click', () => (overlay === 'search' ? closeOverlay() : openOverlay('search')));
$('page-btn').addEventListener('click', () => setPage(!pageOpen));
$('full-btn').addEventListener('click', () => window.pulse.window('fullscreen'));
document.querySelectorAll('[data-win]').forEach((b) => b.addEventListener('click', () => window.pulse.window(b.dataset.win)));
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && (e.code === 'KeyK' || e.code === 'KeyF')) { e.preventDefault(); openOverlay('search'); return; }
  if (e.code === 'F11') { e.preventDefault(); window.pulse.window('fullscreen'); return; }
  if (e.code === 'Escape') { if (overlay) closeOverlay(); else if (pageOpen) setPage(false); return; }
  if (e.target.closest('input')) return; // typing in a box
  if (e.code === 'Space') { e.preventDefault(); control('toggle'); }
  if (e.code === 'ArrowRight' && e.ctrlKey) control('next');
  if (e.code === 'ArrowLeft' && e.ctrlKey) control('prev');
  if (e.code === 'KeyL' && !e.ctrlKey) $('lyrics-btn').click();
  if (e.code === 'KeyT' && !e.ctrlKey) tapKey(e.timeStamp);
  if (e.code === 'BracketLeft') nudgeLyrics(-0.5);
  if (e.code === 'BracketRight') nudgeLyrics(0.5);
  if (e.code === 'ArrowUp' && e.ctrlKey) setVolume(volume + 0.05);
  if (e.code === 'ArrowDown' && e.ctrlKey) setVolume(volume - 0.05);
  if (e.code === 'KeyV' && !e.ctrlKey) { $('opt-videobg').click(); toast(videoBg ? 'Music video on' : 'Music video off'); }
});

tickClock();
setInterval(tickClock, 1000);
setSource(source);
refresh();
connect();
requestAnimationFrame(frame);


// ============================================================ up next
let queueOpen = localStorage.getItem('pulse.queue') === 'open';
let queueItems = [];
function setQueue(open) {
  queueOpen = open;
  localStorage.setItem('pulse.queue', open ? 'open' : 'closed');
  $('queue').classList.toggle('hidden', !open);
  $('queue-btn').classList.toggle('on', open);
  body.classList.toggle('queue-open', open);
}
window.pulse.svc.onQueue((q) => {
  const items = (q && q.items) || [];
  const sig = items.map((i) => i.title + i.index).join('|');
  if (sig === queueItems.sig) return;
  queueItems = items; queueItems.sig = sig;
  renderQueue();
});
function renderQueue() {
  const list = $('queue-list');
  list.innerHTML = '';
  queueItems.forEach((it) => {
    const li = document.createElement('li');
    if (it.current) li.className = 'current';
    const meta = document.createElement('div'); meta.className = 'meta';
    const t = document.createElement('div'); t.className = 't'; t.textContent = tidyTitle(it.title, it.artist);
    const a = document.createElement('div'); a.className = 'a'; a.textContent = tidyArtist(it.artist);
    meta.append(t, a);
    const d = document.createElement('div'); d.className = 'd'; d.textContent = it.current ? '' : it.dur;
    const eq = document.createElement('div'); eq.className = 'eq'; eq.innerHTML = '<i></i><i></i><i></i>';
    li.append(picture(it.art), meta, it.current ? eq : d);
    li.title = it.current ? 'Playing now' : 'Play this now';
    li.addEventListener('click', () => { if (!it.current) window.pulse.svc.queuePlay('ytmusic', it.index); });
    list.appendChild(li);
  });
  $('queue-empty').classList.toggle('hidden', queueItems.length > 0);
  $('q-sub').textContent = queueItems.length > 1 ? `${queueItems.length - 1} songs after this one` : '';
  renderHistory();     // the Clear layout's list can show these
}
$('queue-btn').addEventListener('click', () => setQueue(!queueOpen));
$('queue-close').addEventListener('click', () => setQueue(false));
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input')) return;
  if (e.code === 'KeyQ' && !e.ctrlKey) setQueue(!queueOpen);
});
setQueue(queueOpen);

// ============================================================ lyric styles
lstyle = OLD_STYLE[lstyle] || lstyle;
function setLyricStyle(v) {
  if (!LYRIC_STYLES[v]) v = 'poster';
  lstyle = v;
  localStorage.setItem('pulse.lstyle', v);
  Object.keys(LYRIC_STYLES).forEach((x) => body.classList.toggle(`ls-${x}`, x === v));
  const box = $('lyrics-big');
  box.className = box.className.replace(/\blstyle-\S+/g, '').trim();
  box.classList.add('lyr', `lstyle-${v}`);
  body.classList.toggle('lp', LYRIC_STYLES[v].layout === 'rows');
  lyricIndex = -2;   // redraw the current line in the new style
  $('opt-lstyle-name').textContent = LYRIC_STYLES[v].name;
  lyricFx(v);
  if (LYRIC_STYLES[v].layout === 'scene') {
    if (!sceneEngine().ok) return setLyricStyle('sweep');   // no 3D graphics on this computer
    scenes.set(v);
    const t = current().track;
    sceneTitled = t ? `${t.title}\u0000${t.artist}` : '';    // mid-song: straight to the words
    sceneSong(current());
  }
  document.querySelectorAll('#ls-grid .ls-tile').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
}

// The style picker: every tile plays a little live preview of its style.
const PREVIEW_TEXT = 'feel the night tonight';
function buildPicker() {
  const grid = $('ls-grid');
  grid.innerHTML = '';
  for (const [id, st] of Object.entries(LYRIC_STYLES)) {
    const b = document.createElement('button');
    b.className = 'ls-tile'; b.dataset.v = id;
    const pv = document.createElement('div');
    pv.className = `lyr lyr-prev lstyle-${id} is-${st.layout === 'rows' ? 'rows' : st.layout}`;
    const cur = document.createElement('div'); cur.className = 'ly cur';
    pv.appendChild(cur);
    if (st.wall) { const wl = document.createElement('div'); wl.className = 'lyr-wall'; wl.innerHTML = '<div style="--age:0">all night</div>'; pv.prepend(wl); }
    b.append(pv, Object.assign(document.createElement('span'), { className: 'ls-name', textContent: st.name }));
    if (st.layout === 'scene') b.append(Object.assign(document.createElement('span'), { className: 'ls-full', textContent: 'Full screen' }));
    b.addEventListener('click', () => { setLyricStyle(id); toast(`Lyrics: ${st.name}`); });
    grid.appendChild(b);
  }
  setLyricStyle(lstyle);
}
function playPreviews() {
  clearInterval(previewTimer);
  let step = 0;
  const tiles = [...document.querySelectorAll('#ls-grid .ls-tile')];
  const sets = tiles.map((t) => {
    const id = t.dataset.v, cur = t.querySelector('.cur');
    cur.innerHTML = '';
    if (LYRIC_STYLES[id].layout === 'rows') {
      let seed = 11; const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
      return buildRows(cur, PREVIEW_TEXT, id, rnd);
    }
    return PREVIEW_TEXT.split(' ').map((w, i) => {
      if (i) cur.appendChild(document.createTextNode(' '));
      const s = document.createElement('span'); s.textContent = w; cur.appendChild(s);
      return { el: s };
    });
  });
  previewTimer = setInterval(() => {
    if (overlay !== 'lstyle') { clearInterval(previewTimer); return; }
    step++;
    sets.forEach((ws, n) => ws.forEach((k, i) => {
      const on = step > i && step <= ws.length + 4;
      const stay = on && i === ws.length - 1 && LYRIC_STYLES[tiles[n].dataset.v].layout === 'scene';   // a scene never ends on an empty screen
      k.el.classList.toggle('hit', on);
      k.el.classList.toggle('now', step === i + 1 || stay);
      k.el.style.setProperty('--k', on ? 1 : 0);
    }));
    if (step > ws_len(sets) + 5) step = 0;
  }, 380);
}
const ws_len = (sets) => Math.max(...sets.map((s) => s.length));
$('opt-lstyle').addEventListener('click', () => openOverlay('lstyle'));
$('lyrics-btn').addEventListener('contextmenu', (e) => { e.preventDefault(); openOverlay('lstyle'); });
buildPicker();

// Instrumental parts: a note and a bar that fills up until the singing starts again.

// ============================================================ screen glow
let edgeOn = localStorage.getItem('pulse.edge') === 'on';
let edgePos = localStorage.getItem('pulse.edgepos') || 'all';
let edgeDisplays = JSON.parse(localStorage.getItem('pulse.edgedisplays') || 'null');   // null = all screens
function sendEdgeConfig() {
  window.pulse.edge.config({ on: edgeOn, pos: edgePos, displays: edgeDisplays });
  $('opt-edge').checked = edgeOn;
  document.querySelectorAll('#opt-edgepos button').forEach((b) => b.classList.toggle('on', b.dataset.v === edgePos));
  $('opt-edgepos').classList.toggle('off', !edgeOn);
  $('opt-displays').classList.toggle('off', !edgeOn);
}
async function renderDisplays() {
  const list = await window.pulse.edge.displays();
  const box = $('opt-displays');
  box.innerHTML = '';
  if (list.length < 2) return;
  list.forEach((d, i) => {
    const lab = document.createElement('label'); lab.className = 'row';
    const cb = document.createElement('input'); cb.type = 'checkbox';
    cb.checked = !edgeDisplays || edgeDisplays.includes(d.id);
    cb.addEventListener('change', () => {
      const all = list.map((x) => x.id);
      let cur = edgeDisplays || all.slice();
      cur = cb.checked ? [...new Set([...cur, d.id])] : cur.filter((x) => x !== d.id);
      edgeDisplays = cur.length === all.length ? null : cur;
      localStorage.setItem('pulse.edgedisplays', JSON.stringify(edgeDisplays));
      sendEdgeConfig();
    });
    lab.append(cb, document.createTextNode(` Screen ${i + 1} · ${d.width} × ${d.height}${d.primary ? ' (main)' : ''}`));
    box.appendChild(lab);
  });
}
$('opt-edge').addEventListener('change', (e) => {
  edgeOn = e.target.checked;
  localStorage.setItem('pulse.edge', edgeOn ? 'on' : 'off');
  sendEdgeConfig();
  toast(edgeOn ? 'Your screen edges glow with the music' : 'Screen glow off');
});
document.querySelectorAll('#opt-edgepos button').forEach((b) => b.addEventListener('click', () => {
  edgePos = b.dataset.v; localStorage.setItem('pulse.edgepos', edgePos); sendEdgeConfig();
}));
$('settings-btn').addEventListener('click', renderDisplays);
sendEdgeConfig();

let lastEdgeSend = 0;
function edgeFrame(playing) {
  if (!edgeOn) return;
  const now = performance.now();
  if (now - lastEdgeSend < 33) return;            // ~30 updates a second
  if (!playing && shown < 0.01 && edgeFrame.idle) return;   // rest while paused
  edgeFrame.idle = !playing && shown < 0.01;
  lastEdgeSend = now;
  window.pulse.edge.frame({ lvl: +shown.toFixed(3), c: accent, sides: glide.sides.map((c) => c.map(Math.round)), playing });
}

// ============================================================ taskbar / tray icon
// The window's icon becomes the cover with a ring that pulses on the beat.
const ico = document.createElement('canvas'); ico.width = ico.height = 64;
// a plain (CPU) canvas: reading a GPU canvas back for the PNG stalled a frame each time
const icx = ico.getContext('2d', { willReadFrequently: true });
let icoArt = null, icoArtSrc = null, lastIcon = 0, iconIdle = false;
async function loadIconArt(src) {
  icoArtSrc = src; icoArt = null;
  if (!src) return;
  try {
    const data = await window.pulse.artData(src);      // fetched by the app, so the canvas stays readable
    if (icoArtSrc !== src || !data) return;
    const img = new Image();
    img.onload = () => { if (icoArtSrc === src) { icoArt = img; iconIdle = false; } };
    img.src = data;
  } catch { /* keep the plain ring */ }
}
function iconFrame(playing) {
  const want = shownTrack && shownTrack.art && !shownTrack.ad ? shownTrack.art : null;
  if (want !== icoArtSrc) { loadIconArt(want); iconIdle = false; }
  const now = performance.now();
  if (now - lastIcon < 125) return;               // 8 times a second is plenty for an icon
  if (!playing && iconIdle) return;
  lastIcon = now;
  iconIdle = !playing;
  const [r, g, b] = accent;
  icx.clearRect(0, 0, 64, 64);
  const ring = playing ? shown : 0;
  // glow ring
  icx.lineWidth = 4 + ring * 3;
  icx.strokeStyle = `rgba(${r},${g},${b},${0.55 + ring * 0.45})`;
  icx.shadowColor = `rgb(${r},${g},${b})`; icx.shadowBlur = 4 + ring * 10;
  icx.beginPath(); icx.arc(32, 32, 27, 0, Math.PI * 2); icx.stroke();
  icx.shadowBlur = 0;
  // cover inside
  icx.save();
  icx.beginPath(); icx.arc(32, 32, 22 - ring * 1.5, 0, Math.PI * 2); icx.clip();
  if (icoArt) icx.drawImage(icoArt, 6, 6, 52, 52);
  else { icx.fillStyle = `rgb(${r},${g},${b})`; icx.fillRect(0, 0, 64, 64); icx.fillStyle = '#fff'; icx.beginPath(); icx.arc(32, 32, 6, 0, Math.PI * 2); icx.fill(); }
  icx.restore();
  window.pulse.setIcon(ico.toDataURL('image/png'), shownTrack ? `${shownTrack.title} · ${shownTrack.artist}` : 'Pulse', playing);
}

window.pulse.onTray((a) => {
  if (a === 'edge') { $('opt-edge').click(); return; }
  control(a);
});

// ---------------------------------------------------- video quality
let bestQ = localStorage.getItem('pulse.bestq') !== 'off';
$('opt-bestq').checked = bestQ;
window.pulse.svc.bestQuality(bestQ);
$('opt-bestq').addEventListener('change', (e) => {
  bestQ = e.target.checked;
  localStorage.setItem('pulse.bestq', bestQ ? 'on' : 'off');
  window.pulse.svc.bestQuality(bestQ);
  toast(bestQ ? 'Music videos play in the best quality they have' : 'YouTube Music picks the video quality');
});
window.pulse.svc.onQuality((q) => { $('opt-quality').textContent = q ? `Now playing in ${q}` : ''; });

// ------------------------------------------------------------ updates
// Settings shows where the self-update is; "Restart to update" installs it now.
let updateState = null;
function showUpdate(u) {
  updateState = u;
  const b = $('opt-update');
  const text = {
    dev: 'Updates: off in the dev copy', idle: 'Check for updates', checking: 'Checking…', latest: 'Up to date',
    downloading: `Downloading ${u.version || ''} · ${u.percent || 0}%`,
    ready: `Restart to update to ${u.version}` + (u.delta && u.size ? ` · ${u.size >= 1048576 ? (u.size / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(u.size / 1024)) + ' KB'}` : ''),
    error: 'Check for updates',
  }[u.state] || 'Check for updates';
  b.textContent = text;
  b.disabled = ['dev', 'checking', 'downloading'].includes(u.state);
  b.classList.toggle('ready', u.state === 'ready');
}
window.pulse.update.on(showUpdate);
$('opt-update').addEventListener('click', () => {
  if (updateState && updateState.state === 'ready') window.pulse.update.install();
  else window.pulse.update.check().then(showUpdate);
});

// ---------------------------------------------------------------- clock style, background
const CLOCKS = ['outline', 'solid', 'glass', 'tall', 'serif', 'thin'];
let clockStyle = localStorage.getItem('pulse.clock') || 'outline';
function setClock(v) {
  if (!CLOCKS.includes(v)) v = 'outline';
  clockStyle = v;
  localStorage.setItem('pulse.clock', v);
  CLOCKS.forEach((k) => body.classList.toggle(`clock-${k}`, k === v && k !== 'outline'));
  document.querySelectorAll('#opt-clock button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
}
const bgMotion = () => localStorage.getItem('pulse.bgmotion') || 'liquid';
function setBgMotion(v) {
  if (!['liquid', 'swirl', 'still'].includes(v)) v = 'liquid';
  if (v !== bgMotion()) ambient.setMode(v);
  document.querySelectorAll('#opt-bgmotion button').forEach((b) => b.classList.toggle('on', b.dataset.v === v));
}
document.querySelectorAll('#opt-clock button').forEach((b) => b.addEventListener('click', () => setClock(b.dataset.v)));
document.querySelectorAll('#opt-bgmotion button').forEach((b) => b.addEventListener('click', () => setBgMotion(b.dataset.v)));
setClock(clockStyle);
document.querySelectorAll('#opt-bgmotion button').forEach((b) => b.classList.toggle('on', b.dataset.v === bgMotion()));

// ---------------------------------------------------------------- auto-sync
// Lyrics sites are timed by hand, and now and then to a different cut of the
// song (a music video with an intro, a radio edit). The helper hears how much
// singing there is right now (the voice in the middle of the mix). Pulse lines
// the sung parts of the lyrics up against that, and when they are clearly off
// (half a second or more, with one clear answer) it moves them to match.
const sync = { key: '', sum: null, cnt: null, heard: 0, at: 0, locked: false, fixes: 0, rev: 0 };
const autoSyncOn = () => localStorage.getItem('pulse.autosync2') === 'on' && !exactOn();   // exact word timing does this better
let syncMemo = { k: '', v: 0 };
function syncShift(t) {
  const s = current();
  if (!autoSyncOn() || timedToTrack(s)) return 0;
  const k = `${lyrKey(t)}|${s.lyricsId || ''}|${sync.rev}`;
  if (syncMemo.k !== k) {
    let v = 0;
    try { const o = JSON.parse(localStorage.getItem(`pulse.sync2.${lyrKey(t)}`) || 'null'); if (o && String(o.id || '') === lyrId(s)) v = Number(o.v) || 0; } catch {}
    syncMemo = { k, v };
  }
  return syncMemo.v;
}
function syncHear(vp) {
  const s = current();
  if (!s.track || !s.playing || !lyricLines || lyricLines.length < 4 || !autoSyncOn() || timedToTrack(s)) return;
  const key = lyrKey(s.track);
  if (sync.key !== key || !sync.sum) {
    const n = Math.ceil((s.dur > 0 ? s.dur : 600) * 10) + 20;
    Object.assign(sync, { key, sum: new Float32Array(n), cnt: new Uint8Array(n), heard: 0, at: performance.now(), locked: !!manualOffset(s), fixes: 0 });
  }
  if (sync.locked) return;
  const b = Math.floor((currentPosition() - 0.05) * 10);
  if (b < 0 || b >= sync.sum.length) return;
  if (sync.cnt[b] < 255) { if (!sync.cnt[b]) sync.heard++; sync.sum[b] += vp; sync.cnt[b]++; }
  const now = performance.now();
  if (now - sync.at > 2500) { sync.at = now; syncCheck(s); }
}
// 1 while a line is being sung, per tenth of a second of the lyrics
function sungMask(lines) {
  const n = Math.ceil((lines[lines.length - 1].t + 8) * 10) + 1;
  const m = new Uint8Array(Math.max(1, n));
  for (let i = 0; i < lines.length; i++) {
    if (!(lines[i].text || '').trim()) continue;
    const a = lines[i].t, nx = lines[i + 1] ? lines[i + 1].t : a + 5;
    const b = Math.min(a + lineSpan(i) + 0.3, nx - 0.05);
    for (let k = Math.max(0, Math.floor(a * 10)); k < Math.min(n, Math.ceil(b * 10)); k++) m[k] = 1;
  }
  return m;
}
function syncScan(base) {
  // what was heard, smoothed a little, loud spikes clipped
  const idx = [], raw = [];
  for (let b = 0; b < sync.sum.length; b++) if (sync.cnt[b]) { idx.push(b); raw.push(sync.sum[b] / sync.cnt[b]); }
  const n = raw.length;
  const sm = raw.map((v, i) => { let t = v, c = 1; if (i > 0 && idx[i - 1] === idx[i] - 1) { t += raw[i - 1]; c++; } if (i < n - 1 && idx[i + 1] === idx[i] + 1) { t += raw[i + 1]; c++; } return t / c; });
  const cap = [...sm].sort((a, b) => a - b)[Math.floor(n * 0.97)] || 0;
  const v = sm.map((x) => Math.min(x, cap));
  const total = v.reduce((a, b) => a + b, 0), mean = total / n;
  const sd = Math.sqrt(v.reduce((a, b) => a + (b - mean) * (b - mean), 0) / n);
  const m = sungMask(lyricLines);
  // how well "singing now" follows "a line is being sung", with the lyrics moved by d
  const corr = (d) => {
    let n1 = 0, s1 = 0;
    const off = Math.round((base + d) * 10);
    for (let i = 0; i < n; i++) { const k = idx[i] - off; if (k >= 0 && k < m.length && m[k]) { n1++; s1 += v[i]; } }
    if (n1 < 30 || n - n1 < 30 || sd < 1e-5) return -1;
    const p = n1 / n;
    return (s1 / n1 - (total - s1) / (n - n1)) * Math.sqrt(p * (1 - p)) / sd;
  };
  const rs = [];
  for (let k = -80; k <= 120; k++) rs.push([k / 10, corr(k / 10)]);
  return { rs, r0: corr(0) };
}
function syncCheck(s) {
  if (sync.heard < 250) return;                                   // 25 s of the song heard
  if (sync.heard > 1100 || sync.fixes >= 2) { sync.locked = true; return; }
  const { rs, r0 } = syncScan(contentOffset());
  if (r0 <= -1) return;          // not enough of the lyrics' singing heard yet to judge
  let best = -1, bd = 0;
  for (const [d, r] of rs) if (r > best) { best = r; bd = d; }
  let rival = -1;
  for (const [d, r] of rs) if (Math.abs(d - bd) >= 1.5 && r > rival) rival = r;
  if (Math.abs(bd) < 0.5 || best < 0.22 || best - r0 < 0.08 || best - rival < 0.04) return;
  const key = `pulse.sync2.${lyrKey(s.track)}`;
  let prev = 0;
  try { const o = JSON.parse(localStorage.getItem(key) || 'null'); if (o && String(o.id || '') === lyrId(s)) prev = Number(o.v) || 0; } catch {}
  const v = Math.round((prev + bd) * 10) / 10;
  localStorage.setItem(key, JSON.stringify({ id: lyrId(s), v }));
  sync.rev++; sync.fixes++; lyricIndex = -2;
  showTiming();
  toast(`Lyrics matched to the singing · moved ${Math.abs(bd).toFixed(1)}s ${bd > 0 ? 'later' : 'earlier'}`);
}

// ------------------------------------------------------- exact word timing
// The helper listens to the song that plays and finds when each word is sung
// (helper/words.py). While it learns, lines it has heard are exact, the others
// are moved by how far off the lyrics turned out to be, and a repeated line
// (the chorus) takes the rhythm it had the first time. The next time the song
// plays, every word is known from the start.
function earHello() {
  command('words_on', { on: exactOn() });
  ear.sig = '';
  earFollow(current());
}
// tell the helper which song and lyrics are up
function earFollow(src) {
  const t = src.track;
  const ok = exactOn() && t && !t.ad && src.lyrics && src.lyrics.length >= 4;
  const rec = src === inside ? inside.vid || Math.round(src.dur || 0) : Math.round((src.dur || 0) / 2);   // which recording
  const key = ok ? `${lyrKey(t)}\u0000${rec}` : '', sig = ok ? `${key}|${lyrId(src)}|${src.lyrics.length}` : '';
  if (sig === ear.sig) return;
  src.timed = null; src.ear = null;
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  Object.assign(ear, { sig, key, last: null, heard: 0, hold: performance.now() + 800 });
  command('words_song', ok ? { key, id: lyrId(src), dur: src.dur || 0, shift: contentOffset(), steady: src === inside, lines: src.lyrics.map((l) => ({ t: l.t, text: l.text || '' })) } : {});
}
setInterval(() => {
  if (!ear.sig || ear.state !== 'ready' || !exactOn()) return;
  earFollow(current());                            // the length of the song can come in late
  const s = current(), now = performance.now(), p = currentPosition();
  // a jump (seek, skip, buffering): the sound follows a moment later, so wait for it
  if (ear.last && Math.abs(p - ear.last.p - (s.playing ? (now - ear.last.now) / 1000 : 0)) > 0.35) ear.hold = now + 1500;
  ear.last = { p, now };
  command('words_at', { key: ear.key, pos: p, ts: Date.now(), playing: !!s.playing && now >= ear.hold });
}, 500);
function earWords(msg) {
  const s = current();
  if (!ear.key || msg.key !== ear.key || String(msg.id || '') !== lyrId(s) || !s.lyrics) return;
  s.ear = s.ear || {};
  s.ear[msg.saved ? 'saved' : 'live'] = { shift: msg.shift, lines: new Map(msg.lines.filter((l) => l.ok && l.w.length).map((l) => [l.i, l])) };
  if (!msg.saved) ear.heard = msg.heard || 0;
  const was = lyricLines;
  s.timed = earLines(s.lyrics, s.ear, s === inside);
  if (sceneLines === was) sceneLines = s.timed;    // same song: the scene carries on
  if (was) lyricLines = s.timed;
  ear.swap = performance.now();
  showTiming();
}
function earLines(lines, { saved, live }, steady) {
  const shift = live ? live.shift : saved.shift;
  const drift = live && saved && !steady ? live.shift - saved.shift : 0;   // other apps' clocks differ a little each time
  const seen = new Map();
  const out = lines.map((l, i) => {
    const h = live && live.lines.get(i), k = h || (saved && saved.lines.get(i)), d = h ? 0 : drift;
    if (!k) return { ...l, t: l.t + shift };
    const wide = /[\ud800-\udfff]/.test(l.text) ? [...l.text] : null;      // the helper counts an emoji as one letter
    const w = k.w.map(([c, t]) => [wide ? wide.slice(0, c).join('').length : c, t + d]);
    const r = { ...l, t: w[0][1], e: k.e + d, w };
    if (!seen.has(l.text)) seen.set(l.text, r);
    return r;
  });
  out.forEach((l, i) => {
    const like = !l.w && l.text && seen.get(l.text);
    if (like) {
      const len = like.e - like.t, room = (out[i + 1] ? out[i + 1].t : l.t + 9) - l.t;
      if (room > len * 0.8) { l.w = like.w.map(([c, t]) => [c, t - like.t + l.t]); l.e = l.t + len; }
    }
    if (!i) return;
    const p = out[i - 1];
    const from = Math.max(l.t, (l.text || '').trim() || !p.w ? p.t + 0.05 : p.e + 0.1);   // lines stay in order
    if (from !== l.t && !l.w) l.t = from; else if (l.t < p.t) p.t = l.t - 0.05;
  });
  return out;
}
const earSays = (s) => {
  const sung = s.timed.filter((l) => (l.text || '').trim()), known = sung.filter((l) => l.w).length;
  return known >= sung.length * 0.95 ? 'Every word timed by ear.' : `Learning this song by ear: ${Math.round(known * 100 / Math.max(1, sung.length))}% of the lines are exact.`;
};
function earState(msg) {
  const was = ear.state;
  Object.assign(ear, { state: msg.state, pct: msg.pct, mb: msg.mb, error: msg.error, slow: msg.slow });
  if (msg.state === 'missing' && !exactOn() && !localStorage.getItem('pulse.exact.hint')) {
    localStorage.setItem('pulse.exact.hint', '1');
    setTimeout(() => toast('New: exact word timing. Turn it on in Settings, under Lyrics', 8000), 8000);
  }
  if (msg.state === 'ready' && was === 'downloading') toast('Exact word timing is ready. It learns each song as you play it', 6000);
  showExact();
}
function showExact() {
  if (!$('opt-exact')) return;
  const on = exactOn(), st = ear.state;
  $('opt-exact').checked = on;
  $('opt-exact-note').textContent = on && st === 'downloading' ? `Downloading… ${ear.pct}% of ${ear.mb} MB`
    : on && st === 'error' ? ear.error
      : on && ear.slow ? 'This PC can’t keep up with it while music plays, so it’s resting.'
        : on && st === 'ready' ? 'On. The first play lines a song up; from the next play on, every word is exact.'
          : `Pulse listens as a song plays and learns when each word is sung. ${st === 'ready' ? '' : `One download of ${ear.mb} MB. `}Nothing it hears leaves this PC.`;
  const again = on && (st === 'error' || st === 'missing'), del = !on && st === 'ready';
  $('opt-exact-do').classList.toggle('hidden', !again && !del);
  $('opt-exact-do').textContent = again ? 'Download again' : `Delete the download (${ear.mb} MB)`;
  $('opt-autosync').closest('label').classList.toggle('hidden', on || localStorage.getItem('pulse.autosync2') !== 'on');
}
$('opt-exact').addEventListener('change', (e) => {
  localStorage.setItem('pulse.exact', e.target.checked ? 'on' : 'off');
  const s = current();
  if (!e.target.checked) { s.timed = null; s.ear = null; }
  earHello();
  if (e.target.checked && ear.state !== 'ready') command('words_get');
  showLyrics(s); showTiming();
});
$('opt-exact-do').addEventListener('click', () => command(exactOn() ? 'words_get' : 'words_remove'));

// ------------------------------------------------------------- other lyrics
// lrclib often has a song timed by several people, or timed to another cut of
// it. "Other lyrics" lists them with how each one's timing differs from the
// lyrics on screen; the one you pick is remembered for the song.
let olFor = null;
const normText = (t) => (t || '').toLowerCase().replace(/[^a-z0-9À-ɏ]+/g, ' ').trim();
function shiftBetween(a, b) {   // how much later b is timed than a (median over the lines both have)
  const seen = new Map(), used = new Map(), d = [];
  for (const l of a) { const k = normText(l.text); if (k) { if (!seen.has(k)) seen.set(k, []); seen.get(k).push(l.t); } }
  for (const l of b) {
    const k = normText(l.text); if (!k || !seen.has(k)) continue;
    const n = used.get(k) || 0; used.set(k, n + 1);
    if (n < seen.get(k).length) d.push(l.t - seen.get(k)[n]);
  }
  if (d.length < 4) return null;
  d.sort((x, y) => x - y);
  return d[d.length >> 1];
}
function openOtherLyrics() {
  const s = current();
  openOverlay('ol');
  $('ol-list').innerHTML = '';
  showTiming();
  if (!s.track) { $('ol-song').textContent = ''; $('ol-msg').textContent = 'Play a song first.'; return; }
  olFor = lyrKey(s.track);
  $('ol-song').textContent = `${s.track.title} · ${s.track.artist}`;
  $('ol-msg').textContent = 'Looking for other versions…';
  tapList(true);
  if (!command('lyrics_options', { title: s.track.title, artist: s.track.artist, duration: s.dur || 0, videoId: s === inside && s.service === 'ytmusic' ? s.videoId || '' : '' })) $('ol-msg').textContent = 'Lyrics aren’t connected right now.';
}
function showLyricOptions(msg) {
  const s = current();
  if (overlay !== 'ol' || !s.track || olFor !== lyrKey(s.track) || msg.title !== s.track.title) return;
  const list = $('ol-list');
  list.innerHTML = '';
  const cur = s.lyrics || [];
  // the lyrics on screen first, then versions that are actually timed differently
  const shown = cur.length ? [{ id: s.lyricsId, name: s.track.title, artist: s.track.artist, album: timedToTrack(s) ? 'YouTube Music · timed to this recording' : '', duration: s.songLen || s.dur || 0, lines: cur, sh: 0 }] : [];
  for (const o of msg.options || []) {
    if (String(o.id) === lyrId(s)) { if (shown[0]) shown[0].album = o.album; continue; }
    const sh = cur.length ? shiftBetween(cur, o.lines) : null;
    // the same timing as one already listed (copies on compilations): picking it would change nothing
    if (shown.some((x) => Math.abs((x.duration || o.duration) - o.duration) <= 1.5 && x.sh != null && sh != null && Math.abs(x.sh - sh) < 0.12)) continue;
    shown.push({ ...o, sh });
  }
  $('ol-msg').textContent = shown.length > 1 ? '' : msg.error ? 'Couldn’t reach the lyrics site.' : 'No other timings of this song.';
  if (!shown.length) return;
  for (const o of shown.slice(0, 12)) {
    const li = document.createElement('li');
    const using = String(o.id) === lyrId(s);
    li.classList.toggle('on', using);
    const t = document.createElement('div'); t.className = 't'; t.textContent = `${o.name || s.track.title} · ${o.artist || ''}`;
    const a = document.createElement('div'); a.className = 'a';
    const when = using ? 'on screen now' : o.sh == null ? 'different words' : Math.abs(o.sh) < 0.08 ? 'same timing' : `${Math.abs(o.sh).toFixed(1)}s ${o.sh > 0 ? 'later' : 'earlier'}`;
    a.textContent = [fmt(o.duration), when, o.album].filter(Boolean).join('  ·  ');
    const ck = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); ck.setAttribute('class', 'ck');
    const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-check'); ck.appendChild(u);
    const meta = document.createElement('div'); meta.className = 'meta'; meta.append(t, a);
    li.append(meta, ck);
    li.title = using ? 'These are on screen' : 'Use these lyrics for this song';
    li.addEventListener('click', () => {
      if (using) return;
      takePickedLyrics({ title: s.track.title, artist: s.track.artist, id: o.id, lines: o.lines, song_duration: o.duration }, true);
      closeOverlay();
    });
    list.appendChild(li);
  }
}
function takePickedLyrics(msg, chosen) {
  if (!msg.lines || !msg.lines.length) return;
  for (const s of [inside, outside]) {
    if (!s.track || s.track.title !== msg.title || s.track.artist !== msg.artist) continue;
    s.lyrics = msg.lines; s.lyricsStatus = 'ok'; s.lyricsId = msg.id;
    s.songLen = msg.song_duration || 0;
    if (chosen) localStorage.setItem(`pulse.lyrpick2.${lyrKey(s.track)}`, String(msg.id));
    if (s === current()) { showLyrics(s); sync.locked = !!manualOffset(s); sync.fixes = 0; sync.rev++; lyricIndex = -2; showTiming(); tapList(true); }
  }
  if (chosen) toast('Using these lyrics for this song');
}
function usePickedLyrics(s) {
  if (!s.track) return;
  const id = localStorage.getItem(`pulse.lyrpick2.${lyrKey(s.track)}`) || '';
  if (id && id !== lyrId(s)) command('lyrics_pick', { id, title: s.track.title, artist: s.track.artist });
}

// timing controls: this song (Other lyrics) and the speakers (Settings)
const secs = (v) => (Math.abs(v) < 0.025 ? 'On time' : `${Number(Math.abs(v).toFixed(Math.abs(v) < 1 ? 2 : 1))}s ${v > 0 ? 'later' : 'earlier'}`);
function showTiming() {
  const s = current();
  const t = s.track;
  if ($('ol-off')) $('ol-off').textContent = t ? secs(manualOffset(s)) : 'On time';
  if ($('ol-sync')) {
    const v = t ? syncShift(t) : 0, intro = t ? introOffset(s) : 0;
    $('ol-sync').textContent = !t || !s.lyrics || !s.lyrics.length ? '' : s.timed ? earSays(s) : [
      timedToTrack(s) ? 'From YouTube Music, timed to this exact recording.' : 'From lrclib, timed by fans to a copy of this song.',
      intro ? `Music video: the song starts ${intro.toFixed(1)}s in` : '',
      v ? `Matched to the singing: ${Math.abs(v).toFixed(1)}s ${v > 0 ? 'later' : 'earlier'}` : '',
    ].filter(Boolean).join(' · ');
  }
  const set = localStorage.getItem('pulse.lyrdelay');
  if ($('opt-delay')) $('opt-delay').textContent = set != null && set !== '' ? secs(Number(set) || 0) : audioOut.bt ? 'Auto · 0.18s (Bluetooth)' : 'Auto · none';
  if ($('opt-autosync')) $('opt-autosync').checked = autoSyncOn();
  showExact();
}
document.querySelectorAll('[data-ol]').forEach((b) => b.addEventListener('click', () => nudgeLyrics(Number(b.dataset.ol))));
document.querySelectorAll('[data-delay]').forEach((b) => b.addEventListener('click', () => {
  const v = Math.max(-1, Math.min(1.5, Math.round((lyricDelay() + Number(b.dataset.delay)) * 100) / 100));
  localStorage.setItem('pulse.lyrdelay', String(v));
  lyricIndex = -2; showTiming();
}));
$('opt-delay').addEventListener('dblclick', () => { localStorage.removeItem('pulse.lyrdelay'); showTiming(); toast('Speaker delay: automatic'); });
$('opt-autosync').addEventListener('change', (e) => { localStorage.setItem('pulse.autosync2', e.target.checked ? 'on' : 'off'); sync.rev++; lyricIndex = -2; showTiming(); });

// Tap to sync: click a line the moment the singer starts it, and the whole song
// moves to match. More taps refine it (the middle of the last few counts).
const REACT = 0.2;                                  // a click comes about this long after you hear the line start
let taps = { key: '', offs: [] };
let tapShown = '';
function tapList(force) {
  const box = $('ol-tap');
  if (!box || overlay !== 'ol') return;
  const s = current();
  const lines = lyricLines || [];
  const words = [];
  lines.forEach((l, i) => { if ((l.text || '').trim()) words.push(i); });
  if (!s.track || words.length < 2) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  if (!force && box.matches(':hover')) return;    // don't move a line you are about to click
  const cur = Math.max(-1, findLine(currentPosition() - lyricOffset() + LYRIC_LEAD));
  let at = words.findIndex((i) => i >= cur);
  if (at < 0) at = words.length - 1;
  const pick = words.slice(Math.max(0, at - 1), Math.max(0, at - 1) + 6);
  const sig = `${lyrId(s)}|${pick.join(',')}|${cur}`;
  if (!force && sig === tapShown) return;
  tapShown = sig;
  const ul = $('ol-tap-list');
  ul.innerHTML = '';
  for (const i of pick) {
    const li = document.createElement('li');
    li.textContent = lines[i].text;
    li.dataset.i = i;
    li.classList.toggle('cur', i === cur);
    ul.appendChild(li);
  }
}
function tapLine(i, ts) {
  const s = current();
  if (!s.track || !lyricLines || !lyricLines[i]) return;
  const p = currentPosition() - Math.max(0, (performance.now() - ts) / 1000);
  const want = p - REACT - lyricLines[i].t;        // the offset that starts line i when you heard it
  const key = `${lyrKey(s.track)}|${lyrId(s)}`;
  if (taps.key !== key) taps = { key, offs: [] };
  taps.offs = taps.offs.filter((o) => Math.abs(o - want) < 1).concat(want).slice(-3);
  const sorted = [...taps.offs].sort((a, b) => a - b);
  const h = sorted.length >> 1;
  const total = sorted.length % 2 ? sorted[h] : (sorted[h - 1] + sorted[h]) / 2;
  const v = Math.round((manualOffset(s) + total - lyricOffset()) * 20) / 20;
  setManualOffset(s, v);
  sync.locked = true; lyricIndex = -2;
  showTiming(); tapList(true);
  toast(Math.abs(v) < 0.03 ? 'Lyrics were already on time' : `Lyrics lined up · ${secs(v).toLowerCase()}${taps.offs.length > 1 ? `  ·  ${taps.offs.length} taps` : ''}`);
}
$('ol-tap-list').addEventListener('mousedown', (e) => {
  const li = e.target.closest('li');
  if (!li) return;
  e.preventDefault();
  e.stopPropagation();          // the list is redrawn: "a click outside closes the menu" must not see the old line
  const i = Number(li.dataset.i);
  tapLine(i, e.timeStamp);
  const now = document.querySelector(`#ol-tap-list li[data-i="${i}"]`);
  if (now) { now.classList.add('tapped'); setTimeout(() => now.classList.remove('tapped'), 450); }
});
$('ol-tap-reset').addEventListener('click', () => {
  const s = current(); if (!s.track) return;
  setManualOffset(s, 0); taps = { key: '', offs: [] };
  lyricIndex = -2; showTiming(); tapList(true);
  toast('Lyrics back to their own timing');
});
setInterval(() => { if (overlay === 'ol') tapList(false); }, 200);
// T: the line that just started, for fine-tuning once they are close
function tapKey(ts) {
  const s = current();
  if (!s.track || !lyricLines || !lyricLines.length) return;
  const p = currentPosition() - Math.max(0, (performance.now() - ts) / 1000) - REACT - lyricOffset();
  let best = -1, bd = 1.5;
  lyricLines.forEach((l, i) => { if ((l.text || '').trim() && Math.abs(l.t - p) < bd) { bd = Math.abs(l.t - p); best = i; } });
  if (best < 0) { openOtherLyrics(); toast('Click the line the moment it’s sung'); return; }
  tapLine(best, ts);
}
$('opt-other').addEventListener('click', openOtherLyrics);
showTiming();

// ---------------------------------------------------------------- layouts
// A layout is a look (Crystal, Frosted, ...) plus the lyric style and the
// main switches. The built-in looks are listed first; layouts you save follow.
const LOOKS = { clear: 'Clear', crystal: 'Crystal', frosted: 'Frosted', deck: 'Deck', stage: 'Stage', float: 'Float', pocket: 'Pocket' };
const LAYOUT_SWITCHES = ['opt-showcase', 'opt-trails', 'opt-cursor', 'opt-videobg'];
let savedLayouts = [];
try { savedLayouts = JSON.parse(localStorage.getItem('pulse.layouts') || '[]').filter((l) => l && l.name && LOOKS[l.look]); } catch { savedLayouts = []; }
let activeLayout = localStorage.getItem('pulse.layout') || 'crystal';
function setLook(look) {
  if (!LOOKS[look]) look = 'crystal';
  Object.keys(LOOKS).forEach((k) => body.classList.toggle(`theme-${k}`, k === look));
  npcOn = ['stage', 'float', 'pocket'].includes(look);
  localStorage.setItem('pulse.look', look);
  requestAnimationFrame(flowKick);   // the covers make room for the panel
  renderHistory();                   // Clear can list what plays next, the others list what you played
  alignSoon();
}
function currentLayout(name) {
  const sw = {};
  LAYOUT_SWITCHES.forEach((id) => { sw[id] = $(id).checked; });
  return { name, look: localStorage.getItem('pulse.look') || 'crystal', lstyle, lyrics: lyricsOn, sw, clock: clockStyle, bgm: bgMotion() };
}
function applyLayout(l) {
  setLook(l.look);
  if (l.clock) setClock(l.clock);
  if (l.bgm) setBgMotion(l.bgm);
  if (l.lstyle && LYRIC_STYLES[l.lstyle] && l.lstyle !== lstyle) setLyricStyle(l.lstyle);
  for (const [id, v] of Object.entries(l.sw || {})) {
    const box = $(id);
    if (box && box.checked !== !!v) { box.checked = !!v; box.dispatchEvent(new Event('change')); }
  }
  if (typeof l.lyrics === 'boolean' && l.lyrics !== lyricsOn) $('lyrics-btn').click();
}
function selectLayout(key) {
  activeLayout = key;
  localStorage.setItem('pulse.layout', key);
  if (key.startsWith('u:')) { const l = savedLayouts.find((x) => `u:${x.name}` === key); if (l) applyLayout(l); }
  else { setLook(key); if (key === 'clear') CLEAR_SETUP(); }
  renderLayouts();
}
function renderLayouts() {
  const box = $('opt-layout');
  box.innerHTML = '';
  const add = (key, label, del) => {
    const b = document.createElement('button');
    b.textContent = label; b.dataset.v = key;
    b.classList.toggle('on', key === activeLayout);
    b.addEventListener('click', () => { selectLayout(key); toast(`Layout: ${label}`); });
    if (del) {
      const x = document.createElement('span'); x.className = 'x'; x.textContent = '×'; x.title = 'Delete this layout';
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        savedLayouts = savedLayouts.filter((l) => l.name !== label);
        localStorage.setItem('pulse.layouts', JSON.stringify(savedLayouts));
        if (activeLayout === key) activeLayout = localStorage.getItem('pulse.look') || 'crystal';
        localStorage.setItem('pulse.layout', activeLayout);
        renderLayouts(); toast(`Deleted “${label}”`);
      });
      b.appendChild(x);
    }
    box.appendChild(b);
  };
  Object.entries(LOOKS).forEach(([k, v]) => add(k, v, false));
  savedLayouts.forEach((l) => add(`u:${l.name}`, l.name, true));
}
$('lay-save').addEventListener('click', () => {
  const input = $('lay-name');
  const name = input.value.trim().slice(0, 24) || `My layout ${savedLayouts.length + 1}`;
  const l = currentLayout(name);
  const i = savedLayouts.findIndex((x) => x.name.toLowerCase() === name.toLowerCase());
  if (i >= 0) savedLayouts[i] = l; else savedLayouts.push(l);
  localStorage.setItem('pulse.layouts', JSON.stringify(savedLayouts));
  input.value = '';
  activeLayout = `u:${name}`; localStorage.setItem('pulse.layout', activeLayout);
  renderLayouts();
  toast(i >= 0 ? `Updated “${name}”` : `Saved “${name}”`);
});
$('lay-name').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') $('lay-save').click(); });
setLook(localStorage.getItem('pulse.look') || 'crystal');
renderLayouts();

// ---------------------------------------------------------------- Clear layout
// Everything floats on the picture: the clock on top, the list turned in 3D
// on the left, the cover tilted beside the lyrics, and three clean rows at the
// bottom (song + tools, the timeline, the controls). No glass dock.
const CLEAR_SETUP = () => {
  const on = (id) => { const b = $(id); if (b && !b.checked) { b.checked = true; b.dispatchEvent(new Event('change')); } };
  on('opt-showcase'); on('opt-trails');
  if (LYRIC_STYLES[lstyle] && LYRIC_STYLES[lstyle].layout === 'rows') setLyricStyle('sweep');   // one clean line beside the cover
};
document.querySelectorAll('[data-proxy]').forEach((b) => b.addEventListener('click', () => $(b.dataset.proxy).click()));
function showEye() {
  $('eye-icon').setAttribute('href', videoBg ? '#i-eye' : '#i-eye-off');
  $('eye-btn').classList.toggle('on', videoBg);
}
$('eye-btn').addEventListener('click', () => { $('opt-videobg').click(); toast(videoBg ? 'Music video on' : 'Music video off'); });
$('opt-videobg').addEventListener('change', () => setTimeout(showEye, 0));
showEye();
$('ol-btn').addEventListener('click', () => (overlay === 'ol' ? closeOverlay() : openOtherLyrics()));
$('eq-btn').addEventListener('click', () => $('settings-btn').click());
$('more-btn').addEventListener('click', () => {
  if (overlay === 'more') return closeOverlay();
  openOverlay('more');
  $('more-shuffle').textContent = origin === 'inside' && inside.shuffle ? 'On' : '';
});
document.querySelectorAll('[data-more]').forEach((b) => b.addEventListener('click', () => {
  const v = b.dataset.more;
  if (v === 'shuffle') { control('shuffle'); setTimeout(() => { $('more-shuffle').textContent = origin === 'inside' && inside.shuffle ? 'On' : ''; }, 60); return; }
  closeOverlay();
  if (v === 'addpl') {
    $('addpl-btn').click();
    const r = $('more-btn').getBoundingClientRect(), m = $('pl-menu');
    m.style.left = `${Math.max(12, r.left - 10)}px`; m.style.bottom = `${innerHeight - r.top + 12}px`;
  } else if (v === 'queue') setQueue(!queueOpen);
  else if (v === 'lstyle') openOverlay('lstyle');
  else if (v === 'settings') openOverlay('settings');
}));
// full screen / back: the last round button shows which way it goes
function showFull() {
  const full = innerWidth >= screen.width - 2 && innerHeight >= screen.height - 2;
  $('c-full-icon').setAttribute('href', full ? '#i-collapse' : '#i-expand');
  $('c-full').title = full ? 'Leave full screen (F11)' : 'Full screen (F11)';
}
addEventListener('resize', showFull);
showFull();

// Up next / Recent (Clear layout): what plays next, or what you played
var histMode = 'auto';   // var: the list is drawn before this line runs
function hasNext() {
  let q = []; try { q = queueItems; } catch {}      // drawn before the queue exists
  return q.length > 1;
}
function histModeNow() {
  if (!body.classList.contains('theme-clear') || !hasNext()) return 'recent';
  return histMode === 'recent' ? 'recent' : 'next';
}
function histRows() {
  if (histModeNow() !== 'next') return history;
  const i = queueItems.findIndex((q) => q.current);
  const seen = new Set(shownTrack ? [`${shownTrack.title}\u0000${shownTrack.artist}`.toLowerCase()] : []);
  const rows = [];
  for (const q of queueItems.slice(i + 1)) {
    const r = { title: tidyTitle(q.title, q.artist), artist: tidyArtist(q.artist), art: q.art, qi: q.index };
    const k = `${r.title}\u0000${r.artist}`.toLowerCase();
    if (!r.title || seen.has(k)) continue;
    seen.add(k); rows.push(r);
    if (rows.length >= HISTORY_MAX) break;
  }
  return rows;
}
document.querySelectorAll('#h-tabs button').forEach((b) => b.addEventListener('click', () => {
  if (b.classList.contains('on')) return;
  histMode = b.dataset.h;
  $('history-list').scrollTop = 0;
  renderHistory();
}));

// sleep timer: pause after a while, or when this song ends
const sleep = { at: 0, song: '', t: 0 };
function setSleep(min, quiet) {
  clearInterval(sleep.t);
  sleep.at = min > 0 ? Date.now() + min * 60000 : 0;
  const s = current();
  sleep.song = min === -1 && s.track ? lyrKey(s.track) : '';
  if (sleep.at || sleep.song) sleep.t = setInterval(sleepTick, 500);
  showSleep();
  if (!quiet) toast(min === 0 ? 'Sleep timer off' : min === -1 ? 'Pausing when this song ends' : `Pausing in ${min >= 60 ? `${min / 60} hour` : `${min} minutes`}`);
}
function sleepTick() {
  const s = current();
  const ends = sleep.song && (!s.track || lyrKey(s.track) !== sleep.song || (s.dur && s.dur - currentPosition() < 0.8));
  if ((sleep.at && Date.now() >= sleep.at) || ends) {
    if (s.playing) control('toggle');
    setSleep(0, true);
    toast('Sleep timer: paused. Good night');
    return;
  }
  showSleep();
}
function showSleep() {
  const on = !!(sleep.at || sleep.song);
  $('moon-btn').classList.toggle('on', on);
  const left = sleep.at ? Math.max(0, Math.ceil((sleep.at - Date.now()) / 60000)) : 0;
  const txt = sleep.at ? `Pausing in ${left} min` : sleep.song ? 'Pausing when this song ends' : 'Off';
  $('moon-btn').title = on ? `Sleep timer · ${txt}` : 'Sleep timer';
  $('sleep-left').textContent = on ? txt : 'Pulse pauses the music for you.';
  document.querySelectorAll('#sleep-opts button').forEach((b) => b.classList.toggle('on', !on && b.dataset.sleep === '0'));
}
document.querySelectorAll('#sleep-opts button').forEach((b) => b.addEventListener('click', () => { setSleep(Number(b.dataset.sleep)); closeOverlay(); }));
$('moon-btn').addEventListener('click', () => (overlay === 'sleep' ? closeOverlay() : openOverlay('sleep')));
showSleep();

// 1.0.9: the Clear layout is new; switch to it once
if (!localStorage.getItem('pulse.clear.intro')) {
  localStorage.setItem('pulse.clear.intro', '1');
  if (!activeLayout.startsWith('u:')) { selectLayout('clear'); setTimeout(() => toast('New layout: Clear  ·  Settings → Layout to switch back'), 2500); }
}

// 1.0.14: the full-screen lyrics, shown once; a layout you saved keeps its own style
if (!localStorage.getItem('pulse.scenes.intro')) {
  localStorage.setItem('pulse.scenes.intro', '1');
  if (!activeLayout.startsWith('u:')) setLyricStyle('mix');
  setTimeout(() => toast(lyricLayout() === 'scene' ? 'New: full-screen lyrics  ·  Settings → Lyric style to change' : 'New: full-screen lyrics  ·  try them in Settings → Lyric style', 6000), 2500);
}

// ---------------------------------------------------------------- tidy
// The list's middle lines up with the middle of the cover row.
function alignRow() {
  const r = $('cards').getBoundingClientRect();
  if (r.height) document.documentElement.style.setProperty('--rowy', `${Math.round(r.top + r.height / 2)}px`);
  flow.edgeAt = 0; flowKick();   // the covers re-check the list and the window edges
}
// measured again once panels and covers have finished sliding into place
var alignT;   // var: setLook runs before this line
function alignSoon() {
  (alignT || []).forEach(clearTimeout);
  requestAnimationFrame(alignRow);
  alignT = [150, 450, 900].map((ms) => setTimeout(alignRow, ms));
}
addEventListener('resize', alignSoon);
document.fonts.ready.then(alignRow);
setTimeout(alignRow, 600);

// Idle: after 3 s without the mouse or keys, the controls, the list and the
// round buttons fade away; any movement brings them back.
let idleT = 0;
function uiBusy() {
  return !body.classList.contains('playing') || body.classList.contains('page-open') ||
    document.querySelector('.menu:not(.hidden), #queue:not(.hidden), #search-panel:not(.hidden), #bar:hover, #history:hover, #fab:hover, #np-card:hover, #titlebar:hover') ||
    (document.activeElement && /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName));
}
function wake() {
  body.classList.remove('idle');
  clearTimeout(idleT);
  idleT = setTimeout(function check() {
    if (uiBusy()) idleT = setTimeout(check, 1000);
    else body.classList.add('idle');
  }, 3000);
}
['pointermove', 'pointerdown', 'keydown', 'wheel'].forEach((ev) => addEventListener(ev, wake, { passive: true, capture: true }));
wake();
// The title bar's contents show when the mouse goes up to the top.
addEventListener('pointermove', (e) => {
  if (e.clientY < 64) body.classList.add('top-near');
  else if (e.clientY > 120) body.classList.remove('top-near');
}, { passive: true });
