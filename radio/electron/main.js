'use strict';
/**
 * App desktop NEXT RADIO.
 *  - abre a interface do servidor; se o servidor não responde, mostra uma tela de conexão (nunca janela em branco)
 *  - se o endereço é deste computador e não há servidor no ar, liga o servidor embutido (dá para testar sem mais nada)
 *  - liga SOZINHO a ponte com o Arma 3 (lê o .rpt escrito pelo mod @NextRadio)
 *  - teclas de falar GLOBAIS (funcionam com o jogo em primeiro plano), via uiohook-napi
 */
const { app, BrowserWindow, Menu, ipcMain, net, session, shell, systemPreferences } = require('electron');
const fs = require('fs');
const path = require('path');
const { RptTail } = require('../bridge/rpt-tail');

const DEFAULT_URL = 'http://localhost:3100';
const OFFLINE = path.join(__dirname, 'offline.html');
const userConfig = () => path.join(app.getPath('userData'), 'config.json');

/** Aceita "radio.site.com", "1.2.3.4:3100" ou o endereço completo. Devolve null se não for http(s). */
function normalizeUrl(text) {
  let t = String(text || '').trim();
  if (!t) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) t = `http://${t}`;
  try { const u = new URL(t); return /^https?:$/.test(u.protocol) ? u.href : null; } catch (_) { return null; }
}

// Endereço do servidor, em ordem: variável de ambiente > escolhido pelo usuário > config.json que vem no instalador.
function serverUrl() {
  const fromEnv = normalizeUrl(process.env.NEXTRADIO_URL);
  if (fromEnv) return fromEnv;
  for (const file of [userConfig(), path.join(__dirname, 'config.json')]) {
    try { const u = normalizeUrl(JSON.parse(fs.readFileSync(file, 'utf8')).url); if (u) return u; } catch (_) { /* tenta o próximo */ }
  }
  return DEFAULT_URL;
}

const SERVER = serverUrl();
const ORIGIN = new URL(SERVER).origin;
// Sem HTTPS o Chromium esconde o microfone. Aqui só vale para o servidor que o usuário escolheu.
if (ORIGIN.startsWith('http:')) app.commandLine.appendSwitch('unsafely-treat-insecure-origin-as-secure', ORIGIN);

// mesmas teclas padrão do cliente web
const PTT = { V: 'voice', C: 'chan', B: 'radio0', N: 'radio1' };

let win = null;
let armaStatus = null;
const send = (channel, ...args) => { if (win && !win.isDestroyed()) win.webContents.send(channel, ...args); };
const showOffline = (reason) => { if (win && !win.isDestroyed()) win.loadFile(OFFLINE, { query: { url: SERVER, reason } }); };
let slowTimer = null;
function openServer() {
  if (!win || win.isDestroyed()) return;
  clearTimeout(slowTimer); // endereço que nunca responde: não deixa a janela em branco esperando o sistema desistir
  slowTimer = setTimeout(() => showOffline('tempo esgotado'), 10000);
  win.loadURL(SERVER).catch(() => { /* did-fail-load trata */ });
}

/** Servidor embutido: só para endereço local, só neste computador. Porta ocupada = já existe um rodando. */
function startLocalServer() {
  const u = new URL(SERVER);
  if (u.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(u.hostname)) return Promise.resolve();
  return new Promise((done) => {
    const { server } = require('../server/index.js');
    server.once('error', (err) => { if (err.code !== 'EADDRINUSE') console.warn('servidor local:', err.message); done(); });
    server.listen(Number(u.port) || 80, '127.0.0.1', done);
  });
}

function createWindow() {
  win = new BrowserWindow({
    width: 1100, height: 720, minWidth: 420, minHeight: 480, backgroundColor: '#0b0d16', title: 'NEXT RADIO',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, // continua respondendo com o jogo na frente
    },
  });
  win.setMenuBarVisibility(false);
  const wc = win.webContents;
  wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) showOffline(desc); // -3 = navegação cancelada
  });
  wc.on('did-navigate', () => clearTimeout(slowTimer)); // o servidor respondeu
  wc.on('did-finish-load', () => { if (armaStatus) send('nx:status', armaStatus); }); // vale também ao recarregar
  wc.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!url.startsWith('file:') && new URL(url).origin !== ORIGIN) e.preventDefault(); });
  win.on('closed', () => { win = null; });
  openServer();
}

function startBridge() {
  const tail = new RptTail();
  tail.on('state', (s) => send('nx:game', s));
  tail.on('status', (s) => { armaStatus = s; send('nx:status', s); });
  tail.start(); // depois dos .on: a primeira leitura já avisa o status
  app.on('before-quit', () => tail.stop());
}

function startHotkeys() {
  // No Mac, sem a permissão de Acessibilidade a captura global não funciona (as teclas valem com a janela em foco).
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) return;
  try {
    const { uIOhook: hook, UiohookKey: Key } = require('uiohook-napi');
    const byCode = {};
    for (const [letter, kind] of Object.entries(PTT)) byCode[Key[letter]] = kind;
    const downSet = new Set();
    hook.on('keydown', (e) => { const k = byCode[e.keycode]; if (k && !downSet.has(k)) { downSet.add(k); send('nx:ptt', k, true); } });
    hook.on('keyup', (e) => { const k = byCode[e.keycode]; if (k && downSet.delete(k)) send('nx:ptt', k, false); });
    hook.start();
    app.on('before-quit', () => hook.stop());
  } catch (err) {
    console.warn('Teclas globais indisponíveis (só funcionam com a janela em foco):', err.message);
  }
}

// Só a tela de conexão (arquivo do próprio app) pode trocar o servidor; uma página remota não.
const fromOffline = (e) => !!e.senderFrame && e.senderFrame.url.startsWith('file:');
ipcMain.on('nx:open-server', () => showOffline(''));
let checking = false;
ipcMain.on('nx:retry', async (e) => { // confere por trás; só troca de tela quando o servidor responder
  if (checking || !fromOffline(e)) return;
  checking = true;
  try {
    await net.fetch(SERVER, { signal: AbortSignal.timeout(8000) });
    if (win && !win.isDestroyed() && win.webContents.getURL().startsWith('file:')) openServer();
  } catch (_) { /* ainda fora do ar */ } finally { checking = false; }
});
ipcMain.handle('nx:set-server', (e, text) => {
  if (!fromOffline(e)) return 'Não permitido.';
  const url = normalizeUrl(text);
  if (!url) return 'Endereço inválido. Exemplo: https://radio.seusite.com';
  if (url === SERVER) { openServer(); return null; }
  try { fs.writeFileSync(userConfig(), JSON.stringify({ url })); } catch (err) { return `Não consegui salvar: ${err.message}`; }
  app.relaunch(process.env.APPIMAGE ? { execPath: process.env.APPIMAGE } : undefined);
  app.quit();
  return null;
});

if (!app.requestSingleInstanceLock()) {
  app.quit(); // já está aberto: a outra janela vem para a frente
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });
  app.setAppUserModelId('stream.nextgameblue.radio');
  app.whenReady().then(async () => {
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    // microfone só para o servidor escolhido; o resto (câmera, localização, notificações...) é negado
    session.defaultSession.setPermissionRequestHandler((wc, perm, cb, d) => {
      const from = d.requestingUrl || wc.getURL();
      cb(perm === 'media' && !(d.mediaTypes || []).includes('video') && from.startsWith(`${ORIGIN}/`));
    });
    await startLocalServer();
    createWindow();
    startBridge();
    startHotkeys();
  });
  app.on('window-all-closed', () => app.quit());
}
