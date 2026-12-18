'use strict';
/** Confere que página de download, workflow e config do electron-builder falam dos MESMOS nomes de arquivo. */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

const pkg = JSON.parse(read('package.json'));
const page = read('../public/baixar-radio.html');
const wf = read('../.github/workflows/radio-apps.yml');

// nomes gerados pelo electron-builder
const win = pkg.build.win.artifactName.replace('${ext}', 'exe');
const linux = pkg.build.linux.artifactName;
assert.strictEqual(win, 'NEXT-RADIO-Setup.exe');
assert.strictEqual(linux, 'NEXT-RADIO.${ext}');
assert.deepStrictEqual(pkg.build.linux.target, ['AppImage', 'deb']);
assert.strictEqual(pkg.main, 'electron/main.js');

// a página baixa exatamente esses arquivos, direto da Release "latest" (sem login)
for (const f of ['NEXT-RADIO-Setup.exe', 'NEXT-RADIO.AppImage', 'NEXT-RADIO.deb']) {
  assert.ok(page.includes(f), `página não cita ${f}`);
  assert.ok(wf.includes(`radio/dist/${f}`) && wf.includes(`out/${f}`), `workflow não publica ${f}`);
}
// release própria do rádio (a do NEXT GAME é apps-latest); página, workflow e app falam do mesmo lugar
assert.ok(page.includes('/releases/download/radio-latest/') && /tag_name: radio-latest/.test(wf));
assert.strictEqual(JSON.parse(read('electron/config.json')).url, 'https://nextgameblue.stream/radio/');
assert.ok(!/login|senha|password/i.test(page.replace(/Não precisa de conta/g, '')), 'página pública não deve pedir login');

// ícone e arquivos do app empacotado existem
assert.ok(fs.existsSync(path.join(root, 'build', 'icon.png')));
assert.ok(pkg.build.files.includes('electron/**') && pkg.build.files.includes('bridge/**'));
assert.ok(pkg.build.files.includes('server/**') && pkg.build.files.includes('client/**')); // servidor embutido
for (const f of ['electron/offline.html', 'electron/main.js', 'electron/preload.js', 'electron/config.json', 'bridge/rpt-tail.js']) {
  assert.ok(fs.existsSync(path.join(root, f)), f);
}
// o electron-builder precisa de electron em devDependencies
assert.ok(pkg.devDependencies.electron && pkg.devDependencies['electron-builder']);
console.log('site.test.js OK');
