'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { RptTail, parseLine } = require('../bridge/rpt-tail');

// --- parseLine
assert.strictEqual(parseLine('12:00:01 qualquer coisa do Arma'), null);
assert.strictEqual(parseLine('NXRADIO|{quebrado'), null);
assert.deepStrictEqual(parseLine(' 9:41:02 NXRADIO|{"ev":"ready","v":1}'), { ready: true });
assert.deepStrictEqual(
  parseLine('NXRADIO|{"ev":"s","in":1,"x":1234,"y":5678,"z":10,"alive":true}'),
  { state: { inGame: true, alive: true, pos: [1234, 5678, 10], has: null, world: null, ranges: null, session: null, side: null, group: null } },
);
assert.deepStrictEqual(
  parseLine('NXRADIO|{"ev":"s","in":1,"x":1,"y":2,"z":3,"alive":true,"sr":true,"mr":false,"lr":true}').state.has,
  { sr: true, mr: false, lr: true },
);
{
  const st = parseLine('NXRADIO|{"ev":"s","in":1,"x":1,"y":2,"z":3,"alive":true,"w":"Altis","r":[2000,8000,35000]}').state;
  assert.strictEqual(st.world, 'Altis');
  assert.deepStrictEqual(st.ranges, { sr: 2000, mr: 8000, lr: 35000 });
}
assert.strictEqual(parseLine('NXRADIO|{"ev":"s","in":1,"x":1,"y":2,"z":3,"alive":false}').state.alive, false);
assert.strictEqual(parseLine('NXRADIO|{"ev":"s","in":0}').state.inGame, false);
assert.strictEqual(parseLine('NXRADIO|{"ev":"s","in":1,"x":1,"y":2,"z":3,"alive":true,"s":4821}').state.session, 4821);
{ const { state } = parseLine('NXRADIO|{"ev":"s","in":1,"x":1,"y":2,"z":3,"alive":true,"sd":1,"g":311}'); assert.deepStrictEqual([state.side, state.group], [1, 311]); }
// formato padrão do Arma: entre aspas, com as de dentro duplicadas
assert.deepStrictEqual(
  parseLine('12:00:00 "NXRADIO|{""ev"":""s"",""in"":1,""x"":1,""y"":2,""z"":3,""alive"":true,""w"":""Altis"",""s"":7}"'),
  parseLine('12:00:00 NXRADIO|{"ev":"s","in":1,"x":1,"y":2,"z":3,"alive":true,"w":"Altis","s":7}'));
assert.strictEqual(parseLine('12:00:00 "NXRADIO|{""ev"":""ready"",""v"":1}"').ready, true);

// --- acompanhando um .rpt de verdade (arquivo temporário)
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nxrpt-'));
const file = path.join(dir, 'arma3_2026-12-18_10-00-00.rpt');
fs.writeFileSync(file, 'linha antiga do Arma\n');

const tail = new RptTail({ dirs: [dir], intervalMs: 50 });
const states = [], statuses = [];
tail.on('state', (s) => states.push(s));
tail.on('status', (s) => statuses.push(s));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  tail.start();
  await wait(150);
  assert.strictEqual(statuses[0], 'waiting'); // achou o .rpt, mod ainda não falou

  fs.appendFileSync(file, 'NXRADIO|{"ev":"ready","v":1}\n');
  fs.appendFileSync(file, 'NXRADIO|{"ev":"s","in":1,"x":100,"y":200,"z":5,"alive":true}\n');
  await wait(200);
  assert.ok(statuses.includes('connected'));
  assert.deepStrictEqual(states.at(-1), { inGame: true, alive: true, pos: [100, 200, 5], has: null, world: null, ranges: null, session: null, side: null, group: null });

  // linha escrita pela metade não pode quebrar nada
  fs.appendFileSync(file, 'NXRADIO|{"ev":"s","in":1,"x":300,');
  await wait(150);
  assert.strictEqual(states.at(-1).pos[0], 100);
  fs.appendFileSync(file, '"y":400,"z":5,"alive":true}\n');
  await wait(150);
  assert.deepStrictEqual(states.at(-1).pos, [300, 400, 5]);

  // jogador saiu da missão
  fs.appendFileSync(file, 'NXRADIO|{"ev":"s","in":0}\n');
  await wait(150);
  assert.strictEqual(states.at(-1).inGame, false);

  // Arma reiniciado = .rpt novo
  await wait(30);
  const file2 = path.join(dir, 'arma3_2026-12-18_11-00-00.rpt');
  fs.writeFileSync(file2, 'NXRADIO|{"ev":"s","in":1,"x":7,"y":8,"z":9,"alive":true}\n');
  fs.utimesSync(file2, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
  await wait(200);
  assert.deepStrictEqual(states.at(-1).pos, [7, 8, 9]);

  tail.stop();
  fs.rmSync(dir, { recursive: true, force: true });

  // pasta sem Arma
  const t2 = new RptTail({ dirs: [path.join(dir, 'nao-existe')], intervalMs: 50 });
  const st2 = [];
  t2.on('status', (s) => st2.push(s));
  t2.start(); await wait(100); t2.stop();
  assert.deepStrictEqual(st2, ['no-arma']);

  // .rpt que some no meio da leitura não derruba o app
  const t3 = new RptTail({ dirs: [], intervalMs: 50 });
  t3.tick = () => { fs.statSync(path.join(dir, 'sumiu.rpt')); };
  assert.doesNotThrow(() => { t3.start(); t3.stop(); });

  console.log('rpt.test.js OK');
})().catch((e) => { console.error(e); process.exit(1); });
