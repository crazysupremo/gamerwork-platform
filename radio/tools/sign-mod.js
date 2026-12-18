'use strict';
/**
 * Assina o mod (formato .bisign v3 do Arma 3), para servidores com verifySignatures.
 * Uso: node tools/sign-mod.js [pasta-da-chave]     (padrão: ~/Documents/NextRadio-chave-privada)
 *
 * - nextradio.biprivatekey: SECRETA. Fica fora do projeto e nunca vai para o GitHub nem para o zip.
 *   Só é criada se não existir. Guarde uma cópia: com outra chave, os servidores teriam de trocar a .bikey.
 * - @NextRadio/keys/nextradio.bikey: pública, o dono do servidor copia para a pasta "keys" dele.
 * - @NextRadio/addons/nextradio.pbo.nextradio.bisign: a assinatura, refeita a cada mudança no mod.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const NAME = 'nextradio';
const MOD = path.join(__dirname, '..', 'arma', '@NextRadio');
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const sha1 = (...parts) => { const h = crypto.createHash('sha1'); for (const p of parts) h.update(p); return h.digest(); };
const le = (buf, size) => { // número grande: big-endian → little-endian com tamanho fixo
  const r = Buffer.from(buf).reverse();
  if (r.length > size) throw new Error('número maior que o campo');
  return Buffer.concat([r, Buffer.alloc(size - r.length)]);
};
const HEAD = { pub: Buffer.from([6, 2, 0, 0, 0, 0x24, 0, 0]), priv: Buffer.from([7, 2, 0, 0, 0, 0x24, 0, 0]) };
const EXP = 65537;

function publicBlob(name, n) {
  return Buffer.concat([Buffer.from(`${name}\0`), u32(148), HEAD.pub, Buffer.from('RSA1'), u32(1024), u32(EXP), le(n, 128)]);
}
function generatePrivate(name) {
  const j = crypto.generateKeyPairSync('rsa', { modulusLength: 1024, publicExponent: EXP }).privateKey.export({ format: 'jwk' });
  const f = (k, size) => le(Buffer.from(j[k], 'base64url'), size);
  return Buffer.concat([Buffer.from(`${name}\0`), u32(596), HEAD.priv, Buffer.from('RSA2'), u32(1024), u32(EXP),
    f('n', 128), f('p', 64), f('q', 64), f('dp', 64), f('dq', 64), f('qi', 64), f('d', 128)]);
}
function readPrivate(buf) {
  const z = buf.indexOf(0);
  const name = buf.toString('latin1', 0, z);
  if (buf.length !== z + 1 + 4 + 596 || buf.toString('latin1', z + 13, z + 17) !== 'RSA2') throw new Error('chave privada inválida');
  let o = z + 1 + 4 + 8 + 4 + 8;
  const take = (size) => { const b = Buffer.from(buf.subarray(o, o + size)).reverse(); o += size; return b; };
  const [n, p, q, dp, dq, qi, d] = [128, 64, 64, 64, 64, 64, 128].map(take);
  const b64 = (b) => b.toString('base64url');
  const key = crypto.createPrivateKey({ format: 'jwk', key: { kty: 'RSA', e: 'AQAB', n: b64(n), p: b64(p), q: b64(q), dp: b64(dp), dq: b64(dq), qi: b64(qi), d: b64(d) } });
  return { name, n, key };
}

function readPbo(pbo) {
  let o = 0;
  const cstr = () => { const e = pbo.indexOf(0, o); const s = pbo.toString('latin1', o, e); o = e + 1; return s; };
  cstr(); o += 20;
  const props = {};
  for (let k = cstr(); k !== ''; k = cstr()) props[k] = cstr();
  const files = [];
  for (let name = cstr(); name !== ''; name = cstr()) { files.push({ name, size: pbo.readUInt32LE(o + 16) }); o += 20; }
  o += 20;
  for (const f of files) { f.data = pbo.subarray(o, o + f.size); o += f.size; }
  return { prefix: props.prefix || '', files, checksum: pbo.subarray(o + 1) };
}
const CODE = new Set(['sqf', 'inc', 'bikb', 'ext', 'fsm', 'sqm', 'hpp', 'cfg', 'sqs', 'h']); // v3
function hashes(buf) {
  const { prefix, files, checksum } = readPbo(buf);
  const names = sha1(...files.filter((f) => f.size).map((f) => f.name.toLowerCase()).sort());
  const code = files.filter((f) => CODE.has(f.name.split('.').pop()));
  const content = sha1(...(code.length ? code.map((f) => f.data) : ['gnihton']));
  const pre = prefix && !prefix.endsWith('\\') ? `${prefix}\\` : prefix;
  return [checksum, sha1(checksum, names, pre), sha1(content, names, pre)];
}
const DIGEST_INFO = Buffer.from('3021300906052b0e03021a05000414', 'hex');

function sign(pbo, { name, n, key }) {
  const [a, b, c] = hashes(pbo).map((h) => le(crypto.privateEncrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, Buffer.concat([DIGEST_INFO, h])), 128));
  return Buffer.concat([publicBlob(name, n), u32(128), a, u32(3), u32(128), b, u32(128), c]);
}
function verify(pbo, bisign, bikey) {
  const len = bikey.length;
  if (!bisign.subarray(0, len).equals(bikey) || bisign.length !== len + 4 + 128 + 4 + 2 * (4 + 128)) return false;
  if (bisign.readUInt32LE(len + 132) !== 3) return false;
  const n = Buffer.from(bikey.subarray(len - 128)).reverse().toString('base64url');
  const key = crypto.createPublicKey({ format: 'jwk', key: { kty: 'RSA', e: 'AQAB', n } });
  const at = [len + 4, len + 140, len + 272];
  return hashes(pbo).every((h, i) => {
    try {
      const sig = Buffer.from(bisign.subarray(at[i], at[i] + 128)).reverse();
      return crypto.publicDecrypt({ key, padding: crypto.constants.RSA_PKCS1_PADDING }, sig).equals(Buffer.concat([DIGEST_INFO, h]));
    } catch { return false; }
  });
}

if (require.main === module) {
  const dir = process.argv[2] || path.join(os.homedir(), 'Documents', 'NextRadio-chave-privada');
  const file = path.join(dir, `${NAME}.biprivatekey`);
  if (!fs.existsSync(file)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, generatePrivate(NAME), { mode: 0o600, flag: 'wx' });
    console.log('Chave privada criada (guarde uma cópia, não compartilhe):', file);
  }
  const priv = readPrivate(fs.readFileSync(file));
  const pboFile = path.join(MOD, 'addons', `${NAME}.pbo`);
  const pbo = fs.readFileSync(pboFile);
  const bikey = publicBlob(priv.name, priv.n);
  const bisign = sign(pbo, priv);
  if (!verify(pbo, bisign, bikey)) throw new Error('a assinatura não confere');
  fs.mkdirSync(path.join(MOD, 'keys'), { recursive: true });
  fs.writeFileSync(path.join(MOD, 'keys', `${priv.name}.bikey`), bikey);
  fs.writeFileSync(`${pboFile}.${priv.name}.bisign`, bisign);
  console.log('Mod assinado e conferido.');
}
module.exports = { generatePrivate, readPrivate, publicBlob, sign, verify };
