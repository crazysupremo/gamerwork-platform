'use strict';
const assert = require('assert');
const { audience, sanitizeRadios } = require('../server/world');

const mk = (id, extra = {}) => ({
  id, channelId: 'lobby', listenOnly: false, muted: false, game: null, radios: [], ...extra,
});
const radio = (freq, over = {}) => sanitizeRadios([{ freq, vol: 1, on: true, ...over }])[0];
const users = (...list) => new Map(list.map((u) => [u.id, u]));
const ids = (a) => a.map((x) => x.id).sort();
const at = (x, extra = {}) => ({ pos: [x, 0, 0], alive: true, has: null, ...extra });
const ALL = { sr: true, mr: true, lr: true };
const only = (t) => ({ sr: false, mr: false, lr: false, [t]: true });

// --- canal
{
  const a = mk('a', { channelId: 'alpha' }), b = mk('b', { channelId: 'alpha' }), c = mk('c', { channelId: 'bravo' });
  assert.deepStrictEqual(ids(audience(users(a, b, c), a, { mode: 'channel' })), ['b']);
}
// --- só ouvir não fala
{
  const a = mk('a', { listenOnly: true }), b = mk('b');
  assert.deepStrictEqual(audience(users(a, b), a, { mode: 'channel' }), []);
}
// --- proximidade (voz normal)
{
  const a = mk('a', { game: at(0) });
  const near = mk('near', { game: at(10) });
  const far = mk('far', { game: at(50) });
  const nogame = mk('nogame');
  const r = audience(users(a, near, far, nogame), a, { mode: 'proximity', range: 'normal' });
  assert.deepStrictEqual(ids(r), ['near']);
  assert.ok(r[0].voice > 0 && r[0].voice < 1 && r[0].radio === 0);
  assert.deepStrictEqual(ids(audience(users(a, near, far), a, { mode: 'proximity', range: 'yell' })), ['far', 'near']);
  assert.deepStrictEqual(audience(users(a, near), a, { mode: 'proximity', range: 'whisper' }), []);
  assert.deepStrictEqual(audience(users(mk('x'), near), mk('x'), { mode: 'proximity' }), []);
}

// ===== RÁDIO: curto / médio / longo =====
const talk = (type, distance, rxType = 'sr', has = null) => {
  const t = mk('t', { radios: [radio('45.5', { type })], game: at(0, { has }) });
  const l = mk('l', { radios: [radio('45.5', { type: rxType })], game: at(distance, { has }) });
  return audience(users(t, l), t, { mode: 'radio', radio: 0 });
};
// curto: 2 km
assert.deepStrictEqual(ids(talk('sr', 1500)), ['l']);
assert.deepStrictEqual(talk('sr', 3000), []);
// médio: 8 km
assert.deepStrictEqual(ids(talk('mr', 7000)), ['l']);
assert.deepStrictEqual(talk('mr', 9000), []);
// longo: 30 km
assert.deepStrictEqual(ids(talk('lr', 25000)), ['l']);
assert.deepStrictEqual(talk('lr', 35000), []);
// longe (15 km): só o longo alcança
assert.deepStrictEqual(talk('sr', 15000), []);
assert.deepStrictEqual(talk('mr', 15000), []);
assert.deepStrictEqual(ids(talk('lr', 15000)), ['l']);
// quem recebe com rádio curto ouve o longo de longe (alcance é de quem transmite)
assert.deepStrictEqual(ids(talk('lr', 20000, 'sr')), ['l']);
// ...mas o curto não consegue responder
{
  const lr = mk('lr', { radios: [radio('45.5', { type: 'lr' })], game: at(0) });
  const sr = mk('sr', { radios: [radio('45.5', { type: 'sr' })], game: at(20000) });
  assert.deepStrictEqual(audience(users(lr, sr), sr, { mode: 'radio', radio: 0 }), []);
}
// rádio: chiado e volume pioram com a distância
{
  const perto = talk('mr', 500)[0], longe = talk('mr', 7500)[0];
  assert.ok(longe.noise > perto.noise && longe.radio < perto.radio);
}

// ===== exigir TER o rádio no jogo =====
assert.deepStrictEqual(talk('lr', 5000, 'sr', only('sr')), []);        // pediu LR mas só tem curto
assert.deepStrictEqual(ids(talk('sr', 1000, 'sr', only('sr'))), ['l']); // curto + tem curto
assert.deepStrictEqual(ids(talk('lr', 5000, 'sr', ALL)), ['l']);
{
  // ouvinte sem o rádio na mão não recebe
  const t = mk('t', { radios: [radio('45.5', { type: 'sr' })], game: at(0, { has: ALL }) });
  const l = mk('l', { radios: [radio('45.5', { type: 'lr' })], game: at(500, { has: only('sr') }) });
  assert.deepStrictEqual(audience(users(t, l), t, { mode: 'radio', radio: 0 }), []);
}
// sem dados de rádio do jogo (navegador/simulador) = sem restrição
assert.deepStrictEqual(ids(talk('lr', 5000, 'sr', null)), ['l']);

// ===== "do lado ouve normal" =====
{
  const t = mk('t', { radios: [radio('45.5', { type: 'lr' })], game: at(0) });
  const lado = mk('lado', { game: at(5) });                                         // sem rádio, do lado
  const ladoComRadio = mk('lr2', { radios: [radio('45.5')], game: at(5) });         // do lado, mesma frequência
  const longe = mk('longe', { radios: [radio('45.5')], game: at(10000) });          // longe, mesma frequência
  const semRadioLonge = mk('sem', { game: at(10000) });                             // longe, sem rádio
  const r = audience(users(t, lado, ladoComRadio, longe, semRadioLonge), t, { mode: 'radio', radio: 0 });
  assert.deepStrictEqual(ids(r), ['longe', 'lado', 'lr2'].sort());
  const g = (id) => r.find((x) => x.id === id);
  assert.ok(g('lado').voice > 0.5 && g('lado').radio === 0);            // só voz direta, sem efeito
  assert.ok(g('lr2').voice > 0.5 && g('lr2').radio > 0);                 // voz direta + rádio
  assert.ok(g('longe').voice === 0 && g('longe').radio > 0);             // só rádio
}
// fora do jogo: rádio funciona entre quem está fora, com o volume de quem ouve
{
  const t = mk('t', { radios: [radio('45.5')] });
  const guest = mk('guest', { listenOnly: true, radios: [radio('45.5', { vol: 0.5 })] });
  const r = audience(users(t, guest), t, { mode: 'radio', radio: 0 });
  assert.strictEqual(r[0].radio, 0.5);
  assert.strictEqual(r[0].voice, 0);
}
// ===== igual ao "modo sério" do Task Force Radio =====
{
  const r = [radio('45.5')];
  const p = (id, extra) => mk(id, { radios: r, channelId: 'x', game: extra && at(0, { session: 1, world: 'Altis', ...extra }) });
  const a = p('a', {}), b = p('b', {}), outroSrv = p('outroSrv', { session: 2 }), fora = p('fora', null);
  const morto = p('morto', { alive: false }), morto2 = p('morto2', { alive: false }), solo = p('solo', { session: -1 }), solo2 = p('solo2', { session: -1 });
  const all = users(a, b, outroSrv, fora, morto, morto2, solo, solo2);
  for (const mode of ['radio', 'proximity', 'channel']) {
    assert.deepStrictEqual(ids(audience(all, a, { mode, radio: 0 })), ['b'], `vivo na partida, ${mode}`);
    assert.deepStrictEqual(audience(all, solo, { mode, radio: 0 }), [], `editor, ${mode}`);
    assert.deepStrictEqual(audience(all, fora, { mode, radio: 0 }), [], `fora do jogo não entra na partida, ${mode}`);
  }
  assert.deepStrictEqual(ids(audience(all, morto, { mode: 'proximity' })), ['morto2']);
  assert.deepStrictEqual(audience(all, morto, { mode: 'radio', radio: 0 }), []);
  // "canal" dentro da partida respeita a distância
  b.game.pos = [500, 0, 0];
  assert.deepStrictEqual(audience(all, a, { mode: 'channel' }), []);
}
// frequência / ligado / chave
{
  const t = mk('t', { radios: [radio('50', { key: 'ALFA' })] });
  const ok = mk('ok', { radios: [radio('50', { key: 'ALFA' })] });
  const bad = mk('bad', { radios: [radio('50', { key: 'XYZ' })] });
  const outra = mk('outra', { radios: [radio('51', { key: 'ALFA' })] });
  const off = mk('off', { radios: [radio('50', { key: 'ALFA', on: false })] });
  assert.deepStrictEqual(ids(audience(users(t, ok, bad, outra, off), t, { mode: 'radio', radio: 0 })), ['ok']);
}
// morto não fala por rádio, nem proximidade
{
  const t = mk('t', { radios: [radio('50')], game: at(0, { alive: false }) });
  const l = mk('l', { radios: [radio('50')] });
  assert.deepStrictEqual(audience(users(t, l), t, { mode: 'radio', radio: 0 }), []);
  assert.deepStrictEqual(audience(users(t, l), t, { mode: 'proximity' }), []);
}
// morto também não ESCUTA rádio
{
  const t = mk('t', { radios: [radio('50')], game: at(0) });
  const l = mk('l', { radios: [radio('50')], game: at(900000, { alive: false }) });
  assert.deepStrictEqual(audience(users(t, l), t, { mode: 'radio', radio: 0 }), []);
}
// --- nomes herdados de Object não são tipo de rádio
assert.strictEqual(sanitizeRadios([{ freq: '30', type: 'constructor' }])[0].type, 'sr');
// --- sanitização: tipo válido, alcance NÃO vem do cliente
{
  const r = sanitizeRadios([{ freq: 'abc', on: true, vol: 9 }, { freq: '30', vol: -1, type: 'lr', range: 999999 }, { freq: '31', type: 'xx' }]);
  assert.strictEqual(r[0].on, false);
  assert.strictEqual(r[0].vol, 1);
  assert.strictEqual(r[1].vol, 0);
  assert.strictEqual(r[1].type, 'lr');
  assert.strictEqual(r[1].range, undefined);
  assert.strictEqual(r[2].type, 'sr');
  assert.strictEqual(sanitizeRadios('x').length, 0);
}
console.log('world.test.js OK');
