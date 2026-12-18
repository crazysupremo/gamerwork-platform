'use strict';
/** O programa instala e atualiza o mod na pasta do Arma 3 (aqui, uma pasta de mentira). */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findArma, syncMod, steamLibraries } = require('../electron/mod');

const src = path.join(__dirname, '..', 'arma', '@NextRadio');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nxr-'));
const arma = path.join(tmp, 'Arma 3');
(async () => {
  try {
    fs.mkdirSync(arma);
    process.env.ARMA_DIR = arma;
    assert.strictEqual(await findArma(), null); // pasta sem o jogo não serve
    fs.writeFileSync(path.join(arma, 'arma3_x64.exe'), '');
    assert.strictEqual(await findArma(), arma);

    assert.strictEqual(syncMod(src, arma, false), 'missing'); // nunca instala sem a pessoa pedir
    assert.ok(!fs.existsSync(path.join(arma, '@NextRadio')));
    assert.strictEqual(syncMod(src, arma, true), 'installed');
    assert.strictEqual(syncMod(src, arma, false), 'ok');
    const pbo = path.join(arma, '@NextRadio', 'addons', 'nextradio.pbo');
    fs.writeFileSync(pbo, 'versão velha');
    assert.strictEqual(syncMod(src, arma, false), 'updated'); // depois acompanha o programa
    assert.ok(fs.readFileSync(pbo).equals(fs.readFileSync(path.join(src, 'addons', 'nextradio.pbo'))));

    fs.mkdirSync(path.join(tmp, 'steamapps'));
    fs.writeFileSync(path.join(tmp, 'steamapps', 'libraryfolders.vdf'), '"libraryfolders"\n{\n "1"\n {\n  "path"\t\t"D:\\\\Jogos\\\\Steam"\n }\n}');
    assert.deepStrictEqual(steamLibraries(tmp), [tmp, 'D:\\Jogos\\Steam']);
    console.log('mod.test.js OK');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((err) => { console.error(err); process.exitCode = 1; });
