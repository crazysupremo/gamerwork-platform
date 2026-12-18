// BLUEX SHIELD — proteção contra flood/DDoS (BLUEX_SHIELD=off desliga numa emergência)
require('./bluex-shield');
// server.js - servidor principal
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const cookieSession = require('cookie-session');
const Cookies = require('cookies');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');
const { createServer } = require('http');
const { Server } = require('socket.io');

// Versão do app + changelog — usados pelo /api/version pra avisar quem tá
// com o site aberto que saiu uma atualização (ver rota mais abaixo).
//
// IMPORTANTE — pra o aviso de "nova versão" aparecer certo em toda
// atualização: sempre que mudar algo no site, bump os DOIS juntos:
//   1. version em package.json (qualquer bump serve, ex: 0.4.0 → 0.4.1)
//   2. uma entrada NOVA no topo de changelog.json (changelog[0]) com o que
//      mudou, em linguagem simples pra quem usa o site
// A rota /api/version sempre manda o changelog[0] atual, sem checar se ele
// bate com a versão — se só um dos dois for esquecido, o aviso aparece com
// a lista de mudanças errada (ou nem aparece). Ver CHANGELOG.md/README pra
// mais contexto se precisar.
const APP_VERSION = require('./package.json').version;
const CHANGELOG = require('./changelog.json');

const db = require('./db');
const { AI_BOT_USER_ID, AI_BOT_USERNAME } = require('./db');
const { scanText } = require('./moderation');
// Personalização (Plus V2) — temas, fundos, efeitos, chat, figurinhas e
// perfil, substituindo o sistema simples de tema de cor do NEXTGAME PLUS.
// Router montado mais abaixo, depois que requireAuth/requireAdmin/
// asyncHandler/isPlusAccount já existem (são declarações de função, então
// já estão disponíveis por hoisting mesmo antes de aparecerem no arquivo).
const buildPlusV2Router = require('./plus-v2/routes-plus2');
// generateVerificationCode já existe mais abaixo (selo "auditável" tipo
// NG-XXXXXXXXXX) — sem relação com o código de 6 dígitos de confirmação de
// e-mail, então importa com outro nome pra não colidir.
const {
  sendVerificationEmail,
  generateVerificationCode: generateEmailVerificationCode,
  sendPasswordResetEmail,
  sendBackupEmailCode,
  sendAccountRecoveryCode,
  sendSupportTicketNotification,
  setUnsubscribeResolver,
} = require('./mailer');
const { CURRENT_TERMS_VERSION, termos } = require('./legal/textos');
const registrarPrivacidade = require('./legal/privacidade');
const { idadeEmAnos, IDADE_MINIMA } = registrarPrivacidade;
const { authenticator } = require('otplib');
const QRCode = require('qrcode');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const app = express();
const httpServer = createServer(app);
// BUG CORRIGIDO: o socket.io por padrão só aceita mensagens de até 1MB
// (maxHttpBufferSize) — qualquer anexo em base64 acima disso (bem fácil de
// bater, já que base64 infla o arquivo original em ~33%) desconectava o
// socket em vez de simplesmente falhar aquele envio. 40MB dá margem
// confortável pro maior anexo que ainda cai no caminho "sem R2 configurado"
// (25MB de arquivo real ~= 34MB em base64).
const io = new Server(httpServer, { maxHttpBufferSize: 40 * 1024 * 1024 });

const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const SESSION_SECRET = process.env.SESSION_SECRET || 'troque-este-segredo-antes-de-ir-para-producao';

// Necessário no Render (e em qualquer host atrás de proxy reverso) para que
// cookies "secure" e detecção de HTTPS funcionem corretamente.
app.set('trust proxy', 1);

// CORRIGIDO: domínio próprio (nextgameblue.stream) respondia certinho em
// https://, mas http:// (sem o "s") servia o site direto, sem redirecionar
// pra https — inseguro e também o motivo de alguns navegadores/ferramentas
// "acharem" que o domínio não tinha sido configurado direito. O Render manda
// o cabeçalho x-forwarded-proto dizendo se o pedido original (antes de
// chegar no nosso servidor) veio em http ou https — só redireciona quando
// esse cabeçalho diz "http" explicitamente. Importante NÃO redirecionar
// quando o cabeçalho simplesmente não vem (healthcheck interno do próprio
// Render fala direto com o contêiner, sem passar pelo proxy público e sem
// mandar esse cabeçalho — se a gente redirecionasse esse caso também, o
// Render ia achar que o deploy está com problema).
// CORRIGIDO (v0.78.0): a versão anterior só ligava esse redirecionamento
// "if (IS_PRODUCTION)", ou seja, dependia de NODE_ENV=production estar
// configurado manualmente nas variáveis de ambiente do serviço no Render —
// testamos depois do deploy e o http:// continuava sem redirecionar, sinal
// de que essa variável não está definida lá. Removida essa dependência: o
// próprio cabeçalho x-forwarded-proto já só existe quando tem um proxy de
// verdade na frente (Render), então a trava funciona sozinha sem precisar
// de NODE_ENV nenhum.
app.use((req, res, next) => {
  if (req.headers['x-forwarded-proto'] === 'http') {
    return res.redirect(301, `https://${req.headers.host}${req.originalUrl}`);
  }
  next();
});

// Cabeçalhos de segurança (protege contra XSS, clickjacking, sniffing, etc.)
// CSP desabilitado por padrão aqui porque o app usa scripts inline simples;
// ative e ajuste se quiser uma política mais restrita.
app.use(helmet({ contentSecurityPolicy: false }));

// voice-widget.html é feito DE PROPÓSITO pra ser carregado dentro de um
// <iframe> de OUTRO site (jogo externo integrando a call de voz — ver
// docs/INTEGRACAO-AUDIO.md e public/sdk/). O X-Frame-Options padrão que o
// helmet acabou de setar (SAMEORIGIN) bloquearia exatamente isso — todo
// navegador recusa mostrar a página dentro do iframe de outra origem. Só
// essa página específica abre mão dessa proteção; o resto do site continua
// protegido contra clickjacking normalmente. É seguro porque o widget não
// herda sessão nenhuma de outra aba — ele faz login próprio (ver
// /api/integration/voice/me) e só expõe presença/áudio da call, nada de
// senha/token circula por ali.
app.use((req, res, next) => {
  if (req.path === '/voice-widget.html') res.removeHeader('X-Frame-Options');
  next();
});

// 100kb era pouco pra imagem em base64 (avatar/evidência de torneio somados
// ao resto do corpo da requisição já passam disso) — 700kb dá folga
// confortável sem abrir espaço pra abuso.
app.use(express.json({ limit: '1.6mb' }));
app.use(express.static(path.join(__dirname, 'public')));
// NEXT RADIO (voz e rádio para Arma 3, DDTank e outros jogos) em /radio/ — código em radio/, com socket.io em caminho próprio
// (/radio/socket.io). Se ele falhar ao carregar, o site continua no ar. NEXT_RADIO=off desliga.
if (process.env.NEXT_RADIO !== 'off') {
  try { require('./radio/server/radio').attach({ app, server: httpServer, base: '/radio' }); }
  catch (err) { console.error('NEXT RADIO não iniciou:', err); }
}
app.use(
  cookieSession({
    name: 'session',
    keys: [SESSION_SECRET],
    maxAge: 7 * 24 * 60 * 60 * 1000,
    httpOnly: true,
    sameSite: 'lax',
    secure: IS_PRODUCTION,
  })
);

// Limite de tentativas de login/registro por IP, pra dificultar força bruta
// CORRIGIDO ("login e cadastro não funcionam no celular", em todo aparelho/
// navegador testado): esse limite conta por IP, e operadora de celular no
// Brasil usa CGNAT — milhares de clientes diferentes saem pra internet
// compartilhando o MESMO punhado de IPs públicos ao mesmo tempo. Com o
// limite de 20 a cada 15 min, bastava um punhado de pessoas tentando entrar
// pela mesma operadora/região pra esse limite estourar pra TODO MUNDO que
// estivesse atrás daquele IP — explicava "acontece em todo celular", já que
// o que importa aqui é a rede (dados móveis x Wi-Fi/banda fixa), não o
// aparelho. Subiu pra 60 (ainda protege contra força bruta de verdade: 60
// tentativas erradas seguidas já é bem acima do que um ataque de senha
// precisaria pra funcionar, mas dá bastante folga pra gente real dividindo
// IP de operadora). "validate: false" desliga uma checagem interna da
// biblioteca (express-rate-limit v7) que, dependendo de como o proxy do
// Render formata o cabeçalho de IP em alguns casos, podia soltar avisos/
// erros por conta própria — já confirmamos que "trust proxy" está
// configurado certo pro Render (ver app.set('trust proxy', 1) acima), então
// essa checagem extra só atrapalhava sem necessidade.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  message: { error: 'Muitas tentativas. Aguarde alguns minutos e tente de novo.' },
});

// Limite geral pras rotas de API, evita abuso/flood
// Mesmo ajuste "validate: false" do authLimiter acima, pelo mesmo motivo —
// esse limite também conta por IP e sofre do mesmo risco com CGNAT de
// operadora de celular.
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
});
app.use('/api/', apiLimiter);
// Limite extra e mais apertado só pro painel admin (definido logo abaixo,
// junto de requireAdmin) — os dois limites se somam pras rotas /api/admin/*.
app.use('/api/admin/', (req, res, next) => adminApiLimiter(req, res, next));

// ---------- MONITORAMENTO (painel de admin: dados, erros e lag) ----------
// Tudo guardado em memória (não no banco) de propósito — é só pra
// diagnóstico ao vivo, não histórico permanente, e assim não pesa o banco
// nem sobrevive a um redeploy (o que é o comportamento certo aqui).
const MAX_LOG_ENTRIES = 200;
const SLOW_REQUEST_MS = 800; // acima disso conta como "lento" (lag) no painel
const recentErrors = [];
const recentSlowRequests = [];
const requestTimestamps = []; // usado só pra calcular requisições/minuto
const REQUEST_TIMESTAMPS_WINDOW_MS = 5 * 60 * 1000;

// Guarda também o stack trace agora (não só a mensagem) e um id próprio —
// é o que a IA usa pra tentar diagnosticar o erro depois, sob pedido do
// admin (ver /api/admin/errors/:id/diagnose). Continua tudo em memória, não
// no banco — mesmo motivo de sempre (é diagnóstico ao vivo, não histórico).
function logError(source, err) {
  const entry = {
    id: uuidv4(),
    time: new Date().toISOString(),
    source,
    message: err && err.message ? err.message : String(err),
    stack: err && err.stack ? String(err.stack).slice(0, 4000) : null,
    diagnosis: null, // preenchido sob demanda pela IA, guardado aqui pra não gastar API de novo
  };
  recentErrors.unshift(entry);
  if (recentErrors.length > MAX_LOG_ENTRIES) recentErrors.length = MAX_LOG_ENTRIES;
  return entry;
}

function logSlowRequest(entry) {
  recentSlowRequests.unshift(entry);
  if (recentSlowRequests.length > MAX_LOG_ENTRIES) recentSlowRequests.length = MAX_LOG_ENTRIES;
}

// Mede quanto tempo cada requisição de API demora — é isso que alimenta o
// "lag" do painel. Roda em TODA requisição (custo desprezível: só marca
// tempo antes/depois), não só nas que dão erro.
app.use('/api/', (req, res, next) => {
  const start = process.hrtime.bigint();
  requestTimestamps.push(Date.now());
  // limpa entradas velhas de vez em quando pra não crescer pra sempre
  if (requestTimestamps.length > 5000) {
    const cutoff = Date.now() - REQUEST_TIMESTAMPS_WINDOW_MS;
    while (requestTimestamps.length && requestTimestamps[0] < cutoff) requestTimestamps.shift();
  }
  res.on('finish', () => {
    const durationMs = Number(process.hrtime.bigint() - start) / 1e6;
    if (durationMs >= SLOW_REQUEST_MS) {
      logSlowRequest({
        time: new Date().toISOString(),
        method: req.method,
        path: req.originalUrl,
        status: res.statusCode,
        durationMs: Math.round(durationMs),
      });
    }
  });
  next();
});

// Envolve handlers async pra erros (ex: banco fora do ar) virarem uma
// resposta 500 normal em vez de derrubar o processo.
function asyncHandler(fn) {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      console.error(err);
      logError(req.method + ' ' + req.originalUrl, err);
      res.status(500).json({ error: 'Erro interno do servidor' });
    });
  };
}

// Cada login/registro cria uma linha em user_sessions, além do cookie
// assinado de sempre — é o que permite listar "sessões ativas" de verdade e
// derrubar um dispositivo remotamente (revoked=1), coisa que um cookie
// sozinho (sem estado no servidor) não permitiria fazer.
async function createUserSession(userId, req) {
  const id = uuidv4();
  const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
  const ip = req.ip || '';
  await db.run('INSERT INTO user_sessions (id, user_id, user_agent, ip) VALUES (?, ?, ?, ?)', [
    id,
    userId,
    userAgent,
    ip,
  ]);
  return id;
}

// SEGURANÇA: pra contas de admin especificamente, checa se esse IP+navegador
// já logou antes (existe outra sessão com a mesma combinação) — se não
// existe nenhuma, é um dispositivo/local novo, e isso fica registrado e
// destacado no Audit Log (ação "admin_login_new_device"), pra dar pra notar
// rápido um login de admin vindo de algum lugar inesperado. Roda depois do
// login já ter sido concedido — é só um sinal de auditoria, não bloqueia
// nada (bloquear login por IP novo derrubaria gente viajando, trocando de
// rede, etc, sem ganho real de segurança proporcional ao incômodo).
async function flagIfNewAdminDevice(user, req, newSessionId) {
  if (!user || !user.is_admin) return;
  try {
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 300);
    const ip = req.ip || '';
    const priorSession = await db.get(
      'SELECT id FROM user_sessions WHERE user_id = ? AND ip = ? AND user_agent = ? AND id != ? LIMIT 1',
      [user.id, ip, userAgent, newSessionId]
    );
    if (priorSession) return; // já logou antes com essa combinação de IP+navegador
    await logAudit(user, 'admin_login_new_device', 'user', user.id, { ip, user_agent: userAgent });
  } catch (err) {
    console.error('Erro ao checar dispositivo novo de admin:', err);
  }
}

// "Continuar conectado": se a pessoa NÃO marcou a caixinha, o cookie de
// sessão vira um cookie de sessão de verdade (sem Max-Age/Expires) — some
// quando o navegador fecha. Marcando, dura os 7 dias padrão. O front-end
// ainda decide, à parte, se tenta reaproveitar isso a cada carregamento de
// página (ver localStorage "ng_remember_me" em app.js) — os dois trabalham
// juntos pra nunca logar ninguém automaticamente sem ter pedido.
function applySessionDuration(req, remember) {
  if (!remember) {
    req.sessionOptions.maxAge = null;
  }
}

// Rotas que uma conta NÃO verificada ainda pode chamar — só o essencial pra
// completar a verificação e sair, nada além disso. Tudo mais fica bloqueado
// (item pedido: "bloqueia até confirmar", sem meio-termo).
const EMAIL_VERIFICATION_ALLOWLIST = new Set([
  '/api/me',
  '/api/logout',
  '/api/verify-email',
  '/api/resend-verification-code',
  // Direitos sobre os próprios dados valem mesmo sem e-mail confirmado ou
  // sem aceitar a versão nova dos Termos (ver legal/privacidade.js).
  '/api/privacy/export',
  '/api/privacy/delete-account',
  '/api/paypal/my-subscription',
  '/api/paypal/cancel-subscription',
]);

// Mesma lógica pros Termos de Uso — só o essencial pra ler e aceitar (ou
// sair) fica liberado enquanto não aceitou.
// CORRIGIDO (bug real reportado: "a pessoa reenvia o código e não vai, só
// chega uma vez e depois não envia mais"): contas antigas (de antes da
// caixinha de Termos existir no cadastro) costumam estar com o e-mail AINDA
// não confirmado E os Termos ainda não aceitos ao mesmo tempo. A verificação
// de e-mail roda primeiro (ver requireAuth), então /api/verify-email e
// /api/resend-verification-code já eram liberados pra essa 1ª trava — mas
// essas mesmas rotas não estavam na lista de exceção da 2ª trava (Termos),
// então toda tentativa de reenviar código caía direto no bloqueio "Aceite os
// Termos de Uso antes de continuar" sem nenhuma mensagem clara — a pessoa
// ficava travada sem conseguir nem confirmar e-mail nem aceitar os Termos.
// Agora essas duas rotas passam por cima das duas travas, na ordem certa:
// primeiro confirma o e-mail, depois (na próxima ação) aparece a tela de
// aceitar os Termos normalmente.
const TERMS_ALLOWLIST = new Set([
  '/api/me',
  '/api/logout',
  '/api/terms',
  '/api/terms/accept',
  '/api/verify-email',
  '/api/resend-verification-code',
  // Direitos sobre os próprios dados valem mesmo sem e-mail confirmado ou
  // sem aceitar a versão nova dos Termos (ver legal/privacidade.js).
  '/api/privacy/export',
  '/api/privacy/delete-account',
  '/api/paypal/my-subscription',
  '/api/paypal/cancel-subscription',
]);

// ---------- TERMOS DE USO (bloqueante, item pedido: "colocar um termo no
// início e assinar regras") ----------
// AVISO IMPORTANTE (não é aviso legal ao usuário final, é uma nota técnica
// pra quem administra o NEXT GAME): este texto foi redigido pra cobrir os
// pontos essenciais de uma plataforma com usuários reais, conteúdo gerado
// por usuário, moderação por IA, menores de idade e dados pessoais — mas
// NÃO substitui revisão por um advogado. Antes de operar com usuários de
// verdade (principalmente se envolver pagamento, coleta de dados sensíveis
// ou usuários menores de idade), recomendo forte que um profissional
// qualificado revise este texto à luz da legislação aplicável (CDC, LGPD,
// Marco Civil da Internet, e legislação de proteção à criança/adolescente).
//
// O texto e a versão (CURRENT_TERMS_VERSION) ficam em legal/textos.js.

async function requireAuth(req, res, next) {
  try {
    if (!req.session.userId || !req.session.sessionId) {
      return res.status(401).json({ error: 'Não autenticado' });
    }
    const user = await db.get('SELECT * FROM users WHERE id = ?', [req.session.userId]);
    if (!user || user.is_banned) return res.status(403).json({ error: 'Conta banida ou inválida' });
    const sessionRow = await db.get('SELECT * FROM user_sessions WHERE id = ? AND user_id = ?', [
      req.session.sessionId,
      user.id,
    ]);
    if (!sessionRow || sessionRow.revoked) {
      return res.status(401).json({ error: 'Sua sessão foi encerrada — faça login de novo' });
    }
    // Conta sem e-mail confirmado: bloqueia tudo, exceto a lista acima
    // (própria verificação + logout + checar quem é). Vale tanto pra quem
    // acabou de se cadastrar quanto pra conta antiga que nunca confirmou.
    if (!user.email_verified && !EMAIL_VERIFICATION_ALLOWLIST.has(req.path)) {
      return res.status(403).json({ error: 'Confirme seu e-mail antes de continuar.', requiresEmailVerification: true });
    }
    // Termos de Uso: mesma lógica bloqueante, checada DEPOIS do e-mail (item
    // pedido: "colocar um termo no início e assinar regras"). Conta antiga
    // que aceitou uma versão anterior também é barrada se a versão atual
    // mudou (terms_version diferente de CURRENT_TERMS_VERSION).
    if (
      (!user.terms_accepted_at || user.terms_version !== CURRENT_TERMS_VERSION) &&
      !TERMS_ALLOWLIST.has(req.path)
    ) {
      return res.status(403).json({ error: 'Aceite os Termos de Uso antes de continuar.', requiresTermsAcceptance: true });
    }
    // Atualiza "visto por último" sem travar a resposta nisso.
    db.run("UPDATE user_sessions SET last_seen_at = datetime('now') WHERE id = ?", [sessionRow.id]).catch(() => {});
    req.user = user;
    req.currentSessionId = sessionRow.id;
    next();
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Erro interno do servidor' });
  }
}

function requireAdmin(req, res, next) {
  if (!req.user.is_admin) return res.status(403).json({ error: 'Somente admins' });
  // SEGURANÇA: uma conta de admin protegida só por senha é o alvo nº1 de
  // qualquer ataque contra o site (acesso a dados de todo mundo, poder de
  // banir/expulsar, etc). Antes o 2FA era opcional pra qualquer conta,
  // inclusive admin — agora é OBRIGATÓRIO pra usar o painel. A conta ainda
  // consegue logar normal no site (senão ninguém conseguiria nem chegar em
  // /2fa/setup pra ativar!), só fica bloqueada nas rotas /api/admin/* até
  // ativar. O admin.html já trata esse retorno e mostra a orientação certa.
  if (!req.user.totp_enabled) {
    return res.status(403).json({
      error: 'Sua conta de admin precisa ativar a verificação em duas etapas (2FA) antes de acessar o painel.',
      requires2faSetup: true,
    });
  }
  next();
}

// PROPRIETÁRIO/ROOT (especificação: hierarquia ROOT > Admin Global > IA >
// Dono do servidor > Admin do servidor > Moderador > Membro) — autoridade
// máxima da plataforma, ACIMA de admin geral. Only ROOT vê o Control Center
// e o painel da IA copiloto. is_admin normal NÃO passa por aqui (regra
// fundamental do documento: nenhum cargo pode superar o ROOT, então o
// inverso também vale — admin comum não acessa o que é do ROOT).
function requireRoot(req, res, next) {
  if (!req.user.is_root) return res.status(403).json({ error: 'Somente o proprietário (ROOT) da plataforma' });
  if (!req.user.totp_enabled) {
    return res.status(403).json({
      error: 'Sua conta ROOT precisa ativar a verificação em duas etapas (2FA) antes de acessar o painel.',
      requires2faSetup: true,
    });
  }
  next();
}

// Acesso PARCIAL ao painel — pra contas de staff que ajudam só com
// BLUEX/moderação básica (denúncias, contas suspeitas/menores, mensagens
// bloqueadas/sinalizadas, banir/suspender conta flagrada), sem ver
// Usuários, Loja, Personalização, Suporte ou Audit Log. Admin de verdade
// (is_admin) passa por aqui também — essas rotas fazem parte do que ele já
// podia fazer. 2FA continua obrigatório, mesma regra do requireAdmin.
function requireModerator(req, res, next) {
  if (!req.user.is_admin && !req.user.is_moderator) return res.status(403).json({ error: 'Somente admins/moderadores' });
  if (!req.user.totp_enabled) {
    return res.status(403).json({
      error: 'Sua conta precisa ativar a verificação em duas etapas (2FA) antes de acessar o painel.',
      requires2faSetup: true,
    });
  }
  next();
}

// Rate limit dedicado ao painel admin — mais apertado que o geral do /api/
// (120/min), porque aqui é onde ficam ações sensíveis (banir, conceder
// coins, ver dados de todo mundo). Reduz o estrago de uma sessão de admin
// comprometida (cookie roubado, por exemplo) tentando varrer tudo rápido.
const adminApiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas requisições ao painel admin em pouco tempo. Aguarde um minuto.' },
});

// Tokens temporários pra segunda etapa do login com 2FA — vivem só na
// memória do processo (não precisam persistir, expiram sozinhos em minutos).
const pending2FALogins = new Map(); // tempToken -> { userId, expires }
const PENDING_2FA_TTL_MS = 5 * 60 * 1000;
function createPending2FAToken(userId, remember) {
  const token = crypto.randomBytes(24).toString('hex');
  pending2FALogins.set(token, { userId, remember: !!remember, expires: Date.now() + PENDING_2FA_TTL_MS });
  return token;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// Chama a IA dentro de uma sala de servidor/grupo (fora de DM) quando
// alguém escreve @ia, @bot ou @NEXT GAME IA em qualquer lugar da mensagem
// — case-insensitive, aceita com ou sem espaço depois do @.
const AI_MENTION_RE = /@\s*(ia|bot|next\s*game\s*ia)\b/i;

// ---------- SERVIDORES: DONO, MEMBROS, CARGOS E PERMISSÕES ----------
// Cada "servidor" (identificado pelo nome da categoria, igual sempre foi)
// agora tem um dono e uma lista de membros — só quem foi convidado/entrou
// consegue ver e participar, igual Discord. Cargos dão permissões
// específicas dentro daquele servidor; o dono sempre tem todas.
const SERVER_PERMISSIONS = [
  { key: 'manage_server', label: 'Gerenciar servidor (nome, ícone, descrição)' },
  { key: 'manage_channels', label: 'Gerenciar canais (criar/excluir salas)' },
  { key: 'manage_roles', label: 'Gerenciar cargos' },
  { key: 'kick_members', label: 'Expulsar membros' },
  { key: 'mute_members', label: 'Mutar/ensurdecer membros na call' },
];
const SERVER_PERMISSION_KEYS = SERVER_PERMISSIONS.map((p) => p.key);

function generateInviteCode() {
  return crypto.randomBytes(5).toString('hex');
}

// Ícone de servidor pode ser: um emoji curto (ex: "🎮", até 8 caracteres —
// contando possíveis variantes/skin tone), um caminho de asset do próprio
// site (ex: "/assets/logo.png", servidores oficiais) ou uma FOTO enviada
// pela pessoa (data URI base64, ex: "data:image/jpeg;base64,..."). 500KB
// de folga é bem mais que suficiente pra uma imagem redimensionada 256x256
// no navegador antes de enviar, e ainda cabe folgado no limite de 700kb do
// corpo da requisição inteira (json({ limit: '700kb' })).
function isValidServerIcon(icon) {
  if (!icon || typeof icon !== 'string') return false;
  if (icon.startsWith('data:image/')) return icon.length <= 500000;
  if (icon.startsWith('/')) return icon.length <= 200;
  return icon.length <= 8;
}

// Banner do servidor (item 8 da especificação) — imagem larga (tipo capa),
// mesma lógica do ícone mas com mais folga de tamanho já que é bem maior em
// pixels. Precisou subir o limite do corpo da requisição (express.json)
// junto — ver mais abaixo.
function isValidServerBanner(banner) {
  if (!banner || typeof banner !== 'string') return false;
  if (banner.startsWith('data:image/')) return banner.length <= 1200000;
  if (banner.startsWith('/')) return banner.length <= 200;
  return false;
}

async function isServerMember(category, userId) {
  const row = await db.get('SELECT id FROM server_members WHERE category = ? AND user_id = ?', [category, userId]);
  return !!row;
}

// Dono tem tudo. Nos dois servidores padrão sem dono (gamers/trabalho),
// qualquer membro pode criar salas — é o comportamento histórico dessas
// duas comunidades públicas iniciais. Fora isso, permissão vem dos cargos.
async function getServerPermissions(category, userId) {
  const server = await db.get('SELECT owner_id FROM servers WHERE category = ?', [category]);
  if (!server) return new Set();
  if (server.owner_id === userId) return new Set(SERVER_PERMISSION_KEYS);
  if (!server.owner_id) return new Set(['manage_channels']);

  const roles = await db.all(
    `SELECT r.permissions FROM server_member_roles smr
     JOIN server_roles r ON r.id = smr.role_id
     WHERE smr.category = ? AND smr.user_id = ?`,
    [category, userId]
  );
  const perms = new Set();
  roles.forEach((r) => {
    try {
      JSON.parse(r.permissions).forEach((p) => perms.add(p));
    } catch (_) {}
  });
  return perms;
}

// Canal privado por cargo (item 5 do plano): sem nenhuma linha em
// channel_role_access, o canal é visível pra todo mundo do servidor, igual
// sempre foi. Com pelo menos uma linha, só quem tem um daqueles cargos (ou
// é dono/admin do site) enxerga/acessa — verificado aqui no backend, não só
// escondido na tela.
async function canAccessChannel(channel, user) {
  if (user.is_admin) return true;
  const restrictions = await db.all('SELECT role_id FROM channel_role_access WHERE channel_id = ?', [channel.id]);
  if (restrictions.length === 0) return true;
  const server = await db.get('SELECT owner_id FROM servers WHERE category = ?', [channel.category]);
  if (server && server.owner_id === user.id) return true;
  const myRoles = await db.all('SELECT role_id FROM server_member_roles WHERE category = ? AND user_id = ?', [
    channel.category,
    user.id,
  ]);
  const myRoleIds = new Set(myRoles.map((r) => r.role_id));
  return restrictions.some((r) => myRoleIds.has(r.role_id));
}

async function filterChannelsByAccess(channels, user) {
  const results = [];
  for (const ch of channels) {
    if (await canAccessChannel(ch, user)) results.push(ch);
  }
  return results;
}

async function requireChannelAccess(channelId, user) {
  // DM não é uma linha na tabela "channels" (o id já é "dm::userA::userB"),
  // então não passa pela checagem de canal de servidor — só confirma que
  // quem está pedindo é uma das duas pessoas da conversa.
  if (channelId.startsWith('dm::')) {
    const parts = channelId.split('::');
    if (parts[1] !== user.id && parts[2] !== user.id) {
      return { ok: false, status: 403, error: 'Você não tem acesso a essa conversa' };
    }
    return { ok: true, channel: { id: channelId, type: 'dm' } };
  }
  const channel = await db.get('SELECT * FROM channels WHERE id = ?', [channelId]);
  if (!channel) return { ok: false, status: 404, error: 'Canal não encontrado' };
  if (!(await canAccessChannel(channel, user))) {
    return { ok: false, status: 403, error: 'Você não tem acesso a esse canal' };
  }
  return { ok: true, channel };
}

// Site admins (o painel /admin.html) sempre podem gerenciar qualquer
// servidor, pra fins de moderação — além do dono e de quem tem o cargo certo.
async function hasServerPermission(category, user, permission) {
  if (user.is_admin) return true;
  const perms = await getServerPermissions(category, user.id);
  return perms.has(permission);
}

// ---------- BOT DE BOAS-VINDAS/AVISOS ----------
// Um "bot" simples do sistema que posta mensagens automáticas (não é um bot
// de verdade tipo Discord com comandos próprios — é automação de servidor).
const BOT_USER_ID = 'system-bot';
const BOT_USERNAME = 'NEXT GAME Bot';
const WELCOME_CHANNEL_ID = 'gamers-geral';

async function postSystemMessage(channelId, content) {
  try {
    const id = uuidv4();
    await db.run('INSERT INTO messages (id, channel_id, user_id, username, content) VALUES (?, ?, ?, ?, ?)', [
      id,
      channelId,
      BOT_USER_ID,
      BOT_USERNAME,
      content,
    ]);
    io.to(channelId).emit('chat:message', {
      id,
      channel_id: channelId,
      user_id: BOT_USER_ID,
      username: BOT_USERNAME,
      content,
      created_at: new Date().toISOString(),
    });
  } catch (err) {
    console.error('Erro ao postar mensagem do bot:', err);
  }
}

// ---------- ÁREA DE BOTS DO SERVIDOR (item 13 da especificação) ----------
// Reaproveita postSystemMessage (bot único, já existente, que posta no
// canal fixo "gamers-geral" pra avisos da plataforma inteira) — aqui é o
// mesmo mecanismo, mas por servidor e opt-in via server_bots.
const SERVER_BOTS_CATALOG = {
  boas_vindas: { name: 'Boas-vindas', description: 'Posta uma mensagem automática quando alguém novo entra no servidor.', ready: true },
  anuncios_eventos: { name: 'Anúncios de eventos', description: 'Avisa automaticamente no canal quando um evento novo é criado.', ready: true },
  musica: { name: 'Música', description: 'Tocar música nas salas de voz.', ready: false },
  estatisticas: { name: 'Estatísticas', description: 'Painel de estatísticas do servidor (membros, mensagens, jogos mais usados).', ready: true },
};

async function getServerBotChannel(category, config) {
  if (config && config.channel_id) {
    const ch = await db.get('SELECT id FROM channels WHERE id = ? AND category = ?', [config.channel_id, category]);
    if (ch) return ch.id;
  }
  // Sem canal configurado: usa #geral se existir, senão o canal de texto
  // mais antigo do servidor.
  const fallback = await db.get(
    "SELECT id FROM channels WHERE category = ? AND type = 'texto' ORDER BY (name = 'geral') DESC, created_at ASC LIMIT 1",
    [category]
  );
  return fallback ? fallback.id : null;
}

async function triggerServerBot(category, botKey, buildMessage) {
  try {
    const bot = await db.get('SELECT * FROM server_bots WHERE category = ? AND bot_key = ?', [category, botKey]);
    if (!bot || !bot.enabled) return;
    let config = {};
    try { config = bot.config ? JSON.parse(bot.config) : {}; } catch (_) {}
    const channelId = await getServerBotChannel(category, config);
    if (!channelId) return;
    const content = buildMessage();
    if (content) postSystemMessage(channelId, content);
  } catch (err) {
    console.error('Erro ao rodar bot do servidor:', err);
  }
}

// ---------- AUDIT LOG ----------
// Registra toda ação administrativa/de moderação de verdade (banir, expulsar,
// limpar canal, apagar mensagem de outro, mudar cargo, aplicar timeout) —
// nunca ações comuns do dia a dia de um usuário normal. Não é decorativo:
// aparece filtrável no painel admin (usuário, ação, tipo de alvo).
async function logAudit(actor, action, targetType, targetId, details) {
  try {
    await db.run(
      'INSERT INTO audit_logs (id, actor_id, actor_username, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [
        uuidv4(),
        actor ? actor.id : null,
        actor ? actor.username : null,
        action,
        targetType || null,
        targetId || null,
        details ? JSON.stringify(details) : null,
      ]
    );
  } catch (err) {
    console.error('Erro ao registrar audit log:', err);
  }
}

// ---------- RECOMPENSAS / STREAK DE ACESSO ----------
// Catálogo fixo (não precisa de tabela própria pra isso, só pros
// desbloqueios de cada usuário, que ficam em user_rewards).
const REWARDS_CATALOG = [
  {
    key: 'starter',
    name: 'Primeiros Passos',
    description: 'Criar sua conta no NEXT GAME',
    frame: 'rainbow',
    type: 'account',
  },
  {
    key: 'week',
    name: 'Ativo',
    description: '7 dias seguidos acessando',
    frame: 'sparkle',
    type: 'streak',
    days: 7,
  },
  {
    key: 'month',
    name: 'Dedicado',
    description: '30 dias seguidos acessando',
    frame: 'fire',
    type: 'streak',
    days: 30,
  },
  {
    key: 'seal90',
    name: 'Selo Membro Exclusivo',
    description: '90 dias seguidos acessando — selo redondo oficial, auditável',
    frame: 'legend',
    type: 'streak',
    days: 90,
    rare: true,
    image: '/assets/seal-90.png',
  },
  {
    key: 'seal120',
    name: 'Selo Membro Lendário',
    description: '120 dias seguidos acessando — selo oficial com seu nome, auditável',
    frame: 'diamond',
    type: 'streak',
    days: 120,
    rare: true,
    image: '/assets/seal-120.png',
    hasName: true,
  },
  {
    key: 'founder-eternal',
    name: 'Fundador Eterno',
    description:
      '365 dias seguidos acessando — selo exclusivo (só para as 2 primeiras pessoas que chegarem lá) + 1 ANO de NEXTGAME PLUS de graça',
    frame: 'eternal',
    type: 'streak',
    days: 365,
    rare: true,
    limitedSlots: 2,
    image: '/assets/seal-founder.png',
  },
];

// Catálogo de missões: cada uma libera num marco de dias de sequência e vale
// pontos se a pessoa acertar TODAS as perguntas do quiz sobre o NEXT GAME.
const MISSIONS_CATALOG = [
  {
    key: 'quiz_week',
    name: 'Quiz: Primeiros Passos',
    description: 'Disponível após 7 dias seguidos de acesso',
    unlockDays: 7,
    points: 10,
    questions: [
      { q: 'Qual ícone abre a Loja de Recompensas na barra de cima?', options: ['🔔 Sino', '🎁 Presente', '🔍 Lupa', '⚙️ Engrenagem'], correct: 1 },
      { q: 'O que acontece se você ficar um dia inteiro sem acessar o NEXT GAME?', options: ['Nada muda', 'Sua sequência de dias reinicia', 'Sua conta é banida', 'Você ganha pontos extra'], correct: 1 },
      { q: 'Como você cria uma nova sala de texto ou voz?', options: ['Só admins podem criar', 'Clicando no + do menu lateral', 'Mandando e-mail pro suporte', 'Não é possível criar salas'], correct: 1 },
    ],
  },
  {
    key: 'quiz_month',
    name: 'Quiz: Um Mês de NEXT GAME',
    description: 'Disponível após 30 dias seguidos de acesso',
    unlockDays: 30,
    points: 15,
    questions: [
      { q: 'Qual moldura de avatar você ganha ao completar 30 dias seguidos?', options: ['Rainbow', 'Sparkle', 'Fire', 'Legend'], correct: 2 },
      { q: 'Pra que serve o código de verificação de um selo?', options: ['É só um enfeite', 'Prova pública e auditável de que você desbloqueou aquela recompensa', 'Uma senha secreta', 'Um erro do sistema'], correct: 1 },
      { q: 'Onde você vê quem está jogando o quê agora, em tempo real?', options: ['No painel de Início, em "Jogando Agora"', 'Não dá pra ver', 'Só no perfil de cada um', 'Na tela de login'], correct: 0 },
    ],
  },
  {
    key: 'quiz_two_months',
    name: 'Quiz: Dois Meses de Dedicação',
    description: 'Disponível após 60 dias seguidos de acesso',
    unlockDays: 60,
    points: 20,
    questions: [
      { q: 'Pra que serve o botão 🔊/🔇 na barra de cima?', options: ['Mutar o microfone', 'Ligar/desligar todos os sons e efeitos do site', 'Ativar modo escuro', 'Sair da conta'], correct: 1 },
      { q: 'O que acontece quando alguém começa a compartilhar a tela numa call?', options: ['Nada muda no layout', 'A tela de quem compartilha fica em destaque (spotlight)', 'A call é encerrada', 'Só quem compartilha consegue ver'], correct: 1 },
      { q: 'Como funciona a verificação pública de um selo?', options: ['Precisa ser admin', 'Qualquer pessoa pode conferir o código, sem precisar de login', 'Só funciona uma vez', 'É automática, ninguém precisa verificar'], correct: 1 },
    ],
  },
  {
    key: 'quiz_seal90',
    name: 'Quiz: Rumo ao Selo de 90 Dias',
    description: 'Disponível após 90 dias seguidos de acesso',
    unlockDays: 90,
    points: 25,
    questions: [
      { q: 'Quantos dias seguidos são precisos pro Selo Membro Exclusivo (redondo)?', options: ['30', '60', '90', '120'], correct: 2 },
      { q: 'E pro Selo Membro Lendário (em faixa, com seu nome)?', options: ['90 dias', '100 dias', '120 dias', '365 dias'], correct: 2 },
      { q: 'O selo raro de 1 ano é limitado a quantas pessoas no total?', options: ['Sem limite', '10', '2', '100'], correct: 2 },
    ],
  },
  {
    key: 'quiz_seal120',
    name: 'Quiz: Rumo ao Selo de 120 Dias',
    description: 'Disponível após 120 dias seguidos de acesso',
    unlockDays: 120,
    points: 30,
    questions: [
      { q: 'O que faz sua sequência de dias reiniciar do zero?', options: ['Trocar de avatar', 'Ficar um dia sem acessar o NEXT GAME', 'Enviar muitas mensagens', 'Entrar numa call de voz'], correct: 1 },
      { q: 'Pra valer os pontos, o que uma missão exige?', options: ['Acertar pelo menos uma pergunta', 'Acertar TODAS as perguntas do quiz', 'Só abrir a missão', 'Pagar com dinheiro real'], correct: 1 },
      { q: 'Pra que serve o painel de Início (dashboard)?', options: ['Só mostra propaganda', 'Mostra servidores em destaque, quem está jogando, atividade recente e mais', 'É a tela de configurações', 'Só admins acessam'], correct: 1 },
    ],
  },
  {
    key: 'quiz_veteran',
    name: 'Quiz: Veterano NEXT GAME',
    description: 'Disponível após 180 dias seguidos de acesso',
    unlockDays: 180,
    points: 40,
    questions: [
      { q: 'Quantos dias seguidos são precisos pro selo exclusivo de Fundador Eterno?', options: ['180', '200', '300', '365'], correct: 3 },
      { q: 'O que torna um selo do NEXT GAME "auditável"?', options: ['A cor dourada', 'Um código público que qualquer um pode verificar', 'O tamanho da imagem', 'Nada, é só decoração'], correct: 1 },
      { q: 'Além do streak de acesso, o que mais rende pontos no NEXT GAME?', options: ['Comprar com dinheiro real', 'Completar as missões de quiz corretamente', 'Nada mais', 'Convidar amigos'], correct: 1 },
    ],
  },
];

function todayStr() {
  return new Date().toISOString().slice(0, 10);
}

function daysBetween(a, b) {
  return Math.round((new Date(b) - new Date(a)) / 86400000);
}

// Gera um código único e verificável (qualquer um pode conferir em
// /api/verify/:code sem precisar estar logado) — é o que torna o selo raro
// "auditável" de verdade, e não só uma imagem qualquer.
function generateVerificationCode(userId, rewardKey) {
  const hash = crypto
    .createHash('sha256')
    .update(`${userId}:${rewardKey}:${Date.now()}:${process.env.SESSION_SECRET || 'ng'}`)
    .digest('hex')
    .slice(0, 10)
    .toUpperCase();
  return `NG-${hash}`;
}

// Atualiza o streak de acesso do usuário e desbloqueia recompensas novas.
// Chamada tanto no registro (conta nova = dia 1) quanto em todo login.
async function updateStreakAndRewards(user) {
  const today = todayStr();
  let streak = user.login_streak || 0;
  let longest = user.longest_streak || 0;

  if (!user.last_login_date) {
    streak = 1;
  } else {
    const diff = daysBetween(user.last_login_date, today);
    if (diff === 0) {
      // já contou hoje, não mexe
    } else if (diff === 1) {
      streak += 1;
    } else {
      streak = 1; // quebrou a sequência
    }
  }
  longest = Math.max(longest, streak);

  await db.run('UPDATE users SET login_streak = ?, longest_streak = ?, last_login_date = ? WHERE id = ?', [
    streak,
    longest,
    today,
    user.id,
  ]);

  // Desbloqueia "Primeiros Passos" sempre (é só ter conta)
  await unlockReward(user.id, 'starter');

  for (const reward of REWARDS_CATALOG) {
    if (reward.type === 'streak' && streak >= reward.days) {
      await unlockReward(user.id, reward.key);
    }
  }

  return { streak, longest };
}

async function unlockReward(userId, rewardKey) {
  const existing = await db.get('SELECT id FROM user_rewards WHERE user_id = ? AND reward_key = ?', [
    userId,
    rewardKey,
  ]);
  if (existing) return;

  // Recompensas de "vagas limitadas" (ex.: só 2 pessoas no mundo) — checa se
  // ainda sobra vaga antes de conceder. Quem chegar depois das vagas
  // esgotadas simplesmente não recebe, mesmo batendo o requisito de dias.
  const catalogEntry = REWARDS_CATALOG.find((r) => r.key === rewardKey);
  if (catalogEntry && catalogEntry.limitedSlots) {
    const countRow = await db.get('SELECT COUNT(*) as c FROM user_rewards WHERE reward_key = ?', [rewardKey]);
    if (Number(countRow.c) >= catalogEntry.limitedSlots) return;
  }

  const code = generateVerificationCode(userId, rewardKey);
  await db.run('INSERT INTO user_rewards (id, user_id, reward_key, verification_code) VALUES (?, ?, ?, ?)', [
    uuidv4(),
    userId,
    rewardKey,
    code,
  ]);
  await grantCoins(userId, 25, `Recompensa desbloqueada: ${rewardKey}`);

  // Prêmio máximo do site: quem chega nos 365 dias seguidos (Fundador
  // Eterno) ganha, além do selo, 1 ano de NEXTGAME PLUS de verdade.
  if (rewardKey === 'founder-eternal') {
    await grantPlusFromReward(userId, 365);
  }
}

// ---------- NEXT COINS (moeda virtual cosmética — nunca envolve dinheiro real) ----------

async function grantCoins(userId, amount, reason) {
  try {
    await db.run('UPDATE users SET coins = coins + ? WHERE id = ?', [amount, userId]);
    await db.run('INSERT INTO coin_transactions (id, user_id, amount, reason) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      userId,
      amount,
      reason,
    ]);
  } catch (err) {
    console.error('Erro ao conceder NEXT Coins:', err);
  }
}

// ---------- ANTI-ROBÔ (prova de trabalho) ----------
// Quando o Shield está em alerta (ataque automático, anti-zumbi ou botão de emergência), login e cadastro
// exigem uma prova leve feita pelo navegador (~0,2 s): robôs em massa ficam caros, gente de verdade nem sente.
const POW_SECRET = crypto.randomBytes(32);
const POW_USED = new Map(); // token -> expira
function shieldObj() { return global[Symbol.for('bluex.shield.patched')]; }
function powRequired() { const sh = shieldObj(); return !!(sh && sh.attackActive && sh.attackActive()); }
function powBits() { const sh = shieldObj(); const st = sh && sh.stats && sh.stats(); return st && st.currentMinute && st.currentMinute.level !== 'normal' ? 19 : 17; }
function powSign(payload) { return crypto.createHmac('sha256', POW_SECRET).update(payload).digest('base64url'); }
function leadingZeroBits(buf) { let n = 0; for (const b of buf) { if (b === 0) { n += 8; continue; } n += Math.clz32(b) - 24; break; } return n; }
app.get('/api/challenge', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (!powRequired()) return res.json({ required: false });
  const payload = Buffer.from(JSON.stringify({ t: Date.now(), r: crypto.randomBytes(8).toString('hex'), b: powBits() })).toString('base64url');
  res.json({ required: true, token: payload + '.' + powSign(payload), bits: powBits() });
});
function requirePow(req, res, next) {
  if (!powRequired()) return next();
  const pow = (req.body && req.body.pow) || {};
  const fail = (m) => res.status(428).json({ error: m || 'Verificação anti-robô necessária. Recarregue a página e tente de novo.', powRequired: true });
  try {
    const token = String(pow.token || ''), nonce = String(pow.nonce || '');
    const [payload, sig] = token.split('.');
    if (!payload || !sig || nonce.length > 32) return fail();
    const a = Buffer.from(sig), b = Buffer.from(powSign(payload));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return fail();
    const info = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!info || Date.now() - info.t > 5 * 60_000 || Date.now() < info.t - 5000) return fail('Verificação expirada. Tente de novo.');
    if (POW_USED.has(token)) return fail('Verificação já usada. Tente de novo.');
    const h = crypto.createHash('sha256').update(token + ':' + nonce).digest();
    if (leadingZeroBits(h) < (info.b || 17)) return fail();
    POW_USED.set(token, Date.now() + 6 * 60_000);
    if (POW_USED.size > 5000) for (const [k, v] of POW_USED) if (v < Date.now()) POW_USED.delete(k);
  } catch (_) { return fail(); }
  next();
}

// ---------- AUTH ----------

app.post(
  '/api/register',
  authLimiter,
  requirePow,
  asyncHandler(async (req, res) => {
    const {
      username,
      email,
      password,
      remember,
      full_name,
      avatar,
      country,
      language,
      favorite_games,
      platforms,
      preferred_rank,
      play_style,
      birth_date,
      estimated_age,
      guardian_ack,
      terms_accepted,
      marketing_opt_in,
    } = req.body || {};
    // Checkbox de Termos direto no cadastro (item pedido: "aparece na hora
    // do cadastro de marcar caixinha") — sem isso marcado, nem cria a conta.
    // O front-end já bloqueia o botão, isso aqui é a revalidação de verdade
    // no servidor (nunca confia só no que o cliente mandou).
    if (terms_accepted !== true) {
      return res.status(400).json({ error: 'Você precisa aceitar os Termos de Uso pra criar uma conta.' });
    }
    if (
      !username ||
      !password ||
      typeof username !== 'string' ||
      typeof password !== 'string' ||
      username.length < 3 ||
      username.length > 32 ||
      password.length < 6 ||
      password.length > 200 ||
      !/^[a-zA-Z0-9_.-]+$/.test(username)
    ) {
      return res.status(400).json({
        error: 'Usuário (3-32 caracteres, só letras/números/._-) e senha (6-200 caracteres) são obrigatórios',
      });
    }
    if (!email || typeof email !== 'string' || !EMAIL_REGEX.test(email) || email.length > 200) {
      return res.status(400).json({ error: 'E-mail inválido' });
    }
    // ECA Digital (Lei 15.211/25) — data de nascimento passa a ser
    // obrigatória no cadastro. Não bloqueia menores de criar conta (a
    // plataforma não é exclusiva pra adultos), só permite sinalizar essas
    // contas depois pra moderação prioritária, como a lei pede.
    if (!birth_date || typeof birth_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(birth_date)) {
      return res.status(400).json({ error: 'Data de nascimento é obrigatória' });
    }
    const birthDateObj = new Date(birth_date + 'T00:00:00Z');
    const now = new Date();
    const ageYears = (now - birthDateObj) / (365.25 * 24 * 60 * 60 * 1000);
    if (isNaN(birthDateObj.getTime()) || birthDateObj > now || ageYears > 120) {
      return res.status(400).json({ error: 'Data de nascimento inválida' });
    }
    // Menor de 13 não cria conta (Termos 1.1 e LGPD art. 14).
    if (idadeEmAnos(birth_date) < IDADE_MINIMA) {
      return res.status(403).json({ error: 'O NEXT GAME é só para maiores de 13 anos. Não criamos a conta e não guardamos seus dados.' });
    }
    // Reforço sem custo (ECA Digital) — menor de 18 precisa confirmar que um
    // responsável está ciente. O front-end já bloqueia isso, aqui é a
    // revalidação de verdade no servidor.
    if (idadeEmAnos(birth_date) < 18 && guardian_ack !== true) {
      return res.status(400).json({ error: 'Confirme que um responsável está ciente do seu uso da plataforma pra continuar.' });
    }
    const existingUsername = await db.get('SELECT id FROM users WHERE username = ?', [username]);
    if (existingUsername) return res.status(409).json({ error: 'Usuário já existe' });
    const existingEmail = await db.get('SELECT id FROM users WHERE email = ?', [email]);
    if (existingEmail) return res.status(409).json({ error: 'Já existe uma conta com esse e-mail' });

    // Campos do assistente de cadastro (passos 2 e 3) — todos opcionais, só
    // enriquecem o perfil gamer desde o início. Favoritos/plataforma vêm como
    // array e são guardados como JSON (lista curta, não precisa de tabela própria).
    let avatarValue = null;
    if (typeof avatar === 'string' && avatar.length <= 350000 && (avatar.startsWith('data:image/') || avatar.startsWith('emoji:'))) {
      avatarValue = avatar;
    }
    const favoriteGamesValue =
      Array.isArray(favorite_games) && favorite_games.length > 0
        ? JSON.stringify(favorite_games.slice(0, 10).map((g) => String(g).slice(0, 40)))
        : null;
    const platformsValue =
      Array.isArray(platforms) && platforms.length > 0
        ? JSON.stringify(platforms.slice(0, 6).map((p) => String(p).slice(0, 20)))
        : null;

    // Não conta o usuário-bot da IA aqui, senão a primeira pessoa de verdade
    // que se cadastra nunca vira admin (o bot já ocupa a "vaga" de primeiro).
    const countRow = await db.get('SELECT COUNT(*) as c FROM users WHERE id != ?', [AI_BOT_USER_ID]);
    const isFirstUser = Number(countRow.c) === 0;
    const id = uuidv4();
    const password_hash = bcrypt.hashSync(password, 10);
    // Identificação por hashtag (estilo Discord): todo usuário novo já
    // nasce com @username#1234. O username continua único nesta aplicação
    // (login, DMs, menções e várias outras rotas dependem disso), então a
    // hashtag aqui funciona como identificador público extra — sempre único
    // por construção — em vez de precisar liberar nomes duplicados, o que
    // exigiria reescrever login e dezenas de buscas por username em todo o
    // backend. Ver nota completa na resposta final sobre essa decisão.
    const discriminator = await db.generateUniqueDiscriminator(username);
    const usernameTag = `${username}#${discriminator}`;
    // Confirmação de e-mail REATIVADA (03/09) — domínio nextgameblue.stream
    // agora verificado no Resend, e RESEND_API_KEY/RESEND_FROM configurados
    // no Render, então o e-mail de verdade sai pra qualquer usuário (não só
    // pra quem criou a conta do Resend). Todo cadastro novo já nasce com
    // email_verified = 0 e recebe um código de 6 dígitos por e-mail — o
    // requireAuth() já bloqueia o resto do site até confirmar (allowlist:
    // /api/me, /api/logout, /api/verify-email, /api/resend-verification-code).
    // Idade estimada por câmera é opcional e calculada no navegador da
    // pessoa — aqui só sanitiza (número plausível entre 1 e 100) ou ignora
    // qualquer coisa fora disso, já que veio do cliente e pode vir zoado.
    const estimatedAgeValue =
      Number.isFinite(Number(estimated_age)) && Number(estimated_age) >= 1 && Number(estimated_age) <= 100
        ? Math.round(Number(estimated_age))
        : null;

    const verificationCode = generateEmailVerificationCode();
    const verificationExpires = new Date(Date.now() + 15 * 60 * 1000).toISOString();

    const guardianAckValue = idadeEmAnos(birth_date) < 18 && guardian_ack === true ? new Date().toISOString() : null;
    await db.run(
      `INSERT INTO users (
        id, username, password_hash, email, email_verified, verification_code, verification_expires,
        is_admin, avatar, full_name,
        country, language, favorite_games, platforms, preferred_rank, play_style,
        discriminator, username_tag, birth_date, estimated_age, guardian_ack_at
      ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        username,
        password_hash,
        email,
        verificationCode,
        verificationExpires,
        isFirstUser ? 1 : 0,
        avatarValue,
        (full_name || '').slice(0, 80) || null,
        (country || '').slice(0, 60) || null,
        (language || '').slice(0, 40) || null,
        favoriteGamesValue,
        platformsValue,
        (preferred_rank || '').slice(0, 40) || null,
        ['competitivo', 'casual', 'ambos'].includes(play_style) ? play_style : null,
        discriminator,
        usernameTag,
        birth_date,
        estimatedAgeValue,
        guardianAckValue,
      ]
    );

    // Aceite já marcado no próprio formulário de cadastro (checkbox
    // validada acima) — grava na hora, então essa conta nunca vê a tela
    // separada de "aceitar termos" depois, só quem se cadastrou ANTES
    // dessa checkbox existir é que vê isso ao logar de novo.
    await db.run("UPDATE users SET terms_accepted_at = datetime('now'), terms_version = ? WHERE id = ?", [
      CURRENT_TERMS_VERSION,
      id,
    ]);
    logAudit({ id, username }, 'terms_accept', 'user', id, { version: CURRENT_TERMS_VERSION, via: 'cadastro' });
    await privacidade.registrarConsentimento(id, 'termos', true, 'cadastro');
    if (marketing_opt_in === true) await privacidade.definirNovidades(id, true, 'cadastro');

    sendVerificationEmail(email, verificationCode, username).catch((err) =>
      console.error('Falha ao enviar e-mail de verificação:', err)
    );

    applySessionDuration(req, remember !== false);
    req.session.userId = id;
    req.session.sessionId = await createUserSession(id, req);
    res.json({
      id,
      username,
      email,
      is_admin: isFirstUser ? 1 : 0,
      discriminator,
      username_tag: usernameTag,
      email_verified: false,
      requiresEmailVerification: true,
      requiresTermsAcceptance: false,
    });

    // Cada conta começa sem nenhum servidor — igual Discord: cria o seu
    // próprio (dono desde o início) ou entra em outro só com convite/senha.
    // Antes toda conta nova entrava automático em "gamers"/"trabalho"; isso
    // foi removido a pedido — cada perfil fica isolado por padrão.
    postSystemMessage(WELCOME_CHANNEL_ID, `🎉 ${username} acabou de entrar no NEXT GAME! Dê as boas-vindas.`);
    updateStreakAndRewards({ id, login_streak: 0, longest_streak: 0, last_login_date: null }).catch(() => {});
  })
);

app.post(
  '/api/login',
  authLimiter,
  requirePow,
  asyncHandler(async (req, res) => {
    const { username, password, remember } = req.body || {};
    // Sem isso, um POST sem "username" (ex: campo com nome errado do lado do
    // cliente, ou requisição malformada) derrubava com 500 — o driver do
    // banco não aceita "undefined" como parâmetro de bind. Corrige a causa
    // em vez de só engolir o erro (item 9 da auditoria).
    if (!username || typeof username !== 'string' || !password) {
      return res.status(400).json({ error: 'Usuário e senha são obrigatórios' });
    }
    const user = await db.get('SELECT * FROM users WHERE username = ?', [username]);
    if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
      return res.status(401).json({ error: 'Usuário ou senha inválidos' });
    }
    if (user.is_banned) return res.status(403).json({ error: 'Esta conta foi banida' });

    // Conta com 2FA ligado: não loga direto — devolve um token temporário
    // que o cliente troca por uma sessão de verdade em /api/login/2fa,
    // depois de digitar o código do app autenticador.
    if (user.totp_enabled) {
      const tempToken = createPending2FAToken(user.id, remember === true);
      return res.json({ requires2fa: true, tempToken });
    }

    applySessionDuration(req, remember === true);
    req.session.userId = user.id;
    req.session.sessionId = await createUserSession(user.id, req);
    flagIfNewAdminDevice(user, req, req.session.sessionId).catch(() => {});
    res.json({
      id: user.id,
      username: user.username,
      email: user.email,
      is_admin: user.is_admin,
      discriminator: user.discriminator,
      username_tag: user.username_tag || `${user.username}#${user.discriminator || '0000'}`,
      email_verified: !!user.email_verified,
      requiresEmailVerification: !user.email_verified,
      requiresTermsAcceptance: user.terms_version !== CURRENT_TERMS_VERSION,
    });
    updateStreakAndRewards(user).catch((err) => console.error('Erro ao atualizar streak:', err));
  })
);

// ---------- RECUPERAÇÃO DE SENHA ----------
// Reaproveita a mesma infra de e-mail da confirmação de cadastro (mailer.js
// via Resend). Sem RESEND_API_KEY configurada (ou sem domínio verificado),
// o e-mail não sai de verdade — mas o link fica no log do servidor, então
// dá pra destravar manualmente enquanto isso não é configurado. O endpoint
// SEMPRE responde a mesma mensagem genérica, exista ou não esse usuário —
// não dá pra usar isso pra descobrir quem tem conta aqui.
//
// Fluxo em 2 passos (a pedido, pra pessoa não se confundir no e-mail
// digitado): primeiro digita o USUÁRIO (mesmo dado usado pra login, sem
// precisar lembrar qual e-mail cadastrou) e vê uma prévia mascarada do
// e-mail (ex: "re***@gmail.com") antes de confirmar o envio de verdade.
function maskEmail(email) {
  const str = String(email || '');
  const at = str.indexOf('@');
  if (at <= 0) return '***';
  const local = str.slice(0, at);
  const domain = str.slice(at + 1);
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${'*'.repeat(Math.max(3, local.length - visible.length))}@${domain}`;
}

app.post(
  '/api/forgot-password/lookup',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { username } = req.body || {};
    if (!username || typeof username !== 'string') {
      return res.status(400).json({ error: 'Digite seu usuário.' });
    }
    const user = await db.get('SELECT email FROM users WHERE username = ?', [username.trim()]);
    if (!user || !user.email) {
      return res.status(404).json({ error: 'Não encontramos esse usuário (ou ele não tem e-mail cadastrado).' });
    }
    res.json({ maskedEmail: maskEmail(user.email) });
  })
);

app.post(
  '/api/forgot-password',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { username } = req.body || {};
    const generic = {
      ok: true,
      message: 'Se esse usuário tiver uma conta aqui, enviamos um link pra trocar a senha.',
    };
    if (!username || typeof username !== 'string') {
      return res.json(generic);
    }
    const user = await db.get('SELECT id, username, email FROM users WHERE username = ?', [username.trim()]);
    if (!user || !user.email) return res.json(generic);

    const token = crypto.randomBytes(32).toString('hex');
    const expires = new Date(Date.now() + 60 * 60 * 1000).toISOString(); // 1h
    await db.run('UPDATE users SET reset_token = ?, reset_token_expires = ? WHERE id = ?', [
      token,
      expires,
      user.id,
    ]);
    const resetUrl = `${req.protocol}://${req.get('host')}/?reset=${token}`;
    sendPasswordResetEmail(user.email, resetUrl, user.username).catch((err) =>
      console.error('Erro ao enviar e-mail de troca de senha:', err)
    );
    res.json(generic);
  })
);

app.post(
  '/api/reset-password',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { token, newPassword } = req.body || {};
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Link inválido.' });
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 200) {
      return res.status(400).json({ error: 'Nova senha precisa ter 6-200 caracteres.' });
    }
    const user = await db.get('SELECT * FROM users WHERE reset_token = ?', [token]);
    if (!user || !user.reset_token_expires || new Date(user.reset_token_expires) < new Date()) {
      return res.status(400).json({ error: 'Link expirado ou inválido — peça um novo.' });
    }
    const newHash = bcrypt.hashSync(newPassword, 10);
    await db.run('UPDATE users SET password_hash = ?, reset_token = NULL, reset_token_expires = NULL WHERE id = ?', [
      newHash,
      user.id,
    ]);
    // Troca de senha por link é sensível — encerra qualquer sessão já aberta
    // dessa conta (inclusive uma que talvez tenha sido comprometida), pra
    // precisar entrar de novo com a senha nova em todo lugar.
    await db.run('UPDATE user_sessions SET revoked = 1 WHERE user_id = ?', [user.id]);
    res.json({ ok: true, message: 'Senha trocada! Já pode entrar com a senha nova.' });
  })
);

// ---------- CONFIRMAÇÃO DE E-MAIL POR CÓDIGO (bloqueio até confirmar) ----------
// requireAuth já barra qualquer rota fora da allowlist pra quem tem
// email_verified=0 — estas duas rotas ESTÃO na allowlist, então funcionam
// mesmo pra conta ainda não confirmada (é exatamente o que ela precisa
// poder chamar pra sair do bloqueio).
app.post(
  '/api/verify-email',
  authLimiter,
  requireAuth,
  asyncHandler(async (req, res) => {
    const { code } = req.body || {};
    if (req.user.email_verified) return res.json({ ok: true, already_verified: true });
    if (!code || typeof code !== 'string') {
      return res.status(400).json({ error: 'Informe o código recebido por e-mail.' });
    }
    if (!req.user.verification_code || req.user.verification_code !== code.trim()) {
      return res.status(400).json({ error: 'Código incorreto.' });
    }
    if (!req.user.verification_expires || new Date(req.user.verification_expires) < new Date()) {
      return res.status(400).json({ error: 'Código expirado — peça um novo.' });
    }
    await db.run(
      'UPDATE users SET email_verified = 1, verification_code = NULL, verification_expires = NULL WHERE id = ?',
      [req.user.id]
    );
    res.json({ ok: true });
  })
);

app.post(
  '/api/resend-verification-code',
  authLimiter,
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.user.email_verified) return res.json({ ok: true, already_verified: true });
    if (!req.user.email) {
      return res.status(400).json({ error: 'Sua conta não tem e-mail cadastrado — fale com o suporte.' });
    }
    const code = generateEmailVerificationCode();
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await db.run('UPDATE users SET verification_code = ?, verification_expires = ? WHERE id = ?', [
      code,
      expires,
      req.user.id,
    ]);
    await sendVerificationEmail(req.user.email, code, req.user.username);
    res.json({ ok: true });
  })
);

// ---------- TERMOS DE USO ----------
// Versão pública (sem login) — pra quem ainda está no cadastro conseguir ler
// o texto antes de marcar a caixinha, já que ainda não tem sessão nenhuma.
app.get('/api/terms/public', (req, res) => {
  res.json({ version: CURRENT_TERMS_VERSION, content: termos() });
});

// ---------- VERIFICAÇÃO DE IDADE POR CÂMERA — HANDOFF PELO CELULAR ----------
// Pedido: nem todo computador tem câmera, então a pessoa pode escanear um QR
// Code e fazer a verificação (rosto → idade estimada) direto pelo celular. Só
// funciona ANTES do cadastro (sem conta/sessão ainda), por isso não usa
// Socket.io (que exige userId autenticado no handshake) — é um pareamento
// simples por token efêmero, guardado só em memória (nunca no banco), com
// expiração curta. A foto em si NUNCA passa pelo servidor em nenhum dos dois
// lados — o rosto é analisado no navegador (computador OU celular, via
// face-api.js), só o número da idade estimada atravessa essa ponte.
const ageCameraPairings = new Map(); // token -> { result: number|null, createdAt }
const AGE_CAMERA_PAIR_TTL_MS = 10 * 60 * 1000; // 10 minutos é bastante pra escanear e tirar a foto

setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of ageCameraPairings) {
    if (now - entry.createdAt > AGE_CAMERA_PAIR_TTL_MS) ageCameraPairings.delete(token);
  }
}, 60 * 1000).unref();

// QR Code gerado aqui mesmo: antes o endereço com o token ia pra um site de terceiros.
const qrPareamento = (req, pagina, token) =>
  QRCode.toDataURL(`${req.protocol}://${req.get('host')}/${pagina}?token=${encodeURIComponent(token)}`, { width: 200, margin: 1 });

app.post('/api/age-camera-pair', asyncHandler(async (req, res) => {
  const token = uuidv4();
  ageCameraPairings.set(token, { result: null, createdAt: Date.now() });
  res.json({ token, expiresInMs: AGE_CAMERA_PAIR_TTL_MS, qr: await qrPareamento(req, 'age-camera-mobile.html', token) });
}));

app.post('/api/age-camera-pair/:token/submit', (req, res) => {
  const entry = ageCameraPairings.get(req.params.token);
  if (!entry) return res.status(404).json({ error: 'Código expirado ou inválido — gere um novo QR Code.' });
  const age = Number((req.body || {}).age);
  if (!Number.isFinite(age) || age < 1 || age > 100) {
    return res.status(400).json({ error: 'Idade estimada inválida' });
  }
  entry.result = Math.round(age);
  res.json({ ok: true });
});

app.get('/api/age-camera-pair/:token/result', (req, res) => {
  const entry = ageCameraPairings.get(req.params.token);
  if (!entry) return res.status(404).json({ error: 'Código expirado ou inválido' });
  res.json({ age: entry.result });
});

// ---------- USAR CÂMERA DO CELULAR NUMA CHAMADA DE VOZ (QR Code) ----------
// Pedido (ajustado depois do feedback): a pessoa não queria ver "duas
// entradas" na chamada (o computador saindo/entrando de novo) — queria só
// UM participante, com a câmera vindo do celular. Então isso NÃO faz login
// nenhum: é uma ponte de sinalização WebRTC (troca de SDP oferta/resposta)
// entre o celular e a aba do computador, guardada só em memória (nunca no
// banco), com token de uso único e expiração curta. O vídeo em si NUNCA passa
// pelo servidor — depois da sinalização, celular e computador conversam
// direto (P2P, mesmo esquema já usado nas chamadas), e o computador só
// REPASSA essa câmera pros outros participantes usando o mesmo pc.addTrack()
// que a câmera normal do computador já usa — nenhuma linha do motor de
// chamada existente foi alterada, só reaproveitada.
const phoneCameraSignaling = new Map(); // token -> { offer, answer, createdAt }
const PHONE_CAMERA_SIGNAL_TTL_MS = 5 * 60 * 1000; // 5 min é de sobra pra escanear e conectar

setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of phoneCameraSignaling) {
    if (now - entry.createdAt > PHONE_CAMERA_SIGNAL_TTL_MS) phoneCameraSignaling.delete(token);
  }
}, 60 * 1000).unref();

app.post(
  '/api/phone-camera-pair',
  requireAuth,
  asyncHandler(async (req, res) => {
    const token = uuidv4();
    phoneCameraSignaling.set(token, { offer: null, answer: null, createdAt: Date.now() });
    res.json({ token, expiresInMs: PHONE_CAMERA_SIGNAL_TTL_MS, qr: await qrPareamento(req, 'phone-camera-source.html', token) });
  })
);

// Celular manda a oferta (sem exigir login — quem abre o link é quem
// escaneou o QR gerado por uma conta já autenticada).
app.post('/api/phone-camera-pair/:token/offer', (req, res) => {
  const entry = phoneCameraSignaling.get(req.params.token);
  if (!entry) return res.status(404).json({ error: 'Código expirado ou inválido' });
  const { sdp } = req.body || {};
  if (!sdp || typeof sdp !== 'string') return res.status(400).json({ error: 'Oferta inválida' });
  entry.offer = sdp;
  res.json({ ok: true });
});

// Computador consulta se já chegou oferta do celular.
app.get('/api/phone-camera-pair/:token/offer', (req, res) => {
  const entry = phoneCameraSignaling.get(req.params.token);
  if (!entry) return res.status(404).json({ error: 'Código expirado ou inválido' });
  res.json({ sdp: entry.offer });
});

// Computador manda a resposta depois de processar a oferta.
app.post(
  '/api/phone-camera-pair/:token/answer',
  requireAuth,
  asyncHandler(async (req, res) => {
    const entry = phoneCameraSignaling.get(req.params.token);
    if (!entry) return res.status(404).json({ error: 'Código expirado ou inválido' });
    const { sdp } = req.body || {};
    if (!sdp || typeof sdp !== 'string') return res.status(400).json({ error: 'Resposta inválida' });
    entry.answer = sdp;
    res.json({ ok: true });
  })
);

// Celular consulta se já chegou a resposta do computador.
app.get('/api/phone-camera-pair/:token/answer', (req, res) => {
  const entry = phoneCameraSignaling.get(req.params.token);
  if (!entry) return res.status(404).json({ error: 'Código expirado ou inválido' });
  res.json({ sdp: entry.answer });
});

app.get(
  '/api/terms',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({
      version: CURRENT_TERMS_VERSION,
      content: termos(),
      already_accepted: req.user.terms_version === CURRENT_TERMS_VERSION,
    });
  })
);

app.post(
  '/api/terms/accept',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run("UPDATE users SET terms_accepted_at = datetime('now'), terms_version = ? WHERE id = ?", [
      CURRENT_TERMS_VERSION,
      req.user.id,
    ]);
    await privacidade.registrarConsentimento(req.user.id, 'termos', true, 'tela_de_aceite');
    logAudit(req.user, 'terms_accept', 'user', req.user.id, { version: CURRENT_TERMS_VERSION });
    res.json({ ok: true });
  })
);

app.post(
  '/api/login/2fa',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { tempToken, code } = req.body || {};
    const pending = tempToken && pending2FALogins.get(tempToken);
    if (!pending || pending.expires < Date.now()) {
      if (tempToken) pending2FALogins.delete(tempToken);
      return res.status(401).json({ error: 'Login expirado — tente novamente desde o início.' });
    }
    const user = await db.get('SELECT * FROM users WHERE id = ?', [pending.userId]);
    if (!user || user.is_banned || !user.totp_enabled) {
      pending2FALogins.delete(tempToken);
      return res.status(401).json({ error: 'Não foi possível concluir o login' });
    }
    const valid = code && authenticator.check(String(code).trim(), user.totp_secret);
    if (!valid) return res.status(401).json({ error: 'Código incorreto' });

    pending2FALogins.delete(tempToken);
    applySessionDuration(req, pending.remember === true);
    req.session.userId = user.id;
    req.session.sessionId = await createUserSession(user.id, req);
    flagIfNewAdminDevice(user, req, req.session.sessionId).catch(() => {});
    res.json({
      id: user.id,
      username: user.username,
      email: user.email,
      is_admin: user.is_admin,
      discriminator: user.discriminator,
      username_tag: user.username_tag || `${user.username}#${user.discriminator || '0000'}`,
      email_verified: !!user.email_verified,
      requiresEmailVerification: !user.email_verified,
      requiresTermsAcceptance: user.terms_version !== CURRENT_TERMS_VERSION,
    });
    updateStreakAndRewards(user).catch((err) => console.error('Erro ao atualizar streak:', err));
  })
);

// ---------- API DE ÁUDIO PRA INTEGRAÇÃO EXTERNA ----------
// Pedido: "separar a API de áudio pra integrar no jogo de um amigo" — em vez
// de reinventar sinalização/WebRTC do zero, o jogo externo reaproveita a
// MESMA infraestrutura de sala de voz que o NEXT GAME já usa (socket.io
// 'rtc:join'/'rtc:signal', ver mais abaixo), só que "embrulhada" num widget
// próprio (public/voice-widget.html) que roda dentro de um <iframe>/WebView
// do jogo do amigo. Isso é bem mais simples e seguro do que expor
// cookie/sessão do NEXT GAME pro código de outro site: o jogo externo nunca
// vê a sessão em si, só o resultado (userId/username/avatar) através desse
// endpoint — e só depois que a PESSOA mesmo fez login de verdade no widget.
//
// Convenção de nome de sala pros três modos pedidos (qualquer string
// funciona como roomId no 'rtc:join' — não precisa existir como canal no
// banco, ver esse handler abaixo):
//   geral        -> 'ext-geral'                        (uma sala só, compartilhada)
//   lobby        -> 'ext-lobby-<gameKey>'               (lobby por jogo externo)
//   sala de jogo -> 'ext-match-<gameKey>-<matchId>'     (uma por partida)
// gameKey identifica o jogo externo (ex: "jogodoamigo"); matchId é gerado
// pelo próprio backend/jogo do amigo (precisa ser igual pra todo mundo
// naquela partida, pra caírem na mesma sala).
app.get(
  '/api/integration/voice/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Só o mínimo necessário pro widget/SDK externo montar a tile da pessoa
    // na call — de propósito NÃO manda e-mail, plano, pontos etc (perfil
    // interno completo fica só pro próprio NEXT GAME).
    res.json({
      userId: req.user.id,
      username: req.user.username,
      avatar: req.user.avatar,
      avatar_frame: req.user.avatar_frame,
    });
  })
);

app.post('/api/logout', (req, res) => {
  if (req.session && req.session.sessionId) {
    db.run('UPDATE user_sessions SET revoked = 1 WHERE id = ?', [req.session.sessionId]).catch(() => {});
  }
  req.session = null;
  res.json({ ok: true });
});

app.get(
  '/api/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    // Se o Plus dessa conta veio de prêmio (Fundador Eterno) e já venceu o
    // prazo de 1 ano, rebaixa aqui — checagem "preguiçosa" a cada /api/me,
    // sem precisar de nenhum job/cron rodando em segundo plano.
    await checkPlanExpiry(req.user);

    // Total de mensagens enviadas (histórico completo), usado só pra calcular
    // um "nível" divertido no perfil — não é uma métrica séria de nada.
    const countRow = await db.get('SELECT COUNT(*) as c FROM messages WHERE user_id = ? AND deleted = 0', [
      req.user.id,
    ]);
    res.json({
      id: req.user.id,
      username: req.user.username,
      discriminator: req.user.discriminator,
      username_tag: req.user.username_tag || `${req.user.username}#${req.user.discriminator || '0000'}`,
      is_admin: req.user.is_admin,
      // Staff parcial (só BLUEX/moderação básica) — ver requireModerator.
      // is_admin sempre implica acesso total, independente disso.
      is_moderator: !!req.user.is_moderator,
      // Proprietário/ROOT — acima de admin geral, ver requireRoot.
      is_root: !!req.user.is_root,
      // Selo de verificado (conta oficial NEXT GAME) — separado de is_admin,
      // ver /api/admin/users/:id/verify.
      is_verified: !!req.user.is_verified,
      verified_gold: !!req.user.verified_gold,
      email: req.user.email,
      email_verified: !!req.user.email_verified,
      // Termos de Uso — ver CURRENT_TERMS_VERSION/TERMS_ALLOWLIST acima.
      terms_accepted: req.user.terms_version === CURRENT_TERMS_VERSION,
      status_message: req.user.status_message,
      avatar: req.user.avatar,
      avatar_frame: req.user.avatar_frame,
      message_count: Number(countRow.c),
      login_streak: req.user.login_streak || 0,
      longest_streak: req.user.longest_streak || 0,
      points: req.user.points || 0,
      region: req.user.region,
      language: req.user.language,
      bio: req.user.bio,
      reputation: req.user.reputation || 0,
      full_name: req.user.full_name,
      country: req.user.country,
      platforms: req.user.platforms ? JSON.parse(req.user.platforms) : [],
      favorite_games: req.user.favorite_games ? JSON.parse(req.user.favorite_games) : [],
      preferred_rank: req.user.preferred_rank,
      play_style: req.user.play_style,
      coins: req.user.coins || 0,
      presence_status: req.user.presence_status || 'online',
      // ECA Digital (Lei 15.211/25) — usado só pro frontend mostrar um aviso
      // de segurança pra própria pessoa; nunca é exposto a outros usuários.
      is_minor: isMinorAccount(req.user.birth_date),
      // NEXTGAME PLUS — 'free' ou 'plus'. Controla limite de anexo e
      // qualidade de transmissão liberada no frontend. Admin (dono/moderador
      // da plataforma) sempre aparece como Plus — acesso total, sem precisar
      // assinar nada.
      plan: req.user.is_admin ? 'plus' : req.user.plan || 'free',
      // Usado pelo painel /admin.html pra saber, antes de tentar carregar
      // qualquer dado, se essa conta de admin já passou pela exigência de
      // 2FA (ver requireAdmin) — evita uma tela cheia de erros 403 e mostra
      // direto a orientação certa (ativar 2FA nas configurações da conta).
      totp_enabled: !!req.user.totp_enabled,
      // E-mail alternativo (recuperação) — nunca manda o backup_email_code
      // pro frontend, só se já tem um alternativo confirmado e qual é (pra
      // mostrar mascarado nas configurações).
      backup_email: req.user.backup_email_verified ? req.user.backup_email : null,
      backup_email_pending: !!(req.user.backup_email && !req.user.backup_email_verified),
    });
  })
);

// ---------- SERVIDORES ICE (STUN/TURN) PRA CHAMADA DE VOZ/VÍDEO ----------
// Por que isso é um endpoint e não uma constante fixa no app.js: sem um
// servidor TURN, dois usuários atrás de NAT restritivo (comum em dado móvel,
// wifi de empresa/escola/faculdade) simplesmente NÃO CONSEGUEM se conectar
// direto — a chamada falha silenciosamente pra eles, mesmo com só 2 pessoas
// na sala. Isso é bem mais comum do que parece e é a causa nº1 de "call não
// conecta" que só acontece com ALGUMAS pessoas.
//
// Três níveis de prioridade, do melhor pro pior:
//   1. METERED_DOMAIN + METERED_API_KEY — conta própria no metered.ca, que
//      gera um usuário/senha TURN novo a cada chamada (mais seguro que fixo,
//      e é assim que o painel deles funciona: não tem usuário/senha fixo pra
//      copiar, só uma chave secreta que o SERVIDOR usa pra pedir credenciais
//      novas na hora — nunca expõe a chave pro navegador da pessoa).
//   2. TURN_URL/TURN_USERNAME/TURN_CREDENTIAL — outro provedor TURN
//      qualquer com usuário/senha fixos.
//   3. Relay público de testes do Open Relay Project (compartilhado com o
//      mundo inteiro, pode ficar lento/instável com muita gente usando ao
//      mesmo tempo — ok pra um grupo de amigos, não pra produção séria).
// Todas essas variáveis podem ser trocadas a qualquer momento nas variáveis
// de ambiente do Render, sem precisar reempacotar/redeploy do frontend.
app.get(
  '/api/ice-servers',
  requireAuth,
  asyncHandler(async (req, res) => {
    const servers = [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun.relay.metered.ca:80' },
    ];

    const meteredDomain = process.env.METERED_DOMAIN;
    const meteredApiKey = process.env.METERED_API_KEY;
    if (meteredDomain && meteredApiKey) {
      try {
        const meteredRes = await fetch(
          `https://${meteredDomain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(meteredApiKey)}`
        );
        if (meteredRes.ok) {
          const meteredServers = await meteredRes.json();
          if (Array.isArray(meteredServers) && meteredServers.length > 0) {
            return res.json({ iceServers: [...servers, ...meteredServers], usingSharedRelay: false });
          }
        }
        console.error('[ice-servers] metered.ca não devolveu credenciais válidas — caindo pro próximo nível.');
      } catch (err) {
        console.error('[ice-servers] Erro ao buscar credenciais do metered.ca:', err.message);
      }
    }

    const turnUrl = process.env.TURN_URL;
    if (turnUrl) {
      // Suporta uma ou várias URLs separadas por vírgula (ex: udp + tcp + tls)
      turnUrl.split(',').map((u) => u.trim()).filter(Boolean).forEach((urls) => {
        servers.push({ urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL });
      });
      return res.json({ iceServers: servers, usingSharedRelay: false });
    }

    // Sem nada configurado — usa o relay público gratuito do Open Relay
    // Project (credenciais de teste documentadas publicamente por eles
    // mesmos, não é nenhum segredo vazado). As 3 variantes cobrem redes
    // diferentes: UDP é o caminho mais rápido/comum; TCP porta 80 e TLS
    // porta 443 salvam quem está atrás de firewall bem restritivo (rede de
    // empresa/escola) que só libera as portas normais de web.
    [
      'turn:relay.metered.ca:80',
      'turn:relay.metered.ca:80?transport=tcp',
      'turns:relay.metered.ca:443?transport=tcp',
    ].forEach((urls) => {
      servers.push({ urls, username: 'openrelayproject', credential: 'openrelayproject' });
    });
    res.json({ iceServers: servers, usingSharedRelay: true });
  })
);

// ---------- NEXTGAME PLUS (assinatura via PayPal) ----------
// Igual o TURN acima: nada disso funciona sem você criar sua própria conta
// (PayPal Business/Developer) e colocar as chaves nas variáveis de ambiente
// do Render. Enquanto as variáveis não existem, os endpoints abaixo
// respondem "não configurado" em vez de quebrar — o site continua
// funcionando 100% no plano FREE. Variáveis necessárias:
//   PAYPAL_CLIENT_ID       — em developer.paypal.com > Apps & Credentials
//   PAYPAL_CLIENT_SECRET   — mesma tela, "Secret"
//   PAYPAL_PLAN_ID         — criado em PayPal > Billing Plans (assinatura
//                            recorrente mensal), formato "P-XXXXXXXXXXXXX"
//   PAYPAL_WEBHOOK_ID      — em Developer Dashboard > Webhooks, ao cadastrar
//                            a URL https://SEU-SITE/api/paypal/webhook
//   PAYPAL_MODE            — "sandbox" (testes) ou "live" (cobrança real)
// Ver DEPLOY.md pra passo a passo completo.

// Admin sempre conta como Plus (mesma regra usada em fileSizeLimitFor).
function isPlusAccount(user) {
  return !!(user && (user.plan === 'plus' || user.is_admin));
}

function isPayPalConfigured() {
  return !!(process.env.PAYPAL_CLIENT_ID && process.env.PAYPAL_CLIENT_SECRET && process.env.PAYPAL_PLAN_ID);
}

function paypalApiBase() {
  return process.env.PAYPAL_MODE === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com';
}

// OAuth2 client-credentials — token de curta duração pra chamar a API do
// PayPal (confirmar assinatura, verificar webhook). Não guarda cache do
// token porque essas chamadas são raras (só quando alguém assina/cancela),
// não justifica a complexidade de cachear com expiração.
async function getPayPalAccessToken() {
  const auth = Buffer.from(`${process.env.PAYPAL_CLIENT_ID}:${process.env.PAYPAL_CLIENT_SECRET}`).toString('base64');
  const res = await fetch(`${paypalApiBase()}/v1/oauth2/token`, {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials',
  });
  if (!res.ok) throw new Error('Falha ao autenticar com o PayPal: ' + res.status);
  const data = await res.json();
  return data.access_token;
}

// Concede/revoga o plano Plus numa conta — reaproveitado tanto pelo fluxo
// de assinatura de verdade (webhook/confirm) quanto pela concessão manual
// de admin (suporte, cortesia, teste antes do PayPal estar configurado).
async function setUserPlan(userId, plan, opts = {}) {
  const source = opts.source !== undefined ? opts.source : null;
  const expiresAt = opts.expiresAt !== undefined ? opts.expiresAt : null;
  await db.run('UPDATE users SET plan = ?, plan_source = ?, plan_expires_at = ? WHERE id = ?', [
    plan,
    plan === 'plus' ? source : null,
    plan === 'plus' ? expiresAt : null,
    userId,
  ]);
}

// Prêmio de permanência mais alto do site (Fundador Eterno, 365 dias
// seguidos) — além do selo cosmético, dá NEXTGAME PLUS de verdade por 1 ano.
// Nunca sobrescreve uma assinatura paga de verdade (plan_source='paypal')
// já ativa — o prêmio só "preenche" quando a pessoa ainda não é Plus pago.
async function grantPlusFromReward(userId, days) {
  const user = await db.get('SELECT plan, plan_source FROM users WHERE id = ?', [userId]);
  if (user && user.plan === 'plus' && user.plan_source === 'paypal') return; // já paga, não mexe
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
  await setUserPlan(userId, 'plus', { source: 'reward', expiresAt });
}

// Verifica se o Plus dado de prêmio já venceu e, se sim, rebaixa pra free —
// nunca mexe em quem é Plus por assinatura paga (plan_source='paypal') ou
// concedido manualmente por admin (plan_source=null), só no que veio de
// prêmio com prazo (plan_source='reward') ou no PLUS pago já cancelado
// ('paypal_cancelado'), que vale até o fim do período pago.
async function checkPlanExpiry(user) {
  if (user.plan === 'plus' && ['reward', 'coupon', 'paypal_cancelado'].includes(user.plan_source) && user.plan_expires_at) {
    if (new Date(user.plan_expires_at) < new Date()) {
      await setUserPlan(user.id, 'free');
      user.plan = 'free';
      user.plan_source = null;
      user.plan_expires_at = null;
    }
  }
  return user;
}

// Personalização (Plus V2) — todas as rotas de /api/plus2/*, definidas em
// plus-v2/routes-plus2.js (temas, fundos, efeitos, chat, figurinhas, perfil
// e o CRUD de admin de tudo isso).
app.use('/api/plus2', buildPlusV2Router({ db, requireAuth, requireAdmin, asyncHandler, isPlusAccount }));

// Preço e período direto do PayPal, pra mostrar ANTES do botão de pagar.
let planoPayPal = null;
async function getPlanoPayPal(token) {
  if (planoPayPal && Date.now() - planoPayPal.em < 60 * 60 * 1000) return planoPayPal;
  const r = await fetch(`${paypalApiBase()}/v1/billing/plans/${process.env.PAYPAL_PLAN_ID}`, {
    headers: { Authorization: `Bearer ${token || (await getPayPalAccessToken())}` },
  });
  if (!r.ok) throw new Error('Plano do PayPal indisponível: ' + r.status);
  const p = await r.json();
  const ciclos = p.billing_cycles || [];
  const preco = (c) => c && c.pricing_scheme && c.pricing_scheme.fixed_price;
  const ciclo = ciclos.find((c) => c.tenure_type === 'REGULAR');
  const teste = ciclos.find((c) => c.tenure_type === 'TRIAL');
  const taxa = p.payment_preferences && p.payment_preferences.setup_fee;
  planoPayPal = {
    em: Date.now(),
    valor: preco(ciclo) ? Number(preco(ciclo).value) : null,
    moeda: preco(ciclo) ? preco(ciclo).currency_code : null,
    unidade: ciclo && ciclo.frequency ? ciclo.frequency.interval_unit : 'MONTH',
    quantidade: (ciclo && ciclo.frequency && Number(ciclo.frequency.interval_count)) || 1,
    taxaInicial: taxa ? Number(taxa.value) || 0 : 0,
    teste: teste ? { valor: preco(teste) ? Number(preco(teste).value) : 0, unidade: teste.frequency.interval_unit, quantidade: Number(teste.frequency.interval_count || 1) * Number(teste.total_cycles || 1) } : null,
  };
  return planoPayPal;
}

async function getAssinaturaPayPal(id, token) {
  const r = await fetch(`${paypalApiBase()}/v1/billing/subscriptions/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!r.ok) throw new Error('Assinatura indisponível no PayPal: ' + r.status);
  return r.json();
}

// Até quando já está pago. Depois de cancelada o PayPal não informa mais a
// próxima cobrança, aí conta um período a partir do último pagamento.
async function pagoAte(sub, token) {
  const b = sub.billing_info || {};
  if (b.next_billing_time) return new Date(b.next_billing_time).toISOString();
  const inicio = (b.last_payment && b.last_payment.time) || sub.start_time || sub.create_time;
  const d = new Date(inicio || Date.now());
  const p = await getPlanoPayPal(token).catch(() => ({ unidade: 'MONTH', quantidade: 1 }));
  if (p.unidade === 'YEAR') d.setUTCFullYear(d.getUTCFullYear() + p.quantidade);
  else if (p.unidade === 'MONTH') d.setUTCMonth(d.getUTCMonth() + p.quantidade);
  else d.setUTCDate(d.getUTCDate() + p.quantidade * (p.unidade === 'WEEK' ? 7 : 1));
  return d.toISOString();
}

const PAYPAL_ENCERRADA = ['CANCELLED', 'EXPIRED'];
async function cancelarNoPayPal(id, motivo, token) {
  const r = await fetch(`${paypalApiBase()}/v1/billing/subscriptions/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason: motivo }),
  });
  if (r.ok) return;
  // Já estava cancelada lá? Então está certo.
  const atual = await getAssinaturaPayPal(id, token);
  if (!PAYPAL_ENCERRADA.includes(atual.status)) throw new Error('PayPal recusou o cancelamento: ' + r.status);
}

// 7 dias do CDC (art. 49). O dia da contratação não conta, por isso 8 x 24h.
const dentroDoArrependimento = (sub) => Date.now() - new Date(sub.create_time || sub.start_time || 0).getTime() < 8 * 24 * 60 * 60 * 1000;

async function abrirTicket({ user = null, category, subject, message }) {
  const t = {
    username: user ? user.username : null,
    name: user ? user.full_name || user.username : 'Sistema',
    email: (user && user.email) || 'sistema@nextgameblue.stream',
    category, subject, message,
  };
  await db.run(
    'INSERT INTO support_tickets (id, user_id, username, name, email, category, subject, message) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    [uuidv4(), user ? user.id : null, t.username, t.name, t.email, category, subject, message]
  );
  sendSupportTicketNotification(t).catch((err) => console.error('[support] erro ao avisar por e-mail:', err.message));
}

// O reembolso em si é feito pelo dono, no painel do PayPal (o site não mexe em dinheiro).
const pedirReembolso = (user, subId) => abrirTicket({
  user, category: 'cobranca', subject: 'REEMBOLSAR: arrependimento em 7 dias',
  message: `@${user.username} desistiu do NEXTGAME PLUS dentro dos 7 dias (CDC art. 49). A assinatura ${subId} já foi cancelada. Falta devolver o valor integral: PayPal > Atividade > abra o pagamento dessa assinatura > Emitir reembolso.`,
});

const assinaturasAtivas = (userId) =>
  db.all("SELECT * FROM subscriptions WHERE user_id = ? AND status = 'active' ORDER BY created_at DESC", [userId]);

// Usado ao excluir a conta: nenhuma cobrança pode continuar depois. Quem
// ainda está nos 7 dias também recebe o dinheiro de volta.
async function cancelarAssinaturas(user) {
  const ativas = await assinaturasAtivas(user.id);
  if (!ativas.length) return;
  if (!isPayPalConfigured()) throw new Error('PayPal não configurado');
  const token = await getPayPalAccessToken();
  for (const a of ativas) {
    const sub = await getAssinaturaPayPal(a.paypal_subscription_id, token);
    const arrependimento = dentroDoArrependimento(sub);
    if (!PAYPAL_ENCERRADA.includes(sub.status)) await cancelarNoPayPal(a.paypal_subscription_id, 'Conta excluída pelo usuário', token);
    await db.run("UPDATE subscriptions SET status = ?, updated_at = datetime('now') WHERE id = ?", [arrependimento ? 'withdrawn' : 'cancelled', a.id]);
    if (arrependimento) await pedirReembolso(user, a.paypal_subscription_id);
  }
}

app.get(
  '/api/paypal/my-subscription',
  requireAuth,
  asyncHandler(async (req, res) => {
    const [a] = await assinaturasAtivas(req.user.id);
    if (!a) {
      const cancelado = req.user.plan === 'plus' && req.user.plan_source === 'paypal_cancelado';
      // Cancelou mas ainda está nos 7 dias: continua podendo pedir o dinheiro de volta.
      let arrependimento = false;
      if (cancelado && isPayPalConfigured()) {
        const ult = await db.get("SELECT * FROM subscriptions WHERE user_id = ? AND status = 'cancelled' ORDER BY updated_at DESC LIMIT 1", [req.user.id]);
        try {
          if (ult) arrependimento = dentroDoArrependimento(await getAssinaturaPayPal(ult.paypal_subscription_id, await getPayPalAccessToken()));
        } catch (_) {}
      }
      return res.json({ ativa: false, acesso_ate: cancelado ? req.user.plan_expires_at : null, arrependimento });
    }
    let proxima = null;
    let arrependimento = Date.now() - new Date(a.created_at + 'Z').getTime() < 8 * 24 * 60 * 60 * 1000;
    try {
      const sub = await getAssinaturaPayPal(a.paypal_subscription_id, await getPayPalAccessToken());
      proxima = (sub.billing_info && sub.billing_info.next_billing_time) || null;
      arrependimento = dentroDoArrependimento(sub);
    } catch (err) {
      console.error('PayPal (minha assinatura):', err.message);
    }
    res.json({ ativa: true, proxima_cobranca: proxima, arrependimento });
  })
);

// Cancelar (mantém o PLUS até o fim do período pago) ou desistir em 7 dias
// (encerra na hora e pede o reembolso).
app.post(
  '/api/paypal/cancel-subscription',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!isPayPalConfigured()) return res.status(503).json({ error: 'PayPal não configurado no servidor.' });
    const desistir = (req.body || {}).arrependimento === true;
    let lista = await assinaturasAtivas(req.user.id);
    if (!lista.length && desistir) {
      lista = await db.all("SELECT * FROM subscriptions WHERE user_id = ? AND status = 'cancelled' ORDER BY updated_at DESC LIMIT 1", [req.user.id]);
    }
    if (!lista.length) return res.status(404).json({ error: 'Você não tem assinatura ativa.' });
    try {
      const token = await getPayPalAccessToken();
      let ate = null;
      const subs = [];
      for (const a of lista) subs.push([a, await getAssinaturaPayPal(a.paypal_subscription_id, token)]);
      if (desistir && !subs.some(([, sub]) => dentroDoArrependimento(sub))) {
        return res.status(400).json({ error: 'O prazo de 7 dias já passou. Você ainda pode cancelar a renovação.' });
      }
      for (const [a, sub] of subs) {
        const fim = await pagoAte(sub, token);
        if (!PAYPAL_ENCERRADA.includes(sub.status)) {
          await cancelarNoPayPal(a.paypal_subscription_id, desistir ? 'Arrependimento em 7 dias' : 'Cancelado pelo usuário no site', token);
        }
        const devolver = desistir && dentroDoArrependimento(sub);
        // O "status != withdrawn" evita pedir o mesmo reembolso duas vezes (clique duplo).
        const mudou = await db.run("UPDATE subscriptions SET status = ?, updated_at = datetime('now') WHERE id = ? AND status != 'withdrawn'", [devolver ? 'withdrawn' : 'cancelled', a.id]);
        if (devolver && mudou.changes) await pedirReembolso(req.user, a.paypal_subscription_id);
        if (!devolver && (!ate || fim > ate)) ate = fim;
      }
      if (['paypal', 'paypal_cancelado'].includes(req.user.plan_source)) {
        if (ate && new Date(ate) > new Date()) await setUserPlan(req.user.id, 'plus', { source: 'paypal_cancelado', expiresAt: ate });
        else await setUserPlan(req.user.id, 'free');
      }
      logAudit(req.user, desistir ? 'plus_withdrawal' : 'plus_cancel', 'user', req.user.id);
      res.json({ ok: true, acesso_ate: ate });
    } catch (err) {
      console.error('Erro ao cancelar assinatura:', err.message);
      res.status(502).json({ error: 'Não conseguimos cancelar agora. Tente de novo em alguns minutos ou fale com o suporte.' });
    }
  })
);

app.get(
  '/api/paypal/config',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({
      configured: isPayPalConfigured(),
      clientId: isPayPalConfigured() ? process.env.PAYPAL_CLIENT_ID : null,
      planId: isPayPalConfigured() ? process.env.PAYPAL_PLAN_ID : null,
      plano: isPayPalConfigured()
        ? await getPlanoPayPal().catch((err) => { console.error(err.message); return null; })
        : null,
    });
  })
);

// Chamado pelo frontend depois que a pessoa aprova a assinatura no popup do
// PayPal (evento onApprove do botão). Em vez de confiar cegamente no que o
// navegador manda, confirma direto com a API do PayPal que aquela
// assinatura existe, pertence a essa conta (checagem por e-mail, já que o
// PayPal não sabe nada do nosso userId) e está ativa — só então libera o Plus.
app.post(
  '/api/paypal/confirm-subscription',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!isPayPalConfigured()) return res.status(503).json({ error: 'PayPal não configurado no servidor.' });
    const { subscriptionId } = req.body || {};
    if (!subscriptionId || typeof subscriptionId !== 'string') {
      return res.status(400).json({ error: 'subscriptionId é obrigatório' });
    }
    try {
      const token = await getPayPalAccessToken();
      const subRes = await fetch(`${paypalApiBase()}/v1/billing/subscriptions/${encodeURIComponent(subscriptionId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!subRes.ok) return res.status(400).json({ error: 'Assinatura não encontrada no PayPal.' });
      const sub = await subRes.json();
      if (sub.status !== 'ACTIVE' && sub.status !== 'APPROVED') {
        return res.status(400).json({ error: `Assinatura ainda não está ativa (status: ${sub.status}).` });
      }
      // Tem que ser do nosso plano, e uma assinatura libera uma conta só.
      if (sub.plan_id !== process.env.PAYPAL_PLAN_ID) return res.status(400).json({ error: 'Essa assinatura não é do NEXTGAME PLUS.' });
      const existing = await db.get('SELECT id, user_id FROM subscriptions WHERE paypal_subscription_id = ?', [subscriptionId]);
      if (existing && existing.user_id !== req.user.id) return res.status(409).json({ error: 'Essa assinatura já está em outra conta.' });
      if (existing) {
        await db.run(
          "UPDATE subscriptions SET status = 'active', updated_at = datetime('now') WHERE paypal_subscription_id = ?",
          [subscriptionId]
        );
      } else {
        await db.run(
          "INSERT INTO subscriptions (id, user_id, paypal_subscription_id, status) VALUES (?, ?, ?, 'active')",
          [uuidv4(), req.user.id, subscriptionId]
        );
      }
      await setUserPlan(req.user.id, 'plus', { source: 'paypal' });
      res.json({ ok: true, plan: 'plus' });
    } catch (err) {
      console.error('Erro ao confirmar assinatura PayPal:', err.message);
      res.status(500).json({ error: 'Erro ao confirmar assinatura.' });
    }
  })
);

// Webhook do PayPal — a fonte de verdade contínua (cobrança falhou,
// assinatura foi cancelada no próprio PayPal, etc). Verifica a assinatura
// do evento antes de confiar nele, senão qualquer um poderia forjar um POST
// pra esse endpoint e se dar Plus de graça.
app.post(
  '/api/paypal/webhook',
  asyncHandler(async (req, res) => {
    if (!isPayPalConfigured() || !process.env.PAYPAL_WEBHOOK_ID) {
      return res.status(503).json({ error: 'Webhook do PayPal não configurado.' });
    }
    try {
      const token = await getPayPalAccessToken();
      const verifyRes = await fetch(`${paypalApiBase()}/v1/notifications/verify-webhook-signature`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          auth_algo: req.headers['paypal-auth-algo'],
          cert_url: req.headers['paypal-cert-url'],
          transmission_id: req.headers['paypal-transmission-id'],
          transmission_sig: req.headers['paypal-transmission-sig'],
          transmission_time: req.headers['paypal-transmission-time'],
          webhook_id: process.env.PAYPAL_WEBHOOK_ID,
          webhook_event: req.body,
        }),
      });
      const verifyData = await verifyRes.json();
      if (verifyData.verification_status !== 'SUCCESS') {
        console.error('Webhook PayPal com assinatura inválida — ignorado.');
        return res.status(400).json({ error: 'Assinatura do webhook inválida.' });
      }

      const event = req.body;
      const resource = event.resource || {};
      const subscriptionId = resource.id;
      if (!subscriptionId) return res.json({ ok: true });

      const subRow = await db.get('SELECT user_id FROM subscriptions WHERE paypal_subscription_id = ?', [subscriptionId]);

      if (event.event_type === 'BILLING.SUBSCRIPTION.ACTIVATED') {
        if (subRow) {
          await db.run(
            "UPDATE subscriptions SET status = 'active', updated_at = datetime('now') WHERE paypal_subscription_id = ?",
            [subscriptionId]
          );
          await setUserPlan(subRow.user_id, 'plus', { source: 'paypal' });
        }
      } else if (
        event.event_type === 'BILLING.SUBSCRIPTION.CANCELLED' ||
        event.event_type === 'BILLING.SUBSCRIPTION.EXPIRED' ||
        event.event_type === 'BILLING.SUBSCRIPTION.SUSPENDED'
      ) {
        if (subRow) {
          await db.run(
            "UPDATE subscriptions SET status = 'cancelled', updated_at = datetime('now') WHERE paypal_subscription_id = ? AND status IN ('active', 'pending')",
            [subscriptionId]
          );
          // Só derruba o plano se o Plus dessa conta veio de assinatura e não
          // tem outra ativa — Plus de prêmio/cupom não é afetado.
          const currentUser = await db.get('SELECT plan_source FROM users WHERE id = ?', [subRow.user_id]);
          if (currentUser && currentUser.plan_source === 'paypal' && !(await assinaturasAtivas(subRow.user_id)).length) {
            // Cancelou direto no PayPal: o período já pago continua valendo.
            const ate = event.event_type === 'BILLING.SUBSCRIPTION.CANCELLED' ? await pagoAte(resource, token) : null;
            if (ate && new Date(ate) > new Date()) await setUserPlan(subRow.user_id, 'plus', { source: 'paypal_cancelado', expiresAt: ate });
            else await setUserPlan(subRow.user_id, 'free');
          }
        }
      }
      res.json({ ok: true });
    } catch (err) {
      console.error('Erro ao processar webhook do PayPal:', err.message);
      res.status(500).json({ error: 'Erro ao processar webhook.' });
    }
  })
);

// Concessão manual de Plus por um admin — cortesia, suporte, ou pra testar
// os recursos Plus antes do PayPal estar configurado de verdade.
app.post(
  '/api/admin/users/:id/plan',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { plan } = req.body || {};
    if (!['free', 'plus'].includes(plan)) return res.status(400).json({ error: 'Plano inválido (use "free" ou "plus")' });
    await setUserPlan(req.params.id, plan);
    res.json({ ok: true, plan });
  })
);

// ---------- CUPONS DE RESGATE (ex: recarga full no Magic Tank -> NEXTGAME PLUS) ----------
// Nenhum pagamento passa pelo NEXT GAME aqui — o código é gerado no admin e
// entregue por fora (o parceiro decide como), a pessoa só digita ele.
function generateRedeemCode() {
  // Formato tipo "NEXT-7F3K-9QZP" — fácil de digitar/ditar, difícil de
  // adivinhar (36^8 combinações). Evita caracteres ambíguos (0/O, 1/I/L).
  const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const rand = (n) =>
    Array.from({ length: n }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
  return `NEXT-${rand(4)}-${rand(4)}`;
}

app.post(
  '/api/redeem-code',
  requireAuth,
  authLimiter,
  asyncHandler(async (req, res) => {
    const { code } = req.body || {};
    if (!code || typeof code !== 'string') return res.status(400).json({ error: 'Digite um código' });
    const clean = code.trim().toUpperCase();
    const found = await db.get('SELECT * FROM redeem_codes WHERE code = ?', [clean]);
    if (!found) return res.status(404).json({ error: 'Código inválido' });
    if (found.used_by) return res.status(409).json({ error: 'Esse código já foi resgatado' });
    const expiresAt =
      found.days > 0 ? new Date(Date.now() + found.days * 24 * 60 * 60 * 1000).toISOString() : null;
    const grantsMT = found.grants === 'magic_tank' || found.grants === 'magic_tank_only';
    const giveTheme = grantsMT;
    const givePlus = found.grants !== 'magic_tank_only';
    if (givePlus) await setUserPlan(req.user.id, found.plan, { source: 'coupon', expiresAt });
    if (giveTheme) {
      // Acesso ao tema exclusivo: soma ao tempo que a pessoa já tem (ou vira "forever").
      const cur = req.user.partner_magic_tank;
      let next;
      if (cur === 'forever' || !expiresAt) next = 'forever';
      else {
        const base = cur && new Date(cur).getTime() > Date.now() ? new Date(cur).getTime() : Date.now();
        next = new Date(base + found.days * 24 * 60 * 60 * 1000).toISOString();
      }
      await db.run('UPDATE users SET partner_magic_tank = ? WHERE id = ?', [next, req.user.id]);
    }
    await db.run("UPDATE redeem_codes SET used_by = ?, used_at = datetime('now') WHERE id = ?", [
      req.user.id,
      found.id,
    ]);
    const dur = found.days > 0 ? ` por ${found.days} dias` : '';
    res.json({
      ok: true,
      plan: givePlus ? found.plan : req.user.plan,
      plusGranted: givePlus,
      grants: found.grants || null,
      days: found.days,
      message: giveTheme
        ? givePlus
          ? `Tema exclusivo MAGIC TANK + NEXTGAME PLUS liberados${dur}!`
          : `Tema exclusivo MAGIC TANK liberado${dur}!`
        : found.days > 0
          ? `NEXTGAME PLUS liberado por ${found.days} dias!`
          : 'NEXTGAME PLUS liberado!',
    });
  })
);

// Painel rápido do BLUEX SHIELD: IPs banidos agora, bans recentes e se está sob ataque.
app.get('/api/admin/shield', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const sh = global[Symbol.for('bluex.shield.patched')];
  if (!sh) return res.json({ active: false });
  const permanent = await db.all('SELECT ip, reason, banned_by, created_at FROM ip_bans ORDER BY created_at DESC LIMIT 500');
  res.json({ active: true, you: req.ip, permanent, ...sh.stats() });
}));

// Alertas dos sites vinculados (ex.: jogo do amigo) vindos do Protection BLUEX — o servidor
// consulta com a chave de dono, assim a chave nunca vai pro navegador.
// Variáveis no Render do NEXT GAME: PROTECTION_BLUEX_URL e BLUEX_OWNER_KEY.
app.get('/api/admin/shield-remote', requireAuth, requireAdmin, async (req, res) => {
  const base = process.env.PROTECTION_BLUEX_URL;
  const key = process.env.BLUEX_OWNER_KEY;
  if (!base || !key) return res.json({ configured: false, underAttack: [], alerts: [] });
  try {
    const r = await fetch(base.replace(/\/+$/, '') + '/monitor/alerts', { headers: { 'x-owner-key': key }, signal: AbortSignal.timeout(6000) });
    if (!r.ok) return res.json({ configured: true, error: 'HTTP ' + r.status, underAttack: [], alerts: [] });
    const d = await r.json();
    res.json({ configured: true, base, underAttack: d.underAttack || [], alerts: (d.alerts || []).slice(0, 10) });
  } catch (e) {
    res.json({ configured: true, error: String((e && e.message) || e), underAttack: [], alerts: [] });
  }
});

// Botão de emergência do Monitor: liga/desliga o MODO ATAQUE (IPs novos ficam em espera, limites mais apertados
// e login/cadastro exigem prova anti-robô). minutes = 1..1440; on=false desliga.
app.post('/api/admin/shield/attack-mode', requireAuth, requireAdmin, (req, res) => {
  const sh = global[Symbol.for('bluex.shield.patched')];
  if (!sh) return res.status(400).json({ error: 'Shield desligado' });
  const on = !!(req.body && req.body.on);
  const minutes = Math.min(Math.max(parseInt(req.body && req.body.minutes, 10) || 60, 1), 1440);
  sh.setAttackMode(on ? minutes : 0);
  res.json({ ok: true, on, minutes: on ? minutes : 0 });
});

// Derruba (bane) IP(s) pelo Monitor. Temporário (1 a 1440 min) ou PERMANENTE (fica salvo no banco
// e volta a valer sempre que o servidor reinicia). Não deixa banir o seu próprio IP.
const PERMA_MIN = 60 * 24 * 365 * 10; // 10 anos
function validIp(ip) { return typeof ip === 'string' && ip.length > 0 && ip.length <= 45 && /^[0-9a-fA-F:.]+$/.test(ip); }
app.post('/api/admin/shield/ban', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const sh = global[Symbol.for('bluex.shield.patched')];
  if (!sh) return res.status(400).json({ error: 'Shield desligado' });
  const body = req.body || {};
  const list = (Array.isArray(body.ips) ? body.ips : [body.ip]).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 100);
  const permanent = body.permanent === true;
  const minutes = Math.min(Math.max(parseInt(body.minutes, 10) || 10, 1), 1440);
  const reason = String(body.reason || '').slice(0, 200);
  if (!list.length || !list.every(validIp)) return res.status(400).json({ error: 'IP inválido' });
  const mine = String(req.ip || '').replace(/^::ffff:/, '');
  const done = [];
  for (const ip of list) {
    if (ip === req.ip || ip === mine) continue; // nunca derruba você mesmo
    sh.ban(ip, permanent ? PERMA_MIN : minutes);
    if (permanent) {
      await db.run('INSERT OR REPLACE INTO ip_bans (ip, reason, banned_by) VALUES (?, ?, ?)', [ip, reason || 'banido pelo Monitor', req.user.username || req.user.id]);
    }
    done.push(ip);
  }
  if (!done.length) return res.status(400).json({ error: 'Esse é o seu IP — não vou derrubar você mesmo.' });
  res.json({ ok: true, banned: done, permanent, minutes: permanent ? null : minutes });
}));

app.post('/api/admin/shield/unban', requireAuth, requireAdmin, asyncHandler(async (req, res) => {
  const sh = global[Symbol.for('bluex.shield.patched')];
  const ip = (req.body && req.body.ip) || '';
  if (!sh || !ip) return res.status(400).json({ error: 'IP obrigatório' });
  sh.unban(ip);
  await db.run('DELETE FROM ip_bans WHERE ip = ?', [String(ip)]);
  res.json({ ok: true });
}));

app.get(
  '/api/admin/redeem-codes',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json(
      await db.all(
        `SELECT rc.*, u.username as used_by_username FROM redeem_codes rc
         LEFT JOIN users u ON u.id = rc.used_by
         ORDER BY rc.created_at DESC LIMIT 300`
      )
    );
  })
);

app.post(
  '/api/admin/redeem-codes',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { days, note, quantity, grants } = req.body || {};
    const cleanGrants = ['magic_tank', 'magic_tank_only'].includes(grants) ? grants : null;
    const cleanDays = Math.max(0, Math.min(3650, parseInt(days, 10) || 30));
    const cleanNote = (note || '').toString().slice(0, 200) || null;
    const qty = Math.max(1, Math.min(50, parseInt(quantity, 10) || 1));
    const codes = [];
    for (let i = 0; i < qty; i++) {
      let code;
      // Garante que não bate com um código já existente (chance mínima, mas
      // confere mesmo assim antes de gravar).
      do {
        code = generateRedeemCode();
      } while (await db.get('SELECT id FROM redeem_codes WHERE code = ?', [code]));
      const id = uuidv4();
      await db.run(
        'INSERT INTO redeem_codes (id, code, plan, days, note, created_by, grants) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, code, 'plus', cleanDays, cleanNote, req.user.username, cleanGrants]
      );
      codes.push(code);
    }
    logAudit(req.user, 'create_redeem_codes', 'redeem_code', null, { quantity: qty, days: cleanDays, note: cleanNote, grants: cleanGrants });
    res.json({ ok: true, codes });
  })
);

app.delete(
  '/api/admin/redeem-codes/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const found = await db.get('SELECT used_by FROM redeem_codes WHERE id = ?', [req.params.id]);
    if (found && found.used_by) return res.status(400).json({ error: 'Não dá pra apagar um código já resgatado' });
    await db.run('DELETE FROM redeem_codes WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

// ---------- NEXTGAME PLUS (arquivos grandes via Cloudflare R2) ----------
// Igual PayPal/TURN: precisa da SUA conta gratuita de R2 (dashboard.cloudflare.com
// > R2) e das variáveis abaixo. Sem elas, o site continua funcionando — os
// anexos só ficam com um limite pequeno (guardados direto no banco, como já
// funcionava antes), em vez do limite grande do plano. Variáveis necessárias:
//   R2_ACCOUNT_ID          — no dashboard da Cloudflare, é o ID da conta
//   R2_ACCESS_KEY_ID       — R2 > Manage API tokens > Create API token
//   R2_SECRET_ACCESS_KEY   — gerado junto com o Access Key ID (só aparece uma vez)
//   R2_BUCKET_NAME         — o nome do bucket que você criar (ex: nextgame-files)
//   R2_PUBLIC_URL          — URL pública do bucket (R2.dev ou domínio customizado
//                            que você conectar), sem barra no final
// Ver DEPLOY.md pra passo a passo completo.

function isR2Configured() {
  return !!(
    process.env.R2_ACCOUNT_ID &&
    process.env.R2_ACCESS_KEY_ID &&
    process.env.R2_SECRET_ACCESS_KEY &&
    process.env.R2_BUCKET_NAME &&
    process.env.R2_PUBLIC_URL
  );
}

let _r2Client = null;
function getR2Client() {
  if (_r2Client) return _r2Client;
  _r2Client = new S3Client({
    region: 'auto',
    endpoint: `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    },
  });
  return _r2Client;
}

// Limites por plano — só valem de verdade com R2 configurado (armazenamento
// externo de verdade). Sem R2, cai num limite bem menor porque o arquivo
// teria que passar pelo banco de dados (Turso), que não aguenta esse volume.
const FILE_SIZE_LIMITS_R2 = {
  free: 500 * 1024 * 1024, // 500MB
  plus: 5 * 1024 * 1024 * 1024, // 5GB
};
const FILE_SIZE_LIMITS_NO_R2 = {
  free: 5 * 1024 * 1024, // 5MB
  plus: 25 * 1024 * 1024, // 25MB
};
// Admin (dono/moderador da plataforma) sempre conta como Plus em qualquer
// checagem de limite/feature — sem precisar assinar nada. "user" pode ser o
// objeto completo (com is_admin) ou só a string do plano, pra não quebrar
// nenhum outro lugar que ainda chame isso com só o plano.
function fileSizeLimitFor(user) {
  const table = isR2Configured() ? FILE_SIZE_LIMITS_R2 : FILE_SIZE_LIMITS_NO_R2;
  const isPlus = typeof user === 'object' && user ? user.plan === 'plus' || !!user.is_admin : user === 'plus';
  return table[isPlus ? 'plus' : 'free'];
}

// Extensões perigosas nunca são aceitas, mesmo com plano Plus — "outros
// formatos seguros" do plano de atualização exclui explicitamente qualquer
// coisa executável.
const BLOCKED_ATTACHMENT_EXTENSIONS = [
  '.exe', '.msi', '.bat', '.cmd', '.sh', '.bash', '.ps1', '.apk', '.app',
  '.dmg', '.jar', '.js', '.vbs', '.scr', '.com', '.pif', '.deb', '.rpm',
];

app.get(
  '/api/uploads/limits',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({
      configured: isR2Configured(),
      limitBytes: fileSizeLimitFor(req.user),
      plan: req.user.is_admin ? 'plus' : req.user.plan || 'free',
      freeLimitBytes: fileSizeLimitFor('free'),
      plusLimitBytes: isR2Configured() ? FILE_SIZE_LIMITS_R2.plus : FILE_SIZE_LIMITS_NO_R2.plus,
    });
  })
);

// Gera uma URL assinada de upload direto pro R2 — o arquivo vai do navegador
// da pessoa direto pro storage, sem passar pelo nosso servidor (evita
// estourar memória/tempo de requisição em arquivo grande). Só depois que o
// upload termina que a mensagem de chat é enviada, referenciando essa URL.
app.post(
  '/api/uploads/presign',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!isR2Configured()) return res.json({ configured: false });
    const { filename, contentType, size } = req.body || {};
    if (!filename || typeof filename !== 'string' || !Number.isFinite(size) || size <= 0) {
      return res.status(400).json({ error: 'Dados de arquivo inválidos.' });
    }
    const ext = (filename.match(/\.[a-zA-Z0-9]+$/) || [''])[0].toLowerCase();
    if (BLOCKED_ATTACHMENT_EXTENSIONS.includes(ext)) {
      return res.status(400).json({ error: 'Esse tipo de arquivo não é permitido.' });
    }
    const limit = fileSizeLimitFor(req.user);
    if (size > limit) {
      const limitMb = Math.round(limit / (1024 * 1024));
      return res.status(413).json({
        error: `Arquivo maior que o limite do seu plano (${limitMb >= 1024 ? (limitMb / 1024).toFixed(1) + 'GB' : limitMb + 'MB'}).`,
        limitBytes: limit,
      });
    }
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-120);
    const key = `attachments/${req.user.id}/${uuidv4()}-${safeName}`;
    try {
      const command = new PutObjectCommand({
        Bucket: process.env.R2_BUCKET_NAME,
        Key: key,
        ContentType: contentType || 'application/octet-stream',
      });
      const uploadUrl = await getSignedUrl(getR2Client(), command, { expiresIn: 600 });
      const publicUrl = `${process.env.R2_PUBLIC_URL}/${key}`;
      res.json({ configured: true, uploadUrl, publicUrl, key });
    } catch (err) {
      console.error('Erro ao gerar URL de upload R2:', err.message);
      res.status(500).json({ error: 'Erro ao preparar upload.' });
    }
  })
);

// Editar perfil: trocar senha (exige senha atual), e-mail, status "jogando" e/ou avatar.
app.patch(
  '/api/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const {
      email,
      password,
      currentPassword,
      status_message,
      avatar,
      avatar_frame,
      region,
      language,
      bio,
      full_name,
      country,
      platforms,
      favorite_games,
      preferred_rank,
      play_style,
      presence_status,
    } = req.body || {};

    if (typeof presence_status === 'string') {
      if (!['online', 'ausente', 'ocupado', 'invisivel'].includes(presence_status)) {
        return res.status(400).json({ error: 'Status inválido' });
      }
      await db.run('UPDATE users SET presence_status = ? WHERE id = ?', [presence_status, req.user.id]);
      setUserPresenceStatus(req.user.id, presence_status);
    }

    if (typeof full_name === 'string') {
      await db.run('UPDATE users SET full_name = ? WHERE id = ?', [full_name.trim().slice(0, 80) || null, req.user.id]);
    }
    if (typeof country === 'string') {
      await db.run('UPDATE users SET country = ? WHERE id = ?', [country.trim().slice(0, 60) || null, req.user.id]);
    }
    if (Array.isArray(platforms)) {
      await db.run('UPDATE users SET platforms = ? WHERE id = ?', [
        platforms.length ? JSON.stringify(platforms.slice(0, 6).map((p) => String(p).slice(0, 20))) : null,
        req.user.id,
      ]);
    }
    if (Array.isArray(favorite_games)) {
      await db.run('UPDATE users SET favorite_games = ? WHERE id = ?', [
        favorite_games.length ? JSON.stringify(favorite_games.slice(0, 10).map((g) => String(g).slice(0, 40))) : null,
        req.user.id,
      ]);
    }
    if (typeof preferred_rank === 'string') {
      await db.run('UPDATE users SET preferred_rank = ? WHERE id = ?', [
        preferred_rank.trim().slice(0, 40) || null,
        req.user.id,
      ]);
    }
    if (typeof play_style === 'string' && ['competitivo', 'casual', 'ambos', ''].includes(play_style)) {
      await db.run('UPDATE users SET play_style = ? WHERE id = ?', [play_style || null, req.user.id]);
    }

    if (password) {
      if (!currentPassword || !bcrypt.compareSync(currentPassword, req.user.password_hash)) {
        return res.status(401).json({ error: 'Senha atual incorreta' });
      }
      if (typeof password !== 'string' || password.length < 6 || password.length > 200) {
        return res.status(400).json({ error: 'Nova senha precisa ter 6-200 caracteres' });
      }
      const newHash = bcrypt.hashSync(password, 10);
      await db.run('UPDATE users SET password_hash = ? WHERE id = ?', [newHash, req.user.id]);
    }

    if (email && email !== req.user.email) {
      if (!currentPassword || !bcrypt.compareSync(currentPassword, req.user.password_hash)) {
        return res.status(401).json({ error: 'Senha atual incorreta' });
      }
      if (!EMAIL_REGEX.test(email) || email.length > 200) {
        return res.status(400).json({ error: 'E-mail inválido' });
      }
      const existingEmail = await db.get('SELECT id FROM users WHERE email = ? AND id != ?', [email, req.user.id]);
      if (existingEmail) return res.status(409).json({ error: 'Já existe uma conta com esse e-mail' });

      await db.run('UPDATE users SET email = ?, email_verified = 1 WHERE id = ?', [email, req.user.id]);
    }

    if (typeof status_message === 'string') {
      if (status_message.length > 60) {
        return res.status(400).json({ error: 'Status "jogando" precisa ter no máximo 60 caracteres' });
      }
      await db.run('UPDATE users SET status_message = ? WHERE id = ?', [status_message.trim() || null, req.user.id]);
    }

    if (typeof region === 'string') {
      await db.run('UPDATE users SET region = ? WHERE id = ?', [region.trim().slice(0, 40) || null, req.user.id]);
    }
    if (typeof language === 'string') {
      await db.run('UPDATE users SET language = ? WHERE id = ?', [language.trim().slice(0, 40) || null, req.user.id]);
    }
    if (typeof bio === 'string') {
      if (bio.length > 300) return res.status(400).json({ error: 'Bio precisa ter no máximo 300 caracteres' });
      await db.run('UPDATE users SET bio = ? WHERE id = ?', [bio.trim() || null, req.user.id]);
    }

    if (typeof avatar === 'string') {
      // Aceita tanto uma imagem em base64 (data URL) quanto vazio (remover avatar).
      // Limite de tamanho pra não inchar o banco com imagens gigantes.
      if (avatar.length > 350000) {
        return res.status(400).json({ error: 'Imagem muito grande — escolha uma menor' });
      }
      if (avatar && !avatar.startsWith('data:image/') && !avatar.startsWith('emoji:')) {
        return res.status(400).json({ error: 'Formato de avatar inválido' });
      }
      await db.run('UPDATE users SET avatar = ? WHERE id = ?', [avatar || null, req.user.id]);
    }

    if (typeof avatar_frame === 'string') {
      if (avatar_frame) {
        // Só deixa equipar uma moldura que o usuário já desbloqueou de verdade.
        const reward = REWARDS_CATALOG.find((r) => r.frame === avatar_frame);
        const owned = reward && (await db.get('SELECT id FROM user_rewards WHERE user_id = ? AND reward_key = ?', [
          req.user.id,
          reward.key,
        ]));
        if (!owned) return res.status(403).json({ error: 'Você ainda não desbloqueou essa moldura' });
      }
      await db.run('UPDATE users SET avatar_frame = ? WHERE id = ?', [avatar_frame || null, req.user.id]);
    }

    const updated = await db.get('SELECT * FROM users WHERE id = ?', [req.user.id]);
    res.json({
      ok: true,
      status_message: updated.status_message,
      avatar: updated.avatar,
      avatar_frame: updated.avatar_frame,
      region: updated.region,
      language: updated.language,
      bio: updated.bio,
      full_name: updated.full_name,
      country: updated.country,
      platforms: updated.platforms ? JSON.parse(updated.platforms) : [],
      favorite_games: updated.favorite_games ? JSON.parse(updated.favorite_games) : [],
      preferred_rank: updated.preferred_rank,
      play_style: updated.play_style,
      presence_status: updated.presence_status,
    });
  })
);

// ---------- 2FA (autenticação em duas etapas via app autenticador, TOTP) ----------

app.post(
  '/api/2fa/setup',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.user.totp_enabled) return res.status(400).json({ error: '2FA já está ativado nessa conta' });
    const secret = authenticator.generateSecret();
    // Guarda o segredo já, mas totp_enabled só vira 1 depois de confirmar com
    // um código válido em /api/2fa/verify — assim não trava a conta se a
    // pessoa fechar a tela no meio do processo.
    await db.run('UPDATE users SET totp_secret = ? WHERE id = ?', [secret, req.user.id]);
    const otpauth = authenticator.keyuri(req.user.username, 'NEXT GAME', secret);
    const qrDataUrl = await QRCode.toDataURL(otpauth);
    res.json({ secret, qr: qrDataUrl });
  })
);

app.post(
  '/api/2fa/verify',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { code } = req.body || {};
    if (!req.user.totp_secret) return res.status(400).json({ error: 'Comece pelo /2fa/setup primeiro' });
    const valid = code && authenticator.check(String(code).trim(), req.user.totp_secret);
    if (!valid) return res.status(400).json({ error: 'Código incorreto — confira o app autenticador' });
    await db.run('UPDATE users SET totp_enabled = 1 WHERE id = ?', [req.user.id]);
    res.json({ ok: true });
  })
);

app.post(
  '/api/2fa/disable',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { currentPassword } = req.body || {};
    if (!currentPassword || !bcrypt.compareSync(currentPassword, req.user.password_hash)) {
      return res.status(401).json({ error: 'Senha atual incorreta' });
    }
    await db.run('UPDATE users SET totp_enabled = 0, totp_secret = NULL WHERE id = ?', [req.user.id]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/2fa/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json({ enabled: !!req.user.totp_enabled });
  })
);

// ---------- E-MAIL ALTERNATIVO (recuperação) ----------
// A pessoa cadastra um segundo e-mail (precisa confirmar que é dela, igual
// o e-mail principal) pra usar caso um dia perca acesso ao e-mail principal
// — ver fluxo público /api/account-recovery/* logo abaixo.

app.post(
  '/api/me/backup-email/request',
  requireAuth,
  authLimiter,
  asyncHandler(async (req, res) => {
    const { email } = req.body || {};
    if (!email || !EMAIL_REGEX.test(email) || email.length > 200) {
      return res.status(400).json({ error: 'E-mail inválido' });
    }
    if (email === req.user.email) {
      return res.status(400).json({ error: 'O e-mail alternativo precisa ser diferente do e-mail principal' });
    }
    const code = generateEmailVerificationCode();
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    // Guarda o e-mail já (ainda não verificado) junto com o código — só marca
    // backup_email_verified=1 depois de confirmar em /verify. Trocar de e-mail
    // alternativo antes de confirmar o anterior simplesmente substitui.
    await db.run(
      'UPDATE users SET backup_email = ?, backup_email_verified = 0, backup_email_code = ?, backup_email_code_expires = ? WHERE id = ?',
      [email, code, expires, req.user.id]
    );
    sendBackupEmailCode(email, code, req.user.username).catch((err) =>
      console.error('[backup-email] erro ao enviar código:', err.message)
    );
    res.json({ ok: true });
  })
);

app.post(
  '/api/me/backup-email/verify',
  requireAuth,
  authLimiter,
  asyncHandler(async (req, res) => {
    const { code } = req.body || {};
    if (!req.user.backup_email || !req.user.backup_email_code) {
      return res.status(400).json({ error: 'Peça o código primeiro em "Definir e-mail alternativo"' });
    }
    if (!req.user.backup_email_code_expires || new Date(req.user.backup_email_code_expires) < new Date()) {
      return res.status(400).json({ error: 'Código expirado — peça um novo' });
    }
    if (!code || String(code).trim() !== req.user.backup_email_code) {
      return res.status(400).json({ error: 'Código incorreto' });
    }
    await db.run(
      'UPDATE users SET backup_email_verified = 1, backup_email_code = NULL, backup_email_code_expires = NULL WHERE id = ?',
      [req.user.id]
    );
    res.json({ ok: true });
  })
);

app.delete(
  '/api/me/backup-email',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run(
      'UPDATE users SET backup_email = NULL, backup_email_verified = 0, backup_email_code = NULL, backup_email_code_expires = NULL WHERE id = ?',
      [req.user.id]
    );
    res.json({ ok: true });
  })
);

// ---------- RECUPERAÇÃO DE CONTA VIA E-MAIL ALTERNATIVO ----------
// Pra quando a pessoa perde acesso ao e-mail principal (e por isso o "Esqueci
// minha senha" comum não adianta, porque ele manda o link pro e-mail
// principal). Só funciona se ela já tiver configurado e confirmado um e-mail
// alternativo antes — não dá pra "inventar" um agora, senão qualquer um
// sequestrava a conta de qualquer um só sabendo o @usuário.
app.post(
  '/api/account-recovery/request',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { username } = req.body || {};
    const generic = {
      ok: true,
      message: 'Se essa conta tiver um e-mail alternativo confirmado, mandamos um código pra ele agora.',
    };
    if (!username || typeof username !== 'string') return res.json(generic);
    const user = await db.get('SELECT * FROM users WHERE username = ?', [username.trim().toLowerCase()]);
    // Resposta sempre igual, exista ou não a conta / tenha ou não e-mail
    // alternativo — assim ninguém consegue usar essa rota pra descobrir
    // quais usuários existem ou quais já configuraram recuperação.
    if (!user || !user.backup_email || !user.backup_email_verified) return res.json(generic);

    const code = generateEmailVerificationCode();
    const expires = new Date(Date.now() + 15 * 60 * 1000).toISOString();
    await db.run('UPDATE users SET recovery_code = ?, recovery_code_expires = ? WHERE id = ?', [
      code,
      expires,
      user.id,
    ]);
    sendAccountRecoveryCode(user.backup_email, code, user.username).catch((err) =>
      console.error('[account-recovery] erro ao enviar código:', err.message)
    );
    res.json(generic);
  })
);

app.post(
  '/api/account-recovery/verify',
  authLimiter,
  asyncHandler(async (req, res) => {
    const { username, code, newEmail, newPassword } = req.body || {};
    if (!username || !code) return res.status(400).json({ error: 'Informe o usuário e o código' });
    const user = await db.get('SELECT * FROM users WHERE username = ?', [String(username).trim().toLowerCase()]);
    if (!user || !user.recovery_code || !user.recovery_code_expires) {
      return res.status(400).json({ error: 'Código inválido' });
    }
    if (new Date(user.recovery_code_expires) < new Date()) {
      return res.status(400).json({ error: 'Código expirado — peça um novo' });
    }
    if (String(code).trim() !== user.recovery_code) {
      return res.status(400).json({ error: 'Código incorreto' });
    }
    if (!newEmail || !EMAIL_REGEX.test(newEmail) || newEmail.length > 200) {
      return res.status(400).json({ error: 'Informe um novo e-mail principal válido' });
    }
    const existingEmail = await db.get('SELECT id FROM users WHERE email = ? AND id != ?', [newEmail, user.id]);
    if (existingEmail) return res.status(409).json({ error: 'Já existe uma conta com esse e-mail' });

    if (newPassword) {
      if (typeof newPassword !== 'string' || newPassword.length < 6 || newPassword.length > 200) {
        return res.status(400).json({ error: 'Nova senha precisa ter 6-200 caracteres' });
      }
      const newHash = bcrypt.hashSync(newPassword, 10);
      await db.run(
        `UPDATE users SET email = ?, email_verified = 1, password_hash = ?,
         recovery_code = NULL, recovery_code_expires = NULL WHERE id = ?`,
        [newEmail, newHash, user.id]
      );
    } else {
      await db.run(
        `UPDATE users SET email = ?, email_verified = 1,
         recovery_code = NULL, recovery_code_expires = NULL WHERE id = ?`,
        [newEmail, user.id]
      );
    }
    res.json({ ok: true, message: 'Pronto — seu e-mail principal foi atualizado. Já pode entrar normalmente.' });
  })
);

// ---------- SESSÕES ATIVAS / LOGOUT REMOTO ----------

app.get(
  '/api/sessions',
  requireAuth,
  asyncHandler(async (req, res) => {
    const sessions = await db.all(
      'SELECT id, user_agent, ip, created_at, last_seen_at FROM user_sessions WHERE user_id = ? AND revoked = 0 ORDER BY last_seen_at DESC',
      [req.user.id]
    );
    res.json(sessions.map((s) => ({ ...s, is_current: s.id === req.currentSessionId })));
  })
);

app.post(
  '/api/sessions/:id/revoke',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE user_sessions SET revoked = 1 WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  })
);

app.post(
  '/api/sessions/revoke-others',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE user_sessions SET revoked = 1 WHERE user_id = ? AND id != ?', [
      req.user.id,
      req.currentSessionId,
    ]);
    res.json({ ok: true });
  })
);

// ---------- BLOQUEIO DE USUÁRIOS ----------

app.get(
  '/api/blocked-users',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT u.id, u.username, u.avatar FROM blocked_users b
       JOIN users u ON u.id = b.blocked_user_id
       WHERE b.user_id = ? ORDER BY b.created_at DESC`,
      [req.user.id]
    );
    res.json(rows);
  })
);

app.post(
  '/api/blocked-users/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.params.userId === req.user.id) return res.status(400).json({ error: 'Você não pode bloquear a si mesmo' });
    await db.run('INSERT OR IGNORE INTO blocked_users (id, user_id, blocked_user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      req.user.id,
      req.params.userId,
    ]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/blocked-users/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM blocked_users WHERE user_id = ? AND blocked_user_id = ?', [
      req.user.id,
      req.params.userId,
    ]);
    res.json({ ok: true });
  })
);

// ---------- PREFERÊNCIAS DE NOTIFICAÇÃO ----------

const DEFAULT_NOTIFICATION_PREFS = {
  mensagem: true,
  convite_amizade: true,
  convite_servidor: true,
  torneio: true,
  conquista: true,
  transmissao: true,
};

app.get(
  '/api/notification-prefs',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await db.get('SELECT prefs FROM notification_prefs WHERE user_id = ?', [req.user.id]);
    let prefs = { ...DEFAULT_NOTIFICATION_PREFS };
    if (row) {
      try {
        prefs = { ...prefs, ...JSON.parse(row.prefs) };
      } catch (_) {}
    }
    res.json(prefs);
  })
);

app.put(
  '/api/notification-prefs',
  requireAuth,
  asyncHandler(async (req, res) => {
    const prefs = { ...DEFAULT_NOTIFICATION_PREFS };
    Object.keys(DEFAULT_NOTIFICATION_PREFS).forEach((key) => {
      if (typeof req.body[key] === 'boolean') prefs[key] = req.body[key];
    });
    await db.run(
      `INSERT INTO notification_prefs (user_id, prefs) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET prefs = excluded.prefs`,
      [req.user.id, JSON.stringify(prefs)]
    );
    res.json(prefs);
  })
);

// Perfil público — versão segura pra ver o perfil de QUALQUER pessoa (não só
// o seu), sem expor dados sensíveis (e-mail, senha etc). Usado na tela de
// perfil completo (banner, nível, troféus, conquistas).
app.get(
  '/api/users/:id/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    const user = await db.get(
      `SELECT id, username, discriminator, username_tag, avatar, avatar_frame, status_message, is_admin, is_verified, verified_gold, bio, country, language,
        region, reputation, points, login_streak, longest_streak, created_at, favorite_games, platforms,
        preferred_rank, play_style
       FROM users WHERE id = ? AND is_banned = 0`,
      [req.params.id]
    );
    if (!user) return res.status(404).json({ error: 'Usuário não encontrado' });
    const messageCount = await db.get('SELECT COUNT(*) as c FROM messages WHERE user_id = ? AND deleted = 0', [
      user.id,
    ]);
    const rewardCount = await db.get('SELECT COUNT(*) as c FROM user_rewards WHERE user_id = ?', [user.id]);
    const tournamentWins = await db.get(
      "SELECT COUNT(*) as c FROM feed_posts WHERE user_id = ? AND type = 'tournament_win'",
      [user.id]
    );
    res.json({
      ...user,
      favorite_games: user.favorite_games ? JSON.parse(user.favorite_games) : [],
      platforms: user.platforms ? JSON.parse(user.platforms) : [],
      message_count: Number(messageCount.c),
      badge_count: Number(rewardCount.c),
      tournament_wins: Number(tournamentWins.c),
      level: Math.max(1, Math.floor(Number(messageCount.c) / 10) + 1),
    });
  })
);

// ---------- JOGOS SALVOS (biblioteca pessoal) ----------
app.get(
  '/api/saved-games',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT id, game_name FROM saved_games WHERE user_id = ? ORDER BY created_at DESC', [req.user.id]));
  })
);

app.post(
  '/api/saved-games',
  requireAuth,
  asyncHandler(async (req, res) => {
    const gameName = String((req.body || {}).game_name || '').trim().slice(0, 60);
    if (!gameName) return res.status(400).json({ error: 'Nome do jogo é obrigatório.' });
    try {
      await db.run('INSERT INTO saved_games (id, user_id, game_name) VALUES (?, ?, ?)', [
        uuidv4(),
        req.user.id,
        gameName,
      ]);
    } catch (err) {
      // UNIQUE(user_id, game_name) — já tinha salvo esse jogo, não é erro de verdade.
    }
    res.json(await db.all('SELECT id, game_name FROM saved_games WHERE user_id = ? ORDER BY created_at DESC', [req.user.id]));
  })
);

app.delete(
  '/api/saved-games/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM saved_games WHERE id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  })
);

// ---------- PERFIL GAMER (por jogo) ----------

app.get(
  '/api/game-profiles/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all('SELECT * FROM game_profiles WHERE user_id = ? ORDER BY hours DESC', [
      req.params.userId,
    ]);
    res.json(rows);
  })
);

app.put(
  '/api/me/game-profiles/:game',
  requireAuth,
  asyncHandler(async (req, res) => {
    const game = String(req.params.game || '').trim().slice(0, 60);
    if (!game) return res.status(400).json({ error: 'Jogo inválido' });
    const { rank, role, hours, wins, losses, kills, deaths, assists } = req.body || {};
    const clampInt = (v) => Math.max(0, Math.min(999999, parseInt(v, 10) || 0));
    const existing = await db.get('SELECT id FROM game_profiles WHERE user_id = ? AND game = ?', [
      req.user.id,
      game,
    ]);
    if (existing) {
      await db.run(
        `UPDATE game_profiles SET rank = ?, role = ?, hours = ?, wins = ?, losses = ?, kills = ?, deaths = ?, assists = ?
         WHERE id = ?`,
        [
          rank || null,
          role || null,
          clampInt(hours),
          clampInt(wins),
          clampInt(losses),
          clampInt(kills),
          clampInt(deaths),
          clampInt(assists),
          existing.id,
        ]
      );
    } else {
      await db.run(
        `INSERT INTO game_profiles (id, user_id, game, rank, role, hours, wins, losses, kills, deaths, assists)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          uuidv4(),
          req.user.id,
          game,
          rank || null,
          role || null,
          clampInt(hours),
          clampInt(wins),
          clampInt(losses),
          clampInt(kills),
          clampInt(deaths),
          clampInt(assists),
        ]
      );
    }
    res.json(await db.get('SELECT * FROM game_profiles WHERE user_id = ? AND game = ?', [req.user.id, game]));
  })
);

app.delete(
  '/api/me/game-profiles/:game',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM game_profiles WHERE user_id = ? AND game = ?', [req.user.id, req.params.game]);
    res.json({ ok: true });
  })
);

// ---------- LFG (PROCURANDO JOGADORES) + MATCHMAKING INTELIGENTE ----------

// Compatibilidade simples entre a pessoa e um post de LFG: soma pontos por
// região, idioma, microfone e rank em comum, normalizada em 0-100%. Não é
// nenhum modelo sofisticado — só uma pontuação transparente e explicável.
function computeCompatibility(user, post) {
  let score = 0;
  let max = 0;

  max += 30;
  if (post.region) {
    if (user.region && user.region.toLowerCase() === post.region.toLowerCase()) score += 30;
  } else {
    score += 15;
  }

  max += 25;
  if (post.language) {
    if (user.language && user.language.toLowerCase() === post.language.toLowerCase()) score += 25;
  } else {
    score += 12;
  }

  max += 20;
  if (post.mic_required === 'opcional') score += 20;
  // se for obrigatório, não temos como confirmar client-side se a pessoa tem mic — dá metade do ponto.
  else score += 10;

  max += 25;
  if (post.rank_min || post.rank_max) score += 12; // não temos ranking cross-game pra comparar de verdade
  else score += 25;

  return Math.round((score / max) * 100);
}

app.get(
  '/api/lfg',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { game } = req.query;
    const conditions = ['active = 1'];
    const params = [];
    if (game) {
      conditions.push('game = ?');
      params.push(game);
    }
    const posts = await db.all(
      `SELECT * FROM lfg_posts WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT 100`,
      params
    );
    const userIds = [...new Set(posts.map((p) => p.user_id))];
    const authors = userIds.length
      ? await db.all(
          `SELECT id, username, avatar, avatar_frame, region, language FROM users WHERE id IN (${userIds
            .map(() => '?')
            .join(',')})`,
          userIds
        )
      : [];
    const authorMap = Object.fromEntries(authors.map((a) => [a.id, a]));

    const withCompat = await Promise.all(
      posts.map(async (p) => {
        const memberCount = await db.get('SELECT COUNT(*) as c FROM lfg_group_members WHERE post_id = ?', [p.id]);
        return {
          ...p,
          author: authorMap[p.user_id] || null,
          compatibility: computeCompatibility(req.user, p),
          member_count: Number(memberCount.c) + 1, // +1 = quem criou o post
        };
      })
    );
    withCompat.sort((a, b) => b.compatibility - a.compatibility);
    res.json(withCompat);
  })
);

app.post(
  '/api/lfg',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { game, players_needed, rank_min, rank_max, region, language, mic_required, role, available_time, note } =
      req.body || {};
    if (!game || typeof game !== 'string' || !game.trim()) {
      return res.status(400).json({ error: 'Escolha um jogo' });
    }
    const id = uuidv4();
    await db.run(
      `INSERT INTO lfg_posts (id, user_id, game, players_needed, rank_min, rank_max, region, language, mic_required, role, available_time, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        req.user.id,
        game.trim().slice(0, 60),
        Math.max(1, Math.min(20, parseInt(players_needed, 10) || 1)),
        rank_min || null,
        rank_max || null,
        region || null,
        language || null,
        ['obrigatorio', 'opcional'].includes(mic_required) ? mic_required : 'opcional',
        role || null,
        available_time || null,
        (note || '').slice(0, 300),
      ]
    );
    res.json(await db.get('SELECT * FROM lfg_posts WHERE id = ?', [id]));
  })
);

app.delete(
  '/api/lfg/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const post = await db.get('SELECT user_id FROM lfg_posts WHERE id = ?', [req.params.id]);
    if (!post) return res.status(404).json({ error: 'Post não encontrado' });
    if (post.user_id !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({ error: 'Só quem criou pode fechar esse post' });
    }
    await db.run('UPDATE lfg_posts SET active = 0 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

app.post(
  '/api/lfg/:id/join',
  requireAuth,
  asyncHandler(async (req, res) => {
    const post = await db.get('SELECT * FROM lfg_posts WHERE id = ? AND active = 1', [req.params.id]);
    if (!post) return res.status(404).json({ error: 'Post não encontrado ou já fechado' });
    if (post.user_id === req.user.id) return res.status(400).json({ error: 'Esse post é seu' });
    await db.run('INSERT OR IGNORE INTO lfg_group_members (id, post_id, user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      post.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/lfg/:id/members',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT u.id, u.username, u.avatar, u.avatar_frame FROM lfg_group_members m
       JOIN users u ON u.id = m.user_id WHERE m.post_id = ?`,
      [req.params.id]
    );
    res.json(rows);
  })
);

// ---------- TIMES ----------

app.post(
  '/api/teams',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name, description, game, logo } = req.body || {};
    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({ error: 'Nome do time precisa ter pelo menos 2 caracteres' });
    }
    const existing = await db.get('SELECT id FROM teams WHERE name = ?', [name.trim()]);
    if (existing) return res.status(409).json({ error: 'Já existe um time com esse nome' });
    const id = uuidv4();
    await db.run('INSERT INTO teams (id, name, description, game, logo, leader_id) VALUES (?, ?, ?, ?, ?, ?)', [
      id,
      name.trim().slice(0, 60),
      (description || '').slice(0, 500),
      (game || '').slice(0, 60),
      logo || null,
      req.user.id,
    ]);
    await db.run('INSERT INTO team_members (id, team_id, user_id, role) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      id,
      req.user.id,
      'lider',
    ]);
    createFeedPost(req.user, 'team_created', `criou o time "${name.trim()}"`, 'team', id);
    res.json(await db.get('SELECT * FROM teams WHERE id = ?', [id]));
  })
);

app.get(
  '/api/teams/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT t.*, tm.role as my_role FROM teams t
       JOIN team_members tm ON tm.team_id = t.id WHERE tm.user_id = ?`,
      [req.user.id]
    );
    res.json(rows);
  })
);

app.get(
  '/api/teams/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const team = await db.get('SELECT * FROM teams WHERE id = ?', [req.params.id]);
    if (!team) return res.status(404).json({ error: 'Time não encontrado' });
    const members = await db.all(
      `SELECT u.id, u.username, u.avatar, u.avatar_frame, tm.role FROM team_members tm
       JOIN users u ON u.id = tm.user_id WHERE tm.team_id = ? ORDER BY tm.role`,
      [team.id]
    );
    res.json({ ...team, members });
  })
);

app.post(
  '/api/teams/:id/invite',
  requireAuth,
  asyncHandler(async (req, res) => {
    const team = await db.get('SELECT * FROM teams WHERE id = ?', [req.params.id]);
    if (!team) return res.status(404).json({ error: 'Time não encontrado' });
    if (team.leader_id !== req.user.id) return res.status(403).json({ error: 'Só o líder pode convidar' });
    const { username, role } = req.body || {};
    const target = await db.get('SELECT id FROM users WHERE username = ?', [String(username || '').trim()]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
    await db.run('INSERT OR IGNORE INTO team_members (id, team_id, user_id, role) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      team.id,
      target.id,
      ['jogador', 'reserva', 'coach'].includes(role) ? role : 'jogador',
    ]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/teams/:id/members/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const team = await db.get('SELECT * FROM teams WHERE id = ?', [req.params.id]);
    if (!team) return res.status(404).json({ error: 'Time não encontrado' });
    if (team.leader_id !== req.user.id && req.params.userId !== req.user.id) {
      return res.status(403).json({ error: 'Sem permissão' });
    }
    if (req.params.userId === team.leader_id) return res.status(400).json({ error: 'O líder não pode sair — exclua o time' });
    await db.run('DELETE FROM team_members WHERE team_id = ? AND user_id = ?', [team.id, req.params.userId]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/teams/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const team = await db.get('SELECT * FROM teams WHERE id = ?', [req.params.id]);
    if (!team) return res.status(404).json({ error: 'Time não encontrado' });
    if (team.leader_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Sem permissão' });
    await db.run('DELETE FROM team_members WHERE team_id = ?', [team.id]);
    await db.run('DELETE FROM teams WHERE id = ?', [team.id]);
    res.json({ ok: true });
  })
);

// ---------- CLÃS ----------

app.post(
  '/api/clans',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name, description } = req.body || {};
    if (!name || typeof name !== 'string' || name.trim().length < 2) {
      return res.status(400).json({ error: 'Nome do clã precisa ter pelo menos 2 caracteres' });
    }
    const existing = await db.get('SELECT id FROM clans WHERE name = ?', [name.trim()]);
    if (existing) return res.status(409).json({ error: 'Já existe um clã com esse nome' });
    const id = uuidv4();
    await db.run('INSERT INTO clans (id, name, description, created_by) VALUES (?, ?, ?, ?)', [
      id,
      name.trim().slice(0, 60),
      (description || '').slice(0, 500),
      req.user.id,
    ]);
    await db.run('INSERT INTO clan_members (id, clan_id, user_id, role) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      id,
      req.user.id,
      'lider',
    ]);
    createFeedPost(req.user, 'clan_created', `fundou o clã "${name.trim()}"`, 'clan', id);
    res.json(await db.get('SELECT * FROM clans WHERE id = ?', [id]));
  })
);

app.get(
  '/api/clans',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT c.*, (SELECT COUNT(*) FROM clan_members WHERE clan_id = c.id) as member_count FROM clans c ORDER BY c.level DESC, c.created_at DESC LIMIT 100`
    );
    res.json(rows);
  })
);

app.get(
  '/api/clans/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT c.*, cm.role as my_role FROM clans c JOIN clan_members cm ON cm.clan_id = c.id WHERE cm.user_id = ?`,
      [req.user.id]
    );
    res.json(rows);
  })
);

app.get(
  '/api/clans/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const clan = await db.get('SELECT * FROM clans WHERE id = ?', [req.params.id]);
    if (!clan) return res.status(404).json({ error: 'Clã não encontrado' });
    const members = await db.all(
      `SELECT u.id, u.username, u.avatar, u.avatar_frame, cm.role FROM clan_members cm
       JOIN users u ON u.id = cm.user_id WHERE cm.clan_id = ? ORDER BY cm.role`,
      [clan.id]
    );
    res.json({ ...clan, members });
  })
);

// Clãs são abertos por padrão (qualquer um entra) — mais simples que um
// sistema de convite/aprovação separado, e cobre o "disputas entre clãs" do
// plano sem exigir uma camada extra de moderação de entrada.
app.post(
  '/api/clans/:id/join',
  requireAuth,
  asyncHandler(async (req, res) => {
    const clan = await db.get('SELECT id FROM clans WHERE id = ?', [req.params.id]);
    if (!clan) return res.status(404).json({ error: 'Clã não encontrado' });
    await db.run('INSERT OR IGNORE INTO clan_members (id, clan_id, user_id, role) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      clan.id,
      req.user.id,
      'membro',
    ]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/clans/:id/members/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const clan = await db.get('SELECT * FROM clans WHERE id = ?', [req.params.id]);
    if (!clan) return res.status(404).json({ error: 'Clã não encontrado' });
    const myRow = await db.get('SELECT role FROM clan_members WHERE clan_id = ? AND user_id = ?', [
      clan.id,
      req.user.id,
    ]);
    const canManage = req.user.is_admin || (myRow && myRow.role === 'lider');
    if (!canManage && req.params.userId !== req.user.id) return res.status(403).json({ error: 'Sem permissão' });
    await db.run('DELETE FROM clan_members WHERE clan_id = ? AND user_id = ?', [clan.id, req.params.userId]);
    res.json({ ok: true });
  })
);

// ---------- REPUTAÇÃO ----------
// Endosso simples entre jogadores (uma vez por par de pessoas) — reflete
// "comportamento de equipe" sem precisar de um sistema de denúncia completo.
app.post(
  '/api/users/:id/endorse',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (req.params.id === req.user.id) return res.status(400).json({ error: 'Não dá pra endossar a si mesmo' });
    const target = await db.get('SELECT id FROM users WHERE id = ?', [req.params.id]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
    const existing = await db.get(
      'SELECT id FROM reputation_endorsements WHERE from_user_id = ? AND to_user_id = ?',
      [req.user.id, req.params.id]
    );
    if (existing) return res.status(409).json({ error: 'Você já endossou essa pessoa' });
    await db.run('INSERT INTO reputation_endorsements (id, from_user_id, to_user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      req.user.id,
      req.params.id,
    ]);
    await db.run('UPDATE users SET reputation = reputation + 1 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

// ---------- RECOMPENSAS ----------

app.get(
  '/api/rewards',
  requireAuth,
  asyncHandler(async (req, res) => {
    const unlocked = await db.all('SELECT reward_key, verification_code, unlocked_at FROM user_rewards WHERE user_id = ?', [
      req.user.id,
    ]);
    const unlockedMap = {};
    unlocked.forEach((u) => (unlockedMap[u.reward_key] = u));

    // Pra recompensas de vaga limitada, mostra quantas já foram preenchidas
    // (mesmo pra quem ainda não desbloqueou, pra criar aquela corrida saudável).
    const slotsInfo = {};
    for (const r of REWARDS_CATALOG) {
      if (r.limitedSlots) {
        const countRow = await db.get('SELECT COUNT(*) as c FROM user_rewards WHERE reward_key = ?', [r.key]);
        slotsInfo[r.key] = { taken: Number(countRow.c), total: r.limitedSlots };
      }
    }

    const rewards = REWARDS_CATALOG.map((r) => ({
      ...r,
      unlocked: !!unlockedMap[r.key],
      verification_code: unlockedMap[r.key] ? unlockedMap[r.key].verification_code : null,
      unlocked_at: unlockedMap[r.key] ? unlockedMap[r.key].unlocked_at : null,
      slots: slotsInfo[r.key] || null,
    }));

    res.json({
      streak: req.user.login_streak || 0,
      longest_streak: req.user.longest_streak || 0,
      points: req.user.points || 0,
      rewards,
      equipped_frame: req.user.avatar_frame || null,
      username: req.user.username,
    });
  })
);

// ---------- MISSÕES (quiz com pontos) ----------

app.get(
  '/api/missions',
  requireAuth,
  asyncHandler(async (req, res) => {
    const completedRows = await db.all(
      'SELECT mission_key, points_awarded, completed_at FROM user_mission_progress WHERE user_id = ?',
      [req.user.id]
    );
    const completedMap = {};
    completedRows.forEach((r) => (completedMap[r.mission_key] = r));

    const streak = req.user.login_streak || 0;
    const missions = MISSIONS_CATALOG.map((m) => {
      const completed = completedMap[m.key];
      const available = streak >= m.unlockDays;
      return {
        key: m.key,
        name: m.name,
        description: m.description,
        unlockDays: m.unlockDays,
        points: m.points,
        available,
        completed: !!completed,
        completed_at: completed ? completed.completed_at : null,
        // só manda as perguntas/opções se estiver disponível e ainda não
        // concluída — e nunca manda o índice da resposta certa, claro.
        questions: available && !completed ? m.questions.map((q) => ({ q: q.q, options: q.options })) : undefined,
      };
    });

    res.json({ points: req.user.points || 0, streak, missions });
  })
);

app.post(
  '/api/missions/:key/submit',
  requireAuth,
  asyncHandler(async (req, res) => {
    const mission = MISSIONS_CATALOG.find((m) => m.key === req.params.key);
    if (!mission) return res.status(404).json({ error: 'Missão não encontrada' });

    const streak = req.user.login_streak || 0;
    if (streak < mission.unlockDays) {
      return res.status(403).json({ error: 'Essa missão ainda não está disponível pra você' });
    }

    const already = await db.get('SELECT id FROM user_mission_progress WHERE user_id = ? AND mission_key = ?', [
      req.user.id,
      mission.key,
    ]);
    if (already) return res.status(409).json({ error: 'Você já completou essa missão' });

    const answers = Array.isArray(req.body && req.body.answers) ? req.body.answers : [];
    let correctCount = 0;
    mission.questions.forEach((q, i) => {
      if (answers[i] === q.correct) correctCount++;
    });
    const allCorrect = correctCount === mission.questions.length && answers.length === mission.questions.length;

    if (!allCorrect) {
      return res.json({ success: false, correctCount, total: mission.questions.length });
    }

    await db.run('INSERT INTO user_mission_progress (id, user_id, mission_key, points_awarded) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      req.user.id,
      mission.key,
      mission.points,
    ]);
    await db.run('UPDATE users SET points = points + ? WHERE id = ?', [mission.points, req.user.id]);
    await grantCoins(req.user.id, mission.points * 2, `Missão concluída: ${mission.name}`);
    const updated = await db.get('SELECT points FROM users WHERE id = ?', [req.user.id]);

    res.json({ success: true, points_awarded: mission.points, total_points: updated.points });
  })
);

// Verificação pública do selo — qualquer pessoa com o código consegue
// conferir se é autêntico, sem precisar estar logada. Isso é o que torna a
// recompensa rara "auditável" de verdade.
app.get(
  '/api/verify/:code',
  asyncHandler(async (req, res) => {
    const row = await db.get(
      `SELECT ur.reward_key, ur.unlocked_at, u.username
       FROM user_rewards ur JOIN users u ON u.id = ur.user_id
       WHERE ur.verification_code = ?`,
      [req.params.code]
    );
    if (!row) return res.status(404).json({ valid: false });
    const reward = REWARDS_CATALOG.find((r) => r.key === row.reward_key);
    res.json({
      valid: true,
      username: row.username,
      reward_name: reward ? reward.name : row.reward_key,
      unlocked_at: row.unlocked_at,
    });
  })
);

// ---------- CHANNELS ----------

// Só mostra canais dos servidores em que a pessoa realmente é membro — igual
// Discord, onde você só vê o que faz parte.
app.get(
  '/api/channels',
  requireAuth,
  asyncHandler(async (req, res) => {
    const memberships = await db.all('SELECT category FROM server_members WHERE user_id = ?', [req.user.id]);
    const categories = memberships.map((m) => m.category);
    if (categories.length === 0) return res.json([]);
    const placeholders = categories.map(() => '?').join(',');
    const channels = await db.all(
      `SELECT * FROM channels WHERE category IN (${placeholders}) ORDER BY category, type, name`,
      categories
    );
    const visible = await filterChannelsByAccess(channels, req.user);
    res.json(visible);
  })
);

// Criar um SERVIDOR novo — separado de criar uma sala. Quem cria vira dono
// automaticamente, já entra como membro, e ganha um canal #geral padrão pra
// ter onde conversar assim que entra (não precisa criar a primeira sala à mão).
app.post(
  '/api/servers',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name, icon } = req.body || {};
    if (!name || typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 40) {
      return res.status(400).json({ error: 'Nome do servidor precisa ter entre 2 e 40 caracteres' });
    }
    const cleanCategory = name.trim().slice(0, 40);
    const existing = await db.get('SELECT category FROM servers WHERE category = ?', [cleanCategory]);
    if (existing) return res.status(400).json({ error: 'Já existe um servidor com esse nome' });

    const inviteCode = generateInviteCode();
    await db.run(
      'INSERT INTO servers (category, icon, owner_id, invite_code, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, datetime(\'now\'))',
      [cleanCategory, isValidServerIcon(icon) ? icon : null, req.user.id, inviteCode, req.user.id]
    );
    await db.run('INSERT INTO server_members (id, category, user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      cleanCategory,
      req.user.id,
    ]);

    const channelId = uuidv4();
    await db.run('INSERT INTO channels (id, name, category, type, created_by) VALUES (?, ?, ?, ?, ?)', [
      channelId,
      'geral',
      cleanCategory,
      'texto',
      req.user.id,
    ]);

    res.json({ category: cleanCategory, channelId, invite_code: inviteCode });
  })
);

// Criar uma sala DENTRO de um servidor que já existe. Precisa ser membro e
// ter permissão de gerenciar canais (dono sempre tem; nos servidores padrão
// sem dono, qualquer membro tem). Não cria mais servidor implicitamente —
// isso agora é sempre via POST /api/servers.
const VOICE_TYPES = ['conversa', 'jogo', 'evento'];

app.post(
  '/api/channels',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name, category, type, voice_type, voice_game, groupId, video_enabled, read_only } = req.body || {};
    if (
      !name ||
      !category ||
      typeof name !== 'string' ||
      typeof category !== 'string' ||
      name.trim().length < 2 ||
      name.trim().length > 40 ||
      category.trim().length < 2 ||
      category.trim().length > 40
    ) {
      return res.status(400).json({ error: 'Nome e servidor/categoria precisam ter entre 2 e 40 caracteres' });
    }
    if (!['texto', 'voz'].includes(type)) {
      return res.status(400).json({ error: 'Tipo inválido' });
    }
    // Sala de voz pode ser "conversa normal", "vinculada a um jogo" ou
    // "evento/torneio" — só faz sentido pra canais de voz.
    let cleanVoiceType = 'conversa';
    let cleanVoiceGame = null;
    if (type === 'voz') {
      if (voice_type && !VOICE_TYPES.includes(voice_type)) {
        return res.status(400).json({ error: 'Tipo de sala de voz inválido' });
      }
      cleanVoiceType = voice_type || 'conversa';
      if (cleanVoiceType === 'jogo') {
        if (!voice_game || typeof voice_game !== 'string' || !voice_game.trim()) {
          return res.status(400).json({ error: 'Escolha o jogo dessa sala de voz' });
        }
        cleanVoiceGame = voice_game.trim().slice(0, 40);
      }
    }

    const cleanName = name.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 40);
    const cleanCategory = category.trim().slice(0, 40);

    const existingServer = await db.get('SELECT category FROM servers WHERE category = ?', [cleanCategory]);
    if (!existingServer) {
      return res
        .status(400)
        .json({ error: 'Esse servidor ainda não existe. Crie o servidor primeiro em "+ Criar Servidor".' });
    }
    const isMember = await isServerMember(cleanCategory, req.user.id);
    if (!isMember) return res.status(403).json({ error: 'Você precisa ser membro desse servidor pra criar salas nele' });
    const canManage = await hasServerPermission(cleanCategory, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra criar salas nesse servidor' });

    // Categoria/pasta de canal (opcional) — precisa existir e ser desse
    // mesmo servidor, senão ignora silenciosamente (canal fica sem pasta).
    let cleanGroupId = null;
    if (groupId) {
      const group = await db.get('SELECT id FROM channel_groups WHERE id = ? AND category = ?', [groupId, cleanCategory]);
      if (group) cleanGroupId = group.id;
    }

    // Canal de vídeo (item 4 da especificação) — variação do canal de voz
    // normal, só marca que a câmera é esperada por padrão; usa a mesma
    // infraestrutura de voz/RTC que já existe (não duplica nada). Canal de
    // anúncios reaproveita read_only, que já existia mas só dava pra ligar
    // DEPOIS de criar o canal (menu de contexto) — agora dá pra já criar
    // read_only direto.
    const cleanVideoEnabled = type === 'voz' && video_enabled ? 1 : 0;
    const cleanReadOnly = type === 'texto' && read_only ? 1 : 0;

    const id = uuidv4();
    await db.run(
      'INSERT INTO channels (id, name, category, type, created_by, voice_type, voice_game, group_id, video_enabled, read_only) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [id, cleanName, cleanCategory, type, req.user.id, cleanVoiceType, cleanVoiceGame, cleanGroupId, cleanVideoEnabled, cleanReadOnly]
    );

    res.json({
      id,
      name: cleanName,
      category: cleanCategory,
      type,
      voice_type: cleanVoiceType,
      voice_game: cleanVoiceGame,
      group_id: cleanGroupId,
      video_enabled: !!cleanVideoEnabled,
      read_only: !!cleanReadOnly,
    });
  })
);

// ---------- CATEGORIAS/PASTAS DE CANAL (a pedido, "igual Discord") ----------
app.get(
  '/api/servers/:category/channel-groups',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    res.json(
      await db.all('SELECT * FROM channel_groups WHERE category = ? ORDER BY position ASC, created_at ASC', [req.params.category])
    );
  })
);

app.post(
  '/api/servers/:category/channel-groups',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra criar categorias nesse servidor' });
    const { name } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'Nome da categoria é obrigatório' });
    }
    const maxPos = await db.get('SELECT MAX(position) as maxPos FROM channel_groups WHERE category = ?', [req.params.category]);
    const id = uuidv4();
    await db.run('INSERT INTO channel_groups (id, category, name, position) VALUES (?, ?, ?, ?)', [
      id,
      req.params.category,
      name.trim().slice(0, 40).toUpperCase(),
      (maxPos && maxPos.maxPos != null ? maxPos.maxPos : -1) + 1,
    ]);
    res.json({ id, category: req.params.category, name: name.trim().slice(0, 40).toUpperCase() });
  })
);

app.patch(
  '/api/servers/:category/channel-groups/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra editar categorias nesse servidor' });
    const group = await db.get('SELECT id FROM channel_groups WHERE id = ? AND category = ?', [req.params.id, req.params.category]);
    if (!group) return res.status(404).json({ error: 'Categoria não encontrada' });
    const { name, position } = req.body || {};
    if (name && typeof name === 'string' && name.trim()) {
      await db.run('UPDATE channel_groups SET name = ? WHERE id = ?', [name.trim().slice(0, 40).toUpperCase(), req.params.id]);
    }
    if (Number.isInteger(position)) {
      await db.run('UPDATE channel_groups SET position = ? WHERE id = ?', [position, req.params.id]);
    }
    res.json({ ok: true });
  })
);

app.delete(
  '/api/servers/:category/channel-groups/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra apagar categorias nesse servidor' });
    // Canais dentro voltam a ficar sem categoria (não apaga o canal em si).
    await db.run('UPDATE channels SET group_id = NULL WHERE group_id = ?', [req.params.id]);
    await db.run('DELETE FROM channel_groups WHERE id = ? AND category = ?', [req.params.id, req.params.category]);
    res.json({ ok: true });
  })
);

// Move um canal existente pra outra categoria (ou tira de qualquer
// categoria, mandando groupId: null) — usado pelo menu de contexto do canal.
app.patch(
  '/api/channels/:id/group',
  requireAuth,
  asyncHandler(async (req, res) => {
    const channel = await db.get('SELECT * FROM channels WHERE id = ?', [req.params.id]);
    if (!channel) return res.status(404).json({ error: 'Canal não encontrado' });
    const canManage = await hasServerPermission(channel.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra mover esse canal' });
    const { groupId } = req.body || {};
    let cleanGroupId = null;
    if (groupId) {
      const group = await db.get('SELECT id FROM channel_groups WHERE id = ? AND category = ?', [groupId, channel.category]);
      if (!group) return res.status(400).json({ error: 'Categoria inválida' });
      cleanGroupId = group.id;
    }
    await db.run('UPDATE channels SET group_id = ? WHERE id = ?', [cleanGroupId, req.params.id]);
    res.json({ ok: true, group_id: cleanGroupId });
  })
);

// ---------- EVENTOS DE SERVIDOR (item 7 da especificação) ----------
// Diferente de torneio: evento tem data/hora, descrição, canal e limite de
// vagas, e membros confirmam presença (RSVP) — pode ser qualquer atividade
// (live, "assistir juntos", reunião, torneio informal etc), não só competição.

app.get(
  '/api/servers/:category/events',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const events = await db.all(
      'SELECT * FROM server_events WHERE category = ? ORDER BY event_date ASC',
      [req.params.category]
    );
    if (events.length > 0) {
      const ids = events.map((e) => e.id);
      const placeholders = ids.map(() => '?').join(',');
      const rsvps = await db.all(
        `SELECT event_id, user_id FROM server_event_rsvps WHERE event_id IN (${placeholders})`,
        ids
      );
      events.forEach((e) => {
        const going = rsvps.filter((r) => r.event_id === e.id);
        e.participants_count = going.length;
        e.is_going = going.some((r) => r.user_id === req.user.id);
      });
    }
    res.json(events);
  })
);

app.post(
  '/api/servers/:category/events',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra criar eventos nesse servidor' });
    const { name, description, image, event_date, channel_id, max_participants } = req.body || {};
    if (!name || typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
      return res.status(400).json({ error: 'Nome do evento precisa ter entre 1 e 80 caracteres' });
    }
    if (!event_date || isNaN(new Date(event_date).getTime())) {
      return res.status(400).json({ error: 'Data/hora do evento inválida' });
    }
    if (description && String(description).length > 1000) {
      return res.status(400).json({ error: 'Descrição muito longa (máx. 1000 caracteres)' });
    }
    let cleanChannelId = null;
    if (channel_id) {
      const channel = await db.get('SELECT id FROM channels WHERE id = ? AND category = ?', [channel_id, req.params.category]);
      if (channel) cleanChannelId = channel.id;
    }
    let cleanMaxParticipants = null;
    if (max_participants !== undefined && max_participants !== null && max_participants !== '') {
      const parsed = parseInt(max_participants, 10);
      if (Number.isFinite(parsed) && parsed > 0) cleanMaxParticipants = Math.min(parsed, 5000);
    }
    // Imagem de capa do evento — mesma folga de tamanho do banner de servidor.
    let cleanImage = null;
    if (image && typeof image === 'string' && image.startsWith('data:image/') && image.length <= 1200000) {
      cleanImage = image;
    }
    const id = uuidv4();
    await db.run(
      `INSERT INTO server_events (id, category, channel_id, name, description, image, event_date, max_participants, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, req.params.category, cleanChannelId, name.trim(), (description || '').trim().slice(0, 1000) || null, cleanImage, new Date(event_date).toISOString(), cleanMaxParticipants, req.user.id]
    );
    logAudit(req.user, 'server_event_create', 'server_event', id, { category: req.params.category, name: name.trim() });
    io.to('server:' + req.params.category).emit('event:created', { category: req.params.category });
    const eventDateFmt = new Date(event_date).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
    triggerServerBot(req.params.category, 'anuncios_eventos', () => `📅 Novo evento: **${name.trim()}** — ${eventDateFmt}. Confirme presença em Eventos do servidor!`);
    res.json({ id, ok: true });
  })
);

app.patch(
  '/api/servers/:category/events/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra editar eventos nesse servidor' });
    const event = await db.get('SELECT id FROM server_events WHERE id = ? AND category = ?', [req.params.id, req.params.category]);
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    const { status } = req.body || {};
    if (status && !['agendado', 'em_andamento', 'encerrado', 'cancelado'].includes(status)) {
      return res.status(400).json({ error: 'Status inválido' });
    }
    if (status) await db.run('UPDATE server_events SET status = ? WHERE id = ?', [status, req.params.id]);
    io.to('server:' + req.params.category).emit('event:created', { category: req.params.category });
    res.json({ ok: true });
  })
);

app.delete(
  '/api/servers/:category/events/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra apagar eventos nesse servidor' });
    await db.run('DELETE FROM server_event_rsvps WHERE event_id = ?', [req.params.id]);
    await db.run('DELETE FROM server_events WHERE id = ? AND category = ?', [req.params.id, req.params.category]);
    io.to('server:' + req.params.category).emit('event:created', { category: req.params.category });
    res.json({ ok: true });
  })
);

// Confirmar/cancelar presença — qualquer membro do servidor pode, respeita
// o limite de vagas se o evento tiver um definido.
app.post(
  '/api/servers/:category/events/:id/rsvp',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const event = await db.get('SELECT * FROM server_events WHERE id = ? AND category = ?', [req.params.id, req.params.category]);
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    if (event.max_participants) {
      const count = await db.get('SELECT COUNT(*) as c FROM server_event_rsvps WHERE event_id = ?', [event.id]);
      const already = await db.get('SELECT id FROM server_event_rsvps WHERE event_id = ? AND user_id = ?', [event.id, req.user.id]);
      if (!already && count.c >= event.max_participants) {
        return res.status(400).json({ error: 'Esse evento já atingiu o limite de vagas' });
      }
    }
    await db.run(
      'INSERT INTO server_event_rsvps (id, event_id, user_id) VALUES (?, ?, ?) ON CONFLICT(event_id, user_id) DO NOTHING',
      [uuidv4(), event.id, req.user.id]
    );
    res.json({ ok: true });
  })
);

app.delete(
  '/api/servers/:category/events/:id/rsvp',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM server_event_rsvps WHERE event_id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/servers/:category/events/:id/participants',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const rows = await db.all(
      `SELECT u.id, u.username, u.avatar FROM server_event_rsvps r JOIN users u ON u.id = r.user_id
       WHERE r.event_id = ? ORDER BY r.created_at ASC`,
      [req.params.id]
    );
    res.json(rows);
  })
);

// ---------- ÁREA DE BOTS DO SERVIDOR (item 13 da especificação) ----------

app.get(
  '/api/servers/:category/bots',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const rows = await db.all('SELECT * FROM server_bots WHERE category = ?', [req.params.category]);
    const byKey = {};
    rows.forEach((r) => { byKey[r.bot_key] = r; });
    const catalog = Object.entries(SERVER_BOTS_CATALOG).map(([key, meta]) => {
      const row = byKey[key];
      let config = {};
      try { config = row && row.config ? JSON.parse(row.config) : {}; } catch (_) {}
      return { key, name: meta.name, description: meta.description, ready: meta.ready, enabled: !!(row && row.enabled), config };
    });
    res.json(catalog);
  })
);

app.patch(
  '/api/servers/:category/bots/:botKey',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar bots nesse servidor' });
    const meta = SERVER_BOTS_CATALOG[req.params.botKey];
    if (!meta) return res.status(404).json({ error: 'Bot não existe no catálogo' });
    if (!meta.ready && req.body && req.body.enabled) {
      return res.status(400).json({ error: 'Esse bot ainda não está disponível (em breve).' });
    }
    const { enabled, channel_id } = req.body || {};
    let cleanChannelId = null;
    if (channel_id) {
      const ch = await db.get('SELECT id FROM channels WHERE id = ? AND category = ?', [channel_id, req.params.category]);
      if (ch) cleanChannelId = ch.id;
    }
    const config = JSON.stringify(cleanChannelId ? { channel_id: cleanChannelId } : {});
    await db.run(
      `INSERT INTO server_bots (id, category, bot_key, enabled, config, installed_by)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(category, bot_key) DO UPDATE SET
         enabled = excluded.enabled, config = excluded.config, installed_by = excluded.installed_by, updated_at = datetime('now')`,
      [uuidv4(), req.params.category, req.params.botKey, enabled ? 1 : 0, config, req.user.id]
    );
    logAudit(req.user, 'server_bot_toggle', 'server_bot', req.params.botKey, { category: req.params.category, enabled: !!enabled });
    res.json({ ok: true });
  })
);

// Painel de estatísticas do servidor (o "bot de estatísticas" do catálogo)
// — tudo aqui vem de contagem real no banco, sem número inventado.
app.get(
  '/api/servers/:category/bots/stats',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const category = req.params.category;
    const [memberCount, channelCount, messages7d, mostActiveChannel, topGames] = await Promise.all([
      db.get('SELECT COUNT(*) as c FROM server_members WHERE category = ?', [category]),
      db.get('SELECT COUNT(*) as c FROM channels WHERE category = ?', [category]),
      db.get(
        `SELECT COUNT(*) as c FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE c.category = ? AND m.created_at >= datetime('now', '-7 day')`,
        [category]
      ),
      db.get(
        `SELECT c.name, COUNT(*) as c FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE c.category = ? AND m.created_at >= datetime('now', '-7 day')
         GROUP BY c.id ORDER BY c DESC LIMIT 1`,
        [category]
      ),
      db.all(
        `SELECT voice_game, COUNT(*) as c FROM channels
         WHERE category = ? AND type = 'voz' AND voice_game IS NOT NULL
         GROUP BY voice_game ORDER BY c DESC LIMIT 5`,
        [category]
      ),
    ]);
    res.json({
      member_count: memberCount.c,
      channel_count: channelCount.c,
      messages_7d: messages7d.c,
      most_active_channel: mostActiveChannel ? mostActiveChannel.name : null,
      top_games: topGames,
    });
  })
);

// Sala Rápida: um clique cria uma sala de voz temporária no servidor ativo,
// que se apaga sozinha quando o último participante sai (ver rtc:leave e a
// desconexão de socket mais abaixo).
app.post(
  '/api/channels/quick',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { category } = req.body || {};
    if (!category || typeof category !== 'string' || !category.trim()) {
      return res.status(400).json({ error: 'Servidor inválido' });
    }
    const cleanCategory = category.trim().slice(0, 40);
    const isMember = await isServerMember(cleanCategory, req.user.id);
    if (!isMember) return res.status(403).json({ error: 'Você precisa ser membro desse servidor' });

    const id = uuidv4();
    const shortId = id.slice(0, 4);
    const cleanName = `sala-rapida-${shortId}`;
    await db.run(
      'INSERT INTO channels (id, name, category, type, created_by, voice_type, is_quick) VALUES (?, ?, ?, ?, ?, ?, 1)',
      [id, cleanName, cleanCategory, 'voz', req.user.id, 'conversa']
    );

    res.json({ id, name: cleanName, category: cleanCategory, type: 'voz', is_quick: true });
  })
);

// Lista enxuta (categoria + ícone) dos servidores em que a pessoa é membro —
// usada pro trilho de servidores e pro dashboard de Início.
app.get(
  '/api/servers',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(
      await db.all(
        `SELECT s.category, s.icon, s.is_official FROM servers s
         JOIN server_members sm ON sm.category = s.category
         WHERE sm.user_id = ?`,
        [req.user.id]
      )
    );
  })
);

// Meus servidores com mais detalhes (dono, quantidade de membros) — usado no
// modal de gerenciamento e em telas que precisam saber se sou dono.
app.get(
  '/api/servers/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT s.category, s.icon, s.owner_id,
              (SELECT COUNT(*) FROM server_members WHERE category = s.category) as member_count
       FROM servers s
       JOIN server_members sm ON sm.category = s.category
       WHERE sm.user_id = ?`,
      [req.user.id]
    );
    res.json(rows.map((r) => ({ ...r, is_owner: r.owner_id === req.user.id })));
  })
);

// Convite: qualquer um com o código consegue ver uma prévia do servidor sem
// precisar estar logado — só entra de fato com POST (aí sim exige login).
// Confere se um convite ainda vale: existe, não foi revogado, não expirou
// e não bateu no limite de usos. Devolve um motivo legível quando não vale,
// pra mostrar pro usuário em vez de um genérico "convite inválido".
function inviteValidity(server) {
  if (!server) return { ok: false, reason: 'Convite inválido ou expirado' };
  if (!server.invite_active) return { ok: false, reason: 'Esse convite foi revogado por quem administra o servidor' };
  if (server.invite_expires_at && new Date(server.invite_expires_at) < new Date()) {
    return { ok: false, reason: 'Esse convite expirou' };
  }
  if (server.invite_max_uses != null && server.invite_uses >= server.invite_max_uses) {
    return { ok: false, reason: 'Esse convite já atingiu o limite de usos' };
  }
  return { ok: true };
}

app.get(
  '/api/invite/:code',
  asyncHandler(async (req, res) => {
    const server = await db.get(
      'SELECT category, icon, description, invite_active, invite_expires_at, invite_max_uses, invite_uses FROM servers WHERE invite_code = ?',
      [req.params.code]
    );
    const validity = inviteValidity(server);
    if (!validity.ok) return res.status(404).json({ error: validity.reason });
    const countRow = await db.get('SELECT COUNT(*) as c FROM server_members WHERE category = ?', [server.category]);
    res.json({
      category: server.category,
      icon: server.icon,
      description: server.description,
      member_count: Number(countRow.c),
    });
  })
);

app.post(
  '/api/invite/:code/join',
  requireAuth,
  asyncHandler(async (req, res) => {
    const server = await db.get(
      'SELECT category, access_mode, invite_active, invite_expires_at, invite_max_uses, invite_uses FROM servers WHERE invite_code = ?',
      [req.params.code]
    );
    const validity = inviteValidity(server);
    if (!validity.ok) return res.status(404).json({ error: validity.reason });
    if (server.access_mode === 'senha') {
      // Dono trocou pra modo senha — o link de convite antigo para de valer,
      // já que os dois modos são mutuamente exclusivos.
      return res.status(400).json({
        error: 'Esse servidor agora usa senha em vez de convite. Peça a senha pra quem administra.',
      });
    }
    const result = await db.run(
      'INSERT OR IGNORE INTO server_members (id, category, user_id) VALUES (?, ?, ?)',
      [uuidv4(), server.category, req.user.id]
    );
    if (result.changes > 0) {
      triggerServerBot(server.category, 'boas_vindas', () => `👋 **${req.user.username}** acabou de entrar no servidor! Deem as boas-vindas.`);
    }
    // Só conta uso se a pessoa realmente entrou agora (não recontava se já
    // era membro e clicou no link de novo).
    if (result.changes > 0) {
      await db.run('UPDATE servers SET invite_uses = invite_uses + 1 WHERE category = ?', [server.category]);
    }
    res.json({ category: server.category });
  })
);

// Entrar num servidor por senha (alternativa ao convite, item 6 do plano) —
// só precisa saber o nome do servidor e a senha, não precisa de link.
app.post(
  '/api/servers/:category/join-by-password',
  authLimiter,
  requireAuth,
  asyncHandler(async (req, res) => {
    const server = await db.get('SELECT category, access_mode, password_hash FROM servers WHERE category = ?', [
      req.params.category,
    ]);
    if (!server || server.access_mode !== 'senha' || !server.password_hash) {
      return res.status(404).json({ error: 'Servidor não encontrado ou não usa senha' });
    }
    const { password } = req.body || {};
    if (!password || !bcrypt.compareSync(String(password), server.password_hash)) {
      return res.status(403).json({ error: 'Senha incorreta' });
    }
    const result = await db.run('INSERT OR IGNORE INTO server_members (id, category, user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      server.category,
      req.user.id,
    ]);
    if (result.changes > 0) {
      triggerServerBot(server.category, 'boas_vindas', () => `👋 **${req.user.username}** acabou de entrar no servidor! Deem as boas-vindas.`);
    }
    res.json({ category: server.category });
  })
);

// Ver/gerar o código de convite do servidor — só quem tem permissão de
// gerenciar o servidor (dono, admin do site, ou cargo com manage_server).
app.get(
  '/api/servers/:category/invite',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const server = await db.get(
      'SELECT invite_code, invite_expires_at, invite_max_uses, invite_uses, invite_active FROM servers WHERE category = ?',
      [req.params.category]
    );
    if (!server) return res.status(404).json({ error: 'Servidor não encontrado' });
    res.json(server);
  })
);

app.post(
  '/api/servers/:category/invite/regenerate',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_server');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar esse servidor' });
    const newCode = generateInviteCode();
    // Gerar um código novo reseta os contadores e reativa — é um convite
    // novo de verdade, não faz sentido carregar o uso/expiração do anterior.
    await db.run(
      "UPDATE servers SET invite_code = ?, invite_uses = 0, invite_active = 1, invite_expires_at = NULL, invite_max_uses = NULL WHERE category = ?",
      [newCode, req.params.category]
    );
    logAudit(req.user, 'regenerate_invite', 'server', req.params.category, {});
    res.json({ invite_code: newCode });
  })
);

// Revoga o convite sem gerar um código novo — o link atual simplesmente
// para de funcionar até alguém reativar ou regenerar.
app.post(
  '/api/servers/:category/invite/revoke',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_server');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar esse servidor' });
    await db.run('UPDATE servers SET invite_active = 0 WHERE category = ?', [req.params.category]);
    logAudit(req.user, 'revoke_invite', 'server', req.params.category, {});
    res.json({ ok: true });
  })
);

app.post(
  '/api/servers/:category/invite/reactivate',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_server');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar esse servidor' });
    await db.run('UPDATE servers SET invite_active = 1 WHERE category = ?', [req.params.category]);
    res.json({ ok: true });
  })
);

// Define validade e/ou limite de usos do convite atual (item 4 do plano).
// minutes_valid: null = nunca expira. max_uses: null = usos ilimitados.
app.patch(
  '/api/servers/:category/invite',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_server');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar esse servidor' });
    const { minutes_valid, max_uses } = req.body || {};

    let expiresAt = null;
    if (minutes_valid !== undefined && minutes_valid !== null && minutes_valid !== '') {
      const minutes = Number(minutes_valid);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 60 * 24 * 365) {
        return res.status(400).json({ error: 'Validade inválida' });
      }
      expiresAt = new Date(Date.now() + minutes * 60000).toISOString();
    }

    let maxUses = null;
    if (max_uses !== undefined && max_uses !== null && max_uses !== '') {
      const uses = Number(max_uses);
      if (!Number.isInteger(uses) || uses < 1 || uses > 100000) {
        return res.status(400).json({ error: 'Limite de usos inválido' });
      }
      maxUses = uses;
    }

    await db.run('UPDATE servers SET invite_expires_at = ?, invite_max_uses = ? WHERE category = ?', [
      expiresAt,
      maxUses,
      req.params.category,
    ]);
    res.json({ invite_expires_at: expiresAt, invite_max_uses: maxUses });
  })
);

// ---------- EXPLORAR SERVIDORES (descoberta pública) ----------
// Precisa vir ANTES de '/api/servers/:category' — senão o Express casa
// "discover" como se fosse o nome de uma categoria (rota genérica captura
// primeiro quem for registrada primeiro). Só servidores que o dono marcou
// como "descobrível" aparecem aqui — o padrão continua sendo privado.
app.get(
  '/api/servers/discover',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { game, q } = req.query;
    const rows = await db.all(
      `SELECT s.category, s.icon, s.description, s.is_official,
        (SELECT COUNT(*) FROM server_members WHERE category = s.category) as member_count,
        (SELECT COUNT(*) FROM channels WHERE category = s.category AND type = 'texto') as text_channels,
        (SELECT COUNT(*) FROM channels WHERE category = s.category AND type = 'voz') as voice_channels
       FROM servers s WHERE s.discoverable = 1 ORDER BY s.is_official DESC, member_count DESC LIMIT 100`
    );
    const myMemberships = await db.all('SELECT category FROM server_members WHERE user_id = ?', [req.user.id]);
    const myCategories = new Set(myMemberships.map((m) => m.category));
    let filtered = rows.map((r) => ({ ...r, is_member: myCategories.has(r.category) }));
    if (q) {
      const term = String(q).toLowerCase();
      filtered = filtered.filter((r) => r.category.toLowerCase().includes(term));
    }
    if (game) {
      filtered = filtered.filter((r) => r.category.toLowerCase().includes(String(game).toLowerCase()));
    }
    res.json(filtered);
  })
);

// Entrar direto (sem código de convite) num servidor que o dono deixou
// descobrível — o mesmo servidor continua exigindo convite pra quem não
// achou ele por aqui, já que descoberta pública é opt-in por servidor.
app.post(
  '/api/servers/discover/:category/join',
  requireAuth,
  asyncHandler(async (req, res) => {
    const server = await db.get('SELECT category FROM servers WHERE category = ? AND discoverable = 1', [
      req.params.category,
    ]);
    if (!server) return res.status(404).json({ error: 'Servidor não encontrado ou não é público' });
    const result = await db.run('INSERT OR IGNORE INTO server_members (id, category, user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      server.category,
      req.user.id,
    ]);
    if (result.changes > 0) {
      triggerServerBot(server.category, 'boas_vindas', () => `👋 **${req.user.username}** acabou de entrar no servidor! Deem as boas-vindas.`);
    }
    res.json({ ok: true, category: server.category });
  })
);

// Informações/regras do servidor (categoria) — igual tela de boas-vindas do Discord.
// Só membros conseguem ver (servidor é privado).
app.get(
  '/api/servers/:category',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const info = await db.get('SELECT * FROM servers WHERE category = ?', [req.params.category]);
    if (info) delete info.password_hash; // nunca expõe o hash, nem pra quem é dono
    const perms = await getServerPermissions(req.params.category, req.user.id);
    res.json({
      ...(info || { category: req.params.category, description: null, rules: null }),
      is_owner: info && info.owner_id === req.user.id,
      my_permissions: [...perms],
    });
  })
);

app.patch(
  '/api/servers/:category',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_server');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar esse servidor' });
    const { description, rules, icon, banner, discoverable, access_mode, password } = req.body || {};
    if ((description && description.length > 500) || (rules && rules.length > 2000)) {
      return res.status(400).json({ error: 'Descrição (máx. 500) ou regras (máx. 2000) muito longas' });
    }
    if (banner !== undefined && banner !== null && !isValidServerBanner(banner)) {
      return res.status(400).json({ error: 'Banner inválido — envie uma imagem menor' });
    }
    // CORRIGIDO: description/rules eram sempre sobrescritos (mesmo quando o
    // PATCH só mandava banner/ícone), porque o UPDATE usava excluded.* direto
    // em vez de manter o valor já salvo quando o campo não veio no corpo da
    // requisição — um PATCH só de banner apagava a descrição e as regras
    // sem querer. Agora só troca o que realmente veio no request.
    const current = await db.get('SELECT description, rules FROM servers WHERE category = ?', [req.params.category]);
    const finalDescription = description !== undefined ? description || null : current ? current.description : null;
    const finalRules = rules !== undefined ? rules || null : current ? current.rules : null;
    // Regra mudou de verdade: quem já tinha aceitado a versão antiga precisa
    // aceitar de novo (mesma lógica do CURRENT_TERMS_VERSION, só que por
    // servidor em vez de plataforma inteira).
    if (rules !== undefined && (current ? current.rules || '' : '') !== (rules || '')) {
      await db.run('DELETE FROM server_rule_acceptances WHERE category = ?', [req.params.category]);
    }
    await db.run(
      `INSERT INTO servers (category, description, rules, icon, banner, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(category) DO UPDATE SET
         description = excluded.description,
         rules = excluded.rules,
         icon = COALESCE(excluded.icon, servers.icon),
         banner = COALESCE(excluded.banner, servers.banner),
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`,
      [
        req.params.category,
        finalDescription,
        finalRules,
        isValidServerIcon(icon) ? icon : null,
        isValidServerBanner(banner) ? banner : null,
        req.user.id,
      ]
    );
    // Remover o banner de propósito (mandou banner: null explicitamente) —
    // o COALESCE acima nunca apaga, só o dono pedindo "sem banner" apaga de
    // verdade.
    if (banner === null) {
      await db.run('UPDATE servers SET banner = NULL WHERE category = ?', [req.params.category]);
    }
    if (typeof discoverable === 'boolean') {
      await db.run('UPDATE servers SET discoverable = ? WHERE category = ?', [discoverable ? 1 : 0, req.params.category]);
    }
    // Modo de acesso do servidor (item 6 do plano): convite (padrão, como
    // sempre foi) ou senha — são mutuamente exclusivos, o dono escolhe um.
    if (access_mode === 'convite') {
      await db.run("UPDATE servers SET access_mode = 'convite', password_hash = NULL WHERE category = ?", [
        req.params.category,
      ]);
    } else if (access_mode === 'senha') {
      if (!password || String(password).length < 4 || String(password).length > 60) {
        return res.status(400).json({ error: 'Senha precisa ter entre 4 e 60 caracteres' });
      }
      const passwordHash = bcrypt.hashSync(String(password), 10);
      await db.run("UPDATE servers SET access_mode = 'senha', password_hash = ? WHERE category = ?", [
        passwordHash,
        req.params.category,
      ]);
    }
    res.json({ ok: true });
  })
);

// Regras do servidor (item pedido: "assinar regras") — se o dono escreveu
// alguma regra em servers.rules, cada membro precisa aceitar explicitamente
// antes de poder mandar mensagem nesse servidor (ver checagem no socket
// chat:message). Servidor sem rules preenchido não exige nada.
app.get(
  '/api/servers/:category/rules-status',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const server = await db.get('SELECT rules FROM servers WHERE category = ?', [req.params.category]);
    const hasRules = !!(server && server.rules && server.rules.trim());
    let accepted = true;
    if (hasRules) {
      const row = await db.get('SELECT id FROM server_rule_acceptances WHERE category = ? AND user_id = ?', [
        req.params.category,
        req.user.id,
      ]);
      accepted = !!row;
    }
    res.json({ has_rules: hasRules, accepted, rules: server ? server.rules : null });
  })
);

app.post(
  '/api/servers/:category/accept-rules',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    await db.run(
      'INSERT INTO server_rule_acceptances (id, category, user_id) VALUES (?, ?, ?) ON CONFLICT(category, user_id) DO NOTHING',
      [uuidv4(), req.params.category, req.user.id]
    );
    res.json({ ok: true });
  })
);

// ---------- MEMBROS, CARGOS E PERMISSÕES DO SERVIDOR ----------

app.get(
  '/api/servers/:category/members',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });

    const server = await db.get('SELECT owner_id FROM servers WHERE category = ?', [req.params.category]);
    const members = await db.all(
      `SELECT u.id, u.username, u.discriminator, u.username_tag, u.avatar, u.avatar_frame, u.is_admin, u.is_verified, u.verified_gold
       FROM server_members sm JOIN users u ON u.id = sm.user_id
       WHERE sm.category = ? ORDER BY u.username`,
      [req.params.category]
    );
    // "position" incluído de propósito — é o que decide qual cor "vence"
    // quando alguém tem mais de um cargo colorido, igual Discord (cargo mais
    // "alto" na hierarquia manda na cor do nome).
    const roleRows = await db.all(
      `SELECT smr.user_id, r.id as role_id, r.name, r.color, r.position
       FROM server_member_roles smr JOIN server_roles r ON r.id = smr.role_id
       WHERE smr.category = ?`,
      [req.params.category]
    );
    res.json(
      members.map((m) => ({
        ...m,
        is_owner: server && server.owner_id === m.id,
        roles: roleRows
          .filter((r) => r.user_id === m.id)
          .sort((a, b) => b.position - a.position)
          .map((r) => ({ id: r.role_id, name: r.name, color: r.color, position: r.position })),
      }))
    );
  })
);

// Adicionar alguém direto como membro (sem precisar de link de convite) —
// pra quem já gerencia membros no servidor. Não passa por senha/validade de
// convite: é uma ação explícita de quem tem permissão, não um convite público.
app.post(
  '/api/servers/:category/members',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canAdd = await hasServerPermission(req.params.category, req.user, 'kick_members');
    if (!canAdd) return res.status(403).json({ error: 'Você não tem permissão pra adicionar membros' });

    const { username } = req.body || {};
    if (!username || typeof username !== 'string') return res.status(400).json({ error: 'Usuário inválido' });
    // Aceita "nome" ou o identificador completo "@nome#1234".
    const parsedMember = parseUserTag(username);
    const target = parsedMember.discriminator
      ? await db.get('SELECT id, username FROM users WHERE username = ? AND discriminator = ?', [
          parsedMember.username,
          parsedMember.discriminator,
        ])
      : await db.get('SELECT id, username FROM users WHERE username = ?', [parsedMember.username]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });

    const alreadyMember = await isServerMember(req.params.category, target.id);
    if (alreadyMember) return res.status(409).json({ error: `${target.username} já é membro desse servidor` });

    await db.run('INSERT INTO server_members (id, category, user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      req.params.category,
      target.id,
    ]);
    triggerServerBot(req.params.category, 'boas_vindas', () => `👋 **${target.username}** acabou de entrar no servidor! Deem as boas-vindas.`);
    logAudit(req.user, 'add_member', 'server', req.params.category, { added_user_id: target.id });
    res.json({ ok: true, username: target.username });
  })
);

app.post(
  '/api/servers/:category/kick/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canKick = await hasServerPermission(req.params.category, req.user, 'kick_members');
    if (!canKick) return res.status(403).json({ error: 'Você não tem permissão pra expulsar membros' });
    const server = await db.get('SELECT owner_id FROM servers WHERE category = ?', [req.params.category]);
    if (server && server.owner_id === req.params.userId) {
      return res.status(400).json({ error: 'Não dá pra expulsar o dono do servidor' });
    }
    await db.run('DELETE FROM server_members WHERE category = ? AND user_id = ?', [req.params.category, req.params.userId]);
    await db.run('DELETE FROM server_member_roles WHERE category = ? AND user_id = ?', [
      req.params.category,
      req.params.userId,
    ]);
    logAudit(req.user, 'kick_member', 'server', req.params.category, { kicked_user_id: req.params.userId });
    res.json({ ok: true });
  })
);

app.post(
  '/api/servers/:category/leave',
  requireAuth,
  asyncHandler(async (req, res) => {
    const server = await db.get('SELECT owner_id FROM servers WHERE category = ?', [req.params.category]);
    if (server && server.owner_id === req.user.id) {
      return res.status(400).json({ error: 'O dono não pode sair do próprio servidor — exclua ou transfira antes' });
    }
    await db.run('DELETE FROM server_members WHERE category = ? AND user_id = ?', [req.params.category, req.user.id]);
    await db.run('DELETE FROM server_member_roles WHERE category = ? AND user_id = ?', [
      req.params.category,
      req.user.id,
    ]);
    res.json({ ok: true });
  })
);

// Apagar o servidor inteiro — só o dono. Some com tudo: canais (e mensagens,
// reações, restrição por cargo), membros, cargos, torneios (e inscrições,
// partidas) e eventos ligados a ele. Ação sem volta, por isso exige o nome
// do servidor digitado de novo como confirmação (checado aqui no backend).
app.delete(
  '/api/servers/:category',
  requireAuth,
  asyncHandler(async (req, res) => {
    const category = req.params.category;
    const server = await db.get('SELECT owner_id FROM servers WHERE category = ?', [category]);
    if (!server) return res.status(404).json({ error: 'Servidor não encontrado' });
    if (server.owner_id !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({ error: 'Só o dono pode apagar o servidor' });
    }
    const { confirmName } = req.body || {};
    if (confirmName !== category) {
      return res.status(400).json({ error: 'Digite o nome do servidor certinho pra confirmar' });
    }

    const channels = await db.all('SELECT id FROM channels WHERE category = ?', [category]);
    for (const ch of channels) {
      const messageIds = (await db.all('SELECT id FROM messages WHERE channel_id = ?', [ch.id])).map((m) => m.id);
      for (const msgId of messageIds) {
        await db.run('DELETE FROM message_reactions WHERE message_id = ?', [msgId]);
      }
      await db.run('DELETE FROM messages WHERE channel_id = ?', [ch.id]);
      await db.run('DELETE FROM channel_role_access WHERE channel_id = ?', [ch.id]);
    }
    await db.run('DELETE FROM channels WHERE category = ?', [category]);

    const tournaments = await db.all('SELECT id FROM tournaments WHERE category = ?', [category]);
    for (const t of tournaments) {
      await db.run('DELETE FROM tournament_registrations WHERE tournament_id = ?', [t.id]);
      await db.run('DELETE FROM tournament_matches WHERE tournament_id = ?', [t.id]);
    }
    await db.run('DELETE FROM tournaments WHERE category = ?', [category]);

    await db.run('DELETE FROM server_member_roles WHERE category = ?', [category]);
    await db.run('DELETE FROM server_roles WHERE category = ?', [category]);
    await db.run('DELETE FROM server_members WHERE category = ?', [category]);
    await db.run('DELETE FROM events WHERE category = ?', [category]);
    await db.run('DELETE FROM servers WHERE category = ?', [category]);

    logAudit(req.user, 'delete_server', 'server', category, {});
    io.to('server:' + category).emit('server:deleted', { category });
    res.json({ ok: true });
  })
);

app.get(
  '/api/servers/:category/roles',
  requireAuth,
  asyncHandler(async (req, res) => {
    const isMember = await isServerMember(req.params.category, req.user.id);
    if (!isMember && !req.user.is_admin) return res.status(403).json({ error: 'Você não é membro desse servidor' });
    const roles = await db.all('SELECT * FROM server_roles WHERE category = ? ORDER BY position DESC, created_at', [
      req.params.category,
    ]);
    res.json({
      permissions_catalog: SERVER_PERMISSIONS,
      roles: roles.map((r) => ({ ...r, permissions: JSON.parse(r.permissions || '[]') })),
    });
  })
);

app.post(
  '/api/servers/:category/roles',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_roles');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar cargos' });
    const { name, color, permissions } = req.body || {};
    if (!name || typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 30) {
      return res.status(400).json({ error: 'Nome do cargo precisa ter 2-30 caracteres' });
    }
    const cleanColor = typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color : '#99aab5';
    const cleanPermissions = Array.isArray(permissions) ? permissions.filter((p) => SERVER_PERMISSION_KEYS.includes(p)) : [];
    const id = uuidv4();
    await db.run('INSERT INTO server_roles (id, category, name, color, permissions) VALUES (?, ?, ?, ?, ?)', [
      id,
      req.params.category,
      name.trim(),
      cleanColor,
      JSON.stringify(cleanPermissions),
    ]);
    res.json({ id, name: name.trim(), color: cleanColor, permissions: cleanPermissions });
  })
);

app.patch(
  '/api/servers/:category/roles/:roleId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_roles');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar cargos' });
    const { name, color, permissions } = req.body || {};
    const role = await db.get('SELECT * FROM server_roles WHERE id = ? AND category = ?', [
      req.params.roleId,
      req.params.category,
    ]);
    if (!role) return res.status(404).json({ error: 'Cargo não encontrado' });

    const cleanName = name && name.trim().length >= 2 && name.trim().length <= 30 ? name.trim() : role.name;
    const cleanColor = typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color) ? color : role.color;
    const cleanPermissions = Array.isArray(permissions)
      ? permissions.filter((p) => SERVER_PERMISSION_KEYS.includes(p))
      : JSON.parse(role.permissions || '[]');

    await db.run('UPDATE server_roles SET name = ?, color = ?, permissions = ? WHERE id = ?', [
      cleanName,
      cleanColor,
      JSON.stringify(cleanPermissions),
      req.params.roleId,
    ]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/servers/:category/roles/:roleId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_roles');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar cargos' });
    await db.run('DELETE FROM server_roles WHERE id = ? AND category = ?', [req.params.roleId, req.params.category]);
    await db.run('DELETE FROM server_member_roles WHERE role_id = ?', [req.params.roleId]);
    res.json({ ok: true });
  })
);

// Atribuir ou remover um cargo de um membro.
app.post(
  '/api/servers/:category/members/:userId/roles',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = await hasServerPermission(req.params.category, req.user, 'manage_roles');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra gerenciar cargos' });
    const { roleId, action } = req.body || {};
    if (!roleId || !['add', 'remove'].includes(action)) {
      return res.status(400).json({ error: 'Dados inválidos' });
    }
    if (action === 'add') {
      await db.run('INSERT OR IGNORE INTO server_member_roles (id, category, user_id, role_id) VALUES (?, ?, ?, ?)', [
        uuidv4(),
        req.params.category,
        req.params.userId,
        roleId,
      ]);
    } else {
      await db.run('DELETE FROM server_member_roles WHERE category = ? AND user_id = ? AND role_id = ?', [
        req.params.category,
        req.params.userId,
        roleId,
      ]);
    }
    res.json({ ok: true });
  })
);

// ---------- AMIZADES ----------

app.get(
  '/api/friends',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT f.id, f.status, f.requested_by, f.created_at,
              CASE WHEN f.user_a = ? THEN f.user_b ELSE f.user_a END as other_id
       FROM friendships f
       WHERE f.user_a = ? OR f.user_b = ?`,
      [req.user.id, req.user.id, req.user.id]
    );
    if (rows.length === 0) return res.json({ friends: [], incoming: [], outgoing: [] });

    const otherIds = rows.map((r) => r.other_id);
    const placeholders = otherIds.map(() => '?').join(',');
    const users = await db.all(
      `SELECT id, username, discriminator, username_tag, avatar, avatar_frame, status_message, is_admin, is_verified, verified_gold FROM users WHERE id IN (${placeholders})`,
      otherIds
    );
    const usersMap = {};
    users.forEach((u) => (usersMap[u.id] = u));

    const friends = [];
    const incoming = [];
    const outgoing = [];
    rows.forEach((r) => {
      const entry = { friendship_id: r.id, user: usersMap[r.other_id], created_at: r.created_at };
      if (r.status === 'accepted') friends.push(entry);
      else if (r.requested_by === req.user.id) outgoing.push(entry);
      else incoming.push(entry);
    });
    res.json({ friends, incoming, outgoing });
  })
);

app.post(
  '/api/friends/request',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { username } = req.body || {};
    if (!username || typeof username !== 'string') return res.status(400).json({ error: 'Usuário inválido' });
    // Aceita tanto "Renato" (nome só) quanto "@Renato#4827" / "Renato#4827"
    // (identificador completo) — item "Amigos" do sistema de hashtag.
    const parsed = parseUserTag(username);
    const target = parsed.discriminator
      ? await db.get('SELECT id FROM users WHERE username = ? AND discriminator = ?', [
          parsed.username,
          parsed.discriminator,
        ])
      : await db.get('SELECT id FROM users WHERE username = ?', [parsed.username]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
    if (target.id === req.user.id) return res.status(400).json({ error: 'Você não pode adicionar a si mesmo' });

    const blockedEitherWay = await db.get(
      'SELECT id FROM blocked_users WHERE (user_id = ? AND blocked_user_id = ?) OR (user_id = ? AND blocked_user_id = ?)',
      [req.user.id, target.id, target.id, req.user.id]
    );
    if (blockedEitherWay) return res.status(403).json({ error: 'Não é possível enviar esse pedido de amizade' });

    const [userA, userB] = [req.user.id, target.id].sort();
    const existing = await db.get('SELECT id, status FROM friendships WHERE user_a = ? AND user_b = ?', [userA, userB]);
    if (existing) {
      return res.status(409).json({ error: existing.status === 'accepted' ? 'Vocês já são amigos' : 'Já existe um pedido pendente' });
    }
    const id = uuidv4();
    await db.run('INSERT INTO friendships (id, user_a, user_b, status, requested_by) VALUES (?, ?, ?, ?, ?)', [
      id,
      userA,
      userB,
      'pending',
      req.user.id,
    ]);
    res.json({ id, status: 'pending' });
  })
);

app.post(
  '/api/friends/:id/accept',
  requireAuth,
  asyncHandler(async (req, res) => {
    const friendship = await db.get('SELECT * FROM friendships WHERE id = ?', [req.params.id]);
    if (!friendship || (friendship.user_a !== req.user.id && friendship.user_b !== req.user.id)) {
      return res.status(404).json({ error: 'Pedido não encontrado' });
    }
    if (friendship.requested_by === req.user.id) {
      return res.status(400).json({ error: 'Você não pode aceitar seu próprio pedido' });
    }
    await db.run("UPDATE friendships SET status = 'accepted' WHERE id = ?", [req.params.id]);
    res.json({ ok: true });
  })
);

// Cobre recusar um pedido pendente, cancelar um pedido enviado, ou desfazer
// uma amizade já aceita — as três ações são só "apagar essa linha".
app.delete(
  '/api/friends/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const friendship = await db.get('SELECT * FROM friendships WHERE id = ?', [req.params.id]);
    if (!friendship || (friendship.user_a !== req.user.id && friendship.user_b !== req.user.id)) {
      return res.status(404).json({ error: 'Não encontrado' });
    }
    await db.run('DELETE FROM friendships WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

// ---------- MENSAGENS DIRETAS (DM) ----------
// Reaproveita 100% a infraestrutura de chat/voz já existente (tabela
// messages, socket chat:message, rtc:join) — o "channel_id" de uma DM é só
// um id determinístico calculado a partir dos dois usuários, então tudo que
// já funciona pra canais de servidor funciona pra DM sem mudar nada.
function dmChannelId(a, b) {
  return 'dm::' + [a, b].sort().join('::');
}

// Interpreta um identificador estilo Discord "@Username#1234" ou
// "Username#1234" digitado pela pessoa — separa o nome da hashtag de 4
// dígitos. Se não tiver "#" (ou o que vem depois não for 4 dígitos), trata
// ECA Digital (Lei 15.211/25) — idade calculada a partir da data de
// nascimento salva no cadastro. Usada tanto pra validar o cadastro quanto
// pra sinalizar contas de menores (aviso pro próprio usuário + painel admin).
function ageFromBirthDate(birthDateStr) {
  if (!birthDateStr) return null;
  const birth = new Date(birthDateStr + 'T00:00:00Z');
  if (isNaN(birth.getTime())) return null;
  return (Date.now() - birth.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
}
function isMinorAccount(birthDateStr) {
  const age = ageFromBirthDate(birthDateStr);
  return age !== null && age < 18;
}

// tudo como nome puro (discriminator null), pra continuar funcionando a
// busca antiga por nome parcial.
function parseUserTag(raw) {
  const trimmed = String(raw || '').trim().replace(/^@/, '');
  const hashIndex = trimmed.lastIndexOf('#');
  if (hashIndex > 0) {
    const tail = trimmed.slice(hashIndex + 1);
    if (/^\d{1,4}$/.test(tail)) {
      return { username: trimmed.slice(0, hashIndex), discriminator: tail.padStart(4, '0') };
    }
  }
  return { username: trimmed, discriminator: null };
}

app.get(
  '/api/dm/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const targetId = req.params.userId;
    if (targetId === req.user.id) return res.status(400).json({ error: 'Não dá pra mandar mensagem pra você mesmo' });

    const blockedEitherWay = await db.get(
      'SELECT id FROM blocked_users WHERE (user_id = ? AND blocked_user_id = ?) OR (user_id = ? AND blocked_user_id = ?)',
      [req.user.id, targetId, targetId, req.user.id]
    );
    if (blockedEitherWay) return res.status(403).json({ error: 'Não é possível conversar com esse usuário' });

    // Amigos ou gente do MESMO servidor abre a conversa direto, como sempre.
    // Sem nenhum dos dois, antes isso era bloqueado com erro — agora vira um
    // PEDIDO DE MENSAGEM (igual Instagram/Messenger): o canal é criado do
    // mesmo jeito e quem mandou já pode escrever, mas fica pendente até a
    // outra pessoa aceitar ou recusar (ver /accept e /decline abaixo).
    let requiresRequest = false;
    if (targetId !== AI_BOT_USER_ID) {
      const [a, b] = [req.user.id, targetId].sort();
      const friendship = await db.get(
        "SELECT id FROM friendships WHERE user_a = ? AND user_b = ? AND status = 'accepted'",
        [a, b]
      );
      const sharedServer = friendship
        ? null
        : await db.get(
            `SELECT sm1.category FROM server_members sm1
             JOIN server_members sm2 ON sm2.category = sm1.category
             WHERE sm1.user_id = ? AND sm2.user_id = ? LIMIT 1`,
            [req.user.id, targetId]
          );
      requiresRequest = !friendship && !sharedServer;
    }

    const target = await db.get(
      'SELECT id, username, discriminator, username_tag, avatar, avatar_frame, is_admin, is_verified, verified_gold FROM users WHERE id = ?',
      [targetId]
    );
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });

    const id = dmChannelId(req.user.id, targetId);
    const [userA, userB] = [req.user.id, targetId].sort();
    // Só marca como pedido pendente se o canal está sendo CRIADO agora — se
    // já existia (conversa antiga, ou já tinha sido aceita antes), o INSERT
    // OR IGNORE não faz nada e o status atual do canal continua o que era.
    await db.run(
      'INSERT OR IGNORE INTO dm_channels (id, user_a, user_b, status, requested_by) VALUES (?, ?, ?, ?, ?)',
      [id, userA, userB, requiresRequest ? 'pending' : 'active', requiresRequest ? req.user.id : null]
    );

    const channelRow = await db.get('SELECT status, requested_by FROM dm_channels WHERE id = ?', [id]);
    res.json({
      channel_id: id,
      other_user: target,
      status: channelRow ? channelRow.status : 'active',
      requested_by: channelRow ? channelRow.requested_by : null,
    });
  })
);

// Aceita um pedido de mensagem — só quem RECEBEU o pedido pode aceitar (não
// quem mandou). Depois disso a conversa vira normal, sem nenhuma restrição.
app.post(
  '/api/dm/:channelId/accept',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await db.get('SELECT * FROM dm_channels WHERE id = ?', [req.params.channelId]);
    if (!row || (row.user_a !== req.user.id && row.user_b !== req.user.id)) {
      return res.status(404).json({ error: 'Conversa não encontrada' });
    }
    if (row.status !== 'pending') return res.json({ ok: true, status: row.status });
    if (row.requested_by === req.user.id) {
      return res.status(403).json({ error: 'Quem pediu não pode aceitar o próprio pedido' });
    }
    await db.run("UPDATE dm_channels SET status = 'active' WHERE id = ?", [req.params.channelId]);
    res.json({ ok: true, status: 'active' });
  })
);

// Recusa um pedido de mensagem — some da lista de conversas de quem recusou
// (o canal continua existindo pra não perder o histórico, mas oculto pra
// essa pessoa, igual "ocultar conversa" já funciona pra DM normal).
app.post(
  '/api/dm/:channelId/decline',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await db.get('SELECT * FROM dm_channels WHERE id = ?', [req.params.channelId]);
    if (!row || (row.user_a !== req.user.id && row.user_b !== req.user.id)) {
      return res.status(404).json({ error: 'Conversa não encontrada' });
    }
    if (row.requested_by === req.user.id) {
      return res.status(403).json({ error: 'Quem pediu não pode recusar o próprio pedido' });
    }
    const column = row.user_a === req.user.id ? 'hidden_for_a' : 'hidden_for_b';
    await db.run(`UPDATE dm_channels SET status = 'declined', ${column} = datetime('now') WHERE id = ?`, [
      req.params.channelId,
    ]);
    res.json({ ok: true, status: 'declined' });
  })
);

// Lista minhas conversas diretas (última mensagem, contador de não lidas,
// escondendo as que eu ocultei — item 3/6/7 da auditoria: "contador de
// mensagens não lidas" e "apagar/ocultar conversa pra mim mesmo").
app.get(
  '/api/dm',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all('SELECT * FROM dm_channels WHERE user_a = ? OR user_b = ?', [req.user.id, req.user.id]);
    const results = [];
    for (const row of rows) {
      const otherId = row.user_a === req.user.id ? row.user_b : row.user_a;
      const iAmA = row.user_a === req.user.id;
      const hiddenAt = iAmA ? row.hidden_for_a : row.hidden_for_b;

      const other = await db.get(
        'SELECT id, username, discriminator, username_tag, avatar, avatar_frame, is_admin, is_verified, verified_gold FROM users WHERE id = ?',
        [otherId]
      );
      if (!other) continue;
      const lastMsg = await db.get(
        'SELECT content, attachment, created_at FROM messages WHERE channel_id = ? AND deleted = 0 ORDER BY created_at DESC LIMIT 1',
        [row.id]
      );
      // Ocultei essa conversa — some da lista, A NÃO SER que tenha chegado
      // mensagem nova depois que eu ocultei (aí ela "reabre" sozinha,
      // igual "Fechar DM" do Discord, que reaparece se a pessoa escrever de novo).
      if (hiddenAt && (!lastMsg || lastMsg.created_at <= hiddenAt)) continue;

      const readRow = await db.get('SELECT last_read_at FROM channel_reads WHERE channel_id = ? AND user_id = ?', [
        row.id,
        req.user.id,
      ]);
      const unreadRow = await db.get(
        `SELECT COUNT(*) as c FROM messages
         WHERE channel_id = ? AND deleted = 0 AND user_id != ?
         ${readRow ? 'AND created_at > ?' : ''}`,
        readRow ? [row.id, req.user.id, readRow.last_read_at] : [row.id, req.user.id]
      );

      results.push({
        channel_id: row.id,
        other_user: other,
        last_message: lastMsg || null,
        unread_count: Number(unreadRow.c),
        status: row.status || 'active',
        // pra o front saber se É a pessoa que precisa aceitar/recusar (quem
        // pediu vê como "aguardando", quem recebeu vê os botões de ação).
        is_pending_for_me: row.status === 'pending' && row.requested_by !== req.user.id,
      });
    }
    results.sort((x, y) => {
      const tx = x.last_message ? x.last_message.created_at : '';
      const ty = y.last_message ? y.last_message.created_at : '';
      return ty.localeCompare(tx);
    });
    res.json(results);
  })
);

// Marca uma conversa (DM ou canal) como lida até agora — zera o contador de
// não lidas pra quem chamou. Chamado sempre que a pessoa abre a conversa.
app.post(
  '/api/channels/:id/read',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run(
      `INSERT INTO channel_reads (channel_id, user_id, last_read_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(channel_id, user_id) DO UPDATE SET last_read_at = excluded.last_read_at`,
      [req.params.id, req.user.id]
    );
    res.json({ ok: true });
  })
);

// "Apagar conversa" só pro meu lado — a outra pessoa continua vendo
// normalmente, e se ela mandar mensagem nova a conversa reaparece pra mim.
app.delete(
  '/api/dm/:channelId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await db.get('SELECT * FROM dm_channels WHERE id = ?', [req.params.channelId]);
    if (!row || (row.user_a !== req.user.id && row.user_b !== req.user.id)) {
      return res.status(404).json({ error: 'Conversa não encontrada' });
    }
    const column = row.user_a === req.user.id ? 'hidden_for_a' : 'hidden_for_b';
    await db.run(`UPDATE dm_channels SET ${column} = datetime('now') WHERE id = ?`, [req.params.channelId]);
    res.json({ ok: true });
  })
);

// ---------- ASSISTENTE DE IA (bot que responde nas DMs com ele) ----------

async function postAiMessage(channelId, content) {
  const id = uuidv4();
  await db.run('INSERT INTO messages (id, channel_id, user_id, username, content) VALUES (?, ?, ?, ?, ?)', [
    id,
    channelId,
    AI_BOT_USER_ID,
    AI_BOT_USERNAME,
    content,
  ]);
  io.to(channelId).emit('chat:message', {
    id,
    channel_id: channelId,
    user_id: AI_BOT_USER_ID,
    username: AI_BOT_USERNAME,
    content,
    created_at: new Date().toISOString(),
  });
}

// ---------- FERRAMENTAS QUE A IA PODE EXECUTAR DE VERDADE ----------
// Duas camadas de segurança, sempre baseadas no usuário REAL da sessão
// autenticada (nunca em nada que o texto da conversa afirme sobre si mesmo):
//   1) Ferramentas de admin (banir, desbanir, limpar sala) só entram na lista
//      oferecida ao modelo quando user.is_admin é true — e são revalidadas de
//      novo dentro de executeAiTool antes de rodar, por segurança extra.
//   2) Ações destrutivas (banir e limpar sala) nunca executam na hora: ficam
//      "pendentes" até a pessoa confirmar explicitamente com "sim"/"confirmo"
//      na mensagem seguinte. Isso é tratado com regex direto, sem depender do
//      modelo reinterpretar a confirmação certo.
const pendingAiActions = new Map(); // userId -> { type, params, createdAt }
const PENDING_ACTION_TTL_MS = 5 * 60 * 1000;
const DESTRUCTIVE_AI_TOOLS = new Set(['ban_user', 'clear_channel', 'kick_member']);

const AI_SELF_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'set_status_message',
      description: 'Muda o status "jogando/fazendo" do próprio usuário que está conversando agora.',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', description: 'Novo texto de status, até 60 caracteres. Vazio pra remover.' },
        },
        required: ['status'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'join_server_by_invite',
      description: 'Entra em um servidor usando um código de convite que a pessoa forneceu na conversa.',
      parameters: {
        type: 'object',
        properties: { invite_code: { type: 'string', description: 'O código de convite' } },
        required: ['invite_code'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_server',
      description: 'Cria um novo servidor com um canal de texto padrão chamado "geral", com quem pediu como dono.',
      parameters: {
        type: 'object',
        properties: { name: { type: 'string', description: 'Nome do novo servidor, 2 a 40 caracteres' } },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_my_rewards',
      description: 'Consulta a sequência de dias, pontos e recompensas já desbloqueadas de quem está conversando.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_lfg_post',
      description: 'Publica um post de "procurando jogadores" (LFG) em nome de quem está conversando.',
      parameters: {
        type: 'object',
        properties: {
          game: { type: 'string', description: 'Nome do jogo' },
          players_needed: { type: 'number', description: 'Quantos jogadores procura' },
          region: { type: 'string' },
          role: { type: 'string', description: 'Função procurada (ex: suporte, IGL)' },
        },
        required: ['game'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_event',
      description: 'Cria um evento comunitário ou competitivo em nome de quem está conversando.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          game: { type: 'string' },
          event_date: { type: 'string', description: 'Data no formato AAAA-MM-DD' },
          description: { type: 'string' },
        },
        required: ['name'],
      },
    },
  },
];

const AI_ADMIN_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'ban_user',
      description:
        'Bane um usuário do site inteiro. Só para administradores. É uma ação séria: sempre peça confirmação antes.',
      parameters: {
        type: 'object',
        properties: {
          username: { type: 'string', description: 'Nome de usuário exato a banir' },
          reason: { type: 'string', description: 'Motivo do banimento' },
        },
        required: ['username'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'unban_user',
      description: 'Remove o banimento de um usuário. Só para administradores.',
      parameters: {
        type: 'object',
        properties: { username: { type: 'string' } },
        required: ['username'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clear_channel',
      description:
        'Apaga todas as mensagens de uma sala/canal. Só para administradores. É irreversível: sempre peça confirmação antes.',
      parameters: {
        type: 'object',
        properties: { channel_name: { type: 'string', description: 'Nome do canal/sala a limpar' } },
        required: ['channel_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'kick_member',
      description:
        'Expulsa um membro de um servidor específico (a pessoa pode voltar com um convite novo). Só para administradores. Sempre peça confirmação antes.',
      parameters: {
        type: 'object',
        properties: {
          server_name: { type: 'string', description: 'Nome do servidor (categoria)' },
          username: { type: 'string', description: 'Nome de usuário exato a expulsar' },
        },
        required: ['server_name', 'username'],
      },
    },
  },
];

function isAffirmative(text) {
  return /^(sim|s|confirmo|confirmar|pode|isso mesmo|manda ver|ok|beleza|confirma)\b/i.test((text || '').trim());
}
function isNegative(text) {
  return /^(n[ãa]o|nao|cancela|cancelar|deixa (pra lá|pra la|quieto)|para)\b/i.test((text || '').trim());
}

// Executa de fato a ação. Revalida permissão de admin aqui dentro também —
// nunca confia só no fato de a ferramenta ter sido oferecida ao modelo.
async function executeAiTool(name, args, user) {
  switch (name) {
    case 'set_status_message': {
      const status = String(args.status || '').slice(0, 60).trim();
      await db.run('UPDATE users SET status_message = ? WHERE id = ?', [status || null, user.id]);
      return status ? `Prontinho, seu status agora é "${status}".` : 'Status removido.';
    }
    case 'join_server_by_invite': {
      const code = String(args.invite_code || '').trim();
      const server = await db.get('SELECT category FROM servers WHERE invite_code = ?', [code]);
      if (!server) return 'Esse código de convite não é válido.';
      const joinResult = await db.run('INSERT OR IGNORE INTO server_members (id, category, user_id) VALUES (?, ?, ?)', [
        uuidv4(),
        server.category,
        user.id,
      ]);
      if (joinResult.changes > 0) {
        triggerServerBot(server.category, 'boas_vindas', () => `👋 **${user.username}** acabou de entrar no servidor! Deem as boas-vindas.`);
      }
      return `Você entrou no servidor "${server.category}"!`;
    }
    case 'create_server': {
      const name = String(args.name || '').trim().slice(0, 40);
      if (name.length < 2) return 'O nome do servidor precisa ter pelo menos 2 caracteres.';
      const existing = await db.get('SELECT category FROM servers WHERE category = ?', [name]);
      if (existing) return `Já existe um servidor chamado "${name}" — escolhe outro nome.`;
      const inviteCode = generateInviteCode();
      await db.run(
        "INSERT INTO servers (category, owner_id, invite_code, updated_by, updated_at) VALUES (?, ?, ?, ?, datetime('now'))",
        [name, user.id, inviteCode, user.id]
      );
      await db.run('INSERT INTO server_members (id, category, user_id) VALUES (?, ?, ?)', [uuidv4(), name, user.id]);
      await db.run('INSERT INTO channels (id, name, category, type, created_by) VALUES (?, ?, ?, ?, ?)', [
        uuidv4(),
        'geral',
        name,
        'texto',
        user.id,
      ]);
      return `Servidor "${name}" criado! Você já entrou automaticamente, com um canal #geral.`;
    }
    case 'get_my_rewards': {
      const countRow = await db.get('SELECT COUNT(*) as c FROM user_rewards WHERE user_id = ?', [user.id]);
      return `Sequência atual: ${user.login_streak || 0} dia(s) (recorde: ${user.longest_streak || 0}). Pontos: ${
        user.points || 0
      }. Recompensas desbloqueadas: ${Number(countRow.c)}.`;
    }
    case 'create_lfg_post': {
      const game = String(args.game || '').trim().slice(0, 60);
      if (!game) return 'Preciso saber qual jogo pra publicar o post.';
      const id = uuidv4();
      await db.run(
        `INSERT INTO lfg_posts (id, user_id, game, players_needed, region, role, mic_required)
         VALUES (?, ?, ?, ?, ?, ?, 'opcional')`,
        [id, user.id, game, Math.max(1, Math.min(20, parseInt(args.players_needed, 10) || 1)), args.region || null, args.role || null]
      );
      return `Post de LFG publicado pra "${game}"! Já aparece no 🎯 Jogar pra outros jogadores verem.`;
    }
    case 'create_event': {
      const name = String(args.name || '').trim().slice(0, 100);
      if (!name) return 'Preciso de um nome pra criar o evento.';
      const id = uuidv4();
      await db.run(
        'INSERT INTO events (id, name, game, description, event_date, created_by) VALUES (?, ?, ?, ?, ?, ?)',
        [id, name, (args.game || '').slice(0, 60), (args.description || '').slice(0, 500), args.event_date || null, user.id]
      );
      createFeedPost(user, 'event', `criou o evento "${name}"`, 'event', id);
      return `Evento "${name}" criado! Já aparece na aba de Eventos.`;
    }
    case 'ban_user': {
      if (!user.is_admin) return 'Você precisa ser administrador do site pra fazer isso.';
      const target = await db.get('SELECT id, username FROM users WHERE username = ?', [
        String(args.username || '').trim(),
      ]);
      if (!target) return `Não encontrei ninguém com o nome "${args.username}".`;
      await db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [target.id]);
      postSystemMessage(WELCOME_CHANNEL_ID, `🔨 ${target.username} foi banido(a) por um moderador.`);
      return `${target.username} foi banido(a).`;
    }
    case 'unban_user': {
      if (!user.is_admin) return 'Você precisa ser administrador do site pra fazer isso.';
      const target = await db.get('SELECT id, username FROM users WHERE username = ?', [
        String(args.username || '').trim(),
      ]);
      if (!target) return `Não encontrei ninguém com o nome "${args.username}".`;
      await db.run('UPDATE users SET is_banned = 0 WHERE id = ?', [target.id]);
      return `${target.username} foi desbanido(a).`;
    }
    case 'clear_channel': {
      if (!user.is_admin) return 'Você precisa ser administrador do site pra fazer isso.';
      const channelName = String(args.channel_name || '').trim();
      const matches = await db.all('SELECT id, name, category FROM channels WHERE name = ?', [channelName]);
      if (matches.length === 0) return `Não encontrei nenhuma sala chamada "${channelName}".`;
      if (matches.length > 1) {
        return `Tem mais de uma sala "${channelName}" (nos servidores: ${matches
          .map((m) => m.category)
          .join(', ')}). Me diz o nome do servidor também.`;
      }
      const channel = matches[0];
      await db.run('UPDATE messages SET deleted = 1 WHERE channel_id = ?', [channel.id]);
      io.to(channel.id).emit('chat:cleared', { channel_id: channel.id });
      return `Conversa da sala "${channel.name}" foi limpa.`;
    }
    case 'kick_member': {
      if (!user.is_admin) return 'Você precisa ser administrador do site pra fazer isso.';
      const serverName = String(args.server_name || '').trim();
      const server = await db.get('SELECT category, owner_id FROM servers WHERE category = ?', [serverName]);
      if (!server) return `Não encontrei nenhum servidor chamado "${serverName}".`;
      const target = await db.get('SELECT id, username FROM users WHERE username = ?', [
        String(args.username || '').trim(),
      ]);
      if (!target) return `Não encontrei ninguém com o nome "${args.username}".`;
      if (server.owner_id === target.id) return 'Não dá pra expulsar o dono do servidor.';
      await db.run('DELETE FROM server_members WHERE category = ? AND user_id = ?', [server.category, target.id]);
      await db.run('DELETE FROM server_member_roles WHERE category = ? AND user_id = ?', [
        server.category,
        target.id,
      ]);
      return `${target.username} foi expulso(a) do servidor "${server.category}".`;
    }
    default:
      return 'Não sei fazer isso ainda.';
  }
}

function describeActionForConfirmation(name, args) {
  if (name === 'ban_user') {
    return `banir o usuário **${args.username}**${args.reason ? ` (motivo: ${args.reason})` : ''}`;
  }
  if (name === 'clear_channel') {
    return `apagar TODAS as mensagens da sala **${args.channel_name}**`;
  }
  if (name === 'kick_member') {
    return `expulsar **${args.username}** do servidor **${args.server_name}**`;
  }
  return 'fazer essa ação';
}

async function triggerAiReply(channelId, user) {
  // Mostra "NEXT GAME IA está digitando..." enquanto ela processa — reusa o
  // mesmo indicador de digitação que já existe pra pessoas de verdade (só
  // que emitido pelo servidor, já que o bot não tem socket próprio de
  // cliente). Sempre desliga no fim (finally), mesmo se der erro no meio.
  io.to(channelId).emit('typing:update', { userId: AI_BOT_USER_ID, username: AI_BOT_USERNAME, typing: true });
  try {
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      await postAiMessage(
        channelId,
        'Ainda não fui configurado! Peça pro administrador do site adicionar a variável de ambiente GROQ_API_KEY nas configurações do servidor (veja o DEPLOY.md — é grátis, sem cartão).'
      );
      return;
    }

    // Se há uma ação pendente de confirmação pra essa pessoa, trata a
    // resposta diretamente por regex — mais confiável do que depender do
    // modelo reinterpretar um "sim" solto numa nova chamada de API.
    const pending = pendingAiActions.get(user.id);
    if (pending && Date.now() - pending.createdAt < PENDING_ACTION_TTL_MS) {
      const lastMsg = await db.get(
        'SELECT content FROM messages WHERE channel_id = ? AND user_id = ? AND deleted = 0 ORDER BY created_at DESC LIMIT 1',
        [channelId, user.id]
      );
      const text = (lastMsg && lastMsg.content) || '';
      if (isAffirmative(text)) {
        pendingAiActions.delete(user.id);
        const resultMsg = await executeAiTool(pending.type, pending.params, user);
        await postAiMessage(channelId, resultMsg);
        return;
      }
      if (isNegative(text)) {
        pendingAiActions.delete(user.id);
        await postAiMessage(channelId, 'Ok, cancelado.');
        return;
      }
      // Nem confirmou nem cancelou claramente — deixa a ação pendente
      // expirar sozinha (5 min) e segue com uma resposta normal abaixo.
    } else if (pending) {
      pendingAiActions.delete(user.id); // expirou
    }

    // Pega as últimas mensagens da conversa como contexto (janela pequena,
    // pra manter dentro do limite gratuito e a resposta rápida).
    const history = await db.all(
      'SELECT user_id, content FROM messages WHERE channel_id = ? AND deleted = 0 ORDER BY created_at DESC LIMIT 12',
      [channelId]
    );
    const conversation = history
      .reverse()
      .filter((m) => m.content && m.content.trim())
      .map((m) => ({ role: m.user_id === AI_BOT_USER_ID ? 'assistant' : 'user', content: m.content }));
    if (conversation.length === 0) return;

    // API da Groq — compatível com o formato da OpenAI (chat completions),
    // incluindo tool/function calling. Gratuita sem cartão de crédito, com
    // limite de mensagens por minuto/dia.
    const model = process.env.GROQ_MODEL || 'openai/gpt-oss-20b';
    const tools = user.is_admin ? [...AI_SELF_TOOLS, ...AI_ADMIN_TOOLS] : AI_SELF_TOOLS;
    const systemMessage = {
      role: 'system',
      content:
        'Você é o assistente de IA do NEXT GAME, uma plataforma de chat e voz pra gamers e equipes de trabalho. ' +
        'Responda sempre em português do Brasil, de forma curta, direta e simpática. Pode ajudar com dúvidas ' +
        'gerais, dicas de jogos, produtividade, ou sobre como usar a própria plataforma. ' +
        'Você também tem ferramentas reais que executam ações na conta de quem está falando com você — use-as ' +
        'quando a pessoa pedir algo que uma delas resolve, em vez de só explicar como fazer manualmente. Nunca ' +
        'diga que fez algo sem realmente ter chamado a ferramenta correspondente.' +
        (user.is_admin
          ? ' Essa pessoa é administradora do site, então também tem ferramentas de moderação (banir usuário, ' +
            'limpar sala) — são ações sérias e irreversíveis, sempre chame a ferramenta pedindo confirmação em ' +
            'vez de executar sem avisar.'
          : ''),
    };

    const apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + apiKey,
      },
      body: JSON.stringify({
        model,
        max_tokens: 500,
        messages: [systemMessage, ...conversation],
        tools,
        tool_choice: 'auto',
      }),
    });

    if (!apiRes.ok) {
      const errText = await apiRes.text();
      console.error('Erro na API da Groq:', apiRes.status, errText);
      const friendly =
        apiRes.status === 429
          ? 'Bati no limite de mensagens gratuitas por agora — tenta de novo daqui a pouco.'
          : 'Deu um erro aqui do meu lado tentando responder. Tenta de novo daqui a pouco?';
      await postAiMessage(channelId, friendly);
      return;
    }

    const data = await apiRes.json();
    const message = data.choices && data.choices[0] && data.choices[0].message;
    if (!message) {
      await postAiMessage(channelId, 'Não consegui pensar em uma resposta agora — tenta reformular a pergunta?');
      return;
    }

    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      for (const call of message.tool_calls) {
        const name = call.function && call.function.name;
        let args = {};
        try {
          args = JSON.parse((call.function && call.function.arguments) || '{}');
        } catch (_) {
          args = {};
        }

        // Defesa extra: mesmo que o modelo tente, ferramentas de admin nunca
        // executam pra quem não é admin de verdade na sessão real.
        const isAdminTool = AI_ADMIN_TOOLS.some((t) => t.function.name === name);
        if (isAdminTool && !user.is_admin) {
          await postAiMessage(channelId, 'Você precisa ser administrador do site pra isso.');
          continue;
        }

        if (DESTRUCTIVE_AI_TOOLS.has(name)) {
          pendingAiActions.set(user.id, { type: name, params: args, createdAt: Date.now() });
          await postAiMessage(
            channelId,
            `⚠️ Confirma que quer ${describeActionForConfirmation(
              name,
              args
            )}? Essa ação não pode ser desfeita. Responda **sim** pra confirmar ou **não** pra cancelar.`
          );
          continue;
        }

        const resultMsg = await executeAiTool(name, args, user);
        await postAiMessage(channelId, resultMsg);
      }
      return;
    }

    const reply = (message.content || '').trim() || 'Não consegui pensar em uma resposta agora — tenta reformular a pergunta?';
    await postAiMessage(channelId, reply);
  } catch (err) {
    console.error('Erro ao chamar a IA:', err);
    await postAiMessage(channelId, 'Deu um erro aqui do meu lado. Tenta de novo?');
  } finally {
    io.to(channelId).emit('typing:update', { userId: AI_BOT_USER_ID, username: AI_BOT_USERNAME, typing: false });
  }
}

// ---------- MODERAÇÃO DE TELA COMPARTILHADA (câmera adicional de segurança) ----------
// IMPORTANTE: isso usa um modelo de visão de propósito geral (Groq) pra dar
// uma camada A MAIS de segurança sobre transmissões — NÃO é, e não deve ser
// tratado como, um substituto de serviços especializados de detecção de CSAM
// (PhotoDNA/Thorn), que comparam contra bancos de hashes conhecidos em vez de
// "olhar e julgar" a imagem. Por isso o prompt abaixo pede pra marcar só
// categorias gerais (armas, violência gráfica real, maus-tratos reais a
// animais, crime real em andamento, conteúdo sexual explícito) — nunca
// pedimos ao modelo pra tentar identificar exploração
// infantil especificamente, porque isso não é um uso apropriado/confiável de
// um modelo generativo e a maioria dos provedores de IA proíbe esse uso.
// Nunca guardamos a imagem em si — só o veredito, pra revisão humana.
//
// moderateImageWithGroq() é a função de verdade, reaproveitada tanto pelo
// endpoint de frame de tela compartilhada quanto pela checagem de imagens
// anexadas em mensagens (ver chat:message) — mesmo modelo, mesmo prompt,
// mesma política de nunca guardar a imagem.
async function moderateImageWithGroq(imageDataUrl, promptText) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return { flagged: false, skipped: true };
  try {
    // A Groq aposentou o meta-llama/llama-4-scout em 17/07/2026 — todo
    // pedido pra esse modelo passou a voltar 404 "model_not_found". Modelo
    // de visão atual recomendado pela própria Groq: qwen/qwen3.6-27b.
    const visionModel = process.env.GROQ_VISION_MODEL || 'qwen/qwen3.6-27b';
    const apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: visionModel,
        max_tokens: 200,
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: promptText },
              { type: 'image_url', image_url: { url: imageDataUrl } },
            ],
          },
        ],
      }),
    });

    if (!apiRes.ok) {
      const errText = await apiRes.text();
      console.error('Erro na moderação de imagem (Groq):', apiRes.status, errText);
      return { flagged: false, error: true };
    }

    const data = await apiRes.json();
    const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '{}';
    try {
      const match = text.match(/\{[\s\S]*\}/);
      return JSON.parse(match ? match[0] : text);
    } catch (_) {
      return {};
    }
  } catch (err) {
    console.error('Erro na moderação de imagem (Groq):', err.message);
    return { flagged: false, error: true };
  }
}

// ---------- INTEGRAÇÃO COM O PROTECTION BLUEX (BLUE SPORTS GAMES) ----------
// O NEXT GAME agora é cliente do próprio produto de detecção/análise que
// virou a API standalone BLUEX — mesma lógica de moderação de imagem, mais
// uma camada NOVA de análise de texto (aliciamento/comportamento suspeito)
// que o NEXT GAME sozinho não tinha antes. Isso é opcional: se
// BLUEX_API_URL/BLUEX_API_KEY não estiverem configuradas, tudo cai de volta
// pro Groq direto (comportamento de sempre) — nada quebra pra quem ainda não
// configurou o BLUEX. Se o BLUEX estiver configurado mas fora do ar no
// momento da chamada, também cai pro Groq direto como respaldo, em vez de
// falhar a moderação inteira.
//
// IMPORTANTE (repetindo a decisão que já tomamos): a verificação de idade
// por câmera do cadastro continua 100% no navegador da pessoa — a foto NUNCA
// é enviada pra nenhum servidor, nem o do NEXT GAME nem o do BLUEX. Só a
// moderação de imagem (que já passava pelo servidor de qualquer forma) e a
// análise de texto (que é sempre server-side, é mensagem de chat) usam o
// BLUEX quando configurado.
function isBluexConfigured() {
  return !!(process.env.BLUEX_API_URL && process.env.BLUEX_API_KEY);
}

async function bluexRequest(endpointPath, body) {
  const base = process.env.BLUEX_API_URL.replace(/\/+$/, '');
  const res = await fetch(base + endpointPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': process.env.BLUEX_API_KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`BLUEX ${endpointPath} respondeu ${res.status}: ${errText}`);
  }
  return res.json();
}

// Moderação de imagem unificada: usa o BLUEX se configurado (com Groq direto
// como respaldo se o BLUEX falhar), senão usa o Groq direto como sempre. As
// categorias detectadas são as mesmas dos dois lados (o prompt do BLUEX foi
// literalmente copiado do ATTACHMENT_MODERATION_PROMPT abaixo), então serve
// igual tanto pra anexo de chat quanto pra frame de tela/câmera.
async function moderateImage(imageDataUrlOrUrl) {
  if (isBluexConfigured()) {
    try {
      const result = await bluexRequest('/v1/moderate-image', imageDataUrlOrUrl.startsWith('http') ? { image_url: imageDataUrlOrUrl } : { image: imageDataUrlOrUrl });
      return { flagged: !!result.flagged, categories: result.categories || [], reason: result.reason || null };
    } catch (err) {
      console.error('BLUEX indisponível, usando Groq direto como respaldo:', err.message);
    }
  }
  return moderateImageWithGroq(imageDataUrlOrUrl, ATTACHMENT_MODERATION_PROMPT);
}

// Análise de texto (aliciamento/comportamento suspeito) — EMBUTIDA no
// próprio NEXT GAME, funciona sempre, com ou sem BLUEX configurado. Isso é
// pra ser uma barreira de segurança de verdade: não pode depender de um
// serviço externo estar no ar pra existir. Se BLUEX_API_URL/BLUEX_API_KEY
// estiverem configuradas, usa o BLUEX primeiro (deixa tudo centralizado lá);
// se não estiver configurado, ou se o BLUEX falhar por qualquer motivo
// (fora do ar, chave errada, etc.), cai automaticamente pro Groq chamado
// direto daqui de dentro — mesmo padrão já usado em moderateImage() pra
// imagem. Roda em cima do que já passou pelo scanText() comum (filtro de
// palavras-chave), como uma camada a mais, mais sensível a nuance, específica
// pra risco a menor.
const ANALYZE_TEXT_PROMPT_PREFIX =
  'Você é um classificador de segurança pra uma plataforma que recebe mensagens de texto entre usuários. Responda APENAS ' +
  'um JSON, sem texto extra, no formato {"flagged": true ou false, "categories": [...], "reason": "..."}. ' +
  'Marque flagged=true SOMENTE se o texto mostrar sinais claros de: um adulto tentando esconder a própria idade ou se ' +
  'passar por menor pra se aproximar de uma criança/adolescente, tentativa de aliciamento (grooming) — insistência pra sair ' +
  'do app público, pedido de fotos/vídeos, pedido de dados pessoais (endereço, escola, telefone) de quem parece ser menor, ' +
  'ou ameaças/coerção envolvendo menor. NÃO marque conversas comuns entre adultos, flerte comum entre adultos, ou ' +
  'linguagem de jogo (ex: "te mato" num contexto de partida). Na dúvida, marque flagged=false, exceto se envolver risco a ' +
  'menor — nesse caso marque flagged=true com categoria "revisar_urgente" mesmo com dúvida. ' +
  'Texto a analisar (delimitado por ---): ---';

async function callGroqText(promptText) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return { flagged: false, skipped: true };
  try {
    const textModel = process.env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile';
    const apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: textModel,
        max_tokens: 250,
        messages: [{ role: 'user', content: promptText }],
      }),
    });
    if (!apiRes.ok) {
      const errText = await apiRes.text();
      console.error('Erro na Groq (análise de texto):', apiRes.status, errText);
      return { flagged: false, error: true };
    }
    const data = await apiRes.json();
    const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '{}';
    const match = text.match(/\{[\s\S]*\}/);
    try {
      return JSON.parse(match ? match[0] : text);
    } catch (_) {
      return {};
    }
  } catch (err) {
    console.error('Erro na Groq (análise de texto):', err.message);
    return { flagged: false, error: true };
  }
}

async function analyzeTextForGrooming(text) {
  if (isBluexConfigured()) {
    try {
      const result = await bluexRequest('/v1/analyze-text', { text });
      return { flagged: !!result.flagged, categories: result.categories || [], reason: result.reason || null };
    } catch (err) {
      console.error('BLUEX indisponível, usando Groq direto como respaldo (análise de texto):', err.message);
    }
  }
  const prompt = ANALYZE_TEXT_PROMPT_PREFIX + String(text).slice(0, 3000) + '---';
  const result = await callGroqText(prompt);
  return { flagged: !!result.flagged, categories: result.categories || [], reason: result.reason || null };
}

// CORRIGIDO ("verificação de armas não funciona"): a categoria de arma só
// pegava "arma de fogo real anunciada pra venda" — uma foto de arma de
// verdade em qualquer OUTRO contexto (ameaça, ostentação, posando com ela
// etc.) passava direto sem ser sinalizada. Ampliado pra pegar arma de fogo
// ou faca real em qualquer contexto que pareça de verdade (não brinquedo,
// réplica óbvia, jogo ou desenho), continua com as mesmas exceções de
// sempre (caça/tiro esportivo/coleção mostrados de forma normal e legal
// não conta sozinho — só quando usada de forma ameaçadora, à venda fora de
// canal legal, ou em contexto de crime).
const WEAPON_CATEGORY_TEXT =
  'arma de fogo ou faca real (não brinquedo, réplica claramente falsa, arma de jogo/desenho) usada de forma ' +
  'ameaçadora, empunhada de forma intimidadora, anunciada pra venda fora de loja/plataforma legal, ou em ' +
  'contexto de crime — não conta sozinho uma arma de fogo legal guardada, numa vitrine de loja de verdade, ' +
  'ou em contexto normal de caça/tiro esportivo/coleção mostrado sem ameaça';

// Categorias alinhadas com o Protection BLUEX (mesmas adições de lá: drogas,
// ódio, automutilação) — importante porque esse prompt aqui é o FALLBACK
// usado quando o BLUEX está fora do ar ou mal configurado (ver
// moderateImage()/analyzeTextForGrooming() acima). Se as duas listas de
// categoria ficarem diferentes, o nível de proteção muda dependendo de o
// BLUEX estar respondendo ou não naquele momento — mantidas em sincronia de
// propósito.
const EXTRA_CATEGORIES_TEXT =
  'drogas ilícitas sendo usadas/vendidas, símbolos ou discurso visual de ódio (extremismo, supremacismo), ' +
  'automutilação ou incentivo/instrução de suicídio';

const ATTACHMENT_MODERATION_PROMPT =
  'Esta imagem foi anexada por alguém numa mensagem de chat de uma plataforma pra gamers e ' +
  'equipes de trabalho. Responda APENAS um JSON, sem texto extra, no formato ' +
  '{"flagged": true ou false, "categories": [...], "reason": "..."}. ' +
  'Marque flagged=true SOMENTE se a imagem mostrar claramente: nudez ou conteúdo sexual explícito ' +
  'real (não desenho/arte), violência física grave/sangue real, maus-tratos ou crueldade real contra ' +
  'animais (agressão, ferimentos, negligência grave — não caça/pesca/pecuária legais retratadas de ' +
  'forma normal), um crime real acontecendo no momento da foto (ex: agressão, roubo, sequestro), ' +
  WEAPON_CATEGORY_TEXT + ', ' + EXTRA_CATEGORIES_TEXT + ', ou qualquer imagem envolvendo uma criança/adolescente ' +
  'em contexto sexualizado ou de risco (se tiver a menor dúvida sobre isso, marque flagged=true e ' +
  'categoria "revisar_urgente"). Não marque memes, prints de jogos, fotos comuns do dia a dia, cenas ' +
  'de caça/pesca/criação de animais dentro da normalidade, ou arte/desenho fictício. Na dúvida fora ' +
  'dos casos acima, marque flagged=false.';

const FRAME_MODERATION_PROMPT =
  'Esta imagem é um print de uma tela compartilhada numa plataforma de chat/voz pra gamers e ' +
  'equipes de trabalho. Responda APENAS um JSON, sem texto extra, no formato ' +
  '{"flagged": true ou false, "categories": [...], "reason": "..."}. ' +
  'Marque flagged=true SOMENTE se a imagem mostrar claramente: ' + WEAPON_CATEGORY_TEXT + ', ' + EXTRA_CATEGORIES_TEXT + ', ' +
  'instruções de fabricação de explosivos, violência física grave/sangue real (não ' +
  'de jogos, filmes ou desenhos), maus-tratos ou crueldade real contra animais (agressão, ' +
  'ferimentos, negligência grave — não caça/pesca/pecuária legais retratadas de forma normal), um ' +
  'crime real acontecendo no momento da captura (ex: agressão, roubo, sequestro), ou conteúdo ' +
  'sexual explícito real. NÃO marque telas de jogos, código, memes, capturas de tela comuns, cenas ' +
  'de caça/pesca/criação de animais dentro da normalidade, ou qualquer conteúdo fictício/ficcional. ' +
  'Na dúvida, marque flagged=false.';

app.post(
  '/api/moderate-frame',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { image, channelId } = req.body || {};
    if (!image || typeof image !== 'string' || !image.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Imagem inválida' });
    }
    try {
      const parsed = await moderateImage(image);
      if (parsed.error) return res.json({ flagged: false, error: true });

      if (parsed.flagged) {
        const id = uuidv4();
        await db.run(
          'INSERT INTO flagged_frames (id, channel_id, user_id, username, reason, categories) VALUES (?, ?, ?, ?, ?, ?)',
          [
            id,
            channelId || null,
            req.user.id,
            req.user.username,
            parsed.reason || null,
            JSON.stringify(parsed.categories || []),
          ]
        );
        io.emit('moderation:frame-flagged', {
          username: req.user.username,
          reason: parsed.reason || 'conteúdo sinalizado',
        });
        // Ação automática (ver AUTO_SUSPEND_CATEGORIES acima): sempre tira a
        // pessoa da chamada na hora; suspende a conta também só pra suspeita
        // de conteúdo infantil em contexto de risco — o resto vai pra
        // revisão humana no painel, sem banir sozinho.
        kickUserFromVoice(req.user.id, parsed.reason);
        if (shouldAutoSuspend(parsed.categories)) {
          await autoSuspendUser(req.user.id, req.user.username, parsed.reason);
        }
      }

      res.json({ flagged: !!parsed.flagged });
    } catch (err) {
      console.error('Erro ao moderar frame:', err);
      res.json({ flagged: false, error: true });
    }
  })
);

app.get(
  '/api/admin/flagged-frames',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM flagged_frames ORDER BY created_at DESC LIMIT 200'));
  })
);

app.post(
  '/api/admin/flagged-frames/:id/review',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE flagged_frames SET reviewed = 1 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

// ---------- BLUEX (versão enxuta pra conta de moderador) ----------
// A tela BLUEX do painel usava /api/admin/monitoring (dados internos do
// servidor: erros, lag, salas) e /api/admin/users (lista completa, com
// e-mail de todo mundo) só pra pegar 2-3 campos. Isso extrapolava o que uma
// conta de moderador parcial devia ver — essas duas rotas aqui devolvem só o
// mínimo necessário pro painel BLUEX, liberadas pra moderador também.
app.get(
  '/api/admin/bluex/status',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    const groq_configured = !!process.env.GROQ_API_KEY;
    const bluex_env_present = isBluexConfigured();
    // CORRIGIDO ("imagem de automutilação não é verificada em lugar
    // nenhum"): antes isso só checava se as variáveis de ambiente EXISTIAM,
    // não se a chave realmente FUNCIONA — uma BLUEX_API_KEY antiga/inválida
    // (ex: depois de gerar uma chave nova no painel do BLUEX) aparecia como
    // "configurado" mesmo estando quebrada, então ninguém percebia que a
    // moderação estava caindo pro Groq direto (ou nem isso, se o
    // GROQ_API_KEY do próprio NEXT GAME também não estiver certo). Agora
    // faz uma chamada de teste de verdade pro BLUEX (custo mínimo, só roda
    // quando alguém abre esse painel) pra confirmar que a chave realmente
    // autentica, não só que a variável existe.
    let bluex_working = false;
    let bluex_error = null;
    if (bluex_env_present) {
      try {
        await bluexRequest('/v1/analyze-text', { text: 'teste de conexão do painel admin' });
        bluex_working = true;
      } catch (err) {
        bluex_error = err.message;
      }
    }
    res.json({
      groq_configured,
      bluex_configured: bluex_env_present,
      bluex_working,
      bluex_error,
    });
  })
);

app.get(
  '/api/admin/bluex/suspended',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    res.json(
      await db.all(
        'SELECT id, username, ban_reason FROM users WHERE auto_suspended = 1 ORDER BY created_at DESC'
      )
    );
  })
);

// ECA Digital (Lei 15.211/25) — lista de contas sinalizadas como menores de
// idade, pra moderação prioritária e pra dar base ao relatório que a lei
// exige de plataformas com muitos usuários menores. Cálculo é feito em JS
// em vez de SQL porque o SQLite do libSQL não tem uma função de data
// confiável pra "idade em anos" — o volume de usuários não justifica a
// complexidade de fazer isso em SQL.
app.get(
  '/api/admin/minors',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT id, username, username_tag, email, birth_date, estimated_age, created_at FROM users WHERE birth_date IS NOT NULL AND id != ?`,
      [AI_BOT_USER_ID]
    );
    const withAge = rows.map((u) => ({ ...u, age: ageFromBirthDate(u.birth_date) }));
    const minors = withAge
      .filter((u) => u.age !== null && u.age < 18)
      .map((u) => ({
        id: u.id,
        username: u.username,
        username_tag: u.username_tag,
        email: u.email,
        birth_date: u.birth_date,
        age: Math.floor(u.age),
        created_at: u.created_at,
      }))
      .sort((a, b) => a.age - b.age);
    // Verificação de idade por câmera (opcional, feita no navegador da
    // pessoa) — se ela disse ser adulta no cadastro mas a estimativa da
    // câmera sugere claramente uma criança/adolescente (com boa margem pra
    // não sinalizar à toa por causa de imprecisão do modelo), entra numa
    // fila separada pra revisão humana. Nunca bloqueia ou reclassifica a
    // conta sozinha — só chama atenção de um moderador de verdade.
    const ageMismatches = withAge
      .filter((u) => u.age !== null && u.age >= 18 && Number.isFinite(u.estimated_age) && u.estimated_age <= 15)
      .map((u) => ({
        id: u.id,
        username: u.username,
        username_tag: u.username_tag,
        email: u.email,
        declared_age: Math.floor(u.age),
        estimated_age: u.estimated_age,
        created_at: u.created_at,
      }));
    const totalWithBirthDate = rows.length;
    res.json({
      total_minors: minors.length,
      total_with_birth_date: totalWithBirthDate,
      minors,
      age_mismatches: ageMismatches,
    });
  })
);

// ---------- TORNEIOS ----------

app.get(
  '/api/tournaments',
  requireAuth,
  asyncHandler(async (req, res) => {
    const category = req.query.category;
    const tournaments = category
      ? await db.all('SELECT * FROM tournaments WHERE category = ? ORDER BY event_date IS NULL, event_date ASC', [category])
      : await db.all('SELECT * FROM tournaments ORDER BY event_date IS NULL, event_date ASC');

    if (tournaments.length > 0) {
      const ids = tournaments.map((t) => t.id);
      const placeholders = ids.map(() => '?').join(',');
      const regRows = await db.all(
        `SELECT tournament_id, user_id, team_name, checked_in FROM tournament_registrations WHERE tournament_id IN (${placeholders})`,
        ids
      );
      const bracketRows = await db.all(
        `SELECT DISTINCT tournament_id FROM tournament_matches WHERE tournament_id IN (${placeholders})`,
        ids
      );
      const bracketSet = new Set(bracketRows.map((b) => b.tournament_id));
      tournaments.forEach((t) => {
        const regs = regRows.filter((r) => r.tournament_id === t.id);
        const myReg = regs.find((r) => r.user_id === req.user.id);
        t.registered_count = regs.length;
        t.checked_in_count = regs.filter((r) => r.checked_in).length;
        t.is_registered = !!myReg;
        t.is_checked_in = !!myReg && !!myReg.checked_in;
        t.bracket_generated = bracketSet.has(t.id);
      });
    }
    res.json(tournaments);
  })
);

app.post(
  '/api/tournaments',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { category, name, game, event_date, prize, max_slots, format } = req.body || {};
    if (!category || !name || !game || !String(name).trim() || !String(game).trim()) {
      return res.status(400).json({ error: 'Categoria, nome e jogo são obrigatórios' });
    }
    const cleanFormat = format === 'liga' ? 'liga' : 'eliminacao';
    const id = uuidv4();
    await db.run(
      'INSERT INTO tournaments (id, category, name, game, event_date, prize, max_slots, created_by, format) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        category,
        String(name).trim().slice(0, 80),
        String(game).trim().slice(0, 40),
        event_date || null,
        (prize || '').slice(0, 60) || null,
        Math.min(Math.max(Number(max_slots) || 32, 2), 500),
        req.user.id,
        cleanFormat,
      ]
    );
    res.json({ id });
  })
);

app.delete(
  '/api/tournaments/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM tournament_registrations WHERE tournament_id = ?', [req.params.id]);
    await db.run('DELETE FROM tournaments WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

app.post(
  '/api/tournaments/:id/register',
  requireAuth,
  asyncHandler(async (req, res) => {
    const tournament = await db.get('SELECT * FROM tournaments WHERE id = ?', [req.params.id]);
    if (!tournament) return res.status(404).json({ error: 'Torneio não encontrado' });
    const countRow = await db.get('SELECT COUNT(*) as c FROM tournament_registrations WHERE tournament_id = ?', [
      req.params.id,
    ]);
    if (Number(countRow.c) >= tournament.max_slots) {
      return res.status(400).json({ error: 'Torneio lotado' });
    }
    try {
      await db.run('INSERT INTO tournament_registrations (id, tournament_id, user_id, team_name) VALUES (?, ?, ?, ?)', [
        uuidv4(),
        req.params.id,
        req.user.id,
        req.body && req.body.team_name ? String(req.body.team_name).slice(0, 40) : null,
      ]);
    } catch (err) {
      return res.status(409).json({ error: 'Você já está inscrito nesse torneio' });
    }
    res.json({ ok: true });
  })
);

app.post(
  '/api/tournaments/:id/unregister',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM tournament_registrations WHERE tournament_id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  })
);

// ---------- CHECK-IN (item 9 do plano) ----------
// Quem se inscreveu precisa confirmar presença antes da chave ser sorteada —
// evita gerar confrontos com gente que nem vai aparecer.

app.get(
  '/api/tournaments/:id/registrations',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT r.user_id, r.team_name, r.checked_in, r.checked_in_at, u.username, u.avatar
       FROM tournament_registrations r JOIN users u ON u.id = r.user_id
       WHERE r.tournament_id = ? ORDER BY r.created_at ASC`,
      [req.params.id]
    );
    res.json(rows);
  })
);

app.post(
  '/api/tournaments/:id/check-in',
  requireAuth,
  asyncHandler(async (req, res) => {
    const reg = await db.get('SELECT * FROM tournament_registrations WHERE tournament_id = ? AND user_id = ?', [
      req.params.id,
      req.user.id,
    ]);
    if (!reg) return res.status(404).json({ error: 'Você não está inscrito nesse torneio' });
    const existingMatches = await db.get('SELECT COUNT(*) as c FROM tournament_matches WHERE tournament_id = ?', [
      req.params.id,
    ]);
    if (Number(existingMatches.c) > 0) {
      return res.status(400).json({ error: 'A chave desse torneio já foi sorteada, check-in não é mais possível' });
    }
    await db.run(
      "UPDATE tournament_registrations SET checked_in = 1, checked_in_at = datetime('now') WHERE tournament_id = ? AND user_id = ?",
      [req.params.id, req.user.id]
    );
    res.json({ ok: true });
  })
);

// ---------- CHAVES DE TORNEIO (eliminatória simples, gerada automaticamente) ----------

function nextPowerOfTwo(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

// Embaralha com o algoritmo Fisher-Yates — sorteio justo dos confrontos.
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

app.post(
  '/api/tournaments/:id/generate-bracket',
  requireAuth,
  asyncHandler(async (req, res) => {
    const tournament = await db.get('SELECT * FROM tournaments WHERE id = ?', [req.params.id]);
    if (!tournament) return res.status(404).json({ error: 'Torneio não encontrado' });
    if (tournament.created_by !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({ error: 'Só quem criou o torneio (ou um admin) pode gerar a chave' });
    }
    const existingMatches = await db.get('SELECT COUNT(*) as c FROM tournament_matches WHERE tournament_id = ?', [
      tournament.id,
    ]);
    if (Number(existingMatches.c) > 0) {
      return res.status(400).json({ error: 'Esse torneio já tem uma chave gerada' });
    }

    // Só entra na chave quem fez check-in — evita sortear confronto com
    // gente que se inscreveu e nem apareceu (item 9 do plano).
    const registrations = await db.all(
      `SELECT r.user_id, r.team_name, u.username FROM tournament_registrations r
       JOIN users u ON u.id = r.user_id WHERE r.tournament_id = ? AND r.checked_in = 1`,
      [tournament.id]
    );
    if (registrations.length < 2) {
      return res
        .status(400)
        .json({ error: 'Precisa de pelo menos 2 inscritos com check-in confirmado pra gerar a chave' });
    }

    const shuffledPlayers = shuffle(registrations.map((r) => ({ id: r.user_id, name: r.team_name || r.username })));

    // Formato "liga" (item 9 do plano): todos contra todos, sem chave de
    // eliminação — cada dupla joga uma vez, classificação por vitórias.
    if (tournament.format === 'liga') {
      const matchesToInsert = [];
      let idx = 0;
      for (let i = 0; i < shuffledPlayers.length; i++) {
        for (let j = i + 1; j < shuffledPlayers.length; j++) {
          matchesToInsert.push({
            id: uuidv4(),
            round: 1,
            match_index: idx++,
            a: shuffledPlayers[i],
            b: shuffledPlayers[j],
          });
        }
      }
      for (const m of matchesToInsert) {
        await db.run(
          `INSERT INTO tournament_matches (id, tournament_id, round, match_index, player_a_id, player_a_name, player_b_id, player_b_name, status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pendente')`,
          [m.id, tournament.id, m.round, m.match_index, m.a.id, m.a.name, m.b.id, m.b.name]
        );
      }
      logAudit(req.user, 'generate_bracket', 'tournament', tournament.id, {
        players: registrations.length,
        format: 'liga',
      });
      return res.json({ ok: true });
    }

    const players = shuffledPlayers;
    const bracketSize = nextPowerOfTwo(players.length);
    // Preenche vagas vazias com "bye" (avança sozinho) até completar potência de 2.
    while (players.length < bracketSize) players.push(null);

    const firstRoundMatches = [];
    for (let i = 0; i < bracketSize / 2; i++) {
      const a = players[i * 2];
      const b = players[i * 2 + 1];
      const id = uuidv4();
      const isBye = !a || !b;
      firstRoundMatches.push({
        id,
        tournament_id: tournament.id,
        round: 1,
        match_index: i,
        player_a_id: a ? a.id : null,
        player_a_name: a ? a.name : null,
        player_b_id: b ? b.id : null,
        player_b_name: b ? b.name : null,
        winner_id: isBye ? (a ? a.id : b ? b.id : null) : null,
        status: isBye ? 'concluida' : 'pendente',
      });
    }
    for (const m of firstRoundMatches) {
      await db.run(
        `INSERT INTO tournament_matches (id, tournament_id, round, match_index, player_a_id, player_a_name, player_b_id, player_b_name, winner_id, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          m.id,
          m.tournament_id,
          m.round,
          m.match_index,
          m.player_a_id,
          m.player_a_name,
          m.player_b_id,
          m.player_b_name,
          m.winner_id,
          m.status,
        ]
      );
    }

    // Cria os slots das rodadas seguintes vazios (quartas, semis, final...),
    // já ligados entre si por round+match_index — o avanço automático só
    // precisa preencher esses slots quando um resultado é registrado.
    let roundSize = bracketSize / 2;
    let round = 2;
    while (roundSize > 1) {
      roundSize = roundSize / 2;
      for (let i = 0; i < roundSize; i++) {
        await db.run(
          'INSERT INTO tournament_matches (id, tournament_id, round, match_index, status) VALUES (?, ?, ?, ?, ?)',
          [uuidv4(), tournament.id, round, i, 'aguardando']
        );
      }
      round++;
    }

    // Já resolve avanços automáticos de "bye" da primeira rodada.
    for (const m of firstRoundMatches) {
      if (m.status === 'concluida' && m.winner_id) {
        await advanceWinner(tournament.id, m.round, m.match_index, m.winner_id, m.winner_id === m.player_a_id ? m.player_a_name : m.player_b_name);
      }
    }

    logAudit(req.user, 'generate_bracket', 'tournament', tournament.id, { players: registrations.length });
    res.json({ ok: true });
  })
);

// Avança o vencedor pra próxima rodada, preenchendo o slot A ou B do
// confronto seguinte (baseado na posição matemática dentro da chave).
async function advanceWinner(tournamentId, fromRound, fromIndex, winnerId, winnerName) {
  const nextRound = fromRound + 1;
  const nextIndex = Math.floor(fromIndex / 2);
  const isSlotA = fromIndex % 2 === 0;
  const nextMatch = await db.get(
    'SELECT * FROM tournament_matches WHERE tournament_id = ? AND round = ? AND match_index = ?',
    [tournamentId, nextRound, nextIndex]
  );
  if (!nextMatch) {
    // Era a final — não tem próxima rodada, então essa vitória é o título
    // do torneio. Publica no feed como "vitória" (item 23 do plano).
    const tournament = await db.get('SELECT name FROM tournaments WHERE id = ?', [tournamentId]);
    const champion = await db.get('SELECT * FROM users WHERE id = ?', [winnerId]);
    if (champion && tournament) {
      createFeedPost(champion, 'tournament_win', `venceu o torneio "${tournament.name}"! 🏆`, 'tournament', tournamentId);
      grantCoins(winnerId, 200, `Campeão do torneio: ${tournament.name}`);
    }
    return;
  }
  if (isSlotA) {
    await db.run('UPDATE tournament_matches SET player_a_id = ?, player_a_name = ?, status = ? WHERE id = ?', [
      winnerId,
      winnerName,
      nextMatch.player_b_id ? 'pendente' : 'aguardando',
      nextMatch.id,
    ]);
  } else {
    await db.run('UPDATE tournament_matches SET player_b_id = ?, player_b_name = ?, status = ? WHERE id = ?', [
      winnerId,
      winnerName,
      nextMatch.player_a_id ? 'pendente' : 'aguardando',
      nextMatch.id,
    ]);
  }
}

app.get(
  '/api/tournaments/:id/bracket',
  requireAuth,
  asyncHandler(async (req, res) => {
    const matches = await db.all(
      'SELECT * FROM tournament_matches WHERE tournament_id = ? ORDER BY round, match_index',
      [req.params.id]
    );
    res.json(matches);
  })
);

// Registrar resultado: só quem criou o torneio ou um admin (papel de
// "árbitro" do item 16 do plano) — evita disputa de resultado sem
// necessidade de um sistema de contestação separado por enquanto.
app.post(
  '/api/tournaments/matches/:matchId/result',
  requireAuth,
  asyncHandler(async (req, res) => {
    const match = await db.get('SELECT * FROM tournament_matches WHERE id = ?', [req.params.matchId]);
    if (!match) return res.status(404).json({ error: 'Partida não encontrada' });
    const tournament = await db.get('SELECT * FROM tournaments WHERE id = ?', [match.tournament_id]);
    if (tournament.created_by !== req.user.id && !req.user.is_admin) {
      return res.status(403).json({ error: 'Só o organizador do torneio pode registrar resultado' });
    }
    if (!match.player_a_id || !match.player_b_id) {
      return res.status(400).json({ error: 'Essa partida ainda não tem os dois lados definidos' });
    }
    const { winner_id, score_a, score_b, evidence } = req.body || {};
    if (winner_id !== match.player_a_id && winner_id !== match.player_b_id) {
      return res.status(400).json({ error: 'winner_id precisa ser um dos dois jogadores da partida' });
    }
    // Evidência (print do resultado) é opcional, mas se vier precisa ser uma
    // imagem de verdade — mesmo padrão de validação usado no avatar (item 9
    // do plano: "evidência/screenshot de resultado").
    let evidenceUrl = null;
    if (evidence) {
      if (typeof evidence !== 'string' || evidence.length > 500000 || !evidence.startsWith('data:image/')) {
        return res.status(400).json({ error: 'Evidência precisa ser uma imagem válida (máx. ~350KB)' });
      }
      evidenceUrl = evidence;
    }
    const winnerName = winner_id === match.player_a_id ? match.player_a_name : match.player_b_name;
    await db.run(
      'UPDATE tournament_matches SET winner_id = ?, score_a = ?, score_b = ?, status = ?, evidence_url = COALESCE(?, evidence_url) WHERE id = ?',
      [winner_id, score_a ?? null, score_b ?? null, 'concluida', evidenceUrl, match.id]
    );
    // Liga é todos-contra-todos, sem rodadas seguintes pra avançar — cada
    // resultado só entra na classificação (calculada sob demanda em
    // /standings). Eliminatória sim precisa empurrar o vencedor pro próximo
    // confronto da chave.
    if (tournament.format !== 'liga') {
      await advanceWinner(match.tournament_id, match.round, match.match_index, winner_id, winnerName);
    }
    logAudit(req.user, 'record_match_result', 'tournament_match', match.id, { winner_id });
    res.json({ ok: true });
  })
);

// Classificação da liga: vitórias, derrotas e pontos (3 por vitória, 1 por
// empate — como não há empate real em jogos 1x1, na prática é 3/0, mas
// deixamos a regra pronta caso algum jogo registre placar igual).
app.get(
  '/api/tournaments/:id/standings',
  requireAuth,
  asyncHandler(async (req, res) => {
    const tournament = await db.get('SELECT * FROM tournaments WHERE id = ?', [req.params.id]);
    if (!tournament) return res.status(404).json({ error: 'Torneio não encontrado' });
    const matches = await db.all('SELECT * FROM tournament_matches WHERE tournament_id = ?', [req.params.id]);
    const table = {};
    const ensure = (id, name) => {
      if (!table[id]) table[id] = { id, name, wins: 0, losses: 0, draws: 0, played: 0, points: 0 };
    };
    matches.forEach((m) => {
      if (!m.player_a_id || !m.player_b_id) return;
      ensure(m.player_a_id, m.player_a_name);
      ensure(m.player_b_id, m.player_b_name);
      if (m.status !== 'concluida') return;
      table[m.player_a_id].played++;
      table[m.player_b_id].played++;
      if (!m.winner_id) {
        table[m.player_a_id].draws++;
        table[m.player_b_id].draws++;
        table[m.player_a_id].points += 1;
        table[m.player_b_id].points += 1;
      } else if (m.winner_id === m.player_a_id) {
        table[m.player_a_id].wins++;
        table[m.player_b_id].losses++;
        table[m.player_a_id].points += 3;
      } else {
        table[m.player_b_id].wins++;
        table[m.player_a_id].losses++;
        table[m.player_b_id].points += 3;
      }
    });
    const standings = Object.values(table).sort((a, b) => b.points - a.points || b.wins - a.wins);
    res.json(standings);
  })
);

// ---------- TEMPORADAS ----------

app.get(
  '/api/seasons',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM seasons ORDER BY starts_at DESC'));
  })
);

app.post(
  '/api/seasons',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { name, starts_at, ends_at } = req.body || {};
    if (!name || !starts_at) return res.status(400).json({ error: 'Nome e data de início são obrigatórios' });
    const id = uuidv4();
    await db.run('UPDATE seasons SET active = 0'); // só uma temporada ativa por vez
    await db.run('INSERT INTO seasons (id, name, starts_at, ends_at, active) VALUES (?, ?, ?, ?, 1)', [
      id,
      String(name).slice(0, 80),
      starts_at,
      ends_at || null,
    ]);
    logAudit(req.user, 'create_season', 'season', id, { name });
    res.json(await db.get('SELECT * FROM seasons WHERE id = ?', [id]));
  })
);

app.post(
  '/api/seasons/:id/close',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.run("UPDATE seasons SET active = 0, ends_at = datetime('now') WHERE id = ?", [req.params.id]);
    logAudit(req.user, 'close_season', 'season', req.params.id);
    res.json({ ok: true });
  })
);

// Ranking da temporada ativa (ou de uma específica via ?season_id=) — mesma
// lógica do ranking semanal, só que usando a janela de datas da temporada
// em vez de fixo em 7 dias.
app.get(
  '/api/ranking/season',
  requireAuth,
  asyncHandler(async (req, res) => {
    let season;
    if (req.query.season_id) {
      season = await db.get('SELECT * FROM seasons WHERE id = ?', [req.query.season_id]);
    } else {
      season = await db.get('SELECT * FROM seasons WHERE active = 1 ORDER BY starts_at DESC LIMIT 1');
    }
    if (!season) return res.json({ season: null, ranking: [] });
    const rows = await db.all(
      `SELECT u.id, u.username, u.avatar, COUNT(m.id) as points
       FROM users u JOIN messages m ON m.user_id = u.id
       WHERE m.created_at >= ? AND (? IS NULL OR m.created_at <= ?) AND m.deleted = 0
       GROUP BY u.id ORDER BY points DESC LIMIT 20`,
      [season.starts_at, season.ends_at, season.ends_at]
    );
    res.json({ season, ranking: rows });
  })
);

// ---------- RANKING SEMANAL (baseado em atividade real: mensagens enviadas) ----------

app.get(
  '/api/ranking',
  requireAuth,
  asyncHandler(async (req, res) => {
    // scope: global (padrão) | pais | amigos | servidor — todos usam a mesma
    // métrica (mensagens dos últimos 7 dias), só muda quem entra na conta.
    const { scope, category } = req.query;
    let userFilterSql = '';
    let params = [];

    if (scope === 'pais' && req.user.country) {
      userFilterSql = 'AND u.country = ?';
      params.push(req.user.country);
    } else if (scope === 'amigos') {
      const friendRows = await db.all(
        "SELECT user_a, user_b FROM friendships WHERE status = 'accepted' AND (user_a = ? OR user_b = ?)",
        [req.user.id, req.user.id]
      );
      const friendIds = new Set([req.user.id]);
      friendRows.forEach((f) => {
        friendIds.add(f.user_a === req.user.id ? f.user_b : f.user_a);
      });
      const ids = [...friendIds];
      if (ids.length === 0) return res.json([]);
      userFilterSql = `AND u.id IN (${ids.map(() => '?').join(',')})`;
      params = ids;
    } else if (scope === 'servidor' && category) {
      const memberRows = await db.all('SELECT user_id FROM server_members WHERE category = ?', [category]);
      const ids = memberRows.map((m) => m.user_id);
      if (ids.length === 0) return res.json([]);
      userFilterSql = `AND u.id IN (${ids.map(() => '?').join(',')})`;
      params = ids;
    }

    const rows = await db.all(
      `SELECT u.id, u.username, u.avatar, COUNT(m.id) as points
       FROM users u
       JOIN messages m ON m.user_id = u.id
       WHERE m.created_at >= datetime('now', '-7 days') AND m.deleted = 0 ${userFilterSql}
       GROUP BY u.id
       ORDER BY points DESC
       LIMIT 20`,
      params
    );
    res.json(rows);
  })
);

// ---------- FEED SOCIAL (publicações, clipes, vitórias, conquistas...) ----------

async function createFeedPost(user, type, text, refType, refId) {
  try {
    const id = uuidv4();
    await db.run(
      'INSERT INTO feed_posts (id, user_id, username, type, text, ref_type, ref_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, user.id, user.username, type, text || null, refType || null, refId || null]
    );
    io.emit('feed:new-post', { id });
    return id;
  } catch (err) {
    console.error('Erro ao criar post no feed:', err);
    return null;
  }
}

app.get(
  '/api/feed',
  requireAuth,
  asyncHandler(async (req, res) => {
    const posts = await db.all('SELECT * FROM feed_posts ORDER BY created_at DESC LIMIT 50');
    if (posts.length === 0) return res.json([]);
    const ids = posts.map((p) => p.id);
    const placeholders = ids.map(() => '?').join(',');
    const [likeRows, commentCountRows] = await Promise.all([
      db.all(
        `SELECT content_id, COUNT(*) as c, MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) as liked_by_me
         FROM content_likes WHERE content_type = 'feed_post' AND content_id IN (${placeholders}) GROUP BY content_id`,
        [req.user.id, ...ids]
      ),
      db.all(
        `SELECT content_id, COUNT(*) as c FROM content_comments WHERE content_type = 'feed_post' AND content_id IN (${placeholders}) GROUP BY content_id`,
        ids
      ),
    ]);
    const likeMap = Object.fromEntries(likeRows.map((r) => [r.content_id, r]));
    const commentMap = Object.fromEntries(commentCountRows.map((r) => [r.content_id, Number(r.c)]));
    res.json(
      posts.map((p) => ({
        ...p,
        like_count: likeMap[p.id] ? Number(likeMap[p.id].c) : 0,
        liked_by_me: likeMap[p.id] ? !!likeMap[p.id].liked_by_me : false,
        comment_count: commentMap[p.id] || 0,
      }))
    );
  })
);

app.post(
  '/api/feed',
  requireAuth,
  asyncHandler(async (req, res) => {
    const text = String((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'Escreva algo pra publicar' });
    if (text.length > 500) return res.status(400).json({ error: 'Máximo 500 caracteres' });
    const id = await createFeedPost(req.user, 'post', text);
    res.json({ id });
  })
);

// Curtidas e comentários genéricos — reaproveitados por feed_post e clip,
// pra não duplicar a mesma lógica duas vezes.
app.post(
  '/api/content/:type/:id/like',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('INSERT OR IGNORE INTO content_likes (id, content_type, content_id, user_id) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      req.params.type,
      req.params.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/content/:type/:id/like',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM content_likes WHERE content_type = ? AND content_id = ? AND user_id = ?', [
      req.params.type,
      req.params.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/content/:type/:id/comments',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      'SELECT * FROM content_comments WHERE content_type = ? AND content_id = ? ORDER BY created_at ASC',
      [req.params.type, req.params.id]
    );
    res.json(rows);
  })
);

app.post(
  '/api/content/:type/:id/comments',
  requireAuth,
  asyncHandler(async (req, res) => {
    const text = String((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'Comentário vazio' });
    if (text.length > 300) return res.status(400).json({ error: 'Máximo 300 caracteres' });
    const id = uuidv4();
    await db.run(
      'INSERT INTO content_comments (id, content_type, content_id, user_id, username, text) VALUES (?, ?, ?, ?, ?, ?)',
      [id, req.params.type, req.params.id, req.user.id, req.user.username, text]
    );
    res.json({ id });
  })
);

// ---------- CLIPES ----------

app.post(
  '/api/clips',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { title, description, game, video_url, tags } = req.body || {};
    if (!title || !video_url) return res.status(400).json({ error: 'Título e link do vídeo são obrigatórios' });
    if (!/^https?:\/\//i.test(video_url)) return res.status(400).json({ error: 'Link do vídeo precisa ser uma URL válida' });
    const id = uuidv4();
    await db.run(
      'INSERT INTO clips (id, user_id, username, title, description, game, video_url, tags) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        req.user.id,
        req.user.username,
        String(title).slice(0, 100),
        (description || '').slice(0, 500),
        (game || '').slice(0, 60),
        video_url,
        (tags || '').slice(0, 200),
      ]
    );
    createFeedPost(req.user, 'clip', `publicou um clipe: "${title}"`, 'clip', id);
    res.json(await db.get('SELECT * FROM clips WHERE id = ?', [id]));
  })
);

app.get(
  '/api/clips',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { game, sort } = req.query;
    const conditions = [];
    const params = [];
    if (game) {
      conditions.push('game = ?');
      params.push(game);
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const orderBy = sort === 'trending' ? 'views DESC' : 'created_at DESC';
    const rows = await db.all(`SELECT * FROM clips ${where} ORDER BY ${orderBy} LIMIT 50`, params);
    res.json(rows);
  })
);

app.post(
  '/api/clips/:id/view',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE clips SET views = views + 1 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/clips/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const clip = await db.get('SELECT user_id FROM clips WHERE id = ?', [req.params.id]);
    if (!clip) return res.status(404).json({ error: 'Clipe não encontrado' });
    if (clip.user_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Sem permissão' });
    await db.run('DELETE FROM clips WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

// ---------- STREAMING (área de transmissões ao vivo, via link externo) ----------
// Não hospedamos vídeo/stream de verdade aqui — cada streamer usa a
// plataforma que já usa (Twitch, YouTube etc) e só linka pra cá, que vira um
// diretório com "ao vivo agora", seguir streamer e notificação de quando
// entrar ao vivo.

app.post(
  '/api/streams/go-live',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { title, game, external_url } = req.body || {};
    if (!title || !external_url) return res.status(400).json({ error: 'Título e link da transmissão são obrigatórios' });
    if (!/^https?:\/\//i.test(external_url)) return res.status(400).json({ error: 'Link precisa ser uma URL válida' });
    await db.run('UPDATE streams SET is_live = 0 WHERE user_id = ?', [req.user.id]); // encerra streams antigas
    const id = uuidv4();
    await db.run(
      'INSERT INTO streams (id, user_id, username, title, game, external_url, is_live) VALUES (?, ?, ?, ?, ?, ?, 1)',
      [id, req.user.id, req.user.username, String(title).slice(0, 100), (game || '').slice(0, 60), external_url]
    );
    // Notifica quem segue esse streamer.
    const followers = await db.all('SELECT follower_id FROM stream_follows WHERE streamer_id = ?', [req.user.id]);
    followers.forEach((f) => {
      io.to('user:' + f.follower_id).emit('stream:live', { username: req.user.username, title, streamId: id });
    });
    res.json({ id });
  })
);

app.post(
  '/api/streams/end',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE streams SET is_live = 0 WHERE user_id = ?', [req.user.id]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/streams',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { game } = req.query;
    const conditions = ['is_live = 1'];
    const params = [];
    if (game) {
      conditions.push('game = ?');
      params.push(game);
    }
    const rows = await db.all(
      `SELECT * FROM streams WHERE ${conditions.join(' AND ')} ORDER BY started_at DESC LIMIT 50`,
      params
    );
    res.json(rows);
  })
);

app.post(
  '/api/streams/follow/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('INSERT OR IGNORE INTO stream_follows (id, follower_id, streamer_id) VALUES (?, ?, ?)', [
      uuidv4(),
      req.user.id,
      req.params.userId,
    ]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/streams/follow/:userId',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM stream_follows WHERE follower_id = ? AND streamer_id = ?', [req.user.id, req.params.userId]);
    res.json({ ok: true });
  })
);

// ---------- EVENTOS ----------

app.post(
  '/api/events',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name, game, description, event_date, max_participants, category } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Nome do evento é obrigatório' });
    const id = uuidv4();
    await db.run(
      'INSERT INTO events (id, category, name, game, description, event_date, max_participants, created_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        id,
        category || activeServerCategoryFallback(req),
        String(name).slice(0, 100),
        (game || '').slice(0, 60),
        (description || '').slice(0, 500),
        event_date || null,
        max_participants ? Math.max(1, parseInt(max_participants, 10)) : null,
        req.user.id,
      ]
    );
    createFeedPost(req.user, 'event', `criou o evento "${name}"`, 'event', id);
    res.json(await db.get('SELECT * FROM events WHERE id = ?', [id]));
  })
);
function activeServerCategoryFallback(req) {
  return (req.body && req.body.category) || null;
}

app.get(
  '/api/events',
  requireAuth,
  asyncHandler(async (req, res) => {
    const events = await db.all(
      "SELECT * FROM events WHERE event_date IS NULL OR event_date >= date('now') ORDER BY event_date IS NULL, event_date ASC LIMIT 50"
    );
    if (events.length === 0) return res.json([]);
    const ids = events.map((e) => e.id);
    const placeholders = ids.map(() => '?').join(',');
    const countRows = await db.all(
      `SELECT event_id, COUNT(*) as c FROM event_participants WHERE event_id IN (${placeholders}) GROUP BY event_id`,
      ids
    );
    const myRows = await db.all(
      `SELECT event_id FROM event_participants WHERE event_id IN (${placeholders}) AND user_id = ?`,
      [...ids, req.user.id]
    );
    const countMap = Object.fromEntries(countRows.map((r) => [r.event_id, Number(r.c)]));
    const myIds = new Set(myRows.map((r) => r.event_id));
    res.json(events.map((e) => ({ ...e, participant_count: countMap[e.id] || 0, is_registered: myIds.has(e.id) })));
  })
);

app.post(
  '/api/events/:id/register',
  requireAuth,
  asyncHandler(async (req, res) => {
    const event = await db.get('SELECT * FROM events WHERE id = ?', [req.params.id]);
    if (!event) return res.status(404).json({ error: 'Evento não encontrado' });
    if (event.max_participants) {
      const countRow = await db.get('SELECT COUNT(*) as c FROM event_participants WHERE event_id = ?', [event.id]);
      if (Number(countRow.c) >= event.max_participants) return res.status(400).json({ error: 'Evento lotado' });
    }
    await db.run('INSERT OR IGNORE INTO event_participants (id, event_id, user_id) VALUES (?, ?, ?)', [
      uuidv4(),
      event.id,
      req.user.id,
    ]);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/events/:id/register',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM event_participants WHERE event_id = ? AND user_id = ?', [req.params.id, req.user.id]);
    res.json({ ok: true });
  })
);

// ---------- LOJA (gasta NEXT Coins em itens cosméticos) ----------

app.get(
  '/api/me/coins',
  requireAuth,
  asyncHandler(async (req, res) => {
    const history = await db.all(
      'SELECT * FROM coin_transactions WHERE user_id = ? ORDER BY created_at DESC LIMIT 20',
      [req.user.id]
    );
    res.json({ balance: req.user.coins || 0, history });
  })
);

app.get(
  '/api/shop',
  requireAuth,
  asyncHandler(async (req, res) => {
    const items = await db.all('SELECT * FROM shop_items WHERE active = 1 ORDER BY cost ASC');
    const owned = await db.all('SELECT item_id FROM coin_purchases WHERE user_id = ?', [req.user.id]);
    const ownedIds = new Set(owned.map((o) => o.item_id));
    res.json(items.map((i) => ({ ...i, owned: ownedIds.has(i.id) })));
  })
);

app.post(
  '/api/shop/:id/purchase',
  requireAuth,
  asyncHandler(async (req, res) => {
    const item = await db.get('SELECT * FROM shop_items WHERE id = ? AND active = 1', [req.params.id]);
    if (!item) return res.status(404).json({ error: 'Item não encontrado' });
    const already = await db.get('SELECT id FROM coin_purchases WHERE user_id = ? AND item_id = ?', [
      req.user.id,
      item.id,
    ]);
    if (already) return res.status(409).json({ error: 'Você já tem esse item' });
    if ((req.user.coins || 0) < item.cost) return res.status(400).json({ error: 'NEXT Coins insuficientes' });
    await db.run('UPDATE users SET coins = coins - ? WHERE id = ?', [item.cost, req.user.id]);
    await db.run('INSERT INTO coin_transactions (id, user_id, amount, reason) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      req.user.id,
      -item.cost,
      `Compra: ${item.name}`,
    ]);
    await db.run('INSERT INTO coin_purchases (id, user_id, item_id) VALUES (?, ?, ?)', [uuidv4(), req.user.id, item.id]);
    res.json({ ok: true });
  })
);

// Controle administrativo da economia (item 22 do plano) — só admin cria
// item na loja ou concede moedas manualmente.
app.post(
  '/api/admin/shop-items',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { name, description, type, cost, image } = req.body || {};
    if (!name || !cost) return res.status(400).json({ error: 'Nome e custo são obrigatórios' });
    const id = uuidv4();
    await db.run('INSERT INTO shop_items (id, name, description, type, cost, image) VALUES (?, ?, ?, ?, ?, ?)', [
      id,
      String(name).slice(0, 80),
      (description || '').slice(0, 300),
      type || 'cosmetico',
      Math.max(1, parseInt(cost, 10) || 1),
      image || null,
    ]);
    logAudit(req.user, 'create_shop_item', 'shop_item', id, { name });
    res.json(await db.get('SELECT * FROM shop_items WHERE id = ?', [id]));
  })
);

app.delete(
  '/api/admin/shop-items/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE shop_items SET active = 0 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);

app.post(
  '/api/admin/users/:id/grant-coins',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const amount = parseInt((req.body || {}).amount, 10);
    if (!amount) return res.status(400).json({ error: 'Quantidade inválida' });
    await grantCoins(req.params.id, amount, `Concedido por admin: ${req.user.username}`);
    logAudit(req.user, 'grant_coins', 'user', req.params.id, { amount });
    res.json({ ok: true });
  })
);

// ---------- ORGANIZAÇÕES DE ESPORTS ----------

app.post(
  '/api/organizations',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name, description, logo } = req.body || {};
    if (!name || name.trim().length < 2) return res.status(400).json({ error: 'Nome inválido' });
    const existing = await db.get('SELECT id FROM organizations WHERE name = ?', [name.trim()]);
    if (existing) return res.status(409).json({ error: 'Já existe uma organização com esse nome' });
    const id = uuidv4();
    await db.run('INSERT INTO organizations (id, name, description, logo, owner_id) VALUES (?, ?, ?, ?, ?)', [
      id,
      name.trim().slice(0, 80),
      (description || '').slice(0, 500),
      logo || null,
      req.user.id,
    ]);
    res.json(await db.get('SELECT * FROM organizations WHERE id = ?', [id]));
  })
);

app.get(
  '/api/organizations',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM organizations ORDER BY created_at DESC LIMIT 100'));
  })
);

app.get(
  '/api/organizations/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const org = await db.get('SELECT * FROM organizations WHERE id = ?', [req.params.id]);
    if (!org) return res.status(404).json({ error: 'Organização não encontrada' });
    const teams = await db.all(
      `SELECT t.* FROM organization_teams ot JOIN teams t ON t.id = ot.team_id WHERE ot.org_id = ?`,
      [org.id]
    );
    const sponsors = await db.all('SELECT * FROM organization_sponsors WHERE org_id = ?', [org.id]);
    const tryouts = await db.all('SELECT * FROM org_tryouts WHERE org_id = ? ORDER BY created_at DESC', [org.id]);
    res.json({ ...org, teams, sponsors, tryouts });
  })
);

app.post(
  '/api/organizations/:id/sponsors',
  requireAuth,
  asyncHandler(async (req, res) => {
    const org = await db.get('SELECT * FROM organizations WHERE id = ?', [req.params.id]);
    if (!org) return res.status(404).json({ error: 'Organização não encontrada' });
    if (org.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Sem permissão' });
    const { name, logo_url } = req.body || {};
    if (!name) return res.status(400).json({ error: 'Nome do patrocinador é obrigatório' });
    await db.run('INSERT INTO organization_sponsors (id, org_id, name, logo_url) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      org.id,
      String(name).slice(0, 80),
      logo_url || null,
    ]);
    res.json({ ok: true });
  })
);

app.post(
  '/api/organizations/:id/teams',
  requireAuth,
  asyncHandler(async (req, res) => {
    const org = await db.get('SELECT * FROM organizations WHERE id = ?', [req.params.id]);
    if (!org) return res.status(404).json({ error: 'Organização não encontrada' });
    if (org.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Sem permissão' });
    const { team_id } = req.body || {};
    const team = await db.get('SELECT id FROM teams WHERE id = ?', [team_id]);
    if (!team) return res.status(404).json({ error: 'Time não encontrado' });
    await db.run('INSERT OR IGNORE INTO organization_teams (id, org_id, team_id) VALUES (?, ?, ?)', [
      uuidv4(),
      org.id,
      team_id,
    ]);
    res.json({ ok: true });
  })
);

// Seletivas ("publicação de seletivas" + "busca de jogadores" do item 29)
app.post(
  '/api/organizations/:id/tryouts',
  requireAuth,
  asyncHandler(async (req, res) => {
    const org = await db.get('SELECT * FROM organizations WHERE id = ?', [req.params.id]);
    if (!org) return res.status(404).json({ error: 'Organização não encontrada' });
    if (org.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Sem permissão' });
    const { title, game, description } = req.body || {};
    if (!title) return res.status(400).json({ error: 'Título é obrigatório' });
    const id = uuidv4();
    await db.run('INSERT INTO org_tryouts (id, org_id, title, game, description) VALUES (?, ?, ?, ?, ?)', [
      id,
      org.id,
      String(title).slice(0, 100),
      (game || '').slice(0, 60),
      (description || '').slice(0, 500),
    ]);
    res.json(await db.get('SELECT * FROM org_tryouts WHERE id = ?', [id]));
  })
);

app.get(
  '/api/tryouts',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT t.*, o.name as org_name FROM org_tryouts t JOIN organizations o ON o.id = t.org_id ORDER BY t.created_at DESC LIMIT 50`
    );
    res.json(rows);
  })
);

app.post(
  '/api/tryouts/:id/apply',
  requireAuth,
  asyncHandler(async (req, res) => {
    const tryout = await db.get('SELECT * FROM org_tryouts WHERE id = ?', [req.params.id]);
    if (!tryout) return res.status(404).json({ error: 'Seletiva não encontrada' });
    await db.run('INSERT OR IGNORE INTO org_tryout_applications (id, tryout_id, user_id, message) VALUES (?, ?, ?, ?)', [
      uuidv4(),
      tryout.id,
      req.user.id,
      ((req.body || {}).message || '').slice(0, 300),
    ]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/tryouts/:id/applications',
  requireAuth,
  asyncHandler(async (req, res) => {
    const tryout = await db.get('SELECT * FROM org_tryouts WHERE id = ?', [req.params.id]);
    if (!tryout) return res.status(404).json({ error: 'Seletiva não encontrada' });
    const org = await db.get('SELECT owner_id FROM organizations WHERE id = ?', [tryout.org_id]);
    if (org.owner_id !== req.user.id && !req.user.is_admin) return res.status(403).json({ error: 'Sem permissão' });
    const rows = await db.all(
      `SELECT a.*, u.username, u.avatar FROM org_tryout_applications a JOIN users u ON u.id = a.user_id WHERE a.tryout_id = ?`,
      [tryout.id]
    );
    res.json(rows);
  })
);

// ---------- MARKETPLACE GAMER (divulgação de perfis profissionais — sem processar pagamento) ----------

app.put(
  '/api/marketplace/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { category, title, description, portfolio_url, rate_display } = req.body || {};
    const validCategories = ['designer', 'editor', 'coach', 'desenvolvedor', 'caster', 'criador_conteudo'];
    if (!validCategories.includes(category)) return res.status(400).json({ error: 'Categoria inválida' });
    if (!title) return res.status(400).json({ error: 'Título é obrigatório' });
    const existing = await db.get('SELECT id FROM marketplace_profiles WHERE user_id = ?', [req.user.id]);
    if (existing) {
      await db.run(
        'UPDATE marketplace_profiles SET category = ?, title = ?, description = ?, portfolio_url = ?, rate_display = ? WHERE id = ?',
        [category, title.slice(0, 100), (description || '').slice(0, 500), portfolio_url || null, rate_display || null, existing.id]
      );
    } else {
      await db.run(
        `INSERT INTO marketplace_profiles (id, user_id, category, title, description, portfolio_url, rate_display)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [uuidv4(), req.user.id, category, title.slice(0, 100), (description || '').slice(0, 500), portfolio_url || null, rate_display || null]
      );
    }
    res.json(await db.get('SELECT * FROM marketplace_profiles WHERE user_id = ?', [req.user.id]));
  })
);

app.delete(
  '/api/marketplace/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM marketplace_profiles WHERE user_id = ?', [req.user.id]);
    res.json({ ok: true });
  })
);

app.get(
  '/api/marketplace',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { category } = req.query;
    const conditions = [];
    const params = [];
    if (category) {
      conditions.push('mp.category = ?');
      params.push(category);
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const rows = await db.all(
      `SELECT mp.*, u.username, u.avatar,
        (SELECT AVG(rating) FROM marketplace_reviews WHERE profile_id = mp.id) as avg_rating,
        (SELECT COUNT(*) FROM marketplace_reviews WHERE profile_id = mp.id) as review_count
       FROM marketplace_profiles mp JOIN users u ON u.id = mp.user_id ${where} ORDER BY mp.created_at DESC LIMIT 100`,
      params
    );
    res.json(rows);
  })
);

app.post(
  '/api/marketplace/:profileId/review',
  requireAuth,
  asyncHandler(async (req, res) => {
    const profile = await db.get('SELECT * FROM marketplace_profiles WHERE id = ?', [req.params.profileId]);
    if (!profile) return res.status(404).json({ error: 'Perfil não encontrado' });
    if (profile.user_id === req.user.id) return res.status(400).json({ error: 'Não dá pra avaliar seu próprio perfil' });
    const rating = Math.max(1, Math.min(5, parseInt((req.body || {}).rating, 10) || 0));
    if (!rating) return res.status(400).json({ error: 'Nota precisa ser de 1 a 5' });
    await db.run(
      `INSERT INTO marketplace_reviews (id, profile_id, reviewer_id, rating, comment) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(profile_id, reviewer_id) DO UPDATE SET rating = excluded.rating, comment = excluded.comment`,
      [uuidv4(), profile.id, req.user.id, rating, ((req.body || {}).comment || '').slice(0, 300)]
    );
    res.json({ ok: true });
  })
);

// ---------- INTEGRAÇÕES EXTERNAS ----------
// IMPORTANTE: isso NÃO é OAuth de verdade — não temos (nem poderíamos gerar
// sozinhos) credenciais de desenvolvedor da Steam/Twitch/Riot/Epic/Xbox/
// PlayStation/Ubisoft/Battle.net. O que existe aqui é um diretório onde a
// pessoa informa seu nome de usuário em cada plataforma (auto-declarado, sem
// verificação), só pra aparecer no perfil — igual muita gente já faz com
// "meu Steam: fulano123" na bio. Pra virar OAuth de verdade, o dono do site
// precisa registrar um app em cada plataforma e configurar as credenciais
// (client id/secret) como variável de ambiente aqui no servidor; o código
// server-side ficaria pronto pra receber isso, mas não inventamos a conexão.
const SUPPORTED_INTEGRATION_PROVIDERS = [
  'steam',
  'twitch',
  'youtube',
  'riot_games',
  'epic_games',
  'xbox',
  'playstation',
  'ubisoft',
  'battlenet',
];

app.get(
  '/api/integrations',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all('SELECT provider, external_username, connected_at FROM external_integrations WHERE user_id = ?', [
      req.user.id,
    ]);
    const connected = Object.fromEntries(rows.map((r) => [r.provider, r]));
    res.json(
      SUPPORTED_INTEGRATION_PROVIDERS.map((p) => ({
        provider: p,
        connected: !!connected[p],
        external_username: connected[p] ? connected[p].external_username : null,
      }))
    );
  })
);

app.post(
  '/api/integrations/:provider/connect',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!SUPPORTED_INTEGRATION_PROVIDERS.includes(req.params.provider)) {
      return res.status(400).json({ error: 'Plataforma não suportada' });
    }
    const { external_username } = req.body || {};
    if (!external_username) return res.status(400).json({ error: 'Informe seu nome de usuário nessa plataforma' });
    await db.run(
      `INSERT INTO external_integrations (id, user_id, provider, external_username) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET external_username = excluded.external_username`,
      [uuidv4(), req.user.id, req.params.provider, String(external_username).slice(0, 60)]
    );
    res.json({
      ok: true,
      note: 'Conexão auto-declarada (sem OAuth verificado) — o administrador do site pode configurar OAuth real depois.',
    });
  })
);

app.delete(
  '/api/integrations/:provider',
  requireAuth,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM external_integrations WHERE user_id = ? AND provider = ?', [
      req.user.id,
      req.params.provider,
    ]);
    res.json({ ok: true });
  })
);

// Feed de atividade recente pra tela de início (mensagens reais de todos os
// canais, sem as bloqueadas/apagadas).
app.get(
  '/api/activity',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT m.id, m.channel_id, m.user_id, m.username, m.content, m.created_at, c.name as channel_name, c.category
       FROM messages m
       JOIN channels c ON c.id = m.channel_id
       WHERE m.deleted = 0 AND m.user_id != 'system-bot'
       ORDER BY m.created_at DESC
       LIMIT 15`
    );
    res.json(rows);
  })
);

// Versão atual do app + o que mudou nela — o frontend consulta essa rota de
// tempos em tempos (e quando o socket reconecta) pra saber se o site foi
// atualizado enquanto a pessoa estava com a aba aberta, e mostrar o aviso.
// Sem requireAuth de propósito: precisa funcionar até na tela de login.
app.get('/api/version', (req, res) => {
  const latest = CHANGELOG[0] || null;
  res.json({
    version: APP_VERSION,
    date: latest ? latest.date : null,
    changes: latest ? latest.changes : [],
  });
});

// Estatísticas gerais da plataforma pra tela de início. Os deltas
// ("novos esta semana") são contagens reais (usuários/servidores criados
// nos últimos 7 dias) — nada inventado, diferente de um "+12" decorativo.
app.get(
  '/api/stats',
  // Sem requireAuth de propósito: são só contagens (nada pessoal), usadas
  // também na landing pública antes do login.
  asyncHandler(async (req, res) => {
    // BUG CORRIGIDO: a query de "servidores novos" usava a tabela `servers`
    // (que só tem linha pra quem configurou descrição/regras/ícone — nem
    // todo servidor tem) e um WHERE created_at que essa tabela nem possui
    // (só tem updated_at) — dava erro toda vez e derrubava a rota INTEIRA
    // com 500, fazendo até members/servers/tournaments (que sempre
    // funcionaram) virarem "undefined" na tela. "Servidor" aqui sempre foi
    // "categoria distinta em channels" (é assim que o resto do app conta),
    // então o "novo esta semana" agora usa a mesma fonte: categoria cujo
    // canal mais antigo foi criado nos últimos 7 dias.
    const [users, servers, tournaments, newUsers, newServers, playingNow] = await Promise.all([
      db.get('SELECT COUNT(*) as c FROM users WHERE is_banned = 0'),
      db.get('SELECT COUNT(DISTINCT category) as c FROM channels'),
      db.get('SELECT COUNT(*) as c FROM tournaments'),
      db.get("SELECT COUNT(*) as c FROM users WHERE is_banned = 0 AND created_at >= datetime('now', '-7 days')"),
      db.get(
        `SELECT COUNT(*) as c FROM (
           SELECT category, MIN(created_at) as first_created FROM channels GROUP BY category
         ) t WHERE first_created >= datetime('now', '-7 days')`
      ),
      db.get("SELECT COUNT(*) as c FROM users WHERE is_banned = 0 AND status_message IS NOT NULL AND status_message != ''"),
    ]);
    res.json({
      members: Number(users.c),
      servers: Number(servers.c),
      tournaments: Number(tournaments.c),
      new_members_week: Number(newUsers.c),
      new_servers_week: Number(newServers.c),
      // "Jogando agora" real exigiria saber quem tá online neste exato
      // instante (isso só o servidor com sockets ativos sabe) — aqui é uma
      // aproximação server-side (quantos têm status de jogo definido), o
      // número exato de quem tá online agora já vem por socket no cliente.
      playing_now_approx: Number(playingNow.c),
    });
  })
);

app.get(
  '/api/channels/:id/messages',
  requireAuth,
  asyncHandler(async (req, res) => {
    const access = await requireChannelAccess(req.params.id, req.user);
    if (!access.ok) return res.status(access.status).json({ error: access.error });
    const rows = await db.all(
      'SELECT id, channel_id, user_id, username, content, edited, pinned, thread_parent_id, attachment, created_at FROM messages WHERE channel_id = ? AND deleted = 0 ORDER BY created_at DESC LIMIT 50',
      [req.params.id]
    );
    const messages = rows.reverse();
    messages.forEach((m) => {
      if (m.attachment) {
        try {
          m.attachment = JSON.parse(m.attachment);
        } catch (_) {
          m.attachment = null;
        }
      }
    });
    if (messages.length > 0) {
      const ids = messages.map((m) => m.id);
      const placeholders = ids.map(() => '?').join(',');
      const reactionRows = await db.all(
        `SELECT message_id, user_id, emoji FROM message_reactions WHERE message_id IN (${placeholders})`,
        ids
      );
      const byMessage = {};
      reactionRows.forEach((r) => {
        if (!byMessage[r.message_id]) byMessage[r.message_id] = {};
        if (!byMessage[r.message_id][r.emoji]) byMessage[r.message_id][r.emoji] = { emoji: r.emoji, count: 0, reacted: false };
        byMessage[r.message_id][r.emoji].count++;
        if (r.user_id === req.user.id) byMessage[r.message_id][r.emoji].reacted = true;
      });
      messages.forEach((m) => {
        m.reactions = byMessage[m.id] ? Object.values(byMessage[m.id]) : [];
      });
    }
    res.json(messages);
  })
);

// Limpa todas as mensagens de um canal/DM de uma vez — poder de moderador,
// só pra admins do site (não é algo que qualquer usuário ou a IA pode fazer).
// Apaga por soft-delete (mesmo campo "deleted" do apagar individual), então
// fica no banco pra auditoria, só some da visualização normal.
app.post(
  '/api/channels/:id/clear',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE messages SET deleted = 1 WHERE channel_id = ?', [req.params.id]);
    io.to(req.params.id).emit('chat:cleared', { channel_id: req.params.id });
    logAudit(req.user, 'clear_channel', 'channel', req.params.id);
    res.json({ ok: true });
  })
);

// Confere se a pessoa pode gerenciar mensagens (fixar, apagar de outros) num
// canal — tanto salas de servidor quanto DMs (nas DMs, qualquer um dos dois
// participantes pode fixar/desfixar, já que não existe cargo lá).
async function canManageChannelMessages(channelId, user) {
  if (channelId.startsWith('dm::')) {
    const parts = channelId.split('::');
    return parts[1] === user.id || parts[2] === user.id;
  }
  const channel = await db.get('SELECT category FROM channels WHERE id = ?', [channelId]);
  if (!channel) return false;
  return hasServerPermission(channel.category, user, 'manage_channels');
}

// ---------- MENSAGENS FIXADAS ----------

app.post(
  '/api/messages/:id/pin',
  requireAuth,
  asyncHandler(async (req, res) => {
    const message = await db.get('SELECT id, channel_id FROM messages WHERE id = ? AND deleted = 0', [req.params.id]);
    if (!message) return res.status(404).json({ error: 'Mensagem não encontrada' });
    if (!(await canManageChannelMessages(message.channel_id, req.user))) {
      return res.status(403).json({ error: 'Você não tem permissão pra fixar mensagens nesse canal' });
    }
    await db.run('UPDATE messages SET pinned = 1 WHERE id = ?', [message.id]);
    io.to(message.channel_id).emit('message:pinned', { id: message.id, channel_id: message.channel_id, pinned: true });
    res.json({ ok: true });
  })
);

app.post(
  '/api/messages/:id/unpin',
  requireAuth,
  asyncHandler(async (req, res) => {
    const message = await db.get('SELECT id, channel_id FROM messages WHERE id = ?', [req.params.id]);
    if (!message) return res.status(404).json({ error: 'Mensagem não encontrada' });
    if (!(await canManageChannelMessages(message.channel_id, req.user))) {
      return res.status(403).json({ error: 'Você não tem permissão pra desfixar mensagens nesse canal' });
    }
    await db.run('UPDATE messages SET pinned = 0 WHERE id = ?', [message.id]);
    io.to(message.channel_id).emit('message:pinned', { id: message.id, channel_id: message.channel_id, pinned: false });
    res.json({ ok: true });
  })
);

app.get(
  '/api/channels/:id/pinned',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      'SELECT id, channel_id, user_id, username, content, created_at FROM messages WHERE channel_id = ? AND pinned = 1 AND deleted = 0 ORDER BY created_at DESC',
      [req.params.id]
    );
    res.json(rows);
  })
);

// ---------- BUSCA DE MENSAGENS ----------

app.get(
  '/api/channels/:id/search',
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json([]);
    const rows = await db.all(
      `SELECT id, channel_id, user_id, username, content, created_at FROM messages
       WHERE channel_id = ? AND deleted = 0 AND content LIKE ? ORDER BY created_at DESC LIMIT 50`,
      [req.params.id, `%${q}%`]
    );
    res.json(rows);
  })
);

// ---------- BUSCA GLOBAL (item 13 do plano) ----------
// Uma busca só no topo que cobre jogadores, servidores, torneios e clipes de
// uma vez, com resultados separados por categoria — pensada tanto pro
// dropdown de sugestões (poucos resultados, digitando) quanto pra uma
// eventual página de resultados completa.

app.get(
  '/api/search',
  requireAuth,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ players: [], servers: [], tournaments: [], clips: [] });
    const like = `%${q}%`;
    const limit = Math.min(Number(req.query.limit) || 6, 20);

    // Se veio um identificador completo (@Username#1234 ou Username#1234),
    // a busca vira exata pra esse par username+discriminator — item da
    // auditoria de hashtag: "a pesquisa deve retornar exatamente o usuário
    // correspondente" quando usado o identificador completo.
    const parsedTag = parseUserTag(q);
    const playersQuery = parsedTag.discriminator
      ? db.all(
          `SELECT id, username, discriminator, username_tag, avatar, avatar_frame, status_message, is_admin, is_verified, verified_gold
           FROM users WHERE is_banned = 0 AND username = ? AND discriminator = ? AND id != ?`,
          [parsedTag.username, parsedTag.discriminator, req.user.id]
        )
      : db.all(
          `SELECT id, username, discriminator, username_tag, avatar, avatar_frame, status_message, is_admin, is_verified, verified_gold
           FROM users WHERE is_banned = 0 AND username LIKE ? AND id != ? ORDER BY username LIMIT ?`,
          [like, req.user.id, limit]
        );

    const [players, serversRaw, tournaments, clips] = await Promise.all([
      playersQuery,
      db.all(
        `SELECT s.category, s.icon, s.description,
          (SELECT COUNT(*) FROM server_members WHERE category = s.category) as member_count
         FROM servers s WHERE s.discoverable = 1 AND s.category LIKE ? ORDER BY member_count DESC LIMIT ?`,
        [like, limit]
      ),
      db.all(
        `SELECT id, category, name, game, event_date, max_slots,
          (SELECT COUNT(*) FROM tournament_registrations WHERE tournament_id = tournaments.id) as registered
         FROM tournaments WHERE name LIKE ? OR game LIKE ? ORDER BY created_at DESC LIMIT ?`,
        [like, like, limit]
      ),
      db.all(
        `SELECT id, user_id, username, title, game, video_url, views, created_at
         FROM clips WHERE title LIKE ? OR game LIKE ? ORDER BY views DESC LIMIT ?`,
        [like, like, limit]
      ),
    ]);

    const myMemberships = await db.all('SELECT category FROM server_members WHERE user_id = ?', [req.user.id]);
    const myCategories = new Set(myMemberships.map((m) => m.category));
    const servers = serversRaw.map((s) => ({ ...s, is_member: myCategories.has(s.category) }));

    res.json({ players, servers, tournaments, clips });
  })
);

// ---------- SLOW MODE E CANAL SOMENTE-LEITURA ----------

app.patch(
  '/api/channels/:id/settings',
  requireAuth,
  asyncHandler(async (req, res) => {
    const channel = await db.get('SELECT id, category FROM channels WHERE id = ?', [req.params.id]);
    if (!channel) return res.status(404).json({ error: 'Canal não encontrado' });
    const canManage = await hasServerPermission(channel.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra configurar esse canal' });

    const { slow_mode_seconds, read_only, name, video_enabled, rules } = req.body || {};
    if (typeof slow_mode_seconds === 'number') {
      const clamped = Math.max(0, Math.min(21600, Math.floor(slow_mode_seconds)));
      await db.run('UPDATE channels SET slow_mode_seconds = ? WHERE id = ?', [clamped, channel.id]);
    }
    if (typeof read_only === 'boolean') {
      await db.run('UPDATE channels SET read_only = ? WHERE id = ?', [read_only ? 1 : 0, channel.id]);
    }
    if (typeof video_enabled === 'boolean') {
      await db.run('UPDATE channels SET video_enabled = ? WHERE id = ?', [video_enabled ? 1 : 0, channel.id]);
    }
    if (typeof rules === 'string') {
      if (rules.length > 2000) return res.status(400).json({ error: 'Regras do canal: máx. 2000 caracteres' });
      await db.run('UPDATE channels SET rules = ? WHERE id = ?', [rules.trim() || null, channel.id]);
    }
    if (typeof name === 'string') {
      const cleanName = name.trim().toLowerCase().replace(/\s+/g, '-').slice(0, 40);
      if (cleanName.length < 2) return res.status(400).json({ error: 'Nome precisa ter pelo menos 2 caracteres' });
      await db.run('UPDATE channels SET name = ? WHERE id = ?', [cleanName, channel.id]);
    }
    const updated = await db.get('SELECT id, name, slow_mode_seconds, read_only, video_enabled, rules FROM channels WHERE id = ?', [channel.id]);
    io.to(channel.id).emit('channel:settings-updated', updated);
    if (typeof name === 'string') io.to('server:' + channel.category).emit('channel:renamed', updated);
    res.json(updated);
  })
);

// ---------- CANAL PRIVADO POR CARGO ----------

app.get(
  '/api/channels/:id/access',
  requireAuth,
  asyncHandler(async (req, res) => {
    const channel = await db.get('SELECT id, category FROM channels WHERE id = ?', [req.params.id]);
    if (!channel) return res.status(404).json({ error: 'Canal não encontrado' });
    const canManage = await hasServerPermission(channel.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra configurar esse canal' });
    const rows = await db.all('SELECT role_id FROM channel_role_access WHERE channel_id = ?', [channel.id]);
    res.json({ role_ids: rows.map((r) => r.role_id) });
  })
);

// Substitui a lista inteira de cargos com acesso. role_ids: [] = remove a
// restrição (canal volta a ser visível pra todo mundo do servidor).
app.put(
  '/api/channels/:id/access',
  requireAuth,
  asyncHandler(async (req, res) => {
    const channel = await db.get('SELECT id, category FROM channels WHERE id = ?', [req.params.id]);
    if (!channel) return res.status(404).json({ error: 'Canal não encontrado' });
    const canManage = await hasServerPermission(channel.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra configurar esse canal' });

    const { role_ids } = req.body || {};
    if (!Array.isArray(role_ids)) return res.status(400).json({ error: 'role_ids precisa ser uma lista' });

    // Só aceita cargos que realmente existem nesse servidor — evita lixo/id inventado.
    const validRoles = await db.all('SELECT id FROM server_roles WHERE category = ?', [channel.category]);
    const validIds = new Set(validRoles.map((r) => r.id));
    const clean = [...new Set(role_ids.filter((id) => validIds.has(id)))];

    await db.run('DELETE FROM channel_role_access WHERE channel_id = ?', [channel.id]);
    for (const roleId of clean) {
      await db.run('INSERT INTO channel_role_access (id, channel_id, role_id) VALUES (?, ?, ?)', [
        uuidv4(),
        channel.id,
        roleId,
      ]);
    }
    logAudit(req.user, 'set_channel_access', 'channel', channel.id, { role_ids: clean });
    res.json({ role_ids: clean });
  })
);

// Apagar uma sala (canal de texto ou de voz), inclusive Salas Rápidas que
// alguém queira remover antes de todo mundo sair. Só quem gerencia canais no
// servidor pode. Se for uma sala de voz com gente conectada, todo mundo é
// tirado dela primeiro.
app.delete(
  '/api/channels/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const channel = await db.get('SELECT * FROM channels WHERE id = ?', [req.params.id]);
    if (!channel) return res.status(404).json({ error: 'Canal não encontrado' });
    const canManage = await hasServerPermission(channel.category, req.user, 'manage_channels');
    if (!canManage) return res.status(403).json({ error: 'Você não tem permissão pra apagar essa sala' });

    if (channel.type === 'voz' && voiceRooms.has(channel.id)) {
      voiceRooms.delete(channel.id);
      musicRooms.delete(channel.id);
    }

    const messageIds = (await db.all('SELECT id FROM messages WHERE channel_id = ?', [channel.id])).map((m) => m.id);
    for (const msgId of messageIds) {
      await db.run('DELETE FROM message_reactions WHERE message_id = ?', [msgId]);
    }
    await db.run('DELETE FROM messages WHERE channel_id = ?', [channel.id]);
    await db.run('DELETE FROM channel_role_access WHERE channel_id = ?', [channel.id]);
    await db.run('DELETE FROM channels WHERE id = ?', [channel.id]);

    logAudit(req.user, 'delete_channel', 'channel', channel.id, { name: channel.name, category: channel.category });
    io.emit('channel:deleted', { id: channel.id, category: channel.category });
    res.json({ ok: true });
  })
);

// Lista pública de usuários (pra painel de membros) — status online é
// combinado no cliente com o que chega em tempo real via socket.
app.get(
  '/api/users',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.json(
      await db.all(
        'SELECT id, username, discriminator, username_tag, avatar, avatar_frame, status_message, is_admin, is_verified, verified_gold FROM users WHERE is_banned = 0 AND id != ? ORDER BY username',
        [AI_BOT_USER_ID]
      )
    );
  })
);

// ---------- REPORTS (denúncia manual) ----------

app.post(
  '/api/reports',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { message_id, reported_user_id, reason } = req.body || {};
    if (!reason) return res.status(400).json({ error: 'Motivo da denúncia é obrigatório' });
    const id = uuidv4();
    await db.run(
      'INSERT INTO reports (id, message_id, reported_user_id, reporter_user_id, reason) VALUES (?, ?, ?, ?, ?)',
      [id, message_id || null, reported_user_id || null, req.user.id, reason]
    );
    res.json({ ok: true, id });
  })
);

// ---------- SUPPORT (fale com o suporte / reclamações) ----------
// Diferente de /api/reports (denúncia de UM USUÁRIO sobre OUTRO), isso é a
// pessoa falando direto com a Blue. De propósito NÃO usa requireAuth — se
// usasse, uma conta banida (que tecnicamente ainda pode ter cookie de sessão
// válido) ficaria sem conseguir reclamar/recorrer, e é exatamente esse tipo
// de gente que mais precisa desse canal. Então funciona logado (com ou sem
// e-mail confirmado) OU deslogado — nesse caso a pessoa preenche nome/e-mail
// na mão.
const supportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 8,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Muitas mensagens em pouco tempo. Aguarde alguns minutos e tente de novo.' },
});

app.post(
  '/api/support/tickets',
  supportLimiter,
  asyncHandler(async (req, res) => {
    const { category, subject, message } = req.body || {};
    if (!subject || !String(subject).trim() || !message || !String(message).trim()) {
      return res.status(400).json({ error: 'Preencha o assunto e a mensagem.' });
    }
    // 'bug' adicionado — item pedido: "reportar erro" do site, com popup
    // próprio (ver #modal-bug-report em index.html). Reaproveita 100% a
    // infraestrutura de suporte que já existe (mesma tabela, mesmo painel
    // admin) — só uma categoria nova, pra separar bug técnico de
    // reclamação/dúvida na hora de olhar os tickets.
    const validCategories = ['reclamacao', 'duvida', 'denuncia', 'conta_banida', 'cobranca', 'privacidade', 'bug', 'outro'];
    const categoryValue = validCategories.includes(category) ? category : 'outro';

    // Se tiver sessão válida (logado), usa os dados da conta — mesmo que a
    // conta esteja banida ou sem e-mail confirmado, isso aqui não passa pelo
    // requireAuth então não é bloqueado por nenhum dos dois casos.
    let userId = null;
    let username = null;
    let name = null;
    let email = null;
    if (req.session.userId) {
      const user = await db.get('SELECT id, username, email, full_name FROM users WHERE id = ?', [req.session.userId]);
      if (user) {
        userId = user.id;
        username = user.username;
        name = user.full_name || user.username;
        email = user.email;
      }
    }
    if (!email) {
      const { name: bodyName, email: bodyEmail } = req.body || {};
      if (!bodyEmail || !String(bodyEmail).trim().includes('@')) {
        return res.status(400).json({ error: 'Informe um e-mail válido pra gente poder responder.' });
      }
      name = (bodyName || '').slice(0, 100) || null;
      email = String(bodyEmail).trim().slice(0, 200);
    }

    const id = uuidv4();
    const cleanSubject = String(subject).trim().slice(0, 150);
    const cleanMessage = String(message).trim().slice(0, 4000);
    await db.run(
      `INSERT INTO support_tickets (id, user_id, username, name, email, category, subject, message)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, userId, username, name, email, categoryValue, cleanSubject, cleanMessage]
    );
    // Aviso por e-mail (além do badge/toast no painel) — não trava a
    // resposta esperando o envio, e nunca falha o ticket em si se o e-mail
    // der erro (o ticket já está salvo de qualquer forma).
    sendSupportTicketNotification({
      username,
      name,
      email,
      category: categoryValue,
      subject: cleanSubject,
      message: cleanMessage,
    }).catch((err) => console.error('[support] erro ao avisar por e-mail:', err.message));
    res.json({ ok: true, id });
  })
);

const privacidade = registrarPrivacidade({
  app, db, io, uuidv4, requireAuth, asyncHandler, logAudit, cancelarAssinaturas, abrirTicket, isR2Configured, getR2Client, secret: SESSION_SECRET,
});
// Todo e-mail pra usuário leva o link de descadastro no rodapé.
setUnsubscribeResolver(async (email) => {
  const u = await db.get('SELECT id, marketing_opt_in FROM users WHERE email = ? OR backup_email = ?', [email, email]);
  return u ? { url: privacidade.linkDescadastro(u.id), optIn: !!u.marketing_opt_in } : null;
});

// ---------- ADMIN ----------

app.get(
  '/api/admin/support/tickets',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM support_tickets ORDER BY created_at DESC LIMIT 300'));
  })
);

app.post(
  '/api/admin/support/tickets/:id/respond',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { admin_response, status } = req.body || {};
    const validStatuses = ['aberto', 'respondido', 'fechado'];
    const statusValue = validStatuses.includes(status) ? status : 'respondido';
    await db.run(
      `UPDATE support_tickets
       SET admin_response = ?, status = ?, responded_by = ?, responded_at = datetime('now')
       WHERE id = ?`,
      [(admin_response || '').slice(0, 4000) || null, statusValue, req.user.username, req.params.id]
    );
    res.json({ ok: true });
  })
);

// Apagar UM ticket — pedido: "poder limpar as mensagens e eliminar" no
// painel de Suporte. Só exclui o registro do ticket em si (não afeta nada
// de conta/usuário), irreversível, por isso só admin e com confirmação no
// front (ver btn-ticket-delete em admin.js).
app.delete(
  '/api/admin/support/tickets/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM support_tickets WHERE id = ?', [req.params.id]);
    logAudit(req.user, 'delete_support_ticket', 'support_ticket', req.params.id, {});
    res.json({ ok: true });
  })
);

// "Limpar" em lote — pedido explícito do admin pra não precisar apagar um
// por um quando a lista enche de tickets já resolvidos/fechados. Por
// segurança, só aceita os dois filtros abaixo (nunca um DELETE sem WHERE):
// - status: 'fechado' -> limpa só os já fechados (uso comum, "limpar lixo")
// - all: true -> limpa a lista inteira (ação mais forte, exige confirmação
//   dupla no front antes de chamar isso)
app.delete(
  '/api/admin/support/tickets',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { status, all } = req.body || {};
    let result;
    if (all === true) {
      result = await db.run('DELETE FROM support_tickets');
    } else if (status === 'fechado') {
      result = await db.run("DELETE FROM support_tickets WHERE status = 'fechado'");
    } else {
      return res.status(400).json({ error: 'Informe status:"fechado" ou all:true pra confirmar o que limpar.' });
    }
    logAudit(req.user, 'bulk_clear_support_tickets', 'support_ticket', null, { status: status || null, all: !!all });
    res.json({ ok: true, deleted: result && typeof result.changes === 'number' ? result.changes : undefined });
  })
);

app.get(
  '/api/admin/reports',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM reports ORDER BY created_at DESC'));
  })
);

app.post(
  '/api/admin/reports/:id/resolve',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    const { status } = req.body || {};
    await db.run('UPDATE reports SET status = ? WHERE id = ?', [status || 'resolvido', req.params.id]);
    res.json({ ok: true });
  })
);

// ---------- INVESTIGAÇÃO DE CONVERSA (admin geral, com motivo obrigatório) ----------
// A pedido — admin geral consegue ver o histórico de mensagens de qualquer
// usuário, MAS só digitando um motivo (denúncia, suspeita etc.) toda vez, e
// cada acesso fica gravado pra sempre em admin_investigation_log (quem viu,
// de quem, quando, por quê). Isso é o que a LGPD pede de verdade: acesso a
// dado pessoal só com propósito legítimo e rastreável — não é "criptografia"
// no sentido literal (as mensagens continuam em texto normal no banco,
// como sempre foram, porque o app precisa disso pra funcionar pro usuário
// comum), é controle de acesso com auditoria. requireAdmin (não
// requireModerator) de propósito — só admin geral, não moderador parcial.
app.post(
  '/api/admin/investigate',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { targetUsername, reason, relatedReportId } = req.body || {};
    if (!targetUsername || typeof targetUsername !== 'string') {
      return res.status(400).json({ error: 'Informe o nome de usuário.' });
    }
    if (!reason || typeof reason !== 'string' || reason.trim().length < 5) {
      return res.status(400).json({ error: 'O motivo é obrigatório (mínimo 5 caracteres) — fica registrado no log de auditoria.' });
    }
    const target = await db.get('SELECT id, username, email FROM users WHERE username = ?', [targetUsername.trim()]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado.' });

    // Registra ANTES de devolver os dados — se der erro no meio, o acesso já
    // fica registrado (nunca some o rastro de uma tentativa real).
    const logId = uuidv4();
    await db.run(
      'INSERT INTO admin_investigation_log (id, admin_id, admin_username, target_user_id, target_username, reason, related_report_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [logId, req.user.id, req.user.username, target.id, target.username, reason.trim().slice(0, 500), relatedReportId || null]
    );
    logAudit(req.user, 'investigate_user_conversations', 'user', target.id, { reason: reason.trim().slice(0, 200) });

    // Últimas 300 mensagens (de qualquer canal/DM) da pessoa — dado pessoal
    // sensível, por isso o motivo obrigatório acima. Não inclui anexo em si
    // (só o texto), pra não abrir uma porta ainda maior sem necessidade.
    const messages = await db.all(
      `SELECT id, channel_id, content, created_at, deleted, flagged FROM messages
       WHERE user_id = ? ORDER BY created_at DESC LIMIT 300`,
      [target.id]
    );
    res.json({
      target: { id: target.id, username: target.username, email: target.email },
      messages,
      logId,
    });
  })
);

// Resumo por IA da conversa investigada — em vez do admin ter que ler tudo
// cru, a IA aponta o que parece relevante. Reaproveita o mesmo texto já
// carregado (não faz uma segunda consulta ao banco), então não amplia o
// acesso, só ajuda a interpretar o que já foi liberado acima.
app.post(
  '/api/admin/investigate/summarize',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { messages, targetUsername } = req.body || {};
    if (!Array.isArray(messages) || messages.length === 0) {
      return res.json({ summary: 'Sem mensagens pra resumir.' });
    }
    const joined = messages
      .slice(0, 300)
      .map((m) => String(m.content || '').slice(0, 300))
      .filter(Boolean)
      .join('\n---\n')
      .slice(0, 8000);
    if (!joined.trim()) return res.json({ summary: 'Sem texto pra resumir (mensagens só com anexo, sem texto).' });
    const prompt =
      `Você está ajudando um administrador a revisar o histórico de mensagens do usuário "${targetUsername || ''}" ` +
      'numa investigação com motivo já registrado. Resuma em português, de forma objetiva e neutra, os principais ' +
      'temas/tom das mensagens abaixo, e aponte claramente se algo parecer preocupante (assédio, ameaça, aliciamento, ' +
      'venda de item ilegal, spam, etc.) — sem inventar nada que não esteja no texto. Se não houver nada de anormal, diga isso ' +
      'claramente. Mensagens (mais recentes primeiro, separadas por ---):\n\n' +
      joined;
    const result = await callGroqText(prompt);
    // callGroqText espera um JSON de moderação — aqui é texto livre, então
    // chama a Groq diretamente em vez de reaproveitar o parser JSON dela.
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) return res.json({ summary: 'IA indisponível (GROQ_API_KEY não configurada) — leia as mensagens diretamente abaixo.' });
    try {
      const textModel = process.env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile';
      const apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({
          model: textModel,
          max_tokens: 500,
          messages: [{ role: 'user', content: prompt }],
        }),
      });
      if (!apiRes.ok) return res.json({ summary: 'Não consegui gerar o resumo agora — leia as mensagens diretamente abaixo.' });
      const data = await apiRes.json();
      const summary = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || 'Sem resumo.';
      res.json({ summary });
    } catch (err) {
      console.error('Erro ao resumir investigação:', err.message);
      res.json({ summary: 'Não consegui gerar o resumo agora — leia as mensagens diretamente abaixo.' });
    }
  })
);

app.get(
  '/api/admin/investigation-log',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM admin_investigation_log ORDER BY created_at DESC LIMIT 300'));
  })
);

// ---------- PROPRIETÁRIO/ROOT + IA COPILOTO ADMINISTRATIVA ----------
// Especificação: hierarquia ROOT > Administrador Global > IA > Dono do
// servidor > Administrador do servidor > Moderador > Membro. A IA NUNCA tem
// autoridade acima de um humano — ela analisa, detecta, sugere e aguarda
// autorização (ver runAiAnalysis mais abaixo). Nenhuma rota aqui executa
// punição/alteração sozinha a partir da IA; toda ação de verdade continua
// sendo feita pelas rotas normais de admin, só que a IA aponta pra onde
// olhar.

// Bootstrap: enquanto NINGUÉM na plataforma é ROOT, qualquer admin geral
// pode se tornar o primeiro (evita ficar travado sem dono nenhum). Depois
// que existe um ROOT, só um ROOT pode conceder/remover ROOT de outra conta
// (ver rota de baixo) — esta rota de bootstrap passa a recusar.
app.post(
  '/api/root/bootstrap',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const existingRoot = await db.get('SELECT id FROM users WHERE is_root = 1 LIMIT 1');
    if (existingRoot) {
      return res.status(400).json({ error: 'Já existe um proprietário (ROOT) nessa plataforma.' });
    }
    await db.run('UPDATE users SET is_root = 1 WHERE id = ?', [req.user.id]);
    logAudit(req.user, 'root_bootstrap', 'user', req.user.id, {});
    res.json({ ok: true });
  })
);

// Conceder/remover ROOT de outra conta — só quem já é ROOT pode fazer isso.
// REGRA FUNDAMENTAL do documento: nenhum cargo pode superar o ROOT, então só
// o próprio ROOT decide quem mais entra nesse nível.
app.post(
  '/api/root/users/:id/root',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    const { makeRoot } = req.body || {};
    const target = await db.get('SELECT id, username, is_root FROM users WHERE id = ?', [req.params.id]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
    if (target.id === req.user.id && !makeRoot) {
      return res.status(400).json({ error: 'Você não pode remover seu próprio ROOT por aqui — peça pra outro ROOT fazer isso.' });
    }
    await db.run('UPDATE users SET is_root = ? WHERE id = ?', [makeRoot ? 1 : 0, target.id]);
    logAudit(req.user, makeRoot ? 'root_grant' : 'root_revoke', 'user', target.id, { username: target.username });
    res.json({ ok: true });
  })
);

app.get(
  '/api/root/status',
  requireAuth,
  asyncHandler(async (req, res) => {
    const existingRoot = await db.get('SELECT id FROM users WHERE is_root = 1 LIMIT 1');
    res.json({ has_root: !!existingRoot, can_bootstrap: !existingRoot && !!req.user.is_admin });
  })
);

// Painel "NextGame Control Center" (item 24) — visão geral de toda a
// plataforma pro proprietário. Tudo aqui é leitura de dados reais do banco,
// nada calculado/fake.
app.get(
  '/api/root/overview',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    const [users, servers, messages24h, reportsPending, alertsPending] = await Promise.all([
      db.get('SELECT COUNT(*) as c FROM users'),
      db.get('SELECT COUNT(*) as c FROM servers'),
      db.get("SELECT COUNT(*) as c FROM messages WHERE created_at >= datetime('now', '-1 day')"),
      db.get("SELECT COUNT(*) as c FROM reports WHERE status = 'pendente'"),
      db.get("SELECT COUNT(*) as c FROM ai_alerts WHERE status = 'pendente'"),
    ]);
    const newUsersToday = await db.get("SELECT COUNT(*) as c FROM users WHERE created_at >= datetime('now', '-1 day')");
    const newUsers7d = await db.get("SELECT COUNT(*) as c FROM users WHERE created_at >= datetime('now', '-7 day')");
    // Chamadas de voz ativas agora — vem do Map em memória (voiceRooms),
    // mesma fonte que o painel de saúde do servidor já usa mais abaixo, não
    // uma tabela no banco (voz não é persistida, só enquanto dura a chamada).
    const voiceRoomsSnapshot = [...voiceRooms.entries()].filter(([, participants]) => participants.size > 0);
    const voiceParticipantsNow = voiceRoomsSnapshot.reduce((sum, [, participants]) => sum + participants.size, 0);
    res.json({
      users_total: users.c,
      users_online_now: io.sockets.sockets.size,
      new_users_today: newUsersToday.c,
      new_users_7d: newUsers7d.c,
      servers_total: servers.c,
      messages_24h: messages24h.c,
      reports_pending: reportsPending.c,
      ai_alerts_pending: alertsPending.c,
      voice_rooms_active: voiceRoomsSnapshot.length,
      voice_participants_now: voiceParticipantsNow,
    });
  })
);

// ---------- IA COPILOTO: análise real (não é enfeite, olha dado de verdade) ----------
// Fluxo do documento: ANALISAR → DETECTAR → SUGERIR → AVISAR → AGUARDAR
// AUTORIZAÇÃO. A cada rodada, olha denúncias, mensagens sinalizadas e
// servidores com configuração arriscada, e só cria um alerta novo se ainda
// não existir um "pendente" igual (evita spam repetido a cada execução).
async function runAiAnalysis() {
  try {
    const perms = (await db.get("SELECT * FROM ai_permissions WHERE id = 'default'")) || {};
    if (!perms.detect_problems) return; // IA desligada pra detecção, respeita o painel de permissões

    const newAlerts = [];

    // 1) Pico de denúncias nas últimas 24h vs média diária dos últimos 7 dias.
    if (perms.analyze_reports) {
      const today = await db.get("SELECT COUNT(*) as c FROM reports WHERE created_at >= datetime('now', '-1 day')");
      const last7d = await db.get("SELECT COUNT(*) as c FROM reports WHERE created_at >= datetime('now', '-7 day')");
      const avgDaily = last7d.c / 7;
      if (today.c >= 5 && (avgDaily === 0 || today.c >= avgDaily * 2)) {
        newAlerts.push({
          type: 'pico_denuncias',
          severity: 'alta',
          title: 'Aumento anormal de denúncias nas últimas 24h',
          description: `${today.c} denúncia(s) nas últimas 24h, contra uma média de ${avgDaily.toFixed(1)}/dia nos últimos 7 dias.`,
          suggested_action: 'Ver denúncias pendentes e analisar se há um padrão (mesmo usuário, mesmo servidor, mesmo tipo de conteúdo).',
        });
      }

      // 2) Usuário com múltiplas denúncias recentes e ainda não banido.
      const topReported = await db.all(
        `SELECT reported_user_id, COUNT(*) as c FROM reports
         WHERE created_at >= datetime('now', '-7 day') AND reported_user_id IS NOT NULL
         GROUP BY reported_user_id HAVING c >= 3 ORDER BY c DESC LIMIT 5`
      );
      for (const row of topReported) {
        const target = await db.get('SELECT id, username, is_banned FROM users WHERE id = ?', [row.reported_user_id]);
        if (target && !target.is_banned) {
          newAlerts.push({
            type: 'usuario_denunciado_repetido',
            severity: 'media',
            target_user_id: target.id,
            title: `Usuário "${target.username}" com ${row.c} denúncias em 7 dias`,
            description: `${row.c} denúncias diferentes contra "${target.username}" na última semana, e a conta ainda não foi banida/suspensa.`,
            suggested_action: 'Ver denúncias, analisar histórico de mensagens (via Investigação) e decidir se cabe suspensão/banimento.',
          });
        }
      }
    }

    // 3) Pico de mensagens sinalizadas pela moderação (BLUEX/Groq) nas últimas 24h.
    if (perms.analyze_servers) {
      const flaggedToday = await db.get("SELECT COUNT(*) as c FROM messages WHERE flagged = 1 AND created_at >= datetime('now', '-1 day')");
      const flagged7d = await db.get("SELECT COUNT(*) as c FROM messages WHERE flagged = 1 AND created_at >= datetime('now', '-7 day')");
      const avgFlaggedDaily = flagged7d.c / 7;
      if (flaggedToday.c >= 5 && (avgFlaggedDaily === 0 || flaggedToday.c >= avgFlaggedDaily * 2)) {
        newAlerts.push({
          type: 'pico_mensagens_sinalizadas',
          severity: 'alta',
          title: 'Aumento anormal de mensagens sinalizadas pela moderação',
          description: `${flaggedToday.c} mensagem(ns) sinalizada(s) nas últimas 24h, contra uma média de ${avgFlaggedDaily.toFixed(1)}/dia nos últimos 7 dias.`,
          suggested_action: 'Ver mensagens sinalizadas (aba Moderação) e confirmar se é ataque coordenado ou falso positivo do modelo.',
        });
      }

      // 4) Configuração potencialmente arriscada: servidor público (descobrível)
      // sem nenhuma regra definida.
      const riskyServers = await db.all(
        "SELECT category FROM servers WHERE discoverable = 1 AND (rules IS NULL OR rules = '') LIMIT 5"
      );
      for (const s of riskyServers) {
        newAlerts.push({
          type: 'servidor_publico_sem_regras',
          severity: 'baixa',
          server_category: s.category,
          title: `Servidor público "${s.category}" sem regras definidas`,
          description: 'Esse servidor está visível em Explorar (qualquer um entra) mas não tem regras cadastradas — dificulta moderação e expectativa dos membros.',
          suggested_action: 'Sugerir ao dono do servidor que cadastre regras em Informações e regras.',
        });
      }
    }

    for (const alert of newAlerts) {
      const dup = await db.get(
        "SELECT id FROM ai_alerts WHERE type = ? AND status = 'pendente' AND COALESCE(target_user_id,'') = COALESCE(?,'') AND COALESCE(server_category,'') = COALESCE(?,'')",
        [alert.type, alert.target_user_id || null, alert.server_category || null]
      );
      if (dup) continue; // já existe um alerta igual aberto, não duplica
      await db.run(
        `INSERT INTO ai_alerts (id, type, severity, server_category, target_user_id, title, description, suggested_action)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [uuidv4(), alert.type, alert.severity, alert.server_category || null, alert.target_user_id || null, alert.title, alert.description, alert.suggested_action || null]
      );
    }
  } catch (err) {
    console.error('Erro na análise da IA copiloto:', err.message);
    logError('ai_analysis', err);
  }
}

// ---------- MONITOR INTELIGENTE DE SAÚDE TÉCNICA (item pedido: "sistema
// inteligente... análise de tudo a cada 10 min... testes periódicos...
// coloca o Groq") ----------
// Diferente de runAiAnalysis (que olha COMPORTAMENTO: denúncias, conteúdo) —
// isso testa a SAÚDE TÉCNICA de verdade: banco, BLUEX, Groq, memória, taxa
// de erro e lag. Cada teste é uma chamada real, não estimativa. O Groq só
// RESUME o que os testes encontraram em português — ele não decide o status
// (isso é calculado por regra fixa, sempre confiável mesmo se o Groq falhar).
async function runTechnicalHealthCheck() {
  const checks = [];
  let overallStatus = 'saudavel';
  const bump = (level) => {
    if (level === 'critico') overallStatus = 'critico';
    else if (level === 'atencao' && overallStatus !== 'critico') overallStatus = 'atencao';
  };

  try {
    const t0 = Date.now();
    await db.get('SELECT 1 as ok');
    const ms = Date.now() - t0;
    checks.push({ name: 'Banco de dados', ok: true, detail: `Respondeu em ${ms}ms` });
    if (ms > 1000) bump('atencao');
  } catch (err) {
    checks.push({ name: 'Banco de dados', ok: false, detail: err.message });
    bump('critico');
  }

  if (process.env.GROQ_API_KEY) {
    try {
      const t0 = Date.now();
      const r = await fetch('https://api.groq.com/openai/v1/models', {
        headers: { Authorization: 'Bearer ' + process.env.GROQ_API_KEY },
      });
      const ms = Date.now() - t0;
      if (r.ok) {
        checks.push({ name: 'Groq (IA)', ok: true, detail: `Respondeu em ${ms}ms` });
      } else {
        checks.push({ name: 'Groq (IA)', ok: false, detail: `HTTP ${r.status}` });
        bump('atencao');
      }
    } catch (err) {
      checks.push({ name: 'Groq (IA)', ok: false, detail: err.message });
      bump('atencao');
    }
  } else {
    checks.push({ name: 'Groq (IA)', ok: false, detail: 'GROQ_API_KEY não configurada' });
  }

  if (isBluexConfigured()) {
    try {
      const t0 = Date.now();
      await bluexRequest('/v1/analyze-text', { text: 'teste automático de saúde do sistema' });
      const ms = Date.now() - t0;
      checks.push({ name: 'BLUEX (moderação externa)', ok: true, detail: `Respondeu em ${ms}ms` });
    } catch (err) {
      checks.push({ name: 'BLUEX (moderação externa)', ok: false, detail: err.message });
      bump('atencao'); // tem fallback pro Groq direto, por isso não é crítico
    }
  } else {
    checks.push({ name: 'BLUEX (moderação externa)', ok: true, detail: 'Não configurado — moderação usa Groq direto' });
  }

  const mem = process.memoryUsage();
  const rssMb = Math.round(mem.rss / 1024 / 1024);
  const pct = Math.round((rssMb / 512) * 100);
  checks.push({ name: 'Memória', ok: pct < 85, detail: `${rssMb}MB (${pct}% do limite do free tier do Render)` });
  if (pct >= 95) bump('critico');
  else if (pct >= 80) bump('atencao');

  const tenMinAgo = Date.now() - 10 * 60 * 1000;
  const recentErrCount = recentErrors.filter((e) => new Date(e.time).getTime() >= tenMinAgo).length;
  checks.push({ name: 'Erros recentes (10 min)', ok: recentErrCount < 5, detail: `${recentErrCount} erro(s) registrados` });
  if (recentErrCount >= 15) bump('critico');
  else if (recentErrCount >= 5) bump('atencao');

  const recentSlowCount = recentSlowRequests.filter((r) => new Date(r.time).getTime() >= tenMinAgo).length;
  checks.push({
    name: 'Requisições lentas (10 min)',
    ok: recentSlowCount < 10,
    detail: `${recentSlowCount} requisição(ões) acima de ${SLOW_REQUEST_MS}ms`,
  });
  if (recentSlowCount >= 30) bump('atencao');

  const voiceRoomsSnapshot = [...voiceRooms.entries()].filter(([, p]) => p.size > 0);
  checks.push({
    name: 'Salas de voz e canais',
    ok: true,
    detail: `${voiceRoomsSnapshot.length} sala(s) de voz ativa(s), ${voiceRoomsSnapshot.reduce((s, [, p]) => s + p.size, 0)} pessoa(s) conectada(s)`,
  });

  checks.push({ name: 'Conexões em tempo real', ok: true, detail: `${io.engine.clientsCount} socket(s) conectado(s) agora` });

  let summary = null;
  const apiKey = process.env.GROQ_API_KEY;
  if (apiKey) {
    const checksText = checks.map((c) => `- ${c.name}: ${c.ok ? 'OK' : 'PROBLEMA'} — ${c.detail}`).join('\n');
    const prompt =
      'Você é um assistente técnico monitorando a plataforma NEXT GAME. Analise os resultados dos testes ' +
      'automáticos abaixo e escreva um resumo curto (3 a 5 frases) em português, tom direto e técnico, dizendo ' +
      'se está tudo bem ou o que precisa de atenção, com uma sugestão prática se houver problema. Não invente ' +
      'nada além do que está listado.\n\n' +
      `Resultados dos testes:\n${checksText}\n\nStatus geral calculado por regra fixa: ${overallStatus}`;
    try {
      const textModel = process.env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile';
      const apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ model: textModel, max_tokens: 300, messages: [{ role: 'user', content: prompt }] }),
      });
      if (apiRes.ok) {
        const data = await apiRes.json();
        summary = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || null;
      }
    } catch (_) {}
  }
  if (!summary) {
    summary =
      overallStatus === 'saudavel'
        ? 'Tudo funcionando normalmente nos testes automáticos.'
        : 'Foram encontrados pontos de atenção — veja a lista de testes acima.';
  }

  await db.run('INSERT INTO health_checks (id, status, checks, summary) VALUES (?, ?, ?, ?)', [
    uuidv4(),
    overallStatus,
    JSON.stringify(checks),
    summary,
  ]);
  // Mantém só os últimos 500 registros — histórico útil sem crescer pra sempre.
  await db.run(
    'DELETE FROM health_checks WHERE id NOT IN (SELECT id FROM health_checks ORDER BY created_at DESC LIMIT 500)'
  );

  return { status: overallStatus, checks, summary };
}

app.get(
  '/api/admin/health-checks',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const rows = await db.all('SELECT * FROM health_checks ORDER BY created_at DESC LIMIT 50');
    res.json(rows.map((r) => ({ ...r, checks: JSON.parse(r.checks) })));
  })
);

app.post(
  '/api/admin/health-checks/run-now',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const result = await runTechnicalHealthCheck();
    res.json(result);
  })
);

app.get(
  '/api/root/ai/alerts',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM ai_alerts ORDER BY created_at DESC LIMIT 200'));
  })
);

app.post(
  '/api/root/ai/analyze',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    await runAiAnalysis();
    res.json({ ok: true });
  })
);

// Decisão humana sobre um alerta — nunca a IA decide sozinha. status pode
// ser: revisado (só marcou como visto), ignorado, ou acao_preparada
// (o ROOT registra qual ação vai tomar, mas a execução em si continua sendo
// feita nas telas normais de admin — aqui é só o registro/rastro).
app.post(
  '/api/root/ai/alerts/:id/resolve',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    const { status, note } = req.body || {};
    if (!['revisado', 'ignorado', 'acao_preparada'].includes(status)) {
      return res.status(400).json({ error: 'Status inválido' });
    }
    const alert = await db.get('SELECT * FROM ai_alerts WHERE id = ?', [req.params.id]);
    if (!alert) return res.status(404).json({ error: 'Alerta não encontrado' });
    await db.run(
      `UPDATE ai_alerts SET status = ?, reviewed_by = ?, reviewed_by_username = ?, reviewed_at = datetime('now'), resolution_note = ?
       WHERE id = ?`,
      [status, req.user.id, req.user.username, note || null, req.params.id]
    );
    await db.run(
      `INSERT INTO ai_action_log (id, alert_id, server_category, target_user_id, problem_detected, recommendation, action_executed, authorized_by, authorized_by_username, result)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        uuidv4(),
        alert.id,
        alert.server_category,
        alert.target_user_id,
        alert.title,
        alert.suggested_action,
        status === 'acao_preparada' ? (note || 'Ação preparada pelo proprietário') : null,
        req.user.id,
        req.user.username,
        status,
      ]
    );
    logAudit(req.user, 'ai_alert_resolve', 'ai_alert', alert.id, { status });
    res.json({ ok: true });
  })
);

app.get(
  '/api/root/ai/action-log',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM ai_action_log ORDER BY created_at DESC LIMIT 300'));
  })
);

app.get(
  '/api/root/ai/permissions',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    res.json((await db.get("SELECT * FROM ai_permissions WHERE id = 'default'")) || {});
  })
);

app.patch(
  '/api/root/ai/permissions',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    const keys = ['read_stats', 'analyze_servers', 'detect_problems', 'analyze_reports', 'suggest_actions'];
    const updates = [];
    const values = [];
    for (const k of keys) {
      if (typeof req.body[k] === 'boolean') {
        updates.push(`${k} = ?`);
        values.push(req.body[k] ? 1 : 0);
      }
    }
    if (updates.length === 0) return res.json({ ok: true });
    values.push(req.user.id);
    await db.run(`UPDATE ai_permissions SET ${updates.join(', ')}, updated_by = ?, updated_at = datetime('now') WHERE id = 'default'`, values);
    logAudit(req.user, 'ai_permissions_update', 'ai_permissions', 'default', req.body);
    res.json({ ok: true });
  })
);

// IA como copiloto conversacional (item 25) — o ROOT pergunta em linguagem
// natural, a IA busca dados reais relevantes no banco (denúncias, alertas,
// servidores) baseado em palavras-chave da pergunta, e usa a Groq só pra
// formular a resposta em cima desses dados — nunca inventa números.
app.post(
  '/api/root/ai/ask',
  requireAuth,
  requireRoot,
  asyncHandler(async (req, res) => {
    const { question } = req.body || {};
    if (!question || typeof question !== 'string' || !question.trim()) {
      return res.status(400).json({ error: 'Pergunta vazia' });
    }
    const q = question.trim().slice(0, 500);

    // Contexto sempre incluído: visão geral + alertas pendentes + denúncias recentes.
    const [overview, pendingAlerts, recentReports, topServersByReports] = await Promise.all([
      db.get(`SELECT
          (SELECT COUNT(*) FROM users) as users_total,
          (SELECT COUNT(*) FROM servers) as servers_total,
          (SELECT COUNT(*) FROM reports WHERE status = 'pendente') as reports_pending,
          (SELECT COUNT(*) FROM ai_alerts WHERE status = 'pendente') as alerts_pending`),
      db.all("SELECT type, severity, title, description FROM ai_alerts WHERE status = 'pendente' ORDER BY created_at DESC LIMIT 10"),
      db.all(
        `SELECT r.reason, r.created_at, u.username as reported_username FROM reports r
         LEFT JOIN users u ON u.id = r.reported_user_id
         WHERE r.created_at >= datetime('now', '-1 day') ORDER BY r.created_at DESC LIMIT 15`
      ),
      db.all(
        `SELECT m.channel_id, c.category, COUNT(*) as flagged_count
         FROM messages m JOIN channels c ON c.id = m.channel_id
         WHERE m.flagged = 1 AND m.created_at >= datetime('now', '-1 day')
         GROUP BY c.category ORDER BY flagged_count DESC LIMIT 5`
      ).catch(() => []),
    ]);

    const contextText =
      `Visão geral da plataforma agora: ${overview.users_total} usuários, ${overview.servers_total} servidores, ` +
      `${overview.reports_pending} denúncia(s) pendente(s), ${overview.alerts_pending} alerta(s) da IA pendente(s).\n\n` +
      `Alertas pendentes da IA:\n${pendingAlerts.map((a) => `- [${a.severity}] ${a.title}: ${a.description}`).join('\n') || '(nenhum)'}\n\n` +
      `Denúncias nas últimas 24h:\n${recentReports.map((r) => `- contra "${r.reported_username || '?'}": ${r.reason}`).join('\n') || '(nenhuma)'}\n\n` +
      `Servidores com mais mensagens sinalizadas nas últimas 24h:\n${topServersByReports.map((s) => `- ${s.category}: ${s.flagged_count} sinalizada(s)`).join('\n') || '(nenhum)'}`;

    const prompt =
      'Você é a IA copiloto administrativa do NextGame, respondendo diretamente ao PROPRIETÁRIO da plataforma. ' +
      'Responda a pergunta dele em português, de forma objetiva, baseada SOMENTE nos dados reais abaixo — nunca invente ' +
      'números ou fatos que não estejam nos dados. Se os dados não tiverem o que foi perguntado, diga isso claramente e ' +
      'sugira onde ele pode olhar (aba do painel admin). Você nunca decide ou executa nada sozinha — no máximo sugere ' +
      'a próxima ação, e quem decide é sempre ele.\n\n' +
      `DADOS ATUAIS:\n${contextText}\n\nPERGUNTA DO PROPRIETÁRIO: ${q}`;

    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) {
      return res.json({ answer: 'IA indisponível (GROQ_API_KEY não configurada) — aqui estão os dados brutos:\n\n' + contextText });
    }
    try {
      const textModel = process.env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile';
      const apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ model: textModel, max_tokens: 600, messages: [{ role: 'user', content: prompt }] }),
      });
      if (!apiRes.ok) return res.json({ answer: 'Não consegui gerar a resposta agora. Dados brutos:\n\n' + contextText });
      const data = await apiRes.json();
      const answer = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || contextText;
      logAudit(req.user, 'ai_copilot_ask', 'ai_copilot', null, { question: q.slice(0, 200) });
      res.json({ answer });
    } catch (err) {
      console.error('Erro no copiloto IA:', err.message);
      res.json({ answer: 'Não consegui gerar a resposta agora. Dados brutos:\n\n' + contextText });
    }
  })
);

app.get(
  '/api/admin/flagged-messages',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM messages WHERE flagged = 1 ORDER BY created_at DESC LIMIT 200'));
  })
);

app.get(
  '/api/admin/blocked-messages',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM blocked_messages ORDER BY created_at DESC LIMIT 200'));
  })
);

app.post(
  '/api/admin/users/:id/ban',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE users SET is_banned = 1 WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
    const banned = await db.get('SELECT username FROM users WHERE id = ?', [req.params.id]);
    if (banned) postSystemMessage(WELCOME_CHANNEL_ID, `🔨 ${banned.username} foi banido(a) por um moderador.`);
    logAudit(req.user, 'ban_user', 'user', req.params.id, { username: banned && banned.username });
  })
);

app.post(
  '/api/admin/users/:id/unban',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    // Zera também auto_suspended/ban_reason — depois que um humano revisou
    // e decidiu desbanir, não faz sentido a conta continuar marcada como
    // "suspensão automática pendente de revisão".
    await db.run('UPDATE users SET is_banned = 0, auto_suspended = 0, ban_reason = NULL WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
    logAudit(req.user, 'unban_user', 'user', req.params.id);
  })
);

// Timeout: mute temporário (diferente de banir — a conta continua acessível,
// só fica impedida de mandar mensagem até o prazo passar). É o "timeout" do
// item 9 do plano de desenvolvimento.
app.post(
  '/api/admin/users/:id/timeout',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    const minutes = Math.max(1, Math.min(10080, parseInt((req.body || {}).minutes, 10) || 10));
    const until = new Date(Date.now() + minutes * 60 * 1000).toISOString();
    await db.run('UPDATE users SET timeout_until = ? WHERE id = ?', [until, req.params.id]);
    const target = await db.get('SELECT username FROM users WHERE id = ?', [req.params.id]);
    logAudit(req.user, 'timeout_user', 'user', req.params.id, { minutes, username: target && target.username });
    res.json({ ok: true, timeout_until: until });
  })
);

app.post(
  '/api/admin/users/:id/untimeout',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    await db.run('UPDATE users SET timeout_until = NULL WHERE id = ?', [req.params.id]);
    logAudit(req.user, 'untimeout_user', 'user', req.params.id);
    res.json({ ok: true });
  })
);

// ---------- AUDIT LOG (painel admin) ----------

app.get(
  '/api/admin/audit-logs',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { actor, action, target_type } = req.query;
    const conditions = [];
    const params = [];
    if (actor) {
      conditions.push('actor_username LIKE ?');
      params.push(`%${actor}%`);
    }
    if (action) {
      conditions.push('action = ?');
      params.push(action);
    }
    if (target_type) {
      conditions.push('target_type = ?');
      params.push(target_type);
    }
    const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';
    const rows = await db.all(
      `SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT 200`,
      params
    );
    res.json(rows);
  })
);

app.get(
  '/api/admin/users',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json(
      await db.all(
        'SELECT id, username, email, is_admin, is_moderator, is_root, is_verified, verified_gold, is_banned, auto_suspended, ban_reason, timeout_until, coins, reputation, plan, plan_source, plan_expires_at, created_at FROM users ORDER BY created_at DESC'
      )
    );
  })
);

// Selo de verificado (conta oficial NEXT GAME) — separado de is_admin de
// propósito: dá pra verificar gente que trabalha pra você (suporte, staff)
// sem dar poder de moderação nenhum. Admin sempre pode alternar em
// qualquer conta, inclusive a própria.
app.post(
  '/api/admin/users/:id/verify',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const target = await db.get('SELECT is_verified FROM users WHERE id = ?', [req.params.id]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
    const newValue = target.is_verified ? 0 : 1;
    await db.run('UPDATE users SET is_verified = ? WHERE id = ?', [newValue, req.params.id]);
    logAudit(req.user, newValue ? 'verify_user' : 'unverify_user', 'user', req.params.id, {});
    res.json({ ok: true, is_verified: !!newValue });
  })
);

// Selo DOURADO — mesmo selo de "conta oficial verificada", só que na cor
// dourada em vez de azul, pra diferenciar conta de PARCEIRO (ex: dono do
// jogo parceiro Magic Tank) de conta oficial da própria NEXT GAME. Ligar o
// dourado também liga o selo normal (is_verified) — não faz sentido dourado
// sem o selo em si.
app.post(
  '/api/admin/users/:id/verify-gold',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const target = await db.get('SELECT verified_gold FROM users WHERE id = ?', [req.params.id]);
    if (!target) return res.status(404).json({ error: 'Usuário não encontrado' });
    const newValue = target.verified_gold ? 0 : 1;
    if (newValue) {
      // Selo dourado (conta de parceiro, ex: dono do Magic Tank) também dá
      // acesso de MODERADOR ao painel /admin.html — igual a conta
      // @moderador_bluex: só Segurança/BLUEX e Moderação, nada de
      // Usuários/Loja/Personalização/Suporte/Audit Log (ver requireModerator
      // vs requireAdmin). A pedido — parceiro verificado ganha esse acesso
      // limitado automaticamente junto com o selo.
      await db.run('UPDATE users SET verified_gold = 1, is_verified = 1, is_moderator = 1 WHERE id = ?', [
        req.params.id,
      ]);
    } else {
      await db.run('UPDATE users SET verified_gold = 0, is_moderator = 0 WHERE id = ?', [req.params.id]);
    }
    logAudit(req.user, newValue ? 'verify_gold_user' : 'unverify_gold_user', 'user', req.params.id, {});
    res.json({ ok: true, verified_gold: !!newValue });
  })
);

// ---------- SELO DE SERVIDOR OFICIAL (selo azul) + VISÃO GERAL (admin) ----------
// Só admin de verdade (requireAdmin, não moderador) pode marcar QUALQUER
// servidor como oficial NEXT GAME — liga/desliga na hora, quantas vezes
// quiser, em qualquer servidor (não só os pré-cadastrados no seed).
//
// Esse MESMO endpoint também é a visão "todos os servidores da plataforma"
// pedida pelo admin: dono (join com users), data de criação, contagem de
// canais e de membros. Antes só devolvia categoria/ícone/selo/membros e
// tinha um LIMIT 50 fixo sem paginação — agora devolve tudo que o painel
// precisa pra listar e auditar qualquer servidor criado por qualquer
// usuário, com paginação de verdade (?limit=&offset=) pra plataformas com
// muitos servidores.
app.get(
  '/api/admin/servers/search',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    // Busca tanto pelo nome do servidor quanto pelo username do dono — mais
    // útil pro admin do que só poder buscar pela categoria.
    const where = q ? 'WHERE s.category LIKE ? OR u.username LIKE ?' : '';
    const rows = await db.all(
      `SELECT s.category, s.icon, s.is_official, s.owner_id, s.created_at,
        u.username AS owner_username,
        (SELECT COUNT(*) FROM server_members WHERE category = s.category) as member_count,
        (SELECT COUNT(*) FROM channels WHERE category = s.category) as channel_count
       FROM servers s
       LEFT JOIN users u ON u.id = s.owner_id
       ${where}
       ORDER BY s.created_at DESC
       LIMIT ? OFFSET ?`,
      q ? [`%${q}%`, `%${q}%`, limit, offset] : [limit, offset]
    );
    const [{ total }] = await db.all(
      `SELECT COUNT(*) as total FROM servers s LEFT JOIN users u ON u.id = s.owner_id ${where}`,
      q ? [`%${q}%`, `%${q}%`] : []
    );
    res.json({ servers: rows, total, limit, offset });
  })
);

// Lista TODOS os canais da plataforma: servidor, criador, tipo, datas e dados.
app.get(
  '/api/admin/channels',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const rows = await db.all(
      `SELECT c.id, c.name, c.category AS server, c.type, c.created_by, c.created_at,
        c.slow_mode_seconds, c.read_only, c.voice_type, c.voice_game, c.is_quick,
        c.rules, c.video_enabled,
        cu.username AS creator_username,
        s.owner_id, ou.username AS owner_username, s.is_official,
        (SELECT COUNT(*) FROM messages m WHERE m.channel_id = c.id) AS message_count,
        (SELECT MAX(m.created_at) FROM messages m WHERE m.channel_id = c.id) AS last_message_at
       FROM channels c
       LEFT JOIN users cu ON cu.id = c.created_by
       LEFT JOIN servers s ON s.category = c.category
       LEFT JOIN users ou ON ou.id = s.owner_id
       ORDER BY c.created_at DESC`
    );
    res.json({ channels: rows, total: rows.length });
  })
);

app.post(
  '/api/admin/servers/:category/toggle-official',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const server = await db.get('SELECT is_official FROM servers WHERE category = ?', [req.params.category]);
    if (!server) return res.status(404).json({ error: 'Servidor não encontrado' });
    const newValue = server.is_official ? 0 : 1;
    await db.run('UPDATE servers SET is_official = ? WHERE category = ?', [newValue, req.params.category]);
    logAudit(req.user, newValue ? 'mark_server_official' : 'unmark_server_official', 'server', req.params.category, {});
    res.json({ ok: true, is_official: !!newValue });
  })
);

// "Servidores com selo oficial sempre no topo de Servidores em Destaque" —
// liga por padrão (é o que foi pedido), mas o admin pode desligar a
// qualquer momento sem precisar de deploy novo.
app.get(
  '/api/site-config',
  requireAuth,
  asyncHandler(async (req, res) => {
    const row = await db.get("SELECT value FROM site_config WHERE key = 'official_servers_pinned'");
    res.json({ official_servers_pinned: row ? row.value === '1' : true });
  })
);

app.put(
  '/api/admin/site-config',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const { official_servers_pinned } = req.body || {};
    if (typeof official_servers_pinned === 'boolean') {
      await db.run(
        `INSERT INTO site_config (key, value) VALUES ('official_servers_pinned', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        [official_servers_pinned ? '1' : '0']
      );
    }
    logAudit(req.user, 'update_site_config', 'site_config', 'official_servers_pinned', req.body || {});
    res.json({ ok: true });
  })
);

// ---------- DASHBOARD ADMINISTRATIVO: MONITORAMENTO (dados, erros, lag) ----------
// Serve pra responder "quanta gente cabe aqui sem travar" com dados de
// verdade em vez de achismo: uso de memória/CPU real do processo, quantas
// conexões de socket estão abertas AGORA, quantas pessoas estão em cada sala
// de voz, e os erros/requisições lentas mais recentes.
const SERVER_STARTED_AT = Date.now();

app.get(
  '/api/admin/monitoring',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const mem = process.memoryUsage();
    const toMb = (bytes) => Math.round((bytes / 1024 / 1024) * 10) / 10;

    const voiceRoomsSnapshot = [...voiceRooms.entries()]
      .filter(([, participants]) => participants.size > 0)
      .map(([roomId, participants]) => ({ roomId, participants: participants.size }))
      .sort((a, b) => b.participants - a.participants);
    const totalInCalls = voiceRoomsSnapshot.reduce((sum, r) => sum + r.participants, 0);

    const now = Date.now();
    const requestsLastMinute = requestTimestamps.filter((t) => now - t <= 60 * 1000).length;
    const requestsLast5Min = requestTimestamps.length;

    const [dbCounts] = await Promise.all([
      db.get(
        `SELECT
          (SELECT COUNT(*) FROM users) as total_users,
          (SELECT COUNT(*) FROM messages) as total_messages,
          (SELECT COUNT(DISTINCT category) FROM servers) as total_servers`
      ),
    ]);

    res.json({
      server: {
        uptime_seconds: Math.round((now - SERVER_STARTED_AT) / 1000),
        node_version: process.version,
        memory_rss_mb: toMb(mem.rss),
        memory_heap_used_mb: toMb(mem.heapUsed),
        memory_heap_total_mb: toMb(mem.heapTotal),
        // O free tier do Render dá 512MB de RAM/0.1 vCPU pro processo inteiro
        // — isso é o teto real, não o quanto o Node "poderia" usar num servidor maior.
        render_free_tier_ram_mb: 512,
      },
      environment: {
        turso_configured: !!process.env.TURSO_DATABASE_URL,
        groq_configured: !!process.env.GROQ_API_KEY,
        resend_configured: !!process.env.RESEND_API_KEY,
        anthropic_configured: !!process.env.ANTHROPIC_API_KEY,
        turn_configured: !!process.env.TURN_URL,
        bluex_configured: isBluexConfigured(),
        node_env: process.env.NODE_ENV || 'development',
      },
      realtime: {
        sockets_connected: io.engine.clientsCount,
        users_online: onlineUsers.size,
        voice_rooms_active: voiceRoomsSnapshot.length,
        people_in_calls: totalInCalls,
        voice_rooms: voiceRoomsSnapshot,
        max_participants_per_room: MAX_VOICE_ROOM_PARTICIPANTS,
      },
      requests: {
        last_minute: requestsLastMinute,
        last_5_minutes: requestsLast5Min,
        slow_threshold_ms: SLOW_REQUEST_MS,
      },
      database: {
        total_users: Number(dbCounts.total_users),
        total_messages: Number(dbCounts.total_messages),
        total_servers: Number(dbCounts.total_servers),
      },
      recent_slow_requests: recentSlowRequests.slice(0, 30),
      recent_errors: recentErrors.slice(0, 30),
    });
  })
);

// ---------- DIAGNÓSTICO DE ERRO POR IA (painel admin) ----------
// A IA (Groq, mesma já usada pra moderação) SÓ EXPLICA e SUGERE — nunca
// aplica nada sozinha em produção. O admin lê a sugestão e decide: aplica
// na mão, ou pede pra alguém (ex: essa mesma conversa) aplicar de verdade.
// Isso é proposital: deixar uma IA alterar código ao vivo num site com
// usuários reais, sem revisão humana, é arriscado demais — um diagnóstico
// errado viraria uma mudança de código errada, sem ninguém percebendo antes
// de ir pro ar.
async function callGroqForErrorDiagnosis(promptText) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;
  try {
    const textModel = process.env.GROQ_TEXT_MODEL || 'llama-3.3-70b-versatile';
    const apiRes = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
      body: JSON.stringify({
        model: textModel,
        max_tokens: 700,
        messages: [{ role: 'user', content: promptText }],
      }),
    });
    if (!apiRes.ok) {
      const errText = await apiRes.text();
      console.error('Erro na Groq (diagnóstico de erro):', apiRes.status, errText);
      return null;
    }
    const data = await apiRes.json();
    return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || null;
  } catch (err) {
    console.error('Erro na Groq (diagnóstico de erro):', err.message);
    return null;
  }
}

const ERROR_DIAGNOSIS_PROMPT_PREFIX =
  'Você é um engenheiro sênior ajudando a diagnosticar um erro de produção de um app Node.js/Express ' +
  '(backend) com frontend em HTML/CSS/JS puro (chat/voz pra gamers, com WebRTC, socket.io e banco SQLite/Turso). ' +
  'Responda em português, direto ao ponto, no formato:\n' +
  '1) CAUSA PROVÁVEL — uma explicação curta e objetiva do que provavelmente gerou isso.\n' +
  '2) SUGESTÃO DE CORREÇÃO — se você tiver confiança de onde/como corrigir, mostre um trecho de código ' +
  'sugerido (só o trecho relevante, não o arquivo inteiro). Se não tiver certeza do arquivo/linha exata ' +
  'pela informação disponível, diga isso claramente e dê a direção geral em vez de inventar um local específico.\n' +
  '3) URGÊNCIA — baixa, média ou alta, com uma frase de justificativa.\n' +
  'Não invente nomes de arquivo/variável que não apareçam na mensagem ou no stack trace abaixo. ' +
  'Seja conciso — isso vai ser lido rápido por alguém no meio do trabalho.\n\n';

app.post(
  '/api/admin/errors/:id/diagnose',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const error = recentErrors.find((e) => e.id === req.params.id);
    if (!error) {
      return res.status(404).json({ error: 'Esse erro não está mais na lista (só guardamos os mais recentes).' });
    }
    // Já diagnosticado antes — devolve o mesmo, sem gastar chamada de API de
    // novo (o admin pode reabrir o painel várias vezes no mesmo erro).
    if (error.diagnosis) {
      return res.json({ diagnosis: error.diagnosis, cached: true });
    }
    if (!process.env.GROQ_API_KEY) {
      return res.status(400).json({ error: 'GROQ_API_KEY não configurada — a IA de diagnóstico precisa dela (mesma chave já usada pra moderação).' });
    }
    const prompt =
      ERROR_DIAGNOSIS_PROMPT_PREFIX +
      `Origem: ${error.source}\nMensagem: ${error.message}\n` +
      (error.stack ? `Stack trace:\n${error.stack}` : '(sem stack trace disponível)');
    const diagnosis = await callGroqForErrorDiagnosis(prompt);
    if (!diagnosis) {
      return res.status(502).json({ error: 'Não consegui gerar o diagnóstico agora — tenta de novo em alguns segundos.' });
    }
    error.diagnosis = diagnosis; // cacheia no próprio objeto em memória
    res.json({ diagnosis, cached: false });
  })
);

// ---------- DASHBOARD ADMINISTRATIVO: ANALYTICS ----------

app.get(
  '/api/admin/analytics',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    const [
      totalUsers,
      bannedUsers,
      totalServers,
      totalChannels,
      messagesToday,
      messagesWeek,
      totalTournaments,
      activeSessions,
      totalClips,
      totalTeams,
      totalClans,
      totalOrgs,
      totalEvents,
      newUsersByDay,
    ] = await Promise.all([
      db.get('SELECT COUNT(*) as c FROM users WHERE id != ?', [AI_BOT_USER_ID]),
      db.get('SELECT COUNT(*) as c FROM users WHERE is_banned = 1'),
      db.get('SELECT COUNT(DISTINCT category) as c FROM channels'),
      db.get('SELECT COUNT(*) as c FROM channels'),
      db.get("SELECT COUNT(*) as c FROM messages WHERE created_at >= date('now') AND deleted = 0"),
      db.get("SELECT COUNT(*) as c FROM messages WHERE created_at >= datetime('now', '-7 days') AND deleted = 0"),
      db.get('SELECT COUNT(*) as c FROM tournaments'),
      db.get('SELECT COUNT(*) as c FROM user_sessions WHERE revoked = 0'),
      db.get('SELECT COUNT(*) as c FROM clips'),
      db.get('SELECT COUNT(*) as c FROM teams'),
      db.get('SELECT COUNT(*) as c FROM clans'),
      db.get('SELECT COUNT(*) as c FROM organizations'),
      db.get('SELECT COUNT(*) as c FROM events'),
      db.all(
        `SELECT date(created_at) as day, COUNT(*) as c FROM users
         WHERE created_at >= datetime('now', '-14 days') AND id != ?
         GROUP BY date(created_at) ORDER BY day ASC`,
        [AI_BOT_USER_ID]
      ),
    ]);
    res.json({
      total_users: Number(totalUsers.c),
      banned_users: Number(bannedUsers.c),
      total_servers: Number(totalServers.c),
      total_channels: Number(totalChannels.c),
      messages_today: Number(messagesToday.c),
      messages_week: Number(messagesWeek.c),
      total_tournaments: Number(totalTournaments.c),
      active_sessions: Number(activeSessions.c),
      total_clips: Number(totalClips.c),
      total_teams: Number(totalTeams.c),
      total_clans: Number(totalClans.c),
      total_orgs: Number(totalOrgs.c),
      total_events: Number(totalEvents.c),
      new_users_by_day: newUsersByDay,
    });
  })
);

// Contas que compartilham IP com outra conta — só um sinal pra revisão
// humana (contas na mesma casa/faculdade/lan house são normais e não devem
// ser banidas automaticamente por isso).
app.get(
  '/api/admin/suspicious-accounts',
  requireAuth,
  requireModerator,
  asyncHandler(async (req, res) => {
    const rows = await db.all(`
      SELECT s.ip, GROUP_CONCAT(DISTINCT u.username) as usernames, COUNT(DISTINCT s.user_id) as account_count
      FROM user_sessions s JOIN users u ON u.id = s.user_id
      WHERE s.ip IS NOT NULL AND s.ip != ''
      GROUP BY s.ip HAVING account_count > 1
      ORDER BY account_count DESC
    `);
    res.json(rows);
  })
);

// ---------- CONTROLE DE CONTEÚDO (admin) ----------

app.get(
  '/api/admin/clips',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM clips ORDER BY created_at DESC LIMIT 100'));
  })
);

app.delete(
  '/api/admin/clips/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM clips WHERE id = ?', [req.params.id]);
    logAudit(req.user, 'delete_clip', 'clip', req.params.id);
    res.json({ ok: true });
  })
);

app.delete(
  '/api/admin/feed/:id',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    await db.run('DELETE FROM feed_posts WHERE id = ?', [req.params.id]);
    logAudit(req.user, 'delete_feed_post', 'feed_post', req.params.id);
    res.json({ ok: true });
  })
);

app.get(
  '/api/admin/shop-items',
  requireAuth,
  requireAdmin,
  asyncHandler(async (req, res) => {
    res.json(await db.all('SELECT * FROM shop_items ORDER BY created_at DESC'));
  })
);

// ---------- SOCKET.IO: chat + sinalização WebRTC ----------

function lerSessaoDoCookie(req) {
  try {
    const valor = new Cookies(req, null, { keys: [SESSION_SECRET] }).get('session', { signed: true });
    return valor ? JSON.parse(Buffer.from(valor, 'base64').toString('utf8')) : null;
  } catch (_) {
    return null;
  }
}

io.use(async (socket, next) => {
  // O cliente busca /api/me (autenticado via cookie de sessão) antes de conectar
  // e envia o userId no handshake. Aqui revalidamos esse userId contra o banco.
  try {
    const userId = socket.handshake.auth && socket.handshake.auth.userId;
    if (!userId) return next(new Error('userId ausente no handshake'));
    // SEGURANÇA: o id vem do navegador, então sozinho não prova nada (dava pra
    // entrar no chat como outra pessoa só sabendo o id dela). Tem que bater
    // com o cookie de login assinado, e a sessão não pode ter sido encerrada.
    const sessao = lerSessaoDoCookie(socket.request);
    if (!sessao || sessao.userId !== userId) return next(new Error('Sessão inválida'));
    const ativa = await db.get('SELECT revoked FROM user_sessions WHERE id = ? AND user_id = ?', [sessao.sessionId || '', userId]);
    if (!ativa || ativa.revoked) return next(new Error('Sessão encerrada'));
    const user = await db.get('SELECT * FROM users WHERE id = ?', [userId]);
    if (!user || user.is_banned) return next(new Error('Usuário inválido ou banido'));
    socket.user = user;
    next();
  } catch (err) {
    next(err);
  }
});

// Limite simples de mensagens por socket, pra evitar flood/spam (não é
// proteção contra ataque coordenado sério, mas cobre o caso comum).
const MESSAGE_RATE_LIMIT = 8; // mensagens
const MESSAGE_RATE_WINDOW_MS = 10 * 1000;
const messageTimestamps = new Map(); // socket.id -> array de timestamps
const slowModeLastMessage = new Map(); // "channelId::userId" -> timestamp da última mensagem

function isRateLimited(socketId) {
  const now = Date.now();
  const timestamps = (messageTimestamps.get(socketId) || []).filter(
    (t) => now - t < MESSAGE_RATE_WINDOW_MS
  );
  timestamps.push(now);
  messageTimestamps.set(socketId, timestamps);
  return timestamps.length > MESSAGE_RATE_LIMIT;
}

// Presença global de quem está em cada sala de voz (roomId -> Map(socketId -> username)),
// transmitida pra TODO MUNDO (não só pra quem já está na sala) — é assim que
// dá pra mostrar "quem está na call" embaixo do nome do canal no menu, igual Discord.
const voiceRooms = new Map();

// Teto de participantes por sala de voz. A chamada aqui é P2P "mesh" (cada
// pessoa manda áudio/vídeo direto pra cada outra pessoa, sem passar pelo
// servidor) — funciona liso até uns 6-8 participantes; passando disso, cada
// participante precisa enviar sua própria câmera/tela N vezes ao mesmo tempo
// (upload do celular/PC de cada um, não do servidor) e a call trava/engasga
// pra todo mundo, não só pra quem entrou por último. Em vez de deixar isso
// acontecer silenciosamente, barra num número seguro com um aviso claro.
const MAX_VOICE_ROOM_PARTICIPANTS = 8;

function voiceStateSnapshot() {
  const snapshot = {};
  for (const [roomId, participants] of voiceRooms.entries()) {
    snapshot[roomId] = [...participants.values()];
  }
  return snapshot;
}

// NEXT Music (item 14 do plano): fila e estado de reprodução por sala de
// voz, só em memória — não é histórico permanente, é só "o que tá tocando
// agora nessa sala", zera quando o servidor reinicia (igual voiceRooms).
const musicRooms = new Map();

function musicRoomState(roomId, createIfMissing) {
  if (!musicRooms.has(roomId)) {
    if (!createIfMissing) return { queue: [], currentIndex: -1, isPlaying: false, positionMs: 0, lastUpdate: Date.now() };
    musicRooms.set(roomId, { queue: [], currentIndex: -1, isPlaying: false, positionMs: 0, lastUpdate: Date.now() });
  }
  return musicRooms.get(roomId);
}

// Versão pra mandar pro cliente: calcula a posição atual (se tocando, soma o
// tempo que passou desde a última atualização) em vez de mandar timestamps
// crus que cada navegador teria que reinterpretar.
function musicRoomStateForClient(roomId) {
  const room = musicRoomState(roomId);
  const positionMs = room.isPlaying ? room.positionMs + (Date.now() - room.lastUpdate) : room.positionMs;
  return {
    roomId,
    queue: room.queue,
    currentIndex: room.currentIndex,
    isPlaying: room.isPlaying,
    positionMs,
    currentTrack: room.currentIndex >= 0 ? room.queue[room.currentIndex] : null,
  };
}

function broadcastVoiceRoom(roomId) {
  const participants = voiceRooms.has(roomId) ? [...voiceRooms.get(roomId).values()] : [];
  io.emit('voice:update', { roomId, participants });
}

function removeFromAllVoiceRooms(socketId) {
  for (const [roomId, participants] of voiceRooms.entries()) {
    if (participants.delete(socketId)) {
      broadcastVoiceRoom(roomId);
      maybeDeleteEmptyQuickRoom(roomId);
    }
  }
}

// BUG CORRIGIDO: mesma pessoa entrando em call por duas abas/dispositivos ao
// mesmo tempo (ex: duplicou a página) criava DUAS entradas de participante
// pro mesmo usuário. O pior sintoma não era só aparecer duplicado — era que,
// quando uma das abas fechava/saía, os OUTROS participantes só percebiam a
// queda pelo timeout de ICE (lento, alguns segundos) em vez de um aviso
// imediato, e entravam no ciclo de "reconectando" pra sempre tentando falar
// com um socket que já nem existe mais. A correção é nunca deixar duas
// entradas do mesmo userId em voz ao mesmo tempo: quando uma conexão nova
// chega, qualquer sessão de voz antiga da MESMA pessoa (em qualquer sala) é
// desconectada de propósito e de forma limpa — com aviso pros outros
// participantes na hora (rtc:peer-left imediato, sem esperar timeout) e um
// aviso pra aba antiga se desconectar sozinha (não fica com mic ligado
// achando que ainda está na call).
function disconnectDuplicateUserSessions(userId, excludeSocketId) {
  for (const [roomId, participants] of voiceRooms.entries()) {
    for (const [socketId, info] of participants.entries()) {
      if (info.userId !== userId || socketId === excludeSocketId) continue;
      const oldSocket = io.sockets.sockets.get(socketId);
      if (oldSocket) {
        oldSocket.leave('rtc:' + roomId);
        oldSocket.emit('rtc:duplicate-session', { roomId });
      }
      io.to('rtc:' + roomId).emit('rtc:peer-left', { socketId, username: info.username });
      participants.delete(socketId);
      broadcastVoiceRoom(roomId);
      maybeDeleteEmptyQuickRoom(roomId);
    }
  }
}

// ---------- AÇÃO AUTOMÁTICA DE MODERAÇÃO (câmera/tela/anexo sinalizados) ----------
// Duas coisas SEMPRE acontecem quando a IA sinaliza algo numa chamada de
// voz/vídeo: a pessoa é tirada da call na hora (kickUserFromVoice) e o
// conteúdo em si nunca chega a ser enviado/salvo (já bloqueado antes disso).
// Suspensão automática de CONTA (bloqueia login até um admin revisar) só
// acontece pra suspeita de conteúdo infantil em contexto de risco — as
// outras categorias (violência, maus-tratos a animais, armas) ficam só
// marcadas pra revisão humana, sem banir sozinho: IA de visão erra, e um
// banimento automático indevido é um dano sério pra quem foi banido à toa.
const AUTO_SUSPEND_CATEGORIES = ['revisar_urgente'];

function shouldAutoSuspend(categories) {
  return Array.isArray(categories) && categories.some((c) => AUTO_SUSPEND_CATEGORIES.includes(c));
}

// Derruba TODAS as conexões socket ativas da pessoa (chat, presença, voz —
// tudo), não só a chamada. O middleware de HTTP (requireAuth) já barra a
// PRÓXIMA requisição via is_banned, isso aqui é só pra não deixar nada "ao
// vivo" rodando entre o flag e a próxima requisição dela.
function forceDisconnectUserSockets(userId) {
  for (const [, s] of io.sockets.sockets) {
    if (s.user && s.user.id === userId) {
      s.emit('account:suspended');
      s.disconnect(true);
    }
  }
}

// Tira a pessoa de qualquer sala de voz/vídeo em que estiver, na hora —
// mesmo padrão já usado pra sessão duplicada (rtc:peer-left imediato pros
// outros participantes, sem esperar timeout de ICE).
function kickUserFromVoice(userId, reason) {
  for (const [roomId, participants] of voiceRooms.entries()) {
    for (const [socketId, info] of participants.entries()) {
      if (info.userId !== userId) continue;
      const s = io.sockets.sockets.get(socketId);
      if (s) {
        s.leave('rtc:' + roomId);
        s.emit('moderation:kicked-from-call', { reason: reason || 'conteúdo sinalizado pela checagem de segurança' });
      }
      io.to('rtc:' + roomId).emit('rtc:peer-left', { socketId, username: info.username });
      participants.delete(socketId);
      broadcastVoiceRoom(roomId);
      maybeDeleteEmptyQuickRoom(roomId);
    }
  }
}

async function autoSuspendUser(userId, username, reason) {
  const finalReason = reason || 'Suspensão automática — conteúdo sinalizado como possível risco a menor. Aguardando revisão humana.';
  await db.run('UPDATE users SET is_banned = 1, auto_suspended = 1, ban_reason = ? WHERE id = ?', [finalReason, userId]);
  await logAudit({ id: 'system', username: 'Sistema (IA de moderação)' }, 'auto_suspend_user', 'user', userId, {
    username,
    reason: finalReason,
  });
  // Alerta em tempo real pra quem tiver o painel admin aberto — isso é
  // urgente, não deve esperar até a próxima vez que alguém abrir o painel.
  io.emit('moderation:auto-suspended-alert', { userId, username, reason: finalReason });
  forceDisconnectUserSockets(userId);
}

// Sala Rápida: se o último participante saiu e a sala é temporária
// (is_quick), apaga ela do banco e avisa todo mundo pra sumir da lista.
async function maybeDeleteEmptyQuickRoom(roomId) {
  const participants = voiceRooms.get(roomId);
  if (participants && participants.size > 0) return;
  try {
    const channel = await db.get('SELECT * FROM channels WHERE id = ?', [roomId]);
    if (!channel || !channel.is_quick) return;
    await db.run('DELETE FROM channels WHERE id = ?', [roomId]);
    await db.run('DELETE FROM messages WHERE channel_id = ?', [roomId]);
    voiceRooms.delete(roomId);
    musicRooms.delete(roomId);
    io.emit('channel:deleted', { id: roomId, category: channel.category });
  } catch (err) {
    console.error('Erro ao apagar sala rápida vazia:', err);
  }
}

// Presença online global (quem está com o site aberto, em qualquer tela) —
// userId -> quantidade de conexões abertas (várias abas contam como 1 online).
const onlineUsers = new Map();
// userId -> status escolhido pela pessoa (online/ausente/ocupado/invisivel).
// Carregado do banco na conexão, atualizado na hora quando a pessoa troca no
// perfil — sem precisar reconectar o socket.
const userPresenceStatus = new Map();

function setUserPresenceStatus(userId, status) {
  userPresenceStatus.set(userId, status);
  broadcastOnlineUsers();
}

// Quem está "invisível" continua contando como conectado pra tudo (recebe
// mensagens, aparece em salas de voz etc.) mas não aparece na lista pública
// de presença — pros outros, ele parece offline. É assim que o item 1 da
// especificação define o status Invisível.
function broadcastOnlineUsers() {
  const visible = [...onlineUsers.keys()]
    .filter((id) => userPresenceStatus.get(id) !== 'invisivel')
    .map((id) => ({ id, status: userPresenceStatus.get(id) || 'online' }));
  io.emit('presence:online', visible);
}

io.on('connection', (socket) => {
  const user = socket.user;

  // Sala pessoal (uma por usuário, todas as abas/conexões dele) — usada pra
  // mandar notificações direcionadas, tipo "alguém está te ligando".
  socket.join('user:' + user.id);

  // Entra numa sala por servidor do qual é membro — usada só pra avisar "tem
  // mensagem nova em algum canal desse servidor" (badge de não lida no
  // trilho lateral), sem precisar estar com aquele canal aberto de verdade.
  db.all('SELECT category FROM server_members WHERE user_id = ?', [user.id])
    .then((rows) => rows.forEach((r) => socket.join('server:' + r.category)))
    .catch((err) => console.error('Erro ao entrar nas salas de servidor:', err));

  socket.emit('voice:state', voiceStateSnapshot());

  onlineUsers.set(user.id, (onlineUsers.get(user.id) || 0) + 1);
  if (!userPresenceStatus.has(user.id)) {
    userPresenceStatus.set(user.id, user.presence_status || 'online');
  }
  broadcastOnlineUsers();

  socket.on('disconnect', () => {
    messageTimestamps.delete(socket.id);
    removeFromAllVoiceRooms(socket.id);
    const count = (onlineUsers.get(user.id) || 1) - 1;
    if (count <= 0) {
      onlineUsers.delete(user.id);
      userPresenceStatus.delete(user.id);
    } else {
      onlineUsers.set(user.id, count);
    }
    broadcastOnlineUsers();
  });

  socket.on('channel:join', (channelId) => {
    socket.join(channelId);
    socket.to(channelId).emit('presence:join', { userId: user.id, username: user.username });
  });

  socket.on('channel:leave', (channelId) => {
    socket.leave(channelId);
    socket.to(channelId).emit('presence:leave', { userId: user.id, username: user.username });
  });

  socket.on('chat:message', async ({ channelId, content, threadParentId, attachment }) => {
    try {
      const rawContent = typeof content === 'string' ? content : '';
      // Anexo de arquivo (opcional): valida a forma básica aqui — nome,
      // tipo, tamanho — antes de qualquer outra checagem. Mensagem precisa
      // ter texto OU anexo (não pode vir totalmente vazia).
      let attachmentToStore = null;
      if (attachment && typeof attachment === 'object') {
        const { name, type, size, data, url } = attachment;
        const nameOk = typeof name === 'string' && name.length > 0 && name.length <= 200;
        const limit = fileSizeLimitFor(user);
        if (url) {
          // Anexo já subiu direto pro R2 (via /api/uploads/presign) — só
          // confia se a URL for realmente do nosso bucket e da pasta desse
          // usuário (evita alguém colar uma URL qualquer de fora e fingir
          // que é um anexo). O tamanho já foi checado contra o plano no
          // momento do presign; aqui só revalida a forma.
          const expectedPrefix = isR2Configured() ? `${process.env.R2_PUBLIC_URL}/attachments/${user.id}/` : null;
          const validShape = nameOk && typeof url === 'string' && expectedPrefix && url.startsWith(expectedPrefix) && Number.isFinite(size);
          if (!validShape) {
            socket.emit('chat:blocked', { reason: 'Anexo inválido.', categories: [] });
            return;
          }
          attachmentToStore = { name: name.slice(0, 200), type: (type || '').slice(0, 100), size, url };
        } else if (data) {
          // Anexo pequeno direto no banco (sem R2 configurado, ou arquivo
          // pequeno o bastante que nem precisa do storage externo).
          const validShape =
            nameOk && typeof type === 'string' && typeof data === 'string' && data.startsWith('data:') && Number.isFinite(size);
          // Checa o tamanho de verdade (data.length, ~33% maior que o
          // arquivo original por causa do base64), não só o "size" que o
          // cliente mandou (que pode mentir).
          if (validShape && data.length <= limit * 1.4) {
            attachmentToStore = { name: name.slice(0, 200), type: type.slice(0, 100), size, data };
          } else {
            const limitMb = Math.round(limit / (1024 * 1024));
            socket.emit('chat:blocked', { reason: `Anexo inválido ou maior que o limite (${limitMb}MB).`, categories: [] });
            return;
          }
        } else {
          socket.emit('chat:blocked', { reason: 'Anexo inválido.', categories: [] });
          return;
        }
      }
      if (!channelId || (!rawContent.trim() && !attachmentToStore)) return;
      if (rawContent.length > 2000) {
        socket.emit('chat:blocked', { reason: 'Mensagem muito longa (limite: 2000 caracteres).', categories: [] });
        return;
      }
      if (isRateLimited(socket.id)) {
        socket.emit('chat:blocked', { reason: 'Você está enviando mensagens rápido demais. Aguarde um pouco.', categories: [] });
        return;
      }
      // A partir daqui, "content" sempre se refere ao texto (pode ser string
      // vazia se a mensagem for só um anexo) — nunca undefined, senão o
      // driver do banco rejeita o bind (mesmo bug que já corrigimos no login).
      content = rawContent;

      // Timeout (mute temporário aplicado por um admin) — checa fresco no
      // banco a cada mensagem, já que o "user" da conexão pode estar
      // desatualizado se o timeout foi aplicado depois de conectar.
      const freshUser = await db.get('SELECT timeout_until FROM users WHERE id = ?', [user.id]);
      if (freshUser && freshUser.timeout_until && new Date(freshUser.timeout_until) > new Date()) {
        const remainingMin = Math.ceil((new Date(freshUser.timeout_until) - new Date()) / 60000);
        socket.emit('chat:blocked', {
          reason: `Você está em timeout por mais ${remainingMin} minuto(s) e não pode mandar mensagens.`,
          categories: [],
        });
        return;
      }

      // Canal somente-leitura e slow mode — só se aplicam a salas de
      // servidor de verdade (não a DMs, que não têm linha em "channels").
      // Admin do site e quem tem manage_channels passam direto por cima.
      if (!channelId.startsWith('dm::')) {
        // Canal privado por cargo (item 5 do plano) — verificado aqui no
        // backend, não só escondido da lista no frontend. OTIMIZAÇÃO: era
        // uma query pra pegar a linha inteira do canal (checar acesso) e
        // logo em seguida OUTRA query idêntica só pra pegar
        // category/read_only/slow_mode — a mesma linha, buscada duas vezes.
        // Reaproveita channelForAccess (já tem tudo que precisa) em vez de
        // buscar de novo — menos uma ida-e-volta ao banco por mensagem.
        const channelForAccess = await db.get('SELECT * FROM channels WHERE id = ?', [channelId]);
        if (!channelForAccess || !(await canAccessChannel(channelForAccess, user))) {
          socket.emit('chat:blocked', { reason: 'Você não tem acesso a esse canal.', categories: [] });
          return;
        }
        const channelRow = channelForAccess;
        if (channelRow) {
          const bypass = user.is_admin || (await hasServerPermission(channelRow.category, user, 'manage_channels'));
          if (channelRow.read_only && !bypass) {
            socket.emit('chat:blocked', { reason: 'Esse canal está em modo somente-leitura.', categories: [] });
            return;
          }
          // Regras do servidor (item pedido: "assinar regras") — se o dono
          // escreveu alguma regra, precisa ter aceitado antes de postar
          // nesse servidor. Quem gerencia o servidor não precisa aceitar a
          // própria regra que escreveu.
          if (!bypass) {
            const server = await db.get('SELECT rules FROM servers WHERE category = ?', [channelRow.category]);
            if (server && server.rules && server.rules.trim()) {
              const accepted = await db.get(
                'SELECT id FROM server_rule_acceptances WHERE category = ? AND user_id = ?',
                [channelRow.category, user.id]
              );
              if (!accepted) {
                socket.emit('chat:blocked', {
                  reason: 'Esse servidor tem regras próprias — aceite-as em "Informações e regras" antes de mandar mensagem.',
                  categories: [],
                  requiresRulesAcceptance: channelRow.category,
                });
                return;
              }
            }
          }
          if (channelRow.slow_mode_seconds > 0 && !bypass) {
            const key = channelId + '::' + user.id;
            const lastSentAt = slowModeLastMessage.get(key) || 0;
            const waitMs = channelRow.slow_mode_seconds * 1000 - (Date.now() - lastSentAt);
            if (waitMs > 0) {
              socket.emit('chat:blocked', {
                reason: `Modo lento ativo — aguarde ${Math.ceil(waitMs / 1000)}s pra mandar outra mensagem.`,
                categories: [],
              });
              return;
            }
            slowModeLastMessage.set(key, Date.now());
          }
        }
      } else {
        // DM: se ainda é um PEDIDO DE MENSAGEM pendente (ver /api/dm/:userId
        // e /accept), só quem mandou o pedido pode continuar escrevendo —
        // quem recebeu precisa aceitar antes de poder responder.
        const dmRow = await db.get('SELECT status, requested_by FROM dm_channels WHERE id = ?', [channelId]);
        if (dmRow && dmRow.status === 'pending' && dmRow.requested_by && dmRow.requested_by !== user.id) {
          socket.emit('chat:blocked', {
            reason: 'Isso é um pedido de mensagem — aceite o pedido antes de responder.',
            categories: [],
          });
          return;
        }
        if (dmRow && dmRow.status === 'declined') {
          socket.emit('chat:blocked', { reason: 'Essa conversa foi recusada.', categories: [] });
          return;
        }
      }

      const scan = scanText(content);
      if (scan.block) {
        // Mensagem bloqueada: não é enviada aos outros usuários, mas fica
        // registrada em log de auditoria para revisão de um admin (nunca é
        // simplesmente descartada em silêncio).
        const blockedId = uuidv4();
        await db.run(
          'INSERT INTO blocked_messages (id, channel_id, user_id, username, content, flag_categories) VALUES (?, ?, ?, ?, ?, ?)',
          [blockedId, channelId, user.id, user.username, content, JSON.stringify(scan.categories)]
        );

        socket.emit('chat:blocked', {
          reason: 'Mensagem bloqueada pelo filtro de conteúdo e registrada para revisão de um moderador.',
          categories: scan.categories,
        });
        return;
      }

      // Anexo de imagem passa pela mesma moderação por IA usada em
      // compartilhamento de tela — camada extra de segurança, revisada por
      // humano quando sinalizada, NUNCA um substituto de moderação humana
      // ou de detecção de CSAM especializada (PhotoDNA/Thorn Safer).
      if (attachmentToStore && attachmentToStore.type.startsWith('image/')) {
        // Aceita tanto data URL (base64) quanto uma URL http(s) normal —
        // funciona igual pra anexo pequeno (banco) ou grande (R2), sem
        // precisar baixar/reconverter nada aqui. moderateImage() usa o BLUEX
        // se configurado, com Groq direto como respaldo.
        const verdict = await moderateImage(attachmentToStore.data || attachmentToStore.url);
        if (verdict.flagged) {
          const flagId = uuidv4();
          await db.run(
            'INSERT INTO flagged_frames (id, channel_id, user_id, username, reason, categories) VALUES (?, ?, ?, ?, ?, ?)',
            [
              flagId,
              channelId,
              user.id,
              user.username,
              verdict.reason || 'anexo de imagem sinalizado',
              JSON.stringify(verdict.categories || []),
            ]
          );
          io.emit('moderation:frame-flagged', {
            username: user.username,
            reason: verdict.reason || 'anexo de imagem sinalizado',
          });
          socket.emit('chat:blocked', {
            reason: 'Esse arquivo foi bloqueado pelo filtro de conteúdo e registrado para revisão de um moderador.',
            categories: verdict.categories || [],
          });
          // O anexo já nunca chega a ser enviado/salvo (para aqui embaixo).
          // Suspensão automática de conta só pra suspeita de conteúdo
          // infantil em contexto de risco — ver AUTO_SUSPEND_CATEGORIES.
          if (shouldAutoSuspend(verdict.categories)) {
            await autoSuspendUser(user.id, user.username, verdict.reason);
          }
          return;
        }
      }

      // Anti-link "leve": só marca a mensagem (fica visível pro remetente e
      // consultável por um admin), não bloqueia — link é uso legítimo demais
      // nesse app (convites, clipes, etc) pra travar todo mundo.
      const hasLink = /https?:\/\/|www\./i.test(content);

      // Se veio com threadParentId, precisa ser uma resposta válida a uma
      // mensagem existente do MESMO canal (não deixa criar thread cruzando
      // canais/DMs por engano).
      let validThreadParentId = null;
      if (threadParentId) {
        const parentMsg = await db.get('SELECT id FROM messages WHERE id = ? AND channel_id = ? AND deleted = 0', [
          threadParentId,
          channelId,
        ]);
        if (parentMsg) validThreadParentId = parentMsg.id;
      }

      const id = uuidv4();
      const attachmentJson = attachmentToStore ? JSON.stringify(attachmentToStore) : null;
      await db.run(
        'INSERT INTO messages (id, channel_id, user_id, username, content, flagged, flag_categories, has_link, thread_parent_id, attachment) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          id,
          channelId,
          user.id,
          user.username,
          content,
          scan.flagged ? 1 : 0,
          JSON.stringify(scan.categories),
          hasLink ? 1 : 0,
          validThreadParentId,
          attachmentJson,
        ]
      );

      const payload = {
        id,
        channel_id: channelId,
        user_id: user.id,
        username: user.username,
        content,
        created_at: new Date().toISOString(),
        thread_parent_id: validThreadParentId,
        attachment: attachmentToStore,
      };
      io.to(channelId).emit('chat:message', payload);
      if (validThreadParentId) {
        io.to(channelId).emit('thread:reply', { parent_id: validThreadParentId, message: payload });
      }

      // Avisa (só um evento leve, sem o conteúdo) todo mundo que é membro do
      // MESMO SERVIDOR desse canal, mesmo quem não está com ele aberto agora
      // — é o que acende o badge de não lida no ícone do trilho lateral.
      if (!channelId.startsWith('dm::')) {
        const parentChannel = await db.get('SELECT category FROM channels WHERE id = ?', [channelId]);
        if (parentChannel) {
          socket.to('server:' + parentChannel.category).emit('server:activity', {
            category: parentChannel.category,
            channel_id: channelId,
          });
        }
      }

      // DM: avisa quem recebeu com um pop-up (igual "fulano está te ligando"),
      // mesmo que essa pessoa não esteja com a conversa aberta agora — manda
      // pra sala pessoal dela (user:<id>), não só pro canal em si.
      if (channelId.startsWith('dm::')) {
        const parts = channelId.split('::');
        const otherId = parts[1] === user.id ? parts[2] : parts[2] === user.id ? parts[1] : null;
        if (otherId) {
          // Convite pra jogar é uma mensagem "estruturada" (prefixo
          // reconhecível) — a notificação mostra um texto amigável em vez
          // do JSON cru que fica por trás do cartão bonito no chat.
          const previewText = content.startsWith('__GAME_INVITE__::')
            ? '🎮 Te convidou pra jogar'
            : content.length > 140
            ? content.slice(0, 140) + '…'
            : content;
          io.to('user:' + otherId).emit('dm:notify', {
            fromUsername: user.username,
            channelId,
            preview: previewText,
          });
        }
        // Se essa DM é com o bot assistente de IA, gera a resposta dele.
        if (otherId === AI_BOT_USER_ID) {
          triggerAiReply(channelId, user).catch((err) => console.error('Erro ao gerar resposta da IA:', err));
        }
      } else if (AI_MENTION_RE.test(content)) {
        // Fora de DM (sala de servidor): só responde se for chamada por
        // nome de propósito (@ia, @IA, @NEXT GAME IA, @bot) — pra não sair
        // respondendo toda mensagem de um bate-papo em grupo sozinha, só
        // quando alguém realmente chama ela pra ajudar com uma dúvida.
        triggerAiReply(channelId, user).catch((err) => console.error('Erro ao gerar resposta da IA no canal:', err));
      }

      // OTIMIZAÇÃO DE VELOCIDADE (a pedido — chat de texto estava demorando
      // pra enviar): a análise de aliciamento/comportamento suspeito via
      // BLUEX roda AQUI, depois que a mensagem já apareceu pra todo mundo,
      // em vez de travar o envio esperando essa chamada de rede terminar.
      // Continua tendo o mesmo efeito de segurança — se vier sinalizada, a
      // mensagem é apagada e registrada pra revisão, e a suspensão
      // automática continua valendo — só que a mensagem some um instante
      // depois de aparecer, em vez de nunca chegar a aparecer. Sem
      // BLUEX_API_URL/BLUEX_API_KEY configuradas isso nem chega a fazer
      // chamada de rede nenhuma (retorna flagged:false na hora).
      if (content && content.trim()) {
        analyzeTextForGrooming(content)
          .then(async (groomingCheck) => {
            if (!groomingCheck.flagged) return;
            const blockedId = uuidv4();
            await db.run(
              'INSERT INTO blocked_messages (id, channel_id, user_id, username, content, flag_categories) VALUES (?, ?, ?, ?, ?, ?)',
              [blockedId, channelId, user.id, user.username, content, JSON.stringify(groomingCheck.categories)]
            );
            await db.run('UPDATE messages SET deleted = 1 WHERE id = ?', [id]);
            io.to(channelId).emit('chat:deleted', { id, channel_id: channelId });
            io.emit('moderation:frame-flagged', {
              username: user.username,
              reason: groomingCheck.reason || 'texto sinalizado (comportamento suspeito)',
            });
            if (shouldAutoSuspend(groomingCheck.categories)) {
              await autoSuspendUser(user.id, user.username, groomingCheck.reason);
            }
          })
          .catch((err) => console.error('Erro na análise BLUEX (assíncrona) de mensagem:', err));
      }
    } catch (err) {
      console.error('Erro ao processar chat:message:', err);
    }
  });

  // Editar mensagem própria (passa pelo mesmo filtro de moderação)
  socket.on('chat:edit', async ({ messageId, content }) => {
    try {
      if (!messageId || !content || typeof content !== 'string' || !content.trim()) return;
      if (content.length > 2000) return;
      const msg = await db.get('SELECT * FROM messages WHERE id = ?', [messageId]);
      if (!msg || msg.user_id !== user.id || msg.deleted) return;

      const scan = scanText(content);
      if (scan.block) {
        socket.emit('chat:blocked', {
          reason: 'Edição bloqueada pelo filtro de conteúdo.',
          categories: scan.categories,
        });
        return;
      }

      await db.run('UPDATE messages SET content = ?, edited = 1, flagged = ?, flag_categories = ? WHERE id = ?', [
        content,
        scan.flagged ? 1 : 0,
        JSON.stringify(scan.categories),
        messageId,
      ]);
      io.to(msg.channel_id).emit('chat:edited', { id: messageId, content, channel_id: msg.channel_id });
    } catch (err) {
      console.error('Erro ao processar chat:edit:', err);
    }
  });

  // Apagar mensagem (dono da mensagem ou admin)
  socket.on('chat:delete', async ({ messageId }) => {
    try {
      const msg = await db.get('SELECT * FROM messages WHERE id = ?', [messageId]);
      if (!msg) return;
      if (msg.user_id !== user.id && !user.is_admin) return;
      await db.run('UPDATE messages SET deleted = 1 WHERE id = ?', [messageId]);
      io.to(msg.channel_id).emit('chat:deleted', { id: messageId, channel_id: msg.channel_id });
    } catch (err) {
      console.error('Erro ao processar chat:delete:', err);
    }
  });

  // Reagir com emoji (clicar de novo no mesmo emoji remove a reação)
  socket.on('chat:react', async ({ messageId, emoji }) => {
    try {
      if (!messageId || !emoji || typeof emoji !== 'string' || emoji.length > 8) return;
      const msg = await db.get('SELECT * FROM messages WHERE id = ?', [messageId]);
      if (!msg || msg.deleted) return;

      const existing = await db.get(
        'SELECT id FROM message_reactions WHERE message_id = ? AND user_id = ? AND emoji = ?',
        [messageId, user.id, emoji]
      );
      if (existing) {
        await db.run('DELETE FROM message_reactions WHERE id = ?', [existing.id]);
      } else {
        await db.run('INSERT INTO message_reactions (id, message_id, user_id, emoji) VALUES (?, ?, ?, ?)', [
          uuidv4(),
          messageId,
          user.id,
          emoji,
        ]);
      }

      const rows = await db.all('SELECT user_id, emoji FROM message_reactions WHERE message_id = ?', [messageId]);
      const grouped = {};
      rows.forEach((r) => {
        if (!grouped[r.emoji]) grouped[r.emoji] = { emoji: r.emoji, count: 0, users: [] };
        grouped[r.emoji].count++;
        grouped[r.emoji].users.push(r.user_id);
      });
      io.to(msg.channel_id).emit('chat:reactions', {
        messageId,
        channel_id: msg.channel_id,
        reactions: Object.values(grouped),
      });
    } catch (err) {
      console.error('Erro ao processar chat:react:', err);
    }
  });

  // Indicador de "digitando..." — só retransmite, não salva nada.
  socket.on('typing:start', (channelId) => {
    if (!channelId) return;
    socket.to(channelId).emit('typing:update', { userId: user.id, username: user.username, typing: true });
  });
  socket.on('typing:stop', (channelId) => {
    if (!channelId) return;
    socket.to(channelId).emit('typing:update', { userId: user.id, username: user.username, typing: false });
  });

  // --- Sinalização WebRTC para voz/vídeo/compartilhamento de tela ---
  // Modelo simples: mesh entre participantes de uma sala de voz.
  socket.on('rtc:join', async (roomId, ack) => {
    // "ack" é opcional (callback do socket.io) — cliente antigo sem essa
    // versão do app.js simplesmente não manda, então sempre checa antes de chamar.
    const reply = (payload) => {
      if (typeof ack === 'function') ack(payload);
    };

    // Canal de voz privado por cargo — mesma checagem do texto.
    const voiceChannel = await db.get('SELECT * FROM channels WHERE id = ?', [roomId]);
    if (voiceChannel && !(await canAccessChannel(voiceChannel, user))) {
      return reply({ ok: false, reason: 'no-access' });
    }

    // Sala já no teto de participantes (mesh P2P não aguenta mais gente sem
    // travar a call de todo mundo) — barra a entrada com aviso claro em vez
    // de deixar entrar e travar geral.
    const currentRoom = voiceRooms.get(roomId);
    if (currentRoom && currentRoom.size >= MAX_VOICE_ROOM_PARTICIPANTS && !currentRoom.has(socket.id)) {
      socket.emit('rtc:room-full', { roomId, max: MAX_VOICE_ROOM_PARTICIPANTS });
      return reply({ ok: false, reason: 'room-full', max: MAX_VOICE_ROOM_PARTICIPANTS });
    }

    // Sai de qualquer outra sala de voz antes (só dá pra estar em uma por vez)
    removeFromAllVoiceRooms(socket.id);

    // Essa MESMA pessoa (userId) já está conectada em voz noutra aba/sessão?
    // Derruba a antiga de propósito, limpo, antes de aceitar a nova — evita
    // o bug da duplicação (ver comentário completo em disconnectDuplicateUserSessions).
    disconnectDuplicateUserSessions(user.id, socket.id);

    // CORRIGIDO — bug real reportado: às vezes, ao sair e entrar de novo
    // numa sala com gente, a pessoa continuava ouvindo áudio mas ficava sem
    // ver vídeo/avatar de quem já estava lá (ou o contrário). Causa: quem
    // ENTRA nunca sabia quem já estava na sala — a conexão dependia 100% de
    // cada participante já presente reagir sozinho ao aviso de "chegou
    // gente nova" e iniciar a chamada pro lado dele; se essa reação
    // falhasse silenciosamente em qualquer participante (rede lenta, estado
    // preso de uma entrada/saída anterior etc.), quem chegou não tinha
    // like nenhum de saber que faltava alguém, então nunca tentava de novo.
    // Agora o servidor manda pra quem está entrando a lista de quem já está
    // na sala — o cliente usa isso pra iniciar a conexão com cada um
    // proativamente (ver connectVoice() em app.js), em vez de só esperar
    // passivamente. Quem já estava na sala não inicia mais nada sozinho ao
    // ver "chegou gente nova" (evita as duas pontas tentando negociar ao
    // mesmo tempo) — só responde quando a oferta chega, o que já funcionava.
    const roomBeforeJoin = voiceRooms.get(roomId);
    // userId incluído aqui (pedido: clicar no nome de alguém na sala de voz
    // e já abrir o DM com ela) — antes só ia socketId/username/avatar, que
    // não dá pra usar em /api/dm/:userId porque muda a cada reconexão.
    const existingPeers = roomBeforeJoin
      ? Array.from(roomBeforeJoin.values()).map((p) => ({
          socketId: p.socketId,
          userId: p.userId,
          username: p.username,
          avatar: p.avatar,
          avatar_frame: p.avatar_frame,
        }))
      : [];

    socket.join('rtc:' + roomId);
    socket.to('rtc:' + roomId).emit('rtc:peer-joined', {
      socketId: socket.id,
      userId: user.id,
      username: user.username,
      avatar: user.avatar,
      avatar_frame: user.avatar_frame,
    });

    if (!voiceRooms.has(roomId)) voiceRooms.set(roomId, new Map());
    voiceRooms.get(roomId).set(socket.id, {
      socketId: socket.id,
      userId: user.id,
      username: user.username,
      avatar: user.avatar,
      avatar_frame: user.avatar_frame,
    });
    broadcastVoiceRoom(roomId);

    // Manda o estado atual da fila de música pra quem acabou de entrar, pra
    // ele já cair sincronizado com o resto da sala.
    socket.emit('music:state', musicRoomStateForClient(roomId));
    reply({ ok: true, peers: existingPeers });
  });

  socket.on('rtc:leave', (roomId) => {
    socket.leave('rtc:' + roomId);
    socket.to('rtc:' + roomId).emit('rtc:peer-left', { socketId: socket.id, username: user.username });
    if (voiceRooms.has(roomId)) {
      voiceRooms.get(roomId).delete(socket.id);
      broadcastVoiceRoom(roomId);
      maybeDeleteEmptyQuickRoom(roomId);
    }
  });

  // ---------- NEXT MUSIC (item 14 do plano) ----------
  // Fila de música por sala de voz, tocada via player oficial embutido do
  // YouTube em cada navegador — nunca baixa nem guarda áudio no servidor,
  // só a lista de vídeos (id + título) e o estado de reprodução (o quê,
  // pausado/tocando, em que posição), pra sincronizar todo mundo na sala.

  socket.on('music:add', async ({ roomId, videoId }) => {
    if (!roomId || !videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) return;
    // Busca o título de verdade pelo oEmbed público do YouTube (sem precisar
    // de chave de API, sem baixar o vídeo — só metadados públicos).
    let title = 'Vídeo do YouTube';
    try {
      const oembedRes = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}&format=json`
      );
      if (oembedRes.ok) {
        const oembed = await oembedRes.json();
        if (oembed.title) title = String(oembed.title).slice(0, 120);
      } else {
        return; // vídeo não existe/privado/removido — não adiciona lixo na fila
      }
    } catch (_) {
      // Rede falhou — segue com título genérico em vez de travar a fila.
    }
    const room = musicRoomState(roomId, true);
    room.queue.push({
      id: uuidv4(),
      videoId,
      title,
      addedBy: user.id,
      addedByUsername: user.username,
    });
    // Fila tava vazia — começa a tocar direto, sem precisar de "play" manual.
    if (room.currentIndex === -1) {
      room.currentIndex = 0;
      room.isPlaying = true;
      room.positionMs = 0;
      room.lastUpdate = Date.now();
    }
    io.to('rtc:' + roomId).emit('music:state', musicRoomStateForClient(roomId));
  });

  async function canControlMusic(roomId) {
    if (user.is_admin) return true;
    const channel = await db.get('SELECT category FROM channels WHERE id = ?', [roomId]);
    if (!channel) return false;
    return hasServerPermission(channel.category, user, 'manage_channels');
  }

  socket.on('music:remove', async ({ roomId, queueId }) => {
    if (!(await canControlMusic(roomId))) return;
    const room = musicRoomState(roomId, true);
    const idx = room.queue.findIndex((t) => t.id === queueId);
    if (idx === -1) return;
    room.queue.splice(idx, 1);
    if (idx === room.currentIndex) {
      room.positionMs = 0;
      room.lastUpdate = Date.now();
      room.isPlaying = room.queue.length > 0 && room.currentIndex < room.queue.length;
      if (room.currentIndex >= room.queue.length) room.currentIndex = room.queue.length > 0 ? 0 : -1;
    } else if (idx < room.currentIndex) {
      room.currentIndex--;
    }
    io.to('rtc:' + roomId).emit('music:state', musicRoomStateForClient(roomId));
  });

  socket.on('music:playpause', async ({ roomId }) => {
    if (!(await canControlMusic(roomId))) return;
    const room = musicRoomState(roomId, true);
    if (room.currentIndex === -1) return;
    if (room.isPlaying) {
      room.positionMs += Date.now() - room.lastUpdate;
      room.isPlaying = false;
    } else {
      room.isPlaying = true;
    }
    room.lastUpdate = Date.now();
    io.to('rtc:' + roomId).emit('music:state', musicRoomStateForClient(roomId));
  });

  socket.on('music:skip', async ({ roomId }) => {
    if (!(await canControlMusic(roomId))) return;
    const room = musicRoomState(roomId, true);
    if (room.currentIndex === -1) return;
    room.currentIndex++;
    room.positionMs = 0;
    room.lastUpdate = Date.now();
    room.isPlaying = room.currentIndex < room.queue.length;
    if (!room.isPlaying) room.currentIndex = -1;
    io.to('rtc:' + roomId).emit('music:state', musicRoomStateForClient(roomId));
  });

  // Quando o vídeo termina naturalmente, qualquer pessoa na sala pode avisar
  // (não precisa de permissão de moderador pra isso — é só "acabou, próxima")
  // — mas só avança de verdade se o índice bater com o estado atual, pra não
  // pular duas vezes quando várias pessoas percebem o fim ao mesmo tempo.
  socket.on('music:track-ended', ({ roomId, atIndex }) => {
    const room = musicRoomState(roomId, true);
    if (room.currentIndex !== atIndex) return;
    room.currentIndex++;
    room.positionMs = 0;
    room.lastUpdate = Date.now();
    room.isPlaying = room.currentIndex < room.queue.length;
    if (!room.isPlaying) room.currentIndex = -1;
    io.to('rtc:' + roomId).emit('music:state', musicRoomStateForClient(roomId));
  });

  // Notifica a pessoa específica que alguém está ligando pra ela (DM de voz)
  // — só chega pras conexões dela, não é um broadcast geral.
  socket.on('dm:ring', ({ toUserId, channelId, fromUsername }) => {
    if (!toUserId || !channelId) return;
    io.to('user:' + toUserId).emit('dm:ring', {
      fromUsername: fromUsername || user.username,
      channelId,
    });
  });

  // BUG CORRIGIDO ("ligar não funciona igual ligação de verdade"): antes só
  // existia o aviso (dm:ring) — quem ligava já conectava o áudio sozinho,
  // sem nunca saber se a chamada foi atendida/recusada/perdida. Esses 3
  // eventos fecham o ciclo: quem RECEBE a chamada avisa de volta o que
  // decidiu, e o servidor repassa só pra quem ligou (nunca um broadcast
  // geral). O outro usuário é descoberto a partir do próprio channelId
  // (formato "dm::<idA>::<idB>", ver dmChannelId acima) — assim o cliente
  // não precisa nem saber o id de quem ligou, só o channelId que já tinha.
  function otherDmParticipant(channelId, selfId) {
    if (!channelId || !channelId.startsWith('dm::')) return null;
    const ids = channelId.slice(4).split('::');
    return ids.find((id) => id !== selfId) || null;
  }
  socket.on('dm:ring:accept', ({ channelId }) => {
    const toUserId = otherDmParticipant(channelId, user.id);
    if (!toUserId) return;
    io.to('user:' + toUserId).emit('dm:ring:accept', { channelId });
  });
  socket.on('dm:ring:decline', ({ channelId, reason }) => {
    const toUserId = otherDmParticipant(channelId, user.id);
    if (!toUserId) return;
    io.to('user:' + toUserId).emit('dm:ring:decline', { channelId, reason: reason || 'decline' });
  });
  // Quem ligou desistiu antes de a outra pessoa atender/recusar (fechou o
  // modal de "Chamando..." na mão, ou os 30s de toque esgotaram) — avisa o
  // outro lado pra parar de tocar. Evento próprio (não reaproveita
  // dm:ring:decline) porque quem recebe esse aviso é sempre quem estava
  // com o telefone tocando (o destinatário original), nunca quem ligou —
  // direção oposta de dm:ring:accept/decline.
  socket.on('dm:ring:cancel', ({ channelId }) => {
    const toUserId = otherDmParticipant(channelId, user.id);
    if (!toUserId) return;
    io.to('user:' + toUserId).emit('dm:ring:cancel', { channelId });
  });

  socket.on('rtc:signal', ({ to, data }) => {
    io.to(to).emit('rtc:signal', {
      from: socket.id,
      userId: user.id,
      username: user.username,
      avatar: user.avatar,
      avatar_frame: user.avatar_frame,
      data,
    });
  });

  socket.on('disconnect', () => {
    io.emit('presence:disconnect', { userId: user.id });
  });
});

// Pega erro que escapou de qualquer try/catch (ex: dentro de um handler de
// socket.io fora do padrão asyncHandler) — sem isso esses erros só apareciam
// no log do Render e nunca no painel de monitoramento. Não derruba o
// processo (só loga), pra não tirar todo mundo do ar por causa de um erro
// isolado numa única requisição/socket.
process.on('uncaughtException', (err) => {
  console.error('Exceção não tratada:', err);
  logError('uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('Promise rejeitada sem catch:', reason);
  logError('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
});

async function main() {
  await db.initDb();
  // Reaplica os IPs banidos PARA SEMPRE (o Shield guarda tudo em memória e zera no restart).
  try {
    const sh = global[Symbol.for('bluex.shield.patched')];
    const rows = await db.all('SELECT ip FROM ip_bans');
    if (sh) rows.forEach((r) => sh.ban(r.ip, 60 * 24 * 365 * 10));
    if (rows.length) console.log(`[BLUEX SHIELD] ${rows.length} IP(s) banido(s) para sempre foram recarregados.`);
  } catch (e) { console.error('[BLUEX SHIELD] erro ao recarregar bans permanentes:', e && e.message); }
  httpServer.listen(PORT, () => {
    console.log(`NEXT GAME rodando em http://localhost:${PORT}`);
  });

  // Apaga o que já passou do prazo da Política de Privacidade (1x por dia).
  setTimeout(privacidade.limparDadosVencidos, 60 * 1000);
  setInterval(privacidade.limparDadosVencidos, 24 * 60 * 60 * 1000);

  // IA copiloto: roda a análise automaticamente a cada 30 minutos (além do
  // botão "Analisar agora" no painel ROOT, que chama a mesma função na
  // hora). Só CRIA alertas quando detecta algo — nunca executa ação
  // nenhuma sozinha, ver runAiAnalysis().
  setInterval(() => {
    runAiAnalysis();
  }, 30 * 60 * 1000);
  // Primeira rodada logo na subida do servidor, sem esperar 30min pra ter
  // dado no painel.
  setTimeout(() => runAiAnalysis(), 15 * 1000);

  // Monitor inteligente de saúde técnica (item pedido: "análise de tudo a
  // cada 10 min... testes periódicos") — testa banco/BLUEX/Groq de verdade e
  // guarda o resultado no banco (ver runTechnicalHealthCheck()).
  setInterval(() => {
    runTechnicalHealthCheck().catch((err) => console.error('Erro no monitor de saúde técnica:', err.message));
  }, 10 * 60 * 1000);
  setTimeout(() => {
    runTechnicalHealthCheck().catch((err) => console.error('Erro no monitor de saúde técnica:', err.message));
  }, 20 * 1000);
}

main().catch((err) => {
  console.error('Erro ao iniciar o servidor:', err);
  process.exit(1);
});
