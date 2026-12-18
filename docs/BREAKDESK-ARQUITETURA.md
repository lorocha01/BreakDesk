# BreakDesk: proposta de arquitetura técnica

> Status: **proposta para aprovação**. Nenhum código foi alterado para produzi-la.
> Data: 17/12/2026.

## 1. Ponto de partida

O repositório já contém um software de acesso remoto funcional com o nome provisório
**Nexo** (cerca de 20 mil linhas). Ele já tem conexão real entre computadores, e não
uma maquete. A proposta é **evoluir essa base para o BreakDesk** em vez de reescrever do zero.

| Requisito do BreakDesk | Situação na base atual | O que falta |
|---|---|---|
| ID exclusivo por computador | ✅ ID de 9 dígitos ligado a uma chave Ed25519 | — |
| Senha temporária na tela inicial | ⚠️ Existe senha de acesso não supervisionado, mas não a senha temporária que se renova | Senha temporária (gerar, copiar, renovar), senha permanente opcional |
| Ver a tela em tempo real | ✅ H.264 por WebRTC (OpenH264; no Windows, DXGI + Media Foundation desde a Fase 2) | Validar DXGI/MF em Windows real (CI ou teste manual) |
| Mouse e teclado | ✅ completos, com atalhos especiais | — |
| Áudio | ❌ | WASAPI loopback + Opus |
| Qualidade, resolução, multi-monitor, tela cheia | ✅ | — |
| Reiniciar o computador remoto | ❌ | Comando de reinício + reconexão automática após o boot (exige o serviço) |
| Reconexão automática, latência, P2P/relay | ✅ ICE restart, carência de 45 s, indicador | — |
| Internet sem abrir portas | ✅ STUN + TURN (coturn) | TURN sobre TLS na porta 443 para redes corporativas restritivas |
| Transferência de arquivos e pastas | ✅ progresso, velocidade, cancelamento | — |
| Chat | ✅ mensagens | Envio de arquivos pelo chat, identificação do técnico, duração visível |
| Acesso não assistido | ⚠️ local (senha + lista de IDs no próprio PC) | Cadastro central, permissões por técnico, revogação pelo painel |
| Painel web administrativo | ❌ | Painel completo (dashboard, dispositivos, técnicos, sessões) |
| Técnicos com login e permissões | ⚠️ contas simples, sem papéis | Papéis, permissões, unidades, histórico por técnico |
| Servidor ID + Relay próprios | ✅ servidor Node + coturn + Caddy (TLS) | Métricas e monitoramento, escala horizontal (Redis) |
| Instalador Windows | ✅ NSIS + MSI, firewall, WebView2 | Instalação do serviço Windows, desinstalação completa do serviço |
| Atualização automática | ⚠️ plugin configurado, sem servidor de versões | Endpoint de versões no servidor próprio + assinatura |
| Telas seguras (UAC, bloqueio, Ctrl+Alt+Del) | ❌ | Serviço Windows rodando como SYSTEM |
| Identidade visual BreakDesk | ❌ (marca Nexo, roxo/verde-água) | Nome, ícone, paleta azul-escuro/preto/branco/azul vibrante |

Também existe um módulo `desktop/src/demo.ts` (apenas em desenvolvimento, excluído do build
de produção) que gera telas com dados fictícios para capturas de tela. Como você pediu que não
houvesse nada fictício, a proposta é **removê-lo**.

## 2. Decisão sobre o RustDesk

**Recomendação: não reaproveitar código do RustDesk.**

- O cliente RustDesk e o `rustdesk-server` são licenciados sob **AGPL-3.0**. Distribuir uma
  versão modificada (inclusive com outro nome) obriga a entregar o código-fonte completo,
  também sob AGPL, a todos que recebem o programa, e no caso de servidores a quem os usa pela rede.
  Isso é incompatível com um produto proprietário de código fechado.
- A base atual não contém código do RustDesk. Ela usa apenas bibliotecas com licenças
  permissivas (MIT, Apache-2.0, BSD), que permitem produto fechado (tabela na seção 7).
- O RustDesk serve como **referência de comportamento** (fluxo ID + senha, modos de aprovação,
  relay), não como fonte de código.

Se preferir um fork do RustDesk (mais rápido para algumas funções, mas com o BreakDesk
obrigatoriamente open source sob AGPL), a arquitetura muda bastante. Isso precisa ser
decidido antes da Fase 1.

## 3. Visão geral

```
 ┌──────────── Computador do técnico ────────────┐        ┌──────────── Computador atendido ─────────────┐
 │ BreakDesk Desktop (Tauri 2)                   │        │ BreakDesk Desktop (Tauri 2) — UI do usuário    │
 │  UI React/TS · viewer WebRTC (WebView2,       │        │   ID, senha, aceite, indicador de sessão, chat │
 │  decodificação H.264 por hardware)            │        │        ▲ IPC (named pipe, ACL)                 │
 └───────────────┬───────────────────────────────┘        │ BreakDesk Service (Rust, serviço Windows,      │
                 │                                        │   SYSTEM) — host: captura, codificação, áudio, │
                 │                                        │   entrada, arquivos, reinício, telas seguras   │
                 │                                        └───────────────┬───────────────────────────────┘
                 │ ① HTTPS/WSS (TLS 1.3)                                  │ ① HTTPS/WSS (TLS 1.3)
                 ▼                                                         ▼
 ┌──────────────────────────── Infraestrutura BreakDesk (sua) ──────────────────────────────────────────┐
 │ Caddy (TLS automático, Let's Encrypt)                                                                 │
 │   ├─ BreakDesk Server (ID Server + sinalização + API)  ── PostgreSQL 16                               │
 │   │     ├─ /api/*   dispositivos, autenticação, sessões, políticas, atualizações                       │
 │   │     ├─ /ws      sinalização (presença, pedidos, SDP/ICE assinados)                                 │
 │   │     ├─ /admin/* API do painel                       ── Redis (opcional: várias instâncias)          │
 │   │     └─ /metrics Prometheus                                                                         │
 │   ├─ BreakDesk Admin (painel web React/TS, arquivos estáticos)                                         │
 │   └─ Updates (manifesto de versões + instaladores assinados)                                           │
 │ coturn = Relay Server (STUN/TURN: UDP 3478, TCP 3478, TLS 443) · credenciais efêmeras HMAC            │
 │ Prometheus + Grafana (opcional) · monitoramento do servidor, coturn e PostgreSQL                       │
 └───────────────────────────────────────────────────────────────────────────────────────────────────────┘
                 ▲                                                         ▲
                 └──────── ② WebRTC: DTLS-SRTP (vídeo/áudio) + SCTP/DTLS (controle, arquivos, chat) ─┘
                          P2P direto quando o NAT permite; relay TURN automático quando não permite
```

## 4. Módulos

```
breakdesk/
├── core/        breakdesk-core (Rust, biblioteca)
│                identidade Ed25519, captura (xcap → DXGI/WGC), conversão de cor,
│                H.264 (OpenH264 → Media Foundation/hardware), áudio (WASAPI + Opus),
│                WebRTC host (webrtc-rs), entrada (SendInput), arquivos, auditoria local
├── service/     breakdesk-service (Rust)                                   [NOVO]
│                serviço Windows (SYSTEM); hospeda o core; troca de desktop para UAC e
│                tela de bloqueio; reinício remoto; acesso não assistido; IPC com a UI
├── desktop/     app Tauri 2: src-tauri (Rust) + src (React/TS)
│                tela inicial, sessão remota, arquivos, chat, histórico, configurações
├── admin/       breakdesk-admin (React + TypeScript + Vite)                [NOVO]
│                dashboard, dispositivos, técnicos, sessões, auditoria, atualizações
├── server/      breakdesk-server (Node 22 + TypeScript, Fastify, ws, PostgreSQL)
│                ID Server, sinalização, autenticação, políticas, API admin, updates, métricas
├── packages/
│   └── protocol/  tipos e esquemas zod compartilhados (server, desktop, admin) [NOVO]
├── infra/       Docker Compose: PostgreSQL, Redis, server, coturn, Caddy, Prometheus, Grafana
├── installer/   NSIS (app + serviço + firewall + WebView2), assinatura de código
├── e2e/         testes ponta a ponta com host real, servidor real e TURN real
└── docs/
```

**Por que o servidor continua em Node/TypeScript e não em Rust?** Ele já está escrito e
testado. O trabalho pesado (vídeo, áudio, arquivos) nunca passa por ele: vai P2P ou pelo
coturn (escrito em C). A sinalização é leve e o TypeScript permite compartilhar os esquemas
do protocolo com o app e o painel. Rust fica onde o desempenho e o acesso nativo importam:
núcleo, serviço Windows e shell do app.

**Por que WebRTC e não um protocolo próprio sobre TCP/UDP?** O WebRTC já resolve travessia de
NAT (ICE/STUN/TURN), cifra ponta a ponta (DTLS-SRTP), controle de congestionamento e jitter
buffer. O viewer usa o WebView2 (Chromium), que decodifica H.264 por hardware de graça.
Um protocolo próprio exigiria reimplementar tudo isso.

## 5. Estratégia de comunicação entre computadores

### 5.1 Três planos

1. **Controle** (app ↔ servidor): HTTPS e WebSocket sobre TLS 1.3. O app se autentica por
   desafio Ed25519 (prova que tem a chave privada do ID) e recebe um token de curta duração.
   A conexão é sempre **de saída**, então funciona atrás de NAT e firewall, sem abrir portas.
2. **Sinalização** (pelo servidor): pedido de conexão → aprovação → troca de SDP e candidatos
   ICE. O SDP, que contém a impressão digital DTLS, é **assinado com a chave Ed25519** do
   dispositivo. O outro lado verifica e fixa a chave (*pinning*), então nem um servidor
   comprometido consegue se colocar no meio.
3. **Mídia e dados** (entre os computadores): WebRTC.
   - Trilha de vídeo H.264 e trilha de áudio Opus (DTLS-SRTP).
   - Canais de dados: `control` (mouse, teclado, comandos), `files` (arquivos), `chat`.

### 5.2 Ordem de tentativa de rota (ICE)

1. **Direta na rede local** (candidato *host*).
2. **P2P pela internet** com *hole punching* via STUN (candidato *srflx*): funciona na maioria
   das redes domésticas e de pequenas empresas.
3. **Relay TURN/UDP** pelo coturn.
4. **Relay TURN/TCP** e **TURN/TLS na porta 443**: atravessa firewalls corporativos que só
   liberam HTTPS.

O relay só retransmite pacotes **já cifrados**: o servidor não consegue ver tela, teclado ou
arquivos. A rota em uso (P2P ou Relay), a latência e a perda de pacotes aparecem na sessão.

### 5.3 Reconexão

- WebSocket: backoff exponencial de 1 a 15 s; o servidor mantém a sessão por 45 s.
- ICE: ao perder a rota, o host faz *ICE restart* com nova oferta assinada.
- **Reinício remoto (novo):** o técnico pede o reinício; o serviço registra a sessão como
  "aguardando retorno" e, ao subir o Windows, o serviço (que inicia antes do login) reconecta
  e o técnico volta automaticamente, se a política do dispositivo permitir.

## 6. Autenticação, aprovação e acesso não assistido

### 6.1 Senha temporária (usuário comum)

- Gerada no computador atendido com gerador criptográfico (CSPRNG): 8 caracteres de um
  alfabeto sem ambiguidades (sem 0/O, 1/l), cerca de 40 bits.
- Mostrada na tela inicial com botões **Copiar** e **Renovar**. Renova automaticamente ao
  fim de cada sessão (configurável).
- Guardada **somente em memória**, como hash. Nunca vai ao servidor nem ao disco.
- A senha é verificada **dentro do canal WebRTC cifrado**, antes de qualquer quadro de vídeo ou
  entrada. Erros repetidos bloqueiam a origem (5 tentativas → 15 min) e geram registro.

### 6.2 Modos de aprovação (escolhidos em Configurações, como no RustDesk)

- **Somente aceitar por clique:** o usuário precisa clicar em Aceitar.
- **Somente senha:** a senha temporária ou permanente basta.
- **Senha ou clique** (padrão proposto): com senha correta conecta direto; sem senha, aparece
  o pedido de aceite.

### 6.3 Senha permanente

- Opcional; só pode ser definida por quem tem acesso local ao computador.
- Guardada como hash **Argon2id** no arquivo de configuração protegido por **DPAPI** (Windows),
  com permissão de leitura apenas para SYSTEM e administradores.

### 6.4 Técnicos

- Contas no servidor com papéis: **Administrador**, **Técnico** e **Auditor** (somente leitura).
- O técnico faz login no app desktop. O pedido de conexão leva a identidade verificada pelo
  servidor, e o computador atendido mostra "Técnico: nome, empresa" no aceite, no chat e na
  janela indicadora.
- Login com Argon2id, bloqueio por tentativas, sessão com token de curta duração. Autenticação em
  dois fatores (TOTP) opcional para administradores.

### 6.5 Acesso não assistido (cadastro central)

1. **Autorização local explícita:** no computador, alguém com direito de administrador do Windows
   abre Configurações → Acesso não assistido → **Vincular à empresa** e informa um código de
   cadastro gerado no painel (uso único, validade de 24 h).
2. O dispositivo passa a ser **gerenciado**: o servidor guarda nome personalizado, unidade e
   técnico responsável. O dispositivo grava a **chave pública da organização** (pinning).
3. O administrador define no painel **quem** pode acessar (técnicos ou grupos) e **o quê**
   (ver tela, controlar, arquivos, reiniciar, chat).
4. Para conectar, o técnico pede ao servidor uma **concessão de acesso**: um documento curto
   (técnico, dispositivo, permissões, validade de 60 s) **assinado com a chave da organização**.
   O serviço verifica a assinatura localmente. Opcionalmente também exige a senha do dispositivo
   (dois fatores).
5. **Revogação:** remover o dispositivo ou o técnico no painel impede novas concessões na hora;
   sessões ativas desse técnico são encerradas. O dispositivo revogado apaga o vínculo.
6. **Visibilidade:** mesmo sem aceite, a janela indicadora com o botão **Encerrar** aparece
   sempre que há sessão. Não existe modo oculto.
7. **Registro:** toda conexão (técnico, horário, duração, rota, permissões, arquivos
   transferidos) vai para o histórico do servidor e para o log local do dispositivo.

## 7. Dependências e licenças

| Componente | Uso | Licença |
|---|---|---|
| Tauri 2 | app desktop | MIT / Apache-2.0 |
| React 19, Vite, TypeScript, zustand, lucide | UI do app e do painel | MIT / ISC |
| webrtc-rs | WebRTC no host | MIT / Apache-2.0 |
| xcap, `windows` (windows-rs) | captura, SendInput, serviço, DXGI/WGC, Media Foundation | Apache-2.0 / MIT |
| openh264 (crate) | H.264 por software | BSD-2 (ver nota de patentes) |
| audiopus / opus, cpal ou WASAPI direto | áudio | BSD-3 / Apache-2.0 |
| ed25519-dalek, argon2, sha2 | criptografia | BSD-3 / MIT / Apache-2.0 |
| windows-service (crate) | serviço Windows | MIT / Apache-2.0 |
| Fastify, ws, zod, jose, pg, @node-rs/argon2 | servidor | MIT |
| PostgreSQL 16 | banco | PostgreSQL (permissiva) |
| Redis 7 / Valkey | presença com várias instâncias | BSD-3 (Valkey) |
| coturn | Relay Server (processo separado) | BSD-3 |
| Caddy | TLS automático | Apache-2.0 |
| Prometheus, Grafana | monitoramento | Apache-2.0 / AGPL-3.0 (Grafana só como serviço interno, sem modificação nem distribuição) |
| NSIS | instalador | zlib |

**Nota de patentes H.264:** o OpenH264 compilado do código-fonte não tem a cobertura de
patentes da Cisco. Proposta: no Windows, usar o **codificador H.264 do Media Foundation**
(hardware NVENC/QSV/AMF quando houver, royalties cobertas pela licença do Windows) e manter o
OpenH264 apenas como alternativa, baixando o binário oficial da Cisco.

## 8. Modelo de dados (PostgreSQL)

Tabelas existentes ampliadas e novas:

- `users`: + `role` (admin, technician, auditor), `active`, `totp_secret` (cifrado), `last_login_at`.
- `org_units`: unidades e localizações organizacionais.
- `devices`: + `windows_user`, `hostname`, `os_version`, `unit_id`, `responsible_user_id`,
  `managed`, `display_name`, `revoked_at`, `last_ip`.
- `device_access`: quem pode acessar cada dispositivo gerenciado (usuário ou grupo) e com
  quais permissões.
- `enrollment_codes`: códigos de cadastro (hash, validade, uso único, quem gerou).
- `sessions`: + `technician_user_id`, `route` (p2p ou relay), `approval` (click, password,
  grant), `bytes_tx`/`bytes_rx`, `avg_rtt_ms`.
- `file_transfers` e `chat_messages`: registro do atendimento (metadados dos arquivos;
  conteúdo do chat opcional, configurável por política de privacidade).
- `releases`: versões publicadas para o atualizador (canal, versão, URL, assinatura, notas).
- `audit_log`: já existe; passa a cobrir todas as ações do painel.

## 9. Segurança (resumo)

- Sem criptografia caseira: TLS 1.3, DTLS-SRTP, Ed25519, Argon2id, HMAC.
- Ponta a ponta: chaves DTLS efêmeras por sessão, ligadas à identidade Ed25519 do
  dispositivo por assinatura, com pinning. O servidor e o relay nunca veem o conteúdo.
- Senhas nunca em texto puro: Argon2id no servidor e no dispositivo; a senha temporária fica
  só na memória; segredos locais protegidos por DPAPI.
- Limites de taxa e bloqueio por tentativas (login, senha de acesso, pedidos de conexão).
- Permissões por sessão e por técnico, revogação imediata, registro de tudo.
- Janela indicadora sempre visível e botão Encerrar local, que funciona mesmo sem servidor.
- Atualizações assinadas (minisign/Tauri) e instaladores com assinatura Authenticode.
- coturn bloqueia faixas de IP privadas (impede usar o relay para atacar a rede interna).

## 10. Plano por fases

Cada fase termina com testes automatizados e um roteiro de teste manual entre dois PCs Windows.

**Fase 1: identidade e estrutura**
- Renomear Nexo → BreakDesk em todo o código, pacotes, instalador e documentação.
- Identidade visual: logo, ícone (.ico/.icns/PNG), paleta azul-escuro/preto/branco/azul vibrante,
  temas claro e escuro, animações.
- Tela inicial: ID, senha temporária (copiar e renovar), senha permanente, modos de aprovação,
  status, iniciar com o Windows.
- Backend: papéis de usuário, unidades, migrações, pacote `protocol` compartilhado.
- Remover o modo demo.

> **Status (concluída):** tudo acima foi entregue, exceto o pacote `protocol` compartilhado,
> que foi movido para a Fase 4. Ele só se paga quando houver um terceiro consumidor (o painel
> `admin/`). Até lá os tipos ficam em `desktop/src/net/protocol.ts` e `server/src/signaling.ts`,
> e os testes de ponta a ponta garantem que os dois continuam compatíveis. A verificação de senha no canal
> cifrado e os modos de aprovação, previstos para a Fase 2, já entraram aqui.

**Fase 2: conexão remota (consolidação)**
- Verificação de senha no canal cifrado e modos de aprovação.
- TURN/TLS na porta 443; métricas de rota, latência e perda.
- Captura DXGI/WGC e H.264 pelo Media Foundation (hardware).

> **Status (código entregue; falta validar DXGI/MF num Windows real):**
> - TURN/TLS na 443 — **entregue**. HAProxy separa HTTPS e TURN/TLS pelo SNI; patch no
>   `webrtc-ice` (`third_party/`) para o host alocar relay por TCP/TLS; opção "Sempre usar relay".
>   Testado de ponta a ponta numa rede simulada que só libera TCP 443 (`e2e/run-restricted.sh`).
> - Métricas de rota, latência e perda — **entregue**: painel da sessão (rota com protocolo do
>   relay, latência, perda, jitter, dados recebidos), amostras enviadas ao servidor e histórico.
> - Captura DXGI e H.264 pelo Media Foundation — **código entregue**: DXGI Desktop Duplication
>   (com volta automática para GDI) e codificador Media Foundation (MFT de hardware → MFT de
>   software → OpenH264), backends exibidos no painel da sessão. Compila para Windows e passa no
>   clippy; **ainda não foi executado num Windows real** (o ambiente de desenvolvimento é Linux e
>   o CI do Windows está desativado). A validação é `breakdesk-hostd --selftest` e o teste
>   `win::mf` num Windows, mais o teste manual entre dois PCs (`docs/TESTING.md`).
>   WGC (Windows.Graphics.Capture) ficou de fora: o DXGI cobre Windows 8+ sem depender do
>   WinRT; o WGC só entra se o teste real mostrar necessidade (ex.: captura por janela).

**Fase 3: recursos adicionais**
- `breakdesk-service` (serviço Windows SYSTEM): telas seguras, reinício remoto com reconexão.
- Áudio (WASAPI loopback + Opus).
- Chat com envio de arquivos, identificação do técnico e duração.
- Acesso não assistido com cadastro central, concessões assinadas e revogação.

**Fase 4: administração**
- Painel `admin/`: dashboard (totais, online/offline, sessões ativas, técnicos conectados,
  indicadores), dispositivos, técnicos, unidades, permissões, histórico de sessões, auditoria.

**Fase 5: produção**
- Instalador com o serviço e desinstalação completa; servidor de atualizações e publicação de versões.
- Redis para várias instâncias; Prometheus e Grafana; backups do PostgreSQL.
- Testes de carga da sinalização e do relay, testes de desempenho de vídeo, revisão de segurança.

## 11. O que depende de você (fora do código)

- **Domínio e servidor:** um VPS (2 vCPU, 4 GB, IP público) ou o PC da empresa com DuckDNS,
  como já documentado em `infra/README.md`. O relay consome banda: cerca de 1 a 4 Mbit/s por
  sessão retransmitida.
- **Certificado de assinatura de código (Authenticode, OV ou EV)**: sem ele, o Windows
  SmartScreen avisa "editor desconhecido" ao instalar.
- **Chave de assinatura das atualizações:** gerada por você e guardada fora do repositório.
- **Testes em Windows real:** este ambiente de desenvolvimento é Linux. Os instaladores são
  gerados no GitHub Actions (`windows-latest`) e pelo script NSIS; a validação final de captura,
  entrada, serviço e UAC precisa ser feita em PCs Windows, seguindo o roteiro de
  `docs/TESTING.md`.
- **Uso legítimo:** o BreakDesk deve ser usado apenas em computadores da empresa ou com
  autorização do responsável. O desenho (aceite, indicador visível, registro, revogação)
  garante isso tecnicamente.
