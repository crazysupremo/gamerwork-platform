'use strict';
/**
 * App desktop NEXT RADIO.
 *  - abre a interface do servidor; se o servidor não responde, mostra uma tela de conexão (nunca janela em branco)
 *  - se o endereço é deste computador e não há servidor no ar, liga o servidor embutido (dá para testar sem mais nada)
 *  - liga SOZINHO a ponte com o Arma 3 (lê o .rpt escrito pelo mod @NextRadio)
 *  - símbolo por cima do jogo (overlay.html): um clique abre os controles
 *  - teclas de falar GLOBAIS (funcionam com o jogo em primeiro plano), via uiohook-napi
 */
const { app, BrowserWindow, Menu, globalShortcut, ipcMain, net, screen, session, shell, systemPreferences } = require('electron');
const fs = require('fs');
const path = require('path');
const { RptTail } = require('../bridge/rpt-tail');
const { findArma, syncMod } = require('./mod');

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
  // com caminho (/radio/) é o site rodando aqui: o embutido atende só a raiz e responderia 404 no lugar dele
  if (u.protocol !== 'http:' || u.pathname !== '/' || !['localhost', '127.0.0.1'].includes(u.hostname)) return Promise.resolve();
  return new Promise((done) => {
    const { server } = require('../server/index.js');
    server.once('error', (err) => { if (err.code !== 'EADDRINUSE') console.warn('servidor local:', err.message); done(); });
    server.listen(Number(u.port) || 80, '127.0.0.1', done);
  });
}

function createWindow() {
  win = new BrowserWindow({
    show: !justUpdated, // depois de se atualizar, volta sem pular na frente de nada
    width: 1100, height: 720, minWidth: 420, minHeight: 480, backgroundColor: '#0b0d16', title: 'NEXT RADIO',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false,
      backgroundThrottling: false, // continua respondendo com o jogo na frente
    },
  });
  win.setMenuBarVisibility(false);
  if (justUpdated) win.showInactive();
  const wc = win.webContents;
  wc.on('did-fail-load', (_e, code, desc, _url, isMainFrame) => {
    if (isMainFrame && code !== -3) showOffline(desc); // -3 = navegação cancelada
  });
  wc.on('did-navigate', () => { clearTimeout(slowTimer); ui = null; updateOverlay(); }); // o servidor respondeu
  wc.on('did-finish-load', () => { if (armaStatus) send('nx:status', armaStatus); if (modStatus) send('nx:mod', modStatus); }); // vale também ao recarregar
  wc.setWindowOpenHandler(({ url }) => { if (/^https?:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  wc.on('will-navigate', (e, url) => { if (!url.startsWith('file:') && new URL(url).origin !== ORIGIN) e.preventDefault(); });
  win.on('focus', updateOverlay);
  win.on('blur', updateOverlay);
  win.on('closed', () => { win = null; if (overlay) overlay.destroy(); });
  openServer();
}

/* ------------------------------------------------ símbolo por cima do jogo */
// Aparece quando a pessoa entrou no rádio e está em outra janela (o jogo). Só o símbolo não pega o foco do jogo;
// aberto, pega (para poder digitar a frequência) e devolve ao fechar.
// Jogo em tela cheia EXCLUSIVA cobre qualquer janela: no Arma 3 use "Janela em tela cheia".
const SMALL = { width: 56, height: 56 };
const BIG = { width: 300, height: 444 };
let overlay = null, ui = null, open = false, enabled = true, spot = null;
const spotFile = () => path.join(app.getPath('userData'), 'overlay.json');

function place(size) { // mantém dentro da tela em que está
  const b = screen.getDisplayNearestPoint(spot).bounds;
  overlay.setBounds({
    ...size,
    x: Math.round(Math.min(Math.max(spot.x, b.x), b.x + b.width - size.width)),
    y: Math.round(Math.min(Math.max(spot.y, b.y), b.y + b.height - size.height)),
  });
}
function createOverlay() {
  const b = screen.getPrimaryDisplay().bounds;
  spot = { x: b.x + b.width - 76, y: b.y + 120 };
  try { const s = JSON.parse(fs.readFileSync(spotFile(), 'utf8')); if (Number.isFinite(s.x) && Number.isFinite(s.y)) spot = { x: s.x, y: s.y }; } catch (_) { /* primeira vez */ }
  overlay = new BrowserWindow({
    ...SMALL, show: false, frame: false, transparent: true, resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
    hasShadow: false, skipTaskbar: true, focusable: false, title: 'NEXT RADIO',
    webPreferences: { preload: path.join(__dirname, 'overlay-preload.js'), contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  overlay.setAlwaysOnTop(true, 'screen-saver');
  overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  overlay.webContents.on('will-navigate', (e) => e.preventDefault());
  overlay.webContents.on('did-finish-load', () => sendOverlay());
  overlay.on('closed', () => { overlay = null; });
  overlay.loadFile(path.join(__dirname, 'overlay.html'));
  place(SMALL);
}
const sendOverlay = () => { if (overlay && ui) overlay.webContents.send('ov:state', ui, open); };
function updateOverlay() {
  if (!overlay || overlay.isDestroyed()) return;
  const show = !!(enabled && ui && ui.joined && win && !win.isDestroyed() && !win.isFocused());
  if (!show && open) setOpen(false);
  if (show && !overlay.isVisible()) { overlay.showInactive(); overlay.moveTop(); }
  if (!show && overlay.isVisible()) overlay.hide();
}
function setOpen(v) {
  if (!overlay || v === open || (v && !overlay.isVisible())) return;
  open = v;
  sendOverlay();
  if (v) { overlay.setFocusable(true); place(BIG); overlay.focus(); return; }
  overlay.hide(); // esconder devolve o foco ao jogo; depois volta só o símbolo
  overlay.setFocusable(false);
  place(SMALL);
  updateOverlay();
}
const fromWin = (e) => win && !win.isDestroyed() && e.sender === win.webContents;
const fromOverlay = (e) => overlay && e.sender === overlay.webContents;
ipcMain.on('nx:overlay-state', (e, s) => { if (fromWin(e) && s && typeof s === 'object') { ui = s; sendOverlay(); updateOverlay(); } });
ipcMain.on('nx:overlay-enabled', (e, v) => { if (fromWin(e)) { enabled = !!v; updateOverlay(); } });
ipcMain.on('ov:open', (e, v) => { if (fromOverlay(e)) setOpen(!!v); });
ipcMain.on('ov:command', (e, c) => { if (fromOverlay(e)) send('nx:command', c); });
ipcMain.on('ov:main', (e) => { if (fromOverlay(e) && win) { setOpen(false); if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
ipcMain.on('ov:move', (e, dx, dy, done) => {
  if (!fromOverlay(e) || open || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
  spot = { x: spot.x + dx, y: spot.y + dy };
  place(SMALL);
  if (!done) return;
  const [x, y] = overlay.getPosition();
  spot = { x, y };
  try { fs.writeFileSync(spotFile(), JSON.stringify(spot)); } catch (_) { /* só não lembra o lugar */ }
});

// Ctrl+P abre os controles, como no Task Force. Só durante a partida, para não roubar o "imprimir" dos outros programas.
let inMatch = false;
function matchKeys(v) {
  if (v === inMatch) return;
  inMatch = v;
  if (!v) installWhenIdle(30); // acabou a partida: dá um tempo antes de reiniciar
  if (v) { if (!globalShortcut.register('Control+P', () => setOpen(!open))) console.warn('Ctrl+P já está em uso por outro programa'); } else globalShortcut.unregister('Control+P');
}

function startBridge() {
  const tail = new RptTail();
  tail.on('state', (s) => { matchKeys(!!s.inGame); send('nx:game', s); });
  tail.on('status', (s) => { armaStatus = s; send('nx:status', s); });
  tail.start(); // depois dos .on: a primeira leitura já avisa o status
  app.on('before-quit', () => tail.stop());
}

let globalKeys = false;
ipcMain.on('nx:global-keys', (e) => { e.returnValue = globalKeys; });
function startHotkeys() {
  // No Mac, sem a permissão de Acessibilidade a captura global não funciona (as teclas valem com a janela em foco).
  if (process.platform === 'darwin' && !systemPreferences.isTrustedAccessibilityClient(false)) return;
  try {
    const { uIOhook: hook, UiohookKey: Key } = require('uiohook-napi');
    const down = new Map(); // tecla -> o que ela abriu (soltar o Ctrl antes do Caps Lock não pode trocar)
    hook.on('keydown', (e) => {
      if (down.has(e.keycode)) return; // repetição da tecla segurada
      let kind = null;
      if (e.keycode === Key.CapsLock) kind = e.ctrlKey ? 'radio1' : 'radio0';
      else if (e.keycode === Key.V && !e.ctrlKey && !e.metaKey) kind = 'voice';
      else if (e.keycode === Key.Tab && e.ctrlKey && inMatch) kind = 'range';
      if (!kind) return;
      down.set(e.keycode, kind);
      if (kind === 'range') send('nx:command', { t: 'range', v: 'next' }); else send('nx:ptt', kind, true);
    });
    hook.on('keyup', (e) => { const kind = down.get(e.keycode); if (down.delete(e.keycode) && kind !== 'range') send('nx:ptt', kind, false); });
    hook.start();
    globalKeys = true;
    app.on('before-quit', () => hook.stop());
  } catch (err) {
    console.warn('Teclas globais indisponíveis (só funcionam com a janela em foco):', err.message);
  }
}

/* ------------------------------------------------ atualização automática */
// Confere ao abrir e a cada 10 minutos; baixa por trás, reinicia sozinho e entra de novo.
// Nunca durante a partida nem no meio de uma fala. .deb e Mac ficam de fora: lá a pessoa baixa pelo site.
let updater = null;
let updateReady = null;
let installTimer = null;
const updateFlag = () => path.join(app.getPath('userData'), 'atualizando.json');
let triedVersion = null; // versão que já tentei instalar e não entrou: não fica reiniciando sem parar
let justUpdated = false;
function readUpdateFlag() {
  try {
    const { version } = JSON.parse(fs.readFileSync(updateFlag(), 'utf8'));
    fs.unlinkSync(updateFlag());
    if (version === app.getVersion()) justUpdated = true; else triedVersion = version;
  } catch (_) { /* abertura normal */ }
}
function installWhenIdle(seconds) {
  clearTimeout(installTimer);
  if (!updateReady || updateReady === triedVersion || inMatch) return; // a versão que falhou ainda instala ao fechar
  if (seconds <= 10) send('nx:update', updateReady);
  installTimer = setTimeout(() => {
    if (inMatch) return;
    if (ui && ui.active) { installWhenIdle(10); return; }
    try { fs.writeFileSync(updateFlag(), JSON.stringify({ version: updateReady })); } catch (_) { return; }
    updater.quitAndInstall(true, true);
  }, seconds * 1000);
}
function startUpdates() {
  if (!app.isPackaged || !(process.platform === 'win32' || process.env.APPIMAGE)) return;
  updater = require('electron-updater').autoUpdater;
  updater.on('error', (err) => console.warn('atualização:', err.message)); // sem internet, por exemplo: tenta de novo depois
  updater.on('update-downloaded', (i) => { updateReady = i.version; installWhenIdle(10); });
  const check = () => { if (!updateReady) updater.checkForUpdates().catch(() => { /* já avisado em 'error' */ }); };
  check();
  setInterval(check, 10 * 60 * 1000);
}

/* ------------------------------------------------ mod do Arma 3 */
// O mod vem dentro do programa. A primeira instalação é no botão; depois ele acompanha o programa sozinho.
const MOD_SRC = app.isPackaged ? path.join(process.resourcesPath, 'mod', '@NextRadio') : path.join(__dirname, '..', 'arma', '@NextRadio');
let modStatus = null;
async function checkMod(install) {
  let st;
  try { const dir = await findArma(); st = dir ? syncMod(MOD_SRC, dir, install) : 'no-arma'; } catch (err) { console.warn('mod:', err.message); st = 'locked'; }
  if (st === 'ok' && ['installed', 'updated'].includes(modStatus)) return; // mantém o recado na tela
  modStatus = st;
  send('nx:mod', st);
}
ipcMain.on('nx:install-mod', (e) => { if (fromWin(e)) checkMod(true); });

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
    readUpdateFlag();
    startHotkeys(); // antes da janela: a página pergunta se as teclas globais funcionam
    createWindow();
    createOverlay();
    startBridge();
    startUpdates();
    checkMod(false);
    setInterval(() => { if (modStatus === 'locked') checkMod(false); }, 60 * 1000);
  });
  app.on('window-all-closed', () => app.quit());
}
