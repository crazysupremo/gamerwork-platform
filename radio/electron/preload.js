'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nx', {
  onGame: (fn) => ipcRenderer.on('nx:game', (_e, s) => fn(s)),
  onStatus: (fn) => ipcRenderer.on('nx:status', (_e, s) => fn(s)),
  onPtt: (fn) => ipcRenderer.on('nx:ptt', (_e, kind, down) => fn(kind, down)),
  // tela de conexão
  openServer: () => ipcRenderer.send('nx:open-server'),
  retry: () => ipcRenderer.send('nx:retry'),
  setServer: (url) => ipcRenderer.invoke('nx:set-server', url),
});
