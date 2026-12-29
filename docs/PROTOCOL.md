# BreakDesk — Especificação de protocolo (contrato entre componentes)

Este documento é o **contrato** entre `server/` (Node/TS), `core/` (Rust, motor de host),
`desktop/src-tauri` (shell Tauri) e `desktop/src` (UI React). Qualquer mudança de
mensagem deve ser feita aqui primeiro.

Convenções:
- Todos os binários em JSON são **base64 padrão** (com padding).
- `deviceId`: string de 9 dígitos, primeiro dígito ≠ 0 (ex.: `"482913075"`), exibido como `482 913 075`.
- `fingerprint` de uma chave pública Ed25519 (32 bytes brutos):
  `SHA-256(pub)` → hex maiúsculo → primeiros 32 caracteres → grupos de 4 separados por `:`
  (ex.: `1A2B:3C4D:5E6F:7081:92A3:B4C5:D6E7:F809`).
- Tempo: ISO-8601 em REST; `ts` em ms epoch nas mensagens de tempo real.

## 1. Identidade do dispositivo

Cada instalação gera um par **Ed25519** no primeiro uso (privada nunca sai do Rust/
armazenamento local). O ID numérico é atribuído pelo servidor e associado à chave pública.
Autenticação do dispositivo = desafio/resposta assinado.

## 2. REST — base `/api/v1`

| Método | Rota | Auth | Corpo → Resposta |
|---|---|---|---|
| GET | `/healthz` (sem prefixo) | — | `{ok:true}` |
| POST | `/devices/register` | — (rate limit IP 20/h) | `{publicKey, name, os, appVersion, osUser?}` → `{deviceId, fingerprint}` (idempotente por publicKey) |
| POST | `/auth/device/challenge` | — | `{deviceId}` → `{challengeId, nonce}` (TTL 60 s, uso único) |
| POST | `/auth/device/token` | — | `{challengeId, deviceId, signature}` → `{token, expiresAt}` |
| PATCH | `/devices/me` | device | `{name?, appVersion?, os?, osUser?}` → `{ok:true}` |
| GET | `/devices/:id/public` | device | → `{deviceId, name, os, fingerprint, publicKey, online}` |
| GET | `/ice` | device | → `{iceServers:[{urls, username?, credential?}], ttl}` |
| GET | `/sessions?limit=50` | device | → `{sessions:[SessionRow]}` |
| GET | `/audit?limit=100` | device | → `{events:[AuditRow]}` |
| POST | `/auth/register` | — | `{email, password (≥10), displayName}` → 201 `{user, token}`. A 1ª conta do servidor vira `admin` e só é aceita do próprio computador do servidor (senão 403 `SETUP_LOCAL_ONLY`); depois disso só com `ALLOW_SELF_REGISTER=true` (entra como `technician`), senão 403 `REGISTRATION_CLOSED` |
| POST | `/auth/login` | — | `{email, password}` → `{user, token}` (bloqueio: 5 falhas/15 min por e-mail+IP → 429; conta desativada → 403 `ACCOUNT_DISABLED`) |
| GET | `/me` | user | → `{user}` |
| POST | `/account/devices/link` | device | `{userToken}` → `{ok:true}` |
| GET | `/account/devices` | user | → `{devices:[{deviceId,name,os,fingerprint,online,lastSeenAt}]}` |
| DELETE | `/account/devices/:id` | user | → `{ok:true}` |
| GET | `/admin/units` | user (qualquer papel) | → `{units:[{id,name,createdAt,users,devices}]}` |
| POST · PATCH · DELETE | `/admin/units[/:id]` | admin | `{name}` → unidade (nome único, sem diferenciar maiúsculas → 409 `UNIT_EXISTS`). Excluir deixa usuários/dispositivos sem unidade |
| GET | `/admin/users` | admin, auditor | → `{users:[User]}` |
| POST | `/admin/users` | admin | `{email, displayName, password (≥10), role?, unitId?}` → 201 `{user}` |
| PATCH | `/admin/users/:id` | admin | `{displayName?, role?, active?, unitId?, password?}` → `{user}`. Proteção: 409 `LAST_ADMIN` se ficaria sem admin ativo |
| GET | `/admin/devices` | admin, auditor | → `{devices:[{deviceId,name,displayName,os,osUser,appVersion,fingerprint,unitId,userId,lastIp,online,lastSeenAt,createdAt}]}` |
| PATCH | `/admin/devices/:id` | admin | `{displayName?, unitId?}` → `{ok:true}` |
| GET | `/admin/sessions?limit=100` · `/admin/audit?limit=200` | admin, auditor | sessões e auditoria de todo o servidor |

Assinatura do token de dispositivo: Ed25519 sobre UTF-8 de
`breakdesk-auth-v1:${nonce}:${deviceId}` (nonce exatamente como string base64 recebida).

Auth: `Authorization: Bearer <jwt>`. JWT HS256 (`JWT_SECRET`), `typ` = `device` (12 h, `sub`=deviceId)
ou `user` (7 d, `sub`=userId). Rotas recusam o tipo errado com 401.

Rotas de usuário consultam o banco a cada requisição: desativar a conta ou mudar o papel vale na hora,
sem esperar o token expirar. Papéis: `admin` (gerencia tudo), `technician` (atende), `auditor` (somente leitura).
`User`: `{id, email, displayName, role, active, unitId, createdAt, lastLoginAt}`.

Erros REST: status HTTP + `{error: CODE, message}`.

`SessionRow`: `{id, viewerId, hostId, viewerName, hostName, mode, status, role:'viewer'|'host',
createdAt, acceptedAt, endedAt, durationSec, endReason, metrics}` (sem `role` em `/admin/sessions`).
`metrics`: `null` se a sessão não chegou a conectar; senão `{route:'p2p'|'relay', relayProtocol:'udp'|'tcp'|'tls'|null,
rttAvgMs, rttMaxMs, lossAvgPct, jitterAvgMs, bytesReceived, samples}` (agregado das amostras do viewer, §3).
`status ∈ pending|active|rejected|cancelled|timeout|ended`. `mode ∈ attended|password`.

`AuditRow`: `{id, at, event, actorDevice, sessionId, ip, detail}`.

TURN (coturn `use-auth-secret`): `username = "${expiryEpochSec}:${deviceId}"`,
`credential = base64(HMAC-SHA1(TURN_SECRET, username))`, ttl 6 h.
Variáveis: `STUN_URLS`, `TURN_URLS` (separadas por vírgula), `TURN_SECRET`. `STUN_URLS=none` desliga o
STUN (vazio = `stun.l.google.com`); o servidor não sobe com `turn:`/`turns:` em `STUN_URLS` nem com
URLs que não sejam `turn:`/`turns:` em `TURN_URLS`. Produção: `turn:` UDP e TCP na 3478 e
`turns:turn.<domínio>:443?transport=tcp` (TLS na 443, separado do HTTPS por SNI — `infra/README.md`).
Com `TURN_LOCAL_PORT` (PC como servidor), quem conecta direto pela rede local recebe
`turn:<endereço interno do servidor>:<porta>` no lugar de `TURN_URLS`; ttl 24 h nesse modo.

## 3. Sinalização — WebSocket `/ws?token=<device jwt>`

Uma conexão por dispositivo (nova substitui a antiga; antiga fecha com código `4001`).
Token inválido → fecha `4401`. Mensagens JSON `{type, ...}`, máx. 64 KiB.
Servidor envia ping de protocolo a cada 25 s; sem pong em 60 s → derruba.

### Servidor → cliente na conexão
- `{type:'welcome', deviceId, serverTime}`
- `{type:'active_sessions', sessions:[SessionStarted sem 'type']}` (sessões ativas a retomar)

### Cliente → servidor
| Mensagem | Quem | Efeito |
|---|---|---|
| `{type:'ping', ts}` | qualquer | → `{type:'pong', ts, serverTime}` |
| `{type:'connect', reqId, targetId, viewerName}` | viewer | cria sessão `pending` (um `mode` enviado por clientes antigos é ignorado) |
| `{type:'cancel', sessionId}` | viewer | pending → `cancelled` |
| `{type:'accept', sessionId, permissions:{input,files,chat}, mode?:'attended'\|'password'}` | host | pending → `active`; o host decide o modo (padrão `attended`) |
| `{type:'reject', sessionId, reason?}` | host | pending → `rejected` (`reason` ex.: `user`, `busy`, `not_allowed`) |
| `{type:'signal', sessionId, data}` | qualquer parte da sessão ativa | repassado ao par |
| `{type:'end', sessionId, reason?}` | qualquer parte | → `ended` |
| `{type:'metrics', sessionId, metrics:{route, relayProtocol?, rttMs?, lossPct?, jitterMs?, bytesReceived?}}` | viewer da sessão ativa | amostra de qualidade (a cada 10 s e ao encerrar). O servidor acumula médias/máximos na sessão e grava em `sessions`; amostras com menos de 4 s de intervalo são descartadas em silêncio |
| `{type:'audit', sessionId?, event, detail?}` | qualquer | grava evento de auditoria `client.<event>` |

### Servidor → cliente
- `{type:'connect_pending', reqId, sessionId, target:{deviceId,name,os,fingerprint}}`
- `{type:'error', reqId?, sessionId?, code, message}` — `code ∈ NOT_FOUND|TARGET_OFFLINE|SELF|RATE_LIMITED|BUSY|BAD_REQUEST|FORBIDDEN`
- `{type:'incoming', sessionId, viewer:{deviceId,name,os,fingerprint,publicKey}}` (ao host)
- `{type:'session_started', sessionId, role:'viewer'|'host', mode, peer:{deviceId,name,os,fingerprint,publicKey}, permissions, iceServers, resumed?:bool}` (às duas partes)
- `{type:'signal', sessionId, from, data}`
- `{type:'peer_status', sessionId, online}` (o WS do par caiu/voltou; carência de 45 s, depois `session_ended` com `peer_lost`)
- `{type:'session_ended', sessionId, reason}` — `reason ∈ rejected|cancelled|timeout|peer_ended|peer_lost|<reason enviado>`

**Modos de sessão** (decididos pelo host, que conhece suas próprias regras de acesso):
- `attended` — o responsável clicou em **Aceitar** antes de a conexão começar;
- `password` — o host aceita na hora e a sessão fica bloqueada até o técnico provar uma senha
  (temporária ou permanente) pelo canal `control` cifrado (DTLS), ou até o responsável aceitar na tela
  (modo de aprovação "senha ou aceite"). Sem autorização em 180 s → `auth_timeout`.
O servidor nunca vê nem verifica senhas de acesso: só registra o modo.

Regras do servidor: alvo deve existir e estar online; não pode conectar em si mesmo;
máx. 10 `connect`/min por viewer; máx. 3 pendentes por host; pending expira em 60 s.

## 4. Mídia/dados ponto-a-ponto (WebRTC)

- **Host = offerer** (Rust, `webrtc-rs`). **Viewer = answerer** (RTCPeerConnection do WebView).
- Fluxo: após `session_started`, viewer envia `signal {kind:'ready'}`. Host cria PC com `iceServers`,
  adiciona trilha de vídeo **H.264 Constrained Baseline** (`profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1`),
  cria data channels `control` e `files` (ordenados, confiáveis), gera offer.
- `data` de signal:
  - `{kind:'ready'}` (viewer → host; se recebido de novo, host recria a PC)
  - `{kind:'offer', sdp, sig, restart?:bool}` (host → viewer)
  - `{kind:'answer', sdp, sig}` (viewer → host)
  - `{kind:'ice', candidate:{candidate, sdpMid, sdpMLineIndex}}` (ambos; trickle)
  - `{kind:'restart_request'}` (viewer → host; host faz ICE restart)
- **Assinatura de SDP (anti-MITM do servidor):** `sig = base64(Ed25519(privada do remetente,
  UTF-8 de "breakdesk-sdp-v1:${sessionId}:${kind}:${sdp}"))`. O receptor verifica com `peer.publicKey`
  e faz *pinning* TOFU por deviceId (alerta se a chave de um ID conhecido mudar). SDP inválido → encerra sessão.
- Reconexão: estado ICE `disconnected` > 4 s ou `failed` → host emite offer com ICE restart
  (`restart:true`). WebSocket de sinalização reconecta com backoff exponencial (1 s → 15 s).

### 4.1 Canal `control` (JSON texto, campo `t`)

Viewer → host:
- `{t:'auth', password}` — apenas modo `password`
- `{t:'mm', x, y}` — mouse absoluto normalizado 0..1 no monitor atual
- `{t:'md', b}` / `{t:'mu', b}` — botão 0=esq,1=meio,2=dir
- `{t:'wh', dx, dy}` — roda (deltaY do DOM em pixels; host converte ~100 px = 1 linha, acumulando)
- `{t:'kd', code, key}` / `{t:'ku', code, key}` — `KeyboardEvent.code`/`key`
- `{t:'combo', codes:[...]}` — pressiona em ordem e solta em ordem inversa (ex.: `['ControlLeft','ShiftLeft','Escape']`, `['MetaLeft']`, `['AltLeft','Tab']`)
- `{t:'text', text}` — digita texto (colar)
- `{t:'monitor', index}`
- `{t:'quality', preset:'auto'|'quality'|'balanced'|'speed', fps:15|30|60}`
- `{t:'viewport', w, h}` — tamanho útil em px físicos do viewer (modo `auto` reduz escala p/ caber)
- `{t:'keyframe'}`
- `{t:'block_input', on}` — bloqueia/libera o mouse e o teclado **físicos** do host (exige a permissão `input`)
- `{t:'volume', level?:0..100, muted?}` — volume do sistema no host; campo ausente não muda (exige `input`)
- `{t:'display', size?:[w,h]}` — resolução do monitor em exibição; sem `size`, volta à do usuário (exige `input`)
- `{t:'ping', id, ts}`
- `{t:'chat', id, text, ts}`

Host → viewer:
- `{t:'auth_required', methods:('password'|'click')[]}` — `password`: o host aceita senha (temporária e/ou permanente);
  `click`: o responsável também pode aceitar na tela (o viewer só aguarda)
- `{t:'auth_result', ok, method?:'temporary'|'permanent'|'click', reason?, attemptsLeft?}` —
  `reason ∈ invalid|blocked|not_allowed|not_configured`
- `{t:'hello', hostName, os, monitors:[{index,name,x,y,width,height,scale,primary}], current, permissions:{input,files,chat}}` — após autorização; início do vídeo
- `{t:'monitor_changed', index, width, height}`
- `{t:'stats', fps, encodeMs, bitrateKbps, width, height, capture, encoder}` (a cada 2 s) —
  `capture`: backend de captura (`DXGI`, `GDI`, `X11`, `xcap`); `encoder`: `OpenH264` ou o nome do
  MFT do Media Foundation (ex.: `NVIDIA H.264 Encoder MFT`). Viewers antigos ignoram os dois campos.
  Para diagnóstico, o host aceita `BREAKDESK_CAPTURE=gdi` e `BREAKDESK_ENCODER=openh264` no ambiente.
- `{t:'pong', id, ts}`
- `{t:'chat', id, text, ts}`
- `{t:'controls', canBlockInput, inputBlocked, volume:{level,muted}|null, display:{current,own,modes}|null, restart, reason?}` — depois do `hello` e
  a cada mudança. `volume: null`: sem dispositivo de saída ou sem suporte. `reason`: `local_release`
  (quem está no computador destravou; `canBlockInput` fica `false` até o fim da sessão) ou `failed`.
  Hosts antigos não enviam: o viewer deixa os dois controles desativados. `restart`: `yes`, `no` (sem
  o serviço do Windows) ou `server` (PC do servidor, que só volta depois do login). O viewer pede com
  `{t:'restart'}`, que exige a permissão de controle.
- `{t:'comeback', ticket, after}`: a conexão vai cair de propósito (`after`: `restart` ou `login`).
  Conectar de novo ao mesmo ID e enviar `ticket` como senha. O `hello` traz `loginScreen: true` quando
  não há ninguém logado. Ver `SERVICO.md`.
- `{t:'usage', report?, reason?}`: resposta aos pedidos do viewer `{t:'usage', until?}` (`until`: último dia
  da semana, `AAAA-MM-DD`; sem ele, hoje) `{t:'track_usage', on}` (liga ou desliga o registro) e
  `{t:'track_sites', on}` (o mesmo para os sites). `{t:'blocked_sites', block?, allow?}` muda os sites que o
  computador não abre, ou só pergunta; a resposta é `{t:'blocked_sites', sites?, reason?}`, com a lista toda.
  `report`: `{tracking, sites, today, days:[{day, active, idle, hours[24], apps:[{exe,name,secs,in_sites?}],
  sites?:[{site,secs}], on:[[início,fim]]}]}`,
  7 dias, em segundos; `on` em minutos do dia; `exe` ou `site` vazio é a soma dos menores;
  `in_sites` é a parte do programa que está em `sites`. `sites` ausente no `report`: versão que não os registra. `reason`: `password`
  (a sessão não foi aberta com a senha permanente) ou `unavailable` (sem o serviço). Hosts antigos não
  respondem. Ver `SERVICO.md`.
- `{t:'perm', permissions}`
- `{t:'bye', reason}`

Presets: `quality` 8 Mbps, `balanced` 4 Mbps, `speed` 1.5 Mbps (escala ½ se largura > 1920),
`auto` 4 Mbps + escala para caber em `viewport`. Dimensões sempre pares.
Bloqueio: 5 falhas de `auth` por viewer → bloqueado 15 min (no host).

### 4.2 Canal `files`

Quadros texto = JSON com campo `op`. Quadros binários = cabeçalho 8 bytes
`[u32 BE transferId][u32 BE fileIndex]` + payload (≤ 16 KiB). Controle de fluxo por
`bufferedAmount` (pausa acima de 1 MiB, retoma abaixo de 256 KiB).

Navegação (viewer → host):
- `{op:'ls', reqId, path}` (`path:''` = raízes: unidades no Windows, `/` e home em outros) →
  `{op:'ls_result', reqId, path, parent, entries:[{name, path, isDir, size, modified}], more?}` ou `{op:'error', reqId, message}`.
  Pastas grandes chegam em várias mensagens `ls_result` (até 150 itens cada); todas menos a última têm `more:true`

Envio viewer → host (upload):
- `{op:'put', id, name, relPath, size, dest?}` → `{op:'put_ok', id}` | `{op:'put_err', id, message}`
  (`dest` vazio = pasta de recebimento do host; `relPath` permite pastas, sanitizado contra `..`)
- binários `[id][0]` …, depois `{op:'put_end', id}` → `{op:'done', id, path}`

Recebimento host → viewer (download):
- `{op:'get', id, path}` → `{op:'get_meta', id, files:[{fileIndex, relPath, size}], totalSize}`
- binários `[id][fileIndex]`…, `{op:'file_end', id, fileIndex}` por arquivo, depois `{op:'done', id}`
- erro: `{op:'error', id, message}`

Ambos: `{op:'cancel', id}` (o outro lado para e descarta parciais).

## 5. Interface Rust ↔ UI (Tauri)

Comandos (`invoke`), nomes em snake_case, argumentos camelCase:
- `identity_get()` → `{publicKey, fingerprint}`
- `identity_sign({message})` → `string` (sig base64)
- `identity_verify({publicKey, message, signature})` → `bool`
- `device_info()` → `{hostname, os, osUser, appVersion}`
- `monitors_list()` → `Monitor[]`
- `settings_get()` → `Settings` / `settings_set({settings})`
- `security_set_permanent_password({password})` (mín. 8 caracteres; armazena só o hash Argon2id) / `security_clear_permanent_password()`
- `access_temp_password()` → `string|null` (senha temporária atual; vive só na memória) / `access_renew_temp_password()` → nova senha
- `host_approve({sessionId, permissions})` — aceite na tela de uma sessão `password` que aguarda senha
- `host_start({sessionId, mode, iceServers, permissions, viewer:{deviceId,name}})`
- `host_signal({sessionId, data})` (data = `ready`/`answer`/`ice`/`restart_request`; `answer` já verificado pela UI)
- `host_send_chat({sessionId, text})`
- `host_set_permissions({sessionId, permissions})`
- `host_stop({sessionId, reason})`
- `dl_open({id, fileIndex, destRoot, relPath})` → caminho final; `dl_write` (corpo bruto `Uint8Array`, headers `x-id`, `x-file-index`); `dl_close({id, fileIndex})`; `dl_abort({id})`
- `audit_local_list({limit})` → eventos locais do host
- `open_path({path})` (abre pasta no explorador)

Eventos (`listen`):
- `host://offer` `{sessionId, sdp, restart}` → UI assina e envia `signal offer`
- `host://ice` `{sessionId, candidate}`
- `host://state` `{sessionId, state:'connecting'|'awaiting_auth'|'streaming'|'reconnecting'|'closed', detail?}`
- `host://chat` `{sessionId, id, text, ts}`
- `host://transfer` `{sessionId, id, direction:'upload'|'download', name, bytes, total, state:'active'|'done'|'cancelled'|'error', message?}`
- `host://auth` `{sessionId, ok, viewerId, method?:'temporary'|'permanent'|'click'}`
- `access://temp-password` `{password}` — a senha temporária foi renovada (fim de sessão em que foi usada, ou bloqueio por tentativas)
- `host://ended` `{sessionId, reason}` (Rust encerrou: ex. bloqueio de auth, PC falhou definitivamente)

`Settings` (JSON persistido em `<app config>/settings.json`):
```json
{
  "serverUrl": "http://localhost:8080",
  "deviceName": "",
  "theme": "dark",
  "launchOnStartup": false,
  "forceRelay": false,
  "quality": "auto", "fps": 30,
  "audioEnabled": false,
  "defaultPermissions": {"input": true, "files": true, "chat": true},
  "access": {
    "approvalMode": "both",
    "passwordUse": "both",
    "tempLength": 8,
    "tempRotate": true,
    "hasPermanentPassword": false,
    "allowedDeviceIds": []
  },
  "receiveDir": "",
  "autoUpdate": true,
  "trustedKeys": {}
}
```
- `approvalMode`: `click` (só aceite na tela) · `password` (só com senha; pedidos sem senha são recusados) · `both` (senha ou aceite).
- `passwordUse`: `temporary` · `permanent` · `both`. `tempLength`: 6–12. `tempRotate`: nova senha temporária ao fim de cada sessão em que ela foi usada.
- A senha temporária é gerada pelo CSPRNG (alfabeto sem caracteres ambíguos) e **nunca** é gravada em disco.
- `hasPermanentPassword` é somente leitura (derivado do hash Argon2id guardado à parte em `secrets.json`, campo `permanentHash`).
- `allowedDeviceIds`: se não vazio, só esses IDs podem pedir acesso.
- `forceRelay`: usa só candidatos relay (TURN) — como host (`iceTransportPolicy` do webrtc-rs) e como
  viewer (`iceTransportPolicy:'relay'`). Esconde o IP do outro lado e atravessa redes restritas.
  No agente headless: `--force-relay` / `BREAKDESK_FORCE_RELAY=1`.
