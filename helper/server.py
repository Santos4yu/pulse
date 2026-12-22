"""
Pulse helper: watches what Windows says is playing, listens to the PC's
sound output for the beat, fetches synced lyrics, and streams it all to the
overlay over a local WebSocket (ws://127.0.0.1:8765).
"""
import asyncio
import base64
import json
import os
import re
import sys
import threading
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

if "--words" in sys.argv:          # the matcher for exact word timing: its own process (see ear.py)
    import words
    words.main()
    sys.exit()

import numpy as np
import websockets
from winrt.windows.media.control import (
    GlobalSystemMediaTransportControlsSessionManager as MediaManager,
    GlobalSystemMediaTransportControlsSessionPlaybackStatus as PlaybackStatus,
)
from winrt.windows.storage.streams import DataReader

from ear import Ear

HOST = "127.0.0.1"
PORT = int(os.environ.get("PULSE_PORT") or 8765)
USER_AGENT = "Pulse/0.1 (personal desktop music overlay)"

clients = set()
state = {"track": None, "lyrics": None}
current_session = None


def log(*args):
    print("[pulse]", *args, file=sys.stderr, flush=True)


async def safe_send(ws, data):
    try:
        await ws.send(data)
    except Exception:
        clients.discard(ws)


async def broadcast(msg):
    if clients:
        data = json.dumps(msg)
        await asyncio.gather(*(safe_send(c, data) for c in list(clients)))


# ---------------------------------------------------------------- now playing

def secs(value):
    """WinRT TimeSpan -> seconds (handles timedelta or raw 100ns ticks)."""
    if value is None:
        return 0.0
    if hasattr(value, "total_seconds"):
        return value.total_seconds()
    if hasattr(value, "duration"):
        return value.duration / 1e7
    return float(value)


async def read_thumbnail(ref):
    if ref is None:
        return None
    try:
        stream = await ref.open_read_async()
        size = stream.size
        if not size:
            return None
        reader = DataReader(stream)
        await reader.load_async(size)
        buf = bytearray(size)
        reader.read_bytes(buf)
        ctype = getattr(stream, "content_type", None) or "image/png"
        return f"data:{ctype};base64," + base64.b64encode(bytes(buf)).decode()
    except Exception as e:
        log("could not read album art:", e)
        return None


def is_own(s):
    """Pulse's built-in YouTube Music/SoundCloud report themselves to the app directly."""
    try:
        app_id = (s.source_app_user_model_id or "").lower()
    except Exception:
        return False
    return app_id.startswith("pulse") or "electron" in app_id or "pulse.exe" in app_id


BROWSERS = ("msedge", "chrome", "brave", "firefox", "opera", "vivaldi", "arc")
options = {"follow_videos": False}


def is_browser(s):
    try:
        app_id = (s.source_app_user_model_id or "").lower()
    except Exception:
        return False
    return any(b in app_id for b in BROWSERS)


async def counts_as_music(s):
    """Browsers play all kinds of video. Only follow them when the page reports
    a song (music sites like YouTube Music, Spotify Web and SoundCloud fill in an
    album); regular YouTube videos don't. Can be turned off in settings."""
    if options["follow_videos"] or not is_browser(s):
        return True
    try:
        props = await s.try_get_media_properties_async()
        return bool((props.album_title or "").strip())
    except Exception:
        return False


async def pick_session(manager):
    """Prefer whichever other app is actually playing music; else Windows' current one."""
    sessions = []
    try:
        for s in manager.get_sessions():
            if not is_own(s) and await counts_as_music(s):
                sessions.append(s)
    except Exception:
        pass
    for s in sessions:
        try:
            info = s.get_playback_info()
            if info and info.playback_status == PlaybackStatus.PLAYING:
                return s
        except Exception:
            pass
    cur = manager.get_current_session()
    if cur and cur in sessions:
        return cur
    return sessions[0] if sessions else None


async def media_loop():
    global current_session
    manager = await MediaManager.request_async()
    last_key = None
    art_tries = 0
    log("watching Windows media sessions")
    out_check = 0.0
    while True:
        if time.time() - out_check > 15:
            out_check = time.time()
            try:
                out = await asyncio.to_thread(output_device)
                if out != state.get("out"):
                    state["out"] = out
                    log(f"sound output: {out['name']}{' (Bluetooth)' if out['bt'] else ''}")
                    await broadcast({"type": "audio_out", **out})
            except Exception:
                pass
        try:
            s = await pick_session(manager)
            current_session = s
            if s is None:
                if last_key is not None:
                    last_key = None
                    state.update(track=None, lyrics=None)
                    await broadcast({"type": "track", "track": None})
            else:
                props = await s.try_get_media_properties_async()
                title = props.title or ""
                artist = props.artist or ""
                album = props.album_title or ""
                tl = s.get_timeline_properties()
                duration = max(0.0, secs(tl.end_time) - secs(tl.start_time))
                info = s.get_playback_info()
                playing = bool(info) and info.playback_status == PlaybackStatus.PLAYING
                key = (title, artist)

                if title and key != last_key:
                    last_key = key
                    art_tries = 0
                    track = {
                        "title": title,
                        "artist": artist,
                        "album": album,
                        "duration": duration,
                        "app": s.source_app_user_model_id,
                        "art": await read_thumbnail(props.thumbnail),
                    }
                    state.update(track=track, lyrics=None)
                    log(f"now playing: {artist} - {title}")
                    await broadcast({"type": "track", "track": track})
                    await broadcast({"type": "lyrics", "lines": None, "status": "loading"})
                    asyncio.create_task(load_lyrics(track))
                elif state["track"] and not state["track"]["art"] and art_tries < 6:
                    # Some apps publish the cover a moment after the title.
                    art_tries += 1
                    art = await read_thumbnail(props.thumbnail)
                    if art:
                        state["track"]["art"] = art
                        await broadcast({"type": "track", "track": state["track"]})

                pos = secs(tl.position)
                if playing and tl.last_updated_time:
                    try:
                        upd = tl.last_updated_time
                        if upd.tzinfo is None:
                            upd = upd.replace(tzinfo=timezone.utc)
                        elapsed = (datetime.now(timezone.utc) - upd).total_seconds()
                        if 0 <= elapsed < max(duration, 1) + 5:
                            pos += elapsed
                    except Exception:
                        pass
                if duration:
                    pos = max(0.0, min(pos, duration))
                await broadcast({
                    "type": "position",
                    "position": pos,
                    "duration": duration,
                    "playing": playing,
                })
        except Exception as e:
            log("media error:", e)
        await asyncio.sleep(0.5)


# --------------------------------------------------------------------- lyrics

LRC_TAG = re.compile(r"\[(\d+):(\d+(?:\.\d+)?)\]")


def parse_lrc(text):
    lines = []
    for raw in text.splitlines():
        tags = LRC_TAG.findall(raw)
        words = LRC_TAG.sub("", raw).strip()
        for m, s in tags:
            lines.append({"t": int(m) * 60 + float(s), "text": words})
    lines.sort(key=lambda l: l["t"])
    return lines


def http_json(url):
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None
        raise


def clean_title(title):
    title = re.sub(r"\s*[\(\[][^\)\]]*\b(official|video|audio|lyrics?|visuali[sz]er|hd|4k|mv)\b[^\)\]]*[\)\]]", "", title, flags=re.I)
    t = re.sub(r"\s*[\(\[](feat|ft|with)\.?[^\)\]]*[\)\]]", "", title, flags=re.I)
    t = re.sub(r"\s*-\s*(remaster|remastered|live|radio edit|single version).*$", "", t, flags=re.I)
    return t.strip()


def fetch_lyrics(track):
    return fetch_lyrics_full(track)[0]


def norm(s):
    return re.sub(r"[^a-z0-9]+", " ", (s or "").lower()).strip()


def line_offset(a, b):
    """How much later lyrics b are timed than lyrics a: the median over the lines both have."""
    seen = {}
    for l in a:
        k = norm(l["text"])
        if k:
            seen.setdefault(k, []).append(l["t"])
    used, diffs = {}, []
    for l in b:
        k = norm(l["text"])
        if not k or k not in seen:
            continue
        n = used.get(k, 0)
        used[k] = n + 1
        if n < len(seen[k]):
            diffs.append(l["t"] - seen[k][n])
    if len(diffs) < 4:
        return None
    diffs.sort()
    return diffs[len(diffs) // 2]


def consensus(pool, prefer=None):
    """lrclib often has the same song timed by several people, up to a second
    and a half apart (and now and then timed to a different cut). Take the
    timing most versions agree on, and the version closest to it."""
    if len(pool) < 3:
        return prefer or pool[0]
    ref = prefer or pool[0]
    offs = []
    for c in pool[:16]:
        o = 0.0 if c is ref else line_offset(ref["lines"], c["lines"])
        if o is not None:
            offs.append((o, c))
    if len(offs) < 3:
        return ref
    near = lambda o: sum(1 for p, _ in offs if abs(p - o) <= 0.5)
    centre = max((o for o, _ in offs), key=near)
    group = sorted(p for p, _ in offs if abs(p - centre) <= 0.5)
    mid = group[len(group) // 2] if len(group) % 2 else (group[len(group) // 2 - 1] + group[len(group) // 2]) / 2
    return min(offs, key=lambda oc: abs(oc[0] - mid) - (0.03 if oc[1] is prefer else 0))[1]


def as_version(r):
    return {"id": r.get("id"), "lines": parse_lrc(r["syncedLyrics"]), "duration": float(r.get("duration") or 0),
            "name": r.get("trackName") or "", "artist": r.get("artistName") or "", "album": r.get("albumName") or ""}


def fetch_lyrics_full(track):
    """Synced lyrics, the length of the recording they were timed to, and their id."""
    title, artist = track["title"], track["artist"]
    q = {"track_name": title, "artist_name": artist}
    if track["album"]:
        q["album_name"] = track["album"]
    if track["duration"]:
        q["duration"] = str(round(track["duration"]))
    data = http_json("https://lrclib.net/api/get?" + urllib.parse.urlencode(q))
    primary = as_version(data) if data and data.get("syncedLyrics") else None

    want_a = norm(artist)
    same_artist = lambda r: bool(want_a) and (want_a in norm(r.get("artistName")) or norm(r.get("artistName")) in want_a)
    synced = []
    for t in dict.fromkeys([clean_title(title), title]):
        try:
            results = http_json("https://lrclib.net/api/search?" + urllib.parse.urlencode(
                {"track_name": t, "artist_name": artist})) or []
        except Exception:
            results = []
        synced = [r for r in results if r.get("syncedLyrics")]
        if synced:
            break

    target = track["duration"] or (primary["duration"] if primary else 0)
    if target:
        pool = [primary] if primary else []
        ids = {primary["id"]} if primary else set()
        for r in synced:
            if r.get("id") not in ids and same_artist(r) and abs(float(r.get("duration") or 0) - target) <= 2.5:
                ids.add(r.get("id"))
                pool.append(as_version(r))
        if pool:
            v = consensus(pool, primary)
            return v["lines"], v["duration"], v["id"]
    if primary:
        return primary["lines"], primary["duration"], primary["id"]
    if synced:
        # the version whose length matches what is playing (not a remix / live cut),
        # by the same artist, with the same name
        want_t = norm(clean_title(title))
        def score(r):
            d = abs(float(r.get("duration") or 0) - track["duration"]) if track["duration"] else 0
            miss_a = 0 if same_artist(r) else 8
            miss_t = 0 if norm(r.get("trackName")) == want_t else 3
            odd = 6 if re.search(r"\b(remix|live|sped|slowed|acoustic|karaoke|instrumental|edit)\b",
                                 (r.get("trackName") or "").lower()) and not re.search(
                                 r"\b(remix|live|sped|slowed|acoustic|edit)\b", title.lower()) else 0
            return d + miss_a + miss_t + odd
        synced.sort(key=score)
        v = as_version(synced[0])
        return v["lines"], v["duration"], v["id"]
    return [], 0.0, None


def lyrics_options(title, artist, duration):
    """Every synced version lrclib has for a song (for "Other lyrics"), with the lines."""
    seen, out = set(), []
    for t in dict.fromkeys([clean_title(title), title]):
        for q in ({"track_name": t, "artist_name": artist}, {"q": f"{t} {artist}"}):
            try:
                results = http_json("https://lrclib.net/api/search?" + urllib.parse.urlencode(q)) or []
            except Exception:
                results = []
            for r in results:
                if not r.get("syncedLyrics") or r.get("id") in seen:
                    continue
                seen.add(r.get("id"))
                out.append(as_version(r))
        if len(out) >= 6:
            break
    if duration:
        out.sort(key=lambda o: abs(o["duration"] - duration))
    return out[:24]


def lyrics_by_id(lid):
    if str(lid).startswith("ytm:"):
        got = ytm_timed(str(lid)[4:])
        return (got[0], 0.0) if got else ([], 0.0)
    data = http_json(f"https://lrclib.net/api/get/{int(lid)}")
    if data and data.get("syncedLyrics"):
        return parse_lrc(data["syncedLyrics"]), float(data.get("duration") or 0)
    return [], 0.0


# ------------------------------------------------- YouTube Music's own lyrics
# YouTube Music has lyrics timed to its own recordings (from Musixmatch), with
# no sign-in. For the song it is playing they are timed to that exact audio;
# for Spotify the official recording on YouTube Music is the same master.
# Music videos only get untimed words there, so those fall back to lrclib.

YTM = "https://music.youtube.com/youtubei/v1/"
YTM_WEB = {"clientName": "WEB_REMIX", "clientVersion": "1.20241204.01.00", "hl": "en"}
YTM_APP = {"clientName": "ANDROID_MUSIC", "clientVersion": "7.21.50", "hl": "en"}
YTM_SONGS = "EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D"   # search filter: songs only
ytm_cache = {}


def ytm_post(ep, body, client):
    data = json.dumps({"context": {"client": client}, **body}).encode()
    req = urllib.request.Request(YTM + ep + "?prettyPrint=false", data=data, headers={
        "Content-Type": "application/json", "Origin": "https://music.youtube.com",
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)"})
    with urllib.request.urlopen(req, timeout=8) as r:
        return json.loads(r.read().decode("utf-8"))


def ytm_walk(o, key):
    if isinstance(o, dict):
        for k, v in o.items():
            if k == key:
                yield v
            yield from ytm_walk(v, key)
    elif isinstance(o, list):
        for v in o:
            yield from ytm_walk(v, key)


def loose(s):
    """Lower case, no accents, letters and digits only (works for Spanish titles too)."""
    s = unicodedata.normalize("NFKD", (s or "").casefold())
    s = "".join(c for c in s if not unicodedata.combining(c))
    return re.sub(r"[\W_]+", " ", s).strip()


def same_song(a_title, a_artist, b_title, b_artist):
    ta, tb = loose(clean_title(a_title)), loose(clean_title(b_title))
    if not ta or not tb or not (ta == tb or ta in tb or tb in ta):
        return False
    aa, ab = loose(a_artist), loose(b_artist)
    if not aa or not ab:
        return True
    wa, wb = set(aa.split()), set(ab.split())
    return bool(wa & wb)


def run_text(col):
    return "".join(r.get("text", "") for r in (col.get("text") or {}).get("runs", []))


def ytm_timed(video_id):
    """YouTube Music's lyrics for one of its tracks, if they are timed: lines, title, artist."""
    if video_id in ytm_cache:
        return ytm_cache[video_id]
    out = None
    n = ytm_post("next", {"videoId": video_id, "isAudioOnly": True}, YTM_WEB)
    title = artist = ""
    for r in ytm_walk(n, "playlistPanelVideoRenderer"):
        if r.get("videoId") == video_id:
            title = "".join(x.get("text", "") for x in r.get("title", {}).get("runs", []))
            artist = "".join(x.get("text", "") for x in r.get("shortBylineText", {}).get("runs", []))
            break
    bid = next((b for b in ytm_walk(n, "browseId") if str(b).startswith("MPLY")), None)
    if bid:
        b = ytm_post("browse", {"browseId": bid}, YTM_APP)
        timed = next(ytm_walk(b, "timedLyricsData"), None) or []
        lines = []
        for l in timed:
            cr = l.get("cueRange") or {}
            if "startTimeMilliseconds" not in cr:
                continue
            text = (l.get("lyricLine") or "").strip()
            if text in ("♪", "♫", "♬"):
                text = ""
            lines.append({"t": int(cr["startTimeMilliseconds"]) / 1000, "text": text,
                          "e": int(cr.get("endTimeMilliseconds") or 0) / 1000})
        words = [l for l in lines if l["text"]]
        if len(words) >= 4 and len(lines) >= 0.8 * len(timed):
            lines.sort(key=lambda l: l["t"])
            out = (lines, title, artist)
    ytm_cache[video_id] = out
    return out


def ytm_find(title, artist, duration, tol=2.5):
    """The official recording of a song on YouTube Music: (video id, length)."""
    s = ytm_post("search", {"query": f"{clean_title(title)} {artist}", "params": YTM_SONGS}, YTM_WEB)
    for item in list(ytm_walk(s, "musicResponsiveListItemRenderer"))[:6]:
        cols = [run_text(c.get("musicResponsiveListItemFlexColumnRenderer", {})) for c in item.get("flexColumns", [])]
        if len(cols) < 2:
            continue
        vid = (item.get("playlistItemData") or {}).get("videoId")
        m = re.search(r"(\d+):(\d\d)\s*$", cols[1])
        length = int(m.group(1)) * 60 + int(m.group(2)) if m else 0
        if not vid or not same_song(title, artist, cols[0], cols[1].split(" • ")[0]):
            continue
        if duration and (not length or abs(length - duration) > tol):
            continue   # another cut (radio edit, video, live): its timing would be off
        return vid, length
    return None, 0


def ytm_lyrics(title, artist, duration, video_id=""):
    """(lines, id) from YouTube Music, timed to what is playing, or (None, None)."""
    try:
        if video_id:
            got = ytm_timed(video_id)
            if got and (not got[1] or same_song(title, artist, got[1], got[2] or artist)):
                return got[0], f"ytm:{video_id}"
        if title:
            tol = 1.0 if video_id else 2.5   # a music video must be the song itself
            key = ("find", loose(title), loose(artist), round(duration or 0), tol)
            if key not in ytm_cache:
                ytm_cache[key] = ytm_find(title, artist, duration, tol)
            vid, _ = ytm_cache[key]
            if vid:
                got = ytm_timed(vid)
                if got:
                    return got[0], f"ytm:{vid}"
    except Exception as e:
        log("youtube music lyrics:", e)
    return None, None


def best_lyrics(track, video_id=""):
    """YouTube Music's lyrics timed to this recording when it has them, else lrclib's."""
    lines, lid = ytm_lyrics(track["title"], track["artist"], track["duration"], video_id)
    if lines:
        return lines, 0.0, lid
    return fetch_lyrics_full(track)


async def load_lyrics(track):
    song_len, lid = 0.0, None
    try:
        lines, song_len, lid = await asyncio.to_thread(best_lyrics, track)
    except Exception as e:
        log("lyrics error:", e)
        lines = []
    if state["track"] is not track:
        return  # song changed while we were fetching
    state["lyrics"] = lines
    state["lyrics_meta"] = {"song_duration": song_len, "id": lid}
    log(f"lyrics: {len(lines)} lines ({'YouTube Music' if str(lid).startswith('ytm:') else 'lrclib'})" if lines else "lyrics: none found")
    await broadcast({"type": "lyrics", "lines": lines, "status": "ok" if lines else "none",
                     "song_duration": song_len, "id": lid})


# ------------------------------------------------------------------- search
# Free song search with no keys: Apple's public iTunes Search API gives the
# song info and covers. Picking a song opens Spotify's own search for it, so
# it works with a free Spotify account.

CONFIG_PATH = os.path.join(os.environ.get("LOCALAPPDATA", "."), "Pulse", "config.json")


class SearchError(Exception):
    pass


def forget_old_spotify_keys():
    """Earlier versions saved Spotify developer keys; they're no longer used."""
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            cfg = json.load(f)
        if "spotify" in cfg:
            cfg.pop("spotify")
            with open(CONFIG_PATH, "w", encoding="utf-8") as f:
                json.dump(cfg, f, indent=2)
            log("removed old Spotify keys from config")
    except Exception:
        pass


def song_search(q):
    url = "https://itunes.apple.com/search?" + urllib.parse.urlencode(
        {"term": q, "media": "music", "entity": "song", "limit": 25})
    try:
        j = http_json(url) or {}
    except urllib.error.HTTPError as e:
        raise SearchError(f"Search failed (HTTP {e.code}). Try again in a moment.")
    except urllib.error.URLError:
        raise SearchError("Couldn't reach the search service. Check your internet connection.")

    results, seen = [], set()
    for t in j.get("results") or []:
        title, artist = t.get("trackName") or "", t.get("artistName") or ""
        if not title or (title.lower(), artist.lower()) in seen:
            continue
        seen.add((title.lower(), artist.lower()))
        art = t.get("artworkUrl100")
        if art:
            art = art.replace("100x100bb", "200x200bb")
        results.append(song_item(t))
    return results


def big_art(t, size=600):
    art = t.get("artworkUrl100") or t.get("artworkUrl60")
    return art.replace("100x100bb", f"{size}x{size}bb").replace("60x60bb", f"{size}x{size}bb") if art else None


def song_item(t):
    return {
        "title": t.get("trackName") or "",
        "artist": t.get("artistName") or "",
        "album": t.get("collectionName") or "",
        "art": big_art(t, 200),
        "duration": (t.get("trackTimeMillis") or 0) / 1000,
        "explicit": t.get("trackExplicitness") == "explicit",
        "artistId": t.get("artistId"),
        "albumId": t.get("collectionId"),
    }


def album_item(t):
    return {
        "id": t.get("collectionId"),
        "title": t.get("collectionName") or "",
        "artist": t.get("artistName") or "",
        "art": big_art(t, 400),
        "year": (t.get("releaseDate") or "")[:4],
        "tracks": t.get("trackCount") or 0,
        "explicit": t.get("collectionExplicitness") == "explicit",
    }


def lookup(params):
    try:
        return (http_json("https://itunes.apple.com/lookup?" + urllib.parse.urlencode(params)) or {}).get("results") or []
    except Exception as e:
        log("lookup error:", e)
        return []


def artists_for(q, songs):
    """Artists whose name matches the search, pictured by their newest cover."""
    ql = q.lower()
    out, seen = [], set()
    for sng in songs:
        for name in [sng["artist"]]:
            if not sng.get("artistId") or sng["artistId"] in seen:
                continue
            if ("," in name or " & " in name) and name.lower() != ql:
                continue
            if name.lower() in ql or ql in name.lower():
                seen.add(sng["artistId"])
                out.append({"id": sng["artistId"], "name": name, "art": sng["art"]})
    return out[:6]


def artist_page(artist_id):
    songs = lookup({"id": artist_id, "entity": "song", "limit": 50})
    albums = lookup({"id": artist_id, "entity": "album", "limit": 60})
    name = next((r.get("artistName") for r in songs + albums if r.get("artistName")), "")
    top, seen = [], set()
    for t in songs:
        if t.get("wrapperType") != "track" or not t.get("trackName"):
            continue
        key = clean_title(t["trackName"]).lower()
        if key in seen:
            continue
        seen.add(key)
        top.append(song_item(t))
    top.sort(key=lambda x: x["artist"].lower() != name.lower())  # their own songs before features
    albs, seen = [], set()
    for t in albums:
        if t.get("wrapperType") != "collection" or not t.get("collectionName"):
            continue
        key = re.sub(r"\s*[\(\[].*?[\)\]]", "", t["collectionName"]).lower()
        if key in seen:
            continue
        seen.add(key)
        albs.append(album_item(t))
    albs.sort(key=lambda a: a["year"], reverse=True)
    art = albs[0]["art"] if albs else (top[0]["art"] if top else None)
    return {"type": "artist", "id": artist_id, "name": name, "art": art, "songs": top[:20], "albums": albs[:24]}


def album_page(album_id):
    rows = lookup({"id": album_id, "entity": "song", "limit": 100})
    info = next((r for r in rows if r.get("wrapperType") == "collection"), {})
    songs = [song_item(t) for t in rows if t.get("wrapperType") == "track"]
    return {"type": "album", **album_item(info), "id": album_id, "songs": songs}


def open_in_spotify(title, artist):
    query = " ".join(x for x in [(artist or "").strip(), clean_title((title or "").strip())] if x)[:200]
    if not query:
        raise SearchError("Nothing to search for.")
    uri = "spotify:search:" + urllib.parse.quote(query, safe="")
    if not re.fullmatch(r"spotify:search:[A-Za-z0-9%._~-]{1,800}", uri):
        raise SearchError("Couldn't build a Spotify link for that song.")
    os.startfile(uri)  # Windows hands spotify: links to the Spotify app


# ---------------------------------------------------------------------- beat

def audio_thread(loop):
    import pyaudiowpatch as pyaudio

    while True:
        p = stream = None
        try:
            p = pyaudio.PyAudio()
            dev = p.get_default_wasapi_loopback()
            ch = int(dev["maxInputChannels"])
            rate = int(dev["defaultSampleRate"])
            chunk = 1024
            stream = p.open(format=pyaudio.paFloat32, channels=ch, rate=rate,
                            input=True, input_device_index=dev["index"],
                            frames_per_buffer=chunk)
            log(f"listening to: {dev['name']}")
            window = np.hanning(chunk)
            freqs = np.fft.rfftfreq(chunk, 1 / rate)
            bass_band = (freqs >= 20) & (freqs <= 150)
            mid_band = (freqs > 150) & (freqs <= 2000)
            voice_band = (freqs >= 250) & (freqs <= 4000)
            sing_band = (freqs >= 200) & (freqs <= 3500)
            peak, avg = 1e-6, 0.0
            # vocal onsets: a sudden rise in the voice range (spectral flux), so
            # each lyric word can land on the moment it is actually sung
            prev_v = None
            flux_avg, last_onset = 0.0, 0.0
            while True:
                data = stream.read(chunk, exception_on_overflow=False)
                heard_at = time.time()
                x = np.frombuffer(data, dtype=np.float32)
                side = None
                if ch > 1:
                    st = x.reshape(-1, ch)
                    x = st.mean(axis=1)
                    side = (st[:, 0] - st[:, 1]) * 0.5
                if len(x) < chunk:
                    continue
                if ear:
                    ear.hear(x, rate, heard_at)
                spec = np.abs(np.fft.rfft(x * window))
                # the lead voice sits in the middle of the mix: take away what is
                # different between left and right (wide guitars, pads, reverb)
                if side is not None and len(side) == chunk:
                    sspec = np.abs(np.fft.rfft(side * window))
                    centre = np.maximum(spec - sspec, 0.0)
                else:
                    sspec, centre = None, spec
                bass = float(spec[bass_band].mean())
                mids = float(spec[mid_band].mean())
                peak = max(bass, peak * 0.996)
                level = min(1.0, bass / peak) if peak > 1e-3 else 0.0
                beat = bass > avg * 1.45 and bass > peak * 0.35
                avg = avg * 0.9 + bass * 0.1
                v = np.log1p(centre[voice_band] * 50)
                flux = float(np.maximum(v - prev_v, 0).mean()) if prev_v is not None else 0.0
                prev_v = v
                now_s = time.time()
                onset = flux > flux_avg * 1.7 and flux > 0.02 and now_s - last_onset > 0.09
                if onset:
                    last_onset = now_s
                flux_avg = flux_avg * 0.95 + flux * 0.05
                # how much singing there is right now: the centred, tonal share of the voice range
                rms = float(np.sqrt(np.mean(x * x)))
                vp = 0.0
                if rms > 0.002:
                    c2 = centre[sing_band] ** 2 + 1e-12
                    tot = float((spec[sing_band] ** 2).sum()) + (float((sspec[sing_band] ** 2).sum()) if sspec is not None else 0.0) + 1e-9
                    tonal = 1.0 - float(np.exp(np.mean(np.log(c2))) / np.mean(c2))
                    vp = float(c2.sum()) / tot * tonal
                # "e": loudness of this slice and when it was heard (lines a music video up with the song)
                msg = {"type": "beat", "level": round(level, 3), "beat": beat,
                       "mids": round(min(1.0, mids / (peak + 1e-6)), 3),
                       "e": round(rms, 5), "ts": round(time.time() * 1000),
                       "v": onset, "vf": round(min(1.0, flux / (flux_avg * 3 + 1e-6)), 3), "vp": round(vp, 3)}
                asyncio.run_coroutine_threadsafe(broadcast(msg), loop)
        except Exception as e:
            log("audio error (retrying):", e)
            time.sleep(2)
        finally:
            try:
                if stream:
                    stream.close()
                if p:
                    p.terminate()
            except Exception:
                pass


# ----------------------------------------------------------------- websocket

async def handler(ws):
    clients.add(ws)
    try:
        await ws.send(json.dumps({"type": "track", "track": state["track"]}))
        await ws.send(json.dumps({"type": "options", **options}))
        if state["lyrics"] is not None:
            await ws.send(json.dumps({"type": "lyrics", "lines": state["lyrics"],
                                      "status": "ok" if state["lyrics"] else "none",
                                      **(state.get("lyrics_meta") or {})}))
        if state.get("out"):
            await ws.send(json.dumps({"type": "audio_out", **state["out"]}))
        async for raw in ws:
            try:
                msg = json.loads(raw)
                cmd = msg.get("cmd")
            except Exception:
                continue
            if cmd in ("search", "open_spotify", "artist", "album"):
                await handle_search(ws, cmd, msg)
                continue
            if cmd == "lyrics_for":
                asyncio.create_task(lyrics_for(ws, msg))
                continue
            if cmd in ("lyrics_options", "lyrics_pick"):
                asyncio.create_task(other_lyrics(ws, msg))
                continue
            if cmd and cmd.startswith("words_"):
                try:
                    word_command(cmd, msg)
                except Exception as e:
                    log("word timing:", e)
                continue
            if cmd == "set_option":
                key, value = msg.get("key"), msg.get("value")
                if key in options:
                    options[key] = bool(value)
                    cfg = read_config()
                    cfg[key] = bool(value)
                    write_config(cfg)
                    log(f"option {key} = {options[key]}")
                await ws.send(json.dumps({"type": "options", **options}))
                continue
            if cmd == "volume":
                result = await asyncio.to_thread(set_app_volume, current_session, msg.get("level"))
                await ws.send(json.dumps({"type": "volume", **result}))
                continue
            if cmd == "get_volume":
                result = await asyncio.to_thread(set_app_volume, current_session, None)
                await ws.send(json.dumps({"type": "volume", **result}))
                continue
            s = current_session
            if not s:
                continue
            try:
                if cmd == "toggle":
                    await s.try_toggle_play_pause_async()
                elif cmd == "next":
                    await s.try_skip_next_async()
                elif cmd == "prev":
                    await s.try_skip_previous_async()
                elif cmd == "seek":
                    # position in seconds -> Windows' 100-nanosecond ticks
                    await s.try_change_playback_position_async(int(max(0.0, float(msg.get("position", 0))) * 10_000_000))
            except Exception as e:
                log("control error:", e)
    finally:
        clients.discard(ws)


def word_command(cmd, msg):
    """Exact word timing: the switch, its model, and what the screen is playing."""
    if cmd == "words_at":
        ear.at(msg)
    elif cmd == "words_song":
        ear.listen(msg)
    elif cmd == "words_on":
        ear.switch(msg.get("on"))
    elif cmd == "words_get":
        ear.fetch()
    elif cmd == "words_remove":
        ear.remove()


def read_config():
    try:
        with open(CONFIG_PATH, "r", encoding="utf-8") as f:
            return json.load(f)
    except Exception:
        return {}


def write_config(cfg):
    try:
        os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
        with open(CONFIG_PATH, "w", encoding="utf-8") as f:
            json.dump(cfg, f, indent=2)
    except Exception as e:
        log("could not save settings:", e)


def set_app_volume(session, level):
    """Set (or just read, when level is None) the Windows volume of the app
    that's playing outside Pulse, e.g. Spotify. Only that app changes."""
    try:
        import comtypes
        comtypes.CoInitialize()
    except Exception:
        comtypes = None
    try:
        from pycaw.pycaw import AudioUtilities
        app_id = ""
        try:
            app_id = (session.source_app_user_model_id or "").lower() if session else ""
        except Exception:
            pass
        if not app_id:
            return {"ok": False, "message": "Nothing is playing in another app."}
        key = app_id.replace(".exe", "")
        matches = []
        for s in AudioUtilities.GetAllSessions():
            try:
                name = s.Process.name().lower().replace(".exe", "") if s.Process else ""
            except Exception:
                name = ""
            if name and (name == key or name in key or key in name):
                matches.append(s)
        if not matches:
            return {"ok": False, "message": "Couldn't find that app's volume."}
        if level is not None:
            lv = max(0.0, min(1.0, float(level)))
            for m in matches:
                m.SimpleAudioVolume.SetMasterVolume(lv, None)
        return {"ok": True, "level": round(matches[0].SimpleAudioVolume.GetMasterVolume(), 3),
                "app": matches[0].Process.name()}
    except Exception as e:
        log("volume error:", e)
        return {"ok": False, "message": "Couldn't change the volume."}
    finally:
        if comtypes:
            try:
                comtypes.CoUninitialize()
            except Exception:
                pass


async def lyrics_for(ws, msg):
    """Lyrics for a song playing inside Pulse (YouTube Music / SoundCloud)."""
    track = {
        "title": str(msg.get("title") or "")[:300],
        "artist": str(msg.get("artist") or "")[:300],
        "album": str(msg.get("album") or "")[:300],
        "duration": float(msg.get("duration") or 0),
    }
    lines, song_len, lid = [], 0.0, None
    if track["title"]:
        try:
            vid = re.sub(r"[^A-Za-z0-9_-]", "", str(msg.get("videoId") or ""))[:20]
            lines, song_len, lid = await asyncio.to_thread(best_lyrics, track, vid)
        except Exception as e:
            log("lyrics error:", e)
    try:
        await ws.send(json.dumps({"type": "lyrics_for", "title": track["title"],
                                  "artist": track["artist"], "lines": lines, "song_duration": song_len,
                                  "id": lid, "status": "ok" if lines else "none",
                                  "videoId": str(msg.get("videoId") or "")}))
    except Exception:
        pass


async def other_lyrics(ws, msg):
    """The list of versions, or one chosen version, for "Other lyrics"."""
    title, artist = str(msg.get("title") or "")[:300], str(msg.get("artist") or "")[:300]
    try:
        if msg.get("cmd") == "lyrics_options":
            dur = float(msg.get("duration") or 0)
            vid = re.sub(r"[^A-Za-z0-9_-]", "", str(msg.get("videoId") or ""))[:20]
            opts = await asyncio.to_thread(lyrics_options, title, artist, dur)
            ylines, yid = await asyncio.to_thread(ytm_lyrics, title, artist, dur, vid)
            if ylines:
                opts.insert(0, {"id": yid, "lines": ylines, "duration": dur, "name": title, "artist": artist,
                                "album": "YouTube Music · timed to this recording"})
            await ws.send(json.dumps({"type": "lyrics_options", "title": title, "artist": artist, "options": opts}))
        else:
            lines, song_len = await asyncio.to_thread(lyrics_by_id, msg.get("id") or 0)
            await ws.send(json.dumps({"type": "lyrics_pick", "title": title, "artist": artist, "id": msg.get("id"),
                                      "lines": lines, "song_duration": song_len, "status": "ok" if lines else "none"}))
    except Exception as e:
        log("other lyrics error:", e)
        try:
            await ws.send(json.dumps({"type": "lyrics_options", "title": title, "artist": artist, "options": [], "error": True}))
        except Exception:
            pass


def output_device():
    """Name of the speakers/headphones in use, and whether they are Bluetooth
    (Bluetooth adds about a fifth of a second before you hear the sound)."""
    try:
        import comtypes
        comtypes.CoInitialize()
    except Exception:
        comtypes = None
    try:
        from pycaw.pycaw import AudioUtilities
        dev = AudioUtilities.GetSpeakers()
        props = getattr(dev, "properties", None) or {}
        blob = " ".join(str(v) for v in props.values()).upper()
        return {"name": getattr(dev, "FriendlyName", "") or "", "bt": "BTH" in blob or "BLUETOOTH" in blob}
    except Exception:
        return {"name": "", "bt": False}
    finally:
        if comtypes:
            try:
                comtypes.CoUninitialize()
            except Exception:
                pass


async def handle_search(ws, cmd, msg):
    try:
        if cmd == "search":
            q = (msg.get("q") or "").strip()[:200]
            results = await asyncio.to_thread(song_search, q) if q else []
            await ws.send(json.dumps({"type": "search", "q": q, "results": results,
                                      "artists": artists_for(q, results)}))
        elif cmd == "artist":
            page = await asyncio.to_thread(artist_page, int(msg.get("id") or 0))
            await ws.send(json.dumps(page))
        elif cmd == "album":
            page = await asyncio.to_thread(album_page, int(msg.get("id") or 0))
            await ws.send(json.dumps(page))
        elif cmd == "open_spotify":
            await asyncio.to_thread(open_in_spotify, msg.get("title"), msg.get("artist"))
            await ws.send(json.dumps({"type": "opened"}))
    except SearchError as e:
        await ws.send(json.dumps({"type": "search_error", "message": str(e)}))
    except Exception as e:
        log("search error:", e)
        await ws.send(json.dumps({"type": "search_error", "message": "Something went wrong with search."}))


ear = None


async def main():
    global ear
    loop = asyncio.get_running_loop()
    ear = Ear(os.environ.get("PULSE_WORDS") or os.path.join(os.path.dirname(CONFIG_PATH), "words"),
              lambda m: asyncio.run_coroutine_threadsafe(broadcast(m), loop), log)
    forget_old_spotify_keys()
    options["follow_videos"] = bool(read_config().get("follow_videos", False))
    threading.Thread(target=audio_thread, args=(loop,), daemon=True).start()
    async with websockets.serve(handler, HOST, PORT):
        log(f"ready on ws://{HOST}:{PORT}")
        await media_loop()


if __name__ == "__main__":
    asyncio.run(main())
