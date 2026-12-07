// Direitos do usuário (LGPD): páginas legais, registro de consentimento,
// novidades por e-mail, baixar dados, excluir conta e limpeza por prazo.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { ListObjectsV2Command, DeleteObjectsCommand } = require('@aws-sdk/client-s3');
const { termos, politica, pagina, casca, CURRENT_TERMS_VERSION } = require('./textos');

const IDADE_MINIMA = 13;

// Idade em anos completos (data no formato AAAA-MM-DD).
function idadeEmAnos(nascimento, hoje = new Date()) {
  const [a, m, d] = String(nascimento).split('-').map(Number);
  let idade = hoje.getUTCFullYear() - a;
  if (hoje.getUTCMonth() + 1 < m || (hoje.getUTCMonth() + 1 === m && hoje.getUTCDate() < d)) idade -= 1;
  return idade;
}

// Tabelas com dados da própria pessoa: [tabela, coluna do usuário, entra na exclusão?]
const TABELAS = [
  ['message_reactions', 'user_id', true], ['tournament_registrations', 'user_id', true],
  ['server_event_rsvps', 'user_id', true], ['user_rewards', 'user_id', true],
  ['user_mission_progress', 'user_id', true], ['server_members', 'user_id', true],
  ['server_member_roles', 'user_id', true], ['server_rule_acceptances', 'user_id', true],
  ['friendships', 'user_a', true], ['friendships', 'user_b', true],
  ['channel_reads', 'user_id', true], ['blocked_users', 'user_id', true],
  ['notification_prefs', 'user_id', true], ['game_profiles', 'user_id', true],
  ['lfg_posts', 'user_id', true], ['lfg_group_members', 'user_id', true],
  ['team_members', 'user_id', true], ['clan_members', 'user_id', true],
  ['reputation_endorsements', 'from_user_id', true], ['feed_posts', 'user_id', true],
  ['clips', 'user_id', true], ['content_comments', 'user_id', true], ['content_likes', 'user_id', true],
  ['streams', 'user_id', true], ['stream_follows', 'follower_id', true],
  ['event_participants', 'user_id', true], ['coin_transactions', 'user_id', true],
  ['coin_purchases', 'user_id', true], ['org_tryout_applications', 'user_id', true],
  ['marketplace_profiles', 'user_id', true], ['marketplace_reviews', 'reviewer_id', true],
  ['external_integrations', 'user_id', true], ['saved_games', 'user_id', true],
  ['plus_v2_themes', 'owner_user_id', true],
  // Ficam guardadas pelo prazo da política mesmo depois da exclusão.
  ['user_sessions', 'user_id', false], ['subscriptions', 'user_id', false],
  ['support_tickets', 'user_id', false], ['reports', 'reporter_user_id', false],
  ['blocked_messages', 'user_id', false], ['flagged_frames', 'user_id', false],
  ['consent_logs', 'user_id', false], ['audit_logs', 'actor_id', false],
];

// Nunca saem no arquivo baixado: senha, 2FA e códigos.
const SEGREDOS = /^(password_hash|totp_secret|.*_code|.*_token|.*_expires)$/;

module.exports = function registrarPrivacidade(ctx) {
  const { app, db, io, uuidv4, requireAuth, asyncHandler, logAudit, cancelarAssinaturas, abrirTicket, isR2Configured, getR2Client, secret } = ctx;
  const limite = (max) => rateLimit({
    windowMs: 60 * 60 * 1000, max, standardHeaders: true, legacyHeaders: false, validate: false,
    message: { error: 'Muitas tentativas. Aguarde um pouco e tente de novo.' },
  });

  app.get('/termos', (req, res) => res.send(pagina(termos())));
  app.get('/privacidade', (req, res) => res.send(pagina(politica())));
  app.get(['/termos.html', '/privacidade.html'], (req, res) => res.redirect(301, req.path.replace('.html', '')));

  // ---------- Consentimentos ----------
  async function registrarConsentimento(userId, kind, granted, via) {
    await db.run('INSERT INTO consent_logs (id, user_id, kind, version, granted, via) VALUES (?, ?, ?, ?, ?, ?)', [
      uuidv4(), userId, kind, CURRENT_TERMS_VERSION, granted ? 1 : 0, via,
    ]);
  }
  async function definirNovidades(userId, quer, via) {
    await db.run('UPDATE users SET marketing_opt_in = ? WHERE id = ?', [quer ? 1 : 0, userId]);
    await registrarConsentimento(userId, 'novidades_email', quer, via);
  }

  app.get('/api/privacy/marketing', requireAuth, (req, res) => res.json({ opt_in: !!req.user.marketing_opt_in }));
  app.put('/api/privacy/marketing', requireAuth, asyncHandler(async (req, res) => {
    const quer = (req.body || {}).opt_in === true;
    await definirNovidades(req.user.id, quer, 'configuracoes');
    res.json({ ok: true, opt_in: quer });
  }));

  // Link de descadastro: só o id e uma assinatura, nunca o e-mail. Abrir a
  // página não muda nada (antivírus abrem links sozinhos), só o botão.
  const assinar = (id) => crypto.createHmac('sha256', secret).update('descadastro:' + id).digest('base64url');
  function linkDescadastro(id) {
    const base = (process.env.PUBLIC_URL || 'https://nextgameblue.stream').replace(/\/$/, '');
    return `${base}/descadastrar?u=${encodeURIComponent(id)}&t=${assinar(id)}`;
  }
  function assinaturaValida(q) {
    const a = Buffer.from(String(q.t || ''));
    const b = Buffer.from(assinar(String(q.u || '')));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  app.get('/descadastrar', (req, res) => {
    if (!assinaturaValida(req.query)) return res.status(400).send(casca('Link inválido', '<h1>Link inválido</h1><p>Abra o link direto do e-mail ou desative as novidades em Configurações &gt; Privacidade.</p>'));
    res.send(casca('Parar de receber novidades', '<h1>Parar de receber novidades?</h1><p>E-mails de segurança, como código de confirmação e troca de senha, continuam chegando porque são necessários para usar a conta.</p><form method="post"><button type="submit">Sim, parar de receber</button></form>'));
  });
  app.post('/descadastrar', limite(30), asyncHandler(async (req, res) => {
    if (!assinaturaValida(req.query)) return res.status(400).send(casca('Link inválido', '<h1>Link inválido</h1>'));
    const u = await db.get('SELECT id, marketing_opt_in FROM users WHERE id = ?', [String(req.query.u)]);
    if (u && u.marketing_opt_in) await definirNovidades(u.id, false, 'link_email');
    res.send(casca('Pronto', '<h1>Pronto!</h1><p>Você não vai mais receber novidades e promoções por e-mail.</p>'));
  }));

  // ---------- Baixar meus dados ----------
  app.get('/api/privacy/export', requireAuth, limite(10), asyncHandler(async (req, res) => {
    const id = req.user.id;
    const conta = Object.fromEntries(Object.entries({ ...req.user }).filter(([k]) => !SEGREDOS.test(k) && !/^\d+$/.test(k)));
    const num = (k, v) => (typeof v === 'bigint' ? Number(v) : v);
    const tabelas = {};
    for (const [t, c] of TABELAS) {
      const linhas = await db.all(`SELECT * FROM ${t} WHERE ${c} = ?`, [id]);
      if (linhas.length) tabelas[t] = (tabelas[t] || []).concat(linhas.map((l) => ({ ...l })));
    }
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="meus-dados-nextgame.json"');
    res.setHeader('Cache-Control', 'no-store');
    res.write(`{"gerado_em":${JSON.stringify(new Date().toISOString())},"conta":${JSON.stringify(conta, num)},"registros":${JSON.stringify(tabelas, num)},"mensagens":[`);
    // Em partes, pra não carregar o histórico inteiro na memória.
    try {
      let ultimo = 0;
      let primeira = true;
      for (;;) {
        const lote = await db.all(
          'SELECT rowid AS n, id, channel_id, content, attachment, edited, deleted, created_at FROM messages WHERE user_id = ? AND rowid > ? ORDER BY rowid LIMIT 100', [id, ultimo]);
        if (!lote.length) break;
        for (const { n, ...m } of lote.map((l) => ({ ...l }))) {
          res.write((primeira ? '' : ',') + JSON.stringify(m, num));
          primeira = false;
          ultimo = Number(n);
        }
      }
      res.end(']}');
    } catch (err) {
      console.error('Erro ao exportar dados:', err.message);
      res.destroy(err);
    }
  }));

  // ---------- Excluir minha conta ----------
  async function apagarArquivosR2(prefixo, manter) {
    const Bucket = process.env.R2_BUCKET_NAME;
    let ContinuationToken;
    do {
      const r = await getR2Client().send(new ListObjectsV2Command({ Bucket, Prefix: prefixo, ContinuationToken }));
      const Objects = (r.Contents || []).filter((o) => !manter.some((txt) => txt.includes(o.Key))).map((o) => ({ Key: o.Key }));
      if (Objects.length) {
        const d = await getR2Client().send(new DeleteObjectsCommand({ Bucket, Delete: { Objects, Quiet: true } }));
        if (d.Errors && d.Errors.length) throw new Error(`${d.Errors.length} arquivo(s) não apagado(s)`);
      }
      ContinuationToken = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (ContinuationToken);
  }

  async function excluirConta(user) {
    const id = user.id;
    // Mensagem denunciada ou sinalizada vira prova por 12 meses (senão quem
    // abusa de alguém apagaria a conta pra sumir com tudo).
    const ehProva = 'user_id = ? AND (flagged = 1 OR id IN (SELECT message_id FROM reports WHERE message_id IS NOT NULL))';
    await db.run(
      `INSERT OR IGNORE INTO blocked_messages (id, channel_id, user_id, username, content, flag_categories, attachment)
       SELECT id, channel_id, user_id, username, content, flag_categories, attachment FROM messages WHERE ${ehProva}`, [id]);
    const provas = (await db.all('SELECT attachment FROM blocked_messages WHERE user_id = ? AND attachment IS NOT NULL', [id])).map((r) => r.attachment);

    await db.run('DELETE FROM message_reactions WHERE message_id IN (SELECT id FROM messages WHERE user_id = ?)', [id]);
    await db.run('DELETE FROM messages WHERE user_id = ?', [id]);
    await db.run("UPDATE messages SET content = REPLACE(content, ?, 'Alguém') WHERE content = ?", [
      user.username, `🎉 ${user.username} acabou de entrar no NEXT GAME! Dê as boas-vindas.`]);
    // Conversa com a IA é só da pessoa: some inteira.
    await db.run("DELETE FROM messages WHERE channel_id IN (SELECT id FROM dm_channels WHERE (user_a = ? AND user_b = 'ai-assistant-bot') OR (user_b = ? AND user_a = 'ai-assistant-bot'))", [id, id]);

    // Servidores e times com outras pessoas passam pro membro mais antigo.
    await db.run(
      `UPDATE servers SET owner_id = (SELECT m.user_id FROM server_members m JOIN users u ON u.id = m.user_id
         WHERE m.category = servers.category AND m.user_id NOT IN (?, 'ai-assistant-bot') AND u.is_banned = 0 ORDER BY m.joined_at LIMIT 1)
       WHERE owner_id = ?`, [id, id]);
    await db.run(
      `UPDATE teams SET leader_id = COALESCE((SELECT m.user_id FROM team_members m WHERE m.team_id = teams.id AND m.user_id != ? ORDER BY m.joined_at LIMIT 1), leader_id)
       WHERE leader_id = ?`, [id, id]);

    for (const [t, c, apagar] of TABELAS) if (apagar) await db.run(`DELETE FROM ${t} WHERE ${c} = ?`, [id]);
    await db.run('DELETE FROM reputation_endorsements WHERE to_user_id = ?', [id]);
    await db.run('DELETE FROM stream_follows WHERE streamer_id = ?', [id]);
    await db.run('DELETE FROM blocked_users WHERE blocked_user_id = ?', [id]);
    await db.run("UPDATE tournament_matches SET player_a_name = 'Conta excluída' WHERE player_a_id = ?", [id]);
    await db.run("UPDATE tournament_matches SET player_b_name = 'Conta excluída' WHERE player_b_id = ?", [id]);
    await db.run("UPDATE audit_logs SET actor_username = 'Conta excluída' WHERE actor_id = ?", [id]);
    await db.run("UPDATE admin_investigation_log SET target_username = 'Conta excluída' WHERE target_user_id = ?", [id]);

    // A linha em users fica sem nenhum dado pessoal, só pra não quebrar o
    // histórico das outras pessoas (DMs, chaves de torneio).
    const manter = new Set(['id', 'created_at', 'terms_version', 'terms_accepted_at']);
    const fixos = {
      username: 'excluido_' + crypto.randomBytes(5).toString('hex'), password_hash: '!', discriminator: '0000', username_tag: null,
      is_banned: 1, ban_reason: 'Conta excluída pelo titular', plan: 'free', presence_status: 'offline', plus2_custom_bg_type: 'image',
    };
    const colunas = await db.all('PRAGMA table_info(users)');
    const set = [];
    const args = [];
    for (const c of colunas) {
      if (manter.has(c.name)) continue;
      set.push(`${c.name} = ?`);
      args.push(c.name in fixos ? fixos[c.name] : Number(c.notnull) ? 0 : null);
    }
    await db.run(`UPDATE users SET ${set.join(', ')} WHERE id = ?`, [...args, id]);
    await db.run('UPDATE user_sessions SET revoked = 1 WHERE user_id = ?', [id]);
    return provas;
  }

  app.post('/api/privacy/delete-account', requireAuth, limite(10), asyncHandler(async (req, res) => {
    const { password, confirm } = req.body || {};
    if (String(confirm || '').trim().toUpperCase() !== 'EXCLUIR') return res.status(400).json({ error: 'Digite EXCLUIR para confirmar.' });
    if (typeof password !== 'string' || !bcrypt.compareSync(password, req.user.password_hash)) return res.status(403).json({ error: 'Senha incorreta.' });
    if (req.user.is_admin || req.user.is_root) {
      const outro = await db.get("SELECT id FROM users WHERE is_admin = 1 AND is_banned = 0 AND id NOT IN (?, 'ai-assistant-bot')", [req.user.id]);
      if (!outro) return res.status(409).json({ error: 'Você é o único administrador. Passe a administração para outra conta antes de excluir esta.' });
    }
    try {
      await cancelarAssinaturas(req.user);
    } catch (err) {
      console.error('Exclusão de conta: falha ao cancelar assinatura:', err.message);
      return res.status(502).json({ error: 'Não conseguimos cancelar sua assinatura no PayPal agora, então a conta não foi excluída (senão a cobrança continuaria). Tente de novo em alguns minutos.' });
    }
    const id = req.user.id;
    const provas = await excluirConta(req.user);
    logAudit(null, 'account_deleted_by_owner', 'user', id);
    for (const s of io.sockets.sockets.values()) if (s.user && s.user.id === id) s.disconnect(true);
    req.session = null;
    res.json({ ok: true });
    if (isR2Configured()) {
      apagarArquivosR2(`attachments/${id}/`, provas).catch((err) => {
        console.error('Exclusão de conta: falha ao apagar arquivos no R2:', err.message);
        abrirTicket({ category: 'privacidade', subject: 'Apagar arquivos de conta excluída', message: `A conta foi excluída, mas os arquivos no Cloudflare R2 não. Apague a pasta attachments/${id}/ no painel do R2.` }).catch(() => {});
      });
    }
  }));

  // ---------- Limpeza por prazo (os mesmos prazos da Política, item 5) ----------
  async function limparDadosVencidos() {
    const regras = [
      ["DELETE FROM user_sessions WHERE last_seen_at < datetime('now', '-6 months')"],
      ["UPDATE users SET verification_code = NULL, verification_expires = NULL WHERE verification_expires IS NOT NULL AND datetime(verification_expires) < datetime('now', '-1 day')"],
      ["UPDATE users SET reset_token = NULL, reset_token_expires = NULL WHERE reset_token_expires IS NOT NULL AND datetime(reset_token_expires) < datetime('now', '-1 day')"],
      ["UPDATE users SET backup_email_code = NULL, backup_email_code_expires = NULL WHERE backup_email_code_expires IS NOT NULL AND datetime(backup_email_code_expires) < datetime('now', '-1 day')"],
      ["UPDATE users SET recovery_code = NULL, recovery_code_expires = NULL WHERE recovery_code_expires IS NOT NULL AND datetime(recovery_code_expires) < datetime('now', '-1 day')"],
      ["DELETE FROM flagged_frames WHERE created_at < datetime('now', '-12 months')"],
      ["DELETE FROM support_tickets WHERE created_at < datetime('now', '-24 months')"],
      ["DELETE FROM audit_logs WHERE created_at < datetime('now', '-24 months')"],
      ["DELETE FROM admin_investigation_log WHERE created_at < datetime('now', '-24 months')"],
      ["DELETE FROM subscriptions WHERE status NOT IN ('active', 'pending') AND updated_at < datetime('now', '-5 years')"],
      ["DELETE FROM consent_logs WHERE created_at < datetime('now', '-5 years') AND user_id IN (SELECT id FROM users WHERE password_hash = '!')"],
    ];
    for (const [sql] of regras) {
      try { await db.run(sql); } catch (err) { console.error('Limpeza de dados:', err.message); }
    }
    // Provas vencidas: se a conta já foi excluída, apaga também os arquivos.
    try {
      const donos = await db.all("SELECT DISTINCT b.user_id FROM blocked_messages b JOIN users u ON u.id = b.user_id WHERE b.created_at < datetime('now', '-12 months') AND b.attachment IS NOT NULL AND u.password_hash = '!'");
      if (isR2Configured()) {
        for (const d of donos) {
          const vivas = (await db.all("SELECT attachment FROM blocked_messages WHERE user_id = ? AND attachment IS NOT NULL AND created_at >= datetime('now', '-12 months')", [d.user_id])).map((r) => r.attachment);
          await apagarArquivosR2(`attachments/${d.user_id}/`, vivas);
        }
      }
      await db.run("DELETE FROM blocked_messages WHERE created_at < datetime('now', '-12 months')");
    } catch (err) { console.error('Limpeza de provas:', err.message); }
  }

  return { registrarConsentimento, definirNovidades, linkDescadastro, limparDadosVencidos };
};
module.exports.idadeEmAnos = idadeEmAnos;
module.exports.IDADE_MINIMA = IDADE_MINIMA;
