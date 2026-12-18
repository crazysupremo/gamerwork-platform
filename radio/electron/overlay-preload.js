'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('ov', {
  onState: (fn) => ipcRenderer.on('ov:state', (_e, s, open) => fn(s, open)),
  open: (v) => ipcRenderer.send('ov:open', v),
  command: (c) => ipcRenderer.send('ov:command', c),
  main: () => ipcRenderer.send('ov:main'),
  move: (dx, dy, done) => ipcRenderer.send('ov:move', dx, dy, done),
});
