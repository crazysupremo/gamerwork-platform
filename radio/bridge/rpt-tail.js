'use strict';
/**
 * Lê o log (.rpt) do Arma 3 e transforma as linhas "NXRADIO|{...}" em estado de jogo.
 * Eventos:  'state' {inGame, alive, pos}   'status' 'no-arma' | 'waiting' | 'connected'
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const MARK = 'NXRADIO|';
const STALE_MS = 5000; // sem linhas por 5 s = jogo fechado/pausado

function defaultDirs() {
  if (process.env.ARMA_RPT_DIR) return [process.env.ARMA_RPT_DIR];
  const dirs = [];
  if (process.env.LOCALAPPDATA) dirs.push(path.join(process.env.LOCALAPPDATA, 'Arma 3'));
  // Linux (Proton/Steam)
  dirs.push(path.join(os.homedir(), '.local/share/Steam/steamapps/compatdata/107410/pfx/drive_c/users/steamuser/AppData/Local/Arma 3'));
  return dirs;
}

/**
 * Lê o JSON que vem depois da marca. O diag_log do Arma grava um texto comum entre aspas e com as de dentro
 * duplicadas ("NXRADIO|{""ev"":...}"); com "diag_log text" sai limpo. Aceita os dois (missões antigas).
 */
function logJson(rest) {
  let t = rest.trim();
  if (t.startsWith('{""')) t = t.replace(/"$/, '').replace(/""/g, '"');
  return JSON.parse(t);
}

function parseLine(line) {
  const i = line.indexOf(MARK);
  if (i < 0) return null;
  let j;
  try { j = logJson(line.slice(i + MARK.length)); } catch (_) { return null; }
  if (j.ev === 'ready') return { ready: true };
  if (j.ev !== 's') return null;
  if (!j.in) return { state: { inGame: false, alive: true, pos: [0, 0, 0] } };
  const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const has = 'sr' in j || 'mr' in j || 'lr' in j ? { sr: !!j.sr, mr: !!j.mr, lr: !!j.lr } : null;
  const ranges = Array.isArray(j.r) && j.r.length === 3 ? { sr: n(j.r[0]), mr: n(j.r[1]), lr: n(j.r[2]) } : null;
  return { state: { inGame: true, alive: j.alive !== false, pos: [n(j.x), n(j.y), n(j.z)], has, world: typeof j.w === 'string' ? j.w : null, ranges, session: Number.isInteger(j.s) ? j.s : null,
    side: Number.isInteger(j.sd) && j.sd >= 0 ? j.sd : null, group: Number.isInteger(j.g) ? j.g : null } };
}

function newestRpt(dir) {
  let best = null;
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.toLowerCase().endsWith('.rpt')) continue;
      const full = path.join(dir, f);
      const m = fs.statSync(full).mtimeMs;
      if (!best || m > best.m) best = { full, m };
    }
  } catch (_) { /* pasta não existe */ }
  return best && best.full;
}

class RptTail extends EventEmitter {
  constructor({ dirs = defaultDirs(), intervalMs = 400 } = {}) {
    super();
    this.dirs = dirs; this.intervalMs = intervalMs;
    this.file = null; this.pos = 0; this.buf = '';
    this.lastSeen = 0; this.status = null; this.timer = null;
  }
  start() { this.timer = setInterval(() => this.safeTick(), this.intervalMs); this.safeTick(); return this; }
  // o .rpt pode sumir ou estar travado entre uma leitura e outra: tenta de novo na próxima volta
  safeTick() { try { this.tick(); } catch (err) { if (!err.code) throw err; } }
  stop() { clearInterval(this.timer); }

  setStatus(s) { if (s !== this.status) { this.status = s; this.emit('status', s); } }

  handleLine(line) {
    const r = parseLine(line);
    if (!r) return;
    this.lastSeen = Date.now();
    if (r.ready) this.setStatus('connected');
    if (r.state) { this.setStatus('connected'); this.emit('state', r.state); }
  }

  tick() {
    let cur = null;
    for (const d of this.dirs) { const f = newestRpt(d); if (f && (!cur || fs.statSync(f).mtimeMs > fs.statSync(cur).mtimeMs)) cur = f; }
    if (!cur) { this.setStatus('no-arma'); return; }

    if (cur !== this.file) { // arquivo novo (Arma reiniciado) ou primeira leitura
      const first = this.file === null;
      this.file = cur; this.buf = '';
      const size = fs.statSync(cur).size;
      const fresh = Date.now() - fs.statSync(cur).mtimeMs < STALE_MS; // log de um jogo que já fechou não vale
      if (first && size > 0 && fresh) { // pega só a última linha NXRADIO já existente
        const start = Math.max(0, size - 65536);
        const lines = this.readRange(start, size).split(/\r?\n/).filter((l) => l.includes(MARK));
        this.pos = size;
        if (lines.length) this.handleLine(lines[lines.length - 1]);
      } else { this.pos = first && !fresh ? size : 0; }
      if (!this.lastSeen) this.setStatus('waiting');
    }

    const size = fs.statSync(this.file).size;
    if (size < this.pos) this.pos = 0; // arquivo foi recriado
    if (size > this.pos) {
      this.buf += this.readRange(this.pos, size);
      this.pos = size;
      const lines = this.buf.split(/\r?\n/);
      this.buf = lines.pop(); // última pode estar incompleta
      for (const l of lines) this.handleLine(l);
    }
    if (this.status === 'connected' && Date.now() - this.lastSeen > STALE_MS) {
      this.emit('state', { inGame: false, alive: true, pos: [0, 0, 0] });
      this.lastSeen = 0;
      this.setStatus('waiting');
    }
  }

  readRange(a, b) {
    const fd = fs.openSync(this.file, 'r');
    try { const buf = Buffer.alloc(b - a); fs.readSync(fd, buf, 0, b - a, a); return buf.toString('utf8'); } finally { fs.closeSync(fd); }
  }
}

module.exports = { logJson, RptTail, parseLine, defaultDirs };
