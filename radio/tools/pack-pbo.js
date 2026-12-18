'use strict';
/**
 * Empacota arma/nextradio em @NextRadio/addons/nextradio.pbo (sem ferramentas externas).
 * Uso: node tools/pack-pbo.js
 *
 * Formato PBO: [entrada de cabeçalho + propriedades] [entradas de arquivo] [entrada vazia]
 *              [dados dos arquivos] 0x00 + SHA1 de tudo antes.
 * Se o seu Arma 3 recusar este PBO, empacote a pasta arma/nextradio com o
 * "Addon Builder" (Arma 3 Tools) usando o prefixo "nextradio" — o conteúdo é o mesmo.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFIX = 'nextradio';

function walk(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walk(full, base) : [{ rel: path.relative(base, full).split(path.sep).join('\\'), data: fs.readFileSync(full) }];
  });
}
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const cstr = (s) => Buffer.concat([Buffer.from(s, 'latin1'), Buffer.from([0])]);

function buildPbo(srcDir, prefix = PREFIX) {
  const files = walk(srcDir).sort((a, b) => a.rel.localeCompare(b.rel));
  const parts = [];
  // cabeçalho "Vers" com as propriedades (prefix)
  parts.push(cstr(''), u32(0x56657273), u32(0), u32(0), u32(0), u32(0));
  parts.push(cstr('prefix'), cstr(prefix), cstr(''));
  for (const f of files) {
    parts.push(cstr(f.rel.toLowerCase()), u32(0), u32(f.data.length), u32(0), u32(0), u32(f.data.length));
  }
  parts.push(cstr(''), u32(0), u32(0), u32(0), u32(0), u32(0));
  for (const f of files) parts.push(f.data);
  const body = Buffer.concat(parts);
  const sha = crypto.createHash('sha1').update(body).digest();
  return Buffer.concat([body, Buffer.from([0]), sha]);
}

if (require.main === module) {
  const src = path.join(__dirname, '..', 'arma', 'nextradio');
  const outDir = path.join(__dirname, '..', 'arma', '@NextRadio', 'addons');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, 'nextradio.pbo');
  fs.writeFileSync(out, buildPbo(src));
  console.log('Gerado:', out);
}
module.exports = { buildPbo };
