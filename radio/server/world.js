'use strict';
/**
 * NEXT RADIO — regras de quem ouve quem (puro, sem rede, fácil de testar).
 *
 * Modos de fala (PTT):
 *  - channel   : todos do mesmo canal (estilo TeamSpeak); dentro da partida vira proximity
 *  - proximity : quem está perto no jogo (precisa de posição dos dois)
 *  - radio     : quem tem rádio ligado na mesma frequência/chave, dentro do alcance
 *                DO RÁDIO DE QUEM FALA. Quem está do lado também ouve a voz normal.
 *
 * Tipos de rádio (alcance base de quem transmite; o jogo pode informar o alcance real):
 *  - sr curto  (pessoal)           2 km
 *  - mr médio  (veículo/mochila)   8 km
 *  - lr longo  (mochila/veículo)  30 km
 *
 * Relevo: se o mapa foi copiado do Arma (data/terrain), montanhas entre os dois
 * "alongam" a distância do sinal (ver terrain.js). Rádio longo sofre menos que o curto.
 *
 * No jogo, só dá para usar o tipo de rádio que a pessoa TEM (o mod informa).
 * Sem dados do jogo (convidado, navegador, simulador) não há restrição.
 *
 * Cada ouvinte recebe duas "vias" independentes: voice (voz direta, sem efeito)
 * e radio (com efeito de rádio) + noise (chiado).
 */

const RANGES = { whisper: 5, normal: 25, yell: 60 }; // voz direta, metros
const RADIO_TYPES = {
  sr: { name: 'Curto', range: 2000 },
  mr: { name: 'Médio', range: 8000 },
  lr: { name: 'Longo', range: 30000 },
};

// limites aceitos para o alcance que o jogo informa (cliente pode mentir), e quanto o relevo pesa
const MAX_RANGE = { sr: 3000, mr: 12000, lr: 50000 };
const TERRAIN_K = { sr: 30, mr: 40, lr: 80 }; // metros de montanha acima da visada que dobram a distância

const normFreq = (f) => {
  const n = Number(String(f).replace(',', '.'));
  if (!Number.isFinite(n) || n < 1 || n > 9999) return null;
  return n.toFixed(3);
};

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], (a[2] || 0) - (b[2] || 0));
const falloff = (d, r) => (d >= r ? 0 : Math.pow(1 - d / r, 1.3));
/**
 * Partida em que a pessoa está (null = fora do jogo). Como no "modo sério" do Task Force Radio,
 * só se ouve quem está na mesma partida; quem está fora do jogo só ouve quem também está fora.
 *  - session: identifica o servidor do Arma (o mod informa); -1 = editor/um jogador, sempre sozinho
 *  - sem session (simulador ou mod antigo): separa pelo mapa
 */
function roomOf(u) {
  if (!u.game) return null;
  const { session, world } = u.game;
  if (session === -1) return `solo:${u.id}`;
  return session === null || session === undefined ? `mapa:${world || ''}` : `partida:${session}:${world || ''}`;
}
const isDead = (u) => !!(u.game && u.game.alive === false);
const hasPos = (u) => !!(u.game && u.game.alive !== false && Array.isArray(u.game.pos));

/** O jogador pode usar este rádio? (no jogo precisa TER o tipo; fora do jogo, sim) */
function usable(u, radio) {
  if (!radio || !radio.on) return false;
  if (u.game && u.game.alive === false) return false; // morto não usa rádio (nem fala, nem escuta)
  if (u.game && u.game.has) return !!u.game.has[radio.type];
  return true;
}

/** Alcance do rádio de quem fala: o que o jogo informou (limitado) ou o padrão do tipo. */
function txRange(talker, type) {
  const base = RADIO_TYPES[type].range;
  const given = talker.game && talker.game.ranges && Number(talker.game.ranges[type]);
  if (!given || !Number.isFinite(given)) return base;
  return Math.min(MAX_RANGE[type], Math.max(100, given));
}

/** Limpa e limita rádios vindos do cliente. O alcance NÃO vem do cliente. */
function sanitizeRadios(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, 4).map((r) => {
    const freq = normFreq(r && r.freq);
    return {
      freq,
      key: String((r && r.key) || '').slice(0, 16),
      vol: Math.min(1, Math.max(0, Number(r && r.vol) || 0)),
      on: !!(r && r.on) && freq !== null,
      type: r && typeof r.type === 'string' && Object.hasOwn(RADIO_TYPES, r.type) ? r.type : 'sr',
    };
  });
}

/**
 * Quem ouve `talker` agora?
 * @returns {{id:string,voice:number,radio:number,noise:number}[]}
 */
function audience(users, talker, ptt, env = {}) {
  if (!ptt || talker.listenOnly || talker.muted) return [];
  const out = new Map();
  const add = (id, p) => {
    const r = out.get(id) || { id, voice: 0, radio: 0, noise: 0 };
    r.voice = Math.max(r.voice, p.voice || 0);
    r.radio = Math.max(r.radio, p.radio || 0);
    r.noise = Math.max(r.noise, p.noise || 0);
    out.set(id, r);
  };
  const room = roomOf(talker);
  // mesma partida (ou todos fora do jogo), e vivo só com vivo, morto só com morto
  const others = [...users.values()].filter((u) => u.id !== talker.id && roomOf(u) === room && isDead(u) === isDead(talker));

  // voz direta por proximidade (também vale enquanto fala no rádio: "do lado ouve normal")
  const direct = (rangeName) => {
    if (!hasPos(talker)) return;
    const range = RANGES[rangeName] || RANGES.normal;
    for (const u of others) {
      if (!hasPos(u)) continue;
      const g = falloff(dist(talker.game.pos, u.game.pos), range);
      if (g > 0.01) add(u.id, { voice: g });
    }
  };

  if (isDead(talker)) { // mortos conversam entre si até renascer; rádio não
    if (ptt.mode !== 'radio') for (const u of others) add(u.id, { voice: 1 });
  } else if (ptt.mode === 'channel' && talker.game) {
    direct(ptt.range); // dentro da partida não existe "falar para o canal": é sempre voz por distância
  } else if (ptt.mode === 'channel') {
    for (const u of others) if (u.channelId === talker.channelId) add(u.id, { voice: 1 });
  } else if (ptt.mode === 'proximity') {
    direct(ptt.range);
  } else if (ptt.mode === 'radio') {
    direct('normal');
    const tx = talker.radios[Number(ptt.radio) || 0];
    if (usable(talker, tx)) {
      const range = txRange(talker, tx.type);
      const terrain = env.terrain && talker.game && talker.game.world ? env.terrain(talker.game.world) : null;
      for (const u of others) {
        const rx = u.radios.find((r) => usable(u, r) && r.freq === tx.freq && r.key === tx.key && r.vol > 0);
        if (!rx) continue;
        let radio = rx.vol;
        let noise = 0.08;
        if (hasPos(talker) && hasPos(u)) {
          let d = dist(talker.game.pos, u.game.pos);
          // montanha no meio: o sinal "anda" como se a distância fosse maior
          if (terrain && u.game.world === talker.game.world) d *= terrain.losFactor(talker.game.pos, u.game.pos, TERRAIN_K[tx.type]);
          if (d > range) continue; // fora do alcance do rádio de quem fala
          const k = d / range;
          radio = rx.vol * (1 - 0.6 * k);
          noise = 0.05 + 0.6 * k * k;
        }
        add(u.id, { radio, noise });
      }
    }
  }
  return [...out.values()].filter((r) => r.voice > 0 || r.radio > 0);
}

module.exports = { audience, roomOf, sanitizeRadios, normFreq, usable, txRange, RANGES, RADIO_TYPES, MAX_RANGE, TERRAIN_K };
