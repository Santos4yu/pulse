// Search, artist pages and album pages.
// On YouTube Music, results come straight from YouTube Music, so what you pick
// is exactly what plays. Other sources use the free song catalog in the helper.
'use strict';

const searchBox = $('search');
let searchTimer = null;
let lastQuery = '';
let searchSeq = 0;
let navItems = [];        // [{ el, item }] in reading order, for the arrow keys
let sel = -1;
let toastTimer = null;
let pageStack = [];       // artist / album pages you opened, for Back
let pageData = null;

const ytSource = () => source === 'ytmusic';
// YouTube video stills: the wide 720p one (no black bars), falling back to the small one
const ytId = (u) => (u && u.match(/i\.ytimg\.com\/vi\/([\w-]+)\//) || [])[1];
const bgOf = (u) => (ytId(u) ? `url("https://i.ytimg.com/vi/${ytId(u)}/hq720.jpg"), url("https://i.ytimg.com/vi/${ytId(u)}/mqdefault.jpg")` : `url("${u}")`);
const smallOf = (u) => (ytId(u) ? `https://i.ytimg.com/vi/${ytId(u)}/mqdefault.jpg` : u);
const el = (tag, cls, txt) => { const n = document.createElement(tag); if (cls) n.className = cls; if (txt != null) n.textContent = txt; return n; };
const norm = (s) => (s || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const isCurrent = (it) => !!(shownTrack && it && it.title && norm(shownTrack.title) && (norm(it.title) === norm(shownTrack.title) || norm(it.title).startsWith(norm(shownTrack.title) + ' ')));

function toast(text, ms = 3500) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}

// ------------------------------------------------------------ search box
function setBusy(on) { $('search-wrap').classList.toggle('busy', on); }
function setSearchMsg(text, error = false) {
  const m = $('search-msg');
  m.textContent = text;
  m.classList.toggle('error', error);
  m.classList.toggle('hidden', !text);
}
function showCard(on) { $('search-panel').classList.toggle('has-card', on); }

function skeleton() {
  const s = $('search-skel');
  if (!s.children.length) {
    s.append(el('div', 'skel-title'));
    const g = el('div', 'tiles');
    for (let i = 0; i < 12; i++) { const t = el('div', 'tile skel'); t.append(el('div', 'art'), el('div', 't'), el('div', 'a')); g.append(t); }
    s.append(g);
  }
  s.classList.remove('hidden');
}

function runSearch(q) {
  q = q.trim();
  lastQuery = q;
  const seq = ++searchSeq;
  closePageView(true);
  $('search-clear').classList.toggle('hidden', !q);
  if (!q) {
    setBusy(false); $('search-results').innerHTML = ''; navItems = []; setSearchMsg(''); $('search-skel').classList.add('hidden'); showCard(false);
    if (ytSource()) showHome(seq);
    return;
  }
  setBusy(true); setSearchMsg('');
  if (!$('search-results').children.length) { skeleton(); showCard(true); }
  if (ytSource()) {
    window.pulse.yt.search(q).then((r) => {
      if (seq !== searchSeq) return;           // an older search finished late
      if (!r || r.error) { showResults(null, (r && r.error) || 'YouTube Music didn\'t answer. Try again.'); return; }
      showResults(r);
    });
  } else if (!command('search', { q })) {
    showResults(null, 'Pulse helper isn\'t running yet. Try again in a second.');
  }
}

// results from the helper (Spotify / SoundCloud): same shape as YouTube Music's
function onSearchResults(msg) {
  if (msg.q !== lastQuery || ytSource()) return;
  const songs = (msg.results || []).map((r) => ({ kind: 'song', label: 'Song', title: r.title, artist: r.artist, album: r.album ? { name: r.album } : null,
    thumb: r.art, duration: r.duration ? fmt(r.duration) : '', explicit: r.explicit, raw: r }));
  const artists = (msg.artists || []).map((a) => ({ kind: 'artist', label: 'Artist', title: a.name, artist: '', thumb: a.art && a.art.replace('200x200bb', '400x400bb'), itunes: a.id }));
  showResults({ top: songs.slice(0, 6), artists, songs: songs.slice(6), albums: [], videos: [] });
}

function subline(it) {
  if (it.kind === 'artist') return it.extra && /subscribers|audience/i.test(it.extra) ? `Artist · ${it.extra.replace(/ subscribers?| monthly audience/i, '')}` : 'Artist';
  const who = it.artist || (it.album && it.album.name) || '';
  return [it.label || 'Song', who].filter(Boolean).join(' · ');
}

function tileFor(it, { wide = false } = {}) {
  const t = el('div', `tile k-${it.kind}${wide ? ' wide' : ''}`);
  const art = el('div', 'art');
  if (it.thumb) art.style.backgroundImage = bgOf(it.thumb);
  if (it.kind !== 'artist' && it.kind !== 'album' && it.kind !== 'playlist') art.append(el('span', 'go'));
  t.append(art, el('div', 't', it.title), el('div', 'a', subline(it)));
  if (it.kind === 'song' || it.kind === 'video') t.classList.toggle('current', isCurrent(it));
  return t;
}

function rowFor(it, n) {
  const li = el('li');
  if (n != null) li.append(el('div', 'num', String(n)));
  else li.append(it.thumb ? Object.assign(el('img'), { src: smallOf(it.thumb), loading: 'lazy' }) : el('div', 'ph'));
  const meta = el('div', 'meta');
  const a = el('div', 'a');
  if (it.explicit) a.append(el('span', 'e', 'E'));
  a.append(document.createTextNode([it.artist, it.album && it.album.name].filter(Boolean).join(' · ') || it.extra || ''));
  meta.append(el('div', 't', it.title), a);
  const eq = el('div', 'eq'); eq.innerHTML = '<i></i><i></i><i></i>';
  li.append(meta, eq, el('div', 'd', it.duration || ''));
  if (isCurrent(it)) li.classList.add('current');
  return li;
}

function section(box, title, node) {
  if (!node.children.length) return;
  box.append(el('div', 'sec-title', title), node);
}

function showResults(r, error) {
  setBusy(false);
  $('search-skel').classList.add('hidden');
  const box = $('search-results');
  box.innerHTML = '';
  navItems = [];
  if (!r) { setSearchMsg(error, true); showCard(true); return; }
  const add = (node, item) => { navItems.push({ el: node, item }); node.addEventListener('click', () => activate(item)); node.addEventListener('mouseenter', () => { sel = navItems.findIndex((x) => x.el === node); markSel(false); }); return node; };

  const top = el('div', 'tiles');
  (r.top || []).forEach((it) => top.append(add(tileFor(it), it)));
  section(box, 'Top Results', top);

  const artists = el('div', 'strip artists');
  (r.artists || []).forEach((it) => artists.append(add(tileFor(it), it)));
  section(box, 'Artists', artists);

  const songs = el('ul', 'rows two');
  (r.songs || []).slice(0, 10).forEach((it) => songs.append(add(rowFor(it), it)));
  section(box, 'Songs', songs);

  const albums = el('div', 'strip');
  (r.albums || []).forEach((it) => albums.append(add(tileFor(it), it)));
  section(box, 'Albums', albums);

  const videos = el('div', 'strip vids');
  (r.videos || []).forEach((it) => videos.append(add(tileFor(it, { wide: true }), it)));
  section(box, 'Videos', videos);

  box.classList.remove('in'); void box.offsetWidth; box.classList.add('in');
  sel = navItems.length ? 0 : -1;
  markSel(false);
  setSearchMsg(navItems.length ? '' : `Nothing found for "${lastQuery}".`);
  showCard(true);
}

function markSel(scroll = true) {
  navItems.forEach((x, i) => x.el.classList.toggle('sel', i === sel));
  if (scroll && navItems[sel]) navItems[sel].el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

// ----------------------------------------------------------- pick / play
function activate(it) {
  if (!it) return;
  if (it.kind === 'artist') return it.itunes ? openArtist(it.itunes, it.title) : openPage(it);
  if (it.kind === 'album' || it.kind === 'playlist') return it.itunesAlbum ? openAlbum(it.itunesAlbum, it.title) : openPage(it);
  playItem(it);
}

// Show the song in the bar right away; YouTube Music catches up a moment later.
function preview(it) {
  $('bar-title').textContent = tidyTitle(it.title, it.artist);
  $('bar-artist').textContent = [it.artist, it.album && it.album.name].filter(Boolean).join(' · ');
  if (it.thumb) $('bar-art').src = smallOf(it.thumb);
  body.classList.remove('switching'); void body.offsetWidth; body.classList.add('switching');
  setTimeout(() => body.classList.remove('switching'), 700);
}

async function playItem(it) {
  if (ytSource() && it.play) {
    closeOverlay();
    preview(it);
    if (outside.playing) command('toggle');   // don't play over another app
    const ok = await window.pulse.yt.play(it.play);
    if (!ok) toast('YouTube Music isn\'t ready yet. Try again in a second.', 5000);
    return;
  }
  closeOverlay();
  playSong(it.raw || { title: it.title, artist: it.artist || '' });
}

window.__pulseTestSearch = (q) => { openOverlay('search'); searchBox.value = q; runSearch(q); };
window.__pulseTestPick = (i = 0) => activate(navItems[i] && navItems[i].item);

searchBox.addEventListener('input', () => {
  clearTimeout(searchTimer);
  $('search-clear').classList.toggle('hidden', !searchBox.value);
  searchTimer = setTimeout(() => runSearch(searchBox.value), ytSource() ? 220 : 300);
});
searchBox.addEventListener('keydown', (e) => {
  const atEnd = searchBox.selectionStart === searchBox.value.length;
  const move = (d) => { e.preventDefault(); sel = Math.max(0, Math.min(navItems.length - 1, sel + d)); markSel(); };
  if (navItems.length && (e.key === 'ArrowDown' || (e.key === 'ArrowRight' && atEnd))) move(1);
  if (navItems.length && (e.key === 'ArrowUp' || (e.key === 'ArrowLeft' && atEnd && sel > 0))) move(-1);
  if (e.key === 'Enter') {
    clearTimeout(searchTimer);
    if (lastQuery === searchBox.value.trim() && navItems[sel]) activate(navItems[sel].item);
    else runSearch(searchBox.value);
  }
  if (e.key === 'Escape') { if (pageStack.length) closePageView(); else closeOverlay(); }
});
$('search-clear').addEventListener('click', (e) => { e.preventDefault(); searchBox.value = ''; runSearch(''); searchBox.focus(); });
$('search-backdrop').addEventListener('click', closeOverlay);

// ======================================================= artist / album page
function openPage(it) {
  if (!it || !it.browse) return;
  pageStack.push({ yt: it });
  showPageLoading(it);
  const want = it.browse.id;
  window.pulse.yt.browse(want).then((d) => {
    const top = pageStack[pageStack.length - 1];
    if (!top || !top.yt || top.yt.browse.id !== want) return;
    if (!d || d.error) { $('pv-meta').textContent = (d && d.error) || 'Couldn\'t open it.'; return; }
    renderYtPage(it, d);
  });
}

function showPageLoading(it) {
  $('search-body').classList.add('hidden');
  const pv = $('page-view');
  pv.classList.remove('hidden', 'in'); void pv.offsetWidth; pv.classList.add('in');
  pv.classList.add('loading');
  const round = it.kind === 'artist';
  $('pv-art').className = round ? 'round' : '';
  $('pv-art').style.backgroundImage = it.thumb ? `url("${it.thumb}")` : '';
  $('pv-name').textContent = it.title || '';
  $('pv-meta').textContent = round ? 'Artist' : subline(it);
  $('pv-desc').textContent = '';
  $('pv-songs-head').textContent = round ? 'Top Songs' : 'Songs';
  const list = $('pv-songs'); list.innerHTML = '';
  for (let i = 0; i < 6; i++) { const li = el('li', 'skel'); li.append(el('div', 'ph'), el('div', 'meta')); list.append(li); }
  $('pv-more').innerHTML = '';
  $('pv-back').classList.toggle('hidden', pageStack.length < 2);
  showCard(true);
}

function renderYtPage(it, d) {
  pageData = d;
  // a playlist with no play button in its header: play the playlist itself
  if (!d.play && it.browse && /^VL/.test(it.browse.id)) d.play = { watchPlaylistEndpoint: { playlistId: it.browse.id.slice(2) } };
  const pv = $('page-view');
  pv.classList.remove('loading');
  const isArtist = it.kind === 'artist';
  if (d.thumb) $('pv-art').style.backgroundImage = `url("${d.thumb}")`;
  $('pv-name').textContent = d.title || it.title;
  $('pv-meta').textContent = isArtist ? 'Artist' : (d.subtitle || subline(it));
  $('pv-desc').textContent = d.description || '';
  const list = $('pv-songs'); list.innerHTML = '';
  d.tracks.forEach((t, i) => {
    if (!t.thumb && !isArtist) t.thumb = '';
    const li = rowFor(t, isArtist ? null : i + 1);
    li.addEventListener('click', () => playItem(t));
    list.append(li);
  });
  $('pv-songs-head').classList.toggle('hidden', !d.tracks.length);
  const more = $('pv-more'); more.innerHTML = '';
  d.shelves.forEach((s) => {
    const strip = el('div', s.items[0] && s.items[0].kind === 'video' ? 'strip vids' : 'strip');
    s.items.forEach((x) => { const t = tileFor(x, { wide: x.kind === 'video' }); t.addEventListener('click', () => activate(x)); strip.append(t); });
    section(more, s.title, strip);
  });
  $('pv-play').onclick = () => {
    const first = d.tracks[0];
    if (isArtist && first) playItem(first);
    else if (d.play) playItem({ ...it, play: d.play, title: (first && first.title) || it.title, artist: (first && first.artist) || it.artist, thumb: d.thumb });
    else if (first) playItem(first);
  };
  $('pv-shuffle').onclick = () => {
    const ep = d.shuffle || (isArtist ? d.play : null);
    if (ep) { closeOverlay(); window.pulse.yt.play(ep); return; }
    if (d.tracks.length) playItem(d.tracks[Math.floor(Math.random() * d.tracks.length)]);
  };
}

// ---- helper (iTunes) pages for Spotify / SoundCloud
function openArtist(id, name) {
  if (!id) return;
  pageStack.push({ kind: 'artist', id });
  showPageLoading({ kind: 'artist', title: name || 'Artist' });
  command('artist', { id });
}
function openAlbum(id, title) {
  if (!id) return;
  pageStack.push({ kind: 'album', id });
  showPageLoading({ kind: 'album', title: title || 'Album', label: 'Album' });
  command('album', { id });
}
function helperPage(m, isArtist) {
  const songs = (m.songs || []).map((s) => ({ kind: 'song', title: s.title, artist: s.artist, album: s.album ? { name: s.album } : null, thumb: s.art, duration: s.duration ? fmt(s.duration) : '', explicit: s.explicit, raw: s }));
  const d = {
    title: isArtist ? m.name : m.title, subtitle: isArtist ? `${(m.albums || []).length} albums & singles` : [m.artist, m.year].filter(Boolean).join(' · '),
    description: '', thumb: m.art, tracks: songs, play: null, shuffle: null,
    shelves: isArtist && m.albums && m.albums.length ? [{ title: 'Albums', items: m.albums.map((al) => ({ kind: 'album', label: al.tracks > 6 ? 'Album' : 'Single', title: al.title, artist: al.year ? String(al.year) : '', thumb: al.art, itunesAlbum: al.id })) }] : [],
  };
  renderYtPage({ kind: isArtist ? 'artist' : 'album', title: d.title }, d);
}
function showArtistPage(m) {
  const top = pageStack[pageStack.length - 1];
  if (top && top.kind === 'artist' && top.id === m.id) helperPage(m, true);
}
function showAlbumPage(m) {
  const top = pageStack[pageStack.length - 1];
  if (top && top.kind === 'album' && top.id === m.id) helperPage(m, false);
}

function closePageView(keepCard) {
  pageStack = []; pageData = null;
  $('page-view').classList.add('hidden');
  $('search-body').classList.remove('hidden');
  if (!keepCard) showCard(!!lastQuery);
}
$('pv-back').addEventListener('click', () => {
  pageStack.pop();
  const prev = pageStack.pop();
  if (!prev) return closePageView();
  if (prev.yt) openPage(prev.yt);
  else if (prev.kind === 'artist') openArtist(prev.id); else openAlbum(prev.id);
});
$('pv-close').addEventListener('click', () => closePageView());

// keep the "now playing" highlight right while the panel is open
setInterval(() => {
  if (!overlay) return;
  document.querySelectorAll('#search-panel .rows li, #pv-songs li').forEach((li) => {
    const t = li.querySelector('.t');
    li.classList.toggle('current', !!(t && isCurrent({ title: t.textContent })));
  });
}, 1000);

// ============================================ play a song by name (history,
// covers, queue): look it up on YouTube Music and start the best match at once.
const cleanName = (t) => (t || '')
  .replace(/\s*[([](?:from|feat\.?|ft\.?|with|prod\.?)[^)\]]*[)\]]/gi, '')
  .replace(/\s*[([][^)\]]*\b(official|video|audio|lyrics?|visuali[sz]er|remaster(ed)?|hd|4k|mv)\b[^)\]]*[)\]]/gi, '')
  .trim();
function matchScore(it, title, artist) {
  const n = norm(cleanName(it.title)), want = norm(cleanName(title));
  if (!n || !want) return -9;
  let s = 0;
  if (n === want) s += 6;
  else if (n.startsWith(want) || want.startsWith(n)) s += 4;
  else if (n.includes(want) || want.includes(n)) s += 3;
  else { const a = new Set(want.split(' ')), b = new Set(n.split(' ')); let k = 0; a.forEach((w) => b.has(w) && k++); s += 3 * k / Math.max(1, a.size); }
  const who = norm(artist).split(/\s*(?:,|&|\band\b|\bx\b)\s*/).filter(Boolean);
  if (who.length) {
    const hay = norm(`${it.artist} ${it.title}`);
    const hit = who.filter((a) => hay.includes(a)).length;
    s += hit ? 3 + hit * 0.5 : -2;
  }
  return s;
}
async function playOnYT(song, { pauseOthers = true } = {}) {
  const title = cleanName(song.title), artist = (song.artist || '').replace(/\s*-\s*Topic$/i, '');
  preview({ title: song.title, artist, thumb: song.art });
  if (pauseOthers && outside.playing) command('toggle');
  const r = await window.pulse.yt.search([title, artist].filter(Boolean).join(' '));
  if (!r || r.error) { toast((r && r.error) || 'YouTube Music didn\'t answer. Try again.', 5000); return; }
  const pool = [...(r.top || []), ...(r.songs || []), ...(r.videos || [])].filter((x) => x.play && (x.kind === 'song' || x.kind === 'video'));
  if (!pool.length) { toast(`Nothing on YouTube Music for "${title}".`, 5000); return; }
  pool.forEach((x, i) => {
    x.score = matchScore(x, title, artist) - i * 0.02;
    // with the video behind Pulse on, the real music video wins over audio-only
    if (videoBg && x.kind === 'video' && x.score >= 5) x.score += 1.5 - (/lyric|audio|visuali[sz]er|live/i.test(x.title) ? 3 : 0);
  });
  pool.sort((a, b) => b.score - a.score);
  const best = pool[0];
  await window.pulse.yt.play(best.play);
  if (best.score < 4) toast(`Playing the closest match: ${best.title}`, 4000);
}

// ======================================================= your library
// The heart saves the song to your YouTube Music "Liked Music"; the button next
// to it adds it to one of your playlists. Songs playing in Spotify or another
// app are looked up on YouTube Music first.
const likedNow = new Map();        // song -> liked (what you clicked, until YouTube Music shows it)
const ytIds = new Map();           // "title|artist" -> YouTube Music video id
const songKey = () => {
  if (origin === 'inside' && inside.videoId) return `v:${inside.videoId}`;
  const t = current().track;
  return t && !t.ad ? `t:${t.title}|${t.artist}` : null;
};
function isLiked() {
  const k = songKey();
  if (k && likedNow.has(k)) return likedNow.get(k);
  return origin === 'inside' && !!inside.liked;
}
async function currentVideoId() {
  if (origin === 'inside' && inside.service === 'ytmusic' && inside.videoId) return inside.videoId;
  const t = current().track;
  if (!t || t.ad) return null;
  const k = `${t.title}|${t.artist}`;
  if (ytIds.has(k)) return ytIds.get(k);
  const r = await window.pulse.yt.library('findSong', cleanName(t.title), (t.artist || '').replace(/\s*-\s*Topic$/i, ''));
  const id = r && r.videoId ? r.videoId : null;
  ytIds.set(k, id);
  return id;
}
function needSignIn() {
  toast('Sign in to YouTube Music first: Settings → Premium sign-in.', 6000);
}
async function toggleLike() {
  const t = current().track;
  if (!t || t.ad) return;
  const k = songKey(), next = !isLiked();
  likedNow.set(k, next); showToggles();
  const undo = (msg) => { likedNow.delete(k); showToggles(); if (msg) toast(msg, 5000); };
  const id = await currentVideoId();
  if (!id) return undo(`Couldn't find "${t.title}" on YouTube Music to save it.`);
  const r = await window.pulse.yt.library('like', id, next);
  if (r && r.error === 'signin') { undo(); return needSignIn(); }
  if (!r || r.error) return undo('YouTube Music didn\'t save that. Try again.');
  toast(next ? `Saved to your Liked Music` : `Removed from your Liked Music`);
}

// ---- your playlists (cached for a minute)
let myLists = null, myListsAt = 0;
async function loadPlaylists(force) {
  if (!force && myLists && Date.now() - myListsAt < 60000) return myLists;
  const r = await window.pulse.yt.library('playlists');
  if (r && r.items) { myLists = r; myListsAt = Date.now(); }
  return r || { error: 'failed' };
}

// add-to-playlist menu above the button
$('addpl-btn').addEventListener('click', async () => {
  if (overlay === 'pl') return closeOverlay();
  const t = current().track;
  if (!t || t.ad) { toast('Play a song first.'); return; }
  closeOverlay(); overlay = 'pl'; syncPage();
  const menu = $('pl-menu'), list = $('pl-list');
  const r0 = $('addpl-btn').getBoundingClientRect();
  menu.style.left = `${Math.max(12, Math.min(innerWidth - 292, r0.left + r0.width / 2 - 140))}px`;
  menu.style.bottom = `${innerHeight - r0.top + 12}px`;
  $('pl-song').textContent = `${t.title}${t.artist ? ` · ${t.artist}` : ''}`;
  list.innerHTML = '<li class="muted">Loading your playlists…</li>';
  menu.classList.remove('hidden');
  const r = await loadPlaylists();
  if (overlay !== 'pl') return;
  list.innerHTML = '';
  if (r.error === 'signin') { list.innerHTML = '<li class="muted">Sign in to YouTube Music to use your playlists (Settings → Premium sign-in).</li>'; return; }
  const lists = (r.items || []).filter((x) => x.browse.id !== 'VLLM');   // Liked Music = the heart
  if (!lists.length) { list.innerHTML = '<li class="muted">No playlists yet. Make one on YouTube Music.</li>'; return; }
  lists.forEach((pl) => {
    const li = el('li');
    li.append(pl.thumb ? Object.assign(el('img'), { src: pl.thumb }) : el('div', 'ph'), el('div', 't', pl.title));
    li.addEventListener('click', async () => {
      closeOverlay();
      const id = await currentVideoId();
      if (!id) { toast(`Couldn't find "${t.title}" on YouTube Music.`, 5000); return; }
      const res = await window.pulse.yt.library('addToPlaylist', pl.browse.id, id);
      if (res && res.error === 'signin') return needSignIn();
      toast(res && res.ok ? `Added to ${pl.title}` : 'YouTube Music didn\'t add it. Try again.', 4000);
    });
    list.append(li);
  });
});

// the search panel before you type: your playlists
async function showHome(seq) {
  showCard(true);
  skeleton();
  const r = await loadPlaylists();
  if (seq !== searchSeq) return;
  $('search-skel').classList.add('hidden');
  const box = $('search-results');
  box.innerHTML = ''; navItems = [];
  if (r.error === 'signin') {
    const p = el('div', 'home-signin');
    p.append(el('div', 't', 'Your playlists live here'), el('div', 'muted', 'Sign in to YouTube Music to see your playlists and Liked Music.'));
    const b = el('button', 'pill white', 'Sign in');
    b.addEventListener('click', () => { closeOverlay(); window.pulse.googleSignIn(); });
    p.append(b); box.append(p);
    return;
  }
  if (!r.items || !r.items.length) { showCard(false); return; }
  const grid = el('div', 'tiles');
  r.items.forEach((it) => {
    const t = tileFor(it);
    navItems.push({ el: t, item: it });
    t.addEventListener('click', () => activate(it));
    grid.append(t);
  });
  section(box, 'Your Playlists', grid);
  box.classList.remove('in'); void box.offsetWidth; box.classList.add('in');
  sel = -1;
}
