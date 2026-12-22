# Pulse

A Windows music player with beat-reactive light, a big clock, a coverflow of your
songs, big synced lyrics and a glass pill player. It plays through the services you
already use. No keys, no daily limits.

| Source | How it plays |
|---|---|
| YouTube Music | Inside Pulse (sign in once with the window button) |
| SoundCloud | Inside Pulse |
| Spotify | Opens the song in the Spotify app |
| Apple Music, Amazon Music, any other app | Pulse follows whatever is playing |

## Install
Download **Pulse-Setup-x.y.z.exe** from the latest release on this page's Releases tab
and run it. It installs for your user only (no admin), adds Desktop and Start menu
shortcuts, and starts Pulse. Windows may show "Windows protected your PC" because the
app isn't code-signed: click **More info**, then **Run anyway**.

After that Pulse **updates itself**, downloading only the files that changed (usually
a megabyte or two, not the whole installer). Opening Pulse shows its update screen for
a moment while it checks; if there's a new release it installs it right there, with a
progress bar and what's new, then starts Pulse. While Pulse is open it checks every few
hours and offers **Settings → Restart to update**. If a new version ever fails to start,
Pulse goes back to the previous one by itself. (A release that needs a newer Electron
comes as the full installer instead, downloaded in the background.)

## Use
- Source button (left of the player): choose YouTube Music, SoundCloud or Spotify.
- 🔍 Search (`Ctrl+K`): pick a song and it plays on that source.
- Window button: opens the service's own page (sign in, playlists, library).
- `Space` play/pause · `Ctrl+→` next · `Ctrl+←` previous · `L` big lyrics · `F11` full screen
- Settings (gear): start with Windows, clear Continue Playing.

### Exact word timing
Synced lyrics only say when each *line* starts. With **Settings → Lyrics → Exact word timing** on,
Pulse listens while a song plays and finds when each word is sung. The first play lines the song up,
and from the next play every word is known from the start. It needs one 367 MB download (a speech
model) and about 1 GB of memory while it is learning a song. Everything runs on your PC: the sound
is scored and thrown away, only the word times are kept. Very loud or heavily layered songs can be
too hard to follow; those keep the usual timing.

## Develop
```
npm start        # run from source (needs the Python env, see Start Pulse.cmd)
npm run dist     # build the installer into dist\
npm run release  # build it and publish a GitHub release (installed copies update to it)
```

```
launcher/          what Pulse.exe starts first: file-by-file updates, the update screen,
                   then the newest working copy of Pulse (versions in %LOCALAPPDATA%\Pulse\versions)
main.js            window, built-in YouTube Music / SoundCloud pages, starts the helper
helper/server.py   reads what other apps play (Windows media API), hears the beat,
                   gets synced lyrics (lrclib.net), song search (Apple's free catalog)
helper/ear.py      exact word timing: hands over the sound, keeps the word times, fetches the model
helper/words.py    the matcher (own process): finds when each word of the lyrics is sung
renderer/          the screen (HTML/CSS/JS)
                   scenes.js draws the full-screen lyric styles (Mix, Drift, Giant, Page) on the graphics card
scripts/build.js   builds pulse-helper.exe (PyInstaller), packs Pulse into core.asar, builds the
                   installer (electron-builder); on release uploads only the changed files
scripts/delta.js   file lists with hashes, and the release's pulse-manifest.json
```

## Speech model

Exact word timing uses Meta's [Omnilingual ASR](https://github.com/facebookresearch/omnilingual-asr)
CTC 300M model (Apache-2.0), in the 8-bit ONNX version published as
[SajayR/omniasr-ctc-300m-forced-aligner](https://huggingface.co/SajayR/omniasr-ctc-300m-forced-aligner).
It is not part of Pulse's download; Pulse fetches that exact version and checks it when you turn the feature on.

## Fonts

The lyric styles use free fonts bundled in `renderer/fonts` (Montserrat, Baloo 2, Playfair Display, Anton, Bebas Neue, VT323, Silkscreen, Patrick Hand, Bangers, Rubik Mono One), all under the SIL Open Font License; each licence is next to its font.
