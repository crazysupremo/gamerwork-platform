'use strict';
/**
 * Núcleo do servidor NEXT RADIO. attach() encaixa o rádio em um servidor HTTP que já existe:
 *  - sozinho (server/index.js), na raiz
 *  - dentro do site NEXT GAME (server.js do site), em /radio
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const { Server } = require('socket.io');
const { audience, roomOf, sanitizeRadios, RANGES, RADIO_TYPES, MAX_RANGE } = require('./world');
const { getTerrain } = require('./terrain');
const ENV = { terrain: (w) => getTerrain(w) };

// Códigos de convite. TROQUE em produção (variáveis de ambiente).
const CODE_TALK = process.env.INVITE_TALK || 'FALAR';     // entra e fala; aceita vários, separados por vírgula
const CODE_LISTEN = process.env.INVITE_LISTEN || 'OUVIR'; // só ouve (sem microfone)
const TALK_CODES = new Set(CODE_TALK.split(',').map((c) => c.trim().toUpperCase()).filter(Boolean));

const MAX_USERS = Number(process.env.RADIO_MAX_USERS) || 60; // áudio em malha: muito mais que isso não funciona bem

let io = null; // criado em attach()
function iceServers() {
  // TURN é necessário para quem está atrás de NAT difícil. Ex.: TURN_URL=turn:meuserver:3478
  const list = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (process.env.TURN_URL) list.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER, credential: process.env.TURN_PASS });
  return list;
}

/* ------------------------------------------------------------------ estado */
// freq: rádio automático do jogo (vale também para os canais de dentro). Sem freq = rádio geral.
const channels = [
  { id: 'lobby', name: 'Lobby', parent: null },
  { id: 'game', name: 'Em jogo', parent: null }, // automático: entra e sai sozinho com a partida
  { id: 'arma', name: 'Arma 3', parent: null },
  { id: 'alpha', name: 'Alpha', parent: 'arma' },
  { id: 'bravo', name: 'Bravo', parent: 'arma' },
  { id: 'cmd', name: 'Comando', parent: 'arma' },
  { id: 'ddtank', name: 'DDTank', parent: null, freq: '46.000' },
  { id: 'dd1', name: 'Equipe 1', parent: 'ddtank' },
  { id: 'dd2', name: 'Equipe 2', parent: 'ddtank' },
  { id: 'dd3', name: 'Equipe 3', parent: 'ddtank' },
  { id: 'outros', name: 'Outros jogos', parent: null, freq: '47.000' },
  { id: 'sala1', name: 'Sala 1', parent: 'outros' },
  { id: 'sala2', name: 'Sala 2', parent: 'outros' },
  { id: 'sala3', name: 'Sala 3', parent: 'outros' },
  { id: 'rest', name: 'Descanso', parent: null },
];
const channelIds = new Set(channels.map((c) => c.id).filter((id) => id !== 'game'));
/** @type {Map<string, any>} */
const users = new Map();

const publicUser = (u) => ({
  id: u.id,
  name: u.name,
  channelId: u.channelId,
  listenOnly: u.listenOnly,
  talking: u.ptt ? u.ptt.mode : null,
  inGame: !!(u.game && u.game.alive !== false),
});
// só quem entrou (com código válido) recebe a lista de pessoas
const toAll = (event, payload) => { for (const id of users.keys()) io.to(id).emit(event, payload); };
const broadcastState = () => toAll('state', { channels, users: [...users.values()].map(publicUser) });
let stateQueued = false;
const queueState = () => { // junta várias mudanças seguidas num só envio
  if (stateQueued) return;
  stateQueued = true;
  setTimeout(() => { stateQueued = false; broadcastState(); }, 60);
};

/* ----------------------------------------------------------------- áudio */
/** Recalcula quem ouve `talker` e avisa todo mundo envolvido. */
function refreshTalker(talker) {
  const next = talker.ptt ? audience(users, talker, talker.ptt, ENV) : [];
  const nextIds = new Set(next.map((a) => a.id));
  // quem parou de ouvir
  for (const id of talker.heardBy) {
    if (!nextIds.has(id)) io.to(id).emit('hear', { from: talker.id, on: false });
  }
  for (const a of next) {
    io.to(a.id).emit('hear', { from: talker.id, on: true, voice: a.voice, radio: a.radio, noise: a.noise });
  }
  talker.heardBy = nextIds;
  talker.socket.emit('audience', { ids: [...nextIds] }); // o microfone só é enviado a estes
}

// Posições mudam: recalcula quem está falando, a cada 500 ms.
setInterval(() => {
  for (const u of users.values()) if (u.ptt) refreshTalker(u);
}, 500);

const clean = (s, max) => String(s || '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/* ------------------------------------------------------------------ socket */
function onConnection(socket) {
  let me = null;
  let stateCount = 0;
  const stateTimer = setInterval(() => { stateCount = 0; }, 1000);

  // Dado malformado vindo de um cliente não pode derrubar o servidor inteiro.
  const on = (event, fn) => socket.on(event, (...args) => {
    try { fn(...args); } catch (err) { console.warn(`evento "${event}" ignorado:`, err.message); }
  });

  on('join', (data, ack) => {
    if (me || typeof ack !== 'function') return;
    const code = clean(data && data.code, 32).toUpperCase();
    const listenOnly = code === CODE_LISTEN.toUpperCase();
    if (!listenOnly && !TALK_CODES.has(code)) return ack({ ok: false, error: 'Código inválido.' });
    let name = clean(data && data.name, 24);
    if (name.length < 2) return ack({ ok: false, error: 'Nome muito curto (mín. 2 letras).' });
    if (users.size >= MAX_USERS) return ack({ ok: false, error: 'O rádio está cheio agora. Tente mais tarde.' });
    const taken = new Set([...users.values()].map((u) => u.name.toLowerCase()));
    if (taken.has(name.toLowerCase())) name = `${name}${Math.floor(Math.random() * 90 + 10)}`;

    me = {
      id: socket.id, socket, name, listenOnly, muted: false,
      channelId: 'lobby', backTo: 'lobby', game: null, radios: [], ptt: null, heardBy: new Set(),
    };
    const peers = [...users.keys()];
    users.set(me.id, me);
    ack({ ok: true, me: publicUser(me), peers, ranges: RANGES, radioTypes: RADIO_TYPES });
    broadcastState();
  });

  on('channel:join', (id) => {
    if (!me || !channelIds.has(id)) return;
    me.backTo = id;
    if (me.game) return; // na partida fica em "Em jogo"; a escolha vale quando sair
    me.channelId = id;
    if (me.ptt) refreshTalker(me);
    queueState();
  });

  on('radio:set', (list) => {
    if (!me) return;
    me.radios = sanitizeRadios(list);
  });

  on('ptt:start', (p) => {
    if (!me || me.listenOnly) return;
    const mode = ['channel', 'proximity', 'radio'].includes(p && p.mode) ? p.mode : null;
    if (!mode) return;
    me.ptt = { mode, range: p.range, radio: num(p.radio) };
    refreshTalker(me);
    queueState();
  });

  on('ptt:stop', () => {
    if (!me || !me.ptt) return;
    me.ptt = null;
    refreshTalker(me);
    queueState();
  });

  // posição vinda do jogo (app desktop lendo o Arma 3) ou do simulador
  on('game:state', (s) => {
    if (!me || ++stateCount > 12) return;
    const before = publicUser(me);
    const roomBefore = roomOf(me), wasAlive = !me.game || me.game.alive;
    if (!s || !s.inGame) {
      if (!me.game) return;
      me.game = null;
      me.channelId = me.backTo; // volta para o canal em que estava
      if (me.ptt) refreshTalker(me);
      queueState();
      return;
    }
    // has = quais rádios a pessoa TEM no jogo (curto/médio/longo); sem isso, não há restrição
    const has = s.has && typeof s.has === 'object' ? { sr: !!s.has.sr, mr: !!s.has.mr, lr: !!s.has.lr } : null;
    // world = nome do mapa (para achar o relevo); ranges = alcance real dos rádios segundo o jogo
    const world = /^[A-Za-z0-9_.-]{1,64}$/.test(String(s.world || '')) ? String(s.world) : null;
    const ranges = s.ranges && typeof s.ranges === 'object'
      ? { sr: Math.min(MAX_RANGE.sr, num(s.ranges.sr)), mr: Math.min(MAX_RANGE.mr, num(s.ranges.mr)), lr: Math.min(MAX_RANGE.lr, num(s.ranges.lr)) }
      : null;
    const session = Number.isInteger(s.session) ? s.session : null; // qual servidor do Arma (ver roomOf)
    const prevWorld = me.game && me.game.world;
    me.game = { pos: [num(s.pos && s.pos[0]), num(s.pos && s.pos[1]), num(s.pos && s.pos[2])], alive: s.alive !== false, has, world, ranges, session };
    me.channelId = 'game';
    if (world && world !== prevWorld) socket.emit('env', { world, terrain: !!getTerrain(world) });
    if (me.ptt && wasAlive && !me.game.alive) { me.ptt = null; refreshTalker(me); } // morreu falando: corta
    else if (me.ptt && roomOf(me) !== roomBefore) refreshTalker(me);
    // a posição muda 2x por segundo, mas só avisa todo mundo quando algo VISÍVEL na lista mudou
    const after = publicUser(me);
    if (after.inGame !== before.inGame || after.talking !== before.talking || after.channelId !== before.channelId) queueState();
  });

  // sinalização WebRTC (só repassa entre dois usuários conectados)
  on('signal', (msg) => {
    const { to, data } = msg || {};
    if (!me || !users.has(to) || !data) return;
    io.to(to).emit('signal', { from: me.id, data });
  });

  on('disconnect', () => {
    clearInterval(stateTimer);
    if (!me) return;
    me.ptt = null;
    refreshTalker(me);
    users.delete(me.id);
    for (const u of users.values()) u.heardBy.delete(me.id);
    toAll('peer:left', me.id);
    broadcastState();
  });
}

// muda quando algum arquivo da tela muda: as telas abertas percebem e recarregam sozinhas
const CLIENT = path.join(__dirname, '..', 'client');
const BUILD = fs.readdirSync(CLIENT).sort().reduce((h, f) => h.update(f).update(fs.readFileSync(path.join(CLIENT, f))), crypto.createHash('sha1')).digest('hex').slice(0, 12);

/** base = '' (raiz) ou '/radio'. Usa um caminho de socket próprio: não se mistura com o socket.io do site. */
function attach({ app, server, base = '' }) {
  app.get(`${base}/config`, (_req, res) => res.set('Cache-Control', 'no-store').json({ iceServers: iceServers(), build: BUILD }));
  app.use(base || '/', express.static(CLIENT));
  io = new Server(server, { path: `${base}/socket.io`, maxHttpBufferSize: 1e5, destroyUpgrade: false });
  io.on('connection', onConnection);
  return io;
}

module.exports = { attach, users, CODE_TALK, CODE_LISTEN };
