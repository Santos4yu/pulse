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

After that Pulse **updates itself**: it checks for a new release at launch and every
few hours, downloads it in the background, and installs it when you close Pulse (or
right away with **Settings → Restart to update**).

## Use
- Source button (left of the player): choose YouTube Music, SoundCloud or Spotify.
- ðŸ” Search (`Ctrl+K`): pick a song and it plays on that source.
- Window button: opens the service's own page (sign in, playlists, library).
- `Space` play/pause · `Ctrl+→` next · `Ctrl+←` previous · `L` big lyrics · `F11` full screen
- Settings (gear): start with Windows, clear Continue Playing.

## Develop
```
npm start        # run from source (needs the Python env, see Start Pulse.cmd)
npm run dist     # build the installer into dist\
npm run release  # build it and publish a GitHub release (installed copies update to it)
```

```
main.js            window, built-in YouTube Music / SoundCloud pages, starts the helper
helper/server.py   reads what other apps play (Windows media API), hears the beat,
                   gets synced lyrics (lrclib.net), song search (Apple's free catalog)
renderer/          the screen (HTML/CSS/JS)
scripts/build.js   builds pulse-helper.exe (PyInstaller) + the installer (electron-builder)
```

## Fonts

The lyric styles use free fonts bundled in `renderer/fonts` (Montserrat, Baloo 2, Playfair Display, Anton, Bebas Neue, VT323, Silkscreen, Patrick Hand, Bangers, Rubik Mono One), all under the SIL Open Font License; each licence is next to its font.
