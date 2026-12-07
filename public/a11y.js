/* Acessibilidade: nomes para leitores de tela, uso por teclado e foco nas
   janelas. Roda por cima do site, sem mudar o visual. */
(function () {
  const CLICKABLE = '.channel-item, .server-row, .friend-row, .app-sidebar-item, a:not([href])';
  const MODAL = '.modal-overlay';
  const FOCUS = 'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';
  const visible = (el) => !el.disabled && el.getClientRects().length > 0;
  let uid = 0;

  function name(el) { return el.getAttribute('aria-label') || el.getAttribute('aria-labelledby') || (el.labels && el.labels.length); }
  // Botões e campos só com ícone, sem texto nem dica.
  const NAMES = {
    'bar-btn-volume-icon': 'Volume', 'btn-cancel-reply': 'Cancelar resposta', 'message-attachment-input': 'Anexar arquivo',
    'voice-message-attachment-input': 'Anexar arquivo', 'voice-invite-link': 'Link do convite', 'invite-link-display': 'Link do convite',
    'server-icon-file': 'Imagem do servidor', 'server-info-icon-file': 'Imagem do servidor', 'server-banner-file': 'Banner do servidor',
    'noise-gate-sensitivity': 'Sensibilidade do microfone', 'event-name': 'Nome do evento', 'event-description': 'Descrição do evento', 'event-date': 'Data do evento',
  };
  function fix(root) {
    const all = (sel) => [...(root.matches && root.matches(sel) ? [root] : []), ...root.querySelectorAll(sel)];
    all('img:not([alt])').forEach((i) => { i.alt = ''; });
    all('[id]').forEach((e) => { if (NAMES[e.id] && !name(e)) e.setAttribute('aria-label', NAMES[e.id]); });
    all('button[type=submit]').forEach((b) => { if (!name(b) && !b.title && !b.textContent.trim()) b.setAttribute('aria-label', 'Enviar'); });
    all('button[style*=background]').forEach((b) => { if (!name(b) && !b.title && !b.textContent.trim()) b.setAttribute('aria-label', 'Cor ' + b.style.backgroundColor); });
    all('button, a[href]').forEach((b) => { if (!name(b) && b.title && !/[\p{L}\p{N}]/u.test(b.textContent)) b.setAttribute('aria-label', b.title); });
    all('input:not([type=hidden]), select, textarea').forEach((f) => {
      if (name(f)) return;
      const wrap = f.parentElement && f.parentElement.matches('.password-toggle-wrap, .input-icon-wrap') ? f.parentElement : f;
      const l = wrap.previousElementSibling;
      if (l && l.tagName === 'LABEL' && !l.htmlFor) { if (!f.id) f.id = 'a11y-f' + ++uid; l.htmlFor = f.id; }
      else if (f.placeholder || f.title) f.setAttribute('aria-label', f.placeholder || f.title);
    });
    all(CLICKABLE).forEach((el) => {
      if (el.matches('button, [tabindex]')) return;
      // Linha que já tem botões dentro: os botões recebem o foco, não a linha.
      if (!el.onclick && el.querySelector('button')) return;
      el.tabIndex = 0;
      if (!el.querySelector('button')) el.setAttribute('role', el.tagName === 'A' ? 'link' : 'button');
    });
    all(MODAL).forEach((m) => {
      m.setAttribute('role', 'dialog'); m.setAttribute('aria-modal', 'true');
      const h = m.querySelector('h2, h3');
      if (h && !m.hasAttribute('aria-labelledby')) { if (!h.id) h.id = 'a11y-h' + ++uid; m.setAttribute('aria-labelledby', h.id); }
      watch.observe(m, { attributes: true, attributeFilter: ['class'], attributeOldValue: true });
    });
    all('.auth-error').forEach((e) => e.setAttribute('role', 'alert'));
  }

  // Abriu janela: foco entra nela. Fechou: volta pra onde estava.
  const back = new WeakMap();
  const watch = new MutationObserver((list) => list.forEach((r) => {
    const was = /\bhidden\b/.test(r.oldValue || ''), is = r.target.classList.contains('hidden');
    if (was && !is) {
      back.set(r.target, document.activeElement);
      setTimeout(() => {
        if (r.target.contains(document.activeElement) || !visible(r.target)) return;
        const card = r.target.firstElementChild || r.target;
        card.tabIndex = -1; card.focus({ preventScroll: true });
      }, 30);
    } else if (!was && is) {
      const b = back.get(r.target);
      if (b && b.isConnected && visible(b) && (document.activeElement === document.body || r.target.contains(document.activeElement))) b.focus({ preventScroll: true });
    }
  }));

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if ((e.key === 'Enter' || e.key === ' ') && t.matches && t.matches('[tabindex="0"]') && t.matches(CLICKABLE) && !t.matches('button, a[href]')) { e.preventDefault(); t.click(); return; }
    if (e.key !== 'Tab') return;
    const open = [...document.querySelectorAll(MODAL + ':not(.hidden)')].filter(visible).pop();
    if (!open) return;
    const els = [...open.querySelectorAll(FOCUS)].filter(visible);
    if (!els.length) return;
    const first = els[0], last = els[els.length - 1];
    if (!open.contains(t)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && (t === first || t === open.firstElementChild)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && t === last) { e.preventDefault(); first.focus(); }
  });

  fix(document.body);
  let pend = new Set(), timer = 0;
  new MutationObserver((list) => {
    list.forEach((r) => r.addedNodes.forEach((n) => { if (n.nodeType === 1) pend.add(n); }));
    if (pend.size && !timer) timer = setTimeout(() => { timer = 0; const p = pend; pend = new Set(); p.forEach((n) => n.isConnected && fix(n)); }, 200);
  }).observe(document.body, { childList: true, subtree: true });
})();
