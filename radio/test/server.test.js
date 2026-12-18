'use strict';
/**
 * Teste dos eventos do servidor SEM rede: troca `express` e `socket.io` por
 * versões de mentira (EventEmitter) e dispara os eventos como um cliente faria.
 * (Teste de áudio/WebRTC de verdade precisa de navegadores — ver README.)
 */
const assert = require('assert');
const Module = require('module');
const { EventEmitter } = require('events');

const sockets = new Map();
const sent = []; // {to, event, payload}

class FakeSocket extends EventEmitter {
  constructor(id) { super(); this.id = id; this.handshake = {}; }
  emit(ev, ...args) { // eventos do SERVIDOR para o cliente ficam registrados
    sent.push({ to: this.id, event: ev, payload: args[0] });
    return true;
  }
  // evento do CLIENTE para o servidor: chama direto os handlers registrados com socket.on
  client(ev, ...args) { for (const fn of this.listeners(ev)) fn(...args); }
}
class FakeIO extends EventEmitter {
  constructor() { super(); FakeIO.last = this; }
  to(id) { return { emit: (event, payload) => sent.push({ to: id, event, payload }) }; }
  emit(event, payload) { sent.push({ to: '*', event, payload }); return true; }
  connect(id) { const s = new FakeSocket(id); sockets.set(id, s); super.emit('connection', s); return s; }
}
const fakeExpress = () => ({ use() {}, get() {} });
fakeExpress.static = () => () => {};

const realLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'express') return fakeExpress;
  if (request === 'socket.io') return { Server: FakeIO };
  if (request === 'http') return { createServer: () => ({ listen() {} }) };
  return realLoad.call(this, request, ...rest);
};

process.env.INVITE_TALK = 'FALAR, Segundo-2,';
process.env.INVITE_LISTEN = 'OUVIR';
const { users } = require('../server/index.js');
const io = FakeIO.last;

const join = (id, name, code) => {
  const s = io.connect(id);
  let res;
  s.client('join', { name, code }, (r) => { res = r; });
  return { s, res };
};
const last = (to, event) => [...sent].reverse().find((m) => m.to === to && m.event === event);
const clearSent = () => { sent.length = 0; };

// 1) código errado é recusado; nome curto também
assert.strictEqual(join('x1', 'Joao', 'ERRADO').res.ok, false);
assert.strictEqual(join('x2', 'J', 'FALAR').res.ok, false);

assert.strictEqual(join('x3', 'Joao', '').res.ok, false); // vírgula sobrando não libera código vazio
assert.strictEqual(join('x4', 'Joao', 'FALAR, Segundo-2,').res.ok, false);
const two = join('x5', 'Joao', 'segundo-2'); // segundo código também entra e fala
assert.ok(two.res.ok && !users.get('x5').listenOnly);
two.s.client('disconnect');

// 2) entram: dois que falam e um convidado que só ouve
const A = join('A', 'Alpha1', 'FALAR');
const B = join('B', 'Bravo2', 'falar'); // sem diferença de maiúsculas
const G = join('G', 'Ouvinte', 'OUVIR');
assert.ok(A.res.ok && B.res.ok && G.res.ok);
assert.deepStrictEqual(G.res.peers.sort(), ['A', 'B']);
assert.strictEqual(users.get('G').listenOnly, true);

// 3) rádio na mesma frequência
const radio = (freq) => [{ freq, vol: 1, on: true }];
A.s.client('radio:set', radio('45.500'));
B.s.client('radio:set', radio('45.500'));
G.s.client('radio:set', radio('45.500'));

clearSent();
A.s.client('ptt:start', { mode: 'radio', radio: 0 });
const aud = last('A', 'audience');
assert.deepStrictEqual(aud.payload.ids.sort(), ['B', 'G']);
assert.strictEqual(last('G', 'hear').payload.on, true);
assert.ok(last('G', 'hear').payload.radio > 0);
assert.strictEqual(last('G', 'hear').payload.voice, 0);

// 4) soltar o PTT avisa quem ouvia
clearSent();
A.s.client('ptt:stop');
assert.strictEqual(last('B', 'hear').payload.on, false);
assert.deepStrictEqual(last('A', 'audience').payload.ids, []);

// 5) convidado "só ouvir" NÃO consegue falar
clearSent();
G.s.client('ptt:start', { mode: 'radio', radio: 0 });
assert.strictEqual(users.get('G').ptt, null);
assert.strictEqual(last('A', 'hear'), undefined);

// 6) canal: só quem está no mesmo canal
A.s.client('channel:join', 'alpha');
B.s.client('channel:join', 'bravo');
clearSent();
A.s.client('ptt:start', { mode: 'channel' });
assert.deepStrictEqual(last('A', 'audience').payload.ids, []);
B.s.client('channel:join', 'alpha');
clearSent();
A.s.client('ptt:stop');
A.s.client('ptt:start', { mode: 'channel' });
assert.deepStrictEqual(last('A', 'audience').payload.ids, ['B']);
A.s.client('ptt:stop');

// 7) proximidade usa posição do jogo
A.s.client('game:state', { inGame: true, alive: true, pos: [0, 0, 0] });
B.s.client('game:state', { inGame: true, alive: true, pos: [10, 0, 0] });
G.s.client('game:state', { inGame: true, alive: true, pos: [5, 0, 0] });
clearSent();
A.s.client('ptt:start', { mode: 'proximity', range: 'normal' });
assert.deepStrictEqual(last('A', 'audience').payload.ids.sort(), ['B', 'G']);
// B se afasta; o recálculo periódico/novo estado tira B da audiência
B.s.client('game:state', { inGame: true, alive: true, pos: [500, 0, 0] });
clearSent();
A.s.client('game:state', { inGame: true, alive: true, pos: [0, 0, 1] });
// (o recálculo roda no intervalo de 500 ms; forçamos com um novo ptt)
A.s.client('ptt:start', { mode: 'proximity', range: 'normal' });
assert.deepStrictEqual(last('A', 'audience').payload.ids, ['G']);

// 8) morrer corta a fala por proximidade/rádio
A.s.client('game:state', { inGame: true, alive: false, pos: [0, 0, 0] });
assert.strictEqual(users.get('A').ptt, null);

// 8b) a partida puxa para "Em jogo" e devolve para o canal de antes
assert.strictEqual(users.get('A').channelId, 'game');
A.s.client('channel:join', 'game'); // ninguém entra lá na mão
A.s.client('game:state', { inGame: false });
assert.strictEqual(users.get('A').channelId, 'alpha');
A.s.client('channel:join', 'game');
assert.strictEqual(users.get('A').channelId, 'alpha');
A.s.client('game:state', { inGame: true, alive: true, pos: [0, 0, 0], session: 5 });
A.s.client('channel:join', 'cmd'); // escolha feita durante o jogo vale ao sair
assert.strictEqual(users.get('A').channelId, 'game');
A.s.client('game:state', { inGame: false });
assert.strictEqual(users.get('A').channelId, 'cmd');

// 9) desconectar limpa tudo e avisa os outros
clearSent();
B.s.client('disconnect');
assert.ok(sent.some((m) => m.event === 'peer:left' && m.payload === 'B'));
assert.strictEqual(users.has('B'), false);

// 10) sinalização só entre usuários conectados
clearSent();
A.s.client('signal', { to: 'G', data: { sdp: 'x' } });
assert.strictEqual(last('G', 'signal').payload.from, 'A');
A.s.client('signal', { to: 'naoexiste', data: { sdp: 'x' } });
assert.strictEqual(sent.filter((m) => m.event === 'signal').length, 1);

// 11) dado malformado não derruba o servidor
const warn = console.warn; console.warn = () => {};
const X = io.connect('X');
assert.doesNotThrow(() => {
  X.client('join', { code: 'FALAR', name: { toString: 1 } }, () => {});
  for (const ev of ['signal', 'ptt:start', 'radio:set', 'game:state', 'channel:join']) {
    for (const bad of [null, 5, 'x', [null], { toString: 1 }]) A.s.client(ev, bad);
  }
});
console.warn = warn;

// 12) quem não entrou (sem código) não recebe nada
assert.ok(!sent.some((m) => m.to === '*'));

console.log('server.test.js OK');
process.exit(0); // encerra o setInterval do servidor
