'use strict';
/** Confere a ESTRUTURA do PBO gerado (lendo de volta). Não prova que o Arma 3 aceita — ver README. */
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { buildPbo } = require('../tools/pack-pbo');

const src = path.join(__dirname, '..', 'arma', 'nextradio');
const pbo = buildPbo(src);

let o = 0;
const cstr = () => { const e = pbo.indexOf(0, o); const s = pbo.toString('latin1', o, e); o = e + 1; return s; };
const u32 = () => { const v = pbo.readUInt32LE(o); o += 4; return v; };

// cabeçalho + propriedades
assert.strictEqual(cstr(), '');
assert.strictEqual(u32(), 0x56657273);
o += 16;
const props = {};
for (let k = cstr(); k !== ''; k = cstr()) props[k] = cstr();
assert.strictEqual(props.prefix, 'nextradio');

// entradas
const entries = [];
for (let n = cstr(); n !== ''; n = cstr()) {
  const method = u32(), orig = u32(); u32(); u32(); const size = u32();
  assert.strictEqual(method, 0); assert.strictEqual(orig, size);
  entries.push({ n, size });
}
o += 20; // entrada final vazia
const names = entries.map((e) => e.n);
assert.deepStrictEqual(names, ['config.cpp', 'functions\\fn_dumpterrain.sqf', 'functions\\fn_init.sqf']);

// dados batem com os arquivos de origem
for (const e of entries) {
  const data = pbo.subarray(o, o + e.size); o += e.size;
  // o PBO guarda nomes em minúsculas; acha o arquivo real sem diferenciar maiúsculas (vale em Linux também)
  let dir = src;
  const parts = e.n.split('\\');
  for (const part of parts) dir = path.join(dir, fs.readdirSync(dir).find((f) => f.toLowerCase() === part));
  const orig = fs.readFileSync(dir);
  assert.ok(data.equals(orig), e.n);
}
// checksum final
assert.strictEqual(pbo[o], 0);
assert.ok(pbo.subarray(o + 1).equals(crypto.createHash('sha1').update(pbo.subarray(0, o)).digest()));
assert.strictEqual(o + 21, pbo.length);

// o config declara a função de inicialização automática
const cfg = fs.readFileSync(path.join(src, 'config.cpp'), 'utf8');
assert.ok(/postInit\s*=\s*1/.test(cfg));
console.log('pbo.test.js OK');
