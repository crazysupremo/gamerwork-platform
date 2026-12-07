// Textos legais do site (Termos de Uso e Política de Privacidade).
//
// IMPORTANTE pra quem administra: estes textos descrevem o que o código FAZ de
// verdade. Se mudar um prazo em legal/privacidade.js, mude aqui também. Não
// substituem a revisão de um advogado.
//
// Mudou algo material? Suba CURRENT_TERMS_VERSION: todo mundo aceita de novo.
const CURRENT_TERMS_VERSION = '2026-12-07-v3';
const DATA_TEXTO = '7 de dezembro de 2026';

// Dados opcionais de identificação, preenchidos nas variáveis do Render. Só
// aparecem no site se existirem.
function contato() {
  const limpo = (v) => String(v || '').trim().slice(0, 200);
  return {
    responsavel: limpo(process.env.LEGAL_OWNER_NAME),
    endereco: limpo(process.env.LEGAL_ADDRESS),
    email: limpo(process.env.LEGAL_CONTACT_EMAIL),
    encarregado: limpo(process.env.LEGAL_DPO_NAME),
  };
}

function linhasContato() {
  const c = contato();
  return [
    'Site: NEXT GAME (nextgameblue.stream)',
    c.responsavel && `Responsável: ${c.responsavel}`,
    c.endereco && `Endereço: ${c.endereco}`,
    c.encarregado && `Encarregado(a) de dados: ${c.encarregado}`,
    c.email && `E-mail: ${c.email}`,
    'Formulário: "Fale com o suporte", na tela de entrada ou em Configurações > Privacidade. Para assuntos de dados pessoais, escolha "Privacidade e meus dados". Funciona mesmo sem conta.',
  ].filter(Boolean).map((l) => '- ' + l).join('\n');
}

function termos() {
  return `TERMOS DE USO E DIRETRIZES DA COMUNIDADE — NEXT GAME
Última atualização: ${DATA_TEXTO}

Bem-vindo(a) ao NEXT GAME. Estes Termos regem o uso da plataforma (chat, voz, vídeo, servidores, jogos e recursos relacionados, "a Plataforma"). Ao criar uma conta, você concorda com eles. Se não concorda, não use a Plataforma.

1. QUEM PODE USAR
1.1. Idade mínima: é proibido criar ou usar uma conta com menos de 13 (treze) anos completos.
1.2. Entre 13 e 17 anos, só com autorização de um dos pais ou responsável legal, que deve estar ciente do uso e destes Termos. Compras nessa faixa também precisam da autorização do responsável.
1.3. Informe dados verdadeiros no cadastro (inclusive sua idade) e mantenha sua senha em sigilo. Se notar uso indevido da sua conta, avise o suporte.
1.4. É proibido criar contas para contornar um banimento, suspensão ou silenciamento.

2. CONTEÚDO E CONDUTA PROIBIDOS
Em mensagens, voz, vídeo, imagens, nomes, avatares ou qualquer outro conteúdo, é proibido:
a) Publicar, transmitir ou incentivar conteúdo de exploração ou abuso sexual infantil. Proibição absoluta, com denúncia às autoridades.
b) Aliciar, assediar ou tentar contato sexual ou inadequado com menores de idade.
c) Ameaçar com violência real, incitar crimes ou promover terrorismo ou extremismo violento.
d) Publicar discurso de ódio ou discriminação por raça, etnia, religião, gênero, orientação sexual, deficiência ou nacionalidade.
e) Incentivar automutilação, suicídio ou transtornos alimentares, inclusive "desafios".
f) Divulgar ou negociar armas reais, explosivos ou drogas ilícitas.
g) Assediar, perseguir, ameaçar ou expor dados pessoais de alguém sem consentimento.
h) Enviar spam, phishing, malware ou links maliciosos, ou se passar por outra pessoa.
i) Trapacear, explorar falhas ou usar automações não autorizadas para obter vantagem.
j) Violar direitos autorais, marcas ou outros direitos de terceiros.
k) Usar a Plataforma para atividades ilegais.

3. MODERAÇÃO
3.1. Usamos moderação automática (inclusive inteligência artificial em textos e imagens) e moderação humana.
3.2. Conteúdo que viole estes Termos pode ser removido, sinalizado ou bloqueado.
3.3. Conforme a gravidade, podemos aplicar aviso, silenciamento, suspensão, banimento ou encaminhar o caso às autoridades.
3.4. Administradores podem acessar conversas para investigar denúncia ou suspeita de violação. O motivo e o acesso ficam registrados.
3.5. Você pode pedir a revisão de uma decisão, inclusive automática, pelo "Fale com o suporte", mesmo com a conta bloqueada.

4. SERVIDORES CRIADOS POR USUÁRIOS
4.1. Donos de servidor podem criar regras próprias, desde que não contrariem estes Termos, e devem moderar a própria comunidade de forma razoável.

5. SEU CONTEÚDO
5.1. O que você envia continua sendo seu. Você nos dá uma licença não exclusiva para armazenar, processar (inclusive moderar) e exibir esse conteúdo dentro da Plataforma enquanto ele estiver nela.
5.2. Você declara ter os direitos sobre o que envia.

6. PRIVACIDADE
6.1. O tratamento dos seus dados está explicado na Política de Privacidade, em nextgameblue.stream/privacidade.

7. NEXTGAME PLUS: PREÇO, RENOVAÇÃO, CANCELAMENTO E REEMBOLSO
7.1. O NEXTGAME PLUS é uma assinatura opcional, paga pelo PayPal. O uso básico da Plataforma é gratuito.
7.2. Renovação automática: a assinatura se renova sozinha no fim de cada período, pelo valor mostrado antes do pagamento, até você cancelar.
7.3. Sem taxa escondida: o NEXT GAME não cobra nada além do valor mostrado antes do pagamento. Se a moeda do seu cartão for diferente, o PayPal ou seu banco podem aplicar câmbio e impostos próprios.
7.4. Cancelar: em Configurações > NEXTGAME PLUS, no mesmo lugar onde você assinou, a qualquer momento. A cobrança para e o PLUS continua até o fim do período já pago.
7.5. Arrependimento: você tem 7 (sete) dias, contados da contratação, para desistir e receber de volta tudo o que pagou, sem precisar explicar o motivo (art. 49 do Código de Defesa do Consumidor). O botão fica no mesmo lugar do cancelamento. O PLUS é encerrado na hora e o valor é devolvido pelo PayPal.
7.6. Falha ou indisponibilidade do serviço pago: valem os direitos previstos no Código de Defesa do Consumidor. Fale com o suporte, na categoria "Cobrança".
7.7. Códigos promocionais e PLUS recebido como prêmio têm o prazo informado no resgate e não geram cobrança nem renovação.

8. FUNCIONAMENTO E RESPONSABILIDADE
8.1. A Plataforma passa por manutenções e pode ter falhas ou ficar fora do ar. Não garantimos que toda violação será detectada antes de causar dano.
8.2. Respondemos pelos nossos serviços nos termos da lei. Nada aqui retira direitos que a lei garante a você.

9. ENCERRAMENTO DE CONTA
9.1. Você pode excluir sua conta quando quiser em Configurações > Privacidade > Excluir minha conta.
9.2. Podemos suspender ou encerrar contas que violem estes Termos. Você pode contestar pelo suporte.

10. ALTERAÇÕES
10.1. Mudanças importantes nestes Termos serão mostradas a você e vão exigir novo aceite.

11. LEI APLICÁVEL
11.1. Valem as leis do Brasil. Você pode recorrer ao foro do seu domicílio.

12. CONTATO
${linhasContato()}`;
}

function politica() {
  return `POLÍTICA DE PRIVACIDADE — NEXT GAME
Última atualização: ${DATA_TEXTO}

Esta página explica, sem enrolação, quais dados usamos, para quê, por quanto tempo e como você manda neles. Ela segue a Lei Geral de Proteção de Dados (LGPD, Lei 13.709/2018).

1. QUEM CUIDA DOS SEUS DADOS E COMO FALAR COM A GENTE
${linhasContato()}

2. QUAIS DADOS USAMOS E PARA QUÊ
- Conta (usuário, e-mail, senha em formato embaralhado): criar e proteger sua conta. Base legal: execução do contrato.
- Data de nascimento: bloquear menores de 13 anos e proteger adolescentes. Base legal: obrigação legal.
- Perfil (nome, foto, país, idioma, jogos, plataformas, bio): opcional, para montar seu perfil. Base legal: execução do contrato.
- Mensagens, arquivos, publicações e participação em servidores: fazer a Plataforma funcionar. Base legal: execução do contrato.
- Registros de acesso (IP, navegador, data e hora): segurança e guarda exigida pelo Marco Civil da Internet. Base legal: obrigação legal.
- Análise automática de mensagens e imagens: segurança da comunidade. Base legal: legítimo interesse e proteção de menores. Você pode pedir revisão humana.
- Assinatura (identificador e situação no PayPal): liberar e cancelar o PLUS. Não recebemos nem guardamos número de cartão.
- E-mail para novidades e promoções: só se você marcar a opção. Base legal: consentimento, que pode ser retirado quando quiser.
- Verificação de idade pela câmera: opcional. A imagem é analisada no seu próprio aparelho e não é enviada para nós. Só a idade estimada é guardada.
Não vendemos seus dados e não usamos ferramentas de publicidade.

3. COOKIES E CONTEÚDO DE OUTROS SITES
- Necessários: o cookie de login e as preferências salvas no navegador (tema, "lembrar de mim", sua escolha de cookies). Sem eles o site não funciona.
- Conteúdo externo, como o player do YouTube nas salas de voz: só carrega se você clicar em "Aceitar" no aviso, ou no botão do próprio player.
- PayPal, Spotify e a verificação de idade pela câmera (que baixa um programa da rede jsDelivr): só carregam quando você clica para usar.
Recusar não bloqueia o site. Você pode mudar de ideia em "Cookies", no rodapé da entrada ou em Configurações > Privacidade.

4. QUEM TRATA DADOS PARA A GENTE
- Render (hospedagem do site), Turso (banco de dados) e Cloudflare (arquivos enviados).
- Resend (envio de e-mails).
- Groq e BLUEX (moderação e assistente de inteligência artificial).
- Metered ou servidor equivalente (conexão de voz e vídeo, quando a ligação direta não funciona).
- PayPal (pagamentos).
Alguns ficam fora do Brasil, principalmente nos Estados Unidos. Também podemos entregar dados a autoridades quando a lei obrigar.

5. POR QUANTO TEMPO GUARDAMOS
- Conta, perfil, mensagens e publicações: enquanto sua conta existir ou até você apagar.
- Registros de acesso: 6 meses desde o último uso daquela sessão.
- Códigos de confirmação e de recuperação: apagados depois que vencem.
- Mensagens bloqueadas ou denunciadas e registros de imagens sinalizadas: 12 meses.
- Conversas com o suporte e registros de administração: 24 meses.
- Histórico de assinatura: 5 anos depois de encerrada.
- Registro dos seus consentimentos: enquanto sua conta existir e por mais 5 anos, como prova.
Um dado pode ficar mais tempo se uma ordem judicial ou investigação oficial exigir.

6. SEUS DIREITOS
- Baixar seus dados: Configurações > Privacidade > Baixar meus dados.
- Corrigir: Configurações > Conta.
- Excluir: Configurações > Privacidade > Excluir minha conta.
- Parar de receber novidades: no link no fim dos e-mails ou em Configurações > Privacidade.
- Saber com quem compartilhamos, se opor a um uso ou pedir revisão humana de uma decisão automática: pelo contato do item 1.
Respondemos em até 15 dias. Você também pode reclamar na ANPD (gov.br/anpd).

7. O QUE ACONTECE QUANDO VOCÊ EXCLUI A CONTA
Apagamos seu perfil, e-mail, mensagens, arquivos, amizades e publicações, e cancelamos a assinatura do PLUS. Não dá para desfazer. Ficam só os registros do item 5 que a lei exige ou que servem de prova em denúncia, pelos prazos de lá. Conversas privadas continuam aparecendo para a outra pessoa apenas com as mensagens dela.

8. CRIANÇAS E ADOLESCENTES
Menores de 13 anos não podem ter conta. De 13 a 17, é preciso que um responsável esteja ciente e autorize. Se você é responsável e quer ver, corrigir ou apagar os dados do seu filho ou filha, ou se encontrou a conta de uma criança, fale com a gente pelo contato do item 1.

9. SEGURANÇA E VAZAMENTOS
Usamos senhas embaralhadas, conexão criptografada, verificação em duas etapas e controle de acesso. Nenhum sistema é 100% seguro. Se houver um incidente com risco relevante, avisamos a ANPD e as pessoas afetadas em até 3 dias úteis.

10. MUDANÇAS NESTA POLÍTICA
Mudanças importantes serão avisadas no site antes de valer.`;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function casca(titulo, corpo) {
  return `<!DOCTYPE html><html lang="pt-BR"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(titulo)} — NEXT GAME</title><link rel="icon" href="/assets/favicon.png"><link rel="stylesheet" href="/fonts/fonts.css"><link rel="stylesheet" href="/legal.css"></head><body class="legal-page"><header><a href="/"><img src="/assets/logo.png" alt="NEXT GAME, voltar para o início"></a><nav aria-label="Páginas legais"><a href="/termos">Termos de Uso</a><a href="/privacidade">Privacidade</a><a href="/">Voltar ao site</a></nav></header><main>${corpo}</main></body></html>`;
}

// Texto simples -> HTML: 1ª linha vira título, "1. ALGO" vira seção, "- " vira lista.
function pagina(texto) {
  const linhas = texto.split('\n');
  const titulo = linhas.shift();
  let html = `<h1>${esc(titulo)}</h1>`;
  let lista = false;
  for (const l of linhas) {
    const item = l.startsWith('- ');
    if (item && !lista) { html += '<ul>'; lista = true; }
    if (!item && lista) { html += '</ul>'; lista = false; }
    if (!l.trim()) continue;
    if (item) html += `<li>${esc(l.slice(2)).replace(/^([^:.]{2,90}):/, '<strong>$1:</strong>')}</li>`;
    else if (/^\d+\. [^a-z]+$/.test(l)) html += `<h2>${esc(l)}</h2>`;
    else html += `<p>${esc(l)}</p>`;
  }
  if (lista) html += '</ul>';
  return casca(titulo.split(' — ')[0], html);
}

module.exports = { CURRENT_TERMS_VERSION, termos, politica, pagina, casca, esc };
