'use strict';
/* NEXT RADIO — cliente. Áudio: WebRTC (malha) + WebAudio (efeito de rádio).
   O servidor decide quem ouve quem; aqui só obedecemos ('audience' e 'hear'). */

const $ = (s) => document.querySelector(s);
const socket = io({ path: new URL('socket.io', document.baseURI).pathname }); // vale na raiz e em /radio/

let me = null;
let canTalk = false;
let state = { channels: [], users: [] };
let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
let game = { inGame: false, alive: true, pos: [0, 0, 0], has: null, world: null, ranges: null, session: null, side: null, group: null };
let env = null; // {world, terrain:boolean} — se o servidor tem o relevo deste mapa

let ctx = null, master = null, noiseSrc = null;
let micStream = null, micTrack = null;
const peers = new Map(); // id -> {id, pc, tx, chain, hear, pending, remoteSet}
let audience = new Set();
let active = null; // 'voice' | 'radio0' | 'radio1'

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
const oldApp = !!(window.nx && !window.nx.overlayState); // programa instalado antes do símbolo e da atualização automática
const note = (t) => { $('#talk-note').textContent = t || (oldApp ? 'Seu programa está desatualizado. Baixe de novo em nextgameblue.stream/baixar-radio.html' : ''); };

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
    startVad();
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
  if (window.nx) save('nxr.code', code); // no programa, da próxima vez entra sozinho
  me = res.me;
  note(me.listenOnly ? 'Você entrou como ouvinte: escuta rádio e canais, mas não fala.' : '');
  canTalk = !me.listenOnly;
  if (canTalk) canTalk = await openMic();
  syncTalk();
  if (!me) return; // caiu enquanto esperava a permissão do microfone
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#who').innerHTML = `<b>${esc(me.name)}</b> · ${canTalk ? 'com microfone' : 'só ouvindo'}`;
  document.querySelectorAll('.ptt').forEach((b) => (b.disabled = !canTalk));
  renderTree();
  syncRadios();
  sendRadios();
  showNow();
  if (myChannel !== 'lobby') socket.emit('channel:join', myChannel);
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
    const want = active && micTrack && audience.has(p.id) ? (held ? micTrack : lateTrack) : null;
    if ((p.sending || null) !== want) { p.sending = want; p.tx.sender.replaceTrack(want).catch(() => {}); }
  }
}

/* ------------------------------------------------------------------ falar */
// Igual ao Task Force: a voz normal abre sozinha quando a pessoa fala; a tecla é só para o rádio.
//  held = tecla/botão apertado · vad = detectou voz · active = o que está no ar agora
let held = null, vad = false;
let vmode = saved('nxr.vmode', 'auto'); // 'auto' | 'ptt' (apertar V) | 'mute'
let sens = saved('nxr.sens', -50);      // dB: acima disso conta como fala
const RANGE_ORDER = ['whisper', 'normal', 'yell'];

function modeFor(kind) {
  if (kind === 'voice') return game.inGame ? { mode: 'proximity', range: $('#range').value } : { mode: 'channel', range: $('#range').value };
  return { mode: 'radio', radio: Number(kind.slice(5)) };
}
function syncTalk(again) {
  const want = !canTalk || !me || vmode === 'mute' ? null : held || (vmode === 'auto' && vad ? 'voice' : null);
  if (want !== active || (again && active)) {
    active = want;
    if (me) { if (active) socket.emit('ptt:start', modeFor(active)); else socket.emit('ptt:stop'); }
  }
  applyAudience(); // rádio usa o microfone direto; voz automática, o atrasado
  document.querySelectorAll('.ptt').forEach((b) => b.classList.toggle('down', b.dataset.k === active));
  $('#mic-now').textContent = !canTalk ? 'Só ouvindo' : active === 'voice' ? 'Falando' : active ? `Falando no rádio: ${radios[Number(active.slice(5))].name}`
    : { auto: 'Microfone pronto: é só falar', ptt: 'Segure V para falar', mute: 'Microfone desligado' }[vmode];
  pushUi();
}
function ptt(kind, down) {
  if (!/^(voice|radio[01])$/.test(kind) || (kind === 'voice' && vmode !== 'ptt')) return;
  if (down) held = kind; else if (held === kind) held = null; else return;
  syncTalk();
}
function setVmode(v) {
  if (!['auto', 'ptt', 'mute'].includes(v)) return;
  vmode = v; held = null; save('nxr.vmode', v);
  $('#vmode').value = v;
  $('#vad-row').hidden = v !== 'auto';
  $('[data-k=voice]').hidden = v !== 'ptt';
  syncTalk();
}
function setRange(v) {
  if (!RANGE_ORDER.includes(v)) return;
  $('#range').value = v; save('nxr.range', v);
  syncTalk(true);
}

let lateTrack = null; // microfone atrasado 0,2 s: o começo da palavra não se perde enquanto o servidor libera
let meter = null;
function startVad() {
  const src = ctx.createMediaStreamSource(micStream);
  meter = ctx.createAnalyser(); meter.fftSize = 2048;
  const late = ctx.createDelay(1); late.delayTime.value = 0.2;
  const out = ctx.createMediaStreamDestination();
  src.connect(meter); src.connect(late); late.connect(out);
  lateTrack = out.stream.getAudioTracks()[0];
}
let lastLoud = 0;
setInterval(() => {
  if (!meter || !me) return;
  const d = new Float32Array(meter.fftSize);
  meter.getFloatTimeDomainData(d);
  let sum = 0; for (const x of d) sum += x * x;
  const db = 10 * Math.log10(sum / d.length + 1e-10);
  $('#level').style.width = `${Math.max(0, Math.min(100, (db + 80) * 1.25))}%`;
  if (db > sens) lastLoud = Date.now();
  const on = Date.now() - lastLoud < 600; // não corta entre uma palavra e outra
  $('#level').classList.toggle('on', on);
  if (on !== vad) { vad = on; syncTalk(); }
}, 40);

document.querySelectorAll('.ptt').forEach((b) => {
  const k = b.dataset.k;
  b.addEventListener('pointerdown', (e) => { e.preventDefault(); ptt(k, true); });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, () => ptt(k, false)));
});
$('#range').value = saved('nxr.range', 'normal');
$('#range').onchange = (e) => setRange(e.target.value);
$('#vmode').onchange = (e) => setVmode(e.target.value);
$('#sens').value = -90 - sens; // para a direita = mais sensível
$('#sens').oninput = (e) => { sens = -90 - Number(e.target.value); save('nxr.sens', sens); };

const typing = (t) => t && /^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) && t.type !== 'range' && t.type !== 'checkbox';
const keyKind = (e) => (e.code === 'CapsLock' ? (e.ctrlKey ? 'radio1' : 'radio0') : e.code === 'KeyV' && !e.ctrlKey && !e.metaKey ? 'voice' : null);
const GLOBAL_KEYS = !!(window.nx && window.nx.globalKeys); // o programa já captura as teclas, com ou sem a janela em foco
addEventListener('keydown', (e) => { const k = keyKind(e); if (k && !e.repeat && !GLOBAL_KEYS && !typing(e.target)) ptt(k, true); });
addEventListener('keyup', (e) => {
  if (GLOBAL_KEYS) return;
  if (e.code === 'CapsLock') { ptt('radio0', false); ptt('radio1', false); } else if (e.code === 'KeyV') ptt('voice', false);
});
addEventListener('blur', () => { if (held && !GLOBAL_KEYS) { held = null; syncTalk(); } });

/* ------------------------------------------- símbolo por cima do jogo (programa) */
// O símbolo é outra janela: recebe uma cópia do estado e devolve comandos.
let lastUi = '';
function pushUi() {
  if (!window.nx || !window.nx.overlayState) return;
  const s = {
    joined: !!creds, online: !!me, canTalk, vmode, range: $('#range').value, master: Number($('#master').value), active, inGame: game.inGame,
    hearing: [...peers.values()].some((p) => p.heardRadio) ? 'radio' : [...peers.values()].some((p) => p.hear && p.hear.on) ? 'voice' : null,
    auto: autoRadio, radios: radios.map((r) => ({ ...r, nope: noRadio(r) })),
  };
  const j = JSON.stringify(s);
  if (j !== lastUi) { lastUi = j; window.nx.overlayState(s); }
}
function uiCommand(c) {
  if (c.t === 'vmode') setVmode(c.v);
  else if (c.t === 'range') setRange(c.v === 'next' ? RANGE_ORDER[(RANGE_ORDER.indexOf($('#range').value) + 1) % 3] : c.v);
  else if (c.t === 'master') { $('#master').value = c.v; $('#master').oninput({ target: $('#master') }); }
  else if (c.t === 'auto') setAuto(c.v);
  else if (c.t === 'radio') editRadio(c.i, c.f, c.v);
  pushUi();
}

/* ------------------------------------------------------------------ rádios */
// Automático (padrão): fora da partida, a frequência do jogo do canal (DDTank, Outros jogos) ou a geral; na partida do Arma 3, rádio 1 = esquadrão e rádio 2 = lado,
// calculados do que o mod informa. Quem muda de esquadrão muda de frequência junto, sem configurar nada.
// A chave é o lado: o adversário não escuta nem por coincidência de frequência.
const COMMON = '45.500';
const manual = saved('nxr.radios', [
  { freq: COMMON, key: '', vol: 0.8, on: true, type: 'sr' },
  { freq: '', key: '', vol: 0.8, on: false, type: 'lr' },
]);
manual.forEach((r, i) => { if (!r.type) r.type = i ? 'lr' : 'sr'; });
let autoRadio = saved('nxr.autoradio', true);
let radios = [];
const channelStore = window.nx ? localStorage : sessionStorage; // o programa volta para o mesmo canal ao reabrir
let myChannel = channelStore.getItem('nxr.channel') || 'lobby'; // o que a pessoa escolheu
const channel = (id) => state.channels.find((c) => c.id === id);
/** Jogo do canal em que a pessoa está: {name, freq} ou null (Lobby, Arma 3, Descanso = rádio geral). */
function channelGame() {
  const c = channel(myChannel);
  const top = c && c.parent ? channel(c.parent) : c;
  return top && top.freq ? top : null;
}
const synced = () => autoRadio && game.inGame && game.side !== null && game.group !== null;
function wantedRadios() {
  if (!autoRadio) return manual.map((r, i) => ({ ...r, name: `Rádio ${i + 1}` }));
  const vol = manual.map((r) => r.vol);
  if (!synced()) {
    const g = channelGame();
    return [{ name: g ? `Todos: ${g.name}` : 'Rádio geral', freq: g ? g.freq : COMMON, key: '', vol: vol[0], on: true, type: 'sr' },
      { name: 'Lado', freq: '', key: '', vol: vol[1], on: false, type: 'lr' }];
  }
  const has = game.has || { sr: true, mr: true, lr: true };
  const best = ['lr', 'mr', 'sr'].find((k) => has[k]) || 'sr'; // o de maior alcance que a pessoa tem
  const key = `lado-${game.side}`;
  return [{ name: 'Esquadrão', freq: (100 + game.group * 0.005).toFixed(3), key, vol: vol[0], on: true, type: has.sr ? 'sr' : best },
    { name: 'Lado', freq: '50.000', key, vol: vol[1], on: true, type: best }];
}
let radiosSig = '';
function syncRadios() {
  const next = wantedRadios();
  const sig = JSON.stringify(next);
  if (sig !== radiosSig) { radiosSig = sig; radios = next; sendRadios(); }
  markRadios();
}
function editRadio(i, f, v) {
  if (!manual[i] || !['freq', 'key', 'vol', 'on', 'type'].includes(f)) return;
  manual[i][f] = v;
  save('nxr.radios', manual);
  syncRadios();
}
function setAuto(v) {
  autoRadio = !!v; save('nxr.autoradio', autoRadio);
  syncRadios();
}
const TYPE_NAME = { sr: 'Curto · 2 km', mr: 'Médio · 8 km', lr: 'Longo · 30 km' };
$('#radios').innerHTML = manual.map((r, i) => `<div class="radio" data-i="${i}">
    <div class="n">R${i + 1}</div>
    <label>Frequência<input data-f="freq" placeholder="45.500"></label>
    <label>Chave<input data-f="key" placeholder="(opcional)"></label>
    <label>Tipo<select data-f="type">${Object.keys(TYPE_NAME).map((k) => `<option value="${k}">${TYPE_NAME[k]}</option>`).join('')}</select></label>
    <label class="on"><input data-f="on" type="checkbox"> ligado</label></div>`).join('');
document.querySelectorAll('#radios [data-f]').forEach((el) => el.addEventListener('input', () =>
  editRadio(Number(el.closest('.radio').dataset.i), el.dataset.f, el.type === 'checkbox' ? el.checked : el.value)));
document.querySelectorAll('.rrow input').forEach((el, i) => { el.oninput = () => editRadio(i, 'vol', Number(el.value)); });
$('#auto-radio').onchange = (e) => setAuto(e.target.checked);
const sendRadios = () => me && socket.emit('radio:set', radios);
// no jogo, só vale o rádio que o personagem TEM: os outros ficam apagados
const noRadio = (r) => !!(game.inGame && game.has && !game.has[r.type]);
function markRadios() {
  $('#auto-radio').checked = autoRadio;
  $('#radios').hidden = autoRadio;
  document.querySelectorAll('.rrow').forEach((row, i) => {
    const r = radios[i];
    row.hidden = !r.on;
    row.classList.toggle('nope', noRadio(r));
    row.querySelector('.rn').textContent = r.name;
    row.querySelector('.rf').textContent = noRadio(r) ? 'sem esse rádio no jogo' : r.freq || 'sem frequência';
    const vol = row.querySelector('input');
    if (vol !== document.activeElement) vol.value = r.vol;
  });
  document.querySelectorAll('#radios .radio').forEach((row, i) => row.querySelectorAll('[data-f]').forEach((el) => {
    if (el === document.activeElement) return;
    if (el.type === 'checkbox') el.checked = manual[i].on; else el.value = manual[i][el.dataset.f];
  }));
}
syncRadios();
setVmode(vmode); // só aqui: usa os rádios

/* ------------------------------------------------------------------ canais */
socket.on('state', (s) => { state = s; renderTree(); syncRadios(); showNow(); });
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
$('#tree').addEventListener('pointerdown', (e) => {
  const el = e.target.closest('[data-ch]');
  if (!el || !me || e.button !== 0) return;
  if (el.dataset.ch === 'game') return; // "Em jogo" é automático
  myChannel = el.dataset.ch;
  channelStore.setItem('nxr.channel', myChannel);
  socket.emit('channel:join', myChannel);
  syncRadios();
  showNow();
});

/* -------------------------------------------------------------------- jogo */
function sendGame(s) {
  const wasIn = game.inGame;
  game = { inGame: !!s.inGame, alive: s.alive !== false, pos: s.pos || [0, 0, 0], has: s.has || null, world: s.world || null, ranges: s.ranges || null, session: s.session ?? null, side: s.side ?? null, group: s.group ?? null };
  if (me) socket.emit('game:state', game);
  if (wasIn !== game.inGame) syncTalk(true); // canal ↔ proximidade
  const el = $('#game-status');
  el.classList.toggle('on', game.inGame);
  el.textContent = game.inGame
    ? `No jogo · X ${Math.round(game.pos[0])} Y ${Math.round(game.pos[1])} · ${game.alive ? 'vivo' : 'morto'}` +
      (game.world ? ` · mapa ${game.world}${env && env.world === game.world ? (env.terrain ? ' (relevo ✓)' : ' (sem relevo: montanha não bloqueia)') : ''}` : '') +
      (game.has ? ` · rádios: ${['sr', 'mr', 'lr'].map((k) => `${{ sr: 'curto', mr: 'médio', lr: 'longo' }[k]} ${game.has[k] ? '✓' : '✗'}`).join(' ')}` : '')
    : 'Sem dados do jogo';
  syncRadios();
  showNow();
  if (wasIn && !game.inGame) refreshPage();
}
// uma frase grande: onde estou e quem me ouve
function showNow() {
  const c = channel(myChannel), g = channelGame();
  const ch = c ? c.name : 'Lobby';
  $('#now').textContent = !game.inGame ? `Canal ${ch}` : game.alive ? 'Na partida' : 'Você morreu';
  $('#now-box').className = `panel now ${!game.inGame ? '' : game.alive ? 'on' : 'dead'}`;
  $('#match-note').textContent = !game.inGame
    ? g ? `Quem está neste canal ouve você. O rádio fala com todo mundo em ${g.name}, em qualquer equipe ou sala.`
      : 'Quem está neste canal ouve você. No Arma 3, ao entrar na partida, o rádio se ajusta sozinho.'
    : !game.alive
    ? 'Até renascer, você só fala e ouve outros mortos desta partida.'
    : game.session === -1
      ? 'Editor ou um jogador: você está sozinho nesta partida. Para ouvir outras pessoas, entrem no mesmo servidor.'
      : synced()
        ? 'Rádio sincronizado com seu esquadrão e seu lado. De perto, é só falar.'
        : autoRadio && window.nx ? 'De perto, é só falar. Para sincronizar o rádio com o esquadrão, atualize o mod @NextRadio.' : 'De perto, é só falar.';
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
  if (window.nx.overlayState) {
    window.nx.onCommand(uiCommand);
    setInterval(pushUi, 150);
    $('#overlay-row').classList.remove('hidden');
    $('#overlay-on').checked = saved('nxr.overlay', true);
    $('#overlay-on').onchange = (e) => { save('nxr.overlay', e.target.checked); window.nx.overlayEnabled(e.target.checked); };
    window.nx.overlayEnabled($('#overlay-on').checked);
  } else { // programa antigo: ainda usa as teclas B e N
    document.querySelector('[data-k=radio0] kbd').textContent = 'B';
    document.querySelector('[data-k=radio1] kbd').textContent = 'N';
  }
  if (window.nx.onUpdate) window.nx.onUpdate((v) => {
    const b = $('#btn-update');
    b.textContent = `Atualizando para a versão ${v}…`;
    b.classList.remove('hidden');
    b.onclick = () => window.nx.installUpdate && window.nx.installUpdate(); // só a 0.3.0 tinha
  });
  if (window.nx.onMod) {
    const b = $('#btn-mod');
    const TXT = {
      installed: 'Mod instalado. No launcher do Arma 3, em Mods, adicione a pasta @NextRadio como mod local e deixe marcada. É só desta vez.',
      updated: 'Mod do Arma 3 atualizado.',
      locked: 'Mod novo pronto: atualiza sozinho quando você fechar o Arma 3.',
      missing: 'O mod do Arma 3 não está instalado neste computador.',
    };
    window.nx.onMod((st) => { b.classList.toggle('hidden', st !== 'missing'); $('#mod-note').textContent = TXT[st] || ''; });
    b.onclick = () => window.nx.installMod();
  }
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
  audience = new Set();
  held = null;
  syncTalk();
  for (const id of [...peers.keys()]) dropPeer(id);
  note('Conexão perdida. Reconectando…');
});
/* ------------------------------------------- entrar sozinho e tela sempre atual */
let build = null, stale = false;
async function checkBuild() {
  try {
    const c = await (await fetch('config', { cache: 'no-store' })).json();
    if (!build) build = c.build;
    stale = !!c.build && c.build !== build;
    refreshPage();
  } catch (_) { /* sem conexão: confere depois */ }
}
// Tela nova no servidor: recarrega sozinho, nunca no meio da partida nem de uma fala.
function refreshPage() {
  if (!stale || game.inGame || active || joining) return;
  if (window.nx || !me) { location.reload(); return; }
  const b = $('#btn-update'); // no navegador, recarregar pede clique e código de novo: a pessoa escolhe a hora
  b.textContent = 'Versão nova: atualizar';
  b.classList.remove('hidden');
  b.onclick = () => location.reload();
}
setInterval(checkBuild, 60000);
setInterval(refreshPage, 2000); // estava falando ou em partida: assim que parar

async function autoJoin() {
  const name = saved('nxr.name', ''), code = saved('nxr.code', '');
  if (!window.nx || !name || !code || me || joining || qs.get('code')) return;
  $('#in-code').value = code;
  await join();
  if (!me && /inválido/i.test($('#login-err').textContent)) { save('nxr.code', ''); $('#in-code').value = ''; $('#login-err').textContent = 'O código mudou. Peça o novo ao seu líder.'; }
}
$('#btn-leave').onclick = () => { save('nxr.code', ''); channelStore.removeItem('nxr.channel'); location.href = location.pathname; };
showNow();

socket.on('connect', async () => {
  checkBuild();
  if (!creds && !me) { autoJoin(); return; }
  if (!creds || me) return;
  try {
    await enter(creds);
  } catch (err) { note(`Não foi possível voltar: ${err.message}`); }
});
