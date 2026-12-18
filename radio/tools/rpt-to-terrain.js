'use strict';
/**
 * Converte o relevo copiado pelo mod (linhas NXTERRAIN| no .rpt) em data/terrain/<mapa>.json.
 * Uso: node tools/rpt-to-terrain.js "C:\\Users\\voce\\AppData\\Local\\Arma 3\\arma3_xxx.rpt"
 */
const fs = require('fs');
const path = require('path');
const { logJson } = require('../bridge/rpt-tail');
const { Terrain } = require('../server/terrain');

function convert(text) {
  let head = null, heights = null, seen = null, ended = false;
  for (const line of text.split(/\r?\n/)) {
    const i = line.indexOf('NXTERRAIN|');
    if (i < 0) continue;
    let j;
    try { j = logJson(line.slice(i + 10)); } catch (_) { continue; }
    if (j.ev === 'h') { head = j; heights = new Int16Array(j.n * j.n); seen = new Uint8Array(j.n * j.n); ended = false; }
    else if (j.ev === 'r' && head && Array.isArray(j.h) && j.j >= 0 && j.j < head.n) {
      const from = j.i || 0; // a linha do mapa vem em pedaços (o Arma corta linhas longas do log)
      for (let k = 0; k < j.h.length && from + k < head.n; k++) {
        const at = j.j * head.n + from + k;
        heights[at] = Math.max(0, Math.min(32000, j.h[k])); // mar = 0
        seen[at] = 1;
      }
    } else if (j.ev === 'end') ended = true;
  }
  if (!head) throw new Error('Nenhum relevo (NXTERRAIN) encontrado nesse .rpt.');
  let rows = 0;
  for (let r = 0; r < head.n; r++) if (seen.subarray(r * head.n, (r + 1) * head.n).every(Boolean)) rows++;
  if (rows !== head.n || !ended) throw new Error(`Relevo incompleto: ${rows}/${head.n} linhas. Deixe a cópia terminar no jogo e tente de novo.`);
  return Terrain.toJson({ world: head.world, size: head.size, cell: head.cell, n: head.n, heights });
}

if (require.main === module) {
  const rpt = process.argv[2];
  if (!rpt) { console.error('Uso: node tools/rpt-to-terrain.js <arquivo.rpt>'); process.exit(1); }
  const out = convert(fs.readFileSync(rpt, 'utf8'));
  const dir = path.join(__dirname, '..', 'data', 'terrain');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${out.world}.json`);
  fs.writeFileSync(file, JSON.stringify(out));
  console.log(`OK: ${out.world} (${out.n}x${out.n}, célula ${out.cell} m) -> ${file}`);
}
module.exports = { convert };
