# BreakDesk — Infraestrutura

Componentes (todos em `docker-compose.yml`):

| Serviço | Função | Exposição |
|---|---|---|
| `haproxy` | Recebe a porta 443 e separa, pelo nome pedido no TLS (SNI), o HTTPS (→ Caddy) do TURN/TLS (→ coturn) | 443/tcp |
| `caddy` | TLS automático (Let's Encrypt) e proxy reverso de `/api`, `/ws`, `/healthz` | 80/tcp (443 via HAProxy) |
| `server` | API REST, autenticação de dispositivos/usuários, sinalização WebSocket, sessões, auditoria | interno (8080) |
| `postgres` | Usuários, dispositivos, sessões, auditoria | rede interna (sem porta pública) |
| `coturn` | STUN/TURN para NAT traversal e relay quando P2P não é possível | 3478/udp+tcp, 49160-49200/udp (TLS via 443) |

## Instalação rápida (um comando)

Numa VPS nova (Ubuntu 22.04/24.04 ou Debian 12, 1 vCPU / 1 GB já basta), com o projeto copiado
para ela:

```bash
sudo infra/instalar-servidor.sh
```

- **Sem domínio:** o script usa `<ip-da-vps>.sslip.io` (ex.: `203-0-113-10.sslip.io`), que já
  recebe certificado HTTPS válido do Let's Encrypt. Não precisa comprar domínio.
- **Com domínio próprio:** aponte dois registros **A** para o IP da VPS — o domínio e
  `turn.` + domínio (ex.: `remoto.suaempresa.com.br` e `turn.remoto.suaempresa.com.br`) — e rode
  `sudo infra/instalar-servidor.sh remoto.suaempresa.com.br`. Sem o registro `turn.`, tudo funciona,
  exceto o relay em redes que só liberam a porta 443 (o script avisa no final).

O script instala o Docker (se faltar), gera todas as senhas, detecta NAT da nuvem para o
TURN, libera as portas no `ufw` ou no `iptables` (imagens Ubuntu da Oracle Cloud), sobe tudo e
mostra o endereço final. Libere também as portas no **painel do provedor**: TCP 80, 443, 3478 e
UDP 3478, 49160–49200.

Em VPS com menos de 1,5 GB de RAM e sem swap, o script cria 1 GB de swap em `/swapfile`.

Depois, gere o instalador do app já apontando para esse servidor:

```bash
BREAKDESK_SERVER=https://SEU-ENDERECO installer/windows/build.sh
```

Os apps passam a usar o servidor público automaticamente, inclusive os que estavam em
modo rede local.

## Trazer o servidor que rodava num PC

Mantém os IDs, as contas, o histórico e o endereço DuckDNS; nos aplicativos não muda nada.

1. Instale e teste a VPS antes, sem opções (`sudo infra/instalar-servidor.sh`): o PC continua atendendo.
2. No PC, feche a janela **Servidor BreakDesk** e copie a pasta `%LOCALAPPDATA%\BreakDesk\Servidor`
   para a VPS. Ela guarda segredos: não a envie por e-mail nem por conversa.
3. Na VPS: `sudo infra/instalar-servidor.sh --dados ~/Servidor`

O script recusa a mudança se o servidor do PC ainda responder, guarda em `infra/backup-*.sql` o que a
VPS tinha, leva também o `JWT_SECRET` (os aplicativos não precisam entrar de novo) e aponta o DuckDNS
para a VPS. Depois, tire o servidor do PC: ele abre com o Windows e a cada atualização do BreakDesk, e
tomaria o endereço de volta.

## Implantação manual em uma VPS

Requisitos: Linux com Docker + Compose v2, um domínio (ex.: `breakdesk.suaempresa.com.br`)
e o nome do TURN (`turn.breakdesk.suaempresa.com.br`, ou outro em `TURN_TLS_HOST`), ambos com
registro **A** apontando para o IP público da VPS.

1. Libere no firewall (e no *security group* do provedor):

   | Porta | Protocolo | Uso |
   |---|---|---|
   | 80 | TCP | Desafio HTTP do Let's Encrypt / redirecionamento |
   | 443 | TCP | API + WebSocket (HTTPS/WSS) **e** TURN sobre TLS (separados por SNI) |
   | 3478 | UDP **e** TCP | STUN/TURN |
   | 49160–49200 | UDP | Portas de relay do TURN |

   A 5349 (TLS do coturn) só é usada localmente pelo HAProxy; não precisa ficar aberta.

   Exemplo com `ufw`:
   ```bash
   ufw allow 80/tcp && ufw allow 443/tcp && ufw allow 3478 && ufw allow 49160:49200/udp
   ```

2. Configure as variáveis:
   ```bash
   cd infra
   cp .env.example .env
   # preencha BREAKDESK_DOMAIN, ACME_EMAIL e gere os segredos:
   openssl rand -hex 24      # POSTGRES_PASSWORD
   openssl rand -base64 48   # JWT_SECRET
   openssl rand -hex 32      # TURN_SECRET
   ```
   Em provedores com NAT 1:1 (AWS, GCP, Azure), defina `TURN_EXTERNAL_IP` com o IP público.

3. Suba tudo:
   ```bash
   docker compose up -d --build
   docker compose logs -f server
   curl https://$BREAKDESK_DOMAIN/healthz   # {"ok":true}
   ```
   As migrações do banco rodam automaticamente na inicialização do servidor.

4. No aplicativo desktop, em **Configurações → Servidor**, use `https://SEU_DOMINIO`.

### Porta 443 compartilhada: HTTPS + TURN/TLS

Redes corporativas e Wi-Fi de hotel costumam liberar só TCP 443. Para o relay funcionar nelas,
o TURN sobre TLS também atende na 443. Quem recebe a porta é o HAProxy
(`haproxy/haproxy.cfg`), que lê o nome pedido no início do TLS (SNI) **sem decifrar nada**:

```
cliente ──TCP 443──► HAProxy ──SNI = turn.<domínio>──► coturn  (127.0.0.1:5349, TLS)
                             └─qualquer outro nome──► Caddy   (127.0.0.1:8443, + cabeçalho PROXY v2)
```

- O Caddy recebe o **cabeçalho PROXY v2** com o IP real do cliente (usado nos limites de taxa,
  em `devices.last_ip` e na auditoria). Ele só aceita esse cabeçalho de `127.0.0.1` e redes
  privadas, e a porta 8443 só é publicada em `127.0.0.1`.
- O coturn não entende o cabeçalho PROXY e recebe a conexão sem ele: nos logs do coturn, os
  clientes que entram por TLS aparecem como `127.0.0.1`. A autenticação não depende disso (as
  credenciais são efêmeras e assinadas), e o IP real continua registrado no servidor.
- Desafios ACME TLS-ALPN (`acme-tls/1`) vão sempre para o Caddy, que emite os dois certificados.
- Os clientes recebem `turns:turn.<domínio>:443?transport=tcp` em `TURN_URLS`, junto com
  `turn:` UDP/TCP na 3478. O navegador e o host (Rust) tentam todos e ficam com o melhor caminho.
- Sem IPv6 público: o `haproxy.cfg` escuta só IPv4. Com IPv6 e registro AAAA, descomente o
  `bind :::443 v6only`.

### Certificado do TURN

O Caddy emite o certificado de `TURN_TLS_HOST` (o bloco do site no `Caddyfile` só existe para
isso e responde 404). O `coturn` lê esse certificado do volume `caddy_data` (somente leitura).
Na primeira subida o Caddy ainda pode não ter emitido o certificado; depois que
`https://SEU_DOMINIO` responder, reinicie o TURN para ativar o TLS (o `instalar-servidor.sh`
já faz isso e testa com `openssl s_client`):
```bash
docker compose restart coturn
```
Sem TLS o TURN continua funcionando em 3478 (UDP/TCP). Renovações: reinicie o
`coturn` periodicamente (ex.: cron semanal) para recarregar o certificado.

### Redes fechadas (sem STUN)

`STUN_URLS=none` desliga o STUN (por padrão é usado `stun.l.google.com`). O servidor recusa
subir se `STUN_URLS` contiver URLs `turn:`/`turns:` — TURN sem credencial quebra a conexão
nos navegadores. Para forçar o relay num dispositivo específico, ative
**Configurações → Geral → Sempre usar relay (TURN)** no app ou rode o agente com `--force-relay`.

### Limitação conhecida: proxy HTTP corporativo

Se a rede exigir um proxy HTTP explícito (CONNECT), o **navegador** consegue levar o TURN/TLS
por ele, mas o host (app desktop e `breakdesk-hostd`) ainda não: ele abre a conexão TCP direto
para a 443. Redes que liberam a 443 sem proxy explícito funcionam nos dois lados.

## Credenciais TURN

O servidor gera credenciais **efêmeras** (esquema REST do coturn, `use-auth-secret`):
`username = "<expiração-unix>:<deviceId>"`, `credential = base64(HMAC-SHA1(TURN_SECRET, username))`,
válidas por 6 h. Nenhuma senha fixa de TURN é distribuída aos clientes.
O relay é proibido para faixas privadas/loopback (`denied-peer-ip`) para evitar
que o TURN seja usado para acessar a rede interna do servidor.

## Primeira conta (administrador)

Só pode ser criada de dentro do servidor. Na pasta `infra/` da VPS:

```bash
docker compose exec server node -e '
const [email, password, displayName] = process.argv.slice(1);
fetch("http://127.0.0.1:8080/api/v1/auth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password, displayName }) })
  .then(async (r) => console.log(r.status, (await r.json()).user?.role ?? "recusado"));' voce@exemplo.com 'uma-senha-longa' 'Seu nome'
```

## Operação

- Backup do banco: `docker compose exec postgres pg_dump -U breakdesk breakdesk > backup.sql`
- Atualizar: `git pull && docker compose up -d --build`
- Logs: `docker compose logs -f server coturn`
- Escala: o hub de sinalização mantém presença em memória — rode **uma** instância
  do `server` (para várias instâncias seria necessário um barramento, ex. Redis pub/sub).
