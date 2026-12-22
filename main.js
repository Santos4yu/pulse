const { app, BrowserWindow, WebContentsView, ipcMain, nativeImage, shell, desktopCapturer, screen, Tray, Menu, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { makeIconPng } = require('./icon');

// A copy run from source ("npm start") keeps its own settings, sign-ins and
// port, so it never clashes with the installed Pulse.
const DEV = !app.isPackaged;
// The installed Pulse is started by its launcher (launcher/main.js), which picks
// the newest working copy of this code and tells it where its files are.
const CORE = global.pulseCore || null;
const VERSION = CORE ? CORE.version : app.getVersion();
const PORT = DEV ? 8775 : (CORE && CORE.port) || 8765;
// test snapshots: keep drawing even when other windows cover this one
if (DEV && process.env.PULSE_SNAPSHOT) {
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
}
if (DEV) {
  app.setName('Pulse Dev');
  app.setPath('userData', path.join(app.getPath('appData'), 'Pulse Dev'));
}

let win = null;     // the window (just a frame)
let ui = null;      // Pulse's screen, a transparent layer on top
let helper = null;

// ------------------------------------------------------------ python helper
function helperCommand() {
  if (app.isPackaged) {
    const dir = CORE ? CORE.helperDir : path.join(process.resourcesPath, 'pulse-helper');
    return { exe: path.join(dir, 'pulse-helper.exe'), args: [] };
  }
  // Dev: Python env lives in a short path (%LOCALAPPDATA%\Pulse\venv) to dodge Windows' 260-char limit.
  const candidates = [
    path.join(process.env.LOCALAPPDATA || '', 'Pulse', 'venv', 'Scripts', 'python.exe'),
    path.join(__dirname, '.venv', 'Scripts', 'python.exe'),
  ];
  const exe = candidates.find((p) => fs.existsSync(p)) || 'python';
  return { exe, args: ['-u', path.join(__dirname, 'helper', 'server.py')] };
}

function startHelper() {
  const { exe, args } = helperCommand();
  helper = spawn(exe, args, {
    windowsHide: true,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PULSE_PORT: String(PORT), PULSE_WORDS: path.join(app.getPath('userData'), 'words') },
  });
  helper.stdout.on('data', (d) => process.stdout.write(d));
  helper.stderr.on('data', (d) => process.stdout.write(d));
  helper.on('error', (e) => console.log('[pulse] helper failed to start:', e.message));
  helper.on('exit', (code) => {
    console.log(`[pulse] helper exited (${code})`);
    helper = null;
    if (!app.isQuitting) setTimeout(startHelper, 2000); // restart if it crashes
  });
}

// --------------------------------------------- built-in music services
// YouTube Music and SoundCloud run inside Pulse as real web pages (your own
// account, signed in once). Pulse reads what they play and presses their own
// buttons. A service page can be shown three ways:
//   hidden      – keeps playing, not visible
//   background  – only its music video, full-window, BEHIND Pulse's screen
//   page        – the normal site in a framed box, ON TOP (sign in, library…)
const SERVICES = {
  ytmusic: {
    name: 'YouTube Music',
    home: 'https://music.youtube.com/',
    search: (q) => `https://music.youtube.com/search?q=${encodeURIComponent(q)}`,
    controls: {
      toggle: '#play-pause-button', next: '.next-button', prev: '.previous-button',
      like: 'ytmusic-player-bar ytmusic-like-button-renderer button[title="Like"], ytmusic-player-bar ytmusic-like-button-renderer #button-shape-like button',
      repeat: 'ytmusic-player-bar .repeat', shuffle: 'ytmusic-player-bar .shuffle',
    },
  },
  soundcloud: {
    name: 'SoundCloud',
    home: 'https://soundcloud.com/discover',
    search: (q) => `https://soundcloud.com/search/sounds?q=${encodeURIComponent(q)}`,
    controls: {
      toggle: '.playControls__play', next: '.playControls__next', prev: '.playControls__prev',
      like: '.playbackSoundBadge__like', repeat: '.repeatControl', shuffle: '.shuffleControl',
    },
  },
};

const views = {};          // service id -> WebContentsView
const volumes = {};        // service id -> wanted volume 0..1
let pageService = null;    // shown as a page (on top)
let pageRect = null;
let bgService = null;      // shown as background video (behind)
let pollTimer = null;
let queueTick = 0;
let lastQualityLabel = '';

function browserUA() {
  return app.userAgentFallback.replace(/\s(Electron|pulse|pulse dev)\/\S+/gi, '');
}

const HOOK_MEDIA = `(() => {
  if (window.__pulseHooked) return;
  window.__pulseHooked = true;
  const play = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    window.__pulseMedia = this;
    if (window.__pulseVol != null) vol.set.call(this, window.__pulseVol);   // right volume before the first sound
    return play.apply(this, arguments);
  };
  // Volume lock: the site resets the player to full volume on every new song,
  // ad or song/video switch. While Pulse owns the volume, those resets are
  // ignored, so there's never a loud blip.
  const vol = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
  Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
    configurable: true, enumerable: true,
    get() { return vol.get.call(this); },
    set(v) { vol.set.call(this, window.__pulseVol != null ? window.__pulseVol : v); },
  });
})()`;

// "Background" mode: hide the site, stretch its video over the whole view.
const BG_CSS = `
html.pulse-bg, html.pulse-bg body { background: #000 !important; overflow: hidden !important; }
html.pulse-bg body * { visibility: hidden !important; transform: none !important; translate: none !important; scale: none !important; rotate: none !important;
  contain: none !important; filter: none !important; backdrop-filter: none !important; perspective: none !important; will-change: auto !important;
  content-visibility: visible !important; transition: none !important; }
html.pulse-bg video { visibility: visible !important; position: fixed !important; left: 0 !important; top: 0 !important;
  width: 100vw !important; height: 100vh !important; object-fit: cover !important; z-index: 2147483647 !important; }`;

const READ_STATE = `(() => {
  const ms = navigator.mediaSession, m = ms && ms.metadata;
  let el = window.__pulseMedia;
  if (!el || !(el.currentSrc || el.src)) el = document.querySelector('video, audio');
  const art = m && m.artwork && m.artwork.length ? m.artwork[m.artwork.length - 1].src : null;
  const isVideo = !!(el && el.tagName === 'VIDEO' && el.videoWidth > 0 && el.videoHeight > 0);
  return {
    title: m ? m.title : '', artist: m ? m.artist : '', album: m ? m.album : '', art,
    pos: el ? el.currentTime : 0,
    at: performance.timeOrigin + performance.now(),
    dur: el && isFinite(el.duration) ? el.duration : 0,
    playing: el ? (!el.paused && !el.ended) : !!(ms && ms.playbackState === 'playing'),
    volume: el ? el.volume : 1,
    hasVideo: isVideo,
    videoId: (() => {
      if (!/music\.youtube\.com$/.test(location.hostname)) return '';
      try { const p = document.querySelector('#movie_player'); const d = p && p.getVideoData && p.getVideoData(); if (d && d.video_id) return d.video_id; } catch {}
      return new URLSearchParams(location.search).get('v') || '';
    })(),
    // the video's colours right now (whole picture + each edge), a few times a second
    palette: (() => {
      if (!isVideo) return null;
      const now = Date.now();
      if (window.__pulsePalAt && now - window.__pulsePalAt < 280) return window.__pulsePal || null;
      window.__pulsePalAt = now;
      try {
        const c = window.__pulseCv || (window.__pulseCv = document.createElement('canvas'));
        c.width = 32; c.height = 18;
        const x = c.getContext('2d', { willReadFrequently: true });
        x.drawImage(el, 0, 0, 32, 18);
        const d = x.getImageData(0, 0, 32, 18).data;
        const buckets = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
        let lum = 0;
        const sides = Array.from({ length: 4 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i], g = d[i + 1], b = d[i + 2];
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          lum += (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
          const s = mx ? (mx - mn) / mx : 0, v = mx / 255;
          const px = (i / 4) % 32, py = Math.floor(i / 128);
          const sw = 0.04 + s * v * v;
          for (const [k, on] of [[0, py < 5], [1, px >= 25], [2, py >= 13], [3, px < 7]]) {
            if (!on) continue;
            const q = sides[k]; q.w += sw; q.r += r * sw; q.g += g * sw; q.b += b * sw;
          }
          if (s < 0.22 || v < 0.22) continue;
          let h = 0; const dd = mx - mn;
          h = mx === r ? ((g - b) / dd) % 6 : mx === g ? (b - r) / dd + 2 : (r - g) / dd + 4;
          h = (h * 60 + 360) % 360;
          const k = buckets[Math.floor(h / 30) % 12], w = s * v;
          k.w += w; k.r += r * w; k.g += g * w; k.b += b * w;
        }
        const top = buckets.filter((k) => k.w > 0).sort((a, b) => b.w - a.w);
        const col = (k) => k && [k.r / k.w, k.g / k.w, k.b / k.w].map(Math.round);
        window.__pulsePal = { a: col(top[0]) || null, b: col(top[1]) || null, lum: lum / (d.length / 4), sides: sides.map(col), at: now };
      } catch { window.__pulsePal = null; }
      return window.__pulsePal;
    })(),
    ad: !!document.querySelector('.ad-showing, .ad-interrupting'),
    ...(() => {
      // like / repeat / shuffle, YouTube Music first, then SoundCloud
      const yl = document.querySelector('ytmusic-player-bar ytmusic-like-button-renderer');
      const yr = document.querySelector('ytmusic-player-bar .repeat');
      if (yl || yr) {
        const rt = (yr && (yr.getAttribute('title') || yr.getAttribute('aria-label')) || '').toLowerCase();
        const ys = document.querySelector('ytmusic-player-bar');
        return { liked: !!yl && yl.getAttribute('like-status') === 'LIKE',
                 repeat: rt.includes('one') ? 'one' : rt.includes('all') ? 'all' : 'off',
                 shuffle: !!(ys && ys.hasAttribute('shuffle-on')) };
      }
      const sl = document.querySelector('.playbackSoundBadge__like');
      const sr = document.querySelector('.repeatControl');
      const ss = document.querySelector('.shuffleControl');
      return { liked: !!sl && sl.classList.contains('sc-button-selected'),
               repeat: sr ? (sr.classList.contains('m-one') ? 'one' : sr.classList.contains('m-all') ? 'all' : 'off') : 'off',
               shuffle: !!ss && ss.classList.contains('m-shuffling') };
    })(),
  };
})()`;

// Ask YouTube Music's player for its best picture (it picks by the size of its
// own small hidden box otherwise, which is why the video looked like 360p).
const BEST_QUALITY = `(() => {
  const p = document.querySelector('#movie_player');
  if (!p || !p.getAvailableQualityLevels) return null;
  const levels = p.getAvailableQualityLevels().filter((q) => q !== 'auto');
  if (!levels.length) return null;
  const best = levels[0];
  if (p.getPlaybackQuality() !== best) {
    try { p.setPlaybackQualityRange(best, best); } catch {}
    try { p.setPlaybackQuality(best); } catch {}
  }
  return p.getPlaybackQualityLabel ? p.getPlaybackQualityLabel() : best;
})()`;
let bestQuality = true;
ipcMain.on('svc:bestQuality', (_e, on) => { bestQuality = !!on; });

// What plays next (YouTube Music's queue), one entry per song.
const QUEUE_LIB = `// YouTube Music's queue, one entry per song. A song with a music video is a
// wrapper holding two items (the song and its video, one of them hidden):
// take the one playing, else the song. Automix (what plays after the queue)
// follows the queue.
function PULSE_ENTRIES() {
  const q = document.querySelector('ytmusic-player-queue#queue') || document.querySelector('#queue') || document.querySelector('ytmusic-player-queue');
  if (!q) return [];
  const data = (el) => el.data || (el.__data && el.__data.data) || null;
  const selected = (el) => el.hasAttribute('selected') || !!(data(el) && data(el).selected);
  const entries = [];
  const roots = [q.querySelector('#contents'), q.querySelector('#automix-contents')].filter(Boolean);
  for (const root of roots) {
    for (const c of root.children) {
      const tag = c.tagName.toLowerCase();
      if (tag === 'ytmusic-player-queue-item') entries.push({ el: c, alts: [c] });
      else if (tag === 'ytmusic-playlist-panel-video-wrapper-renderer') {
        const alts = [...c.querySelectorAll('ytmusic-player-queue-item')];
        if (!alts.length) continue;
        const prim = c.querySelector('#primary-renderer ytmusic-player-queue-item') || alts[0];
        entries.push({ el: alts.find(selected) || prim, alts });
      }
    }
  }
  if (!entries.length) {   // the page is built differently: every item, repeats next to each other dropped
    let last = '';
    for (const el of q.querySelectorAll('ytmusic-player-queue-item')) {
      const k = ((el.querySelector('.song-title') || {}).textContent || '') + '|' + ((el.querySelector('.byline') || {}).textContent || '');
      if (k !== last) entries.push({ el, alts: [el] });
      last = k;
    }
  }
  return entries;
}
function PULSE_QUEUE() {
  const data = (el) => el.data || (el.__data && el.__data.data) || null;
  const runs = (r) => (r && r.runs ? r.runs.map((x) => x.text).join('') : '');
  const p = document.querySelector('#movie_player');
  let playing = '';
  try { playing = (p && p.getVideoData && p.getVideoData().video_id) || ''; } catch {}
  const entries = PULSE_ENTRIES();
  const vid = (el) => (data(el) && data(el).videoId) || '';
  let cur = playing ? entries.findIndex((e) => e.alts.some((a) => vid(a) === playing)) : -1;
  if (cur < 0) cur = entries.findIndex((e) => e.alts.some((a) => a.hasAttribute('selected') || (data(a) && data(a).selected)));
  return entries.slice(Math.max(0, cur), Math.max(0, cur) + 40).map((e, k) => {
    const el = e.el, d = data(el) || {};
    const thumbs = (d.thumbnail && d.thumbnail.thumbnails) || [];
    const img = (el.querySelector('img') || {}).src || '';
    const id = vid(el);
    return {
      index: Math.max(0, cur) + k,
      current: k === 0 && cur >= 0,
      videoId: id,
      title: ((el.querySelector('.song-title') || {}).textContent || '').trim() || runs(d.title),
      artist: ((el.querySelector('.byline') || {}).textContent || '').trim() || runs(d.shortBylineText || d.longBylineText),
      art: (thumbs.length ? thumbs[thumbs.length - 1].url : '') || (/^https?:/.test(img) ? img : '') || (id ? 'https://i.ytimg.com/vi/' + id + '/hqdefault.jpg' : null),
      dur: ((el.querySelector('.duration') || {}).textContent || '').trim() || runs(d.lengthText),
    };
  });
}
`;
const READ_QUEUE = `(() => { ${QUEUE_LIB}; return PULSE_QUEUE(); })()`;

function fullBounds() {
  const b = win.getContentBounds();
  return { x: 0, y: 0, width: b.width, height: b.height };
}

// Google refuses sign-in from "embedded" browsers. On Google's sign-in pages
// only, Pulse's page presents itself as a regular Firefox, so you can sign in
// with your own account (and Premium). Everywhere else it stays as it is.
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0';
const isGoogleLogin = (url) => /^https:\/\/accounts\.google\.com\//i.test(url || '');
const preparedSessions = new WeakSet();
function prepareGoogleSignIn(wc) {
  const ses = wc.session;
  if (!preparedSessions.has(ses)) {
    preparedSessions.add(ses);
    ses.webRequest.onBeforeSendHeaders({ urls: ['https://accounts.google.com/*'] }, (d, cb) => {
      const h = { ...d.requestHeaders, 'User-Agent': FIREFOX_UA };
      for (const k of Object.keys(h)) if (/^sec-ch-ua/i.test(k)) delete h[k];   // Chrome-only browser details
      cb({ requestHeaders: h });
    });
  }
  const fit = (url) => {
    const want = isGoogleLogin(url) ? FIREFOX_UA : browserUA();
    if (wc.getUserAgent() !== want) wc.setUserAgent(want);
  };
  wc.on('did-start-navigation', (e, url, _inPlace, isMain) => {
    const main = e && typeof e.isMainFrame === 'boolean' ? e.isMainFrame : isMain;
    if (main) fit((e && e.url) || url);
  });
  wc.on('did-create-window', (child) => {
    child.webContents.setUserAgent(FIREFOX_UA);
    prepareGoogleSignIn(child.webContents);
  });
  fit(wc.getURL());
}

// ------------------------------------------------ Google sign-in via Edge
// Google won't take a sign-in typed into an app's built-in browser. So Pulse
// opens a small window of your real Edge (or Chrome), in a separate profile
// that only Pulse uses. You sign in there; when the window reaches YouTube
// Music, Pulse copies that YouTube sign-in into its own player and closes it.
let signInRun = null;
function findBrowser() {
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  return [
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ].find((p) => fs.existsSync(p));
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function cdp(wsUrl) {
  // tiny DevTools client: one request at a time
  return new Promise((resolve, reject) => {
    const sock = new WebSocket(wsUrl);
    let n = 0; const pending = new Map();
    sock.onopen = () => resolve({
      send: (method, params = {}) => new Promise((res, rej) => {
        const id = ++n; pending.set(id, { res, rej });
        sock.send(JSON.stringify({ id, method, params }));
      }),
      close: () => { try { sock.close(); } catch {} },
    });
    sock.onerror = (e) => reject(new Error('DevTools connection failed'));
    sock.onmessage = (m) => {
      const msg = JSON.parse(typeof m.data === 'string' ? m.data : m.data.toString());
      const p = msg.id && pending.get(msg.id);
      if (p) { pending.delete(msg.id); msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result); }
    };
  });
}

// Title of the browser's window (no remote control attached, so Google sees a normal Edge).
function windowTitle(pid) {
  return new Promise((resolve) => {
    require('child_process').execFile('tasklist', ['/v', '/fo', 'csv', '/nh', '/fi', `PID eq ${pid}`],
      { windowsHide: true }, (err, out) => {
        if (err || !out) return resolve(null);
        const cols = out.trim().split(/\r?\n/)[0].match(/"([^"]*)"/g);
        resolve(cols ? cols[cols.length - 1].slice(1, -1) : null);
      });
  });
}
const running = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function waitForExit(pid, ms) {
  const end = Date.now() + ms;
  while (running(pid) && Date.now() < end) await wait(250);
  return !running(pid);
}

// Open the profile again, invisibly, with DevTools on, just to read the cookies.
async function readProfileCookies(exe, dir) {
  const portFile = path.join(dir, 'DevToolsActivePort');
  fs.rmSync(portFile, { force: true });
  const hidden = spawn(exe, [
    `--user-data-dir=${dir}`, '--headless=new', '--remote-debugging-port=0',
    '--no-first-run', '--no-default-browser-check', 'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  try {
    let port = 0, browserPath = '';
    for (let i = 0; i < 100 && !port; i++) {
      await wait(200);
      try {
        const [p, wsPath] = fs.readFileSync(portFile, 'utf8').split(/\r?\n/);
        if (Number(p)) { port = Number(p); browserPath = wsPath; }
      } catch { /* not yet */ }
    }
    if (!port) throw new Error('could not read the sign-in');
    const browser = await cdp(`ws://127.0.0.1:${port}${browserPath}`);
    const { cookies } = await browser.send('Storage.getCookies');
    try { await browser.send('Browser.close'); } catch {}
    browser.close();
    return cookies || [];
  } finally {
    await waitForExit(hidden.pid, 5000);
    if (running(hidden.pid)) { try { hidden.kill(); } catch {} }
  }
}

async function signInWithBrowser(service = 'ytmusic') {
  if (signInRun) return { ok: false, error: 'A sign-in window is already open.' };
  const exe = findBrowser();
  if (!exe) return { ok: false, error: 'Microsoft Edge or Google Chrome is needed to sign in to Google.' };
  const dir = path.join(app.getPath('userData'), 'google-signin');
  fs.mkdirSync(dir, { recursive: true });
  const start = 'https://accounts.google.com/ServiceLogin?service=youtube&continue=' + encodeURIComponent('https://music.youtube.com/');
  // A plain, normal browser window: nothing attached while you sign in.
  const proc = spawn(exe, [
    `--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check',
    '--window-size=520,760', `--app=${start}`,
  ], { stdio: 'ignore' });
  signInRun = proc;
  const opened = Date.now();
  try {
    // 1) wait (up to 15 min) for the window to show YouTube Music = signed in
    const deadline = Date.now() + 15 * 60 * 1000;
    let reached = false;
    await wait(1500);
    while (Date.now() < deadline && running(proc.pid)) {
      const title = (await windowTitle(proc.pid)) || '';
      if (process.env.PULSE_DEBUG) console.log('[debug] sign-in window title:', title);
      if (/youtube music/i.test(title) && !/sign in|couldn.t/i.test(title)) { reached = true; break; }
      await wait(1500);
    }
    if (!running(proc.pid) && Date.now() - opened < 4000) {
      return { ok: false, error: 'Another Pulse sign-in window is still open. Close it and try again.' };
    }
    // 2) close it gently so it saves the sign-in, then read it
    if (running(proc.pid)) {
      if (reached) await wait(3000);                 // let YouTube finish setting up
      require('child_process').execFile('taskkill', ['/pid', String(proc.pid)], { windowsHide: true }, () => {});
      if (!(await waitForExit(proc.pid, 10000))) { try { proc.kill(); } catch {} await waitForExit(proc.pid, 3000); }
    }
    await wait(500);
    const cookies = await readProfileCookies(exe, dir);
    const signedIn = cookies.some((c) => /(^|\.)youtube\.com$/.test(c.domain.replace(/^\./, '')) && /^(SAPISID|__Secure-3PSID|LOGIN_INFO)$/.test(c.name));
    if (!signedIn) {
      return reached
        ? { ok: false, error: 'YouTube Music opened, but no sign-in was found. Try again.' }
        : { ok: false, cancelled: true, error: 'Sign-in was closed before it finished.' };
    }

    // 3) copy the YouTube / Google cookies into Pulse's player
    const ses = require('electron').session.fromPartition(`persist:${service}`);
    let copied = 0;
    for (const c of cookies) {
      const host = c.domain.replace(/^\./, '');
      if (!/(^|\.)(youtube\.com|google\.com)$/i.test(host)) continue;
      const details = {
        url: `${c.secure ? 'https' : 'http'}://${host}${c.path || '/'}`,
        name: c.name, value: c.value, path: c.path || '/',
        secure: !!c.secure, httpOnly: !!c.httpOnly,
        sameSite: { Strict: 'strict', Lax: 'lax', None: 'no_restriction' }[c.sameSite] || 'unspecified',
      };
      if (c.domain.startsWith('.') && !c.name.startsWith('__Host-')) details.domain = c.domain;
      if (!c.session && c.expires > 0) details.expirationDate = c.expires;
      try { await ses.cookies.set(details); copied++; } catch { /* skip odd ones */ }
    }
    await ses.cookies.flushStore();

    // 4) reload YouTube Music inside Pulse, now signed in
    const view = views[service] || getView(service);
    view.webContents.loadURL(SERVICES[service].home);
    return { ok: true, copied };
  } catch (e) {
    return { ok: false, error: `Sign-in failed: ${e.message}` };
  } finally {
    signInRun = null;
    if (running(proc.pid)) { try { proc.kill(); } catch {} }
  }
}
async function googleSignInFromApp() {
  const say = (text, ms) => ui && ui.webContents.send('toast', text, ms);
  if (signInRun) { say('The sign-in window is already open (check your taskbar).', 5000); return { ok: false }; }
  say('A sign-in window opened. Sign in to your Google account there; Pulse finishes the rest by itself.', 12000);
  const res = await signInWithBrowser('ytmusic');
  if (res.ok) say('Signed in to YouTube Music. With Premium, the ads are gone.', 7000);
  else if (!res.cancelled) say(res.error, 8000);
  else say('Sign-in cancelled.', 4000);
  if (ui) ui.webContents.send('signin:done', res);
  return res;
}
ipcMain.handle('google:signin', () => googleSignInFromApp());

function getView(id) {
  if (views[id]) return views[id];
  const svc = SERVICES[id];
  const view = new WebContentsView({
    webPreferences: {
      partition: `persist:${id}`,           // keeps you signed in
      preload: path.join(__dirname, 'svc-preload.js'),
      backgroundThrottling: false,          // keep playing while hidden
      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  view.setBackgroundColor('#000000');
  view.setVisible(false);
  win.contentView.addChildView(view, 0);    // below Pulse's screen
  const wc = view.webContents;
  wc.setUserAgent(browserUA());
  prepareGoogleSignIn(wc);
  if (id === 'ytmusic') {
    // YouTube Music's own "Sign in" button: use the Edge sign-in window instead
    wc.on('will-navigate', (e) => {
      if (!isGoogleLogin(e.url)) return;
      e.preventDefault();
      googleSignInFromApp();
    });
  }
  wc.on('dom-ready', () => {
    wc.executeJavaScript(HOOK_MEDIA).catch(() => {});
    if (volumes[id] != null) setServiceVolume(id, volumes[id]);   // keep your volume across page loads
    if (id === 'ytmusic') wc.executeJavaScript(YTM_LIB).catch(() => {});
    wc.insertCSS(BG_CSS).catch(() => {});
    applyLayout();
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (id === 'ytmusic' && isGoogleLogin(url)) { googleSignInFromApp(); return { action: 'deny' }; }
    // Sign-in pop-ups stay inside Pulse; other links go to your normal browser.
    if (/accounts\.google\.com|soundcloud\.com\/(signin|connect)|secure\.soundcloud/i.test(url)) {
      return { action: 'allow', overrideBrowserWindowOptions: { width: 520, height: 720, autoHideMenuBar: true,
        webPreferences: { partition: `persist:${id}`, preload: path.join(__dirname, 'svc-preload.js') } } };
    }
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.loadURL(svc.home);
  views[id] = view;
  startPolling();
  return view;
}

// Put every service view where it belongs (hidden / behind / on top).
// The screen is never zoomed: bigger windows keep everything the same size
// (1.0.5 zoomed up; this puts anyone who had that back to normal).
function fitZoom() {
  if (!ui || ui.webContents.isDestroyed()) return;
  if (ui.webContents.getZoomFactor() !== 1) ui.webContents.setZoomFactor(1);
}
function applyLayout() {
  if (!win || win.isDestroyed()) return;
  const full = fullBounds();
  ui.setBounds(full);
  fitZoom(full);
  for (const [id, view] of Object.entries(views)) {
    const wc = view.webContents;
    if (id === pageService && pageRect) {
      win.contentView.addChildView(view);          // move to the top
      view.setBounds(pageRect);
      view.setVisible(true);
      wc.executeJavaScript(`document.documentElement.classList.remove('pulse-bg')`).catch(() => {});
    } else if (id === bgService) {
      win.contentView.addChildView(view, 0);       // move to the very back
      view.setBounds(full);
      view.setVisible(true);
      wc.executeJavaScript(`document.documentElement.classList.add('pulse-bg')`).catch(() => {});
    } else {
      view.setVisible(false);
      wc.executeJavaScript(`document.documentElement.classList.remove('pulse-bg')`).catch(() => {});
    }
  }
}

// ---- music videos for every song ----
// 1) a song on YouTube Music that has a video version: flip YouTube Music's
//    own Song/Video switch to Video (same spot in the song).
// 2) a song playing in another app (Spotify …): play its music video muted
//    behind Pulse and keep it in step with that app ("companion").
let preferVideo = true;
let autoVideoKey = null, autoVideoTries = 0, pollTick = 0;
let companion = null;      // { key, videoId } while a video plays along
ipcMain.on('svc:preferVideo', (_e, on) => { preferVideo = !!on; if (!preferVideo) stopCompanion(); });
const AUTO_VIDEO = `(() => {
  const t = document.querySelector('ytmusic-av-toggle');
  if (!t) return 'none';
  if (t.getAttribute('is-video-playback-mode-selected') === 'true') return 'video';
  // switching swaps the stream (a short gap): only right as a song starts, never mid-song
  const m = document.querySelector('#movie_player video') || document.querySelector('video');
  if (m && m.currentTime > 4) return 'late';
  if (document.querySelector('#movie_player.ad-showing')) return 'wait';
  if (t.hasAttribute('toggle-disabled')) return 'none';
  const b = t.querySelector('.video-button');
  if (!b) return 'none';
  b.click();
  return 'switched';
})()`;
async function stopCompanion() {
  if (!companion) return;
  companion = null;
  if (ui) ui.webContents.send('svc:companion', null);
  if (views.ytmusic) await views.ytmusic.webContents.executeJavaScript(
    `(() => { document.querySelectorAll('video, audio').forEach((m) => m.pause()); window.__pulseYT && window.__pulseYT.setMuted(false); return true; })()`, true).catch(() => {});
}
ipcMain.handle('companion:start', async (_e, song) => {
  const key = `${song.title}\u0000${song.artist}`;
  if (companion && companion.key === key) return !!companion.videoId;
  // never take over YouTube Music while it's playing your own music
  if (views.ytmusic && !companion) {
    const busy = await views.ytmusic.webContents.executeJavaScript(
      `(() => { const m = document.querySelector('video'); return !!(m && !m.paused && !m.muted); })()`, true).catch(() => false);
    if (busy) return false;
  }
  companion = { key };
  const v = await ytm(`window.__pulseYT.findVideo(${JSON.stringify(song.title || '')}, ${JSON.stringify(song.artist || '')})`).catch(() => null);
  if (!companion || companion.key !== key) return false;
  if (!v) { ui.webContents.send('svc:companion', null); return false; }
  const wc = views.ytmusic.webContents;
  await wc.executeJavaScript(`window.__pulseYT.setMuted(true)`, true).catch(() => {});
  await wc.executeJavaScript(`window.__pulseYT.play(${JSON.stringify(v.play)})`, true).catch(() => {});
  companion = { key, videoId: v.videoId };
  if (process.env.PULSE_DEBUG) console.log('[debug] companion', v.title);
  return true;
});
ipcMain.handle('companion:follow', (_e, pos, playing) => (companion && companion.videoId && views.ytmusic
  ? views.ytmusic.webContents.executeJavaScript(`window.__pulseYT.follow(${Number(pos) || 0}, ${playing ? 'true' : 'false'})`, true).catch(() => null)
  : null));
ipcMain.handle('companion:envelope', (_e, since) => (companion && companion.videoId && views.ytmusic
  ? views.ytmusic.webContents.executeJavaScript(`window.__pulseYT.envelope(${Number(since) || 0})`, true).catch(() => [])
  : []));
ipcMain.handle('companion:nudge', (_e, d) => (companion && companion.videoId && views.ytmusic
  ? views.ytmusic.webContents.executeJavaScript(`window.__pulseYT.nudge(${Number(d) || 0})`, true).catch(() => false)
  : false));
ipcMain.handle('companion:stop', () => stopCompanion().then(() => true));

// What the players are doing. Read every 0.3 s, and right away when a player
// says something changed (a seek, pause, a new song loading).
async function readStates() {
    const states = [];
    for (const [id, view] of Object.entries(views)) {
      try {
        const s = await view.webContents.executeJavaScript(READ_STATE, true);
        if (id === 'ytmusic' && companion && companion.videoId) {   // only playing along: not "your" music
          ui.webContents.send('svc:companion', s ? { hasVideo: !!s.hasVideo && !s.ad, ad: !!s.ad, palette: s.palette || null } : null);
          continue;
        }
        // keep the volume you picked (sites reset it on each new song)
        if (volumes[id] != null && s && Math.abs((s.volume ?? 1) - volumes[id]) > 0.01) setServiceVolume(id, volumes[id]);
        if (s && s.title) states.push({ service: id, name: SERVICES[id].name, ...s });
      } catch { /* page still loading */ }
    }
    const pick = states.find((s) => s.playing) || states[0] || null;
    if (ui && !ui.webContents.isDestroyed()) ui.webContents.send('svc:state', pick);
    if (pick && pick.service === 'ytmusic' && pick.videoId && pick.videoId !== readStates.vid) {
      readStates.vid = pick.videoId;
      readQueue();                        // a new song: what plays next changed too
    }
    return pick;
}
function readQueue() {
  if (!views.ytmusic) return;
  views.ytmusic.webContents.executeJavaScript(READ_QUEUE, true)
    .then((q) => ui.webContents.send('svc:queue', { service: 'ytmusic', items: q || [] })).catch(() => {});
}
function pokeStates() {
  if (!win || win.isDestroyed() || !pollTimer) return;
  clearTimeout(pokeStates.t);
  if (startPolling.busy) { pokeStates.t = setTimeout(pokeStates, 40); return; }
  startPolling.busy = true;
  readStates().catch(() => {}).finally(() => { startPolling.busy = false; });
}
ipcMain.on('svc:poke', (e) => {
  if (Object.values(views).some((v) => v.webContents === e.sender)) pokeStates();
});
function startPolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    if (!win || win.isDestroyed() || startPolling.busy) return;
    startPolling.busy = true;
    let pick = null;
    try { pick = await readStates(); } finally { startPolling.busy = false; }
    pollTick++;
    if (preferVideo && views.ytmusic && pick && pick.service === 'ytmusic' && pick.playing && !pick.hasVideo && !pick.ad) {
      const k = `${pick.title}|${pick.artist}`;
      if (k !== autoVideoKey) { autoVideoKey = k; autoVideoTries = 0; }
      if (autoVideoTries < 6 && pollTick % 3 === 0) {
        autoVideoTries++;
        views.ytmusic.webContents.executeJavaScript(AUTO_VIDEO, true)
          .then((r) => { if (r === 'wait') autoVideoTries--; if (r === 'switched' || r === 'video' || r === 'late') autoVideoTries = 99; }).catch(() => {});
      }
    }
    if (bestQuality && companion && companion.videoId && views.ytmusic && pollTick % 7 === 3) views.ytmusic.webContents.executeJavaScript(BEST_QUALITY, true).catch(() => {});
    // the queue changes rarely; read it every 2 seconds
    if (bestQuality && views.ytmusic && pick && pick.service === 'ytmusic' && pick.hasVideo && queueTick % 7 === 3) {
      views.ytmusic.webContents.executeJavaScript(BEST_QUALITY, true)
        .then((q) => { if (q && q !== lastQualityLabel) { lastQualityLabel = q; ui.webContents.send('svc:quality', q); } }).catch(() => {});
    }
    if (pick && pick.service === 'ytmusic' && (++queueTick % 7 === 0)) readQueue();
  }, 300);
}

function setServiceVolume(id, level) {
  const view = views[id];
  if (!view) return Promise.resolve(false);
  return view.webContents.executeJavaScript(`(() => {
    const el = window.__pulseMedia || document.querySelector('video, audio');
    window.__pulseVol = ${Math.max(0, Math.min(1, Number(level) || 0))};
    document.querySelectorAll('video, audio').forEach((m) => { m.volume = window.__pulseVol; });
    return !!el;
  })()`, true).catch(() => false);
}

ipcMain.handle('svc:open', (_e, id) => { if (SERVICES[id]) getView(id); return true; });

ipcMain.handle('svc:show', (_e, id, rect) => {
  pageService = SERVICES[id] ? id : null;
  if (pageService) getView(pageService);
  const z = ui && !ui.webContents.isDestroyed() ? ui.webContents.getZoomFactor() : 1;   // the screen is zoomed to fit the window
  pageRect = rect ? { x: Math.round(rect.x * z), y: Math.round(rect.y * z), width: Math.round(rect.width * z), height: Math.round(rect.height * z) } : null;
  applyLayout();
  return true;
});
ipcMain.handle('svc:hide', () => { pageService = null; applyLayout(); return true; });

ipcMain.handle('svc:background', (_e, id) => {
  const next = SERVICES[id] && views[id] ? id : null;
  if (next !== bgService) { bgService = next; applyLayout(); }
  return true;
});

// Find the search result that really is the song that was picked (same title,
// same artist) instead of blindly taking the first thing on the page.
const PICK_RESULT = (service, title, artist, preferVideo) => `new Promise((resolve) => {
  const norm = (s) => (s || '').toLowerCase()
    .replace(/\\(.*?\\)|\\[.*?\\]/g, ' ')
    .replace(/\\b(feat|ft|with)\\b.*$/, ' ')
    .replace(/[^\\p{L}\\p{N}]+/gu, ' ').trim();
  const want = norm(${JSON.stringify(title)});
  const wantArtists = norm(${JSON.stringify(artist)}).split(/\\s*(?:,|&|\\band\\b|\\bx\\b)\\s*/).filter(Boolean);
  const words = (s) => new Set(s.split(' ').filter(Boolean));
  function score(name, text) {
    const n = norm(name), t = norm(text);
    if (!n) return -1;
    let s = 0;
    if (n === want) s += 6;
    else if (n.startsWith(want) || want.startsWith(n)) s += 4;
    else if (n.includes(want) || want.includes(n)) s += 3;
    else { const a = words(want), b = words(n); let k = 0; a.forEach((w) => b.has(w) && k++); s += 3 * k / Math.max(1, a.size); }
    if (wantArtists.length) {
      const hit = wantArtists.filter((a) => t.includes(a)).length;
      s += hit ? 3 + hit * 0.5 : -2;
    }
    return s;
  }
  function candidates() {
    const out = [];
    if (${JSON.stringify(service)} === 'ytmusic') {
      document.querySelectorAll('ytmusic-card-shelf-renderer, ytmusic-responsive-list-item-renderer').forEach((item) => {
        const link = item.querySelector('a[href*="watch?v="]');
        if (!link) return;
        const name = item.tagName === 'YTMUSIC-CARD-SHELF-RENDERER'
          ? ((item.querySelector('.main-card-title, .title') || link).textContent)
          : ((item.querySelector('.title-column .title, .title') || link).textContent);
        const shelf = item.closest('ytmusic-shelf-renderer');
        const shelfTitle = shelf ? ((shelf.querySelector('h2, .title') || {}).textContent || '') : '';
        const head = item.innerText.split('\\n').slice(0, 3).join(' ');
        const video = /\\bvideos?\\b/i.test(head) || /\\bvideos\\b/i.test(shelfTitle) || /\\bviews\\b/i.test(item.innerText);
        out.push({ el: link, name, text: item.innerText, video });
      });
    } else {
      document.querySelectorAll('.searchList__item, .search .sound').forEach((item) => {
        const btn = item.querySelector('.sc-button-play');
        const name = (item.querySelector('.soundTitle__title') || {}).textContent;
        if (btn && name) out.push({ el: btn, name, text: item.innerText });
      });
    }
    return out;
  }
  const t0 = Date.now();
  let lastCount = -1, stableSince = Date.now();
  const iv = setInterval(() => {
    const list = candidates();
    if (list.length !== lastCount) { lastCount = list.length; stableSince = Date.now(); }
    const settled = list.length && Date.now() - stableSince > 700;
    if (!settled && Date.now() - t0 < 15000) return;
    clearInterval(iv);
    if (!list.length) return resolve({ ok: false });
    list.forEach((c, i) => {
      c.score = score(c.name, c.text) - i * 0.05;
      // with the video background on, the official music video beats the audio-only version
      if (${preferVideo ? 'true' : 'false'} && c.video && c.score >= 5) c.score += 4 + (/official/i.test(c.name) ? 0.5 : 0) - (/lyric|audio|visuali[sz]er/i.test(c.name) ? 2 : 0);
    });
    list.sort((a, b) => b.score - a.score);
    const best = list[0];
    if (best.score < 3) return resolve({ ok: false, nomatch: true, best: best.name });
    best.el.scrollIntoView({ block: 'center' });
    best.el.click();
    resolve({ ok: true, name: best.name, video: !!best.video, score: Math.round(best.score * 10) / 10 });
  }, 250);
})`;

ipcMain.handle('svc:play', async (_e, id, song) => {
  if (id === 'ytmusic') await stopCompanion();
  const svc = SERVICES[id];
  if (!svc) return { ok: false, error: 'Unknown service' };
  const title = (song && song.title) || '';
  const preferVideo = !!(song && song.preferVideo);
  const artist = (song && song.artist) || '';
  const view = getView(id);
  const wc = view.webContents;
  for (const [otherId, other] of Object.entries(views)) {
    if (otherId !== id) other.webContents.executeJavaScript(
      `(() => { const el = window.__pulseMedia || document.querySelector('video, audio'); if (el && !el.paused) el.pause(); })()`).catch(() => {});
  }
  await new Promise((resolve) => {
    wc.once('did-stop-loading', resolve);
    wc.loadURL(svc.search([artist, title].filter(Boolean).join(' '))).catch(resolve);
  });
  const res = await wc.executeJavaScript(PICK_RESULT(id, title, artist, preferVideo), true).catch((e) => ({ ok: false, error: e.message }));
  if (process.env.PULSE_DEBUG) console.log('[debug] pick', id, JSON.stringify({ title, artist }), JSON.stringify(res));
  if (res && res.ok) return { ok: true, name: res.name };
  if (res && res.nomatch) return { ok: false, error: `"${title}" isn't on ${svc.name}. Closest was "${res.best}". Try the other source.` };
  return { ok: false, error: `Couldn't start a song on ${svc.name}. Open its page to check (it may want you to sign in or accept cookies).` };
});

// ---- YouTube Music's own API (exact results, instant start) ----
const YTM_LIB = fs.readFileSync(path.join(__dirname, 'ytm-page.js'), 'utf8');
async function ytm(call) {
  const wc = getView('ytmusic').webContents;
  for (let i = 0; i < 60; i++) {     // up to ~15 s while the page first loads
    const ready = await wc.executeJavaScript(`!!(window.ytcfg && window.ytcfg.get && window.ytcfg.get('INNERTUBE_CONTEXT'))`, true).catch(() => false);
    if (ready) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await wc.executeJavaScript(YTM_LIB, true).catch(() => {});
  return wc.executeJavaScript(call, true);
}
ipcMain.handle('yt:search', (_e, q) => ytm(`window.__pulseYT.search(${JSON.stringify(String(q || ''))})`)
  .catch((e) => ({ error: e.message })));
ipcMain.handle('yt:browse', (_e, id) => ytm(`window.__pulseYT.browse(${JSON.stringify(String(id || ''))})`)
  .catch((e) => ({ error: e.message })));
// your YouTube Music library: like, playlists, add to playlist
const YT_LIBRARY = { signedIn: 0, like: 2, playlists: 0, addToPlaylist: 2, findSong: 2 };
ipcMain.handle('yt:library', (_e, fn, args) => {
  if (!Object.prototype.hasOwnProperty.call(YT_LIBRARY, fn)) return { error: 'unknown' };
  const a = (Array.isArray(args) ? args : []).slice(0, YT_LIBRARY[fn]).map((x) => JSON.stringify(x ?? null)).join(', ');
  return ytm(`window.__pulseYT.${fn}(${a})`).catch((e) => ({ error: e.message }));
});
ipcMain.handle('yt:play', async (_e, endpoint) => {
  await stopCompanion();
  for (const [otherId, other] of Object.entries(views)) {
    if (otherId !== 'ytmusic') other.webContents.executeJavaScript(
      `(() => { const el = window.__pulseMedia || document.querySelector('video, audio'); if (el && !el.paused) el.pause(); })()`).catch(() => {});
  }
  return ytm(`window.__pulseYT.play(${JSON.stringify(endpoint || null)})`).catch(() => false);
});

ipcMain.handle('svc:control', async (_e, id, cmd) => {
  const svc = SERVICES[id];
  const view = views[id];
  if (!svc || !view || !svc.controls[cmd]) return false;
  return view.webContents.executeJavaScript(`(() => {
    const b = document.querySelector(${JSON.stringify(svc.controls[cmd])});
    if (b) { b.click(); return true; }
    const el = window.__pulseMedia || document.querySelector('video, audio');
    if (el && ${JSON.stringify(cmd)} === 'toggle') { el.paused ? el.play() : el.pause(); return true; }
    return false;
  })()`, true).catch(() => false);
});

ipcMain.handle('svc:queuePlay', async (_e, id, index) => {
  const view = views[id];
  if (!view || id !== 'ytmusic') return false;
  return view.webContents.executeJavaScript(`(() => {
    ${QUEUE_LIB};
    const e = PULSE_ENTRIES()[${Number(index) || 0}];
    const it = e && e.el;
    if (!it) return false;
    const target = it.querySelector('ytmusic-play-button-renderer, .song-info, .song-title') || it;
    target.click();
    return true;
  })()`, true).catch(() => false);
});

ipcMain.handle('svc:seek', async (_e, id, seconds) => {
  const view = views[id];
  if (!view) return false;
  return view.webContents.executeJavaScript(`(() => {
    const t = ${Math.max(0, Number(seconds) || 0)};
    const p = document.querySelector('#movie_player');
    if (p && typeof p.seekTo === 'function' && location.hostname === 'music.youtube.com') { p.seekTo(t, true); return true; }
    const el = window.__pulseMedia || document.querySelector('video, audio');
    if (!el) return false; el.currentTime = t; return true;
  })()`, true).then((ok) => { setTimeout(pokeStates, 60); return ok; }).catch(() => false);
});

ipcMain.handle('svc:volume', async (_e, id, level) => {
  if (!SERVICES[id]) return false;
  volumes[id] = Math.max(0, Math.min(1, Number(level) || 0));
  return setServiceVolume(id, volumes[id]);
});

// ------------------------------------------------------------ screen glow
// A see-through, click-through strip of light around each chosen screen.
let edgeCfg = { on: false, pos: 'all', displays: null };
const edges = new Map();   // display id -> window

function syncEdges() {
  const wanted = edgeCfg.on
    ? screen.getAllDisplays().filter((d) => !edgeCfg.displays || edgeCfg.displays.includes(d.id))
    : [];
  const ids = new Set(wanted.map((d) => d.id));
  for (const [id, w] of edges) {
    if (!ids.has(id) || w.isDestroyed()) { if (!w.isDestroyed()) w.destroy(); edges.delete(id); }
  }
  for (const d of wanted) {
    let w = edges.get(d.id);
    if (!w) {
      w = new BrowserWindow({
        ...d.bounds,
        transparent: true, frame: false, resizable: false, movable: false, minimizable: false,
        maximizable: false, fullscreenable: false, focusable: false, skipTaskbar: true, hasShadow: false,
        show: false, backgroundColor: '#00000000', title: 'Pulse glow',
        webPreferences: { preload: path.join(__dirname, 'edge-preload.js'), backgroundThrottling: false },
      });
      w.setIgnoreMouseEvents(true);
      w.setAlwaysOnTop(true, 'screen-saver');
      w.loadFile(path.join(__dirname, 'renderer', 'edge.html'));
      w.once('ready-to-show', () => { w.showInactive(); w.webContents.send('edge:config', edgeCfg); });
      edges.set(d.id, w);
    }
    w.setBounds(d.bounds);
    w.webContents.send('edge:config', edgeCfg);
  }
}
ipcMain.on('edge:config', (_e, c) => {
  edgeCfg = { on: !!c.on, pos: ['all', 'bottom', 'top', 'corners'].includes(c.pos) ? c.pos : 'all',
              displays: Array.isArray(c.displays) ? c.displays.map(Number) : null };
  syncEdges();
  if (tray) tray.setContextMenu(trayMenu());
});
ipcMain.on('edge:frame', (_e, f) => {
  for (const w of edges.values()) if (!w.isDestroyed()) w.webContents.send('edge:frame', f);
});
ipcMain.handle('edge:displays', () => {
  const main = screen.getPrimaryDisplay().id;
  return screen.getAllDisplays().map((d) => ({
    id: d.id, primary: d.id === main,
    width: Math.round(d.size.width * d.scaleFactor), height: Math.round(d.size.height * d.scaleFactor),
  }));
});

// ----------------------------------------------------- icon + tray
// The cover is fetched here so the screen can draw it into the icon.
ipcMain.handle('art:data', async (_e, url) => {
  if (typeof url !== 'string') return null;
  if (/^data:image\//.test(url)) return url;
  if (!/^https:\/\//i.test(url)) return null;
  try {
    const r = await net.fetch(url);
    if (!r.ok) return null;
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > 6e6) return null;
    const type = (r.headers.get('content-type') || 'image/jpeg').split(';')[0];
    if (!type.startsWith('image/')) return null;
    return `data:${type};base64,${buf.toString('base64')}`;
  } catch { return null; }
});

let tray = null;
let trayPlaying = false;
function trayMenu() {
  const send = (a) => () => ui && ui.webContents.send('tray', a);
  return Menu.buildFromTemplate([
    { label: 'Show Pulse', click: () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } } },
    { type: 'separator' },
    { label: trayPlaying ? 'Pause' : 'Play', click: send('toggle') },
    { label: 'Next', click: send('next') },
    { label: 'Previous', click: send('prev') },
    { type: 'separator' },
    { label: 'Screen glow', type: 'checkbox', checked: edgeCfg.on, click: send('edge') },
    { type: 'separator' },
    ...(update.state === 'ready' ? [{ label: `Restart to update to ${update.version}`, click: installUpdate }, { type: 'separator' }] : []),
    { label: 'Quit Pulse', click: () => app.quit() },
  ]);
}
function createTray() {
  tray = new Tray(nativeImage.createFromBuffer(makeIconPng(32)).resize({ width: 16, height: 16 }));
  tray.setToolTip('Pulse');
  tray.setContextMenu(trayMenu());
  tray.on('click', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
}
let lastTip = '';
ipcMain.on('icon', (_e, dataUrl, tip, playing) => {
  if (!win || win.isDestroyed() || typeof dataUrl !== 'string') return;
  const img = nativeImage.createFromDataURL(dataUrl);
  if (img.isEmpty()) return;
  win.setIcon(img);
  if (tray) {
    tray.setImage(img.resize({ width: 16, height: 16, quality: 'best' }));
    const t = String(tip || 'Pulse').slice(0, 120);
    if (t !== lastTip) { lastTip = t; tray.setToolTip(t); }
    if (!!playing !== trayPlaying) { trayPlaying = !!playing; tray.setContextMenu(trayMenu()); }
  }
});

// -------------------------------------------------------------- app window
function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: 'Pulse',
    icon: nativeImage.createFromBuffer(makeIconPng(64)),
    frame: false,
    backgroundColor: '#05050a',
    show: false,
  });

  // Pulse's screen: a see-through layer above the (optional) music video.
  ui = new WebContentsView({
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      additionalArguments: [`--pulse-port=${PORT}`],
    },
  });
  ui.setBackgroundColor('#00000000');
  win.contentView.addChildView(ui);
  ui.setBounds(fullBounds());
  ui.webContents.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  ui.webContents.once('did-finish-load', () => { fitZoom(fullBounds()); win.show(); if (CORE) CORE.ready(); });
  ui.webContents.on('did-finish-load', () => fitZoom(fullBounds()));
  win.on('resize', applyLayout);
  win.on('closed', () => { for (const w of edges.values()) if (!w.isDestroyed()) w.destroy(); edges.clear(); app.quit(); });
  win.on('maximize', () => ui.webContents.send('maximized', true));
  win.on('unmaximize', () => ui.webContents.send('maximized', false));
  win.on('enter-full-screen', applyLayout);
  win.on('leave-full-screen', applyLayout);

  ui.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  ui.webContents.on('will-navigate', (e) => e.preventDefault());
  ui.webContents.on('console-message', (e) => {
    if (e.level === 'error' || e.level === 'warning' || e.level >= 2) console.log(`[app] ${e.message}`);
  });

  // Debug helpers (used for testing):
  //   PULSE_SNAPSHOT=path.png  save a picture of the whole window after PULSE_SNAPSHOT_DELAY ms
  //   PULSE_TEST_JS="..."      run a snippet in the screen at launch
  //   PULSE_DEBUG=1            log what the built-in services report
  if (process.env.PULSE_SNAPSHOT) {
    setTimeout(async () => {
      try {
        const { width, height } = win.getContentBounds();
        const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width, height } });
        // match by id only: matching by name can pick up another Pulse window (the installed copy)
        const mine = sources.find((s) => s.id === win.getMediaSourceId());
        const img = mine ? mine.thumbnail : await ui.webContents.capturePage();
        fs.writeFileSync(process.env.PULSE_SNAPSHOT, img.toPNG());
        const glow = [...edges.values()][0];
        const gs = glow && sources.find((s) => s.id === glow.getMediaSourceId());
        if (gs) fs.writeFileSync(process.env.PULSE_SNAPSHOT.replace(/\.png$/, '-glow.png'), gs.thumbnail.toPNG());
        // the screen layer on its own, straight from the renderer (never stale)
        fs.writeFileSync(process.env.PULSE_SNAPSHOT.replace(/\.png$/, '-ui.png'), (await ui.webContents.capturePage()).toPNG());
        console.log(`[pulse] snapshot saved (${mine ? 'whole window' : 'screen layer only'})`);
      } catch (e) { console.log('[pulse] snapshot failed', e.message); }
    }, Number(process.env.PULSE_SNAPSHOT_DELAY) || 7000);
  }
  if (process.env.PULSE_TEST_JS) {
    ui.webContents.once('did-finish-load', () => setTimeout(() =>
      ui.webContents.executeJavaScript(process.env.PULSE_TEST_JS).catch((e) => console.log('[test]', e.message)), 2500));
  }
  if (process.env.PULSE_SVC_URL) {   // open a page in YouTube Music's view (testing)
    setTimeout(() => { getView('ytmusic').webContents.loadURL(process.env.PULSE_SVC_URL); }, 4000);
  }
  if (process.env.PULSE_SVC_JS) {   // run a snippet inside YouTube Music after a while
    setTimeout(() => {
      const v = views.ytmusic;
      if (v) v.webContents.executeJavaScript(process.env.PULSE_SVC_JS, true)
        .then((r) => console.log('[debug] svc', JSON.stringify(r))).catch((e) => console.log('[debug] svc err', e.message));
    }, Number(process.env.PULSE_SVC_DELAY) || 30000);
  }
  if (process.env.PULSE_DEBUG) {
    setInterval(() => {
      for (const [id, view] of Object.entries(views)) {
        view.webContents.executeJavaScript(`JSON.stringify(${READ_STATE})`, true)
          .then((s) => console.log(`[debug] ${id}: ${s}`)).catch(() => {});
      }
    }, 5000);
  }
}

ipcMain.on('window', (_e, action) => {
  if (!win) return;
  if (action === 'minimize') win.minimize();
  if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
  if (action === 'close') win.close();
  if (action === 'fullscreen') win.setFullScreen(!win.isFullScreen());
});

ipcMain.handle('login:get', () => app.getLoginItemSettings().openAtLogin);
ipcMain.handle('login:set', (_e, on) => {
  app.setLoginItemSettings({ openAtLogin: !!on });
  return app.getLoginItemSettings().openAtLogin;
});
ipcMain.handle('app:info', () => ({ packaged: app.isPackaged, version: VERSION }));

// ------------------------------------------------------------------ updates
// New versions are published on GitHub Releases. Pulse checks at launch and
// every few hours. Most releases only change Pulse's own files: the launcher
// downloads just those (a few MB) the next time Pulse starts, on its own update
// screen. A release that needs a new Electron or launcher comes as the full
// installer instead, downloaded quietly and installed when you close Pulse.
// The copy run from source never updates itself.
const update = { state: DEV ? 'dev' : 'idle', version: null, percent: 0, size: 0, delta: false };
let updater = null;
let toldVersion = null;
function sendUpdate() { if (ui) ui.webContents.send('update', update); if (tray) tray.setContextMenu(trayMenu()); }
function mb(b) { return b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`; }

// the full installer (electron-updater)
function fullUpdater() {
  if (updater) return updater;
  try { updater = require('electron-updater').autoUpdater; } catch (e) { console.log('[pulse] updater missing', e.message); return null; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('checking-for-update', () => { update.state = 'checking'; sendUpdate(); });
  updater.on('update-not-available', () => { update.state = 'latest'; sendUpdate(); });
  updater.on('update-available', (i) => { Object.assign(update, { state: 'downloading', version: i.version, percent: 0, delta: false }); sendUpdate(); });
  updater.on('download-progress', (p) => { update.percent = Math.round(p.percent || 0); sendUpdate(); });
  updater.on('update-downloaded', (i) => {
    Object.assign(update, { state: 'ready', version: i.version, delta: false }); sendUpdate();
    if (ui) ui.webContents.send('toast', `Pulse ${i.version} is ready. It installs when you close Pulse, or restart now from Settings.`, 9000);
  });
  updater.on('error', (e) => { console.log('[pulse] update error', e && e.message); update.state = 'error'; sendUpdate(); });
  return updater;
}

async function checkUpdates() {
  if (DEV) return;
  if (!CORE) { const u = fullUpdater(); if (u) u.checkForUpdates().catch(() => {}); return; }
  if (update.state === 'checking' || update.state === 'downloading' || (update.state === 'ready' && !update.delta)) return;
  const was = { ...update };
  update.state = 'checking'; sendUpdate();
  let r;
  try { r = await CORE.check(); } catch (e) { console.log('[pulse] update check failed', e && e.message); r = { state: 'error' }; }
  if (r.state === 'ready') {
    Object.assign(update, { state: 'ready', version: r.version, size: r.size || 0, delta: true, percent: 0 });
    sendUpdate();
    if (toldVersion !== r.version && ui) {
      toldVersion = r.version;
      ui.webContents.send('toast', `Pulse ${r.version} is ready${update.size ? ` (${mb(update.size)})` : ''}. It installs next time Pulse starts, or restart now from Settings.`, 9000);
    }
  } else if (r.state === 'full') {
    const u = fullUpdater();
    if (u) u.checkForUpdates().catch(() => {}); else { update.state = 'error'; sendUpdate(); }
  } else if (r.state === 'latest') {
    update.state = 'latest'; sendUpdate();
  } else {
    // offline: keep an update we already found
    Object.assign(update, was.state === 'ready' ? was : { state: 'error' });
    sendUpdate();
  }
}
function installUpdate() {
  if (update.state !== 'ready') return;
  app.isQuitting = true;
  if (update.delta && CORE) setImmediate(() => CORE.restart(update.version));
  else if (updater) setImmediate(() => updater.quitAndInstall(false, true));
}
function setupUpdates() {
  if (DEV) return;
  setTimeout(checkUpdates, 8000);
  setInterval(checkUpdates, 4 * 3600 * 1000);
}
ipcMain.handle('update:get', () => update);
ipcMain.handle('update:check', () => { checkUpdates(); return update; });
ipcMain.handle('update:install', () => { installUpdate(); return true; });

// ---------------------------------------------------------------------- app
// (under the launcher, it already holds the one-Pulse-at-a-time lock)
if (!CORE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    app.setAppUserModelId(DEV ? 'Pulse Dev' : 'Pulse');
    startHelper();
    createWindow();
    createTray();
    setupUpdates();
    screen.on('display-added', syncEdges);
    screen.on('display-removed', syncEdges);
    screen.on('display-metrics-changed', syncEdges);
  });
  app.on('before-quit', () => { app.isQuitting = true; });
  app.on('will-quit', () => { if (helper) helper.kill(); if (tray) tray.destroy(); });
  app.on('window-all-closed', () => app.quit());
}
