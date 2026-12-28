# BreakDesk — Arquitetura

```
 ┌──────────────────────── Computador A (quem acessa / viewer) ───────────────────────┐
 │  App BreakDesk (Tauri 2)                                                               │
 │   UI React/TS ── RTCPeerConnection do WebView2 (decodifica H.264 por hardware)    │
 │        │  ▲  data channels: control (mouse/teclado/chat) · files (arquivos)       │
 └────────┼──┼───────────────────────────────────────────────────────────────────────┘
          │  │            ① HTTPS REST (identidade, tokens, ICE, histórico)
          │  │            ② WSS sinalização (pedido → consentimento → SDP/ICE)
          ▼  │
 ┌───────────────────────────── Infraestrutura (VPS) ───────────────────────────┐
 │ HAProxy :443 ─SNI─┬─► Caddy (TLS) → BreakDesk Server (Node/TS) → PostgreSQL  │
 │                   └─► coturn TURN/TLS (turn.<domínio>)                       │
 │ coturn (STUN/TURN UDP/TCP 3478, credenciais efêmeras HMAC)                   │
 └──────────────────────────────────────────────────────────────────────────────┘
          ▲  │
          │  ▼        ③ Mídia + dados: WebRTC (DTLS-SRTP / SCTP-DTLS)
          │             P2P direto quando possível; relay TURN quando necessário
 ┌────────┼──┼──────────────────── Computador B (acessado / host) ────────────────────┐
 │  App BreakDesk (Tauri 2)                                                               │
 │   UI React (consentimento, indicador de sessão, chat)                             │
 │   Núcleo Rust `breakdesk-core`: captura (DXGI │ GDI/X11) → I420 → H.264 (MF │ OpenH264) │
 │                            → webrtc-rs → rede; entrada (enigo); arquivos          │
 └────────────────────────────────────────────────────────────────────────────────────┘
```

## Componentes

| Pasta | Tecnologia | Responsabilidade |
|---|---|---|
| `server/` | Node 22, TypeScript, Fastify 5, ws, pg, Argon2id, JWT | Registro de dispositivos (ID de 9 dígitos), autenticação por desafio Ed25519, contas de usuário, sinalização WebSocket, máquina de estados de sessão, credenciais TURN, histórico e auditoria |
| `infra/` | Docker Compose, PostgreSQL 16, coturn, Caddy, HAProxy | Implantação em um servidor com domínio e TLS automático; porta 443 compartilhada entre HTTPS e TURN/TLS |
| `relay/` | Rust (`breakdesk-relay`, crate `turn` do webrtc-rs) | TURN/UDP do modo "PC como servidor". Iniciado e vigiado por `server/scripts/windows/relay.mjs`; reinicia quando o IP público muda. Usa uma porta só (UDP 3478): o tráfego entre duas alocações é ligado internamente |
| `third_party/webrtc-ice/` | Rust (cópia do `webrtc-ice` 0.17.2, MIT/Apache) | Patch que adiciona relay TURN sobre TCP e TLS ao webrtc-rs (`PATCHES.md`) |
| `core/` | Rust (`breakdesk-core`) | Identidade, captura de tela multi-monitor, conversão de cor, codificação H.264, WebRTC (host), injeção de entrada, transferência de arquivos, autenticação não supervisionada, auditoria local. Binário `breakdesk-hostd`: agente headless não supervisionado |
| `desktop/src-tauri` | Rust, Tauri 2 | Shell nativo: comandos/eventos entre UI e núcleo, bandeja, janela indicadora de sessão, inicialização com o sistema, instância única, atualizador |
| `desktop/src` | React 19, TypeScript, Vite | Interface (tela inicial, sessão remota, arquivos, chat, histórico, configurações), cliente de sinalização, viewer WebRTC, orquestração do host. Também roda em navegador comum como *web viewer* |

## Por que essas escolhas

- **Host em Rust com webrtc-rs, viewer no WebView2.** O lado que captura precisa de acesso
  nativo (DXGI/GDI, SendInput) e controle fino do codificador; o lado que exibe ganha
  decodificação H.264 acelerada por hardware, jitter buffer e controle de congestionamento
  do Chromium (WebView2) de graça.
- **H.264 Constrained Baseline: Media Foundation no Windows, OpenH264 como alternativa.**
  Decodificado por qualquer WebView2/Chromium, baixa latência (sem B-frames, CBR). No Windows o
  host tenta primeiro o MFT de hardware da GPU (Intel Quick Sync, NVIDIA NVENC, AMD AMF), depois o
  MFT de software da Microsoft e, se nenhum funcionar, o OpenH264. Uma falha em tempo de execução
  desliga o Media Foundation até o fim do processo e o fluxo reabre com o OpenH264. Ver nota de
  patentes em `SECURITY.md`.
- **Captura DXGI Desktop Duplication no Windows, GDI como alternativa.** A GPU copia só os
  quadros que mudaram; troca de resolução, UAC/tela segura ou perda do dispositivo reabrem a
  captura, e sem DXGI (sessão RDP antiga, driver básico) o host usa GDI. No Linux, X11 (XShm).
  Os backends em uso aparecem no painel de estatísticas do viewer.
- **Host como *offerer*.** O host controla codec, data channels e ICE restart — reconexão
  fica em um único lado.
- **Sinalização na UI (TypeScript), mídia no Rust.** Um único cliente WebSocket no app;
  o Rust recebe apenas SDP/ICE já verificados. O `breakdesk-hostd` tem seu próprio cliente
  Rust porque roda sem interface.
- **Relay que atravessa redes restritas.** Além de TURN em UDP/TCP 3478, o relay atende TURN
  sobre TLS na **443**, no mesmo IP do HTTPS: o HAProxy separa os dois pelo SNI, sem decifrar.
  O webrtc-rs só sabia alocar relay por UDP; o patch em `third_party/webrtc-ice` adiciona TCP e
  TLS (rustls + repositório de certificados do sistema). "Sempre usar relay" força só candidatos
  TURN dos dois lados.
- **Nada de criptografia própria.** TLS 1.3 (Caddy) no transporte de sinalização; DTLS-SRTP
  e SCTP sobre DTLS (WebRTC) ponta a ponta para mídia/dados; Ed25519 (ed25519-dalek /
  @noble) para identidade; Argon2id para senhas; HMAC-SHA1 padrão TURN REST.

## Fluxo de uma conexão

1. Ambos os apps estão online: cada um tem token de dispositivo (desafio Ed25519) e WSS aberto.
2. Viewer envia `connect {targetId}` → servidor cria sessão `pending` → host recebe `incoming`.
3. O host aplica suas regras de acesso (Configurações → Segurança):
   - modo **aceite na tela**: mostra o pedido (ID, nome, impressão digital) e o responsável
     **aceita** escolhendo permissões — ou recusa → `accept {mode:'attended'}`;
   - modos com **senha**: aceita na hora com `accept {mode:'password'}`; a sessão fica bloqueada
     até o passo 6. No modo "senha ou aceite" o pedido também aparece na tela.
   IDs fora da lista de autorizados (se houver) são recusados.
4. Servidor envia `session_started` aos dois com credenciais TURN efêmeras.
5. Viewer manda `ready`; host cria a PeerConnection, assina o SDP com sua chave Ed25519 e envia
   a oferta. Viewer verifica a assinatura com a chave do par (com *pinning* TOFU), responde
   com resposta assinada. ICE trickle → par selecionado (host/srflx = P2P, relay = TURN).
6. No modo `password` o host pede a senha pelo canal `control` (cifrado ponta a ponta — o
   servidor nunca vê a senha) antes de enviar qualquer quadro ou aceitar entrada. Vale a senha
   temporária e/ou a permanente, conforme configurado, ou o aceite na tela.
7. Host envia `hello` (monitores), começa a transmitir vídeo; viewer envia mouse/teclado.
8. Durante a sessão, o viewer envia ao servidor uma amostra de qualidade a cada 10 s (`metrics`:
   rota P2P/relay e protocolo do relay, latência, perda, jitter, bytes) — vai para o histórico.
9. Qualquer lado encerra → `end` → servidor grava duração/motivo; host fecha a janela indicadora.

## Reconexão

- WebSocket: backoff exponencial 1 s → 15 s; sessões ativas são retomadas (`active_sessions`).
- Servidor mantém a sessão por 45 s de carência se um lado perder o WebSocket (`peer_status`).
- ICE: `disconnected` > 4 s ou `failed` → host faz ICE restart com nova oferta assinada.

## Limitações conhecidas (roadmap)

- **Tela segura do Windows (UAC, Ctrl+Alt+Del, tela de bloqueio)** exige um serviço Windows
  rodando como SYSTEM que troca de *desktop* (`OpenInputDesktop`/`SetThreadDesktop`); o app
  atual roda na sessão do usuário. O `breakdesk-hostd` é a base para esse serviço.
- **Áudio** (WASAPI loopback + Opus) ainda não implementado — a configuração aparece desabilitada.
- **Captura DXGI/Windows Graphics Capture**: hoje via `xcap`; um backend WGC aumentaria FPS em 4K.
- **Codificação por hardware** (NVENC/QSV/AMF via Media Foundation) é um próximo passo natural.
