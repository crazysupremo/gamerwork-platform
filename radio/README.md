# NEXT RADIO

Voz estilo TeamSpeak com **rádio por frequência** e **voz por proximidade**, ligada ao Arma 3.
Sem plugin de TeamSpeak: a integração com o jogo já vem embutida e liga sozinha.

## Como funciona

```
Arma 3 ──(mod @NextRadio escreve a posição no log .rpt)──► App desktop lê o log
                                                              │
                                              socket.io       ▼
Outros jogadores ◄── áudio WebRTC ◄── Servidor decide quem ouve quem
```

- **Canais** (árvore: Lobby, Arma 3 > Alpha/Bravo/Comando, DDTank > Equipe 1 a 3, Outros jogos > Sala 1 a 3, Descanso): todos no canal se ouvem.
- **Rádio, como no TFAR**: 2 rádios por pessoa. Mesma **frequência** + mesma **chave** = se ouvem. O alcance é do rádio de **quem fala**:
  curto 2 km · médio 8 km · longo 30 km. Perto basta curto ou médio; **longe só o longo alcança**. Com chiado crescendo com a distância, efeito de rádio e "clique".
- **Só usa o rádio que TEM**: no jogo, o mod informa quais rádios o personagem tem (curto = item de rádio; médio e longo = mochila de rádio ou dentro de qualquer veículo; a missão pode mudar com `player setVariable ["NXR_radios",[curto,medio,longo]]`). Sem o rádio, a pessoa **só ouve quem está do lado** (voz normal) e não escuta nada de longe.
- **Do lado ouve normal**: quem está perto ouve sua voz direta (sem efeito) mesmo enquanto você fala no rádio. Quem está longe e tem rádio ouve só pelo rádio.
- **Proximidade**: no jogo, sua voz vai para quem está perto (sussurro 5 m, normal 25 m, grito 60 m).
- **Ouvinte (login fácil)**: código `OUVIR` entra só com o nome, sem conta e sem microfone, e escuta o rádio. Código `FALAR` entra com microfone.
- **Igual ao "modo sério" do Task Force Radio**: ao entrar na missão a pessoa vai sozinha para o canal **Em jogo** e só ouve quem está na **mesma partida** (mesmo servidor do Arma) com o NEXT RADIO. Ao sair, volta para o canal de antes. Quem está fora do jogo, inclusive ouvinte, não escuta a partida.
- No Editor/um jogador a pessoa fica sozinha.
- Mortos só falam entre si até renascer, e não usam rádio.

**Falar:** a voz abre sozinha quando a pessoa fala (ou tecla V, ou desligada: "Minha voz"). **Caps Lock** rádio 1 · **Ctrl+Caps Lock** rádio 2 · **Ctrl+P** abre os controles na partida · **Ctrl+Tab** troca sussurro/normal/grito. No app desktop as teclas são globais.

**Símbolo por cima do jogo** (`electron/overlay.html`): aparece quando outra janela está na frente. Não aparece sobre tela cheia exclusiva: no Arma 3 use "Janela em tela cheia".

**Frequência automática** (padrão): na partida, rádio 1 = esquadrão e rádio 2 = lado, calculados do que o mod informa (`sd`, `g`). Desliga em Ajustes.

**Atualização automática:** a tela recarrega sozinha quando o site muda (`build` em `/config`). O programa (Windows e AppImage) confere a release `radio-latest` a cada 10 minutos e reinicia sozinho; o número final da versão é posto pelo GitHub. O mod vem dentro do programa e é copiado para a pasta do Arma 3 depois da primeira instalação pelo botão. Nada disso acontece durante a partida. O `.deb` não se atualiza sozinho.

## Rodar o servidor

```bash
npm install
INVITE_TALK=MEUCODIGO INVITE_LISTEN=OUVIR npm start     # http://localhost:3100
```

Abra em dois navegadores com `?name=Alpha&code=FALAR` e `?name=Ouvinte&code=OUVIR`.
Sem o Arma, use o painel **Simulador** (posição X/Y) para testar proximidade e alcance do rádio.

Para jogadores atrás de NAT difícil, configure um TURN: `TURN_URL`, `TURN_USER`, `TURN_PASS` (ex.: coturn).

**Microfone exige HTTPS no navegador.** Em `http://IP:3100` o navegador só deixa ouvir (exceção: `localhost`).
Para os outros jogadores, publique o servidor com HTTPS (ex.: Caddy, nginx ou Cloudflare Tunnel). O app instalado fala mesmo sem HTTPS, mas o tráfego com o servidor vai sem criptografia.

## Programa instalado

- Abre o servidor de `electron/config.json` (hoje `https://nextgameblue.stream/radio/`). Para testar com outro: variável `NEXTRADIO_URL`.
- Se o servidor não responde, mostra uma tela para tentar de novo ou **trocar o endereço** (também em "Trocar servidor", na tela de entrar).
- Se o endereço é `localhost` e não há servidor no ar, o app liga um **servidor embutido**, visível só neste computador: serve para testar. Para falar com outras pessoas, todos precisam do mesmo servidor na rede ou na internet.
- Gerar no seu computador: `npm install` e depois `npm run dist:win` (Windows) ou `npm run dist:linux` (Linux). Sai em `dist/`.
- **Mac fica separado e fora do lançamento** (pasta `mac/`, o GitHub não gera). Para gerar num Mac: `npm run dist:mac`, sai em `dist/mac/`. Não é assinado pela Apple, então o macOS bloqueia a primeira abertura; e as teclas globais pedem a permissão de Acessibilidade.

## Ligar com o Arma 3

1. `npm run build:mod` gera `arma/@NextRadio/addons/nextradio.pbo`.
2. Copie a pasta `@NextRadio` para a pasta do Arma 3 e inicie o jogo com `-mod=@NextRadio`.
   **Não use `-noLogs`** (o app lê o log do jogo).
3. Abra o app desktop: `npm run desktop` (aponte o servidor em `electron/config.json` ou `NEXTRADIO_URL`).
   O painel "Jogo" mostra **Arma 3 conectado · plugin ativo** quando tudo está certo.

**Servidor com `verifySignatures` ligado** expulsa mod sem assinatura. Duas saídas: assinar o PBO
com as ferramentas do Arma 3 (DSSignFile) e o admin instalar a chave, ou usar
`arma/mission_snippet.sqf` dentro da missão (faz a mesma coisa, sem mod).

## Montanha, veículo e a configuração do rádio do jogo

- **Relevo real**: o servidor usa a altura do terreno do próprio Arma 3. Montanha entre quem fala e quem ouve "alonga" o sinal
  (a cada 40 m de serra acima da linha de visada, +100% de distância; rádio curto sofre mais, o longo menos). Aeronave no alto passa por cima.
  Para ligar isso em um mapa, **uma vez por mapa**: no Arma, no Console de Debug, rode `[100] spawn NXR_fnc_dumpTerrain;`
  e depois `node tools/rpt-to-terrain.js "<caminho do arma3_....rpt>"`. Isso cria `data/terrain/<mapa>.json`; **reinicie o servidor** para ele usar. Sem esse arquivo, montanha não bloqueia (o app avisa "sem relevo").
- **Rádio longo em veículo**: qualquer veículo (carro, blindado, barco, aeronave) tem rádio médio e longo, com a antena do veículo alcançando mais (35 km) que a mochila (20 km).
- **Alcance vem do jogo**: o mod informa o alcance real de cada rádio (`missionNamespace setVariable ["NXR_ranges",[curto,medio,longoMochila,longoVeiculo]]`).
  O servidor limita (curto 3 km, médio 12 km, longo 50 km) para ninguém inflar o alcance.

## Instalador (Windows e Linux) e download no site

- **Windows**: `NEXT-RADIO-Setup.exe` (instala com um clique). **Linux**: `NEXT-RADIO.AppImage` e `NEXT-RADIO.deb`.
- O rádio roda **dentro do site NEXT GAME**, em `/radio/` (o `server.js` do site chama `radio/server/radio.js`). `NEXT_RADIO=off` no Render desliga.
- Códigos: variáveis `INVITE_TALK` e `INVITE_LISTEN` no Render (padrão `FALAR` e `OUVIR`). `INVITE_TALK` aceita vários, separados por vírgula: `CODIGO1,CODIGO2`.
- Quem gera os instaladores: o GitHub Actions (`.github/workflows/radio-apps.yml`), sozinho, quando algo em `radio/` muda na `main`. Saem na release `radio-latest`.
- **Download público, sem login**: `public/baixar-radio.html`. O mod fica em `public/downloads/NextRadio-mod.zip`; se mudar o mod, rode `npm run build:mod` e `npm run sign:mod` e refaça esse zip.
- **Assinatura do mod**: a chave privada fica fora do projeto, em `~/Documents/NextRadio-chave-privada` (faça uma cópia e não compartilhe). Servidores com `verifySignatures` precisam da `@NextRadio/keys/nextradio.bikey` na pasta `keys` deles.
- O usuário troca de servidor pela própria tela do app.

## Testes

`npm test` roda 6 conjuntos: regras de áudio (perto/longe, curto/médio/longo, sem rádio só ouve do lado), eventos do servidor, leitor do log, estrutura do PBO, relevo/montanha e consistência do instalador com a página de download.

## O que NÃO foi testado (precisa de você)

- **Voz com microfone de verdade e entre redes diferentes**: o áudio WebRTC foi testado entre 3 navegadores no mesmo computador, com microfone simulado.
- **Arma 3 real**: o mod e o PBO foram escritos e conferidos por estrutura, mas não carregados no jogo.
  Se o Arma recusar o `.pbo`, empacote `arma/nextradio` com o *Addon Builder* usando o prefixo `nextradio`.
- **Instaladores de Windows e Linux**: são gerados sem erro, mas ainda não foram instalados nem abertos nesses sistemas. O mesmo programa foi aberto e testado empacotado num Mac. **Teclas globais** com o jogo na frente não foram testadas.
- O `.deb` só sai certo quando gerado em Linux (o GitHub Actions faz isso); gerado no Mac, o arquivo vem inválido.
- **Relevo**: a lógica foi testada com um mapa sintético. Nunca rodei o copiador `NXR_fnc_dumpTerrain` num mapa real do Arma 3. Se um mapa grande for lento, use célula maior (ex.: `[200] spawn NXR_fnc_dumpTerrain`).
- Instalador do Windows sem assinatura digital: o SmartScreen avisa na primeira vez.
- `npm test` usa `express`/`socket.io` simulados; o servidor real foi exercitado à parte, com navegadores.

## Limites atuais (versão 0.1)

- Áudio em malha (cada um liga para cada um): bom até ~15–20 pessoas por servidor. Para operações maiores, trocar por um SFU (mediasoup/LiveKit).
- A posição vem do computador do jogador, então dá para forjar. Para competição séria, o servidor do Arma deve informar as posições (extensão no servidor).
- O servidor ainda faz o corte de quem ouve; o áudio só é enviado a quem pode ouvir, mas não é criptografado além do padrão do WebRTC.
- Estado em memória: ao reiniciar, todos reentram. Sem contas fixas ainda (próxima etapa: ligar ao login do NEXT GAME).
