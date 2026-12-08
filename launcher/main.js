// Pulse launcher: the small program Pulse.exe starts first.
//
// It keeps Pulse current by downloading only the files that changed in a new
// release (usually a megabyte or two, not the whole installer), shows its own
// update screen while it works, then starts the newest copy of Pulse that runs.
//
//   resources/core/                     the copy that came with the installer, never changed
//     core.asar                         Pulse itself (screen, windows, music services)
//     pulse-helper/                     the media helper
//     core.json                         its version, Electron version and file list with hashes
//   %LOCALAPPDATA%\Pulse\versions\
//     <version>\                        copies built from updates (same layout)
//     state.json                        which copy works, which one is being tried, which failed
//
// A copy that fails to start twice is set aside and the previous one is used.
// Only the installer replaces this launcher and Electron itself: a release that
// needs a newer one says so, and Pulse fetches the full installer instead.
'use strict';
const { app, BrowserWindow, ipcMain, net, dialog } = require('electron');
const path = require('path');
const fs = require('original-fs');    // plain files: an .asar here is a file to copy, not a folder
const fsp = fs.promises;
const zlib = require('zlib');
const crypto = require('crypto');

const PROTOCOL = 1;                    // what this launcher offers the core; a release needing more ships as a full install
const MANIFEST_URL = 'https://github.com/Santos4yu/pulse/releases/latest/download/pulse-manifest.json';
const RUNTIME = process.versions.electron;
const VER = /^\d+\.\d+\.\d+$/;

// Test runs keep everything (settings, copies, helper port) inside one folder
// and may point at a local test server.
const HOME = process.env.PULSE_HOME ? path.resolve(process.env.PULSE_HOME) : '';
if (HOME) app.setPath('userData', path.join(HOME, 'userData'));
const MANIFEST = (HOME && process.env.PULSE_MANIFEST) || MANIFEST_URL;
const ROOT = HOME ? path.join(HOME, 'versions')
  : path.join(process.env.LOCALAPPDATA || path.dirname(app.getPath('userData')), 'Pulse', 'versions');
const BASE = path.join(process.resourcesPath, 'core');
const STATE = path.join(ROOT, 'state.json');
const PENDING = path.join(ROOT, 'pending.json');
const LOG = path.join(ROOT, 'launcher.log');

// ------------------------------------------------------------------ helpers
function log(...a) {
  const line = a.join(' ');
  console.log('[launcher]', line);
  try { fs.mkdirSync(ROOT, { recursive: true }); fs.appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`); } catch {}
}
function trimLog() {
  try {
    if (fs.statSync(LOG).size < 256 * 1024) return;
    const buf = fs.readFileSync(LOG);
    fs.writeFileSync(LOG, buf.subarray(buf.length - 64 * 1024));
  } catch {}
}
function readJson(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function writeJson(p, v) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p + '.tmp', JSON.stringify(v, null, 1));
  fs.renameSync(p + '.tmp', p);
}
const aborts = new Set();             // downloads to stop if Pulse is closed mid-update
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function cmp(a, b) {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  return 0;
}
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const local = (dir, rel) => path.join(dir, ...rel.split('/'));

// A file path from a manifest: relative, forward slashes, nothing that climbs out.
function okPath(p) {
  return typeof p === 'string' && p.length > 0 && p.length < 220 && !/[<>:"|?*\\\x00-\x1f]/.test(p) &&
    p.split('/').every((s) => s && s !== '.' && s !== '..' && !/[. ]$/.test(s));
}
function okUrl(u) {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || (!!HOME && x.protocol === 'http:' && (x.hostname === '127.0.0.1' || x.hostname === 'localhost'));
  } catch { return false; }
}
// The release description: { version, runtime, minLauncher, notes, files: [{ path, sha256, size, url, gz }] }
function readManifest(m) {
  if (!m || typeof m !== 'object' || !VER.test(m.version) || typeof m.runtime !== 'string' || !Array.isArray(m.files)) return null;
  const seen = new Set();
  for (const f of m.files) {
    if (!f || !okPath(f.path) || !/^[0-9a-f]{64}$/.test(f.sha256) || !Number.isSafeInteger(f.size) || f.size < 0) return null;
    if (f.url != null && !okUrl(f.url)) return null;
    if (f.gz != null && !(Number.isSafeInteger(f.gz) && f.gz >= 0)) return null;
    const key = f.path.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);
  }
  if (!seen.has('core.asar') || !seen.has('pulse-helper/pulse-helper.exe')) return null;
  return m;
}
const fits = (m) => m.runtime === RUNTIME && (Number(m.minLauncher) || 1) <= PROTOCOL;
const notesOf = (m) => (Array.isArray(m.notes) ? m.notes : []).filter((s) => typeof s === 'string' && s.trim())
  .slice(0, 4).map((s) => s.trim().slice(0, 140));

async function fetchJson(url, ms) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  aborts.add(ctl);
  try {
    const r = await net.fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!r.ok) { log(`release info: HTTP ${r.status}`); return null; }
    return await r.json();
  } catch (e) {
    log(`release info: ${ctl.signal.aborted ? 'timed out' : e.message}`);
    return null;
  } finally { clearTimeout(t); aborts.delete(ctl); }
}

// ------------------------------------------------------------ copies, state
const base = readJson(path.join(BASE, 'core.json'));
let state = Object.assign({ good: null, previous: null, trying: null, bad: [] }, readJson(STATE) || {});
if (!Array.isArray(state.bad)) state.bad = [];
function saveState() { try { writeJson(STATE, state); } catch (e) { log('state not saved:', e.message); } }

// Every copy that can run here, newest first. Copies older than the installer's are ignored.
function copies() {
  const out = [{ version: base.version, dir: BASE, files: base.files || [], base: true }];
  let names = [];
  try { names = fs.readdirSync(ROOT); } catch {}
  for (const n of names) {
    if (!VER.test(n) || cmp(n, base.version) <= 0) continue;
    const dir = path.join(ROOT, n);
    const info = readJson(path.join(dir, 'core.json'));
    if (info && info.version === n && info.runtime === RUNTIME && (Number(info.launcher) || 1) <= PROTOCOL && Array.isArray(info.files)) {
      out.push({ version: n, dir, files: info.files });
    }
  }
  return out.sort((a, b) => cmp(b.version, a.version));
}
function pick() {
  const all = copies();
  return all.find((c) => !state.bad.includes(c.version)) || all.find((c) => c.base);
}
// A copy that was started twice without ever showing its screen is set aside.
function setAsideCrashed() {
  const t = state.trying;
  if (!t || !VER.test(t.version || '') || t.count < 2 || t.version === base.version) return;
  log(`${t.version} did not start (${t.count} tries); going back to the previous copy`);
  if (!state.bad.includes(t.version)) state.bad.push(t.version);
  state.trying = null;
  saveState();
}

// ------------------------------------------------------------ update screen
let splash = null;
let screenState = { phase: 'check' };
let started = false;
let quitting = false;
let actWaiter = null;

function show(s) {
  screenState = Object.assign({}, screenState, s);
  if (splash && !splash.isDestroyed()) splash.webContents.send('boot', screenState);
}
function openSplash() {
  splash = new BrowserWindow({
    width: 440, height: 340, center: true, frame: false, resizable: false, maximizable: false, fullscreenable: false,
    show: false, title: 'Pulse', backgroundColor: '#0b0a12',
    webPreferences: { preload: path.join(__dirname, 'boot-preload.js'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  splash.setMenu(null);
  splash.webContents.on('will-navigate', (e) => e.preventDefault());
  splash.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  splash.webContents.on('did-finish-load', () => show({}));
  splash.once('ready-to-show', () => { if (splash) splash.show(); });
  splash.on('closed', () => { splash = null; if (!started) app.quit(); });
  splash.loadFile(path.join(__dirname, 'boot.html'));
}
function closeSplash() { if (splash && !splash.isDestroyed()) splash.close(); }
function onSecond() { if (splash) { if (splash.isMinimized()) splash.restore(); splash.show(); splash.focus(); } }

ipcMain.on('boot:act', (e, a) => {
  if (!splash || e.sender !== splash.webContents) return;
  if (a === 'min') splash.minimize();
  else if (a === 'quit') { if (!started) app.quit(); }
  else if ((a === 'retry' || a === 'skip') && actWaiter) { const w = actWaiter; actWaiter = null; w(a); }
});
const waitAct = () => new Promise((r) => { actWaiter = r; });

// ------------------------------------------------------------ download
const prog = { total: 0, done: 0, samples: [], timer: null };
function progStart(total) {
  prog.total = total; prog.done = 0; prog.samples = [[Date.now(), 0]];
  clearInterval(prog.timer);
  prog.timer = setInterval(progTick, 200);
  progTick();
}
function progTick() {
  const now = Date.now();
  prog.samples.push([now, prog.done]);
  while (prog.samples.length > 2 && now - prog.samples[0][0] > 3000) prog.samples.shift();
  const [t0, d0] = prog.samples[0];
  const speed = now - t0 > 300 ? (prog.done - d0) / ((now - t0) / 1000) : 0;
  show({ phase: 'download', done: Math.max(0, prog.done), total: prog.total, speed });
}
function progStop() { clearInterval(prog.timer); prog.timer = null; }

async function getBytes(url, onData) {
  const ctl = new AbortController();
  let timer;
  const kick = () => { clearTimeout(timer); timer = setTimeout(() => ctl.abort(), 20000); }; // stalled 20 s: give up on this try
  aborts.add(ctl);
  kick();
  try {
    const res = await net.fetch(url, { signal: ctl.signal, cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const reader = res.body.getReader();
    const parts = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      kick();
      parts.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
      onData(value.byteLength);
    }
    return Buffer.concat(parts);
  } finally { clearTimeout(timer); aborts.delete(ctl); }
}
const gunzip = (buf) => new Promise((res, rej) => zlib.gunzip(buf, (e, out) => (e ? rej(e) : res(out))));

async function fetchFile(f, dst) {
  let last;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (quitting) throw new Error('cancelled');
    let got = 0;
    try {
      const body = await getBytes(f.url, (n) => { got += n; prog.done += n; });
      const data = f.gz != null ? await gunzip(body) : body;
      if (data.length !== f.size || sha256(data) !== f.sha256) throw new Error(`${f.path} arrived damaged`);
      await fsp.writeFile(dst, data);
      return;
    } catch (e) {
      last = e;
      prog.done -= got;
      log(`download ${f.path} (try ${attempt + 1}): ${e.message}`);
      if (!quitting) await sleep(700 * (attempt + 1));
    }
  }
  throw last;
}
async function pool(items, n, fn) {
  let i = 0;
  const worker = async () => { while (i < items.length) { const x = items[i++]; await fn(x); } };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

// Builds versions\<version> from the files already here plus the ones that changed.
async function install(m, cur) {
  const notes = notesOf(m);
  show({ phase: 'prepare', from: cur.version, to: m.version, notes, done: 0, total: 0, speed: 0 });
  const have = new Map();                       // file hash -> a file on disk with that content
  for (const c of [cur, ...copies().filter((c) => c.dir !== cur.dir)]) {
    for (const f of c.files) if (f && f.sha256 && okPath(f.path) && !have.has(f.sha256)) have.set(f.sha256, local(c.dir, f.path));
  }
  const dir = path.join(ROOT, m.version);
  const tmp = dir + '.partial';
  await fsp.rm(tmp, { recursive: true, force: true });
  await fsp.mkdir(tmp, { recursive: true });
  const need = [];
  for (const f of m.files) {
    const dst = local(tmp, f.path);
    await fsp.mkdir(path.dirname(dst), { recursive: true });
    const src = have.get(f.sha256);
    if (src) {
      try {
        const data = await fsp.readFile(src);
        if (data.length === f.size && sha256(data) === f.sha256) { await fsp.writeFile(dst, data); continue; }
        log(`${src} changed on disk; downloading it again`);
      } catch (e) { log(`can't reuse ${src}: ${e.message}`); }
    }
    if (!f.url) throw new Error(`The update has no download for ${f.path}`);
    need.push({ f, dst });
    if (quitting) throw new Error('cancelled');
  }
  const total = need.reduce((n, x) => n + (x.f.gz != null ? x.f.gz : x.f.size), 0);
  log(`updating ${cur.version} -> ${m.version}: ${need.length} of ${m.files.length} files to download, ${total} bytes`);
  progStart(total);
  try { await pool(need, 3, (x) => fetchFile(x.f, x.dst)); } finally { progStop(); }
  show({ phase: 'install', done: total, total, speed: 0 });
  const info = { version: m.version, runtime: m.runtime, launcher: Number(m.minLauncher) || 1, files: m.files.map((f) => ({ path: f.path, sha256: f.sha256, size: f.size })) };
  writeJson(path.join(tmp, 'core.json'), info);
  await fsp.rm(dir, { recursive: true, force: true });
  await fsp.rename(tmp, dir);
  log(`${m.version} is ready`);
  return { version: m.version, dir, files: info.files };
}

function friendly(e) {
  const m = String((e && e.message) || e);
  if (/ERR_INTERNET_DISCONNECTED|ERR_NAME_NOT_RESOLVED|ERR_NETWORK|ERR_CONNECTION|timed out|aborted/i.test(m)) return "Couldn't reach the update server. Check your connection.";
  if (/damaged/.test(m)) return 'A file arrived damaged.';
  if (/EPERM|EACCES|EBUSY|ENOSPC/.test(m)) return /ENOSPC/.test(m) ? 'Not enough disk space for the update.' : "Couldn't write the update to disk.";
  return 'Something went wrong while updating.';
}

async function update(m, cur) {
  for (;;) {
    try { return await install(m, cur); } catch (e) {
      if (quitting) return null;
      log('update failed:', (e && e.stack) || e);
      show({ phase: 'error', message: friendly(e) });
      if ((await waitAct()) === 'skip') return null;
    }
  }
}

// ------------------------------------------------------------ start Pulse
function relaunchArgs() { return process.argv.slice(1).filter((a) => a !== '--pulse-restart').concat('--pulse-restart'); }

function cleanup(cur) {
  const keep = new Set([cur.version, state.previous].filter(Boolean));
  let names = [];
  try { names = fs.readdirSync(ROOT); } catch { return; }
  for (const n of names) {
    const p = path.join(ROOT, n);
    if (p === cur.dir) continue;
    if ((VER.test(n) && !keep.has(n)) || /^\d+\.\d+\.\d+\.partial$/.test(n)) {
      fs.rm(p, { recursive: true, force: true, maxRetries: 2 }, (e) => log(e ? `couldn't remove ${n}: ${e.message}` : `removed old copy ${n}`));
    }
  }
}

function api(cur) {
  let isReady = false;
  return {
    version: cur.version,
    launcher: PROTOCOL,
    dir: cur.dir,
    helperDir: path.join(cur.dir, 'pulse-helper'),
    port: HOME ? Number(process.env.PULSE_PORT) || 0 : 0,
    // Pulse's screen is up: this copy works.
    ready() {
      if (isReady) return;
      isReady = true;
      if (state.good !== cur.version) { state.previous = state.good; state.good = cur.version; }
      state.trying = null;
      state.bad = state.bad.filter((v) => VER.test(v) && cmp(v, cur.version) > 0);
      saveState();
      log(`${cur.version} is running`);
      setTimeout(closeSplash, 250);
      setTimeout(() => cleanup(cur), 30000);
    },
    // Is there a newer release? { state: latest | ready | full | error, version, size, notes }
    async check() {
      const m = readManifest(await fetchJson(MANIFEST, 15000));
      if (!m) return { state: 'error' };
      if (cmp(m.version, cur.version) <= 0 || state.bad.includes(m.version)) return { state: 'latest', version: m.version };
      if (!fits(m)) return { state: 'full', version: m.version };
      const here = new Set();
      for (const c of copies()) for (const f of c.files) here.add(f && f.sha256);
      const size = m.files.filter((f) => !here.has(f.sha256)).reduce((n, f) => n + (f.gz != null ? f.gz : f.size), 0);
      return { state: 'ready', version: m.version, size, notes: notesOf(m) };
    },
    // Close Pulse and open it again through this launcher, which installs the update.
    restart(version) {
      try { writeJson(PENDING, { version: String(version || ''), at: Date.now() }); } catch {}
      app.relaunch({ args: relaunchArgs() });
      app.quit();
    },
  };
}

function start(cur) {
  if (quitting) return;
  started = true;
  state.trying = { version: cur.version, count: state.trying && state.trying.version === cur.version ? state.trying.count + 1 : 1 };
  saveState();
  show({ phase: 'start', to: cur.version });
  log(`starting ${cur.version} from ${cur.dir}`);
  global.pulseCore = api(cur);
  app.removeListener('second-instance', onSecond);
  setTimeout(closeSplash, 30000);              // in case the screen never reports in
  try {
    require(path.join(cur.dir, 'core.asar', 'main.js'));
  } catch (e) {
    log(`${cur.version} failed to start: ${(e && e.stack) || e}`);
    if (!cur.base) {
      if (!state.bad.includes(cur.version)) state.bad.push(cur.version);
      state.trying = null;
      saveState();
      app.relaunch({ args: relaunchArgs() });
      app.exit(0);
      return;
    }
    started = false;
    show({ phase: 'error', fatal: true, message: 'Pulse could not start. Reinstalling it from the Pulse releases page fixes this.' });
  }
}

// ------------------------------------------------------------------ main
async function main() {
  // One Pulse at a time. Right after "Restart to update" the old one may still be closing.
  let lock = app.requestSingleInstanceLock();
  for (let i = 0; !lock && process.argv.includes('--pulse-restart') && i < 40; i++) {
    await sleep(150);
    lock = app.requestSingleInstanceLock();
  }
  if (!lock) { app.quit(); return; }
  app.on('second-instance', onSecond);
  app.on('window-all-closed', () => {});      // Pulse itself decides when to quit
  app.on('before-quit', () => { quitting = true; for (const c of aborts) c.abort(); });
  await app.whenReady();
  app.setAppUserModelId('Pulse');
  trimLog();
  if (!base || !VER.test(base.version || '')) {
    dialog.showErrorBox('Pulse', 'Pulse is missing some of its files. Reinstalling it from the Pulse releases page fixes this.');
    app.quit();
    return;
  }
  setAsideCrashed();
  let cur = pick();
  const pending = readJson(PENDING);
  openSplash();
  show({ phase: pending ? 'prepare' : 'check', from: cur.version, to: pending && VER.test(pending.version || '') ? pending.version : null });
  const m = readManifest(await fetchJson(MANIFEST, pending ? 20000 : 4000));
  try { fs.rmSync(PENDING, { force: true }); } catch {}
  if (quitting) return;
  if (m && cmp(m.version, cur.version) > 0 && !state.bad.includes(m.version)) {
    if (fits(m)) {
      const next = await update(m, cur);
      if (next) cur = next;
    } else {
      log(`${m.version} needs the full installer; Pulse will download it`);
    }
  }
  start(cur);
}

main().catch((e) => {
  log('launcher error:', (e && e.stack) || e);
  try { dialog.showErrorBox('Pulse', `Pulse could not start.\n\n${(e && e.message) || e}`); } catch {}
  app.exit(1);
});
