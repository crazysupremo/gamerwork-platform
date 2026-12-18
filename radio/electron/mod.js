'use strict';
/** Acha a pasta do Arma 3 e mantém nela o mod @NextRadio que vem dentro do programa. */
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const FILES = ['addons/nextradio.pbo', 'addons/nextradio.pbo.nextradio.bisign', 'keys/nextradio.bikey']; // o .pbo primeiro: é o que o jogo trava
const isArma = (dir) => ['arma3_x64.exe', 'arma3.exe'].some((f) => fs.existsSync(path.join(dir, f)));

const regValue = (key, name) => new Promise((done) => {
  execFile('reg', ['query', key, '/v', name], { windowsHide: true, timeout: 5000 }, (err, out) => {
    const m = err ? null : /REG_SZ\s+(.+?)\s*$/m.exec(out);
    done(m && m[1]);
  });
});
/** Pastas de biblioteca do Steam (libraryfolders.vdf). */
function steamLibraries(steam) {
  const libs = [steam];
  try {
    const vdf = fs.readFileSync(path.join(steam, 'steamapps', 'libraryfolders.vdf'), 'utf8');
    for (const m of vdf.matchAll(/"path"\s+"([^"]+)"/g)) libs.push(m[1].replace(/\\\\/g, '\\'));
  } catch (_) { /* Steam em outro lugar */ }
  return libs;
}
async function findArma() {
  if (process.env.ARMA_DIR) return isArma(process.env.ARMA_DIR) ? process.env.ARMA_DIR : null; // testes
  const dirs = [];
  let steams = [path.join(os.homedir(), '.local/share/Steam'), path.join(os.homedir(), '.steam/steam')];
  if (process.platform === 'win32') {
    const main = await regValue('HKLM\\SOFTWARE\\WOW6432Node\\Bohemia Interactive\\Arma 3', 'main');
    if (main) dirs.push(main);
    const steam = await regValue('HKCU\\Software\\Valve\\Steam', 'SteamPath');
    steams = [steam && path.normalize(steam), 'C:\\Program Files (x86)\\Steam'].filter(Boolean);
  }
  for (const s of steams) for (const lib of steamLibraries(s)) dirs.push(path.join(lib, 'steamapps', 'common', 'Arma 3'));
  return dirs.find(isArma) || null;
}

/** @returns {'ok'|'installed'|'updated'|'missing'|'locked'} */
function syncMod(src, armaDir, install) {
  const dest = path.join(armaDir, '@NextRadio');
  const had = fs.existsSync(path.join(dest, FILES[0]));
  if (!had && !install) return 'missing';
  let changed = false;
  try {
    for (const f of FILES) {
      const data = fs.readFileSync(path.join(src, f));
      const to = path.join(dest, f);
      if (fs.existsSync(to) && fs.readFileSync(to).equals(data)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, data);
      changed = true;
    }
  } catch (err) {
    if (['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) return 'locked'; // jogo aberto: tenta de novo depois
    throw err;
  }
  return !had ? 'installed' : changed ? 'updated' : 'ok';
}
module.exports = { findArma, syncMod, steamLibraries };
