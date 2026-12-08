// The update screen only hears what the launcher is doing and can press its buttons.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('boot', {
  on: (fn) => ipcRenderer.on('boot', (_e, s) => fn(s)),
  act: (a) => ipcRenderer.send('boot:act', String(a)),
});
