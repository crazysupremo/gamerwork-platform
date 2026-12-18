'use strict';
/**
 * Relevo do mapa (copiado do próprio Arma 3 pelo mod) e linha de visada entre dois rádios.
 *
 * Arquivo data/terrain/<mapa>.json:
 *   { world, size, cell, n, h: "<base64 de Int16 little-endian, n*n valores, linha por linha>" }
 * Ponto (i,j) fica em x = i*cell, y = j*cell. Altura em metros (ASL).
 */
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'data', 'terrain');
const ANTENNA = 2; // m acima do chão (rádio na mão/antena)

class Terrain {
  constructor({ world, size, cell, n, heights }) {
    this.world = world; this.size = size; this.cell = cell; this.n = n; this.heights = heights;
  }
  static fromJson(j) {
    const buf = Buffer.from(j.h, 'base64');
    const heights = new Int16Array(buf.buffer, buf.byteOffset, buf.length >> 1).slice(); // cópia alinhada
    if (heights.length !== j.n * j.n) throw new Error('terrain: tamanho não bate');
    return new Terrain({ world: j.world, size: j.size, cell: j.cell, n: j.n, heights });
  }
  static toJson({ world, size, cell, n, heights }) {
    return { world, size, cell, n, h: Buffer.from(new Int16Array(heights).buffer).toString('base64') };
  }

  /** altura do terreno em (x,y), interpolada */
  height(x, y) {
    const gx = Math.min(this.n - 1.001, Math.max(0, x / this.cell));
    const gy = Math.min(this.n - 1.001, Math.max(0, y / this.cell));
    const i = Math.floor(gx), j = Math.floor(gy), fx = gx - i, fy = gy - j;
    const H = (a, b) => this.heights[b * this.n + a];
    return (H(i, j) * (1 - fx) + H(i + 1, j) * fx) * (1 - fy) + (H(i, j + 1) * (1 - fx) + H(i + 1, j + 1) * fx) * fy;
  }

  /**
   * Quanto o relevo "alonga" a distância do sinal entre a e b (1 = visada livre).
   * Cada `k` metros de montanha acima da linha de visada somam 100% à distância efetiva.
   * Rádios de onda longa (k maior) atravessam melhor o relevo que os curtos.
   */
  losFactor(a, b, k) {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const d = Math.hypot(dx, dy);
    if (d < this.cell) return 1;
    const steps = Math.min(800, Math.ceil(d / (this.cell * 0.5)));
    const za = (a[2] || 0) + ANTENNA, zb = (b[2] || 0) + ANTENNA;
    let worst = 0;
    for (let s = 1; s < steps; s++) {
      const t = s / steps;
      const excess = this.height(a[0] + dx * t, a[1] + dy * t) - (za + (zb - za) * t);
      if (excess > worst) worst = excess;
    }
    return 1 + worst / k;
  }
}

const cache = new Map();
/** Carrega data/terrain/<mapa>.json (ou null se não existir). */
function getTerrain(world, dir = DIR) {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(String(world || ''))) return null;
  const key = `${dir}|${world}`.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  let t = null;
  try {
    const file = fs.readdirSync(dir).find((f) => f.toLowerCase() === `${String(world).toLowerCase()}.json`);
    if (file) t = Terrain.fromJson(JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')));
  } catch (_) { t = null; }
  if (t || cache.size < 500) cache.set(key, t); // nome de mapa vem do cliente: não deixa a memória crescer sem fim
  return t;
}

module.exports = { Terrain, getTerrain, ANTENNA };
