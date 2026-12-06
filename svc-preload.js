// Runs before YouTube Music / SoundCloud / Google sign-in pages load.
// On Google's sign-in page, hide the Chrome-only browser details so the page
// matches the Firefox name Pulse gives there.
const { contextBridge } = require('electron');

if (location.hostname === 'accounts.google.com') {
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        try { Object.defineProperty(Navigator.prototype, 'userAgentData', { get: () => undefined, configurable: true }); } catch {}
        try { delete window.chrome; } catch {}
        try { Object.defineProperty(window, 'chrome', { get: () => undefined, configurable: true }); } catch {}
      },
    });
  } catch { /* older Electron: nothing to do */ }
}

// On the music sites: install Pulse's media hook before the site's own code,
// so its volume lock holds from the very first song (see HOOK_MEDIA in main.js).
if (/(^|\.)music\.youtube\.com$|(^|\.)soundcloud\.com$/.test(location.hostname)) {
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        if (window.__pulseHooked) return;
        window.__pulseHooked = true;
        const vol = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'volume');
        const play = HTMLMediaElement.prototype.play;
        HTMLMediaElement.prototype.play = function () {
          window.__pulseMedia = this;
          if (window.__pulseVol != null) vol.set.call(this, window.__pulseVol);
          return play.apply(this, arguments);
        };
        Object.defineProperty(HTMLMediaElement.prototype, 'volume', {
          configurable: true, enumerable: true,
          get() { return vol.get.call(this); },
          set(v) { vol.set.call(this, window.__pulseVol != null ? window.__pulseVol : v); },
        });
      },
    });
  } catch { /* the dom-ready hook in main.js covers it */ }
}
