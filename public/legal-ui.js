/* Privacidade e assinatura: telas que falam com /api/privacy e /api/paypal. */
(function () {
  const $ = (id) => document.getElementById(id);
  const api = async (url, method, body) => {
    const r = await fetch(url, { method: method || 'GET', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(d.error || 'Não deu certo agora. Tente de novo.');
    return d;
  };
  const dia = (iso) => new Date(iso).toLocaleDateString('pt-BR');

  // ---------- Novidades por e-mail ----------
  const mk = $('marketing-opt-in');
  window.loadPrivacyPrefs = async () => { try { mk.checked = (await api('/api/privacy/marketing')).opt_in; } catch (_) {} };
  mk.onchange = async () => {
    try { await api('/api/privacy/marketing', 'PUT', { opt_in: mk.checked }); showCopyToast(mk.checked ? 'Você vai receber novidades por e-mail' : 'Você não vai mais receber novidades'); }
    catch (e) { mk.checked = !mk.checked; showCopyToast(e.message); }
  };

  // ---------- Baixar dados ----------
  document.querySelectorAll('[data-export-data]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      try {
        const r = await fetch('/api/privacy/export', { credentials: 'include' });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Não deu certo agora.');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(await r.blob());
        a.download = 'meus-dados-nextgame.json';
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      } catch (e) { alert(e.message); }
      b.disabled = false;
    };
  });

  // ---------- Excluir conta ----------
  const modal = $('modal-delete-account');
  document.querySelectorAll('[data-delete-account]').forEach((b) => {
    b.onclick = () => { $('form-delete-account').reset(); $('delete-account-error').textContent = ''; modal.classList.remove('hidden'); };
  });
  $('btn-close-delete-account').onclick = () => modal.classList.add('hidden');
  $('form-delete-account').onsubmit = async (e) => {
    e.preventDefault();
    const btn = $('btn-confirm-delete-account');
    $('delete-account-error').textContent = '';
    btn.disabled = true;
    try {
      await api('/api/privacy/delete-account', 'POST', { password: $('delete-account-password').value, confirm: $('delete-account-confirm').value });
      localStorage.removeItem('ng_remember_me');
      alert('Sua conta foi excluída.');
      location.href = '/';
    } catch (err) { $('delete-account-error').textContent = err.message; btn.disabled = false; }
  };

  // ---------- NEXTGAME PLUS: preço antes de pagar e cancelar no mesmo lugar ----------
  const PERIODO = { DAY: ['dia', 'dias'], WEEK: ['semana', 'semanas'], MONTH: ['mês', 'meses'], YEAR: ['ano', 'anos'] };
  const periodo = (u, q) => (q > 1 ? q + ' ' : '') + (PERIODO[u] || PERIODO.MONTH)[q > 1 ? 1 : 0];
  window.renderPlusTerms = (p) => {
    const el = $('plus-price-line');
    if (!p || p.valor == null) { el.textContent = 'O valor e o período aparecem na tela do PayPal antes de você confirmar.'; return; }
    const brl = (v) => v.toLocaleString('pt-BR', { style: 'currency', currency: p.moeda });
    let t = `${brl(p.valor)} por ${periodo(p.unidade, p.quantidade)}`;
    if (p.teste) t = `${p.teste.valor ? brl(p.teste.valor) : 'Grátis'} por ${periodo(p.teste.unidade, p.teste.quantidade)}, depois ${t}`;
    t += p.taxaInicial ? `, mais ${brl(p.taxaInicial)} de taxa única na primeira cobrança.` : '. Sem taxa extra.';
    el.textContent = t;
  };
  window.loadMySubscription = async () => {
    const box = $('plus-manage');
    box.classList.add('hidden');
    let s;
    try { s = await api('/api/paypal/my-subscription'); } catch (_) { return; }
    if (!s.ativa && !s.acesso_ate) return;
    $('plus-manage-info').textContent = s.ativa
      ? `Renovação automática ligada.${s.proxima_cobranca ? ` Próxima cobrança em ${dia(s.proxima_cobranca)}.` : ''}`
      : `Assinatura cancelada. Seu PLUS vale até ${dia(s.acesso_ate)} e não haverá nova cobrança.`;
    $('btn-plus-cancel').classList.toggle('hidden', !s.ativa);
    $('btn-plus-withdraw').classList.toggle('hidden', !s.arrependimento);
    $('plus-manage-msg').textContent = '';
    box.classList.remove('hidden');
  };
  async function encerrar(arrependimento) {
    const msg = arrependimento
      ? 'Desistir e receber o dinheiro de volta?\n\nO PLUS termina agora e o valor é devolvido pelo PayPal.'
      : 'Cancelar a assinatura?\n\nNão haverá nova cobrança. O PLUS continua até o fim do período já pago.';
    if (!confirm(msg)) return;
    const bs = [$('btn-plus-cancel'), $('btn-plus-withdraw')];
    bs.forEach((b) => { b.disabled = true; });
    try {
      const r = await api('/api/paypal/cancel-subscription', 'POST', { arrependimento });
      const m = await api('/api/me');
      me.plan = m.plan;
      updatePlusBadgeUI();
      await openPlusUpgradeModal();
      await window.loadMySubscription();
      showCopyToast(arrependimento ? 'Pronto! Assinatura encerrada e reembolso solicitado' : `Cancelada. Seu PLUS vale até ${r.acesso_ate ? dia(r.acesso_ate) : 'hoje'}`);
    } catch (e) { $('plus-manage-msg').textContent = e.message; }
    bs.forEach((b) => { b.disabled = false; });
  }
  $('btn-plus-cancel').onclick = () => encerrar(false);
  $('btn-plus-withdraw').onclick = () => encerrar(true);
})();
