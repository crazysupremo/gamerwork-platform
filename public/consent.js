/* Aviso de cookies. Nada de terceiros carrega antes do "Aceitar".
   Uso: NGConsent.allowed() · NGConsent.onAllow(fn) · NGConsent.open() */
(function () {
  const KEY = 'ng_consent_v1';
  const waiting = [];
  let box = null;
  function read() { try { return JSON.parse(localStorage.getItem(KEY)); } catch (_) { return null; } }
  let choice = read();
  function allowed() { return !!(choice && choice.external); }
  function close() { if (box) box.remove(); box = null; document.documentElement.classList.remove('ng-consent-open'); }
  function choose(external) {
    const before = allowed();
    choice = { external: external, at: new Date().toISOString() };
    try { localStorage.setItem(KEY, JSON.stringify(choice)); } catch (_) {}
    close();
    if (external) waiting.splice(0).forEach((fn) => { try { fn(); } catch (e) { console.error(e); } });
    else if (before) location.reload(); // tira o que já tinha carregado
  }
  function open() {
    if (box) return;
    box = document.createElement('section');
    box.id = 'ng-consent';
    box.setAttribute('role', 'region');
    box.setAttribute('aria-label', 'Aviso de cookies');
    box.innerHTML = '<p><strong>Cookies</strong> O site usa só o necessário para funcionar. Conteúdo de outros sites, como o player do YouTube, só carrega se você aceitar. <a href="/privacidade" target="_blank" rel="noopener">Saiba mais</a></p><div><button type="button" data-c="0">Recusar</button><button type="button" data-c="1">Aceitar</button></div>';
    box.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) choose(b.dataset.c === '1'); });
    document.body.prepend(box);
    document.documentElement.classList.add('ng-consent-open');
    // A tela encolhe a altura da faixa, pra ela não cobrir nenhum botão.
    const size = () => box && document.documentElement.style.setProperty('--ng-consent-h', box.offsetHeight + 'px');
    size();
    addEventListener('resize', size);
  }
  window.NGConsent = { allowed: allowed, open: open, onAllow: (fn) => (allowed() ? fn() : waiting.push(fn)) };
  document.addEventListener('click', (e) => {
    const t = e.target.closest && e.target.closest('[data-open-consent]');
    if (t) { e.preventDefault(); open(); }
  });
  if (!choice) document.addEventListener('DOMContentLoaded', open);
})();
