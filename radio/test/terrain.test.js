'use strict';
const assert = require('assert');
const { Terrain } = require('../server/terrain');
const { convert } = require('../tools/rpt-to-terrain');
const { audience, sanitizeRadios } = require('../server/world');

// mapa de teste: 20 km, plano (0 m) com uma serra de 400 m em x = 10000 (largura ~600 m)
const SIZE = 20000, CELL = 100, N = SIZE / CELL + 1;
const rows = [];
for (let j = 0; j < N; j++) {
  const r = [];
  for (let i = 0; i < N; i++) r.push(Math.abs(i * CELL - 10000) <= 300 ? 400 : 0);
  rows.push(r);
}
// 1) simula o .rpt que o mod escreve e converte
const rpt = ['linha qualquer do Arma',
  `12:00:00 NXTERRAIN|{"ev":"h","world":"Testland","size":${SIZE},"cell":${CELL},"n":${N}}`,
  ...rows.map((h, j) => `12:00:01 NXTERRAIN|{"ev":"r","j":${j},"h":[${h.join(',')}]}`),
  '12:00:09 NXTERRAIN|{"ev":"end"}'].join('\n');
const json = convert(rpt);
assert.strictEqual(json.world, 'Testland');
assert.throws(() => convert(rpt.replace(/.*"j":5,.*\n/, '')), /incompleto/);
assert.throws(() => convert('nada'), /Nenhum relevo/);
// o mod escreve cada linha em pedaços de 100 (o diag_log do Arma corta em 1044 caracteres)
{
  const pieces = rows.flatMap((h, j) => {
    const out = [];
    for (let c = 0; c < N; c += 100) out.push(`12:00:01 NXTERRAIN|{"ev":"r","j":${j},"i":${c},"h":[${h.slice(c, c + 100).join(',')}]}`);
    return out;
  });
  const whole = [`NXTERRAIN|{"ev":"h","world":"Testland","size":${SIZE},"cell":${CELL},"n":${N}}`, ...pieces, 'NXTERRAIN|{"ev":"end"}'];
  assert.deepStrictEqual(convert(whole.join('\n')), json);
  whole.splice(7, 1); // falta um pedaço
  assert.throws(() => convert(whole.join('\n')), /incompleto/);
}
const T = Terrain.fromJson(JSON.parse(JSON.stringify(json)));
assert.strictEqual(Math.round(T.height(10000, 5000)), 400);
assert.strictEqual(Math.round(T.height(3000, 5000)), 0);

// 2) linha de visada
const A = [2000, 5000, 0];
assert.strictEqual(T.losFactor(A, [8000, 5000, 0], 80), 1);                 // mesmo lado: livre
assert.ok(T.losFactor(A, [18000, 5000, 0], 80) > 4);                         // serra no meio: bloqueia forte
assert.ok(T.losFactor(A, [18000, 5000, 0], 30) > T.losFactor(A, [18000, 5000, 0], 80)); // curto sofre mais que longo
assert.strictEqual(T.losFactor([2000, 5000, 1500], [18000, 5000, 0], 80), 1); // aeronave acima da serra: livre

// 3) no áudio
const mk = (id, x, z, extra = {}) => ({ id, channelId: 'l', listenOnly: false, muted: false, radios: sanitizeRadios([{ freq: '45.5', vol: 1, on: true, type: 'lr' }]), game: { pos: [x, 5000, z], alive: true, has: null, world: 'Testland' }, ...extra });
const env = { terrain: (w) => (w === 'Testland' ? T : null) };
const run = (t, l, e = env) => audience(new Map([[t.id, t], [l.id, l]]), t, { mode: 'radio', radio: 0 }, e);

// rádio longo (30 km): a 16 km passa SE não houver serra, e NÃO passa com a serra no meio
const tx = mk('t', 2000, 0), rxAcross = mk('l', 18000, 0);
assert.strictEqual(run(tx, rxAcross).length, 0);                // com a serra: sem sinal
assert.strictEqual(run(tx, rxAcross, {}).length, 1);            // sem dados de relevo: passa (16 km < 30 km)
assert.strictEqual(run(mk('t', 2000, 1500), rxAcross).length, 1); // transmissor no alto (aeronave): passa
// quem está do mesmo lado da serra, a 12 km, passa
assert.strictEqual(run(mk('t', 2000, 0), mk('l', 14000 - 4500, 0)).length, 1);
// alcance vindo do jogo: veículo com antena de 35 km vs mochila de 20 km
const veh = mk('t', 2000, 0); veh.game.ranges = { lr: 35000 };
const pack = mk('t', 2000, 0); pack.game.ranges = { lr: 5000 };
assert.strictEqual(run(pack, mk('l', 9000, 0)).length, 0);      // mochila fraca: 7 km está fora dos 5 km do jogo
assert.strictEqual(run(veh, mk('l', 9000, 0)).length, 1);       // veículo: ok
// cliente não consegue inflar o alcance além do limite (50 km para o longo)
const cheat = mk('t', 2000, 0); cheat.game.ranges = { lr: 9e9 };
assert.strictEqual(run(cheat, mk('l', 2000, 0, {})).length, 1);

console.log('terrain.test.js OK');
