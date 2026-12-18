'use strict';
/** Assinatura do mod: a publicada vale para o .pbo atual, e qualquer mudança a invalida. Não prova que o Arma 3 aceita. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { buildPbo } = require('../tools/pack-pbo');
const { generatePrivate, readPrivate, publicBlob, sign, verify } = require('../tools/sign-mod');

const mod = path.join(__dirname, '..', 'arma', '@NextRadio');
const pbo = fs.readFileSync(path.join(mod, 'addons', 'nextradio.pbo'));
assert.ok(pbo.equals(buildPbo(path.join(__dirname, '..', 'arma', 'nextradio'))), 'mod desatualizado: npm run build:mod');
const bikey = fs.readFileSync(path.join(mod, 'keys', 'nextradio.bikey'));
const bisign = fs.readFileSync(path.join(mod, 'addons', 'nextradio.pbo.nextradio.bisign'));
assert.ok(verify(pbo, bisign, bikey), 'assinatura desatualizada: npm run sign:mod');

const changed = Buffer.from(pbo); changed[changed.length - 100] ^= 1;
assert.strictEqual(verify(changed, bisign, bikey), false);
const other = readPrivate(generatePrivate('outra'));
assert.ok(verify(pbo, sign(pbo, other), publicBlob('outra', other.n)));
assert.strictEqual(verify(pbo, sign(pbo, other), bikey), false);

// a chave privada nunca pode entrar no projeto
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.name === 'node_modules' || e.name === 'dist' ? [] : e.isDirectory() ? walk(path.join(d, e.name)) : [e.name]));
assert.ok(!walk(path.join(__dirname, '..')).some((f) => f.endsWith('.biprivatekey')));
console.log('sign.test.js OK');
