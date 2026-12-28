#!/usr/bin/env bash
# E2E "rede restrita": a ÚNICA saída permitida é TCP 443 com TLS. Mesma topologia da produção
# (infra/): HAProxy na 443 separa por SNI o HTTPS (→ Caddy, com PROXY v2) do TURN/TLS (→ coturn).
#   - viewer (Chromium) fala com o servidor por https://bd.test (HAProxy → Caddy → servidor)
#   - host (breakdesk-hostd) com --force-relay; viewer só com candidatos relay
#   - o único servidor ICE oferecido é turns:turn.bd.test:443?transport=tcp (sem STUN, sem UDP)
# Confere: sessão completa (vídeo, mouse, teclado, arquivos), rota relay sobre TLS no viewer,
# alocação TLS do host no coturn e IP real do cliente chegando ao servidor via PROXY protocol.
# Requisitos (além dos de run.sh): root (porta 443 e /etc/hosts), haproxy, caddy (CADDY_BIN), certutil.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${E2E_WORK:-$(mktemp -d /tmp/breakdesk-e2e-restrita.XXXX)}"
export E2E_WORK="$WORK"
DISP=":96"
SERVER_PORT=8093
APP_PORT=4184
PGPORT_E2E=5496
CADDY_BIN="${CADDY_BIN:-$(command -v caddy || true)}"
TURN_SECRET="e2e-turn-secret-$(date +%s)"
DOMAIN=bd.test
TURN_HOST=turn.bd.test
HOSTS_TAG="# breakdesk-e2e-restrita"
PIDS=()
cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done
  [ -f /tmp/breakdesk-server.pid ] && kill "$(cat /tmp/breakdesk-server.pid)" 2>/dev/null || true
  sed -i "/$HOSTS_TAG\$/d" /etc/hosts 2>/dev/null || true
}
trap cleanup EXIT

[ "$(id -u)" = 0 ] || { echo "precisa de root (porta 443 e /etc/hosts)"; exit 1; }
[ -x "$CADDY_BIN" ] || { echo "caddy não encontrado (defina CADDY_BIN)"; exit 1; }
command -v haproxy >/dev/null || { echo "haproxy não encontrado"; exit 1; }
command -v certutil >/dev/null || { echo "certutil (libnss3-tools) não encontrado"; exit 1; }

echo "[e2e] workdir $WORK"
mkdir -p "$WORK"/{host,received,out,caddy,nssdb}

# Os nomes apontam para um IP NÃO loopback da máquina: assim o servidor só vê o IP do cliente
# (e não 127.0.0.1) se o cabeçalho PROXY do HAProxy atravessar o Caddy de verdade.
CLIENT_IP="$(hostname -I | awk '{print $1}')"
[ -n "$CLIENT_IP" ] || { echo "sem IP de rede local"; exit 1; }
sed -i "/$HOSTS_TAG\$/d" /etc/hosts
echo "$CLIENT_IP $DOMAIN $TURN_HOST $HOSTS_TAG" >> /etc/hosts
# Proxies HTTP do ambiente não devem interceptar os nomes de teste.
export NO_PROXY="${NO_PROXY:+$NO_PROXY,}$DOMAIN,$TURN_HOST,127.0.0.1,localhost" no_proxy="${no_proxy:+$no_proxy,}$DOMAIN,$TURN_HOST,127.0.0.1,localhost"

# 1) Binários
( cd "$ROOT" && cargo build -q -p breakdesk-core --bin breakdesk-hostd --features hostd )
( cd "$ROOT/server" && [ -d node_modules ] || npm ci --silent; npm run -s build )
( cd "$ROOT/desktop" && [ -d node_modules ] || npm ci --silent; VITE_BREAKDESK_SERVER="https://$DOMAIN" npm run -s build )

# 2) Servidor + Postgres: só TURN/TLS na 443 é oferecido aos clientes.
( cd "$ROOT/server" && PORT=$SERVER_PORT PGPORT=$PGPORT_E2E TURN_SECRET="$TURN_SECRET" TRUST_PROXY=true \
  TURN_URLS="turns:$TURN_HOST:443?transport=tcp" STUN_URLS=none \
  CORS_ORIGINS="*" scripts/dev.sh --detach )

# 3) Caddy com o Caddyfile de produção + CA local (em vez do Let's Encrypt).
CADDYFILE="$WORK/caddy/Caddyfile"
awk 'NR==1,/^\{$/{print; if ($0=="{") {print "\tlocal_certs"; print "\tskip_install_trust"; print "\tstorage file_system '"$WORK"'/caddy/data"; print "\tadmin off"}; next} {print}' \
  "$ROOT/infra/Caddyfile" > "$CADDYFILE"
BREAKDESK_DOMAIN=$DOMAIN TURN_TLS_HOST=$TURN_HOST BREAKDESK_UPSTREAM="127.0.0.1:$SERVER_PORT" \
  CADDY_HTTP_PORT=8088 CADDY_HTTPS_PORT=8443 HOME="$WORK/caddy" \
  "$CADDY_BIN" run --config "$CADDYFILE" --adapter caddyfile > "$WORK/out/caddy.log" 2>&1 &
PIDS+=($!)
CERT="$WORK/caddy/data/certificates/local/$TURN_HOST/$TURN_HOST.crt"
KEY="$WORK/caddy/data/certificates/local/$TURN_HOST/$TURN_HOST.key"
CA="$WORK/caddy/data/pki/authorities/local/root.crt"
for _ in $(seq 1 100); do [ -s "$CERT" ] && [ -s "$KEY" ] && [ -s "$CA" ] && break; sleep 0.2; done
[ -s "$CERT" ] || { echo "Caddy não emitiu o certificado de $TURN_HOST"; tail -n 30 "$WORK/out/caddy.log"; exit 1; }

# 4) coturn SÓ com TLS (sem UDP/TCP em claro), usando o certificado emitido pelo Caddy.
turnserver -n --listening-ip=127.0.0.1 --relay-ip=127.0.0.1 --tls-listening-port=5349 \
  --no-udp --no-tcp --no-dtls --cert="$CERT" --pkey="$KEY" \
  --use-auth-secret --static-auth-secret="$TURN_SECRET" --realm=breakdesk.e2e \
  --no-cli --allow-loopback-peers --min-port=49410 --max-port=49500 \
  --log-file="$WORK/out/turn.log" --simple-log --verbose >/dev/null 2>&1 &
PIDS+=($!)

# 5) HAProxy na 443 com a configuração de produção.
TURN_TLS_HOST=$TURN_HOST CADDY_TLS_ADDR=127.0.0.1:8443 COTURN_TLS_ADDR=127.0.0.1:5349 \
  haproxy -db -f "$ROOT/infra/haproxy/haproxy.cfg" > "$WORK/out/haproxy.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 50); do curl -fsS --cacert "$CA" "https://$DOMAIN/healthz" >/dev/null 2>&1 && break; sleep 0.2; done
curl -fsS --cacert "$CA" "https://$DOMAIN/healthz" >/dev/null || { echo "https://$DOMAIN não respondeu"; tail -n 20 "$WORK/out/caddy.log" "$WORK/out/haproxy.log"; exit 1; }
# O nome do TURN na 443 precisa chegar ao coturn (e não ao Caddy): o certificado mostra quem atendeu.
openssl s_client -connect "$CLIENT_IP:443" -servername "$TURN_HOST" -CAfile "$CA" -verify_return_error </dev/null >"$WORK/out/turn-tls.txt" 2>&1 \
  || { echo "TLS do TURN na 443 falhou"; cat "$WORK/out/turn-tls.txt"; exit 1; }
echo "[e2e] HTTPS e TURN/TLS respondendo na 443 ($CLIENT_IP)"

# 6) Tela virtual + terminal + arquivos do host (como em run.sh)
Xvfb $DISP -screen 0 1600x900x24 -nolisten tcp >/dev/null 2>&1 &
PIDS+=($!)
sleep 1
DISPLAY=$DISP xterm -geometry 200x60+0+0 -fa Monospace -fs 14 -bg '#0b1020' -fg '#e2e8f0' \
  -e bash --norc --noprofile -c "cd '$WORK'; PS1='host\$ ' exec bash --norc -i" >/dev/null 2>&1 &
PIDS+=($!)
sleep 1
mkdir -p "$WORK/host-share/pasta"
head -c 250000 /dev/urandom > "$WORK/host-share/pasta/dados.bin"

# 7) Host: só relay; confia na CA de teste pelo repositório do sistema (SSL_CERT_FILE).
DISPLAY=$DISP BREAKDESK_PASSWORD="senha-e2e-123" SSL_CERT_FILE="$CA" RUST_LOG="${RUST_LOG:-info}" \
  "$ROOT/target/debug/breakdesk-hostd" --server "http://127.0.0.1:$SERVER_PORT" --data-dir "$WORK/host" \
  --name "Host-Restrito" --receive-dir "$WORK/received" --fps 20 --force-relay > "$WORK/out/hostd.log" 2>&1 &
PIDS+=($!)
for _ in $(seq 1 100); do grep -q '^BREAKDESK_ID=' "$WORK/out/hostd.log" && break; sleep 0.2; done
HOST_ID="$(grep '^BREAKDESK_ID=' "$WORK/out/hostd.log" | head -1 | cut -d= -f2)"
[ -n "$HOST_ID" ] || { echo "hostd sem ID"; cat "$WORK/out/hostd.log"; exit 1; }
echo "[e2e] host id $HOST_ID"

# 8) UI web + Chromium confiando na CA de teste (NSS do usuário)
certutil -N -d "sql:$WORK/nssdb" --empty-password
certutil -A -d "sql:$WORK/nssdb" -n breakdesk-e2e -t "C,," -i "$CA"
mkdir -p "$WORK/browserhome/.pki" && ln -sfn "$WORK/nssdb" "$WORK/browserhome/.pki/nssdb"
( cd "$ROOT/desktop" && npx vite preview --port $APP_PORT --strictPort >/dev/null 2>&1 ) &
PIDS+=($!)
for _ in $(seq 1 50); do curl -fsS "http://127.0.0.1:$APP_PORT" >/dev/null 2>&1 && break; sleep 0.2; done

set +e
# O Chromium usa o proxy HTTP do ambiente até para o TURN/TCP (CONNECT); aqui a rede é "direta".
# O resolvedor interno dele pede "turn.bd.test." (com ponto final), que o /etc/hosts não casa: mapa explícito.
env -u https_proxy -u HTTPS_PROXY -u http_proxy -u HTTP_PROXY \
  CHROMIUM_EXTRA_ARGS="--host-resolver-rules=MAP $DOMAIN $CLIENT_IP, MAP $TURN_HOST $CLIENT_IP, MAP $TURN_HOST. $CLIENT_IP" \
  HOME="$WORK/browserhome" DISPLAY=$DISP HOST_ID="$HOST_ID" SERVER="https://$DOMAIN" APP="http://127.0.0.1:$APP_PORT" \
  ONLY_RELAY=1 EXPECT_RELAY_PROTOCOL=tls node "$ROOT/e2e/real-host.e2e.cjs" 2>&1 | tee "$WORK/out/viewer.log"
RC=${PIPESTATUS[0]}
set -e

# 9) Verificações do lado da infraestrutura
fail=0
chk() { if eval "$1"; then echo "[e2e] PASS $2"; else echo "[e2e] FAIL $2"; fail=1; fi; }
# Usuário TURN = "<expiração>:<ID do dispositivo>"; cada sessão do coturn registra o método TLS.
tls_alloc() { grep -E "new, realm=.*username=<[0-9]+:$1>.*method=TLS" "$WORK/out/turn.log" | grep -q .; }
chk "tls_alloc '$HOST_ID'" "host alocou relay no coturn por TURN/TLS via 443"
VIEWER_ID="$(grep -o 'online (ID [0-9]*)' "$WORK/out/viewer.log" | head -1 | grep -o '[0-9]\+')"
chk "tls_alloc '$VIEWER_ID'" "viewer ($VIEWER_ID) alocou relay no coturn por TURN/TLS via 443"
VIEWER_IP="$(psql -At -h 127.0.0.1 -p $PGPORT_E2E -U breakdesk breakdesk -c "select last_ip from devices where id='$VIEWER_ID'")"
chk "[ '$VIEWER_IP' = '$CLIENT_IP' ]" "IP real do viewer chegou ao servidor via PROXY v2 ($VIEWER_IP; sem o cabeçalho seria 127.0.0.1)"
if [ "$RC" = 0 ] && [ "$fail" = 0 ]; then echo "[e2e] REDE RESTRITA: TUDO OK"; exit 0; fi
echo "[e2e] logs em $WORK/out"; exit 1
