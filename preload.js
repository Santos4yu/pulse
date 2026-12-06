const { contextBridge, ipcRenderer } = require('electron');

const portArg = process.argv.find((a) => a.startsWith('--pulse-port='));

contextBridge.exposeInMainWorld('pulse', {
  port: portArg ? Number(portArg.split('=')[1]) : 8765,
  window: (action) => ipcRenderer.send('window', action), // minimize | maximize | close | fullscreen
  onMaximized: (fn) => ipcRenderer.on('maximized', (_e, v) => fn(v)),

  // built-in services (ytmusic | soundcloud)
  svc: {
    open: (id) => ipcRenderer.invoke('svc:open', id),
    show: (id, rect) => ipcRenderer.invoke('svc:show', id, rect),
    hide: () => ipcRenderer.invoke('svc:hide'),
    background: (id) => ipcRenderer.invoke('svc:background', id),
    play: (id, query) => ipcRenderer.invoke('svc:play', id, query),
    control: (id, cmd) => ipcRenderer.invoke('svc:control', id, cmd),
    seek: (id, seconds) => ipcRenderer.invoke('svc:seek', id, seconds),
    volume: (id, level) => ipcRenderer.invoke('svc:volume', id, level),
    queuePlay: (id, index) => ipcRenderer.invoke('svc:queuePlay', id, index),
    bestQuality: (on) => ipcRenderer.send('svc:bestQuality', on),
    onQuality: (fn) => ipcRenderer.on('svc:quality', (_e, q) => fn(q)),
    onQueue: (fn) => ipcRenderer.on('svc:queue', (_e, q) => fn(q)),
    onState: (fn) => ipcRenderer.on('svc:state', (_e, s) => fn(s)),
    preferVideo: (on) => ipcRenderer.send('svc:preferVideo', on),
    onCompanion: (fn) => ipcRenderer.on('svc:companion', (_e, s) => fn(s)),
  },
  // a muted music video that plays along with another app's song
  companion: {
    start: (song) => ipcRenderer.invoke('companion:start', song),
    follow: (pos, playing) => ipcRenderer.invoke('companion:follow', pos, playing),
    stop: () => ipcRenderer.invoke('companion:stop'),
    envelope: (since) => ipcRenderer.invoke('companion:envelope', since),
    nudge: (d) => ipcRenderer.invoke('companion:nudge', d),
  },
  // YouTube Music's own catalogue
  yt: {
    search: (q) => ipcRenderer.invoke('yt:search', q),
    browse: (id) => ipcRenderer.invoke('yt:browse', id),
    play: (endpoint) => ipcRenderer.invoke('yt:play', endpoint),
    library: (fn, ...args) => ipcRenderer.invoke('yt:library', fn, args),
  },

  login: {
    get: () => ipcRenderer.invoke('login:get'),
    set: (on) => ipcRenderer.invoke('login:set', on),
  },
  info: () => ipcRenderer.invoke('app:info'),
  update: {
    get: () => ipcRenderer.invoke('update:get'),
    check: () => ipcRenderer.invoke('update:check'),
    install: () => ipcRenderer.invoke('update:install'),
    on: (fn) => ipcRenderer.on('update', (_e, u) => fn(u)),
  },

  edge: {
    config: (c) => ipcRenderer.send('edge:config', c),
    frame: (f) => ipcRenderer.send('edge:frame', f),
    displays: () => ipcRenderer.invoke('edge:displays'),
  },
  artData: (url) => ipcRenderer.invoke('art:data', url),
  setIcon: (dataUrl, tip, playing) => ipcRenderer.send('icon', dataUrl, tip, playing),
  onTray: (fn) => ipcRenderer.on('tray', (_e, a) => fn(a)),
  googleSignIn: () => ipcRenderer.invoke('google:signin'),
  onToast: (fn) => ipcRenderer.on('toast', (_e, text, ms) => fn(text, ms)),
});
