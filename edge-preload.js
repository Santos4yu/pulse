const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('edge', {
  onConfig: (fn) => ipcRenderer.on('edge:config', (_e, c) => fn(c)),
  onFrame: (fn) => ipcRenderer.on('edge:frame', (_e, f) => fn(f)),
});
