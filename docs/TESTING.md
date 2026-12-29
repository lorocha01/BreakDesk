# BreakDesk — Testes

## Resumo do que é testado automaticamente

| Suíte | Comando | O que cobre |
|---|---|---|
| Servidor (45 testes, PostgreSQL real) | `cd server && npm test` | Registro idempotente, 1ª conta admin e cadastro fechado, papéis admin/técnico/auditor, unidades, desativação imediata de conta, proteção do último admin, modo decidido pelo host no aceite, desafio/assinatura Ed25519, tokens, contas e bloqueio de login, credenciais TURN (HMAC conferido), fluxo completo de sinalização com dois WebSockets (connect → incoming → accept → relay → end), recusa, cancelamento, timeout, alvo offline, rate limits, substituição de socket, retomada e `peer_lost`, histórico com duração e auditoria, abertura de portas por UPnP e aviso de CGNAT (roteador simulado), métricas de qualidade (só o viewer, só sessão ativa, validação, descarte de rajadas, médias e máximos) |
| Núcleo Rust (31 testes no Linux) | `cargo test -p breakdesk-core` | Senha temporária (alfabeto, tamanho, renovação), senha permanente, vetor RFC 8032, fingerprint, conversão BT.601/escala, IDR H.264 (SPS/PPS/IDR), leitura de tipos NAL, mapa de teclas, sanitização de caminhos, cabeçalho de quadros, bloqueio de senha, formato das configurações. No Windows, mais 2: conversão AVCC→Annex-B e codificação real pelo Media Foundation (pulado se a máquina não tiver MFT H.264) |
| Relay (10 testes) | `cargo test -p breakdesk-relay` | Credenciais, tráfego entre duas alocações sem hairpin NAT, bloqueio da rede interna, pacotes inválidos e gigantes, limites |
| Autoteste do pipeline de vídeo | `breakdesk-hostd --selftest [quadros]` | Captura e codifica a tela real com os backends escolhidos (imprime quais), confere Annex-B, IDR inicial com SPS/PPS e que um pedido de keyframe é atendido. Em Linux/Xvfb: `X11` + `OpenH264` |
| Sessão de host em processo | `DISPLAY=:99 cargo test -p breakdesk-core --test host_session` | Motor de host contra um viewer webrtc-rs: senha permanente errada/certa, senha temporária, aceite na tela e recusa do aceite quando não permitido, ping, chat, listagem, upload, upload malicioso `../` bloqueado, download recursivo, RTP H.264 real; bloqueio de mouse/teclado (permissão, atalho local, queda e fim da sessão) e volume, com controles simulados |
| UI (viewer web) contra host simulado | `node desktop/tests/e2e-viewer-fakehost.cjs` | Toda a UI do viewer, incluindo protocolo de arquivos e chat |
| Adaptador TURN/TCP/TLS (patch do webrtc-ice) | `cd third_party/webrtc-ice && cargo test --lib turn_stream` | Enquadramento STUN/ChannelData, quadros concatenados e divididos |
| **E2E real** | `e2e/run.sh` e `HOST_KIND=desktop e2e/run.sh` | Ver abaixo |
| **E2E rede restrita** | `sudo CADDY_BIN=… e2e/run-restricted.sh` | Ver abaixo |

## E2E real (`e2e/run.sh`)

Sobe PostgreSQL, o servidor, um **coturn** real, uma tela virtual (Xvfb) com um terminal, e um host
real: o agente `breakdesk-hostd` (padrão) ou o **app desktop Tauri** completo (`HOST_KIND=desktop`).
Depois a interface web real é aberta no Chromium (Playwright) e roda dois cenários:

- **p2p**: conexão direta.
- **relay**: o viewer só pode usar candidatos TURN (`iceTransportPolicy: 'relay'`), simulando
  redes que não permitem conexão direta. O tráfego passa pelo coturn.

Com `SERVER_KIND=pc e2e/run.sh`, o servidor é o do PC Windows (`iniciar.mjs`, banco embutido e
`breakdesk-relay` no lugar do coturn), com um IP público que não responde: o cenário relay só passa se
o relay ligar as duas pontas internamente.

Em cada cenário (15 verificações, 30 no total):
1. Viewer registra e fica online.
2. Host pede a senha pelo canal cifrado; senha errada → recusada, o pedido continua aberto.
3. Senha correta → sessão transmitindo; vídeo H.264 decodificado (≈1438×808).
4. Rota detectada corretamente (`p2p` / `relay`), backends do host no painel de estatísticas
   (`X11` / `OpenH264`; `EXPECT_CAPTURE`/`EXPECT_ENCODER` mudam o esperado) e frames contínuos.
5. Mouse: o cursor **real** do host (lido com `xdotool`) vai para o ponto clicado.
6. Teclado: digita `echo … > arquivo` no terminal do host e o arquivo aparece no disco.
7. Upload de 700 KB e download de 250 KB com conteúdo idêntico byte a byte.
8. Encerramento e registro no histórico, com a conexão medida (ex.: `P2P · 1 ms`, `Relay UDP · 1 ms`)
   — métricas enviadas pelo viewer e agregadas no servidor.

Resultado na última execução: **30/30 com `breakdesk-hostd` e 30/30 com o app desktop Tauri como host**.

## E2E rede restrita (`e2e/run-restricted.sh`)

Simula uma rede corporativa que só libera **TCP 443 com TLS**, com a mesma topologia da produção
(`infra/`): HAProxy na 443 com o `haproxy.cfg` real, Caddy com o `Caddyfile` real (CA local em vez do
Let's Encrypt), coturn **só com TLS** usando o certificado emitido pelo Caddy, e o servidor oferecendo
um único servidor ICE: `turns:turn.bd.test:443?transport=tcp` (`STUN_URLS=none`).

- O viewer (Chromium) acessa o servidor por `https://bd.test` (HAProxy → Caddy → servidor) e só
  usa candidatos relay; o host `breakdesk-hostd` roda com `--force-relay`.
- Todas as 15 verificações do cenário relay, mais: o transporte até o relay é `tls`
  (`RTCIceCandidateStats.relayProtocol`) e o histórico mostra `Relay TLS · N ms`.
- Infraestrutura: o coturn registra alocações TURN **por TLS** do host e do viewer (o usuário TURN
  contém o ID do dispositivo), e o IP do viewer gravado pelo servidor é o IP de rede da máquina —
  sem o cabeçalho PROXY v2 seria `127.0.0.1`.

Requer root (porta 443 e entradas temporárias no `/etc/hosts`, removidas ao final), `haproxy`,
`certutil` (libnss3-tools) e o binário do Caddy (`CADDY_BIN`). O Chromium roda sem as variáveis de
proxy HTTP do ambiente (ele levaria o TURN pelo proxy) e com um mapa de DNS explícito.

Resultado na última execução: **16/16 verificações de sessão + 3/3 de infraestrutura**.

## Verificação no app desktop real (Fase 1)

Feita com o app Tauri rodando em Xvfb, conectado a um servidor local, e o viewer web no Chromium:
- a senha temporária exibida na tela inicial (copiada pelo botão "Copiar senha") libera a sessão; ao
  encerrar, o app gera outra senha;
- sem senha, o pedido aparece na tela no modo "senha ou aceite"; clicar em **Aceitar** libera a sessão
  (e a senha temporária **não** muda, porque não foi usada);
- a senha permanente definida em Configurações → Segurança libera a sessão (auditoria `auth_ok`,
  `method: permanent`); no disco fica só o hash Argon2id (`secrets.json`), e a senha não aparece em
  nenhum arquivo da pasta de configuração.

## Teste manual entre dois computadores reais (Windows)

1. Suba a infraestrutura em uma VPS (`infra/README.md`) com domínio e as portas abertas.
2. Gere o instalador pelo GitHub Actions (`desktop-build.yml`) ou localmente no Windows:
   `cd desktop && npm ci && npx tauri build` (defina `VITE_BREAKDESK_SERVER=https://seu-dominio`).
3. Instale em dois PCs **em redes diferentes** (ex.: um no Wi-Fi do escritório, outro no 4G
   roteado do celular).
4. No PC A, digite o ID do PC B → Conectar. No PC B, aceite o pedido.
5. Verifique: imagem, mouse/teclado, atalhos (menu de teclas especiais), troca de monitor,
   tela cheia, chat, envio e recebimento de arquivos/pastas, indicador de qualidade
   (badge P2P/Relay), janela indicadora no PC B e o botão Encerrar dos dois lados.
6. Para forçar o relay: ative **Configurações → Geral → Sempre usar relay (TURN)** num dos lados
   (o painel de estatísticas mostra `Via relay (TURN/UDP|TCP|TLS)`). Para testar a 443: numa rede
   que bloqueie tudo exceto TCP 443, a sessão deve conectar com `TURN/TLS`.
7. Instabilidade: desligue o Wi-Fi por ~5 s e religue; a sessão deve se recuperar (ICE restart).

## Validação no Windows (captura DXGI e Media Foundation)

Num PC Windows com sessão gráfica (não funciona como serviço nem por SSH sem desktop):

```
breakdesk-hostd --selftest 120
cargo test -p breakdesk-core --lib win::
```

O autoteste imprime `capture backend: DXGI` e `encoder backend: <nome do MFT>` (ex.:
`Intel® Quick Sync Video H.264 Encoder MFT`) e termina com `SELFTEST OK`. Para comparar com os
caminhos alternativos: `BREAKDESK_CAPTURE=gdi` e `BREAKDESK_ENCODER=openh264`. Numa sessão real,
o painel de estatísticas do viewer mostra os mesmos backends.

## Prova do serviço num Windows de verdade

Mudanças em `service/` ou `installer/` rodam `installer/windows/prova.ps1` no GitHub Actions (job
`prova` do workflow `release`): instala, captura e digita na tela protegida, bloqueia o computador,
pede e cancela um reinício, atualiza como SYSTEM e desinstala. As imagens capturadas e o log ficam no
artefato `provas`. O que a máquina do GitHub não permite provar: reiniciar de verdade, a tela de
login sem ninguém logado e o aviso do UAC.

## Limitações do ambiente de teste

Os testes automáticos rodam em Linux (Xvfb). O código específico do Windows (SendInput,
listagem de unidades, captura DXGI/GDI, Media Foundation) compila e passa no clippy para
`x86_64-pc-windows-gnu`, mas **ainda não foi executado num Windows real**: isso acontece no CI
(`desktop-build.yml`, hoje desativado), na validação acima e no teste manual entre dois PCs.
