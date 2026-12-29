# BreakDesk — Acesso remoto

Software de acesso remoto e suporte de TI com identidade própria: informe o ID de 9 dígitos de
outro computador e a senha exibida nele (ou aguarde o aceite de quem está na frente da tela) e
veja e controle a tela pela internet.
O tráfego é cifrado de ponta a ponta, com conexão direta (P2P) quando a rede permite e
relay TURN quando não permite.

![Tela inicial](docs/screenshots/home-dark.png)

## Funcionalidades

- **Conexão:** ID permanente por dispositivo (chave Ed25519) e **senha temporária** gerada a
  cada atendimento (CSPRNG, só em memória, renovável). Liberação por senha, por aceite na
  tela ou pelos dois; **senha permanente** opcional (hash Argon2id) para acesso sem ninguém na
  frente do computador; lista de IDs autorizados; permissões por sessão; reconexão automática
  (WebSocket e ICE restart); indicador de qualidade, latência e rota P2P/Relay.
- **Controle remoto:** vídeo H.264 em tempo real, mouse e teclado completos (mapeamento por
  tecla física), atalhos especiais (Ctrl+Alt+Del, Win, Alt+Tab, Ctrl+Shift+Esc, PrintScreen),
  colar texto, ajuste automático de resolução, tela cheia, vários monitores, qualidade e FPS.
  No Windows: bloqueio do mouse e do teclado físicos do computador remoto (quem está nele
  destrava com Ctrl+Alt+L) e controle do volume.
- **Monitoramento:** até quatro computadores ao vivo na mesma tela, em imagem leve e sem controle;
  um clique amplia e controla pela mesma conexão. Volta sozinho quando a ligação cai (com senha), nunca
  quando o outro lado encerra. Com a janela fechada, pausa e libera os computadores para se atualizarem.
- **Tempo de uso:** em cada computador, quanto tempo ficou em uso e parado, em quais programas, e quando
  ligou e desligou. Vem desligado; com ele ligado, quem usa o computador vê um aviso fixo. Os dados ficam
  no próprio computador (90 dias) e só aparecem para quem entra com a senha permanente. Não registra
  tela, teclas nem conversas.
- **Sites:** um registro à parte, também desligado de fábrica: tempo em cada site no Chrome, Edge e Firefox. Só
  o endereço principal (`youtube.com`), nunca a página, a pesquisa ou o que é digitado; janelas anônimas ficam
  de fora. Cada site é marcado como trabalho, neutro ou distração, no lugar da marcação do navegador.
- **Bloqueio de sites:** em cada computador ou em todos os conectados. Vale no Chrome, Edge e Firefox, também em
  janela anônima, com o BreakDesk fechado e depois de reiniciar. Não segura outros navegadores, aplicativos nem
  quem é administrador do Windows.
- **Produtividade:** cada programa é marcado como trabalho, neutro ou distração; com o valor da hora, sai a
  porcentagem produtiva e o prejuízo por computador, e a planilha de 7 dias, 30 dias ou do mês passado. As
  marcações e os valores ficam só no BreakDesk de quem acompanha. Sem o registro de sites, o
  navegador conta como um programa só.
- **Arquivos:** navegador do disco remoto, envio e recebimento de arquivos e **pastas**,
  barra de progresso, velocidade, tempo restante e cancelamento.
- **Comunicação:** chat durante a sessão e notificações de conexão e desconexão.
- **Histórico:** sessões com data, hora, duração, dispositivo e motivo de encerramento,
  além do registro de auditoria do servidor e do computador local.
- **Segurança:** TLS + DTLS-SRTP, SDP assinado com Ed25519 e *pinning* de chave, Argon2id,
  rate limits, bloqueio após senha errada, **janela indicadora sempre visível** com botão
  Encerrar no computador acessado. Detalhes em [docs/SECURITY.md](docs/SECURITY.md).
- **Configurações:** iniciar com o Windows, qualidade e FPS, permissões padrão, como aceitar
  conexões (senha, aceite ou ambos), tamanho e renovação da senha temporária, senha
  permanente, dispositivos autorizados, chaves confiáveis, conta, atualização automática,
  tema claro, escuro ou do sistema.

- **Servidor (base do painel):** papéis `admin` / `technician` / `auditor`, unidades,
  cadastro de técnicos pelo administrador, inventário de dispositivos (usuário do SO, último IP,
  unidade), sessões e auditoria de todo o servidor. Detalhes em [docs/PROTOCOL.md](docs/PROTOCOL.md).

## Estrutura

```
server/     Backend Node/TypeScript: identidade, autenticação, sinalização, sessões, TURN, histórico
infra/      Docker Compose: PostgreSQL + servidor + coturn + Caddy (TLS)
core/       Núcleo Rust: captura, H.264, WebRTC (host), entrada, arquivos + agente breakdesk-hostd
relay/      Relay TURN para o modo "PC como servidor" (breakdesk-relay, embutido no instalador)
desktop/    App Tauri 2: UI React/TS (src/) + shell nativo (src-tauri/)
e2e/        Teste ponta a ponta real (servidor + coturn + host real + UI no Chromium)
docs/       ARCHITECTURE · PROTOCOL · SECURITY · TESTING · screenshots
```

Arquitetura: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · Protocolo: [docs/PROTOCOL.md](docs/PROTOCOL.md)

## Começando (desenvolvimento)

Requisitos: Node 22, Rust estável, PostgreSQL 16 (ou Docker). No Windows, também o
Visual Studio Build Tools (C++) e o WebView2 (já incluso no Windows 11).

1. Servidor (sobe um Postgres local, aplica as migrações e inicia em `http://localhost:8080`):

   ```bash
   cd server && npm ci && scripts/dev.sh
   ```

   Ou com Docker: `cd infra && cp .env.example .env && docker compose up -d` (veja `infra/README.md`).

2. App desktop:

   ```bash
   cd desktop && npm ci && npx tauri dev
   ```

3. Instalador Windows (NSIS e MSI), apontando para o seu servidor:

   ```bash
   cd desktop && VITE_BREAKDESK_SERVER=https://seu-dominio npx tauri build
   ```

   O workflow `.github/workflows/desktop-build.yml` gera os instaladores automaticamente.

   **Instalador completo (gerado no Linux):** `installer/windows/build.sh` produz
   `release/BreakDesk-Setup-<versão>.exe`. O instalador:
   - instala o app;
   - opcionalmente instala o servidor da rede local (Node portátil e banco embutido, iniciando com o Windows);
   - cria as regras do Firewall do Windows, para que nenhum aviso apareça depois;
   - instala o WebView2 se faltar.

   Na rede local, os apps encontram o servidor sozinhos (descoberta UDP 41234).

   **Acesso pela internet sem VPS:** no PC servidor, abra "Configurar acesso pela internet" e
   encaminhe duas portas no roteador para ele: **TCP 443** (HTTPS) e **UDP 3478** (relay, para
   4G, CGNAT do lado do cliente e redes que bloqueiam conexão direta). Redes que bloqueiam todo
   o UDP precisam da VPS, que também oferece TURN sobre TCP/TLS.

4. Agente não supervisionado sem interface (servidores, máquinas sem monitor físico):

   ```bash
   cargo run -p breakdesk-core --features hostd --bin breakdesk-hostd -- --server https://seu-dominio --name Servidor01
   ```

   A senha vai na variável `BREAKDESK_PASSWORD`.

A URL do servidor também pode ser alterada em **Configurações → Geral**.

## Publicar uma versão

Os aplicativos procuram versões novas em GitHub Releases a cada 5 minutos, baixam em segundo plano e
instalam sozinhos quando ninguém está usando (nunca durante uma sessão; o PC do servidor espera as sessões dos
outros). Sem o serviço do Windows, oferecem "Atualizar agora". Para publicar: suba a versão em `desktop/package.json`,
`desktop/src-tauri/tauri.conf.json` e `Cargo.toml` e envie a tag `vX.Y.Z`; o workflow `release.yml` gera,
assina e publica. Precisa do segredo `TAURI_SIGNING_PRIVATE_KEY` no repositório (Settings → Secrets and
variables → Actions). Sem essa chave não há como atualizar os PCs já instalados: guarde uma cópia.

## Testes

```bash
cd server && npm test
```

```bash
cargo test -p breakdesk-core
```

```bash
e2e/run.sh
```

```bash
HOST_KIND=desktop e2e/run.sh
```

```bash
SERVER_KIND=pc e2e/run.sh
```

```bash
cargo test -p breakdesk-relay
```

Os testes ponta a ponta usam o host real e a interface real, por P2P e por relay TURN.
Veja [docs/TESTING.md](docs/TESTING.md), que também traz o roteiro de teste manual entre dois PCs Windows em redes diferentes.

## Limitações conhecidas / próximos passos

- Telas protegidas (UAC, bloqueio, login), reinício remoto e atualização sem administrador dependem do
  serviço do Windows, instalado junto (ver `docs/SERVICO.md`). No PC do servidor, o reinício remoto fica desligado.
- Ainda faltam: transmissão de áudio, sincronização de área de transferência, captura via
  DXGI/WGC e codificação por hardware.
- OpenH264 compilado do código-fonte não tem a cobertura de patentes da Cisco. Veja SECURITY.md
  antes de distribuir comercialmente.
- O servidor guarda presença e sessões em memória, então roda em uma instância só. Para
  escalar horizontalmente, é preciso Redis ou pub/sub.
