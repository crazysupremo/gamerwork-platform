'use strict';
/* NEXT RADIO — aba lateral que abre por cima do login (e do site). O conteúdo é a própria página
   /baixar-radio.html num iframe: um lugar só para manter, e o tema do site não mexe no visual dela.
   Qualquer link com a classe .next-radio-link abre a aba; com Ctrl/botão do meio, abre a página. */
(function () {
  var panel = document.getElementById('nxr-aba');
  if (!panel) return;
  var sheet = panel.querySelector('.nxr-sheet'), frame = panel.querySelector('iframe'), tab = document.getElementById('nxr-tab');
  var back = null; // quem abriu: recebe o foco de volta

  function isOpen() { return panel.classList.contains('open'); }
  function open(from) {
    if (isOpen()) return;
    back = from || null;
    if (!frame.getAttribute('src')) frame.src = frame.dataset.src; // só carrega quando a pessoa quer ver
    panel.inert = false;
    panel.classList.add('open');
    tab.setAttribute('aria-expanded', 'true');
    panel.querySelector('.nxr-close').focus({ preventScroll: true });
  }
  function close() {
    if (!isOpen()) return;
    panel.classList.remove('open');
    panel.inert = true;
    tab.setAttribute('aria-expanded', 'false');
    if (back && back.isConnected) back.focus({ preventScroll: true });
  }

  document.addEventListener('click', function (e) {
    var a = e.target.closest && e.target.closest('.next-radio-link');
    if (!a || e.ctrlKey || e.metaKey || e.shiftKey || e.button) return;
    e.preventDefault();
    open(a);
  });
  tab.addEventListener('click', function () { open(tab); });
  panel.querySelector('.nxr-close').addEventListener('click', close);
  panel.querySelector('.nxr-fade').addEventListener('click', close);
  function esc(e) { if (e.key === 'Escape' && isOpen()) { e.stopPropagation(); close(); } }
  document.addEventListener('keydown', esc, true);
  frame.addEventListener('load', function () { try { frame.contentWindow.addEventListener('keydown', esc); } catch (_) { /* outra origem: o X continua valendo */ } });
  sheet.addEventListener('keydown', function (e) { // o Tab não escapa para o login que está atrás
    if (e.key === 'Tab' && e.shiftKey && e.target.classList.contains('nxr-close')) { e.preventDefault(); frame.focus(); }
  });
})();
