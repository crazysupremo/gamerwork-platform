'use strict';
/* NEXT RADIO — cliente. Áudio: WebRTC (malha) + WebAudio (efeito de rádio).
   O servidor decide quem ouve quem; aqui só obedecemos ('audience' e 'hear'). */

const $ = (s) => document.querySelector(s);
const socket = io({ path: new URL('socket.io', document.baseURI).pathname }); // vale na raiz e em /radio/

let me = null;
let canTalk = false;
let state = { channels: [], users: [] };
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let game = { inGame: false, alive: true, pos: [0, 0, 0], has: null, world: null, ranges: null, session: null };
let env = null; // {world, terrain:boolean} — se o servidor tem o relevo deste mapa

let ctx = null, master = null, noiseSrc = null;
let micStream = null, micTrack = null;
const peers = new Map(); // id -> {id, pc, tx, chain, hear, pending, remoteSet}
let audience = new Set();
let active = null; // 'voice' | 'chan' | 'radio0' | 'radio1'

/* ------------------------------------------------------------------ login */
const saved = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) { /* sem storage */ } };

$('#in-name').value = saved('nxr.name', '');
const qs = new URLSearchParams(location.search);
if (qs.get('name')) $('#in-name').value = qs.get('name');
if (qs.get('code')) $('#in-code').value = qs.get('code');
$('#btn-join').onclick = join;
['#in-name', '#in-code'].forEach((s) => $(s).addEventListener('keydown', (e) => e.key === 'Enter' && join()));
if (qs.get('name') && qs.get('code')) $('#btn-join').focus(); // link de convite: 1 clique para entrar

let creds = null;      // guardados depois de entrar, para voltar sozinho se a conexão cair
let joining = false;
const note = (t) => { $('#talk-note').textContent = t; };

function startAudio() {
  if (ctx) return; // tentar de novo (código errado, por exemplo) reaproveita o mesmo áudio
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  master = ctx.createGain();
  master.gain.value = Number($('#master').value);
  master.connect(ctx.destination);
  makeNoise();
}

async function join() {
  if (joining || me) return;
  $('#login-err').textContent = '';
  const name = $('#in-name').value.trim();
  const code = $('#in-code').value.trim();
  if (!name || !code) return ($('#login-err').textContent = 'Preencha nome e código.');
  save('nxr.name', name);

  joining = true;
  $('#btn-join').disabled = true;
  try {
    startAudio(); // precisa ser dentro do clique (regra dos navegadores para áudio)
    await ctx.resume();
    try { iceServers = (await (await fetch('config')).json()).iceServers || iceServers; } catch (_) { /* usa o padrão */ }
    await enter({ name, code });
  } catch (err) {
    $('#login-err').textContent = err.message;
  } finally {
    joining = false;
    $('#btn-join').disabled = false;
  }
}

async function openMic() {
  if (micTrack && micTrack.readyState === 'live') return true;
  if (!navigator.mediaDevices) { // navegadores só liberam microfone em https:// ou localhost
    note('Microfone indisponível: este endereço não usa HTTPS. Você só vai ouvir.');
    return false;
  }
  try {
    micStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: false },
    });
    micTrack = micStream.getAudioTracks()[0];
    return true;
  } catch (_) {
    note('Microfone bloqueado ou não encontrado: você só vai ouvir.');
    return false;
  }
}

const gone = new Set(); // quem saiu enquanto eu entrava
async function enter({ name, code }) {
  gone.clear();
  const res = await new Promise((ok, fail) => {
    socket.timeout(8000).emit('join', { name, code }, (err, r) => (err ? fail(new Error('O servidor não respondeu. Tente de novo.')) : ok(r)));
  });
  if (!res || !res.ok) throw new Error((res && res.error) || 'Não foi possível entrar.');
  creds = { name, code };
  me = res.me;
  note(me.listenOnly ? 'Você entrou como ouvinte: escuta rádio e canais, mas não fala.' : '');
  canTalk = !me.listenOnly;
  if (canTalk) canTalk = await openMic();
  if (!me) return; // caiu enquanto esperava a permissão do microfone
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#who').innerHTML = `<b>${esc(me.name)}</b> · ${canTalk ? 'com microfone' : 'só ouvindo'}`;
  document.querySelectorAll('.ptt').forEach((b) => (b.disabled = !canTalk));
  renderTree();
  buildRadios();
  markRadios();
  sendRadios();
  if (game.inGame) sendGame(game);
  // quem entra liga para os que já estão (menos quem saiu enquanto o microfone era liberado)
  for (const id of res.peers) if (!peers.has(id) && !gone.has(id)) offerTo(id);
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ------------------------------------------------------------ WebRTC mesh */
function makePeer(id) {
  const pc = new RTCPeerConnection({ iceServers });
  const p = { id, pc, tx: null, chain: null, hear: null, pending: [], remoteSet: false };
  pc.onicecandidate = (e) => e.candidate && socket.emit('signal', { to: id, data: { cand: e.candidate } });
  pc.ontrack = (e) => attachRemote(p, e);
  peers.set(id, p);
  return p;
}

async function offerTo(id) {
  const p = makePeer(id);
  p.tx = p.pc.addTransceiver('audio', { direction: canTalk ? 'sendrecv' : 'recvonly' });
  await p.pc.setLocalDescription(await p.pc.createOffer());
  socket.emit('signal', { to: id, data: { desc: p.pc.localDescription } });
}

socket.on('signal', async ({ from, data }) => {
  let p = peers.get(from);
  try {
    if (data.desc) {
      if (!p) p = makePeer(from);
      await p.pc.setRemoteDescription(data.desc);
      p.remoteSet = true;
      for (const c of p.pending.splice(0)) await p.pc.addIceCandidate(c).catch(() => {});
      if (data.desc.type === 'offer') {
        p.tx = p.pc.getTransceivers().find((t) => t.receiver && t.receiver.track && t.receiver.track.kind === 'audio');
        p.tx.direction = canTalk ? 'sendrecv' : 'recvonly';
        await p.pc.setLocalDescription(await p.pc.createAnswer());
        socket.emit('signal', { to: from, data: { desc: p.pc.localDescription } });
        applyAudience();
      }
    } else if (data.cand && p) {
      if (p.remoteSet) await p.pc.addIceCandidate(data.cand).catch(() => {});
      else p.pending.push(data.cand);
    }
  } catch (err) { console.warn('signal', err); }
});

function dropPeer(id) {
  const p = peers.get(id);
  if (!p) return;
  try { p.pc.close(); } catch (_) { /* já fechado */ }
  if (p.chain) { // senão o chiado dele continua ligado na saída
    noiseSrc.disconnect(p.chain.noise);
    for (const n of [p.chain.src, p.chain.clean, p.chain.rad, p.chain.noise]) n.disconnect();
    p.keep.srcObject = null;
  }
  peers.delete(id);
}
socket.on('peer:left', (id) => { gone.add(id); dropPeer(id); });

/* ------------------------------------------------------- áudio de entrada */
function makeNoise() {
  const len = ctx.sampleRate * 2;
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  noiseSrc = ctx.createBufferSource();
  noiseSrc.buffer = buf;
  noiseSrc.loop = true;
  noiseSrc.start();
}
function distCurve() {
  const n = 256, c = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = (i / (n - 1)) * 2 - 1; c[i] = Math.tanh(x * 2.2); }
  return c;
}
function attachRemote(p, e) {
  const stream = e.streams[0] || new MediaStream([e.track]);
  // Chrome só entrega áudio remoto ao WebAudio se o stream também estiver num elemento de mídia
  const keep = new Audio();
  keep.srcObject = stream; keep.muted = true; keep.play().catch(() => {});
  const src = ctx.createMediaStreamSource(stream);
  const clean = ctx.createGain(); clean.gain.value = 0;
  const hp = ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 380;
  const lp = ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3200;
  const sh = ctx.createWaveShaper(); sh.curve = distCurve();
  const rad = ctx.createGain(); rad.gain.value = 0;
  const noise = ctx.createGain(); noise.gain.value = 0;
  src.connect(clean); clean.connect(master);
  src.connect(hp); hp.connect(lp); lp.connect(sh); sh.connect(rad); rad.connect(master);
  noiseSrc.connect(noise); noise.connect(master);
  p.chain = { src, clean, rad, noise };
  p.keep = keep;
  if (p.hear) applyHear(p, p.hear);
}
const ramp = (param, v) => { param.cancelScheduledValues(ctx.currentTime); param.setTargetAtTime(v, ctx.currentTime, 0.015); };

function chirp(open) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.type = 'square'; o.frequency.value = open ? 1250 : 850;
  g.gain.value = 0.04;
  o.connect(g); g.connect(master);
  o.start(); o.stop(ctx.currentTime + 0.07);
}
function applyHear(p, h) {
  const c = p.chain;
  const v = h.on ? h.voice || 0 : 0;   // voz direta (quem está do lado ouve normal)
  const r = h.on ? h.radio || 0 : 0;   // via rádio (com efeito)
  ramp(c.clean.gain, v);
  ramp(c.rad.gain, r * 1.4);
  ramp(c.noise.gain, r ? (h.noise || 0) * 0.18 : 0);
  const heardRadio = r > 0;
  if (heardRadio !== !!p.heardRadio) chirp(heardRadio);
  p.heardRadio = heardRadio;
}
socket.on('hear', (h) => {
  const p = peers.get(h.from);
  if (!p) return;
  p.hear = h;
  if (p.chain) applyHear(p, h);
});
$('#master').oninput = (e) => master && ramp(master.gain, Number(e.target.value));

/* ------------------------------------------------------- áudio de saída */
// O servidor diz quem pode ouvir; o microfone só é enviado a esses (e mais ninguém).
socket.on('audience', ({ ids }) => { audience = new Set(ids); applyAudience(); });
function applyAudience() {
  for (const p of peers.values()) {
    if (!p.tx || !p.tx.sender) continue;
    const want = micTrack && audience.has(p.id) ? micTrack : null;
    if (p.sending !== !!want) { p.sending = !!want; p.tx.sender.replaceTrack(want).catch(() => {}); }
  }
}

/* -------------------------------------------------------------------- PTT */
function modeFor(kind) {
  if (kind === 'chan') return { mode: 'channel', range: $('#range').value };
  if (kind === 'voice') return game.inGame ? { mode: 'proximity', range: $('#range').value } : { mode: 'channel' };
  return { mode: 'radio', radio: Number(kind.slice(5)) };
}
function ptt(kind, down) {
  if (!canTalk || !me) return;
  if (down) {
    if (active === kind) return;
    if (active) socket.emit('ptt:stop');
    active = kind;
    socket.emit('ptt:start', modeFor(kind));
  } else {
    if (active !== kind) return;
    active = null;
    socket.emit('ptt:stop');
  }
  document.querySelectorAll('.ptt').forEach((b) => b.classList.toggle('down', b.dataset.k === active));
}
document.querySelectorAll('.ptt').forEach((b) => {
  const k = b.dataset.k;
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); ptt(k, true); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, () => ptt(k, false)));
});
const KEYS = saved('nxr.keys', { KeyV: 'voice', KeyC: 'chan', KeyB: 'radio0', KeyN: 'radio1' });
const typing = (t) => t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) && t.type !== 'range' && t.type !== 'checkbox';
// com Ctrl/Cmd é atalho (copiar, colar...), não é falar; no Mac o keyup nem chega e o microfone ficaria aberto
addEventListener('keydown', (e) => { if (!e.repeat && !e.ctrlKey && !e.metaKey && KEYS[e.code] && !typing(e.target)) ptt(KEYS[e.code], true); });
addEventListener('keyup', (e) => { if (KEYS[e.code]) ptt(KEYS[e.code], false); });
addEventListener('blur', () => { if (active) ptt(active, false); });

/* ------------------------------------------------------------------ rádios */
const radios = saved('nxr.radios', [
  { freq: '45.500', key: '', vol: 0.8, on: true, type: 'sr' },
  { freq: '', key: '', vol: 0.8, on: false, type: 'lr' },
]);
radios.forEach((r, i) => { if (!r.type) r.type = i ? 'lr' : 'sr'; });
const TYPE_NAME = { sr: 'Curto · 2 km', mr: 'Médio · 8 km', lr: 'Longo · 30 km' };
function buildRadios() {
  const box = $('#radios');
  box.innerHTML = '';
  radios.forEach((r, i) => {
    const row = document.createElement('div');
    row.className = 'radio';
    row.dataset.i = i;
    row.innerHTML = `
      <div class="n">R${i + 1}</div>
      <label>Frequência<input data-f="freq" value="${esc(r.freq)}" placeholder="45.500"></label>
      <label>Chave<input data-f="key" value="${esc(r.key)}" placeholder="(opcional)"></label>
      <label>Volume<input data-f="vol" type="range" min="0" max="1" step="0.05" value="${r.vol}"></label>
      <div></div>
      <label>Tipo<select data-f="type">${Object.keys(TYPE_NAME).map((k) => `<option value="${k}" ${r.type === k ? 'selected' : ''}>${TYPE_NAME[k]}</option>`).join('')}</select></label>
      <div class="on"><input data-f="on" type="checkbox" ${r.on ? 'checked' : ''}> ligado</div>
      <div class="nope-msg hint" hidden>Você não tem esse rádio no jogo.</div>`;
    row.querySelectorAll('[data-f]').forEach((el) => {
      el.addEventListener('input', () => {
        const f = el.dataset.f;
        r[f] = el.type === 'checkbox' ? el.checked : el.type === 'range' ? Number(el.value) : el.value;
        save('nxr.radios', radios);
        sendRadios();
        markRadios();
      });
    });
    box.appendChild(row);
  });
}
const sendRadios = () => me && socket.emit('radio:set', radios);
// no jogo, só vale o rádio que o personagem TEM: os outros ficam apagados
function markRadios() {
  document.querySelectorAll('#radios .radio').forEach((row) => {
    const r = radios[Number(row.dataset.i)];
    const nope = !!(game.inGame && game.has && !game.has[r.type]);
    row.classList.toggle('nope', nope);
    row.querySelector('.nope-msg').hidden = !nope;
  });
}

/* ------------------------------------------------------------------ canais */
socket.on('state', (s) => { state = s; renderTree(); });
let lastTree = '';
function renderTree() {
  const root = $('#tree');
  const byParent = (p) => state.channels.filter((c) => c.parent === p);
  const usersOf = (id) => state.users.filter((u) => u.channelId === id);
  const myCh = (state.users.find((u) => me && u.id === me.id) || {}).channelId;
  const node = (c) => {
    const us = usersOf(c.id);
    const kids = byParent(c.id);
    return `<li>
      <div class="ch ${c.id === myCh ? 'cur' : ''}" data-ch="${c.id}">
        <span>${kids.length ? '▾' : '#'}</span><span>${esc(c.name)}</span><span class="cnt">${us.length || ''}</span>
      </div>
      ${us.map((u) => `<div class="usr ${u.talking ? 'talking' : ''} ${u.talking === 'radio' ? 'via-radio' : ''} ${me && u.id === me.id ? 'me' : ''}">
          <span class="dot"></span><span>${esc(u.name)}</span>
          ${u.listenOnly ? '<span class="tag">ouvindo</span>' : ''}${u.inGame ? '<span class="tag game">jogo</span>' : ''}
        </div>`).join('')}
      ${kids.length ? `<ul>${kids.map(node).join('')}</ul>` : ''}
    </li>`;
  };
  const html = `<ul>${byParent(null).map(node).join('')}</ul>`;
  if (html === lastTree) return;
  lastTree = html;
  root.innerHTML = html;
}
// no aperto (e não no clique): a lista é redesenhada enquanto os outros falam e o clique se perderia
let myChannel = 'lobby';
$('#tree').addEventListener('pointerdown', (e) => {
  const el = e.target.closest('[data-ch]');
  if (!el || !me || e.button !== 0) return;
  if (el.dataset.ch === 'game') return; // "Em jogo" é automático
  myChannel = el.dataset.ch;
  socket.emit('channel:join', myChannel);
});

/* -------------------------------------------------------------------- jogo */
function sendGame(s) {
  game = { inGame: !!s.inGame, alive: s.alive !== false, pos: s.pos || [0, 0, 0], has: s.has || null, world: s.world || null, ranges: s.ranges || null, session: s.session ?? null };
  if (me) socket.emit('game:state', game);
  const el = $('#game-status');
  el.classList.toggle('on', game.inGame);
  el.textContent = game.inGame
    ? `No jogo · X ${Math.round(game.pos[0])} Y ${Math.round(game.pos[1])} · ${game.alive ? 'vivo' : 'morto'}` +
      (game.world ? ` · mapa ${game.world}${env && env.world === game.world ? (env.terrain ? ' (relevo ✓)' : ' (sem relevo: montanha não bloqueia)') : ''}` : '') +
      (game.has ? ` · rádios: ${['sr', 'mr', 'lr'].map((k) => `${{ sr: 'curto', mr: 'médio', lr: 'longo' }[k]} ${game.has[k] ? '✓' : '✗'}`).join(' ')}` : '')
    : 'Sem dados do jogo';
  const match = $('#match-note');
  match.hidden = !game.inGame;
  match.textContent = !game.alive
    ? 'Você morreu: até renascer, só fala e ouve outros mortos desta partida.'
    : game.session === -1
      ? 'Editor ou um jogador: você está sozinho nesta partida. Para ouvir outras pessoas, entrem no mesmo servidor.'
      : 'Na partida você só ouve quem também está nela com o NEXT RADIO. Ao sair do jogo, volta para o seu canal.';
  markRadios();
}
// app desktop (Electron) alimenta posição real do Arma 3 e teclas globais
if (window.nx) {
  $('#sim').classList.add('hidden');
  window.nx.onGame(sendGame);
  const MSG = {
    'no-arma': 'Arma 3 não encontrado (abra o jogo com o mod @NextRadio).',
    waiting: 'Arma 3 detectado, aguardando o mod @NextRadio…',
    connected: 'Arma 3 conectado · plugin ativo',
  };
  window.nx.onStatus((s) => {
    const el = $('#arma-status');
    el.classList.remove('hidden');
    el.classList.toggle('on', s === 'connected');
    el.textContent = MSG[s] || s;
  });
  // tecla global também dispara quando se digita na própria janela (ex.: "BRAVO" na chave): aí não é para falar
  window.nx.onPtt((kind, down) => { if (!down || !(document.hasFocus() && typing(document.activeElement))) ptt(kind, down); });
  if (window.nx.openServer) {
    $('#btn-server').classList.remove('hidden');
    $('#btn-server').onclick = () => window.nx.openServer();
  }
}
// simulador para testar sem o Arma 3
const simSend = () => {
  if (window.nx) return;
  if ($('#sim-on').checked) sendGame({ inGame: true, alive: !$('#sim-dead').checked, pos: [Number($('#sim-x').value), Number($('#sim-y').value), 0], has: { sr: $('#sim-sr').checked, mr: $('#sim-mr').checked, lr: $('#sim-lr').checked } });
  else if (game.inGame) sendGame({ inGame: false });
};
['#sim-on', '#sim-x', '#sim-y', '#sim-dead', '#sim-sr', '#sim-mr', '#sim-lr'].forEach((s) => $(s).addEventListener('input', () => {
  $('#sim-xv').textContent = $('#sim-x').value; $('#sim-yv').textContent = $('#sim-y').value; simSend();
}));
setInterval(() => $('#sim-on').checked && simSend(), 500);

socket.on('env', (e) => { env = e; sendGame(game); });
socket.on('disconnect', () => {
  if (!me) return;
  me = null;
  if (active) { active = null; document.querySelectorAll('.ptt').forEach((b) => b.classList.remove('down')); }
  audience = new Set();
  for (const id of [...peers.keys()]) dropPeer(id);
  note('Conexão perdida. Reconectando…');
});
socket.on('connect', async () => {
  if (!creds || me) return;
  try {
    const back = myChannel;
    await enter(creds);
    if (back !== 'lobby') socket.emit('channel:join', back);
  } catch (err) { note(`Não foi possível voltar: ${err.message}`); }
});
