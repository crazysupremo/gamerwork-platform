'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('nx', {
  onGame: (fn) => ipcRenderer.on('nx:game', (_e, s) => fn(s)),
  onStatus: (fn) => ipcRenderer.on('nx:status', (_e, s) => fn(s)),
  onPtt: (fn) => ipcRenderer.on('nx:ptt', (_e, kind, down) => fn(kind, down)),
  globalKeys: ipcRenderer.sendSync('nx:global-keys'),
  // símbolo por cima do jogo
  overlayState: (s) => ipcRenderer.send('nx:overlay-state', s),
  overlayEnabled: (v) => ipcRenderer.send('nx:overlay-enabled', v),
  onCommand: (fn) => ipcRenderer.on('nx:command', (_e, c) => fn(c)),
  // atualização do programa
  onUpdate: (fn) => ipcRenderer.on('nx:update', (_e, v) => fn(v)),
  // mod do Arma 3
  onMod: (fn) => ipcRenderer.on('nx:mod', (_e, st) => fn(st)),
  installMod: () => ipcRenderer.send('nx:install-mod'),
  // tela de conexão
  openServer: () => ipcRenderer.send('nx:open-server'),
  retry: () => ipcRenderer.send('nx:retry'),
  setServer: (url) => ipcRenderer.invoke('nx:set-server', url),
});
