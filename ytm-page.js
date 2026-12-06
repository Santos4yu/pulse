// Runs inside the YouTube Music page. Talks to YouTube Music's own API (the
// same one its website uses), so search results are exactly what YouTube Music
// has, and songs start instantly without reloading the page.
(() => {
  if (window.__pulseYT) return true;

  const FILTER = {
    songs: 'EgWKAQIIAWoMEA4QChADEAQQCRAF',
    videos: 'EgWKAQIQAWoMEA4QChADEAQQCRAF',
    albums: 'EgWKAQIYAWoMEA4QChADEAQQCRAF',
    artists: 'EgWKAQIgAWoMEA4QChADEAQQCRAF',
  };
  const TYPES = ['Song', 'Video', 'Artist', 'Album', 'Single', 'EP', 'Playlist', 'Episode', 'Podcast', 'Profile', 'Community playlist', 'Featured playlist'];

  async function api(endpoint, body) {
    const cfg = window.ytcfg;
    if (!cfg || !cfg.get('INNERTUBE_CONTEXT')) throw new Error('YouTube Music is still loading');
    const r = await fetch(`/youtubei/v1/${endpoint}?prettyPrint=false`, {
      method: 'POST', credentials: 'include',
      headers: {
        'content-type': 'application/json',
        'x-youtube-client-name': '67',
        'x-youtube-client-version': cfg.get('INNERTUBE_CLIENT_VERSION'),
        ...(await signedHeaders()),
      },
      body: JSON.stringify({ context: cfg.get('INNERTUBE_CONTEXT'), ...body }),
    });
    if (!r.ok) throw new Error('YouTube Music answered ' + r.status);
    return r.json();
  }

  // Signed-in requests (likes, your playlists) carry the same proof of sign-in
  // YouTube Music's own page sends: a hash of the session cookie and the time.
  async function signedHeaders() {
    const m = document.cookie.match(/(?:^|;\s*)SAPISID=([^;]+)/) || document.cookie.match(/(?:^|;\s*)__Secure-3PAPISID=([^;]+)/);
    if (!m || !crypto.subtle) return {};
    const ts = Math.floor(Date.now() / 1000);
    const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(`${ts} ${m[1]} ${location.origin}`));
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return { authorization: `SAPISIDHASH ${ts}_${hex}`, 'x-goog-authuser': '0', 'x-origin': location.origin };
  }
  const signedIn = () => !!(window.ytcfg && window.ytcfg.get('LOGGED_IN'));

  const text = (o) => (o ? (o.runs ? o.runs.map((r) => r.text).join('') : o.simpleText || '') : '');

  // depth-first search for the first value under `key`
  function find(o, key, depth = 0) {
    if (!o || typeof o !== 'object' || depth > 40) return undefined;
    if (Object.prototype.hasOwnProperty.call(o, key)) return o[key];
    for (const k in o) {
      const v = find(o[k], key, depth + 1);
      if (v !== undefined) return v;
    }
    return undefined;
  }

  function bigThumb(o, size = 544) {
    const list = find(o, 'thumbnails');
    if (!Array.isArray(list) || !list.length) return '';
    let url = list[list.length - 1].url || '';
    if (url.startsWith('//')) url = 'https:' + url;
    const vid = url.match(/i\.ytimg\.com\/vi\/([\w-]+)\//);
    if (vid) return `https://i.ytimg.com/vi/${vid[1]}/hqdefault.jpg`;
    if (/googleusercontent|ggpht/.test(url)) return url.replace(/=(w\d+-h\d+|s\d+)[^/]*$/, `=w${size}-h${size}-l90-rj`);
    return url;
  }

  const pageType = (ep) => {
    const b = ep && ep.browseEndpoint;
    return b && b.browseEndpointContextSupportedConfigs
      ? (b.browseEndpointContextSupportedConfigs.browseEndpointContextMusicConfig || {}).pageType || '' : '';
  };
  const KIND = { MUSIC_PAGE_TYPE_ARTIST: 'artist', MUSIC_PAGE_TYPE_USER_CHANNEL: 'artist', MUSIC_PAGE_TYPE_ALBUM: 'album', MUSIC_PAGE_TYPE_PLAYLIST: 'playlist', MUSIC_PAGE_TYPE_AUDIOBOOK: 'album' };

  // Pull artist / album / duration out of a "Song • Drake • Views • 4:27" line.
  function describe(runs, out) {
    runs = (runs || []).filter((r) => r.text && r.text.trim() !== '•' && r.text.trim() !== '&' && r.text.trim() !== ',');
    if (runs.length && TYPES.includes(runs[0].text.trim()) && !runs[0].navigationEndpoint) {
      out.label = runs[0].text.trim();
      runs = runs.slice(1);
    }
    for (const r of runs) {
      const t = r.text.trim();
      const pt = pageType(r.navigationEndpoint);
      if (pt === 'MUSIC_PAGE_TYPE_ARTIST' || pt === 'MUSIC_PAGE_TYPE_USER_CHANNEL') out.artists.push({ name: t, id: r.navigationEndpoint.browseEndpoint.browseId });
      else if (pt === 'MUSIC_PAGE_TYPE_ALBUM') out.album = { name: t, id: r.navigationEndpoint.browseEndpoint.browseId };
      else if (/^\d+(:\d\d){1,2}$/.test(t)) out.duration = t;
      else if (/^\d{4}$/.test(t)) out.year = t;
      else if (/views|plays|subscribers|monthly audience|songs?$/i.test(t)) out.extra = t;
      else if (!out.artists.length && !out.label && !r.navigationEndpoint) out.artists.push({ name: t });
      else if (!out.extra) out.extra = t;
    }
  }

  function kindOf(out, watch) {
    const mvt = watch && find(watch, 'musicVideoType');
    if (out.browse) return KIND[out.browse.pageType] || 'playlist';
    if (mvt === 'MUSIC_VIDEO_TYPE_ATV') return 'song';
    if (mvt) return 'video';
    const l = (out.label || '').toLowerCase();
    return l === 'video' ? 'video' : 'song';
  }

  function finish(out) {
    out.artist = out.artists.map((a) => a.name).join(', ');
    if (!out.label) out.label = { song: 'Song', video: 'Video', artist: 'Artist', album: 'Album', playlist: 'Playlist' }[out.kind];
    return out;
  }

  // one row of a list (song, video, artist, album …)
  function listItem(r) {
    const cols = (r.flexColumns || []).map((c) => (c.musicResponsiveListItemFlexColumnRenderer || {}).text);
    const titleRun = (cols[0] && cols[0].runs && cols[0].runs[0]) || {};
    const out = { title: text(cols[0]), artists: [], thumb: bigThumb(r.thumbnail) };
    const sub = [];
    cols.slice(1).forEach((c) => c && c.runs && sub.push(...c.runs, { text: '•' }));
    describe(sub, out);
    const fixed = (r.fixedColumns || []).map((c) => text((c.musicResponsiveListItemFixedColumnRenderer || {}).text)).find((t) => /^\d+(:\d\d){1,2}$/.test(t));
    if (fixed) out.duration = fixed;
    const nav = r.navigationEndpoint || titleRun.navigationEndpoint;
    const watch = (titleRun.navigationEndpoint && titleRun.navigationEndpoint.watchEndpoint)
      || find(r.overlay, 'watchEndpoint') || (nav && nav.watchEndpoint);
    if (nav && nav.browseEndpoint) out.browse = { id: nav.browseEndpoint.browseId, pageType: pageType(nav) };
    else if (watch || (r.playlistItemData && r.playlistItemData.videoId)) {
      out.videoId = (watch && watch.videoId) || r.playlistItemData.videoId;
      out.play = { watchEndpoint: watch || { videoId: out.videoId } };
    }
    out.explicit = /EXPLICIT/.test(JSON.stringify(r.badges || ''));
    out.kind = kindOf(out, watch);
    if (out.kind === 'artist' && !out.label) out.label = 'Artist';
    return out.title ? finish(out) : null;
  }

  // a tile in a carousel (albums, singles, related artists …)
  function tile(r) {
    const titleRun = (r.title && r.title.runs && r.title.runs[0]) || {};
    const nav = r.navigationEndpoint || titleRun.navigationEndpoint || {};
    const out = { title: text(r.title), artists: [], thumb: bigThumb(r.thumbnailRenderer) };
    describe((r.subtitle && r.subtitle.runs) || [], out);
    if (nav.browseEndpoint) out.browse = { id: nav.browseEndpoint.browseId, pageType: pageType(nav) };
    if (nav.watchEndpoint) { out.videoId = nav.watchEndpoint.videoId; out.play = { watchEndpoint: nav.watchEndpoint }; }
    const pl = find(r.thumbnailOverlay, 'watchPlaylistEndpoint') || find(r.thumbnailOverlay, 'watchEndpoint');
    if (pl && !out.play) out.play = pl.videoId && !pl.playlistId ? { watchEndpoint: pl } : { watchPlaylistEndpoint: pl };
    out.kind = kindOf(out, nav.watchEndpoint);
    return out.title ? finish(out) : null;
  }

  // the big "top result" card
  function card(r) {
    const titleRun = (r.title && r.title.runs && r.title.runs[0]) || {};
    const nav = titleRun.navigationEndpoint || r.onTap || {};
    const out = { title: text(r.title), artists: [], thumb: bigThumb(r.thumbnail) };
    describe((r.subtitle && r.subtitle.runs) || [], out);
    if (nav.browseEndpoint) out.browse = { id: nav.browseEndpoint.browseId, pageType: pageType(nav) };
    if (nav.watchEndpoint) { out.videoId = nav.watchEndpoint.videoId; out.play = { watchEndpoint: nav.watchEndpoint }; }
    out.kind = kindOf(out, nav.watchEndpoint);
    out.top = true;
    return out.title ? finish(out) : null;
  }

  // walk a response and collect every item, remembering which shelf it sat in
  function collect(root) {
    const loose = { title: '', items: [] };
    const shelves = [loose];
    let cardItem = null;
    const visit = (o, shelf, depth) => {
      if (!o || typeof o !== 'object' || depth > 60) return;
      if (Array.isArray(o)) { o.forEach((v) => visit(v, shelf, depth + 1)); return; }
      for (const k in o) {
        const v = o[k];
        if (k === 'musicCardShelfRenderer') {
          cardItem = card(v);
          const s = { title: 'Top result', items: [] };
          shelves.push(s);
          visit(v.contents, s, depth + 1);
        } else if (k === 'musicShelfRenderer' || k === 'musicCarouselShelfRenderer' || k === 'musicPlaylistShelfRenderer') {
          const head = v.header ? text(find(v.header, 'title')) : text(v.title);
          const s = { title: head, items: [], more: find(v.bottomEndpoint || (v.header && find(v.header, 'moreContentButton')) || null, 'browseEndpoint') };
          shelves.push(s);
          visit(v.contents, s, depth + 1);
        } else if (k === 'musicResponsiveListItemRenderer') {
          const it = listItem(v);
          if (it) (shelf || loose).items.push(it);
        } else if (k === 'musicTwoRowItemRenderer') {
          const it = tile(v);
          if (it && shelf) shelf.items.push(it);
        } else if (k === 'header' || k === 'thumbnail' || k === 'thumbnailRenderer' || k === 'menu' || k === 'frameworkUpdates') {
          // nothing to collect in there
        } else visit(v, shelf, depth + 1);
      }
    };
    visit(root.contents || root, null, 0);
    return { card: cardItem, shelves: shelves.filter((s) => s.items.length) };
  }

  const flat = (res) => [].concat(...res.shelves.map((s) => s.items));
  const uniq = (list, key) => { const seen = new Set(); return list.filter((x) => { const k = key(x); if (!k || seen.has(k)) return false; seen.add(k); return true; }); };

  async function search(query) {
    const run = (params) => api('search', params ? { query, params } : { query }).then(collect).catch(() => ({ card: null, shelves: [] }));
    const [all, songs, artists, albums, videos] = await Promise.all([run(), run(FILTER.songs), run(FILTER.artists), run(FILTER.albums), run(FILTER.videos)]);
    const mix = flat(all);
    const top = uniq([all.card, ...mix].filter(Boolean), (x) => x.videoId || (x.browse && x.browse.id)).slice(0, 6);
    // the artist behind the top result belongs in Top Results too
    const lead = top[0] && top[0].artists && top[0].artists[0];
    const leadArtist = lead && flat(artists).find((x) => x.kind === 'artist' && ((x.browse && x.browse.id === lead.id) || x.title.toLowerCase() === lead.name.toLowerCase()));
    if (leadArtist && !top.some((x) => x.kind === 'artist')) { top.splice(1, 0, leadArtist); top.length = Math.min(top.length, 6); }
    const pick = (res, kind) => uniq(flat(res).concat(mix.filter((x) => x.kind === kind)), (x) => x.videoId || (x.browse && x.browse.id));
    return {
      top,
      songs: pick(songs, 'song').filter((x) => x.kind === 'song').slice(0, 20),
      videos: pick(videos, 'video').filter((x) => x.kind === 'video').slice(0, 12),
      artists: pick(artists, 'artist').filter((x) => x.kind === 'artist').slice(0, 12),
      albums: pick(albums, 'album').filter((x) => x.kind === 'album').slice(0, 12),
    };
  }

  // artist or album page
  async function browse(browseId) {
    const j = await api('browse', { browseId });
    const res = collect(j);
    const headerKey = (o) => {
      let found = null;
      const look = (x, d) => {
        if (found || !x || typeof x !== 'object' || d > 30) return;
        for (const k in x) {
          if (/^music\w*HeaderRenderer$/.test(k) && x[k].title) { found = x[k]; return; }
          look(x[k], d + 1);
        }
      };
      look(o, 0);
      return found || {};
    };
    const h = headerKey(j.header || j);
    const hdr = h.title ? h : headerKey(j);
    const buttons = [];
    const grab = (x, d) => {
      if (!x || typeof x !== 'object' || d > 30) return;
      for (const k in x) {
        const v = x[k];
        if ((k === 'watchEndpoint' || k === 'watchPlaylistEndpoint') && v && (v.playlistId || v.videoId)) buttons.push({ [k]: v });
        else grab(v, d + 1);
      }
    };
    grab(hdr, 0);
    const desc = text(find(hdr, 'description')) || text(hdr.straplineTextOne) || text(hdr.subtitle);
    const shuffle = buttons.find((b) => b.watchPlaylistEndpoint && b.watchPlaylistEndpoint.params) || null;
    const playAll = buttons.find((b) => b !== shuffle) || buttons[0] || null;
    const tracks = res.shelves.find((s) => s.items.length && s.items[0].videoId) || { items: [] };
    const albumId = (JSON.stringify(j).match(/"(OLAK5uy_[\w-]+)"/) || [])[1];
    return {
      title: text(hdr.title),
      subtitle: text(hdr.subtitle) || text(hdr.straplineTextOne),
      description: desc.length > 320 ? desc.slice(0, 317).replace(/\s+\S*$/, '') + '…' : desc,
      thumb: bigThumb(hdr.thumbnail || hdr.foregroundThumbnail || find(hdr, 'thumbnail'), 1200),
      play: playAll || (albumId ? { watchPlaylistEndpoint: { playlistId: albumId } } : null),
      shuffle,
      tracks: tracks.items,
      shelves: res.shelves.filter((s) => s !== tracks).map((s) => ({ title: s.title, items: s.items.slice(0, 18) })),
    };
  }

  // start something right away, the same way clicking it in YouTube Music would
  function play(endpoint) {
    const app = document.querySelector('ytmusic-app');
    if (!app || !endpoint) return false;
    app.dispatchEvent(new CustomEvent('yt-navigate', { bubbles: true, composed: true, detail: { endpoint } }));
    return true;
  }

  // ---- music video behind a song playing in another app (Spotify …) ----
  const nrm = (s) => (s || '').toLowerCase().replace(/\(.*?\)|\[.*?\]/g, ' ').replace(/\b(feat|ft)\b.*$/, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  async function findVideo(title, artist) {
    const q = [title, artist].filter(Boolean).join(' ');
    const res = await api('search', { query: q, params: FILTER.videos }).then(collect).catch(() => ({ shelves: [] }));
    const want = nrm(title), who = nrm(artist).split(/\s*(?:,|&|\band\b|\bx\b)\s*/).filter(Boolean);
    let best = null;
    flat(res).filter((x) => x.videoId).forEach((x, i) => {
      const n = nrm(x.title), hay = nrm(`${x.artist} ${x.title}`);
      let s = n.includes(want) ? 5 : want.split(' ').filter((w) => n.includes(w)).length / Math.max(1, want.split(' ').length) * 3;
      const hit = who.filter((a) => hay.includes(a)).length;
      s += who.length ? (hit ? 3 : -3) : 0;
      if (/official/i.test(x.title)) s += 1;
      if (/lyric|audio|visuali[sz]er|cover|reaction|karaoke|slowed|sped|8d|instrumental/i.test(x.title)) s -= 4;
      s -= i * 0.1;
      if (!best || s > best.s) best = { s, x };
    });
    return best && best.s >= 5 ? { videoId: best.x.videoId, title: best.x.title, play: best.x.play } : null;
  }

  // keep everything silent while the video only plays along
  let muteTimer = null;
  function setMuted(on) {
    clearInterval(muteTimer);
    const all = () => document.querySelectorAll('video, audio');
    if (on) { const f = () => all().forEach((m) => { m.muted = true; }); f(); muteTimer = setInterval(f, 100); }
    else all().forEach((m) => { m.muted = false; });
    return true;
  }

  // follow the other app: same spot, same play / pause
  let lastJump = 0;
  function follow(pos, playing) {
    const el = document.querySelector('#movie_player video') || document.querySelector('video');
    const mp = document.querySelector('#movie_player');
    if (!el || (mp && mp.classList.contains('ad-showing'))) { lastJump = Date.now(); return { ad: true }; }
    listen(el);
    if (playing && el.paused) { el.play().catch(() => {}); lastJump = Date.now(); }
    if (!playing && !el.paused) el.pause();
    if (el.duration && isFinite(pos) && pos >= 0 && Math.abs(el.currentTime - pos) > 1.5 && pos < el.duration - 1) {
      el.currentTime = pos; lastJump = Date.now();
    }
    return { dur: el.duration || 0, t: el.currentTime };
  }

  // Hear the (muted) video: its loudness over time, to line it up with the song.
  // The captured stream carries the sound even though the page is muted.
  let tap = null;
  function listen(el) {
    if (tap && tap.el === el) return;
    try {
      const stream = el.captureStream ? el.captureStream() : null;
      if (!stream || !stream.getAudioTracks().length) return;
      const ctx = new AudioContext();
      const src = ctx.createMediaStreamSource(stream);
      // the audio engine calls this every 1024 samples (~21 ms), even while the page is hidden
      const proc = ctx.createScriptProcessor(1024, 1, 1);
      const hush = ctx.createGain(); hush.gain.value = 0;     // silent: only listening
      src.connect(proc); proc.connect(hush); hush.connect(ctx.destination);
      const base = Date.now() - ctx.currentTime * 1000;
      const env = [];
      proc.onaudioprocess = (ev) => {
        if (tap) tap.calls = (tap.calls || 0) + 1;
        if (el.paused) return;
        const buf = ev.inputBuffer.getChannelData(0);
        let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
        // when this slice is heard, on the same wall clock Pulse uses
        const o = ctx.getOutputTimestamp();
        const wall = o.performanceTime ? performance.timeOrigin + o.performanceTime + (ev.playbackTime - o.contextTime) * 1000 : base + ev.playbackTime * 1000;
        env.push([Math.round(wall), Math.sqrt(s / buf.length)]);
        if (env.length > 4000) env.splice(0, env.length - 3400);
      };
      const timer = 0;
      if (tap) { tap.ctx.close().catch(() => {}); }
      tap = { el, ctx, timer, env, proc };
      el.addEventListener('emptied', () => { if (tap) tap.env.length = 0; lastJump = Date.now(); });
    } catch { tap = null; }
  }
  // move the video by exactly this much (seconds; positive = back)
  function nudge(d) {
    const el = document.querySelector('#movie_player video') || document.querySelector('video');
    if (!el || !el.duration) return false;
    el.currentTime = Math.max(0, Math.min(el.duration - 1, el.currentTime - d));
    lastJump = Date.now();
    return true;
  }
  // loudness samples heard since the last jump in the video
  function envelope(since) {
    if (!tap) return [];
    const from = Math.max(since || 0, lastJump + 400);
    return tap.env.filter((p) => p[0] >= from);
  }

  const tapInfo = () => tap && { state: tap.ctx.state, sr: tap.ctx.sampleRate, n: tap.env.length, span: tap.env.length ? tap.env[tap.env.length - 1][0] - tap.env[0][0] : 0, lastJumpAgo: Date.now() - lastJump, calls: tap.calls };
  // ---- your library ----
  async function like(videoId, on) {
    if (!signedIn()) return { error: 'signin' };
    await api(on ? 'like/like' : 'like/removelike', { target: { videoId } });
    return { ok: true };
  }
  async function playlists() {
    if (!signedIn()) return { error: 'signin' };
    const res = collect(await api('browse', { browseId: 'FEmusic_liked_playlists' }));
    const list = uniq(flat(res).filter((x) => x.browse && /^VL/.test(x.browse.id)), (x) => x.browse.id);
    list.forEach((x) => { x.kind = 'playlist'; if (!x.label || x.label === 'Song') x.label = 'Playlist'; });
    return { items: list };
  }
  async function addToPlaylist(playlistId, videoId) {
    if (!signedIn()) return { error: 'signin' };
    const j = await api('browse/edit_playlist', {
      playlistId: playlistId.replace(/^VL/, ''),
      actions: [{ action: 'ACTION_ADD_VIDEO', addedVideoId: videoId, dedupeOption: 'DEDUPE_OPTION_SKIP' }],
    });
    return j && j.status === 'STATUS_SUCCEEDED' ? { ok: true } : { error: 'failed' };
  }
  // the YouTube Music version of a song playing somewhere else (for liking / adding it)
  async function findSong(title, artist) {
    const res = await api('search', { query: [title, artist].filter(Boolean).join(' '), params: FILTER.songs }).then(collect);
    const want = nrm(title), who = nrm(artist).split(/\s*(?:,|&|\band\b|\bx\b)\s*/).filter(Boolean);
    let best = null;
    flat(res).filter((x) => x.videoId).forEach((x, i) => {
      const n = nrm(x.title), hay = nrm(`${x.artist} ${x.title}`);
      let s = n === want ? 6 : n.includes(want) || want.includes(n) ? 4 : 0;
      s += who.length ? (who.some((a) => hay.includes(a)) ? 3 : -3) : 0;
      s -= i * 0.1;
      if (!best || s > best.s) best = { s, x };
    });
    return best && best.s >= 6 ? { videoId: best.x.videoId, title: best.x.title, artist: best.x.artist } : null;
  }

  window.__pulseYT = { search, browse, play, api, findVideo, setMuted, follow, envelope, nudge, tapInfo,
    signedIn, like, playlists, addToPlaylist, findSong };
  return true;
})();
