# Parte legal do NEXT GAME: o que depende de você

O site já faz a parte técnica. Isto aqui só você pode fazer. Não é consultoria jurídica: peça para um advogado revisar os Termos e a Política.

## 1. Preencher no Render (Environment)
| Variável | O que colocar |
|---|---|
| `LEGAL_CONTACT_EMAIL` | E-mail de contato público (crie um só para isso) |
| `LEGAL_DPO_NAME` | Nome de quem responde sobre dados pessoais |
| `LEGAL_OWNER_NAME` | Nome do responsável pelo site |
| `LEGAL_ADDRESS` | Endereço para contato |
| `SUPPORT_NOTIFY_EMAIL` | Seu e-mail, para receber os pedidos (não aparece no site) |

Só aparece no site o que for preenchido. O CNPJ ficou de fora, como você pediu. Atenção: para **vender** pela internet, o Decreto 7.962/2013 exige nome, CPF ou CNPJ e endereço em lugar visível. Veja isso com o advogado antes de divulgar o PLUS.

## 2. Quando alguém desistir em até 7 dias
Chega um ticket "REEMBOLSAR: arrependimento em 7 dias". A assinatura já foi cancelada. Você devolve o valor: PayPal > Atividade > abra o pagamento > Emitir reembolso.

## 3. Se vazar dado (prazo: 3 dias úteis)
1. Contenha: troque `SESSION_SECRET` e as chaves de Turso, R2, Resend, Groq e PayPal no Render.
2. Anote: quando começou, quando você soube, quais dados, quantas pessoas, o que já fez.
3. Há risco relevante (senha, conversa, dado de menor, muita gente)? Avise a ANPD em gov.br/anpd, "Comunicação de incidente de segurança", em até **3 dias úteis** depois de saber (Resolução CD/ANPD 15/2024). Faltou informação? Envie o que tem e complete em até 20 dias úteis.
4. No mesmo prazo, avise cada pessoa afetada:

> Oi, [nome]. Em [data] descobrimos um acesso indevido a dados do NEXT GAME. Dados seus envolvidos: [quais]. Riscos: [quais]. O que fizemos: [medidas]. O que você deve fazer: troque sua senha e desconfie de mensagens pedindo dados. Dúvidas: [contato].

5. Guarde o registro do incidente por 5 anos, mesmo se não precisar avisar.

## 4. Contrato com quem processa dados (DPA)
Procure "Data Processing Addendum" no site de cada um, aceite e guarde uma cópia em PDF: Render, Turso, Cloudflare, Resend, Groq, Metered e PayPal. Com o BLUEX, se for de outra pessoa ou empresa, faça um contrato simples.

## 5. Licenças
| Item | Situação |
|---|---|
| Fontes (`public/fonts`) | Livres, SIL OFL. Licenças na pasta |
| Ícones Lucide | Livres, ISC |
| tsParticles e Chart.js (`public/vendor`) | Livres, MIT. Licenças na pasta |
| Ícones e sons Kenney | Livres, CC0 |
| `assets/auth-hero.png` (fundo da entrada) | **Confirmar de onde veio** |
| `assets/music/` (música da entrada, se tiver) | **Confirmar que você tem licença** |
| Logo do Magic Tank e "Parceria oficial" | **Guardar autorização por escrito** (e-mail serve) |

## 6. Crianças e adolescentes
O cadastro bloqueia menores de 13. Contas antigas de menores de 13 não foram apagadas. O ECA Digital (Lei 15.211/2025) também pede, para menores de 16, conta vinculada à de um responsável e verificação de idade além da autodeclaração. Isso ainda **não** existe no site.

## Prazos de guarda
Ficam em `legal/privacidade.js` (limpeza diária) e na Política, item 5. Mudou um, mude o outro.
